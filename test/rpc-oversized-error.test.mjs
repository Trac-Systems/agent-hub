import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RpcPeer } from '../src/daemon/rpc.mjs';

async function pair(t, handle) {
  const dir = await mkdtemp(join(tmpdir(), 'agenthub-rpc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'rpc.sock');
  const server = createServer();
  await new Promise(resolve => server.listen(path, resolve));
  t.after(() => server.close());
  server.on('connection', socket => new RpcPeer(socket, { handle }));
  const socket = connect(path);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const client = new RpcPeer(socket);
  t.after(() => client.close());
  return client;
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('request timed out')), ms)),
  ]);
}

test('an oversized error message is answered with a small error frame', { timeout: 15_000 }, async t => {
  const client = await pair(t, async method => {
    if (method === 'overflow') throw new Error('x'.repeat(33 * 1024 * 1024));
    if (method === 'small') throw new Error('small failure');
    return 'ok';
  });
  const error = await withTimeout(client.request('small', {}).catch(e => e), 5_000);
  assert.equal(error.message, 'small failure');
  const oversized = await withTimeout(client.request('overflow', {}).catch(e => e), 5_000);
  assert.ok(oversized instanceof Error, 'request must settle with an error');
  assert.equal(oversized.code, -32000);
  assert.equal(oversized.message, 'AgentHub message is too large.');
  assert.equal(await client.request('ok', {}), 'ok');
});
