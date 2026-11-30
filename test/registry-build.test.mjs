import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { buildRegistry, verifyRegistry } from '../scripts/registry-build.mjs';
import { run } from '../src/exec.mjs';
import { SHA256_PLACEHOLDER } from '../src/manifest/validate.mjs';
import { githubArchive } from '../src/sources/github.mjs';
import { PINNED_TRAC_KEY, registryReleases } from '../src/sources/registry.mjs';
import { sha256 } from '../src/sources/signatures.mjs';
import { fixtureManifest, json, tarFixture, tempHub } from './helpers/fixtures.mjs';

async function fixture(t) {
  const { directory } = await tempHub(t);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyFile = join(directory, 'private.pem');
  const publicFile = join(directory, 'public.pem');
  const manifestsDir = join(directory, 'manifests');
  const outputDir = join(directory, 'output');
  await mkdir(manifestsDir);
  await writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(publicFile, publicKey.export({ type: 'spki', format: 'pem' }));
  const git = { type: 'github', repo: 'fixture/archive', tag: 'v1.0.0', sha256: SHA256_PLACEHOLDER };
  const https = { type: 'url', url: 'https://fixture.invalid/archive.tar.gz', sha256: SHA256_PLACEHOLDER };
  const sources = new Map([
    [githubArchive(git.repo, git.tag), tarFixture([{ path: 'github.mjs', contents: 'export default true;' }])],
    [https.url, tarFixture([{ path: 'url.mjs', contents: 'export default true;' }])],
  ]);
  const gitManifest = fixtureManifest(git);
  await json(join(manifestsDir, 'first.json'), gitManifest);
  await json(join(manifestsDir, 'second.json'), fixtureManifest(https, { version: '1.0.1' }));
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    assert.ok(sources.has(url), 'Unexpected archive URL');
    return new Response(sources.get(url));
  };
  return { keyFile, publicFile, publicKey, manifestsDir, outputDir, sources, fetch, calls, gitManifest };
}

test('registry build pins the archives, signs exact index bytes and verifies with the public key', async t => {
  const setup = await fixture(t);
  const { keyFile, publicFile, publicKey, manifestsDir, outputDir, sources, fetch, calls, gitManifest } = setup;
  assert.deepEqual(await buildRegistry({ keyFile, manifestsDir, outputDir, fetch }), { releases: 2 });
  assert.deepEqual(calls, [...sources.keys()]);
  assert.deepEqual(JSON.parse(await readFile(join(manifestsDir, 'first.json'))), gitManifest);
  const options = { outputDir, keyFile: publicFile };
  assert.deepEqual(await verifyRegistry(options), { releases: 2 });
  const result = await run([process.execPath, 'scripts/registry-build.mjs', '--verify', '--key-file', publicFile,
    '--out-dir', outputDir]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Verified 2 registry releases?/);

  const releases = await registryReleases({ url: 'https://fixture.invalid/index.json', id: 'fixture' }, {
    publicKey,
    fetch: async url => new Response(await readFile(join(outputDir, new URL(url).pathname.slice(1)))),
  });
  assert.deepEqual(releases.map(release => [release.trust, release.manifest.source.sha256]),
    [...sources.values()].map(archive => ['verified', sha256(archive)]));
  const indexPath = join(outputDir, 'index.json');
  await writeFile(indexPath, Buffer.concat([await readFile(indexPath), Buffer.from(' ')]));
  await assert.rejects(verifyRegistry(options), /signature could not be verified/);
});

test('registry build refuses a shared private key and bounds archives before writing an index', async t => {
  const { keyFile, manifestsDir, outputDir, calls, fetch } = await fixture(t);
  const options = { keyFile, manifestsDir, outputDir, fetch };
  if (process.platform !== 'win32') {
    await chmod(keyFile, 0o640);
    await assert.rejects(buildRegistry(options), /must not be readable by group or other users/);
    assert.deepEqual(calls, []);
    await chmod(keyFile, 0o600);
  }
  await assert.rejects(buildRegistry({ ...options, archiveLimits: { maxBytes: 4 } }), /download exceeds the size limit/);
  await assert.rejects(stat(join(outputDir, 'index.json')), { code: 'ENOENT' });
});

test('the default registry key matches the published key', async () => {
  assert.equal(PINNED_TRAC_KEY, (await readFile(new URL('../registry/publisher-key.txt', import.meta.url), 'utf8')).trim());
});

test('an unsigned build writes the same index bytes and removes a superseded signature', async t => {
  const { keyFile, manifestsDir, outputDir, fetch } = await fixture(t);
  const options = { manifestsDir, outputDir, fetch };
  const index = join(outputDir, 'index.json');
  const signature = join(outputDir, 'index.json.sig');
  await buildRegistry({ ...options, keyFile });
  const signedBytes = await readFile(index);
  await assert.rejects(buildRegistry({ ...options, keyFile, unsigned: true }), /either --unsigned or --key-file/);
  assert.deepEqual(await buildRegistry({ ...options, unsigned: true }), { releases: 2 });
  assert.deepEqual(await readFile(index), signedBytes);
  await assert.rejects(stat(signature), { code: 'ENOENT' });
  assert.deepEqual(await buildRegistry(options), { releases: 2 });
  assert.deepEqual(await readFile(index), signedBytes);
  await assert.rejects(stat(signature), { code: 'ENOENT' });
});

test('registry build preserves a published signature when writing the index would fail', async t => {
  const { keyFile, manifestsDir, outputDir, fetch } = await fixture(t);
  await mkdir(join(outputDir, 'index.json'), { recursive: true });
  const signaturePath = join(outputDir, 'index.json.sig');
  await writeFile(signaturePath, 'previous signature');
  await assert.rejects(buildRegistry({ keyFile, manifestsDir, outputDir, fetch }), /already used by another file type/);
  assert.equal(await readFile(signaturePath, 'utf8'), 'previous signature');
  await assert.rejects(stat(join(outputDir, '.registry-build.lock')), { code: 'ENOENT' });
});

test('overlapping registry builds leave a verifiable index and signature', async t => {
  const { keyFile, publicFile, manifestsDir, outputDir, fetch } = await fixture(t);
  const options = { keyFile, manifestsDir, outputDir };
  const outcomes = await Promise.allSettled([
    buildRegistry({ ...options, fetch }),
    buildRegistry({ ...options, fetch: async () => new Response('different archive bytes') }),
  ]);
  assert.ok(outcomes.some(outcome => outcome.status === 'fulfilled'));
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') assert.match(outcome.reason.message, /Another registry build/);
  }
  assert.deepEqual(await verifyRegistry({ outputDir, keyFile: publicFile }), { releases: 2 });
});

test('registry build refuses a Node release whose lockfiles install packages from Git', async t => {
  const setup = await fixture(t);
  const lock = (resolved) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/dep': { version: '1.0.0', resolved } } });
  const archive = tarFixture([{ path: 'fixture-archive-1/peer/package-lock.json',
    contents: lock('git+ssh://git@github.com/fixture/dep.git#' + 'a'.repeat(40)) }]);
  const manifest = JSON.parse(await readFile(join(setup.manifestsDir, 'first.json')));
  manifest.runtime = { ...manifest.runtime, install: 'npm-ci', npmProjects: ['peer'] };
  await json(join(setup.manifestsDir, 'first.json'), manifest);
  setup.sources.set(githubArchive('fixture/archive', 'v1.0.0'), archive);
  await assert.rejects(buildRegistry({ keyFile: setup.keyFile, manifestsDir: setup.manifestsDir, outputDir: setup.outputDir, fetch: setup.fetch }),
    /installs packages from Git \(peer\/package-lock\.json: node_modules\/dep\)/);

  // The same dependency pinned as a GitHub archive is accepted.
  setup.sources.set(githubArchive('fixture/archive', 'v1.0.0'), tarFixture([{ path: 'fixture-archive-1/peer/package-lock.json',
    contents: lock('https://codeload.github.com/fixture/dep/tar.gz/' + 'a'.repeat(40)) }]));
  assert.deepEqual(await buildRegistry({ keyFile: setup.keyFile, manifestsDir: setup.manifestsDir, outputDir: setup.outputDir, fetch: setup.fetch }), { releases: 2 });
});
