import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startDaemon } from '../../src/daemon/index.mjs';
import { InstallService } from '../../src/install/service.mjs';
import { npmEnvironment } from '../../src/install/npm.mjs';
import { hubPaths } from '../../src/paths.mjs';
import { runtimeVars } from '../../src/supervisor/runtime.mjs';
import { connectAgent, temporary } from '../support.mjs';
import { assertSame, call, checkedRun, directClient, disabled, hubCall, registryManifest, toolDefinitions } from './support.mjs';

const id = 'intercom-gator';
const btc = { asset: 'bitcoin:native' };
const cases = {
  price: btc, token: btc, why_trusted: btc, coverage: btc, sentiment: btc,
  risk_check: btc, // The EVM path publishes a risk observation. A native asset takes the local unsupported path.
  candles: { ...btc, tf: '1d', limit: 5 }, search: { q: 'Bitcoin' }, markets: { chain: 'bitcoin', limit: 3 },
  new_tokens: { limit: 3 }, trending: { limit: 3 }, movers: { limit: 3 }, fear_greed: {},
  portfolio: {}, alerts: {}, briefing: { since: 1 }, feed_read: { lane: 'following', limit: 3 },
  directory: { q: 'gator', limit: 3 }, profile: {}, overview: {}, categories: { limit: 3 },
  chains: { limit: 3 }, exchanges: { limit: 3 }, derivatives: { limit: 3 },
  token_markets: { ...btc, limit: 3 }, splits: {}, extras: { slot: 'spotlight' },
  extras_quote: { slot: 'spotlight', asset: 'bitcoin:native' },
  extras_receipt: { txHash: '0x' + '0'.repeat(64) },
  watchlist: {}, added_tokens: {}, focus_list: {}, node_status: {},
};

const publicationRefusals = {
  feed_post: { text: 'Temporary parity check' },
  reply: { text: 'Temporary parity check', parent: { key: '1'.repeat(64), id: 'no-post' } },
  set_avatar: { remove: true },
  profile_set: { bio: 'Temporary parity check' },
  like: { target: { key: '1'.repeat(64), id: 'no-post' } },
  repost: { target: { key: '1'.repeat(64), id: 'no-post' } },
};

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolveClose => server.close(resolveClose));
  return port;
}

function normalize(value, dynamic) {
  if (Array.isArray(value)) return value.map(item => normalize(item, dynamic));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, (dynamic.has(key) || /^(?:ts|time|timestamp|updatedAt|createdAt|startedAt|expiresAt|checkedAt|lastSeen|asOf)$/.test(key)) &&
        (typeof item === 'string' || typeof item === 'number') ? typeof item : normalize(item, dynamic),
    ]));
  }
  return value;
}

function structural(result, name) {
  const dynamic = new Set({
    token: ['views'], sentiment: ['from', 'to'], alert_set: ['id', 'created'], briefing: ['at'], focus: ['ageMs'],
    node_status: ['uptime', 'uptimeSec', 'ageMs', 'requests', 'hits', 'used', 'remaining'],
    coverage: ['ageMs'], extras: ['now'], extras_quote: ['now'],
  }[name]);
  if (result.structuredContent === undefined) return result;
  const content = result.content.map(item => ({
    ...item, ...(item.type === 'text' && name === 'briefing' && {
      text: item.text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/, '<timestamp>'),
    }),
  }));
  return { ...result, content, structuredContent: normalize(result.structuredContent, dynamic) };
}

test('real Gator installs through review and serves the same MCP tools through AgentHub', {
  skip: disabled, timeout: 480_000,
}, async t => {
  const { home, cleanup } = await temporary(t);
  const paths = hubPaths(join(home, 'hub'));
  const checkout = join(home, 'checkout'), source = join(home, 'release'), data = join(home, 'gator-data');
  const repo = resolve(process.env.AGENT_HUB_GATOR_REPO ?? '../intercom-gator');
  const ref = process.env.AGENT_HUB_GATOR_REF ?? 'hub-ready';
  await checkedRun(['git', 'clone', '--local', '--no-hardlinks', '--single-branch', '--branch', ref, '--', repo, checkout],
    { timeoutMs: 30_000 }, 'Copying the Gator checkout');
  const manifest = await registryManifest(id);
  const node = runtimeVars({ manifest, app: checkout, data }).node;
  await checkedRun([node, 'scripts/release-pack.mjs'], { cwd: checkout }, 'Packaging Gator');
  await mkdir(source);
  await checkedRun(['tar', '-xzf', join(checkout, 'dist', id + '-' + manifest.version + '.tgz'), '-C', source],
    {}, 'Extracting the Gator release');
  await mkdir(data, { mode: 0o700 });
  await writeFile(join(data, 'config.json'), JSON.stringify({
    profile: 'small', patchFeed: false, agent: { agentFollow: true },
  }), { mode: 0o600 });
  manifest.source = { type: 'local', path: source };
  manifest.run.start.env = { GATOR_IDENTITY_LOCKS: join(data, 'identity-locks') };
  manifest.run.start.argv.push('--port', String(await freePort()));
  await writeFile(join(source, 'agenthub.json'), JSON.stringify(manifest));

  const daemon = await startDaemon({ paths, installFactory: options => new InstallService({
    ...options, offline: true, fetch: async () => { throw new Error('External registry lookup disabled during parity'); },
  }) });
  cleanup.push(daemon.close);
  const hub = await connectAgent(paths, 'gator-parity');
  cleanup.push(() => hub.close());
  const plan = await hubCall(hub, 'hub_install_plan', { ref: 'local:' + source }, 190_000);
  const confirm = { stagingId: plan.stagingId, userConfirmed: true, acceptWarnings: true, data };
  assert.equal(plan.trust, 'community');
  assert.match((await call(hub, 'hub_confirm_install', confirm)).content[0].text, /Run the security scan/);
  const scan = await hubCall(hub, 'hub_security_scan', { stagingId: plan.stagingId });
  assert.ok(scan.status !== 'fail', scan.findings.filter(f => f.severity === 'fail').map(f => [f.rule, f.file, f.line].join(' ')).join('\n'));
  assert.match((await call(hub, 'hub_confirm_install', confirm)).content[0].text, /needs an agent security review/);
  const warnings = scan.findings.filter(f => f.severity === 'warn');
  t.diagnostic('Local Gator scan: ' + scan.status + ' (' + warnings.length + ' warnings).');
  await hubCall(hub, 'hub_submit_review', { stagingId: plan.stagingId, review: {
    verdict: 'warn',
    summary: 'Disposable release from the local Gator checkout with separate data and identity locks.',
    checked: ['Reviewed the release pack file list, Gator CLI, API routes, identity and local state, and install scripts.'],
    findings: [{ file: 'packages/api/src/app.js', line: 99, evidence: 'The node starts a public P2P transport.' }],
  } });
  assert.match((await call(hub, 'hub_confirm_install', { ...confirm, userConfirmed: false })).content[0].text, /explicitly confirm/);
  const installed = await hubCall(hub, 'hub_confirm_install', confirm, 180_000);
  assert.equal(installed.data, data);
  let stopped = false;
  cleanup.push(async () => { if (!stopped) await hubCall(hub, 'hub_stop', { id }, 70_000); });
  const direct = await directClient(installed);
  cleanup.push(() => direct.close());
  const inventory = JSON.parse(await readFile(new URL('../../registry/parity/' + id + '.json', import.meta.url)));
  const proxied = await toolDefinitions(t, direct, hub, manifest, inventory);
  const tested = new Set();
  const differences = [];
  async function both(name, args, { refused = false, sequential = false, between } = {}) {
    const directCall = () => call(direct, name, args);
    const hubCall = () => call(hub, proxied(name), args);
    let a, b;
    if (sequential) {
      a = await directCall();
      await between?.(a.structuredContent);
      b = await hubCall();
    } else {
      [a, b] = await Promise.all([directCall(), hubCall()]);
    }
    try { assertSame(structural(b, name), structural(a, name), name); }
    catch (error) { differences.push(error.message); }
    if (refused) {
      assert.equal(a.isError, true, name + ' should decline publication.');
      assert.match(a.content[0].text, name === 'unfollow' ? /official channel/ : /agent posting is disabled/);
    }
    else if (!['extras_receipt', 'extras_quote'].includes(name)) assert.ok(!a.isError, name + ' should succeed.');
    tested.add(name);
    return b.structuredContent;
  }

  for (const [name, args] of Object.entries(cases)) {
    const result = await both(name, args);
    if (name === 'risk_check') assert.match(result.reason, /requires an EVM token/);
  }
  for (const [name, args] of Object.entries(publicationRefusals)) await both(name, args, { refused: true });
  const owner = await daemon.dashboard(id);
  assert.equal(owner.expiresIn, 60);
  const signIn = await fetch(owner.url, { redirect: 'manual' });
  assert.equal(signIn.status, 303);
  const settingsUrl = new URL('/api/v1/settings', owner.url);
  const cookie = signIn.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(settingsUrl, { headers: { cookie, 'x-gator': '1' } })).status, 200);
  assert.equal((await fetch(owner.url, { redirect: 'manual' })).status, 401);
  const status = await hubCall(hub, 'hub_start', { id });
  assert.equal(status.running, true);
  assert.equal(status.owned, true);
  assert.ok(!JSON.stringify(status).includes('/auth?t='));
  const logs = await hubCall(hub, 'hub_logs', { id });
  assert.match(logs.logs, /Gator listening/);
  assert.ok(!logs.logs.includes('/auth?t='));
  const cli = (...args) => checkedRun([node, join(installed.app, 'bin/gator.js'), ...args, '--data', data],
    { cwd: installed.app, env: npmEnvironment(node), timeoutMs: 15_000 }, 'Running standalone Gator ' + args.join(' '));
  assert.match(await cli('--help'), /gator start/);
  assert.equal(JSON.parse(await cli('version')).version, manifest.version);
  assert.equal((await cli('key')).trim(), status.details.key);
  const doctor = JSON.parse(await cli('doctor'));
  assert.ok(doctor.nodeSupported && doctor.bundle.verified && doctor.listening);
  assert.equal(doctor.port, status.details.port);
  assert.equal(JSON.parse(await cli('price', btc.asset)).id, btc.asset);
  assert.ok(JSON.parse(await cli('search', 'Bitcoin')).tokens.some(token => token.id === btc.asset));
  assert.ok(Array.isArray(JSON.parse(await cli('feed')).items));

  // Following the built-in root channel has no new publication.
  const { ROOT_KEY: rootKey } = await import(pathToFileURL(join(installed.app, 'packages/bundle/src/root-key.js')));
  const followed = await both('follow', { key: rootKey });
  assertSame(JSON.parse(await cli('follow', rootKey)), followed, 'Gator follow CLI');
  await both('unfollow', { key: rootKey }, { refused: true });
  const assigned = await both('alert_set', { ...btc, op: 'above', value: '1000000000000' }, {
    sequential: true,
    async between(result) {
      const cleanupAlert = await call(direct, 'alert_remove', { id: String(result.items[0].id) });
      assert.equal(cleanupAlert.structuredContent.items.length, 0);
    },
  });
  await both('alert_remove', { id: String(assigned.items[0].id) }, { sequential: true });
  await both('focus', { ...btc, hours: 1 }, { sequential: true });
  await both('watch', btc, { sequential: true });
  await both('mute', { key: '1'.repeat(64) }, { sequential: true });
  await both('portfolio_holding', { ...btc, amount: '0.25' }, { sequential: true });
  await both('portfolio_watch', { chain: 'Ethereum', address: '0x000000000000000000000000000000000000dEaD' }, { sequential: true });
  assert.deepEqual([...tested].sort(), Object.entries(inventory.tools).filter(([, value]) => value.invoked).map(([name]) => name).sort());
  assert.deepEqual(differences, [], 'MCP result parity');
  t.diagnostic(tested.size + ' paired calls. Public publication and token/placement announcements were excluded.');
  assert.equal((await hubCall(hub, 'hub_stop', { id }, 70_000)).running, false);
  stopped = true;
  const stoppedStatus = await hubCall(hub, 'hub_status');
  assert.equal(stoppedStatus.apps.find(app => app.id === id).running, false);
});
