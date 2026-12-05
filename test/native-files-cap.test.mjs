import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectNativeFiles, MAX_RECORDED_NATIVE_FILES, verifyNativeFiles } from '../src/install/native-files.mjs';
import { MAX_NATIVE_FILES } from '../src/sources/reviewed.mjs';

async function treeWith(count) {
  const root = await mkdtemp(join(tmpdir(), 'hub-native-cap-'));
  for (let i = 0; i < count; i++) {
    const dir = join(root, 'node_modules', 'pkg' + (i % 40), 'prebuilds', 'p' + i);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'addon.node'), 'x' + i);
  }
  return root;
}

test('installs record dependency trees with more native files than a Reviewed entry may pin (DEX ships ~740, Challenge ~810)', async () => {
  assert.ok(MAX_RECORDED_NATIVE_FILES > MAX_NATIVE_FILES);
  const root = await treeWith(900);
  try {
    const files = await collectNativeFiles(root);
    assert.equal(Object.keys(files).length, 900);
    await verifyNativeFiles(root, files);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the install record still refuses a tree past its own cap', async () => {
  const root = await treeWith(MAX_RECORDED_NATIVE_FILES + 1);
  try {
    await assert.rejects(collectNativeFiles(root), /safety limits/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
