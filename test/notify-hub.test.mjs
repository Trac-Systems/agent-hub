import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNotify, createNotifyServer } from '../notify/server.mjs';
import { createAlerts, createRelayClient } from '../src/notify/alerts.mjs';
import { createMachines, groupParts } from '../src/notify/machines.mjs';
import { appApiEnv, appToken, createAppApi } from '../src/notify/app-api.mjs';
import { createAppUsage } from '../src/notify/app-usage.mjs';
import { changeFeature, featureViews, loopExtras } from '../src/manifest/features.mjs';
import { agentCommand } from '../src/agent-loop/process.mjs';
import { validateManifest } from '../src/manifest/validate.mjs';

async function relaySetup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-notify-'));
  const sent = [];
  const telegram = { username: async () => 'hub_bot', send: async (chat, text, buttons) => { sent.push({ chat, text, buttons }); }, answer: async () => {} };
  const notify = createNotify({ file: join(dir, 'relay.db'), telegram });
  const server = createNotifyServer(notify);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const relay = createRelayClient({ url: 'http://127.0.0.1:' + server.address().port + '/agenthub/v1/notify' });
  const hubHome = name => { const home = join(dir, name); mkdirSync(home); return { home }; };
  t.after(() => { server.close(); notify.close(); rmSync(dir, { recursive: true, force: true }); });
  return { notify, relay, sent, hubHome };
}

test('alerts: dedupe by key, level rise re-delivers, rate limit, Telegram pairing and snooze', async t => {
  const { notify, relay, sent, hubHome } = await relaySetup(t);
  const alerts = createAlerts({ paths: hubHome('a'), relay, disabled: false, appName: () => 'Kempt', perAppPerHour: 3 });
  t.after(() => alerts.close());
  const first = await alerts.raise('intercom-kempt', { level: 'warn', key: 'disk:Macintosh HD', title: 'Disk almost full' });
  assert.equal(first.telegram, 'off');
  // Pair Telegram.
  const { link } = await alerts.telegram.pair();
  await notify.tg.update({ message: { chat: { id: 9, type: 'private', first_name: 'Owner' }, text: '/start ' + link.split('=')[1] } });
  await alerts.poll();
  assert.equal(alerts.telegram.view().paired, true);
  assert.equal(alerts.telegram.view().label, 'Owner');
  assert.equal('secret' in alerts.telegram.view(), false);
  // Same key, same level: quiet update. Rising to alarm: delivered (minLevel alarm).
  assert.equal((await alerts.raise('intercom-kempt', { level: 'warn', key: 'disk:Macintosh HD', title: 'Disk almost full (2 days)' })).telegram, 'off');
  assert.equal((await alerts.raise('intercom-kempt', { level: 'alarm', key: 'disk:Macintosh HD', title: 'Disk full in hours' })).telegram, 'sent');
  assert.match(sent.at(-1).text, /Kempt · Disk full in hours/);
  assert.equal(alerts.list().length, 1);
  // Snooze from Telegram.
  await notify.tg.update({ callback_query: { id: 'x', data: 's:8', message: { chat: { id: 9 } } } });
  await alerts.poll();
  assert.equal((await alerts.raise('intercom-kempt', { level: 'alarm', key: 'secret:1', title: 'Key in a synced folder' })).telegram, 'snoozed');
  // Rate limit: 3 new alerts per hour per app.
  await assert.rejects(alerts.raise('intercom-kempt', { level: 'alarm', key: 'x:3', title: 'x' }), e => e.status === 429);
  alerts.clear('intercom-kempt', 'disk:Macintosh HD');
  assert.equal(alerts.list().some(a => a.key === 'disk:Macintosh HD'), false);
  await assert.rejects(alerts.raise('intercom-kempt', { level: 'info', key: 'k', title: 't' }), e => e.status === 400);
});

test('computers: pair two hubs with a code, share summaries, forward a task, leave', async t => {
  const { relay, hubHome } = await relaySetup(t);
  const delivered = [];
  const a = createMachines({ paths: hubHome('ma'), relay, disabled: false });
  const b = createMachines({ paths: hubHome('mb'), relay, disabled: false, deliverTask: async (appId, task) => { delivered.push({ appId, task }); } });
  t.after(() => { a.close(); b.close(); });
  const { code } = await a.invite();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await assert.rejects(b.join('AAAA-AAAA'), e => e.status === 404);
  await b.join(code.toLowerCase(), 'Server 1');
  await assert.rejects(b.join(code), e => e.status === 404); // single use
  await b.summary('intercom-kempt', { verdict: 'warn', counts: { alarm: 0, warn: 2, info: 5 } });
  await a.poll();
  const seen = a.forApp('intercom-kempt').machines;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'Server 1');
  assert.equal(seen[0].summary.verdict, 'warn');
  // Task from a to b.
  const target = seen[0].id;
  await a.sendTask('intercom-kempt', { machine: target, title: 'Fix 2 findings', tool: 'task', args: { id: 't1' } });
  await b.poll();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].task.tool, 'task');
  await b.leave();
  await a.poll();
  assert.equal(a.view().machines.length, 0);
});

test('computers: the relay only sees ciphertext', async t => {
  const { relay, hubHome } = await relaySetup(t);
  const paths = hubHome('m1');
  const a = createMachines({ paths, relay, disabled: false });
  t.after(() => a.close());
  await a.invite();
  await a.summary('intercom-kempt', { verdict: 'alarm', marker: 'PLAINTEXT-MARKER' });
  const state = JSON.parse((await import('node:fs')).readFileSync(join(paths.home, 'machines.json'), 'utf8'));
  const g = groupParts(Buffer.from(state.group.key, 'base64url'));
  const raw = await relay('GET', '/mb/' + g.box + '?after=0', g.secret);
  assert.ok(raw.messages.length >= 1);
  assert.equal(JSON.stringify(raw).includes('PLAINTEXT-MARKER'), false);
});

test('app API: token per app, alerts and inbox tasks written by the hub, wrong token refused', async t => {
  const apps = { 'intercom-kempt': { manifest: { id: 'intercom-kempt', name: 'Kempt', toolPrefix: 'kempt', mcp: {} } } };
  const state = { read: () => ({ apps }) };
  const raised = [], queued = [];
  const api = createAppApi({
    secret: 'S'.repeat(43), state, prefixedName: (m, n) => m.toolPrefix + '_' + n,
    alerts: { raise: async (appId, body) => { raised.push({ appId, body }); return { ok: true }; }, clear: () => ({ ok: true }) },
    machines: { summary: async () => ({ ok: true }), forApp: () => ({ machines: [] }), sendTask: async () => ({ ok: true }) },
    inbox: { enqueue: item => { queued.push(item); return { id: 'i1', ...item }; } }, pushInbox: async () => {},
    connectedAgents: () => [{ name: 'claude-code', version: '2.5.0', kind: 'terminal', connectedAt: 'x', pid: 7 }],
  });
  const req = (token, method = 'POST') => ({ method, headers: { authorization: 'Bearer ' + token } });
  const url = path => new URL('http://127.0.0.1:4317/app-api/v1' + path);
  const token = appToken('S'.repeat(43), 'intercom-kempt');
  await api.handle(req(token), url('/alerts'), async () => ({ level: 'warn', key: 'k', title: 't' }));
  assert.equal(raised[0].appId, 'intercom-kempt');
  await api.handle(req(token), url('/tasks'), async () => ({ title: 'Fix 3 items', tool: 'task', args: { id: 'abc' } }));
  assert.equal(queued[0].source, 'app');
  assert.match(queued[0].text, /^Kempt asks your agent to work on a task: Fix 3 items\. Start by calling kempt_task with \{"id":"abc"\}/);
  await assert.rejects(api.handle(req(token), url('/tasks'), async () => ({ title: 'x', tool: 'Bad Tool' })), e => e.status === 400);
  await assert.rejects(api.handle(req('nope'), url('/alerts'), async () => ({})), e => e.status === 401);
  assert.deepEqual(await api.handle(req(token, 'GET'), url('/agents'), async () => ({})),
    { agents: [{ name: 'claude-code', version: '2.5.0', kind: 'terminal', connectedAt: 'x' }] });
  const env = appApiEnv({ secret: 'S'.repeat(43), origin: 'http://127.0.0.1:4317', entry: { manifest: { id: 'intercom-kempt' }, features: { community: { enabled: true }, other: { enabled: false } } } });
  assert.deepEqual(env, { AGENTHUB_APP_API: 'http://127.0.0.1:4317/app-api/v1', AGENTHUB_APP_TOKEN: token, AGENTHUB_FEATURES: 'community' });
});

test('features: needs the required app, loop gets listed tools and web, manifests validate', () => {
  const kempt = { manifest: { id: 'intercom-kempt', name: 'Kempt', features: [{ id: 'community', title: 'Community intel', description: 'd',
    requires: [{ app: 'intercom-rocket', tools: ['feed_read', 'feed_post'] }], agentLoop: { web: true } }] } };
  const rocket = { manifest: { id: 'intercom-rocket', name: 'Rocket', toolPrefix: 'rocket', mcp: {} } };
  assert.throws(() => changeFeature(kempt, { 'intercom-kempt': kempt }, 'community', true), e => e.status === 409 && e.fields.needs[0] === 'intercom-rocket');
  const apps = { 'intercom-kempt': kempt, 'intercom-rocket': rocket };
  kempt.features = changeFeature(kempt, apps, 'community', true);
  assert.equal(featureViews(kempt, apps)[0].enabled, true);
  const extras = loopExtras(kempt, apps);
  assert.deepEqual(extras.tools.map(x => x.name), ['rocket_feed_read', 'rocket_feed_post']);
  assert.equal(extras.web, true);
  const argv = agentCommand('claude', { prompt: 'p', prefix: 'kempt', configFile: 'c', extraTools: ['rocket_feed_read'], web: true });
  assert.ok(argv.includes('mcp__agent-hub__kempt_*,mcp__agent-hub__rocket_feed_read,WebSearch,WebFetch'));
  assert.ok(argv.includes('ListMcpResourcesTool,ReadMcpResourceTool,WebSearch,WebFetch'));
  const plain = agentCommand('claude', { prompt: 'p', prefix: 'kempt', configFile: 'c' });
  assert.ok(plain.includes('mcp__agent-hub__kempt_*') && !plain.some(a => /Web/.test(a)));
  const codex = agentCommand('codex', { prompt: 'p', prefix: 'kempt', server: { command: 'n', args: [] }, web: true });
  assert.ok(codex.includes('web_search="live"'));
});

test('app usage: health apps get names, PIDs and sizes of installed apps (no paths); others are refused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), keepers = join(home, 'keepers');
  const write = (path, bytes) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, Buffer.alloc(bytes)); };
  write(join(home, 'apps', 'intercom-gator', '0.1.50', 'bin', 'gator.mjs'), 3000);
  write(join(home, 'apps', 'intercom-kempt', '0.2.0', 'bin', 'kempt.js'), 100);
  write(join(home, 'logs', 'hub.log'), 700);
  write(join(dir, 'gator-data', 'db', 'a.sqlite'), 5000);
  symlinkSync('/', join(dir, 'gator-data', 'root-link'));
  mkdirSync(keepers, { recursive: true });
  writeFileSync(join(keepers, 'intercom-gator.pid'), String(process.pid) + '\n');
  writeFileSync(join(keepers, 'intercom-gator.json'), JSON.stringify({ keeperPid: process.pid, pid: process.pid }));
  const apps = {
    'intercom-gator': { version: '0.1.50', app: join(home, 'apps', 'intercom-gator', '0.1.50'), data: join(dir, 'gator-data'),
      manifest: { id: 'intercom-gator', name: 'Gator', run: { start: { mode: 'foreground' } } } },
    'intercom-kempt': { version: '0.2.0', app: join(home, 'apps', 'intercom-kempt', '0.2.0'), data: join(dir, 'kempt-data'),
      manifest: { id: 'intercom-kempt', name: 'Kempt', toolPrefix: 'kempt', permissions: { inspect: ['startup'] } } },
    'intercom-rocket': { version: '0.1.35', app: join(home, 'apps', 'intercom-rocket', '0.1.35'), data: join(dir, 'rocket-data'),
      manifest: { id: 'intercom-rocket', name: 'Rocket', toolPrefix: 'rocket' } },
  };
  const state = { read: () => ({ apps }) };
  const usage = createAppUsage({ paths: { home, keepers }, state, version: '0.2.43' });
  const api = createAppApi({ secret: 'S'.repeat(43), state, appUsage: usage, prefixedName: (m, n) => m.toolPrefix + '_' + n,
    alerts: {}, machines: {}, inbox: {}, pushInbox: async () => {} });
  const get = id => api.handle({ method: 'GET', headers: { authorization: 'Bearer ' + appToken('S'.repeat(43), id) } },
    new URL('http://127.0.0.1:4317/app-api/v1/apps'), async () => ({}));
  await assert.rejects(get('intercom-rocket'), e => e.status === 403);
  const first = await get('intercom-kempt');
  assert.equal(first.apps.find(a => a.id === 'intercom-gator').measuring, true);
  await usage.settled();
  const view = await get('intercom-kempt');
  const gator = view.apps.find(a => a.id === 'intercom-gator');
  assert.deepEqual({ ...gator, measuredAt: typeof gator.measuredAt },
    { id: 'intercom-gator', name: 'Gator', version: '0.1.50', pids: [process.pid, process.pid], installBytes: 3000, dataBytes: 5000,
      partial: false, measuring: false, measuredAt: 'number' });
  assert.equal(view.apps.find(a => a.id === 'intercom-rocket').dataBytes, 0);
  assert.equal(view.hub.bytes, 700 + readFileSync(join(keepers, 'intercom-gator.pid')).length + readFileSync(join(keepers, 'intercom-gator.json')).length);
  assert.equal(JSON.stringify(view).includes(dir), false);
});
