import assert from 'node:assert/strict';
import test from 'node:test';
import { appSummary, homeNumberPanel, toolNumber } from '../src/page/views.mjs';

const manifest = panels => ({ id: 'app-x', name: 'App X', toolPrefix: 'appx', panels });
const tool = (name, args) => ({ type: 'number', title: 'Peers', source: { tool: name, args, path: 'panel' } });
const gateway = payload => ({ callTool: async () => ({ content: [{ type: 'text', text: JSON.stringify(payload) }],
  structuredContent: payload }) });

test('Home number: status panels first, then tool number panels, then a tool kv lead', () => {
  const status = { type: 'number', title: 'Peers', source: { status: 'network.peers' } };
  const kv = { type: 'kv', title: 'Status', source: { tool: 'panel', args: { name: 'status' }, path: 'panel' } };
  assert.equal(homeNumberPanel(manifest([kv, status])), status);
  assert.equal(homeNumberPanel(manifest([kv, tool('panel')])).type, 'number');
  assert.equal(homeNumberPanel(manifest([kv])), kv);
  assert.equal(homeNumberPanel(manifest([{ type: 'table', source: { tool: 'x' } }])), undefined);
});

test('Home number from a panel tool (Gib Job peers) and from a kv lead (Agent Credit)', async () => {
  const entry = { manifest: manifest([]) };
  assert.deepEqual(await toolNumber(entry, tool('gig_panel', { name: 'peers' }),
    { gateway: gateway({ panel: { value: 2, caption: 'Board peers connected' } }) }), { value: 2, caption: 'Board peers connected' });
  const kv = { type: 'kv', title: 'Evidence sources', source: { tool: 'credit_panel', args: { name: 'status' }, path: 'panel' } };
  assert.deepEqual(await toolNumber(entry, kv, { gateway: gateway({ panel: { lead: { value: 7, caption: 'Gib Job messages verified' }, items: [] } }) }),
    { value: 7, label: 'Gib Job messages verified' });
  assert.equal(await toolNumber(entry, kv, { gateway: gateway({ panel: { items: [] } }) }), undefined);
  assert.equal(await toolNumber(entry, kv, { gateway: { callTool: async () => ({ isError: true, content: [] }) } }), undefined);
});

test('a running app with a cached tool number shows it on Home; a stopped one does not', () => {
  const entry = { manifest: manifest([tool('gig_panel', { name: 'peers' })]) };
  const running = appSummary(entry, { running: true, details: {} }, 'ready', undefined, [], false, { value: 3 });
  assert.deepEqual(running.keyNumber, { label: 'Peers', value: 3, unit: undefined });
  assert.deepEqual(running.trend, [3]);
  const stopped = appSummary(entry, { running: false, details: {} }, 'off', undefined, [], false, { value: 3 });
  assert.equal(stopped.keyNumber, undefined);
  const none = appSummary(entry, { running: true, details: {} }, 'ready', undefined, [], false, undefined);
  assert.equal(none.keyNumber, undefined);
});
