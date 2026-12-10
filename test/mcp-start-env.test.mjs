import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { startDaemon } from '../src/daemon/index.mjs';
import { connectAgent, entry, temporary, writeState } from './support.mjs';

const call = async (agent, name, args = {}) => agent.callTool({ name, arguments: args });

// DEX 0.1.80 starts itself from its tool server (mcp.startsApp). Without the hub origin it refused to be shown inside
// the AgentHub page ("Use Open in browser to view this dashboard.") after its tool server restarted it.
test('a tool server that starts its app gets the hub origin and App API; other tool servers do not', { timeout: 20_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const starter = entry(home, {}, { id: 'starter-app', prefix: 'starter' });
  starter.manifest.mcp.startsApp = true;
  starter.manifest.secrets = [];
  const plain = entry(home, {}, { id: 'plain-app', prefix: 'plain' });
  plain.manifest.secrets = [];
  // A manifest cannot set the hub's own names itself.
  plain.manifest.mcp.env = { ...plain.manifest.mcp.env, AGENT_HUB_ORIGIN: 'http://127.0.0.1:1' };
  await mkdir(starter.data);
  await mkdir(plain.data);
  await writeState(paths, { 'starter-app': starter, 'plain-app': plain });
  const daemon = await startDaemon({ paths });
  cleanup.push(() => daemon.close());
  const agent = await connectAgent(paths, 'env-agent');
  cleanup.push(() => agent.close());

  const started = (await call(agent, 'starter_echo', { showEnvironment: true })).structuredContent;
  assert.match(started.hubOrigin, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.equal(started.appApi, true);
  const other = (await call(agent, 'plain_echo', { showEnvironment: true })).structuredContent;
  assert.equal(other.hubOrigin, null);
  assert.equal(other.appApi, false);
});
