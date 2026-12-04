import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildRegistry, verifyRegistry } from '../scripts/registry-build.mjs';
import { buildReviewedList, verifyBuiltReviewedList } from '../scripts/reviewed-build.mjs';
import { sha256 } from '../src/sources/signatures.mjs';
import { verifyReviewedList } from '../src/sources/reviewed.mjs';
import { tempHub } from './helpers/fixtures.mjs';
import { archiveUrl, native, nativePath, releaseFixture, reviewedAt, reviewedFixture } from './helpers/reviewed-fixture.mjs';

async function key(directory, name) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyFile = join(directory, name + '.pem');
  const publicFile = join(directory, name + '.pub');
  await Promise.all([
    writeFile(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 }),
    writeFile(publicFile, publicKey.export({ format: 'pem', type: 'spki' })),
  ]);
  return { keyFile, publicFile, publicKey };
}

async function publisherFixture(t) {
  const { directory } = await tempHub(t);
  const reviewedDir = join(directory, 'reviewed');
  const manifestsDir = join(directory, 'manifests');
  const outputDir = join(directory, 'output');
  await Promise.all([mkdir(reviewedDir), mkdir(manifestsDir)]);
  const official = releaseFixture('1.0.0', { id: 'official-fixture', url: archiveUrl });
  const release = releaseFixture('1.0.0', { files: { [nativePath]: native } });
  const remote = reviewedFixture({ releases: [release], urlRelease: official });
  const officialKey = await key(directory, 'official');
  const reviewedKey = await key(directory, 'reviewed');
  await writeFile(join(manifestsDir, 'official.json'), official.bytes);
  await buildRegistry({ manifestsDir, outputDir, keyFile: officialKey.keyFile, generatedAt: reviewedAt, fetch: remote.fetch });
  const entryFile = join(reviewedDir, 'fixture-app@1.0.0.json');
  const writeEntry = entry => writeFile(entryFile, JSON.stringify(entry));
  await writeEntry(release.entry);
  return { officialKey, reviewedKey, release, writeEntry, remote, outputDir, reviewedDir, options: {
    outputDir, reviewedDir, keyFile: reviewedKey.keyFile, generatedAt: reviewedAt, fetch: remote.fetch,
  } };
}

test('publisher generates the reviewed inventory and separate signature alongside the unchanged official assets', async t => {
  const { outputDir, reviewedDir, officialKey, reviewedKey, options } = await publisherFixture(t);
  const indexFile = join(outputDir, 'index.json');
  const signatureFile = join(outputDir, 'index.json.sig');
  const [index, officialSignature] = await Promise.all([readFile(indexFile), readFile(signatureFile)]);
  const revoked = [{ id: 'old-fixture', version: '0.2.0', reason: 'Release withdrawn', at: reviewedAt }];
  await writeFile(join(reviewedDir, 'revocations.json'), JSON.stringify(revoked));
  assert.deepEqual(await buildReviewedList(options), { releases: 1, revoked: 1 });
  assert.deepEqual(await verifyBuiltReviewedList({ outputDir, publicKey: reviewedKey.publicKey }), { releases: 1, revoked: 1 });
  await assert.rejects(verifyBuiltReviewedList({ outputDir, publicKey: officialKey.publicKey }), /signature could not be verified/);
  const bytes = await readFile(join(outputDir, 'reviewed.json'));
  const signature = await readFile(join(outputDir, 'reviewed.json.sig'));
  const list = verifyReviewedList(bytes, signature, reviewedKey.publicKey);
  assert.deepEqual(list.apps.get('fixture-app@1.0.0').nativeFiles, { [nativePath]: sha256(native) });
  assert.deepEqual([...list.revoked.values()], revoked);
  assert.deepEqual(await readFile(indexFile), index);
  assert.deepEqual(await readFile(signatureFile), officialSignature);
  assert.deepEqual(await verifyRegistry({ outputDir, keyFile: officialKey.publicFile }), { releases: 1 });
});

test('publisher refuses official IDs and requires both checked digests to match the real release', async t => {
  const { options, release, writeEntry, reviewedDir, remote } = await publisherFixture(t);
  const count = remote.requests.length;
  for (const id of ['official-fixture', 'intercom-gator']) {
    await writeEntry({ ...release.entry, id });
    await assert.rejects(buildReviewedList(options), /belongs to an official app/);
    assert.equal(remote.requests.length, count);
  }
  const revocations = join(reviewedDir, 'revocations.json');
  await writeFile(revocations, JSON.stringify([{ id: 'official-fixture', version: '1.0.0', reason: 'Reserved ID', at: reviewedAt }]));
  await assert.rejects(buildReviewedList(options), /belongs to an official app/);
  await writeFile(revocations, '[]');
  await writeEntry({ ...release.entry, manifestSha256: 'a'.repeat(64) });
  await assert.rejects(buildReviewedList(options), /manifest does not match/);
  await writeEntry(release.entry);
  release.archive = Buffer.concat([release.archive, Buffer.from('tampered')]);
  await assert.rejects(buildReviewedList(options), /checksum does not match/);
});
