import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandArgv, resolveVars, evaluateExpect, checkExpectSyntax } from '../src/manifest/expand.mjs';
import { parseJsonOutput } from '../src/exec.mjs';
import { readFileSync } from 'node:fs';

const dex = JSON.parse(readFileSync(new URL('../registry/manifests/intercom-dex.json', import.meta.url)));

test('placeholders expand from manifest paths', () => {
  const vars = resolveVars(dex, { app: '/a', node: '/n', home: '/h' });
  assert.equal(vars.data, '/h/.intercom-dex');
  assert.equal(vars.config, '/h/.intercom-dex/trader.json');
  assert.deepEqual(expandArgv(dex.run.status.argv, vars), ['/n', '/a/bin/dex.mjs', 'status', '--config', '/h/.intercom-dex/trader.json']);
  assert.throws(() => expandArgv(['{nope}'], vars), /Unknown placeholder/);
});

test('expect expressions', () => {
  const s = { running: true, blockers: [], trades: [{}], network: { peers: 3 } };
  assert.equal(evaluateExpect('running', s), true);
  assert.equal(evaluateExpect('!running', s), false);
  assert.equal(evaluateExpect('blockers.length == 0', s), true);
  assert.equal(evaluateExpect('trades.length == 0', s), false);
  assert.equal(evaluateExpect('network.peers != 0', s), true);
  assert.equal(evaluateExpect('missing.deep', s), false);
  assert.equal(checkExpectSyntax('a.b == 1'), true);
  assert.equal(checkExpectSyntax('process.exit()'), false);
  assert.equal(checkExpectSyntax('!a == 1'), false);
});

test('JSON after a log line', () => {
  assert.deepEqual(parseJsonOutput('Starting...\n{\n "running": true\n}\n'), { running: true });
});

test('long hub folders get a short private socket path', async () => {
  const { socketPath, hubPaths, ensureHome } = await import('../src/paths.mjs');
  const { mkdtempSync, rmSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  assert.equal(socketPath('/Users/x/.agent-hub', 'darwin'), '/Users/x/.agent-hub/hub.sock');
  const long = '/Users/x/' + 'very-long-folder-name/'.repeat(6) + '.agent-hub';
  const sock = socketPath(long, 'darwin');
  assert.ok(Buffer.byteLength(sock) <= 104, sock);
  assert.notEqual(sock, socketPath(long + '2', 'darwin'));
  assert.match(socketPath(long, 'win32'), /^\\\\\.\\pipe\\agent-hub-[0-9a-f]{16}$/);
  const base = mkdtempSync(join(tmpdir(), 'hub-long-'));
  try {
    const home = join(base, 'a'.repeat(120));
    const paths = ensureHome(hubPaths(home));
    assert.equal(statSync(join(paths.socket, '..')).mode & 0o777, 0o700);
    rmSync(join(paths.socket, '..'), { recursive: true, force: true });
  } finally { rmSync(base, { recursive: true, force: true }); }
});
