import { generateKeyPairSync, sign } from 'node:crypto';
import { sha256 } from '../../src/sources/signatures.mjs';
import { fixtureManifest, tarFixture } from './fixtures.mjs';

export const repo = 'fixture-owner/reviewed-app';
export const reviewedAt = '2026-12-01T10:00:00Z';
const generatedAt = '2099-12-01T12:00:00Z';
export const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><circle r="15"/></svg>';
export const native = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 0, 0, 0]);
export const nativePath = 'bin/example';
export const archiveUrl = 'https://downloads.fixture.invalid/releases/sample.tgz';
export const registry = 'https://github.com/fixture-owner/apps/releases/latest/download/index.json';
const pinned = '/fixture-owner/apps/releases/download/list-1/';

export function releaseFixture(version = '1.0.0', { id = 'fixture-app', url, files = {}, overrides = {} } = {}) {
  const tag = 'v' + version;
  const source = url ? { type: 'url', url } : { type: 'github', repo, tag };
  const embedded = fixtureManifest(source, { id, version, icon: 'assets/icon.svg', ...overrides });
  const archive = tarFixture(Object.entries({
    'agenthub.json': JSON.stringify(embedded), 'index.mjs': 'console.log(JSON.stringify({ running: false }));\n',
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { name: id, version } } }),
    'assets/icon.svg': icon, ...files,
  }).map(([path, contents]) => ({ path: 'source/' + path, contents })));
  const manifest = { ...embedded, source: { ...source, sha256: sha256(archive) } };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const entry = { id, version, source, archiveSha256: sha256(archive), manifestSha256: sha256(bytes), reviewedAt };
  const githubRelease = { tag_name: tag, assets: [{ name: 'agenthub.json', browser_download_url: 'https://assets.fixture.invalid/' + tag }] };
  return { manifest, bytes, archive, entry, githubRelease };
}

export function reviewedFixture({ releases = [], urlRelease, official = [] } = {}) {
  const officialKey = generateKeyPairSync('ed25519');
  const reviewedKey = generateKeyPairSync('ed25519');
  const officialBytes = Buffer.from(JSON.stringify({ version: 1, generatedAt, apps: official }));
  const officialSignature = sign(null, officialBytes, officialKey.privateKey);
  const requests = [];
  let reviewedBytes, reviewedSignature, mode;
  const setReviewed = ({ apps = [], revoked = [], status = 'valid', at = generatedAt } = {}) => {
    reviewedBytes = Buffer.from(JSON.stringify({ version: 1, generatedAt: at, apps, revoked }));
    reviewedSignature = sign(null, reviewedBytes, status === 'invalid' ? officialKey.privateKey : reviewedKey.privateKey);
    mode = status;
  };
  setReviewed();
  const fetch = async (value, { method } = {}) => {
    requests.push(value);
    const url = new URL(value);
    const path = url.pathname;
    if (path === '/fixture-owner/apps/releases/latest' && method === 'HEAD') {
      return new Response(null, { status: 302, headers: { location: '/fixture-owner/apps/releases/tag/list-1' } });
    }
    if (path === pinned + 'index.json') return new Response(officialBytes);
    if (path === pinned + 'index.json.sig') return new Response(officialSignature);
    if (path === pinned + 'reviewed.json' && mode !== 'legacy') return new Response(reviewedBytes);
    if (path === pinned + 'reviewed.json.sig' && mode !== 'missing-signature') return new Response(reviewedSignature);
    if (url.hostname === 'api.github.com' && path === '/repos/' + repo + '/releases') {
      return Response.json(releases.map(release => release.githubRelease), { headers: { etag: '"fixture"' } });
    }
    if (url.hostname === 'api.github.com' && path.startsWith('/repos/' + repo + '/releases/tags/')) {
      const release = releases.find(release => path.endsWith('/' + release.githubRelease.tag_name));
      if (release) return Response.json(release.githubRelease);
    }
    const reviewed = releases.find(release => release.entry.source.type === 'github' &&
      path === '/' + release.entry.source.repo + '/releases/download/' + encodeURIComponent(release.entry.source.tag) + '/agenthub.json');
    if (reviewed && url.hostname === 'github.com') return new Response(reviewed.bytes);
    const hit = releases.find(release => path.endsWith('/' + release.githubRelease.tag_name));
    if (hit && url.hostname === 'assets.fixture.invalid') return new Response(hit.bytes);
    if (hit && url.hostname === 'codeload.github.com' && path.startsWith('/' + repo + '/legacy.tar.gz/refs/tags/')) {
      return new Response(hit.archive);
    }
    if (url.hostname === 'raw.githubusercontent.com' && path === '/' + repo + '/refs/tags/v1.0.0/assets/icon.svg') return new Response(icon);
    if (urlRelease && url.hostname === 'downloads.fixture.invalid') {
      if (value === urlRelease.manifest.source.url) return new Response(urlRelease.archive);
      if (path === '/releases/agenthub.json') return new Response(urlRelease.bytes);
      if (path === '/releases/assets/icon.svg') return new Response(icon);
    }
    return new Response(null, { status: 404 });
  };
  return { registry, registryKey: officialKey.publicKey, reviewedKey: reviewedKey.publicKey, fetch, setReviewed, requests };
}
