import { join } from 'node:path';
import { requireManifest } from '../manifest/validate.mjs';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { request, httpsUrl, responseBytes, METADATA_LIMIT } from './http.mjs';
import { sha256 } from './signatures.mjs';

export const REPO = /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/i;
const LIST_MAX_AGE_MS = 60 * 60 * 1000;
const API = 'https://api.github.com';
const validRelease = release => Boolean(release && !release.draft && typeof release.tag_name === 'string');
const apiDenied = response => response.status === 403 || response.status === 429;
function apiDenial(response) {
  if (response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')) {
    return new Error('GitHub’s release limit has been reached. Try again later.');
  }
  return new Error('The server returned HTTP ' + response.status + '.');
}

function encodedTag(repo, tag) {
  if (!REPO.test(repo) || typeof tag !== 'string' || !tag || /^\.{1,2}$/.test(tag)) {
    throw new Error('The GitHub release reference is invalid.');
  }
  return encodeURIComponent(tag);
}

export function githubArchive(repo, tag) {
  return 'https://codeload.github.com/' + repo + '/legacy.tar.gz/refs/tags/' + encodedTag(repo, tag);
}

function releaseManifest(bytes, repo, tag, sourceId, manifestSha256 = sha256(bytes)) {
  const manifest = requireManifest(JSON.parse(bytes.toString('utf8')));
  if (manifest.source.type !== 'github' || manifest.source.repo.toLowerCase() !== repo.toLowerCase() ||
      manifest.source.tag !== tag) throw new Error('The manifest describes a different GitHub release.');
  return { manifest, manifestSha256, sourceId, trust: 'community', releaseNotes: '', security: false };
}

function apiJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('GitHub did not return valid release metadata.'); }
}

export class GitHubReleases {
  #cache = new Map();
  #inFlight = new Map();

  constructor(fetch, { cacheDir, now = Date.now } = {}) {
    this.fetch = fetch;
    this.cacheDir = cacheDir;
    this.now = now;
  }

  #file(key) { return join(this.cacheDir, sha256(key) + '.json'); }

  #read(key) {
    if (!this.cacheDir) return;
    try { return readJson(this.#file(key), null); }
    catch { /* A damaged or unreadable cache can be replaced on the next download. */ }
  }

  #remember(key, value, diskValue = value) {
    this.#cache.set(key, value);
    if (!this.cacheDir) return;
    try { writeJsonAtomic(this.#file(key), diskValue); }
    catch { /* The in-memory result remains available if the cache cannot be written. */ }
  }

  #once(key, load) {
    if (!this.#inFlight.has(key)) {
      this.#inFlight.set(key, load().finally(() => this.#inFlight.delete(key)));
    }
    return this.#inFlight.get(key);
  }

  async #api(repo, path, headers) {
    const token = process.env.AGENT_HUB_GITHUB_TOKEN;
    try {
      return await request(this.fetch, API + '/repos/' + repo + path, {
        headers, ...(token && { initialHeaders: { authorization: 'Bearer ' + token } }),
      });
    } catch { throw new Error('GitHub could not be reached to check releases.'); }
  }

  #listKey(repo) { return JSON.stringify(['list', repo.toLowerCase()]); }

  #cachedList(key) {
    const cached = this.#cache.get(key) ?? this.#read(key);
    if (Number.isFinite(cached?.fetchedAt) && Array.isArray(cached.releases) && cached.releases.every(validRelease) &&
        (cached.etag === null || typeof cached.etag === 'string')) {
      this.#cache.set(key, cached);
      return cached;
    }
  }

  async list(repo, { onError } = {}) {
    if (!REPO.test(repo)) throw new Error('Use a GitHub repository in owner/repo form.');
    const key = this.#listKey(repo);
    const cached = this.#cachedList(key);
    const age = cached && this.now() - cached.fetchedAt;
    if (cached && age >= 0 && age < LIST_MAX_AGE_MS) return cached.releases;
    const { releases, error } = await this.#once(key, () => this.#loadList(repo, key, cached));
    if (error) onError?.(error);
    return releases;
  }

  async #loadList(repo, key, cached) {
    const headers = { accept: 'application/vnd.github+json' };
    if (cached?.etag) headers['if-none-match'] = cached.etag;
    let response, bytes;
    try {
      response = await this.#api(repo, '/releases?per_page=30', headers);
      if (apiDenied(response)) {
        await response.body?.cancel();
        throw apiDenial(response);
      }
      if (response.ok) bytes = await responseBytes(response, METADATA_LIMIT);
    } catch (error) {
      if (!cached) throw error;
      return { releases: cached.releases, error };
    }

    let releases;
    let etag = response.headers.get('etag');
    if (response.status === 304 && cached) {
      releases = cached.releases;
      etag ??= cached.etag;
    } else {
      if (!response.ok) await responseBytes(response, METADATA_LIMIT);
      releases = apiJson(bytes);
      if (!Array.isArray(releases)) throw new Error('GitHub did not return a release list.');
      releases = releases.filter(validRelease);
    }
    const result = { releases, etag, fetchedAt: this.now() };
    this.#remember(key, result);
    return result;
  }

  async atTag(repo, tag) {
    const encoded = encodedTag(repo, tag);
    const key = JSON.stringify(['tag', repo.toLowerCase(), tag]);
    const cached = this.#cache.get(key) ?? this.#read(key);
    if (validRelease(cached) && cached.tag_name === tag) {
      this.#cache.set(key, cached);
      return cached;
    }
    const listed = this.#cachedList(this.#listKey(repo))?.releases.find(release => release.tag_name === tag);
    if (listed) {
      this.#remember(key, listed);
      return listed;
    }
    return this.#once(key, async () => {
      const response = await this.#api(repo, '/releases/tags/' + encoded);
      if (response.status === 404 || apiDenied(response)) {
        await response.body?.cancel();
        if (apiDenied(response)) throw apiDenial(response);
        return;
      }
      const release = apiJson(await responseBytes(response, METADATA_LIMIT));
      if (validRelease(release) && release.tag_name === tag) {
        this.#remember(key, release);
        return release;
      }
    });
  }

  async reviewedManifest(repo, tag, expectedHash, sourceId) {
    const encoded = encodedTag(repo, tag);
    const key = JSON.stringify(['reviewed', repo.toLowerCase(), tag, expectedHash]);
    if (this.#cache.has(key)) return { ...this.#cache.get(key), sourceId };
    const candidate = await this.#once(key, async () => {
      const cached = this.#read(key);
      if (typeof cached === 'string' && cached.length <= 4 * Math.ceil(METADATA_LIMIT / 3)) {
        const bytes = Buffer.from(cached, 'base64');
        if (bytes.length <= METADATA_LIMIT && sha256(bytes) === expectedHash) {
          const release = releaseManifest(bytes, repo, tag, sourceId, expectedHash);
          this.#cache.set(key, release);
          return release;
        }
      }
      const url = 'https://github.com/' + repo + '/releases/download/' + encoded + '/agenthub.json';
      const bytes = await responseBytes(await request(this.fetch, url), METADATA_LIMIT);
      if (sha256(bytes) !== expectedHash) throw new Error('The reviewed manifest checksum does not match.');
      const release = releaseManifest(bytes, repo, tag, sourceId, expectedHash);
      this.#remember(key, release, bytes.toString('base64'));
      return release;
    });
    return { ...candidate, sourceId };
  }

  // The next list() asks GitHub again (with the saved ETag), but the saved releases stay usable if that fails.
  #expireList(repo) {
    const key = this.#listKey(repo);
    const cached = this.#cachedList(key);
    if (cached) this.#remember(key, { ...cached, fetchedAt: 0 });
  }

  async manifests(repo, sourceId, { tag, installedVersion, releases, all = false, includePrerelease = false, onError } = {}) {
    const listed = !releases && !tag;
    if (!releases) {
      if (tag) {
        const release = await this.atTag(repo, tag);
        releases = release ? [release] : [];
      } else {
        releases = await this.list(repo, { onError });
      }
    }
    const candidates = [];
    for (const release of releases) {
      if (tag ? release.tag_name !== tag : release.prerelease && !includePrerelease) continue;
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const manifestAsset = assets.find(asset => asset.name === 'agenthub.json');
      if (!manifestAsset) continue;
      if (installedVersion && release.tag_name.replace(/^v/, '') === installedVersion) continue;
      let manifest;
      try {
        const bytes = await responseBytes(await request(this.fetch, manifestAsset.browser_download_url), METADATA_LIMIT);
        manifest = releaseManifest(bytes, repo, release.tag_name, sourceId);
      } catch (error) {
        if (!listed) throw error;
        // A publisher can delete or replace a release's agenthub.json after GitHub listed it, or publish a broken
        // one. Skip that release instead of failing the whole list (which hid every other update), and ask GitHub
        // for a fresh list next time.
        this.#expireList(repo);
        onError?.(new Error(`${repo} ${release.tag_name}: ${error.message}`));
        continue;
      }
      const signature = assets.find(asset => asset.name === 'agenthub.sig');
      candidates.push({
        ...manifest,
        releaseNotes: typeof release.body === 'string' ? release.body : '',
        security: release.security_advisory === true || !!release.security_advisory?.ghsa_id || release.security === true,
        ...(signature && { signatureUrl: httpsUrl(signature.browser_download_url).href }),
      });
      if (!all) break;
    }
    return candidates;
  }
}
