import { requireManifest } from '../manifest/validate.mjs';
import { jsonResponse, request, httpsUrl } from './http.mjs';

export const REPO = /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/i;

export function githubArchive(repo, tag) {
  if (!REPO.test(repo) || typeof tag !== 'string' || !tag || /^\.{1,2}$/.test(tag)) throw new Error('The GitHub release reference is invalid.');
  return 'https://api.github.com/repos/' + repo + '/tarball/' + encodeURIComponent(tag);
}

export class GitHubReleases {
  #cache = new Map();
  #inFlight = new Map();
  constructor(fetch) { this.fetch = fetch; }

  list(repo) {
    if (!REPO.test(repo)) throw new Error('Use a GitHub repository in owner/repo form.');
    const key = repo.toLowerCase();
    if (this.#inFlight.has(key)) return this.#inFlight.get(key);
    const promise = this.#load(repo, this.#cache.get(key)).then(result => {
      this.#cache.set(key, result);
      return result.releases;
    }).finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, promise);
    return promise;
  }

  async #load(repo, cached) {
    const headers = { accept: 'application/vnd.github+json' };
    if (cached?.etag) headers['if-none-match'] = cached.etag;
    const response = await request(this.fetch, 'https://api.github.com/repos/' + repo + '/releases?per_page=30', { headers });
    if (response.status === 304 && cached) return cached;
    if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
      await response.body?.cancel();
      throw new Error('GitHub’s release limit has been reached. Try again later.');
    }
    const releases = await jsonResponse(response);
    if (!Array.isArray(releases)) throw new Error('GitHub did not return a release list.');
    return { releases: releases.filter(release => !release.draft && typeof release.tag_name === 'string'), etag: response.headers.get('etag') };
  }

  async manifests(repo, sourceId, { tag, installedVersion, releases, all = false, includePrerelease = false } = {}) {
    releases ??= await this.list(repo);
    const candidates = [];
    for (const release of releases) {
      if (tag ? release.tag_name !== tag : release.prerelease && !includePrerelease) continue;
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const manifestAsset = assets.find(asset => asset.name === 'agenthub.json');
      if (!manifestAsset) continue;
      if (installedVersion && release.tag_name.replace(/^v/, '') === installedVersion) continue;
      const manifest = requireManifest(await jsonResponse(await request(this.fetch, manifestAsset.browser_download_url)));
      if (manifest.source.type !== 'github' || manifest.source.repo.toLowerCase() !== repo.toLowerCase() ||
          manifest.source.tag !== release.tag_name) throw new Error('The manifest describes a different GitHub release.');
      const signature = assets.find(asset => asset.name === 'agenthub.sig');
      candidates.push({
        manifest, sourceId, trust: 'community', releaseNotes: typeof release.body === 'string' ? release.body : '',
        security: release.security_advisory === true || !!release.security_advisory?.ghsa_id || release.security === true,
        ...(signature && { signatureUrl: httpsUrl(signature.browser_download_url).href }),
      });
      if (!all) break;
    }
    return candidates;
  }
}
