import { SEMVER_PATTERN } from '../manifest/semver.mjs';
import { REPO } from './github.mjs';
import { request, responseBytes } from './http.mjs';
import { verifySignature } from './signatures.mjs';

// Release setup: replace this placeholder with the reviewed-list publisher's Ed25519 public key.
export const PINNED_REVIEWED_KEY = 'ed25519:gBYODvfS8fkuv5Dl2OO6IRrmucRYdNfEHoZ/QA9CUXw=';
export const REVIEWED_KEY_PLACEHOLDER = 'ed25519:REPLACE_ME';
export const REVIEWED_LABEL = 'Reviewed by Trac';
export const REVIEWED_LIMIT = 1024 * 1024;
export const REVIEWED_MAX_ENTRIES = 500;
export const MAX_NATIVE_FILES = 512;
const idPattern = /^[a-z0-9-]{2,40}$/;
const versionPattern = new RegExp(SEMVER_PATTERN);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const text = (value, max) => typeof value === 'string' && value.length <= max && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === (value.length === 20 ? value.slice(0, -1) + '.000Z' : value);
const ref = value => typeof value.id === 'string' && idPattern.test(value.id) &&
  typeof value.version === 'string' && value.version.length <= 100 && versionPattern.test(value.version);
export const releaseRef = ({ id, version }) => id + '@' + version;
export const nativeRelativePath = path => typeof path === 'string' && Buffer.byteLength(path) <= 1024 &&
  !/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
const nativeMap = value => object(value) && Object.keys(value).length <= MAX_NATIVE_FILES &&
  Object.entries(value).every(([path, hash]) => nativeRelativePath(path) && digest(hash));

export function validReviewedEntry(entry) {
  return fields(entry, ['id', 'version', 'source', 'archiveSha256', 'manifestSha256', 'reviewedAt', 'nativeFiles', 'notes']) &&
    ref(entry) && fields(entry.source, ['type', 'repo', 'tag']) && entry.source.type === 'github' &&
    text(entry.source.repo, 200) && REPO.test(entry.source.repo) && text(entry.source.tag, 255) && !/^\.{1,2}$/.test(entry.source.tag) &&
    digest(entry.archiveSha256) && digest(entry.manifestSha256) && date(entry.reviewedAt) &&
    (entry.nativeFiles === undefined || nativeMap(entry.nativeFiles)) && (entry.notes === undefined || text(entry.notes, 2000));
}

export function validRevocation(entry) {
  return fields(entry, ['id', 'version', 'reason', 'at']) && ref(entry) && text(entry.reason, 1000) && date(entry.at);
}

function entries(rows, valid, strict, preferNewest = false) {
  const found = new Map();
  const duplicates = new Set();
  for (const row of rows) {
    if (!valid(row)) {
      if (strict) throw new Error('The reviewed list contains an invalid entry.');
      continue;
    }
    const key = releaseRef(row);
    if (found.has(key) || duplicates.has(key)) {
      if (strict) throw new Error('The reviewed list has duplicate entries for ' + key + '.');
      if (preferNewest) {
        if (Date.parse(row.at) > Date.parse(found.get(key).at)) found.set(key, row);
      } else {
        found.delete(key);
        duplicates.add(key);
      }
    } else found.set(key, row);
  }
  return found;
}

export function verifyReviewedList(bytes, signature, publicKey, { strict = false } = {}) {
  if (bytes.length > REVIEWED_LIMIT) throw new Error('The reviewed list exceeds the size limit.');
  verifySignature(bytes, signature, publicKey, 'The reviewed list signature');
  const list = JSON.parse(bytes.toString('utf8'));
  if (!fields(list, ['version', 'generatedAt', 'apps', 'revoked']) || list.version !== 1 || !date(list.generatedAt) ||
      !Array.isArray(list.apps) || list.apps.length > REVIEWED_MAX_ENTRIES ||
      !Array.isArray(list.revoked) || list.revoked.length > REVIEWED_MAX_ENTRIES) {
    throw new Error('The reviewed list has an unsupported format.');
  }
  return {
    generatedAt: Date.parse(list.generatedAt),
    apps: entries(list.apps, validReviewedEntry, strict), revoked: entries(list.revoked, validRevocation, strict, true),
  };
}

export async function remoteReviewedList(indexUrl, { fetch, publicKey = PINNED_REVIEWED_KEY, timeoutMs }) {
  const data = await request(fetch, new URL('reviewed.json', indexUrl), { timeoutMs });
  if (data.status === 404) {
    await data.body?.cancel();
    return undefined;
  }
  const bytes = await responseBytes(data, REVIEWED_LIMIT);
  const signature = await responseBytes(await request(fetch, new URL('reviewed.json.sig', indexUrl), { timeoutMs }), 1024);
  return verifyReviewedList(bytes, signature, publicKey);
}

export function matchesReviewed(release, entry) {
  const { manifest, manifestSha256, trust } = release;
  return Boolean(entry && trust === 'community' && manifest.source.type === 'github' &&
    manifest.id === entry.id && manifest.version === entry.version &&
    manifest.source.repo.toLowerCase() === entry.source.repo.toLowerCase() && manifest.source.tag === entry.source.tag &&
    manifest.source.sha256.toLowerCase() === entry.archiveSha256 && manifestSha256 === entry.manifestSha256);
}

export const trustLabel = trust => trust === 'reviewed' ? { trustLabel: REVIEWED_LABEL } : {};
