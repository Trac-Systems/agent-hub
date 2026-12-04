import { readFile } from 'node:fs/promises';
import { compareVersions } from '../manifest/semver.mjs';
import { requireManifest } from '../manifest/validate.mjs';
import { download, METADATA_LIMIT, httpsUrl } from './http.mjs';
import { verifyDigest, verifySignature } from './signatures.mjs';
import { readKnownFindings } from '../security/known.mjs';
import { remoteReviewedList } from './reviewed.mjs';

export const PINNED_TRAC_KEY = 'ed25519:KEJIom45FwmC0ECIrX0u6IlYctwAmh9S0nvnE3f1mek=';
// The signed app list is the latest release of Trac-Systems/agent-hub-apps (index.json + index.json.sig).
export const TRAC_INDEX_URL = 'https://github.com/Trac-Systems/agent-hub-apps/releases/latest/download/index.json';
export const BUNDLED_REGISTRY = new URL('../../registry/', import.meta.url);
const registryTimeout = 10_000;

export class BundledRegistryError extends Error {}

export function verifyRegistryIndex(bytes, signature, publicKey) {
  verifySignature(bytes, signature, publicKey, 'The Trac registry signature');
  const index = JSON.parse(bytes.toString('utf8'));
  if (index?.version !== 1 || !Array.isArray(index.apps) || index.apps.length > 500) {
    throw new Error('The Trac registry index has an unsupported format.');
  }
  return index;
}

export async function registryReleases(source, { fetch, publicKey = PINNED_TRAC_KEY }) {
  return (await remoteRegistry(source, { fetch, publicKey })).releases;
}

// GitHub caches each "latest/download" file on its own, so right after a list release the index and its signature
// can come from different releases. Resolve the latest release tag once, then read both files from that tag.
const LATEST = /^\/([\w.-]+)\/([\w.-]+)\/releases\/latest\/download\/([^/]+)$/;

async function pinLatest(url, fetch) {
  const match = url.hostname === 'github.com' && LATEST.exec(url.pathname);
  if (!match) return url;
  const response = await fetch(`https://github.com/${match[1]}/${match[2]}/releases/latest`,
    { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(registryTimeout) });
  await response.body?.cancel();
  const tag = /\/releases\/tag\/([^/?#]+)$/.exec(new URL(response.headers.get('location') ?? '', url).pathname)?.[1];
  if (!tag) throw new Error('The latest Trac registry release could not be found.');
  return new URL(`/${match[1]}/${match[2]}/releases/download/${tag}/${match[3]}`, url);
}

export async function remoteRegistry(source, { fetch, publicKey = PINNED_TRAC_KEY, reviewed = false, reviewedKey }) {
  if (!publicKey) throw new Error('The public key for the Trac registry has not been configured.');
  const indexUrl = await pinLatest(httpsUrl(source.url), fetch);
  const [bytes, signature] = await Promise.all([
    download(fetch, indexUrl, { maxBytes: METADATA_LIMIT, timeoutMs: registryTimeout }),
    download(fetch, new URL(source.signatureUrl ?? 'index.json.sig', indexUrl), { maxBytes: 1024, timeoutMs: registryTimeout }),
  ]);
  const index = verifyRegistryIndex(bytes, signature, publicKey);
  const registry = await readRegistry(index, source.id, fetch, indexUrl);
  if (reviewed) {
    try {
      registry.reviewed = await remoteReviewedList(indexUrl, { fetch, publicKey: reviewedKey, timeoutMs: registryTimeout });
      if (registry.reviewed) registry.reviewedUrl = new URL('reviewed.json', indexUrl).href;
    } catch (error) { registry.reviewedError = error; }
  }
  return registry;
}

export async function bundledRegistry(directory) {
  let bytes, signature;
  try {
    [bytes, signature] = await Promise.all([
      readFile(new URL('index.json', directory)), readFile(new URL('index.json.sig', directory)),
    ]);
  } catch (cause) {
    throw new BundledRegistryError('The bundled Trac registry could not be read. Reinstall AgentHub.', { cause });
  }
  try {
    if (bytes.length > METADATA_LIMIT || signature.length > 1024) throw new Error('The index exceeds the size limit.');
    return await readRegistry(verifyRegistryIndex(bytes, signature, PINNED_TRAC_KEY), 'trac');
  } catch (cause) {
    throw new BundledRegistryError('The bundled Trac registry could not be verified. Reinstall AgentHub.', { cause });
  }
}

// A newer release can use manifest fields this hub does not know yet. In the online list, such a release is
// skipped (and reported) instead of discarding the whole list: otherwise one new field hides every app and also the
// AgentHub update that would understand it (12-02: hubs 0.2.0-0.2.11 fell back to their bundled list for two days).
// Signature, checksum and format failures still reject the whole list.
async function readRegistry(index, sourceId, fetch, indexUrl) {
  const skipped = [];
  const officialIds = new Set();
  const releases = (await Promise.all(index.apps.map(async entry => {
    let manifest = entry.manifest;
    if (typeof manifest === 'string') {
      if (!indexUrl) throw new Error('The bundled Trac registry must include its manifests.');
      const bytes = await download(fetch, new URL(manifest, indexUrl), { maxBytes: METADATA_LIMIT, timeoutMs: registryTimeout });
      verifyDigest(bytes, entry.manifestSha256);
      manifest = JSON.parse(bytes.toString('utf8'));
    }
    if (typeof manifest?.id === 'string' && /^[a-z0-9-]{2,40}$/.test(manifest.id)) officialIds.add(manifest.id);
    try { requireManifest(manifest); }
    catch (error) {
      if (!indexUrl) throw error;
      skipped.push({ id: typeof manifest?.id === 'string' ? manifest.id.slice(0, 40) : '?',
        version: typeof manifest?.version === 'string' ? manifest.version.slice(0, 40) : '?', error: error.message });
      return null;
    }
    if (manifest.source.type === 'local') throw new Error('The Trac registry contains a local release.');
    return {
      manifest, sourceId, trust: 'verified', signature: entry.signature,
      releaseNotes: typeof entry.releaseNotes === 'string' ? entry.releaseNotes : '',
      security: entry.security === true,
      knownFindings: readKnownFindings(entry.knownFindings),
      ...(entry.signatureUrl && { signatureUrl: httpsUrl(indexUrl ? new URL(entry.signatureUrl, indexUrl) : entry.signatureUrl).href }),
    };
  }))).filter(Boolean);
  const generatedAt = typeof index.generatedAt === 'string' ? Date.parse(index.generatedAt) : 0;
  return { releases, skipped, officialIds, generatedAt: Number.isFinite(generatedAt) ? generatedAt : 0 };
}

function newestVersions(releases) {
  const versions = new Map();
  for (const { manifest: { id, version } } of releases) {
    if (!versions.has(id) || compareVersions(version, versions.get(id)) > 0) versions.set(id, version);
  }
  return versions;
}

export function newerRegistry(remote, bundled) {
  const shipped = newestVersions(bundled.releases);
  const incoming = newestVersions(remote.releases);
  let newerRelease = false;
  for (const [id, version] of incoming) {
    const order = shipped.has(id) ? compareVersions(version, shipped.get(id)) : 1;
    if (order < 0) return bundled;
    if (order > 0) newerRelease = true;
  }
  if (bundled.generatedAt && remote.generatedAt && remote.generatedAt < bundled.generatedAt) return bundled;
  return newerRelease || remote.generatedAt > bundled.generatedAt ? remote : bundled;
}
