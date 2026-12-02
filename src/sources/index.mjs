import { resolve, basename, isAbsolute, join } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { hubPaths } from '../paths.mjs';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { compareVersions } from '../manifest/semver.mjs';
import { requireManifest } from '../manifest/validate.mjs';
import { GitHubReleases, REPO } from './github.mjs';
import { BUNDLED_REGISTRY, bundledRegistry, newerRegistry, registryReleases, remoteRegistry, TRAC_INDEX_URL } from './registry.mjs';
import { jsonResponse, request, httpsUrl, responseBytes, METADATA_LIMIT } from './http.mjs';
import { sha256 } from './signatures.mjs';

const idFor = (type, value) => type + '-' + sha256(value).slice(0, 16);
const descending = (a, b) => compareVersions(b.manifest.version, a.manifest.version);
const githubId = repo => idFor('github', repo.toLowerCase());

export function parseSource(input) {
  if (typeof input !== 'string') throw new Error('A source URL is required.');
  if (input.startsWith('local:')) {
    const path = input.slice(6);
    if (!isAbsolute(path)) throw new Error('Use an absolute path for a local source.');
    return { id: idFor('local', resolve(path)), type: 'local', path: resolve(path) };
  }
  if (input.startsWith('github:')) {
    const repo = input.slice(7);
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
  #warned = new Set();

  constructor({
    paths = hubPaths(), fetch = globalThis.fetch, activity,
    registry = process.env.TRAC_INDEX_URL === 'off' ? null : process.env.TRAC_INDEX_URL || TRAC_INDEX_URL,
    registryKey, bundled = BUNDLED_REGISTRY,
  } = {}) {
    this.paths = paths;
    this.fetch = fetch;
    this.activity = activity;
    this.registry = { id: 'trac', type: 'trac', ...(typeof registry === 'string' ? { url: registry }
      : registry && { url: registry.url, signatureUrl: registry.signatureUrl }) };
    this.registryKey = registryKey;
    this.bundled = bundled;
    this.github = new GitHubReleases(fetch);
    this.errors = [];
  }

  list() {
    const added = readJson(this.paths.sources, []);
    if (!Array.isArray(added)) throw new Error('The hub source list has an unsupported format.');
    return [this.registry, ...added.filter(entry => entry.id !== 'trac')];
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
    if (id === 'trac') throw new Error('The built-in Trac registry cannot be removed.');
    const sources = this.list().filter(entry => entry.id !== 'trac');
    const next = sources.filter(entry => entry.id !== id);
    if (next.length !== sources.length) writeJsonAtomic(this.paths.sources, next);
    return next.length !== sources.length;
  }

  async refresh(id) {
    const source = this.list().find(entry => entry.id === id);
    if (!source) throw new Error('That source could not be found.');
    return { id, releases: (await this.releases(source)).length };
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
    if (!this.registry.url) return shipped.releases;
    try {
      const remote = await remoteRegistry(this.registry, { fetch: this.fetch, publicKey: this.registryKey });
      this.#warned.delete('remote');
      if (remote.skipped?.length) {
        await this.#warn('remote-skipped', 'These releases need a newer AgentHub and are hidden until you update AgentHub: ' +
          remote.skipped.map(({ id, version }) => id + ' ' + version).join(', ') + '.');
      } else this.#warned.delete('remote-skipped');
      return newerRegistry(remote, shipped).releases;
    } catch {
      await this.#warn('remote', 'The online Trac registry could not be loaded or verified. Using the bundled registry.');
      return shipped.releases;
    }
  }

  #registryReleases() {
    this.#checkingRegistry ??= this.#readRegistry().finally(() => { this.#checkingRegistry = undefined; });
    return this.#checkingRegistry;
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

  releases(source, options = {}) {
    switch (source.type) {
      case 'trac': return source.id === 'trac' ? this.#registryReleases()
        : registryReleases(source, { fetch: this.fetch, publicKey: this.registryKey });
      case 'github': return this.github.manifests(source.repo, source.id, options);
      case 'url': return this.#url(source);
      case 'local': return this.#local(source);
      default: throw new Error('This source type is not supported.');
    }
  }

  async catalog(options = {}) {
    const sources = this.list();
    const results = await Promise.allSettled(sources.map(async source => this.releases(source, options)));
    this.errors = results.flatMap((result, i) => result.status === 'rejected' ? [{ sourceId: sources[i].id, error: result.reason }] : []);
    if (results[0].status === 'rejected') throw results[0].reason;
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  }

  async resolve(ref, preferredSourceId) {
    if (typeof ref !== 'string' || !ref.trim()) throw new Error('Enter an app ID or release source.');
    let candidates;
    if (ref.startsWith('github:')) {
      const match = ref.slice(7).match(/^([^@]+)(?:@(.+))?$/);
      if (!match) throw new Error('Use github:owner/repo or github:owner/repo@tag.');
      const source = parseSource('github:' + match[1]);
      candidates = await this.releases(source, { tag: match[2] });
    } else if (ref.startsWith('https://') || ref.startsWith('local:')) {
      const source = parseSource(ref);
      candidates = await this.releases(source);
    } else {
      const [id, version, extra] = ref.split('@');
      if (!/^[a-z0-9-]{2,40}$/.test(id) || extra !== undefined || version === '') throw new Error('Use an app ID or id@version.');
      candidates = (await this.catalog({ all: version !== undefined, includePrerelease: version !== undefined })).filter(item =>
        item.manifest.id === id && (version === undefined || item.manifest.version === version) &&
        (!preferredSourceId || item.sourceId === preferredSourceId));
      if (!candidates.length && this.errors.length) throw new Error('App release not found. Some sources could not be checked.');
    }
    candidates.sort((a, b) => Number(b.trust === 'verified') - Number(a.trust === 'verified') || descending(a, b));
    if (!candidates.length) throw new Error('No matching app release was found.');
    return candidates[0];
  }
}
