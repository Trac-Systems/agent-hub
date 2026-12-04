import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { startDaemon } from '../src/daemon/index.mjs';
import { connectSocket } from '../src/daemon/instance.mjs';
import { RpcPeer } from '../src/daemon/rpc.mjs';
import { loadState, readInbox } from '../src/daemon/services.mjs';
import { withOptionalDeadline } from '../src/gateway/sdk.mjs';
import { version } from '../src/version.mjs';
import { location, ok } from './helpers/page-fixture.mjs';
import { cli, connectAgent, eventually, temporary } from './support.mjs';

test('three starts recover a stale socket and PID and start only one daemon', {
  timeout: 20_000, skip: process.platform === 'win32',
}, async t => {
  const { paths, cleanup } = await temporary(t);
  const stale = spawn(process.execPath, [
    '--input-type=module', '-e',
    "import {createServer} from 'node:net'; createServer().listen(process.argv[1], () => console.log('ready'));",
    paths.socket,
  ], { env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
  cleanup.push(async () => {
    if (stale.exitCode === null && stale.signalCode === null) {
      stale.kill('SIGKILL');
      await once(stale, 'exit');
    }
    await cli(paths, 'stop');
  });
  await once(stale.stdout, 'data');
  const exited = once(stale, 'exit');
  stale.kill('SIGKILL');
  await exited;
  assert.ok(existsSync(paths.socket));
  await writeFile(paths.pidFile, String(stale.pid) + '\n');
  const results = await Promise.all(Array.from({ length: 3 }, () => cli(paths, 'start')));
  assert.ok(results.every(result => result.code === 0 && /^AgentHub is (already )?running\.\n$/.test(result.stdout)));
  const status = JSON.parse((await cli(paths, 'status')).stdout);
  assert.equal(status.running, true);
  assert.equal(status.version, version);
  assert.equal(Number((await readFile(paths.pidFile, 'utf8')).trim()), status.pid);
  assert.equal(await startDaemon({ paths }), undefined);

  const peer = new RpcPeer(await connectSocket(paths.socket));
  try {
    await assert.rejects(peer.request('tools/list'), /Send hello/);
    await peer.request('hello', { agent: { name: 'raw-agent', version: '1' }, pid: process.pid });
    assert.ok((await peer.request('tools/list')).tools.some(tool => tool.name === 'hub_status'));
    await assert.rejects(peer.request('missing/method'), /Unknown AgentHub method/);
  } finally {
    peer.close();
  }
  process.kill(status.pid, 'SIGINT');
  await eventually(() => !existsSync(paths.pidFile) && !existsSync(paths.socket), 'The daemon did not clean up after SIGINT.');
  assert.equal((await readFile(paths.logs + '/hub.log', 'utf8')).match(/AgentHub is running\./g).length, 1);
});

test('daemon startup leaves a regular file at the socket path intact', { skip: process.platform === 'win32' }, async t => {
  const { paths } = await temporary(t);
  await writeFile(paths.socket, 'reserved file');
  await assert.rejects(startDaemon({ paths }), /socket path is already used by another file/);
  assert.equal(await readFile(paths.socket, 'utf8'), 'reserved file');
  assert.equal(existsSync(paths.pidFile), false);
});

test('a fresh connector finds DEX and Gator in the bundled Trac source', async t => {
  const { paths, cleanup } = await temporary(t);
  cleanup.push(() => cli(paths, 'stop'));
  assert.equal((await cli(paths, 'start')).code, 0);
  const client = await connectAgent(paths, 'Fresh registry test');
  cleanup.push(() => client.close());
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  }
  const ids = JSON.parse(await readFile(new URL('../registry/index.json', import.meta.url))).apps.map(app => app.manifest.id).sort();
  const bundled = ids.length;
  const sources = await call('hub_sources', {});
  assert.equal(sources.items[0].id, 'trac');
  assert.deepEqual(await call('hub_sources', { id: 'trac', action: 'refresh' }), { id: 'trac', releases: bundled });
  for (const [query, id] of [['DEX', 'intercom-dex'], ['Gator', 'intercom-gator']]) {
    const { items } = await call('hub_search', { query });
    assert.deepEqual(items.map(item => [item.id, item.sourceId, item.trust]), [[id, 'trac', 'verified']]);
  }
  for (const args of [{}, { query: '' }]) {
    const { items } = await call('hub_search', args);
    assert.deepEqual(items.map(item => item.id).sort(), ids);
  }
  const page = await location(paths);
  assert.deepEqual(await ok(page, '/api/sources'), [{
    id: 'trac', type: 'trac', lastError: null, name: 'Trac Systems', url: 'Bundled with AgentHub', trust: 'verified', builtIn: true, count: bundled,
  }]);
});

test('the state adapter reads atomically written settings and inbox entries', async t => {
  const { paths } = await temporary(t);
  const state = await loadState(paths);
  assert.deepEqual(state.read(), { version: 1, apps: {} });
  const updated = { version: 1, apps: { echo: { settings: { autostart: true, moneyApproval: 'ask' } } } };
  state.write(updated);
  assert.deepEqual(state.read(), updated);
  assert.deepEqual(readInbox(paths), []);
  await writeFile(paths.inbox, JSON.stringify({ items: [{ kind: 'notice' }] }));
  assert.deepEqual(readInbox(paths), [{ kind: 'notice' }]);
});

test('the gateway and connector may disable the pinned SDK deadline while retaining normal SDK defaults', () => {
  const calls = [];
  const Protocol = withOptionalDeadline(class {
    _setupTimeout(...params) { calls.push(params); }
  });
  const protocol = new Protocol();
  protocol._setupTimeout(1, Infinity, undefined, () => {}, true);
  protocol._setupTimeout(2, 100, undefined, () => {}, false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), [2, 100]);
});

test('one stdio MCP session reconnects, retries transport loss once, and reports a changed catalog', {
  timeout: 15_000,
}, async t => {
  const { paths, cleanup } = await temporary(t);
  const calls = [];
  let current;
  async function serve(revision) {
    const peers = new Set();
    const server = createServer(socket => {
      const peer = new RpcPeer(socket, { async handle(method, params, { signal }) {
        if (method === 'hello') return { version: revision };
        if (method === 'tools/list') return { tools: [{
          name: 'echo', description: revision === 1 ? 'Original description' : 'New description',
          inputSchema: { type: 'object' },
        }] };
        calls.push([revision, params.arguments]);
        if (revision === 1) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        if (params.arguments.drop) peer.close();
        return { content: [{ type: 'text', text: String(revision) }] };
      } });
      peers.add(peer);
      peer.on('close', () => peers.delete(peer));
    });
    server.listen(paths.socket);
    await once(server, 'listening');
    current = async () => {
      for (const peer of peers) peer.close();
      await new Promise(resolve => server.close(resolve));
    };
  }
  await serve(1);
  cleanup.push(() => current());
  const agent = await connectAgent(paths, 'reconnect-test');
  cleanup.push(() => agent.close());
  assert.equal((await agent.listTools()).tools[0].description, 'Original description');
  let notices = 0;
  agent.setNotificationHandler(ToolListChangedNotificationSchema, () => { notices++; });
  const pending = agent.callTool({ name: 'echo', arguments: { value: 1 } });
  void pending.catch(() => {});
  await eventually(() => calls.length === 1, 'The old daemon did not receive the call.');
  await current();
  await serve(2);
  assert.equal((await pending).content[0].text, '2');
  await eventually(() => notices === 1, 'The replacement tool catalog was not announced.');
  assert.deepEqual(calls, [[1, { value: 1 }], [2, { value: 1 }]]);
  await assert.rejects(agent.callTool({ name: 'echo', arguments: { drop: true } }), /Connection to AgentHub closed/);
  assert.equal(calls.filter(([, args]) => args.drop).length, 2);
  assert.equal((await agent.callTool({ name: 'echo', arguments: {} })).content[0].text, '2');
  assert.equal(notices, 1);
});
