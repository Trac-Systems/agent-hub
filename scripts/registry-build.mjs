#!/usr/bin/env node
import { createPrivateKey, sign } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { acquirePid } from '../src/daemon/instance.mjs';
import { releaseArchiveUrl } from '../src/install/archive.mjs';
import { extractTarGz } from '../src/install/tar.mjs';
import { requireManifest } from '../src/manifest/validate.mjs';
import { download, METADATA_LIMIT } from '../src/sources/http.mjs';
import { verifyRegistryIndex } from '../src/sources/registry.mjs';
import { readKnownFindings } from '../src/security/known.mjs';
import { sha256 } from '../src/sources/signatures.mjs';

const REGISTRY = fileURLToPath(new URL('../registry/', import.meta.url));
const KEY_LIMIT = 16 * 1024;
const INDEX = 'index.json';
const SIGNATURE = 'index.json.sig';

export async function readBounded(file, limit, { privateKey = false } = {}) {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (privateKey ? constants.O_NOFOLLOW ?? 0 : 0);
  const handle = await open(file, flags);
  try {
    const stat = await handle.stat();
    if (privateKey && (stat.mode & 0o044)) throw new Error('The private key file must not be readable by group or other users.');
    if (!stat.isFile() || stat.size > limit) throw new Error('Expected a regular file within the size limit.');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error('The file exceeds the size limit.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await handle.close();
  }
}

export async function loadPrivateKey(keyFile) {
  const bytes = await readBounded(keyFile, KEY_LIMIT, { privateKey: true });
  try {
    const key = createPrivateKey(bytes);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
    return key;
  } catch {
    throw new Error('The key file must contain an Ed25519 private key in PEM format.');
  } finally {
    bytes.fill(0);
  }
}

async function existingOutput(path) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('The registry output path is already used by another file type.');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function writeSignedList(outputDir, bytes, signature, { indexName = INDEX, signatureName = SIGNATURE } = {}) {
  await mkdir(outputDir, { recursive: true });
  const temporary = await mkdtemp(join(outputDir, '.registry-build-'));
  try {
    await writeFile(join(temporary, indexName), bytes);
    if (signature) await writeFile(join(temporary, signatureName), signature);
    const release = acquirePid({ home: outputDir, pidFile: join(outputDir, '.registry-build.lock') });
    if (!release) throw new Error('Another registry build is writing to this directory.');
    try {
      const indexPath = join(outputDir, indexName);
      const signaturePath = join(outputDir, signatureName);
      const previousSignature = join(temporary, 'previous.sig');
      await existingOutput(indexPath);
      const hadSignature = await existingOutput(signaturePath);
      if (hadSignature) await link(signaturePath, previousSignature);
      if (signature) await rename(join(temporary, signatureName), signaturePath);
      else if (hadSignature) await rm(signaturePath);
      try { await rename(join(temporary, indexName), indexPath); }
      catch (error) {
        if (hadSignature) await rename(previousSignature, signaturePath);
        else await rm(signaturePath, { force: true });
        throw error;
      }
    } finally {
      release();
    }
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

// known/<app id>.json: findings the publisher has checked, each with rule, file and reason (shown as notes, never as stops).
async function readKnown(knownDir, id) {
  let bytes;
  try { bytes = await readBounded(join(knownDir, id + '.json'), METADATA_LIMIT); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return readKnownFindings(JSON.parse(bytes));
}

const GIT_RESOLVED = /^(?:git(?:\+[a-z]+)?:|github:|git@)/i;

/** Lockfile entries that npm installs from Git. npm repacks such a package on each machine and checks the gzip bytes,
 * which depend on that machine's Node build (11-30: Homebrew Node, zlib 1.2.12, refused intercom-dex 0.1.68 on a user's
 * Mac). A GitHub archive URL (codeload.github.com/<owner>/<repo>/tar.gz/<commit>) pins the same bytes everywhere. */
export async function gitDependencyLocks(manifest, archive) {
  // Release archives are gzip tarballs; anything else fails at install time on its own.
  if ((manifest.runtime?.type ?? 'node') !== 'node' || archive[0] !== 0x1f || archive[1] !== 0x8b) return [];
  const scratch = await mkdtemp(join(tmpdir(), 'agent-hub-locks-'));
  try {
    let root = join(scratch, 'release');
    await extractTarGz(archive, root);
    const top = await readdir(root, { withFileTypes: true });
    if (top.length === 1 && top[0].isDirectory()) root = join(root, top[0].name);
    const found = [];
    for (const project of ['.', ...(manifest.runtime?.npmProjects ?? [])]) {
      const file = posix.join(project, 'package-lock.json');
      let lock;
      try { lock = JSON.parse(await readFile(join(root, file), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw new Error('Could not read ' + file + ' of ' + manifest.id + '.'); }
      for (const [path, entry] of Object.entries(lock.packages ?? {})) {
        if (typeof entry?.resolved === 'string' && GIT_RESOLVED.test(entry.resolved)) found.push(file + ': ' + (path || '(root)'));
      }
    }
    return found;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function buildRegistry({
  manifestsDir = join(REGISTRY, 'manifests'), knownDir = join(manifestsDir, '..', 'known'), outputDir = REGISTRY, keyFile, unsigned = false, generatedAt,
  fetch = globalThis.fetch, archiveLimits,
} = {}) {
  if (unsigned && keyFile !== undefined) throw new Error('Use either --unsigned or --key-file.');
  const key = keyFile === undefined ? undefined : await loadPrivateKey(keyFile);
  const files = (await readdir(manifestsDir)).filter(file => file.endsWith('.json')).sort();
  if (!files.length || files.length > 500) throw new Error('Supply between 1 and 500 registry manifests.');
  const apps = [];
  const seen = new Set();
  const manifests = [];
  for (const file of files) {
    const bytes = await readBounded(join(manifestsDir, file), METADATA_LIMIT);
    let input;
    try { input = JSON.parse(bytes); }
    catch { throw new Error('Could not read a registry manifest as JSON.'); }
    const manifest = requireManifest(input, { allowSha256Placeholder: true });
    if (manifest.source.type === 'local') throw new Error('The registry cannot contain a local release.');
    const ref = manifest.id + '@' + manifest.version;
    if (seen.has(ref)) throw new Error('The registry already has a manifest for ' + ref + '.');
    seen.add(ref);
    manifests.push(manifest);
  }
  for (const manifest of manifests) {
    const archive = await download(fetch, releaseArchiveUrl(manifest.source), archiveLimits);
    const digest = sha256(archive);
    if (/^[a-f0-9]{64}$/.test(manifest.source.sha256 ?? '') && manifest.source.sha256 !== digest) {
      throw new Error('The release archive of ' + manifest.id + '@' + manifest.version + ' does not match its manifest checksum.');
    }
    const gitLocks = await gitDependencyLocks(manifest, archive);
    if (gitLocks.length) {
      throw new Error(manifest.id + '@' + manifest.version + ' installs packages from Git (' + gitLocks.slice(0, 3).join(', ') +
        '). npm repacks them on each machine and the checksum then depends on that machine\'s Node build. Pin the GitHub ' +
        'archive instead: https://codeload.github.com/<owner>/<repo>/tar.gz/<commit>.');
    }
    const copy = { ...manifest, source: { ...manifest.source, sha256: digest } };
    const knownFindings = await readKnown(knownDir, manifest.id);
    apps.push({ manifest: requireManifest(copy), ...(knownFindings.length && { knownFindings }) });
  }
  const bytes = Buffer.from(JSON.stringify({ version: 1, ...(generatedAt && { generatedAt }), apps }, null, 2) + '\n');
  if (bytes.length > METADATA_LIMIT) throw new Error('The registry index exceeds the size limit.');
  await writeSignedList(outputDir, bytes, key && sign(null, bytes, key));
  return { releases: apps.length };
}

export async function verifyRegistry({ outputDir = REGISTRY, keyFile } = {}) {
  if (!keyFile) throw new Error('Pass the Ed25519 public key file with --key-file.');
  const [bytes, signature, key] = await Promise.all([
    readBounded(join(outputDir, INDEX), METADATA_LIMIT),
    readBounded(join(outputDir, SIGNATURE), 1024),
    readBounded(keyFile, KEY_LIMIT),
  ]);
  const { apps } = verifyRegistryIndex(bytes, signature, key.toString('utf8').trim());
  for (const { manifest } of apps) {
    requireManifest(manifest);
    if (manifest.source.type === 'local') throw new Error('The registry cannot contain a local release.');
  }
  return { releases: apps.length };
}

async function main() {
  const { values } = parseArgs({ options: {
    'key-file': { type: 'string' }, 'manifests-dir': { type: 'string' }, 'known-dir': { type: 'string' }, 'generated-at': { type: 'string' }, 'out-dir': { type: 'string' },
    verify: { type: 'boolean' }, unsigned: { type: 'boolean' },
  } });
  if (values.verify && values.unsigned) throw new Error('Use either --verify or --unsigned.');
  const options = { keyFile: values['key-file'], manifestsDir: values['manifests-dir'], knownDir: values['known-dir'],
    generatedAt: values['generated-at'] === 'now' ? new Date().toISOString() : values['generated-at'], outputDir: values['out-dir'],
    unsigned: values.unsigned };
  const result = values.verify ? await verifyRegistry(options) : await buildRegistry(options);
  const action = values.verify ? 'Verified ' : options.keyFile ? 'Built and signed ' : 'Built unsigned index for ';
  console.log(action + result.releases + ' registry release(s).');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
