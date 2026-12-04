import { createHash, createPublicKey, verify } from 'node:crypto';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function verifyDigest(bytes, expected) {
  const actual = sha256(bytes);
  if (typeof expected !== 'string' || !/^[a-f\d]{64}$/i.test(expected) || actual !== expected.toLowerCase()) {
    throw new Error('The release checksum does not match.');
  }
  return actual;
}

function keyObject(key) {
  if (typeof key !== 'string') return createPublicKey({ key: key.export({ type: 'spki', format: 'der' }), type: 'spki', format: 'der' });
  if (!key.startsWith('ed25519:')) return createPublicKey(key);
  let der = Buffer.from(key.slice(8), 'base64');
  if (der.length === 32) der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), der]);
  return createPublicKey({ key: der, type: 'spki', format: 'der' });
}

export function verifySignature(bytes, signature, publicKey, label = 'The release signature') {
  try {
    const key = keyObject(publicKey);
    const text = typeof signature === 'string' ? signature : signature.toString('utf8').trim();
    const sig = Buffer.isBuffer(signature) && signature.length === 64 ? signature : Buffer.from(text, 'base64');
    if (sig.length === 64 && key.asymmetricKeyType === 'ed25519' && verify(null, bytes, key, sig)) return;
  } catch {}
  throw new Error(label + ' could not be verified.');
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export const releaseSignatureBytes = manifest => Buffer.from(canonicalJson(manifest) + '\n' + manifest.source.sha256.toLowerCase());
