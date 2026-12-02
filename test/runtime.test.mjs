import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createActivity } from '../src/activity.mjs';
import { run } from '../src/exec.mjs';
import { cli as invokeCli } from '../src/cli.mjs';
import { Gateway } from '../src/gateway/index.mjs';
import { runInstallChecks } from '../src/install/checks.mjs';
import { runApprovedScripts } from '../src/install/npm.mjs';
import { keyCommand } from '../src/keys/commands.mjs';
import { satisfiesNodeRange } from '../src/manifest/node-range.mjs';
import { validateManifest } from '../src/manifest/validate.mjs';
import { appSummary } from '../src/page/views.mjs';
import { createKeychain, appSecrets } from '../src/secrets/keychain.mjs';
import { readSecret } from '../src/secrets/input.mjs';
import { createRedactor } from '../src/secrets/redact.mjs';
import { Supervisor } from '../src/supervisor/index.mjs';
import { captureLogs, tailLogs } from '../src/supervisor/logs.mjs';
import { prepareCommand, runtimeVars } from '../src/supervisor/runtime.mjs';
import { entry, eventually, runFixtureApp, temporary } from './support.mjs';

test('Node ranges cover the registry, prereleases and shorthand', () => {
  const cases = [
    ['22.13.0', '>=22.13', true],
    ['22.12.9', '>=22.13', false],
    ['22.23.1', '>=23.11.0', false],
    ['24.0.0', '>=23.11.0', true],
    ['22.15.0', '>=22.13 <23 || 24.x', true],
    ['25.0.0', '>=22.13 <23 || 24.x', false],
    ['24.2.8', '23.11 - 24.2', true],
    ['24.3.0', '23.11 - 24.2', false],
    ['22.13.9', '~22.13.1', true],
    ['22.14.0', '~22.13.1', false],
    ['0.1.9', '^0.1.2', true],
    ['0.2.0', '^0.1.2', false],
    ['25.0.0-rc.2', '>=25.0.0-rc.1 <26', true],
    ['25.1.0-rc.2', '>=25.0.0-rc.1 <26', false],
  ];
  for (const [version, range, expected] of cases) assert.equal(satisfiesNodeRange(version, range), expected);
  assert.throws(() => satisfiesNodeRange('22.13.0', 'newest'), /Invalid Node version range/);
});

test('activity records are ordered, filterable, and private', async t => {
  const { paths } = await temporary(t);
  const activity = createActivity(paths, { now: () => new Date(0) });
  await Promise.all([
    activity.logActivity({ kind: 'install', appId: 'echo-app', text: 'Installed' }),
    activity.logActivity({ kind: 'tool', appId: 'echo-app', text: 'Called echo_ping.', money: true, agent: 'fixture' }),
  ]);
  await writeFile(paths.activity, 'incomplete row\n', { flag: 'a' });
  if (process.platform !== 'win32') assert.equal((await stat(paths.activity)).mode & 0o777, 0o600);
  const rows = await activity.readActivity();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    time: '1970-01-01T00:00:00.000Z', kind: 'tool', appId: 'echo-app',
    text: 'Called echo_ping.', money: true, agent: 'fixture',
  });
  assert.deepEqual(await activity.readActivity({ limit: 1, kind: 'install' }), [rows[1]]);
  assert.deepEqual(await activity.readActivity({ limit: 0 }), []);
});

test('keychain adapters use stdin for writes, private lookups and clear missing entries', async t => {
  const { paths } = await temporary(t);
  for (const platform of ['darwin', 'linux']) {
    const fixtureValue = randomUUID() + '\\ "\n 雪';
    let encoded;
    const keychain = createKeychain({
      paths, platform,
      execute: async (argv, options) => {
        assert.ok(!JSON.stringify(argv).includes(fixtureValue), 'The keychain write exposed data in argv.');
        const [, command] = argv;
        if (command === '-i') {
          assert.match(options.input, /^add-generic-password -U -s agent-hub-[a-f0-9]+ -a echo-app:ECHO_TOKEN -X [a-f0-9]+\n$/);
          encoded = Buffer.from(options.input.trimEnd().split(' ').at(-1), 'hex').toString();
        }
        if (command === 'store') encoded = options.input;
        if (['delete-generic-password', 'clear'].includes(command)) encoded = undefined;
        if (['find-generic-password', 'lookup'].includes(command)) {
          return encoded === undefined
            ? { code: platform === 'darwin' ? 44 : 1, stdout: '', stderr: '' }
            : { code: 0, stdout: encoded + '\n', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(await keychain.get('echo-app', 'ECHO_TOKEN'), undefined);
    assert.equal((await keychain.available()).available, true);
    await keychain.set('echo-app', 'ECHO_TOKEN', fixtureValue);
    assert.ok(await keychain.get('echo-app', 'ECHO_TOKEN') === fixtureValue, 'The keychain did not preserve the input.');
    await keychain.remove('echo-app', 'ECHO_TOKEN');
    assert.equal(await keychain.get('echo-app', 'ECHO_TOKEN'), undefined);
    await assert.rejects(keychain.set('invalid id', 'ECHO_TOKEN', fixtureValue), /environment variable name/);
  }
  const windows = createKeychain({ paths, platform: 'win32' });
  assert.equal((await windows.available()).available, false);
  await assert.rejects(windows.remove('echo-app', 'ECHO_TOKEN'), /Windows/);
});

test('secret input masks terminal typing and CLI passes only the input stream to storage', async t => {
  const { paths } = await temporary(t);
  const fixtureValue = randomUUID();
  const tty = new PassThrough();
  tty.isTTY = true;
  tty.setRawMode = value => { tty.isRaw = value; };
  const output = [];
  const stream = new Writable({ write: (chunk, _encoding, done) => { output.push(chunk.toString()); done(); } });
  const hidden = readSecret(tty, stream);
  assert.equal(tty.isRaw, true);
  tty.write(fixtureValue + '\r');
  assert.ok(await hidden === fixtureValue, 'The terminal did not preserve the secret input.');
  assert.equal(tty.isRaw, false);
  assert.ok(!output.join('').includes(fixtureValue), 'The terminal displayed the secret.');
  let stored = false;
  const keychain = {
    set: async (id, env, value) => { stored = id === 'echo-app' && env === 'ECHO_TOKEN' && value === fixtureValue; },
    available: async () => ({ available: true }),
  };
  await invokeCli(['secret', 'set', 'echo-app', 'ECHO_TOKEN'], {
    paths, input: Readable.from([fixtureValue + '\r\n']), output: stream, keychain,
  });
  assert.ok(stored);
  await assert.rejects(invokeCli(['secret', 'set', 'echo-app', 'ECHO_TOKEN', fixtureValue], {
    paths, output: stream, keychain,
  }), /Use agent-hub/);
  for (const wrong of ['Ck' + fixtureValue.replaceAll('-', ''), 'dex_key_password']) {
    await assert.rejects(invokeCli(['secret', 'set', 'echo-app', wrong], {
      paths, input: Readable.from(['x\r\n']), output: stream, keychain,
    }), error => /Use the secret name/.test(error.message) && !error.message.includes(wrong));
  }
  await invokeCli(['doctor'], { paths, output: stream, keychain });
  const doctor = JSON.parse(output.at(-1));
  assert.deepEqual(doctor.node, { version: process.versions.node, supported: true });
  assert.deepEqual(doctor.socket, { path: paths.socket, running: false });
  assert.deepEqual(doctor.keychain, { available: true });
  assert.ok(!output.join('').includes(fixtureValue), 'The CLI output contained the secret.');
});

test('secret redaction covers structured values, JSON text and values split across chunks', () => {
  const value = randomUUID() + ' "\\ 雪';
  const redactor = createRedactor();
  redactor.add({ ECHO_TOKEN: value });
  const result = redactor.json({ text: JSON.stringify({ value }), structured: { value } });
  assert.deepEqual(JSON.parse(result.text), { value: '[redacted]' });
  assert.ok(result.structured.value === '[redacted]', 'A structured field was not redacted.');
  const chunks = [];
  const stream = redactor.stream(text => chunks.push(text));
  const bytes = Buffer.from('Logged ' + value + '\n');
  for (const byte of bytes) stream.push(Buffer.from([byte]));
  stream.flush();
  assert.ok(chunks.join('') === 'Logged [redacted]\n', 'Output split across chunks was not redacted.');
});

test('manifest commands expand variables and pass secrets only to the app environment', async t => {
  const { home } = await temporary(t);
  const installed = entry(home);
  installed.manifest.paths.config = '{data}/config.json';
  installed.manifest.secrets[0].required = true;
  const redactor = createRedactor();
  const empty = { get: async () => undefined };
  await assert.rejects(appSecrets(installed.manifest, empty), /Set ECHO_TOKEN/);
  const command = {
    argv: ['{node}', '{app}/server.mjs', '{config}'],
    env: { ECHO_TEST_DATA: '{data}', ECHO_TOKEN: 'manifest default' },
  };
  const fixtureValue = randomUUID();
  const prepared = await prepareCommand(installed, command, {
    keychain: { get: async () => fixtureValue }, redactor,
  });
  assert.equal(prepared.cwd, installed.app);
  assert.equal(prepared.argv[0], process.execPath);
  assert.equal(prepared.argv[2], join(installed.data, 'config.json'));
  assert.equal(prepared.env.ECHO_TEST_DATA, installed.data);
  assert.ok(prepared.env.ECHO_TOKEN === fixtureValue, 'The app did not receive its keychain value.');
  assert.ok(!JSON.stringify(prepared.argv).includes(fixtureValue), 'The app received the secret in argv.');
  const allowed = await prepareCommand(installed, command, { keychain: empty, redactor, requireSecrets: false });
  assert.equal(allowed.env.ECHO_TOKEN, undefined);
  installed.manifest.runtime.node = '>=999';
  assert.throws(() => runtimeVars(installed), /Echo needs Node\.js >=999/);
});

test('foreground logs rotate and tail across file boundaries', async t => {
  const { home } = await temporary(t);
  const file = join(home, 'captured.log');
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  captureLogs({ stdout, stderr }, file, createRedactor(), { maxBytes: 10 });
  const closed = Promise.all([once(stdout, 'close'), once(stderr, 'close')]);
  stdout.resume();
  stderr.resume();
  stdout.end('first line\n雪 second line\nlast line\n');
  stderr.end();
  await closed;
  assert.ok(existsSync(file + '.3'));
  assert.ok(!existsSync(file + '.4'));
  assert.equal(await tailLogs({ captured: file, lines: 2 }), '雪 second line\nlast line');
  const old = join(home, 'old.txt');
  await writeFile(old, 'older one\nolder two\n');
  await utimes(old, 1, 1);
  await writeFile(join(home, 'new.txt'), 'newest\n');
  assert.equal(await tailLogs({ patterns: [join(home, '*.txt')], cwd: home, lines: 2 }), 'older two\nnewest');
});

test('the original DEX status holds a hub update until it reports idle', async t => {
  const { home, paths } = await temporary(t);
  const dex = entry(home, {}, { id: 'intercom-dex', prefix: 'dex', background: true });
  delete dex.manifest.run.stopGuard;
  dex.manifest.update = { whenIdle: true };
  let details = { running: true };
  const supervisor = new Supervisor({
    paths, getEntry: () => dex, keychain: { get: async () => undefined }, redactor: createRedactor(),
    execute: async () => ({ code: 0, stdout: JSON.stringify(details) }),
  });
  assert.equal(await supervisor.idleForHubUpdate(dex), false);
  details = { running: true, trades: [{ id: 'fixture' }] };
  assert.equal(await supervisor.idleForHubUpdate(dex), false);
  details = { running: true, trades: [] };
  assert.equal(await supervisor.idleForHubUpdate(dex), true);
  // Finished trades stay in the status list; only an unfinished one holds the update.
  details = { running: true, trades: [{ phase: 'complete' }, { phase: 'aborted' }, { phase: 'refunded' }] };
  assert.equal(await supervisor.idleForHubUpdate(dex), true);
  details = { running: true, trades: [{ phase: 'complete' }, { phase: 'locked' }] };
  assert.equal(await supervisor.idleForHubUpdate(dex), false);
  details = { running: true, openTrades: 0, trades: [{ phase: 'locked' }] };
  assert.equal(await supervisor.idleForHubUpdate(dex), true);
  details = { running: false };
  assert.equal(await supervisor.idleForHubUpdate(dex), true);
});

test('supervisor, keeper, MCP, checks and key hooks forward the scrubbed app proxy environment', async t => {
  const { home, paths, cleanup } = await temporary(t);
  const redactor = createRedactor();
  const keychain = { get: async () => undefined };
  const forwarded = {
    HTTP_PROXY: 'http://fixture-runtime-user:fixture-runtime-password@proxy.invalid:8080',
    https_proxy: 'http://proxy.invalid:8080', ALL_PROXY: 'socks5://proxy.invalid:1080', no_proxy: 'localhost',
    npm_config_noproxy: 'localhost', SSL_CERT_FILE: join(home, 'ca.pem'), NODE_USE_ENV_PROXY: '1',
  };
  const blocked = 'HI1_UNRELATED_ENV';
  const previous = Object.fromEntries([...Object.keys(forwarded), blocked].map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const childCheck = `
    const expected = ${JSON.stringify(forwarded)};
    if (Object.entries(expected).some(([key, value]) => process.env[key] !== value) ||
        process.env.${blocked}) throw new Error('Incorrect app environment.');
  `;
  Object.assign(process.env, forwarded, { [blocked]: 'fixture-unrelated' });
  for (const background of [false, true]) {
    const installed = entry(home, {}, { id: background ? 'proxy-bg' : 'proxy-fg', background });
    const cli = join(home, installed.manifest.id + '.mjs');
    await writeFile(cli, childCheck + `
      if (process.argv[2] === 'foreground') console.log('Proxy fixture log ' + process.env.HTTP_PROXY);
      await import(${JSON.stringify(pathToFileURL(join(installed.app, 'cli.mjs')).href)});
    `);
    for (const command of Object.values(installed.manifest.run)) {
      if (command.argv?.[1] === '{app}/cli.mjs') command.argv[1] = cli;
    }
    const supervisor = new Supervisor({ paths, getEntry: () => installed, keychain, redactor, pollInterval: 30 });
    cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
    assert.equal((await supervisor.start(installed)).running, true);
    if (!background) {
      const log = await eventually(async () => {
        const output = await supervisor.logs(installed);
        return output.includes('Proxy fixture log') && output;
      }, 'The keeper did not capture app output.');
      assert.equal(log.includes('fixture-runtime-password'), false);
      assert.ok(log.includes('[redacted]'));
    }
    assert.ok((await supervisor.health(installed)).ok);
    await supervisor.stop(installed);
  }

  const installed = entry(home);
  const mcp = join(home, 'proxy-mcp.mjs');
  await writeFile(mcp, childCheck + `await import(${JSON.stringify(pathToFileURL(join(installed.app, 'server.mjs')).href)});`);
  installed.manifest.mcp.argv = ['{node}', mcp];
  const gateway = new Gateway({ keychain, redactor, version: '0.2.26' });
  cleanup.push(() => gateway.close());
  await gateway.reconcile({ [installed.manifest.id]: installed });
  assert.ok((await gateway.list('tools')).some(tool => tool.name === 'echo_ping'));

  const check = join(home, 'proxy-check.mjs');
  await writeFile(check, childCheck + 'console.log(JSON.stringify({ ok: true, address: "fixture" }));');
  const argv = ['{node}', check];
  installed.manifest.install = { checks: [{ label: 'Proxy fixture', argv, expect: 'ok' }] };
  await runInstallChecks(installed, runtimeVars(installed));
  const key = await keyCommand(run, installed, { public: { argv } }, 'public', { paths, keychain, redactor, data: installed.data });
  assert.deepEqual(key, { address: 'fixture' });
  let rebuilt = false;
  await runApprovedScripts(installed.app, installed.manifest, { installed: true, execute: async (argv, { env }) => {
    assert.ok(argv.includes('rebuild'));
    assert.equal(Object.entries(forwarded).filter(([key, value]) => env[key] !== value).length, 0);
    assert.equal(blocked in env, false);
    rebuilt = true;
    return { code: 0 };
  } });
  assert.equal(rebuilt, true);
});

test('the supervisor restarts a crashed foreground process and checks command and HTTP health', { timeout: 12_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  const requests = [];
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor(),
    fetch: async (url, options) => { requests.push({ url, redirect: options.redirect }); return { ok: false }; },
    pollInterval: 30,
  });
  cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
  const first = await supervisor.start(installed.manifest.id);
  assert.equal(first.running, true);
  assert.equal(first.owned, true);
  assert.deepEqual(await supervisor.health(installed), { ok: true });
  process.kill(first.details.pid, 'SIGKILL');
  await eventually(async () => {
    const current = await supervisor.status(installed);
    return current.running && current.owned && current.details.pid !== first.details.pid
      && (await readFile(join(installed.data, 'starts'), 'utf8')).trim() === 'start\nstart';
  }, 'The supervisor did not restart the foreground fixture.');
  assert.equal((await readFile(join(installed.data, 'starts'), 'utf8')).trim(), 'start\nstart');
  installed.manifest.run.health = { http: 'http://127.0.0.1:8877/health' };
  assert.deepEqual(await supervisor.health(installed), { ok: false });
  assert.deepEqual(requests, [{ url: 'http://127.0.0.1:8877/health', redirect: 'error' }]);
  await supervisor.stop(installed);
  await supervisor.close();
  assert.equal(JSON.parse((await runFixtureApp('status', installed.data)).stdout).running, false);
});

test('supervisor recognizes a stopped CLI and keeps dashboard credentials on the owner path', async t => {
  const { home, paths } = await temporary(t);
  const installed = entry(home);
  installed.manifest.dashboard = { fromStatus: 'dashboard.url' };
  const privateLink = 'http://127.0.0.1:47202/?t=' + randomUUID();
  const ticketLink = 'http://127.0.0.1:7420/auth?t=' + randomUUID();
  let running = false;
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, redactor: createRedactor(), keychain: { get: async () => undefined },
    execute: async argv => {
      if (argv.includes('ticket')) return { code: 0, stdout: JSON.stringify({ url: ticketLink, expiresIn: 60 }) };
      return running ? { code: 0, stdout: JSON.stringify({ running: true, dashboard: { url: privateLink, port: 47202 } }) }
        : { code: 1, stdout: '', stderr: 'Daemon unavailable.' };
    },
  });
  assert.equal((await supervisor.status(installed)).running, false);
  running = true;
  const status = await supervisor.start(installed);
  assert.deepEqual(status.details, { running: true, dashboard: { port: 47202 } });
  assert.ok((await supervisor.dashboard(installed)).url === privateLink);
  installed.manifest.dashboard.ticket = ['{node}', 'ticket'];
  const ticket = await supervisor.dashboard(installed);
  assert.equal(ticket.expiresIn, 60);
  assert.ok(ticket.url === ticketLink);
  assert.ok(!JSON.stringify(await supervisor.status(installed)).includes('?t='));
});

test('supervisor uses the app’s force-stop command only after an explicit request', async t => {
  const { home, paths } = await temporary(t);
  const installed = entry(home);
  installed.manifest.run.stop.forceArgv = [...installed.manifest.run.stop.argv, '--force'];
  const commands = [];
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, redactor: createRedactor(), keychain: { get: async () => undefined },
    execute: async argv => {
      if (argv[2] === 'status') return { code: 0, stdout: '{"blockers":[]}' };
      commands.push(argv);
      return { code: 0, stdout: '' };
    },
  });
  await supervisor.stop(installed);
  await supervisor.stop(installed, { force: true });
  assert.deepEqual(commands.map(argv => argv.includes('--force')), [false, true]);
});

test('an accepted foreground stop never restarts the child if shutdown takes longer than expected', async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  let pid;
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, redactor: createRedactor(), keychain: { get: async () => undefined },
    stopTimeout: 20, pollInterval: 20,
    execute: async (argv, options) => {
      if (argv[2] !== 'stop') return run(argv, options);
      setTimeout(() => process.kill(pid, 'SIGTERM'), 100).unref();
      return { code: 0, stdout: '' };
    },
  });
  cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
  pid = (await supervisor.start(installed)).details.pid;
  await assert.rejects(supervisor.stop(installed), /still stopping/);
  await eventually(async () => !(await supervisor.status(installed)).running, 'The slow stop did not complete.');
  await delay(1100);
  assert.equal((await readFile(join(installed.data, 'starts'), 'utf8')).trim(), 'start');
});

test('starting an app waits for the keeper of a version that reported stopped but has not exited yet', { timeout: 20_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor(), pollInterval: 30,
  });
  cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
  // The previous version's keeper: its app said "stopped", the process still flushes for a moment.
  const { spawn } = await import('node:child_process');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'ignore' });
  t.after(() => old.kill());
  mkdirSync(paths.keepers, { recursive: true });
  writeFileSync(join(paths.keepers, installed.manifest.id + '.pid'), String(old.pid));
  writeFileSync(join(paths.keepers, installed.manifest.id + '.json'),
    JSON.stringify({ keeperPid: old.pid, pid: old.pid, identity: 'previous-version', token: 'old' }));
  const started = Date.now();
  const status = await supervisor.start(installed.manifest.id);
  assert.equal(status.running, true);
  assert.equal(status.owned, true);
  assert.ok(Date.now() - started >= 1000, 'the start waited for the old keeper to exit');
  await supervisor.stop(installed);
});

test('a status or health command that times out while a busy app starts is retried, not taken as a failed start', { timeout: 20_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  let slow = 0;
  const execute = (argv, options) => {
    // The fixture uses one "status" command for status and health. Make the next `slow` calls time out like a busy node.
    if (argv.includes('status') && slow > 0) {
      slow--;
      return Promise.resolve({ code: null, timedOut: true, stdout: '', stderr: '' });
    }
    return run(argv, options);
  };
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor(), execute, pollInterval: 30,
  });
  cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
  slow = 2;
  const started = await supervisor.start(installed.manifest.id);
  assert.equal(started.running, true);
  assert.equal(slow, 0);
  slow = 2;
  assert.deepEqual(await supervisor.health(installed), { ok: true });
  slow = 2;
  assert.equal((await supervisor.patientStatus(installed)).running, true);
  // Three slow answers in a row stay an error.
  slow = 3;
  await assert.rejects(supervisor.patientStatus(installed), error => error.timedOut === true);
  slow = 0;
  await supervisor.stop(installed);
});

test('a previous keeper that outlives its exited app is ended after a short grace instead of blocking the start', { timeout: 20_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor(), pollInterval: 30,
    staleKeeperGrace: 300,
  });
  cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
  // The previous version's keeper recorded its app's exit but its own process stays up (it would for a minute).
  const { spawn } = await import('node:child_process');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  t.after(() => old.kill());
  const exited = once(old, 'exit');
  mkdirSync(paths.keepers, { recursive: true });
  writeFileSync(join(paths.keepers, installed.manifest.id + '.pid'), String(old.pid));
  writeFileSync(join(paths.keepers, installed.manifest.id + '.json'), JSON.stringify({
    keeperPid: old.pid, pid: 2 ** 22 + 7, identity: 'previous-version', token: 'old', exit: { code: 0, signal: null } }));
  const started = Date.now();
  const status = await supervisor.start(installed.manifest.id);
  assert.equal(status.running, true);
  assert.ok(Date.now() - started < 10_000, 'the start did not wait for the whole exit wait');
  const [, signal] = await exited;
  assert.equal(signal, 'SIGTERM');
  await supervisor.stop(installed);
});

test('a start does not count another version’s running process as this version', { timeout: 20_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const previous = entry(home);
  // Same data folder, different release folder: what an update's new version looks like to the supervisor.
  const next = { ...entry(home), app: previous.app + '/.' };
  let current = previous;
  const supervisor = new Supervisor({
    paths, getEntry: () => current, keychain: { get: async () => undefined }, redactor: createRedactor(), pollInterval: 30,
  });
  cleanup.push(() => runFixtureApp('stop', previous.data), () => supervisor.close());
  assert.equal((await supervisor.start(previous.manifest.id)).running, true);
  current = next;
  await assert.rejects(supervisor.start(next.manifest.id), /Another version of this app is still running/);
  current = previous;
  await supervisor.stop(previous);
});

for (const [startupGrace, ready] of [[10_000, true], [300, false]]) {
  test(`a foreground app that is alive but slow to report ready ${ready ? 'gets the startup grace' : 'still fails after a short grace'}`, { timeout: 20_000 }, async t => {
    const { home, paths, cleanup } = await temporary(t);
    const installed = entry(home);
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(installed.data, { recursive: true });
    writeFileSync(join(installed.data, 'start-delay'), '1200');
    const logs = [];
    const supervisor = new Supervisor({
      paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor(), pollInterval: 30,
      startTimeout: 300, startupGrace, log: line => logs.push(line),
    });
    cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
    if (!ready) {
      await assert.rejects(supervisor.start(installed.manifest.id), /did not report that it started|Could not check whether/);
      return;
    }
    assert.equal((await supervisor.start(installed.manifest.id)).running, true);
    assert.ok(logs.some(line => /is still starting/.test(line)));
    await supervisor.stop(installed);
  });
}

test('declared startup progress extends the readiness wait and reports each step', { timeout: 20_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  Object.assign(installed.manifest.run.status, { starting: 'progress.active', step: 'progress.step' });
  assert.deepEqual(validateManifest(installed.manifest), { ok: true, errors: [] });
  const secret = randomUUID();
  const step = 'Opening [redacted] ' + 'x'.repeat(61);
  const redactor = createRedactor();
  redactor.add({ ECHO_TOKEN: secret });
  const logs = [];
  const progress = join(installed.data, 'fixture-status.json');
  await mkdir(installed.data);
  await writeFile(join(installed.data, 'start-delay'), '1800');
  await writeFile(progress, JSON.stringify({ progress: { active: true, step: `  Opening ${secret} ${'x'.repeat(90)}  ` } }));
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor, pollInterval: 30,
    startTimeout: 500, startupGrace: 10_000, log: line => {
      logs.push(line);
      if (line === `Echo is starting: ${step}`) {
        writeFileSync(progress, JSON.stringify({ progress: { active: true, step: 'Loading records' } }));
      }
    },
  });
  cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
  const initial = await supervisor.status(installed);
  assert.equal(initial.starting, true);
  assert.equal(initial.step, step);
  const summary = appSummary(installed, initial, undefined, undefined, []);
  assert.equal(summary.phase, 'Starting');
  assert.equal(summary.step, step);
  const ready = await supervisor.start(installed);
  assert.equal(ready.running, true);
  assert.equal(ready.starting, false);
  assert.deepEqual(logs, ['Echo is starting.', `Echo is starting: ${step}`, 'Echo is starting: Loading records']);
  await supervisor.stop(installed);
});

test('an alive foreground app with a declared startup signal fails without a starting answer', { timeout: 20_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  installed.manifest.run.status.starting = 'starting';
  await mkdir(installed.data);
  await writeFile(join(installed.data, 'start-delay'), '1700');
  const logs = [];
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor(),
    pollInterval: 30, startTimeout: 500, startupGrace: 10_000, log: line => logs.push(line),
  });
  cleanup.push(() => runFixtureApp('stop', installed.data), () => supervisor.close());
  await assert.rejects(supervisor.start(installed), /did not report that it started/);
  assert.equal(supervisor.alive(installed), true);
  assert.deepEqual(logs, []);
  await eventually(async () => (await supervisor.status(installed)).running, 'The fixture never finished starting.');
  await supervisor.stop(installed);
});

test('status timeouts preserve the declared startup answer until a stopped answer arrives', async t => {
  const { home, paths } = await temporary(t);
  const installed = entry(home, {}, { background: true });
  installed.manifest.run.status.starting = 'starting';
  let probes = 0;
  const supervisor = new Supervisor({
    paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor(),
    pollInterval: 10, startTimeout: 60, startupGrace: 5000,
    execute: async (argv, { timeoutMs }) => {
      if (argv[2] !== 'status') return { code: 0 };
      probes++;
      if (probes === 1 || probes === 4) return { code: 0, stdout: '{"running":false}' };
      if (probes === 2) return { code: 0, stdout: '{"starting":true}' };
      if (probes === 3) {
        await delay(timeoutMs);
        return { timedOut: true };
      }
      assert.fail('The supervisor kept waiting after a stopped answer.');
    },
  });
  t.after(() => supervisor.close());
  await assert.rejects(supervisor.start(installed), /did not report that it started/);
  assert.equal(probes, 4);
});
