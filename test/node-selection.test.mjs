import assert from 'node:assert/strict';
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { selectNode } from '../src/runtime/node.mjs';
import { temporary } from './support.mjs';

const dex = { name: 'DEX', runtime: { node: '>=23.11.0 <25' } };

test('Node selection keeps the daemon executable whenever its version matches', () => {
  const current = { path: '/current/node', version: '23.11.0', env: {}, homebrew: [] };
  assert.equal(selectNode(dex, current), current.path);
  assert.equal(selectNode({ name: 'No range' }, current), current.path);
});

test('Node selection probes known installations and chooses the highest compatible executable', {
  skip: process.platform === 'win32' && 'The fake Node executables are POSIX scripts.',
}, async t => {
  const { home } = await temporary(t);
  const brew = join(home, 'brew');
  const local = join(home, 'local');
  const pathBin = join(home, 'path');
  const paths = [
    '.nvm/versions/node/v23.11.0/bin/node',
    '.local/share/fnm/node-versions/v24.2.0/installation/bin/node',
    '.volta/tools/image/node/24.3.0/bin/node',
    '.asdf/installs/nodejs/24.4.0/bin/node',
    'brew/opt/node@24/bin/node',
    'local/bin/node',
    'path/node',
  ];
  for (const [index, relative] of paths.entries()) {
    const file = join(home, relative);
    await mkdir(dirname(file), { recursive: true });
    const version = index === 0 ? '23.11.0' : '24.' + (index + 1) + '.0';
    await writeFile(file, '#!/bin/sh\nprintf "%s\\n" v' + version + '\n', { mode: 0o700 });
    const env = { PATH: [pathBin, join(home, 'missing'), 'relative'].join(delimiter) };
    assert.equal(selectNode(dex, { home, env, homebrew: [brew, local], version: '22.23.1' }), file);
  }
  const executable = join(pathBin, 'node');
  await symlink(executable, join(home, 'alias-node'));
  await mkdir(join(brew, 'opt/node@25/bin'), { recursive: true });
  await symlink(join(home, 'alias-node'), join(brew, 'opt/node@25/bin/node'));
  await writeFile(join(home, paths[5]), '#!/bin/sh\nprintf "v25.0.0\\n"\n', { mode: 0o700 });
  assert.equal(selectNode(dex, { home, env: { PATH: pathBin }, homebrew: [brew, local], version: '22.23.1' }), executable);
  assert.throws(() => selectNode({ ...dex, runtime: { node: '>=99' } }, {
    home, env: { PATH: pathBin }, homebrew: [brew, local], version: '22.23.1',
  }), /DEX needs Node\.js >=99\. Install a matching version/);
});
