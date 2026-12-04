import { createHash } from 'node:crypto';
import { resolve, basename, isAbsolute, join } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { hubPaths } from '../paths.mjs';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { compareVersions } from '../manifest/semver.mjs';
import { requireManifest } from '../manifest/validate.mjs';
import { githubArchive, GitHubReleases, REPO } from './github.mjs';
import { BUNDLED_REGISTRY, bundledRegistry, newerRegistry, registryReleases, remoteRegistry, TRAC_INDEX_URL } from './registry.mjs';
import { ARCHIVE_LIMIT, ARCHIVE_TIMEOUT, boundedResponseChunks, jsonResponse, request, httpsUrl, responseBytes, METADATA_LIMIT } from './http.mjs';
import { canonicalJson, sha256 } from './signatures.mjs';
import { matchesReviewed, PINNED_REVIEWED_KEY, REVIEWED_KEY_PLACEHOLDER, REVIEWED_LABEL, releaseRef, validRevocation } from './reviewed.mjs';

export const REVIEWED_SOURCE_ID = 'trac-reviewed';
export const OFFICIAL_ID_MESSAGE = 'This ID belongs to an official app.';
export const revokedMessage = ({ id, version, reason }) => `${id} ${version} has been revoked: ${reason}`;

const idFor = (type, value) => type + '-' + sha256(value).slice(0, 16);
const descending = (a, b) => compareVersions(b.manifest.version, a.manifest.version);
const githubId = repo => idFor('github', repo.toLowerCase());
const githubReleaseKey = ({ manifest: { source }, manifestSha256 }) =>
  source.repo.toLowerCase() + '@' + source.tag + '#' + manifestSha256;

export function appLinkRef(input) {
  const link = input.trim();
  if (REPO.test(link)) return 'github:' + link;
  if (link.startsWith('github:')) {
    parseSource('github:' + link.slice(7).split('@')[0]);
    return link;
  }
  const url = httpsUrl(/^github\.com\//i.test(link) ? 'https://' + link : link);
  if (url.hostname === 'github.com') {
    const release = /^\/([^/]+\/[^/]+)\/releases\/tag\/(.+)$/.exec(url.pathname);
    if (release && REPO.test(release[1])) return 'github:' + release[1] + '@' + decodeURIComponent(release[2]);
  }
  if (parseSource(url.href).type === 'trac') throw new Error('Enter a GitHub app or an HTTPS archive URL.');
  return url.href;
}

export function parseSource(input) {
  if (typeof input !== 'string') throw new Error('A source URL is required.');
  if (input.startsWith('local:')) {
    const path = input.slice(6);
    if (!isAbsolute(path)) throw new Error('Use an absolute path for a local source.');
    return { id: idFor('local', resolve(path)), type: 'local', path: resolve(path) };
  }
  if (input.startsWith('github:') || REPO.test(input)) {
    const repo = input.startsWith('github:') ? input.slice(7) : input;
    if (!REPO.test(repo)) throw new Error('Use a GitHub repository in owner/repo form.');
    return { id: githubId(repo), type: 'github', repo };
  }
  const trac = input.startsWith('trac:');
  const url = httpsUrl(trac ? input.slice(5) : input);
  if (url.hostname === 'github.com' && !trac) {
    const repo = url.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/, '');
    if (REPO.test(repo)) return { id: githubId(repo), type: 'github', repo };
  }
  const type = trac || basename(url.pathname) === 'index.json' ? 'trac' : 'url';
  return { id: idFor(type, url.href), type, url: url.href };
}

export class SourceStore {
  #checkingRegistry;
  #lastPolicy;
  #warned = new Set();
  #reviewedLanes = Array.from({ length: 4 }, () => Promise.resolve());
  #nextReviewedLane = 0;
  #checkingArchives = new Map();

  constructor({
    paths = hubPaths(), fetch = globalThis.fetch, activity,
    // Under node --test the live Trac list stays off unless a test names one (tests must never reach live services).
    registry = process.env.TRAC_INDEX_URL === 'off' || (process.env.NODE_TEST_CONTEXT && !process.env.TRAC_INDEX_URL) ? null
      : process.env.TRAC_INDEX_URL || TRAC_INDEX_URL,
    registryKey, reviewedKey = PINNED_REVIEWED_KEY, bundled = BUNDLED_REGISTRY,
  } = {}) {
    this.paths = paths;
    this.fetch = fetch;
    this.activity = activity;
    this.registry = { id: 'trac', type: 'trac', ...(typeof registry === 'string' ? { url: registry }
      : registry && { url: registry.url, signatureUrl: registry.signatureUrl }) };
    this.registryKey = registryKey;
    this.reviewedKey = reviewedKey;
    this.bundled = bundled;
    this.github = new GitHubReleases(fetch);
    this.errors = [];
    this.sourceStatus = new Map();
  }

  list() {
    const added = readJson(this.paths.sources, []);
    if (!Array.isArray(added)) throw new Error('The hub source list has an unsupported format.');
    return [this.registry, ...added.filter(entry => entry.id !== 'trac' && entry.id !== REVIEWED_SOURCE_ID)];
  }

  async catalogSources(policy = this.policy()) {
    const [official, ...added] = this.list();
    const { reviewedUrl } = await policy;
    const reviewed = reviewedUrl && { id: REVIEWED_SOURCE_ID, type: 'reviewed', name: REVIEWED_LABEL, url: reviewedUrl, trust: 'reviewed' };
    return reviewed ? [official, reviewed, ...added] : [official, ...added];
  }

  add(url) {
    const source = parseSource(url);
    const sources = this.list();
    const existing = sources.find(entry => entry.id === source.id || (entry.type === source.type && entry.url && entry.url === source.url));
    if (existing) return existing;
    writeJsonAtomic(this.paths.sources, [...sources.filter(entry => entry.id !== 'trac'), source]);
    return source;
  }

  remove(id) {
    if (id === 'trac' || id === REVIEWED_SOURCE_ID) throw new Error('The built-in Trac registry cannot be removed.');
    const sources = this.list().filter(entry => entry.id !== 'trac');
    const next = sources.filter(entry => entry.id !== id);
    if (next.length !== sources.length) writeJsonAtomic(this.paths.sources, next);
    this.sourceStatus.delete(id);
    return next.length !== sources.length;
  }

  async refresh(id, { policy = this.policy() } = {}) {
    const source = (await this.catalogSources(policy)).find(entry => entry.id === id);
    if (!source) throw new Error('That source could not be found.');
    const releases = await this.#loadSource(source, { policy });
    return { id, releases: releases.length };
  }

  async #warn(key, text) {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    try {
      const row = { kind: 'security', text };
      if (typeof this.activity === 'function') await this.activity(row);
      else await this.activity?.logActivity?.(row);
    }
    catch { this.#warned.delete(key); }
  }

  async #readRegistry() {
    let shipped;
    try {
      shipped = await bundledRegistry(this.bundled);
      this.#warned.delete('bundle');
    } catch (error) {
      await this.#warn('bundle', error.message);
      throw error;
    }
    const policyFile = this.paths.sourcePolicy ?? join(this.paths.home, 'source-policy.json');
    const previous = readJson(policyFile, {});
    const cachedRevocations = (previous.revoked ?? []).filter(validRevocation);
    const previousIds = previous.officialIds ?? [];
    let remote;
    this.registryError = null;
    if (this.registry.url) {
      try {
        remote = await remoteRegistry(this.registry, { fetch: this.fetch, publicKey: this.registryKey,
          reviewed: this.reviewedKey !== REVIEWED_KEY_PLACEHOLDER, reviewedKey: this.reviewedKey });
        this.#warned.delete('remote');
        if (remote.skipped.length) {
          await this.#warn('remote-skipped', 'These releases need a newer AgentHub and are hidden until you update AgentHub: ' +
            remote.skipped.map(({ id, version }) => id + ' ' + version).join(', ') + '.');
        } else this.#warned.delete('remote-skipped');
        if (remote.reviewedError) {
          this.registryError = 'The online reviewed list could not be loaded or verified.';
          await this.#warn('reviewed', this.registryError);
        } else this.#warned.delete('reviewed');
      } catch {
        this.registryError = 'The online Trac registry could not be loaded or verified. Using the bundled registry.';
        await this.#warn('remote', this.registryError);
      }
    }
    const selected = remote ? newerRegistry(remote, shipped) : shipped;
    const remoteIds = remote && selected === remote ? [...remote.officialIds].sort() : previousIds;
    const officialIds = new Set([...shipped.officialIds, ...remoteIds, ...(remote?.officialIds ?? [])]);
    const lastReviewedAt = previous.reviewedGeneratedAt ?? 0;
    const reviewed = remote?.reviewed?.generatedAt >= lastReviewedAt ? remote.reviewed : undefined;
    const received = reviewed?.revoked ?? new Map(cachedRevocations.map(entry => [releaseRef(entry), entry]));
    const revoked = new Map([...received].filter(([, entry]) => !officialIds.has(entry.id)));
    const next = { officialIds: remoteIds, revoked: [...revoked.values()], reviewedGeneratedAt: reviewed?.generatedAt ?? lastReviewedAt };
    if ((remoteIds.length || next.reviewedGeneratedAt || previousIds.length) && JSON.stringify(next) !== JSON.stringify(previous)) {
      writeJsonAtomic(policyFile, next);
    }
    const apps = new Map([...(reviewed?.apps ?? [])].filter(([, entry]) => !officialIds.has(entry.id)));
    return { releases: selected.releases, officialIds, revoked, reviewed: apps,
      ...(reviewed && { reviewedUrl: remote.reviewedUrl }) };
  }

  policy() {
    this.#checkingRegistry ??= this.#readRegistry().then(policy => {
      this.#lastPolicy = policy;
      return policy;
    }).finally(() => { this.#checkingRegistry = undefined; });
    return this.#checkingRegistry;
  }

  blockedReason(release, policy = this.#lastPolicy) {
    if (!policy) return;
    const official = release.sourceId === 'trac' && release.trust === 'verified';
    if (!official && policy.officialIds.has(release.manifest.id)) return OFFICIAL_ID_MESSAGE;
    const revocation = policy.revoked.get(releaseRef(release.manifest));
    if (revocation) return revokedMessage(revocation);
  }

  #applyPolicy(release, policy) {
    const key = releaseRef(release.manifest);
    const blocked = this.blockedReason(release, policy);
    if (blocked) return { ...release, blocked, revocation: policy.revoked.get(key) };
    const entry = !policy.officialIds.has(release.manifest.id) && policy.reviewed.get(key);
    return matchesReviewed(release, entry) ? { ...release, reviewed: entry } : release;
  }

  async requireAllowed(release) {
    const policy = await this.policy();
    const blocked = this.blockedReason(release, policy);
    if (blocked) throw new Error(blocked);
    if (release.trust === 'reviewed' && release.reviewed) {
      const current = policy.reviewed.get(releaseRef(release.manifest));
      const { reviewedAt, notes, ...attestation } = release.reviewed;
      const { reviewedAt: _at, notes: _notes, ...updated } = current ?? {};
      if (canonicalJson(attestation) !== canonicalJson(updated)) {
        throw new Error('The Reviewed by Trac entry changed or is unavailable. Create a new install plan.');
      }
    }
  }

  // A list entry only attests the exact bytes. Installation verifies its own download again.
  async catalogTrust(release, { maxBytes = ARCHIVE_LIMIT, timeoutMs = ARCHIVE_TIMEOUT } = {}) {
    if (!release.reviewed) return release.trust;
    const { archiveSha256, source: { repo, tag } } = release.reviewed;
    const url = githubArchive(repo, tag);
    const key = url + '#' + archiveSha256 + ':' + maxBytes + ':' + timeoutMs;
    if (!this.#checkingArchives.has(key)) {
      const work = this.#queueReviewed(async () => {
        try {
          const hash = createHash('sha256');
          const response = await request(this.fetch, url, { timeoutMs });
          for await (const chunk of boundedResponseChunks(response, maxBytes)) hash.update(chunk);
          return hash.digest('hex') === archiveSha256;
        } catch { return false; }
      });
      this.#checkingArchives.set(key, work);
      void work.finally(() => this.#checkingArchives.delete(key));
    }
    return await this.#checkingArchives.get(key) ? 'reviewed' : release.trust;
  }

  #queueReviewed(run) {
    const lane = this.#nextReviewedLane;
    this.#nextReviewedLane = (lane + 1) % this.#reviewedLanes.length;
    const work = this.#reviewedLanes[lane].then(run);
    this.#reviewedLanes[lane] = work.catch(() => {});
    return work;
  }

  async #reviewedReleases(policy, { id } = {}) {
    const entries = [...policy.reviewed.values()].filter(entry => !id || entry.id === id);
    const results = await Promise.allSettled(entries.map(entry => this.#queueReviewed(async () => {
      const { repo, tag } = entry.source;
      const [release] = await this.github.manifests(repo, REVIEWED_SOURCE_ID, { tag });
      if (!release || !matchesReviewed(release, entry)) throw new Error('The manifest no longer matches ' + releaseRef(entry) + '.');
      return release;
    })));
    const errors = results.filter(result => result.status === 'rejected');
    const releases = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    if (!id) this.sourceStatus.set(REVIEWED_SOURCE_ID, {
      count: new Set(releases.map(release => release.manifest.id)).size,
      lastError: errors.length ? errors[0].reason.message : null,
    });
    return releases;
  }

  async #url(source) {
    const archive = httpsUrl(source.url);
    const sidecar = new URL('agenthub.json', archive);
    const manifest = requireManifest(await jsonResponse(await request(this.fetch, sidecar)));
    if (manifest.source.type !== 'url' || httpsUrl(manifest.source.url).href !== archive.href) {
      throw new Error('The manifest describes a different archive URL.');
    }
    const signatureUrl = new URL('agenthub.sig', archive);
    const response = await request(this.fetch, signatureUrl);
    let signature;
    if (response.status === 404) await response.body?.cancel();
    else signature = await responseBytes(response, 1024);
    return [{ manifest, trust: 'community', sourceId: source.id, signature }];
  }

  async #local(source) {
    const path = await realpath(source.path);
    const file = join(path, 'agenthub.json');
    const stat = await lstat(file);
    if (!(await lstat(path)).isDirectory() || !stat.isFile() || stat.size > METADATA_LIMIT) {
      throw new Error('A local source must be a directory with a root agenthub.json file.');
    }
    const raw = readJson(file);
    const manifest = requireManifest({ ...raw, source: { type: 'local', path } });
    return [{ manifest, trust: 'community', sourceId: source.id }];
  }

  async #sourceReleases(source, options, policy) {
    switch (source.type) {
      case 'reviewed': return this.#reviewedReleases(policy, options);
      case 'trac': return source.id === 'trac' ? policy.releases
        : (await registryReleases(source, { fetch: this.fetch, publicKey: this.registryKey }))
          .map(release => ({ ...release, trust: 'community', knownFindings: [] }));
      case 'github': return this.github.manifests(source.repo, source.id, options);
      case 'url': return this.#url(source);
      case 'local': return this.#local(source);
      default: throw new Error('This source type is not supported.');
    }
  }

  async releases(source, options = {}) {
    const policy = await (options.policy ?? this.policy());
    const records = (await this.#sourceReleases(source, options, policy)).map(release => this.#applyPolicy(release, policy));
    return options.includeBlocked ? records : records.filter(release => !release.blocked);
  }

  async #loadSource(source, options = {}) {
    try {
      const releases = await this.releases(source, { ...options, includeBlocked: true });
      const count = new Set(releases.map(release => release.manifest.id)).size;
      const lastError = (source.id === 'trac' && this.registryError) ||
        releases.find(release => release.blocked === OFFICIAL_ID_MESSAGE)?.blocked || null;
      if (source.type !== 'reviewed') this.sourceStatus.set(source.id, { count, lastError });
      return releases;
    } catch (error) {
      this.sourceStatus.set(source.id, { count: 0, lastError: error.message });
      throw error;
    }
  }

  async catalog(options = {}) {
    const policy = options.policy ?? this.policy();
    const sources = await this.catalogSources(policy);
    const results = await Promise.allSettled(sources.map(source => this.#loadSource(source, { ...options, policy })));
    this.errors = results.flatMap((result, i) => result.status === 'rejected' ? [{ sourceId: sources[i].id, error: result.reason }] : []);
    if (results[0].status === 'rejected') throw results[0].reason;
    const rows = results.flatMap(result => result.status === 'fulfilled' ? result.value.filter(release =>
      options.includeBlocked || !release.blocked) : []);
    const configured = new Set(rows.filter(row => row.sourceId !== REVIEWED_SOURCE_ID && row.manifest.source.type === 'github')
      .map(githubReleaseKey));
    return rows.filter(row => row.sourceId !== REVIEWED_SOURCE_ID || !configured.has(githubReleaseKey(row)));
  }

  async resolve(ref, preferredSourceId) {
    if (typeof ref !== 'string' || !ref.trim()) throw new Error('Enter an app ID or release source.');
    let candidates;
    if (ref.startsWith('github:')) {
      const match = ref.slice(7).match(/^([^@]+)(?:@(.+))?$/);
      if (!match) throw new Error('Use github:owner/repo or github:owner/repo@tag.');
      const source = parseSource('github:' + match[1]);
      candidates = await this.releases(source, { tag: match[2], includeBlocked: true });
    } else if (ref.startsWith('https://') || ref.startsWith('local:')) {
      const source = parseSource(ref);
      candidates = await this.releases(source, { includeBlocked: true });
    } else {
      const [id, version, extra] = ref.split('@');
      if (!/^[a-z0-9-]{2,40}$/.test(id) || extra !== undefined || version === '') throw new Error('Use an app ID or id@version.');
      candidates = (await this.catalog({ id, all: version !== undefined, includePrerelease: version !== undefined, includeBlocked: true })).filter(item =>
        item.manifest.id === id && (version === undefined || item.manifest.version === version) &&
        (!preferredSourceId || item.sourceId === preferredSourceId));
      if (!candidates.length && this.errors.length) throw new Error('App release not found. Some sources could not be checked.');
    }
    candidates.sort((a, b) => Number(b.trust === 'verified') - Number(a.trust === 'verified') || descending(a, b) ||
      Number(Boolean(b.reviewed)) - Number(Boolean(a.reviewed)));
    if (!candidates.length) throw new Error('No matching app release was found.');
    const allowed = candidates.find(candidate => !candidate.blocked);
    if (!allowed) throw new Error(candidates[0].blocked);
    return allowed;
  }
}

// One view of a source for the page and for agents: name, kind and what its apps are trusted as.
export function sourceView(source, { count = 0, lastError = null } = {}) {
  const reviewed = source.id === REVIEWED_SOURCE_ID;
  const builtIn = source.id === 'trac' || reviewed;
  const name = source.name ?? (reviewed ? 'Reviewed by Trac' : builtIn ? 'Trac Systems' : source.repo ?? source.path ?? new URL(source.url).hostname);
  return { id: source.id, type: source.type, ...(source.repo && { repo: source.repo }), name,
    url: source.url ?? (builtIn ? 'Bundled with AgentHub' : source.repo ? 'https://github.com/' + source.repo : 'local:' + source.path),
    trust: reviewed ? 'reviewed' : builtIn ? 'verified' : 'community', builtIn, count, lastError };
}
