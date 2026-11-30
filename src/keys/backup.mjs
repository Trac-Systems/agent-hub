import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { KeysError } from './error.mjs';

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_BACKUP_BYTES = 10 * 1024 * 1024;
export const MAX_PLAINTEXT_BYTES = Math.floor((MAX_BACKUP_BYTES - 1024) * 3 / 4);
export const MAX_RECORDS = 4096;
const derive = promisify(scrypt);
const kdf = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1 };
const algorithm = 'aes-256-gcm';
const aad = Buffer.from('AgentHub encrypted keys backup v1');
const encode = buffer => buffer.toString('base64');

export function decodeBase64(value, maxBytes) {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new KeysError('Invalid backup encoding.');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > maxBytes || encode(bytes) !== value) throw new KeysError('Invalid backup encoding.');
  return bytes;
}

export function checkPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || Buffer.byteLength(passphrase) > 1024 || [...passphrase].length < 10) {
    throw new KeysError('Enter a passphrase of at least 10 characters and at most 1024 UTF-8 bytes.');
  }
}

async function deriveKey(passphrase, salt) {
  return derive(passphrase, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 });
}

export async function encryptBackup(payload, passphrase) {
  checkPassphrase(passphrase);
  const plain = Buffer.from(JSON.stringify(payload));
  if (plain.length > MAX_PLAINTEXT_BYTES) throw new KeysError('This selection exceeds the 10 MiB backup limit. Back up fewer keys at a time.');
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = await deriveKey(passphrase, salt);
  try {
    const cipher = createCipheriv(algorithm, key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.from(JSON.stringify({
      version: 1, kdf: { ...kdf, salt: encode(salt) },
      cipher: { name: algorithm, nonce: encode(nonce), tag: encode(cipher.getAuthTag()) },
      ciphertext: encode(ciphertext),
    }) + '\n');
  } finally {
    key.fill(0);
    plain.fill(0);
  }
}

export async function decryptBackup(bytes, passphrase) {
  checkPassphrase(passphrase);
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BACKUP_BYTES) throw new KeysError('Upload an AgentHub backup up to 10 MiB.');
  let salt, nonce, tag, ciphertext;
  try {
    const envelope = JSON.parse(bytes.toString('utf8'));
    if (envelope.version !== 1 || Object.entries(kdf).some(([name, value]) => envelope.kdf?.[name] !== value) ||
        envelope.cipher?.name !== algorithm) throw new KeysError();
    salt = decodeBase64(envelope.kdf.salt, 16);
    nonce = decodeBase64(envelope.cipher.nonce, 12);
    tag = decodeBase64(envelope.cipher.tag, 16);
    ciphertext = decodeBase64(envelope.ciphertext, MAX_PLAINTEXT_BYTES);
    if (salt.length !== 16 || nonce.length !== 12 || tag.length !== 16 || !ciphertext.length) throw new KeysError();
  } catch {
    throw new KeysError('This file is not a supported AgentHub keys backup.');
  }
  const key = await deriveKey(passphrase, salt);
  let partial, plain;
  try {
    const decipher = createDecipheriv(algorithm, key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    partial = decipher.update(ciphertext);
    plain = Buffer.concat([partial, decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    throw new KeysError('Could not authenticate the backup. Check the passphrase and backup file.');
  } finally {
    key.fill(0);
    partial?.fill(0);
    plain?.fill(0);
  }
}
