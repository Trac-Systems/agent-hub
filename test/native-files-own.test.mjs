import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownNativeFiles, requireReviewedNativeFiles } from '../src/install/native-files.mjs';

const h = c => c.repeat(64);

test('Reviewed by Trac pins the app\'s own native files; dependency natives (lockfile-pinned) may differ by platform', () => {
  const reviewed = { 'bin/tool': h('a'), 'node_modules/sodium-native/prebuilds/darwin-arm64/sodium-native.node': h('b') };
  const linux = { 'bin/tool': h('a'), 'node_modules/sodium-native/prebuilds/linux-x64/sodium-native.node': h('c'),
    '.venv/lib/python3.12/site-packages/x/_x.so': h('d') };
  assert.deepEqual(ownNativeFiles(linux), { 'bin/tool': h('a') });
  assert.doesNotThrow(() => requireReviewedNativeFiles(linux, reviewed));
  assert.throws(() => requireReviewedNativeFiles({ ...linux, 'bin/tool': h('e') }, reviewed), /changed bin\/tool/);
  assert.throws(() => requireReviewedNativeFiles({ ...linux, 'bin/extra.so': h('f') }, reviewed), /unexpected bin\/extra\.so/);
  assert.throws(() => requireReviewedNativeFiles({ 'node_modules/x/y.node': h('b') }, reviewed), /missing bin\/tool/);
});
