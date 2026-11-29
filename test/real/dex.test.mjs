import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../../src/daemon/index.mjs';
import { parseJsonOutput, run } from '../../src/exec.mjs';
import { InstallService } from '../../src/install/service.mjs';
import { npmEnvironment } from '../../src/install/npm.mjs';
import { hubPaths } from '../../src/paths.mjs';
import { runtimeVars } from '../../src/supervisor/runtime.mjs';
import { connectAgent, temporary } from '../support.mjs';
import { assertSame, call, checkedRun, directClient, disabled, hubCall, registryManifest, toolDefinitions } from './support.mjs';

const id = 'intercom-dex';
const read = {
  dex_status: {}, dex_book: { pair: 'TNK/USDC' }, dex_wallets: {},
  dex_locks: { asset: 'RESET', product: 'loan', page: 0 }, dex_lock_status: { asset: 'RESET' },
  dex_lock_events: { since: 0 }, dex_rewards: { action: 'status' },
  dex_stake: { action: 'status' }, dex_chat: { action: 'read', since: 1 },
};
const invalid = {
  dex_offer: { pair: 'TNK/USDC', side: 'sell', baseAmount: '0', price: '1' },
  dex_take: { offerId: 'invalid', price: '1' },
  dex_cancel: { offerId: 'invalid' },
  dex_withdraw: { asset: 'RESET', amount: 'invalid' },
  dex_lock_post: { product: 'loan', terms: {} },
  dex_lock_take: { positionId: 'invalid' },
  dex_lock_pay: { positionId: '0'.repeat(64), step: 'invalid' },
  dex_lock_cancel: { positionId: 'invalid' },
  dex_stake: { action: 'deposit', amount: 'invalid' },
  dex_chat: { action: 'say' },
  dex_lock_status: { settings: { autoSweep: false } },
};

const json = async file => JSON.parse(await readFile(file, 'utf8'));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2));

async function startLocalDex(node, app, data, home, cleanup) {
  const child = spawn(node, [fileURLToPath(new URL('./dex-local.mjs', import.meta.url)), app, data], {
    cwd: app, env: { ...npmEnvironment(node), HOME: home, USERPROFILE: home }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const closed = once(child, 'exit').then(([code]) => code);
  cleanup.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    try { await closed; } finally { clearTimeout(timer); }
  });
  const [message] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
    closed.then(() => { throw new Error('The loopback DEX trader exited before it was ready.'); }),
  ]);
  assert.equal(message.ready, true);
  return { closed };
}

const STALLFIX = /static STALLFIX = STALLFIX \/\/ OPENMAYHEM-STALLFIX marker/;
const hypercores = [
  ['peer/node_modules/hypercore', '11.18.3'],
  ['peer/node_modules/trac-peer/node_modules/hypercore', '11.8.3'],
];

async function verifyPatches(app, applied) {
  for (const [folder, version] of hypercores) {
    assert.equal((await json(join(app, folder, 'package.json'))).version, version);
    const file = await readFile(join(app, folder, 'lib/replicator.js'), 'utf8');
    assert.equal(STALLFIX.test(file), applied, folder + ' stall-fix marker');
  }
  const peer = await readFile(join(app, 'peer/node_modules/trac-peer/src/index.js'), 'utf8');
  assert.equal(peer.includes('intercom-dex patch (bounded-replicate-flush)'), applied, 'DEX peer patch marker');
}

test('real DEX installs through review and its loopback MCP calls pass through AgentHub', {
  skip: disabled, timeout: 240_000,
}, async t => {
  const { home, cleanup } = await temporary(t);
  const paths = hubPaths(join(home, 'hub'));
  const checkout = join(home, 'checkout'), data = join(home, 'dex-data');
  const isolatedHome = join(home, 'user');
  const repo = resolve(process.env.AGENT_HUB_DEX_REPO ?? '../intercom-dex');
  await checkedRun(['git', 'clone', '--local', '--no-hardlinks', '--single-branch', '--', repo, checkout],
    { timeoutMs: 30_000 }, 'Copying the DEX checkout');
  await Promise.all([mkdir(data, { mode: 0o700 }), mkdir(isolatedHome, { mode: 0o700 })]);
  const manifest = await registryManifest(id);
  manifest.source = { type: 'local', path: checkout };
  await writeJson(join(checkout, 'agenthub.json'), manifest);
  const sourcePackage = await readFile(join(checkout, 'peer/package.json'));
  const sourceLock = await readFile(join(checkout, 'peer/package-lock.json'));
  const locked = JSON.parse(sourceLock);
  const fetchPinsOnly = (url, options) => {
    assert.equal(new URL(url).origin, 'https://codeload.github.com');
    return fetch(url, options);
  };
  const execute = (argv, options) => run(argv, {
    ...options, env: { ...options.env, HOME: isolatedHome, USERPROFILE: isolatedHome },
  });
  let dexClosed;
  const daemon = await startDaemon({
    paths, keychain: { get: async () => undefined },
    installFactory: options => new InstallService({ ...options, offline: true, fetch: fetchPinsOnly, execute }),
    supervisorOptions: {
      execute: async (argv, options) => {
        if (argv[1] !== join(options.cwd, 'bin/dex.mjs') || argv[2] !== 'start') return execute(argv, options);
        // Keep the production start command in the reviewed manifest and substitute only its test process.
        assert.equal(options.cwd, join(paths.apps, id, manifest.version));
        assert.equal(dexClosed, undefined, 'The loopback trader should only launch once.');
        ({ closed: dexClosed } = await startLocalDex(argv[0], options.cwd, data, isolatedHome, cleanup));
        return { code: 0, stdout: '', stderr: '' };
      },
    },
  });
  cleanup.push(daemon.close);
  const hub = await connectAgent(paths, 'dex-parity');
  cleanup.push(() => hub.close());
  const plan = await hubCall(hub, 'hub_install_plan', { ref: 'local:' + checkout }, 180_000);
  const { stagingId } = plan;
  assert.equal(plan.trust, 'community');
  assert.deepEqual(plan.gitDependencies.map(({ name }) => name), ['trac-msb', 'trac-peer']);
  for (const { name, source, integrity, rewrittenFiles, archive } of plan.gitDependencies) {
    const pin = locked.packages['node_modules/' + name];
    assert.equal(source, pin.resolved);
    assert.equal(integrity, pin.integrity);
    assert.deepEqual(rewrittenFiles, ['peer/package-lock.json', 'peer/package.json']);
    assert.ok(plan.files.includes(archive));
    assert.ok(plan.installScripts.some(script => script.name === name && script.events.includes('postinstall')));
  }
  await verifyPatches(plan.stagingPath, false);
  const confirm = { stagingId, userConfirmed: true, data };
  assert.match((await call(hub, 'hub_confirm_install', confirm)).content[0].text, /Run the security scan/);
  const scan = await hubCall(hub, 'hub_security_scan', { stagingId }, 60_000);
  const failures = scan.groups.filter(group => group.severity === 'fail');
  assert.deepEqual(failures, []);
  assert.ok(scan.groups.some(group => group.rule === 'SEC-LOCK-URL' && group.count >= 2));
  assert.match((await call(hub, 'hub_confirm_install', confirm)).content[0].text, /needs an agent security review/);
  const warningRules = [...new Set(scan.groups.filter(group => group.severity === 'warn').map(group => group.rule))];
  for (const rule of warningRules) {
    for (let page = 1; page !== null;) {
      const result = await hubCall(hub, 'hub_security_scan', { stagingId, rule, page }, 60_000);
      assert.ok(result.findings.length);
      page = result.nextPage;
    }
  }
  await hubCall(hub, 'hub_submit_review', { stagingId, review: {
    verdict: 'warn',
    summary: 'Review of the pinned peer dependencies, patch hooks and loopback fixture.',
    checked: warningRules,
    findings: [
      { file: 'peer/package.json', line: 37, evidence: 'The peer postinstall runs three local patch scripts.' },
      { file: 'peer/node_modules/trac-msb/scripts/hypercore-stallfix/apply.mjs', line: 109,
        evidence: 'The patch checks installed Hypercore versions and replicator file digests.' },
    ],
  } });
  await verifyPatches(plan.stagingPath, false);
  assert.match((await call(hub, 'hub_confirm_install', confirm)).content[0].text, /accept the security warnings/);
  assert.match((await call(hub, 'hub_confirm_install', { ...confirm, userConfirmed: false })).content[0].text, /explicitly confirm/);
  const entry = await hubCall(hub, 'hub_confirm_install', { ...confirm, acceptWarnings: true }, 180_000);
  const { app } = entry;
  assert.equal(app, join(paths.apps, id, manifest.version));
  assert.equal(entry.data, data);
  assert.deepEqual(await readFile(join(checkout, 'peer/package.json')), sourcePackage);
  assert.deepEqual(await readFile(join(checkout, 'peer/package-lock.json')), sourceLock);
  await verifyPatches(app, true);
  t.diagnostic('Installed through the real review gate and verified both Hypercore markers and the DEX peer patch.');
  const { node, config } = runtimeVars(entry);
  const direct = await directClient(entry);
  cleanup.push(() => direct.close());
  const inventory = await json(new URL('../../registry/parity/' + id + '.json', import.meta.url));
  const proxied = await toolDefinitions(t, direct, hub, manifest, inventory);

  const reads = new Map();
  for (const [name, args] of Object.entries(read)) {
    const [a, b] = await Promise.all([call(direct, name, args), call(hub, proxied(name), args)]);
    assert.ok(!a.isError, name + ' should succeed.');
    assertSame(b, a, name);
    reads.set(name, JSON.parse(a.content[0].text));
  }
  assert.equal(reads.get('dex_book').pair.pair, 'TNK/USDC');
  assert.equal(reads.get('dex_book').book.bids[0].price, '1');
  assert.equal(reads.get('dex_wallets').balances.SOL.wallet, '0');
  assert.equal(reads.get('dex_rewards').ok, true);

  for (const [name, args] of Object.entries(invalid)) {
    const [a, b] = await Promise.all([call(direct, name, args), call(hub, proxied(name), args)]);
    assert.equal(a.isError, true, name + ' should reject the arguments.');
    assert.match(a.content[0].text, /Input validation error|Invalid input|Invalid arguments|Amount must be positive/i);
    assertSame(b, a, name);
  }
  assert.deepEqual(Object.keys(inventory.tools).sort(), [...new Set([...Object.keys(read), ...Object.keys(invalid)])].sort());
  t.diagnostic(Object.keys(read).length + ' paired successful read calls and ' + Object.keys(invalid).length + ' paired DEX validation errors.');

  const cli = async (...args) => checkedRun([node, join(app, 'bin/dex.mjs'), ...args, '--config', config],
    { cwd: app, env: npmEnvironment(node) }, 'Running standalone DEX ' + args.join(' '));
  const standaloneStatus = parseJsonOutput(await cli('status'));
  assert.equal(standaloneStatus.running, true);
  const nodeVersion = await checkedRun([node, '--version'], { env: npmEnvironment(node) }, 'Checking the selected DEX Node');
  assert.equal(standaloneStatus.versions.node, nodeVersion.trim());
  const { url } = await daemon.dashboard(id);
  assert.ok(standaloneStatus.dashboard === url, 'The dashboard service must use the original DEX link.');
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 303);
  delete standaloneStatus.dashboard;
  const status = await hubCall(hub, 'hub_start', { id });
  assert.equal(status.attached, true);
  assertSame(status.details, standaloneStatus, 'DEX status');
  assert.ok(!JSON.stringify(await hubCall(hub, 'hub_status')).includes('?t='));
  assert.equal((await hubCall(hub, 'hub_logs', { id })).logs.trim(), (await cli('logs')).trim());
  for (const [name, args] of [['dex_wallets', ['balances']], ['dex_stake', ['stake', 'status']], ['dex_rewards', ['rewards', 'status']]]) {
    assertSame(parseJsonOutput(await cli(...args)), reads.get(name), name + ' CLI');
  }
  assert.equal((await hubCall(hub, 'hub_stop', { id })).running, false);
  assert.equal(await dexClosed, 0);
  assert.equal(parseJsonOutput(await cli('status')).running, false);
  assert.equal((await hubCall(hub, 'hub_stop', { id })).running, false);
});
