import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { InstallService } from '../src/install/service.mjs';
import { installDependencies } from '../src/install/npm.mjs';
import { renameInstallPath } from '../src/install/rename.mjs';
import { treeSnapshot } from '../src/install/tree.mjs';
import { run } from '../src/exec.mjs';
import { createPageInstalls } from '../src/page/installs.mjs';
import { appSecrets, createKeychain } from '../src/secrets/keychain.mjs';
import { createRedactor } from '../src/secrets/redact.mjs';
import { StateStore } from '../src/state.mjs';
import { Supervisor } from '../src/supervisor/index.mjs';
import { SourceStore } from '../src/sources/index.mjs';
import { releaseSignatureBytes, sha256 } from '../src/sources/signatures.mjs';
import { fixtureManifest, emptyLock, json, tarFixture, tempHub } from './helpers/fixtures.mjs';

const PASS = { verdict: 'pass', summary: 'Fixture checked', checked: ['manifest', 'index.mjs'], findings: [] };
const CONFIRM = { userConfirmed: true };

function fakeSupervisor(state) {
  const calls = [];
  const running = new Set();
  return {
    calls, running, failHealth: false,
    status(id) { calls.push(['status', id]); return { running: running.has(id) }; },
    start(id) { calls.push(['start', state.read().apps[id]?.version]); running.add(id); return { ok: true }; },
    stop(id) {
      calls.push(['stop', state.read().apps[id]?.version]);
      if (this.refuseStop) return { ok: false, message: 'Still busy' };
      running.delete(id);
      return { ok: true };
    },
    health(id) { calls.push(['health', state.read().apps[id]?.version]); return { healthy: !this.failHealth }; },
  };
}

async function localApp(directory, overrides = {}) {
  await mkdir(directory, { recursive: true });
  const manifest = fixtureManifest({ type: 'local', path: directory }, overrides);
  await json(join(directory, 'agenthub.json'), manifest);
  await json(join(directory, 'package.json'), { name: manifest.id, version: manifest.version });
  await json(join(directory, 'package-lock.json'), emptyLock);
  await writeFile(join(directory, 'index.mjs'), 'export const fixture = true;\n');
  return 'local:' + directory;
}

async function setup(t, options = {}) {
  const { paths, directory } = await tempHub(t);
  const state = new StateStore(paths);
  const supervisor = fakeSupervisor(state);
  const activity = [];
  const fetch = options.fetch ?? (async () => { assert.fail('Unexpected network request.'); });
  const init = { paths, state, supervisor, activity: entry => activity.push(entry), offline: true, fetch, ...options };
  const service = new InstallService(init);
  return { paths, directory, state, supervisor, service, activity, init };
}

async function reviewed(service, ref, review = PASS) {
  const plan = await service.plan(ref);
  await service.scan(plan.stagingId);
  await service.submitReview(plan.stagingId, review);
  return plan;
}

test('confirmation requires the scan, review, matching staging ID, tree and explicit user consent', async t => {
  const { directory, service, supervisor, init } = await setup(t);
  const ref = await localApp(join(directory, 'fixture'));
  const plan = await service.plan(ref);
  assert.equal((await service.sources.add(ref)).type, 'local');
  assert.equal((await service.search('fixture'))[0].id, plan.manifest.id);
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /run the security scan/i);
  await assert.rejects(service.submitReview(plan.stagingId, PASS), /run the security scan/i);
  await service.scan(plan.stagingId);
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /agent security review/i);
  const secondPlan = await service.plan(ref);
  await service.scan(secondPlan.stagingId);
  await service.submitReview(secondPlan.stagingId, PASS);
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /agent security review/i);
  await service.submitReview(plan.stagingId, { ...PASS, verdict: 'fail' });
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /agent security review failed/i);
  await service.submitReview(plan.stagingId, PASS);
  await assert.rejects(service.confirm(plan.stagingId), /explicitly confirm/i);
  await writeFile(join(plan.stagingPath, 'index.mjs'), 'export const changed = true;');
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /staged files changed/i);
  assert.deepEqual(supervisor.calls, []);
  const thirdPlan = await reviewed(service, ref);
  const nextService = new InstallService(init);
  const installed = await nextService.confirm(thirdPlan.stagingId, CONFIRM);
  assert.equal(installed.data, join(init.paths.data, 'fixture-app'));
  assert.deepEqual(supervisor.calls, [['start', '1.0.0'], ['health', '1.0.0']]);
});

test('a failing security scan prevents activation even after a passing agent review', async t => {
  const { directory, state, service, supervisor } = await setup(t);
  const path = join(directory, 'fixture');
  const ref = await localApp(path);
  await writeFile(join(path, 'index.mjs'), "import fs from 'node:fs';\nfs.readFileSync('~/.ssh/fixture-only');");
  const { stagingId } = await service.plan(ref);
  assert.equal((await service.scan(stagingId)).status, 'fail');
  await service.submitReview(stagingId, PASS);
  await assert.rejects(service.confirm(stagingId, { ...CONFIRM, acceptWarnings: true }), /scan failed/i);
  assert.deepEqual(state.read().apps, {});
  assert.deepEqual(supervisor.calls, []);
});

async function lifecycleFixture(directory, allowed, own = false) {
  const ref = await localApp(directory, { runtime: { install: 'npm-ci' }, permissions: { installScripts: allowed, files: ['{app}'] } });
  const name = 'fixture-marker';
  const dep = 'packages/' + name;
  await mkdir(join(directory, dep), { recursive: true });
  const root = { name: 'fixture-app', version: '1.0.0', workspaces: ['packages/*'], dependencies: { [name]: '1.0.0' } };
  if (own) root.scripts = { postinstall: 'node marker.cjs' };
  await json(join(directory, 'package.json'), root);
  await json(join(directory, dep, 'package.json'), { name, version: '1.0.0', scripts: { postinstall: 'node marker.cjs' } });
  await json(join(directory, 'package-lock.json'), {
    name: root.name, version: root.version, lockfileVersion: 3, requires: true,
    packages: { '': root, ['node_modules/' + name]: { resolved: dep, link: true },
      [dep]: { name, version: '1.0.0', hasInstallScript: true } },
  });
  const script = "require('node:fs').writeFileSync('marker.txt', 'ran after confirmation');\n";
  await writeFile(join(directory, dep, 'marker.cjs'), script);
  if (own) await writeFile(join(directory, 'marker.cjs'), script);
  return { ref, dep };
}

for (const allowed of [true, false]) {
  test('real npm preserves the review boundary for a ' + (allowed ? 'declared' : 'undeclared') + ' dependency', async t => {
    const { directory, service, supervisor } = await setup(t, { execute: run });
    const { ref, dep } = await lifecycleFixture(join(directory, 'fixture'), allowed ? ['fixture-marker'] : []);
    const plan = await service.plan(ref);
    const marker = join(plan.stagingPath, dep, 'marker.txt');
    assert.equal(plan.installScripts.some(item => item.name === 'fixture-marker'), true);
    await assert.rejects(stat(marker), { code: 'ENOENT' });
    const report = await service.scan(plan.stagingId);
    assert.equal(report.status, allowed ? 'pass' : 'warn', JSON.stringify(report));
    await assert.rejects(stat(marker), { code: 'ENOENT' });
    if (!allowed) await assert.rejects(service.submitReview(plan.stagingId, PASS), /SEC-INSTALL-DEP/);
    await service.submitReview(plan.stagingId, allowed ? PASS : { ...PASS, checked: ['SEC-INSTALL-DEP'] });
    await assert.rejects(stat(marker), { code: 'ENOENT' });
    assert.deepEqual(supervisor.calls, []);
    if (!allowed) await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /accept the security warnings/);
    const installed = await service.confirm(plan.stagingId, { ...CONFIRM, acceptWarnings: !allowed });
    if (allowed) assert.equal(await readFile(join(installed.app, dep, 'marker.txt'), 'utf8'), 'ran after confirmation');
    else await assert.rejects(stat(join(installed.app, dep, 'marker.txt')), { code: 'ENOENT' });
    await assert.rejects(stat(join(directory, 'fixture', dep, 'marker.txt')), { code: 'ENOENT' });
  });
}

test('an absolute npm workspace link survives plan, review and moving the release into place', async t => {
  const { directory, service } = await setup(t, {
    execute: async (argv, { cwd }) => {
      if (argv.includes('ci')) {
        await mkdir(join(cwd, 'node_modules'));
        await symlink(join(cwd, 'packages', 'fixture-marker'), join(cwd, 'node_modules', 'fixture-marker'),
          process.platform === 'win32' ? 'junction' : 'dir');
      }
      return { code: 0 };
    },
  });
  const { ref, dep } = await lifecycleFixture(join(directory, 'fixture'), ['fixture-marker']);
  const plan = await reviewed(service, ref);
  assert.ok(plan.installScripts.some(script => script.name === 'fixture-marker'));
  const staged = await treeSnapshot(plan.stagingPath);
  const installed = await service.confirm(plan.stagingId, CONFIRM);
  assert.equal(await realpath(join(installed.app, 'node_modules', 'fixture-marker')), await realpath(join(installed.app, dep)));
  assert.deepEqual(await treeSnapshot(installed.app), staged);
  await assert.rejects(stat(plan.stagingPath), { code: 'ENOENT' });
});

test('a staged release with the previous relative link hash can still be reviewed and confirmed', async t => {
  const { directory, paths, service } = await setup(t);
  const app = join(directory, 'fixture');
  const ref = await localApp(app);
  await mkdir(join(app, 'sub'));
  await symlink(join('..', 'index.mjs'), join(app, 'sub', 'index.mjs'));
  const plan = await service.plan(ref);
  const pendingPath = join(paths.staging, plan.stagingId, 'pending.json');
  const { treeHashVersion, ...oldPending } = JSON.parse(await readFile(pendingPath, 'utf8'));
  const { treeHash } = await treeSnapshot(plan.stagingPath, { legacyLinks: true });
  assert.equal(treeHashVersion, 2);
  assert.notEqual(oldPending.plannedTreeHash, treeHash);
  await json(pendingPath, { ...oldPending, plannedTreeHash: treeHash });
  await service.scan(plan.stagingId);
  await service.submitReview(plan.stagingId, PASS);
  assert.equal((await service.confirm(plan.stagingId, CONFIRM)).version, plan.manifest.version);
});

test('a verified release with reviewed warnings can install, and finding pages survive a restart', async t => {
  const code = [
    "import {spawn} from 'node:child_process';",
    "spawn('fixture-process');",
    ...Array.from({ length: 23 }, (_, i) => "fetch('https://host" + i + ".fixture.invalid');"),
  ].join('\n');
  const archive = tarFixture([
    { path: 'index.mjs', contents: code },
    { path: 'package-lock.json', contents: JSON.stringify(emptyLock) },
  ]);
  const manifest = fixtureManifest({ type: 'url', url: 'https://fixture.invalid/release.tar.gz', sha256: sha256(archive) });
  const { service, init } = await setup(t, {
    fetch: async () => new Response(archive),
    sources: { resolve: async () => ({ manifest, sourceId: 'trac', trust: 'verified' }) },
  });
  const { stagingId } = await service.plan(manifest.id);
  await assert.rejects(service.scan(stagingId, { page: 1 }), /run the security scan/i);
  const summary = await service.scan(stagingId);
  assert.equal(summary.status, 'warn');
  assert.deepEqual(summary.counts, { fail: 0, warn: 24, info: 1 });
  const network = summary.groups.find(group => group.rule === 'SEC-NETWORK');
  assert.equal(network.count, 23);
  assert.equal(network.examples.length, 5);
  assert.deepEqual(network.runtime, { reachable: 23, unreachable: 0 });
  const restarted = new InstallService(init);
  const first = await restarted.scan(stagingId, { rule: 'SEC-NETWORK', page: 1 });
  assert.equal(first.nextPage, 2);
  assert.equal(first.findings.length, 20);
  const second = await restarted.scan(stagingId, { rule: 'SEC-NETWORK', page: first.nextPage });
  assert.equal(second.findings.length, 3);
  assert.equal(second.nextPage, null);
  assert.ok(second.findings.every(item => item.runtime && item.rule === 'SEC-NETWORK'));
  await assert.rejects(restarted.submitReview(stagingId, { ...PASS, checked: ['SEC-NETWORK'] }), /SEC-PROCESS/);
  await restarted.submitReview(stagingId, { ...PASS, checked: ['SEC-NETWORK', 'SEC-PROCESS'] });
  assert.equal((await restarted.confirm(stagingId, CONFIRM)).trust, 'verified');
});

test('a declared root lifecycle script runs only after confirmation', async t => {
  const { directory, service } = await setup(t);
  const { ref } = await lifecycleFixture(join(directory, 'fixture'), ['fixture-app'], true);
  const plan = await reviewed(service, ref, { ...PASS, checked: ['SEC-INSTALL-DEP'] });
  assert.ok(plan.installScripts.some(item => item.name === 'fixture-app'));
  await assert.rejects(stat(join(plan.stagingPath, 'marker.txt')), { code: 'ENOENT' });
  const installed = await service.confirm(plan.stagingId, { ...CONFIRM, acceptWarnings: true });
  assert.equal(await readFile(join(installed.app, 'marker.txt'), 'utf8'), 'ran after confirmation');
  await assert.rejects(stat(join(installed.app, 'packages/fixture-marker/marker.txt')), { code: 'ENOENT' });
});

test('staging refuses Git preparation and npm config before invoking npm', async t => {
  const { directory } = await tempHub(t);
  await json(join(directory, 'package.json'), { name: 'fixture', dependencies: { marker: 'git+https://fixture.invalid/fixture.git' } });
  await json(join(directory, 'package-lock.json'), emptyLock);
  const options = { execute: () => { assert.fail('npm must not run for this input.'); } };
  const manifest = fixtureManifest({ type: 'local', path: directory }, { runtime: { install: 'npm-ci' } });
  await assert.rejects(installDependencies(directory, manifest, options), /public GitHub/);
  await writeFile(join(directory, '.npmrc'), 'ignore-scripts=false\n');
  await assert.rejects(installDependencies(directory, manifest, options), /npm configuration/);
});

test('npm planning forwards only allowed proxy configuration and redacts npm errors', async t => {
  const forwarded = {
    HTTP_PROXY: 'http://fixture-user:fixture%40password@proxy.invalid:8080',
    HTTPS_PROXY: 'http://proxy.invalid:8080', ALL_PROXY: 'socks5://proxy.invalid:1080', NO_PROXY: 'localhost',
    http_proxy: 'http://fixture-user:fixture%40password@proxy.invalid:8080', https_proxy: 'http://proxy.invalid:8082',
    all_proxy: 'socks5://proxy.invalid:1081', no_proxy: '127.0.0.1',
    NODE_EXTRA_CA_CERTS: '/home/fixture/certs.pem', SSL_CERT_FILE: '/home/fixture/ca.pem',
    npm_config_proxy: 'http://proxy.invalid:8083', npm_config_https_proxy: 'http://proxy.invalid:8084',
    npm_config_noproxy: 'localhost', npm_config_cafile: '/home/fixture/npm.pem',
    NPM_CONFIG_PROXY: 'http://proxy.invalid:8085', NPM_CONFIG_HTTPS_PROXY: 'http://proxy.invalid:8086',
    NPM_CONFIG_NOPROXY: 'localhost', NPM_CONFIG_CAFILE: '/home/fixture/npm.pem',
  };
  if (process.platform === 'win32') {
    for (const key of Object.keys(forwarded)) if (key !== key.toUpperCase()) forwarded[key] = forwarded[key.toUpperCase()];
  }
  const excluded = { NPM_TOKEN: 'fixture-npm-token', NODE_AUTH_TOKEN: 'fixture-auth-token',
    NPM_CONFIG_USERCONFIG: '/home/fixture/.npmrc', npm_config_userconfig: '/home/fixture/other.npmrc',
    npm_config_registry: 'https://other.invalid/', NODE_OPTIONS: '--no-warnings' };
  const { directory, paths, service } = await setup(t, {
    execute: async (argv, { env }) => {
      assert.equal(argv.includes('ci'), true);
      assert.equal(Object.entries(forwarded).filter(([key, value]) => env[key] !== value).length, 0,
        'The npm child did not receive all of the proxy and CA settings.');
      for (const key of Object.keys(excluded)) assert.equal(Object.hasOwn(env, key), false, key);
      return { code: 1, stderr: [
        '\u001b[31mnpm error code ERR_SSL_WRONG_VERSION_NUMBER\u001b[0m',
        'npm error request via ' + forwarded.HTTP_PROXY + ' failed: fixture@password',
        'npm error socks5://username-only@proxy.invalid:1080 https://registry.invalid/dep.tgz?access_token=query-fixture',
        'npm error token=assignment-fixture _authToken=auth-fixture Authorization: Basic header-fixture',
        'npm error /home/fixture/npm/file C:\\Users\\fixture-windows\\npm\\file',
        'npm error A complete log of this run can be found in: /tmp/log-fixture',
      ].join('\n') };
    },
  });
  const ref = await localApp(join(directory, 'fixture'), { runtime: { install: 'npm-ci' } });
  const variables = { ...forwarded, ...excluded };
  const previous = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, variables);
  await assert.rejects(service.plan(ref), error => {
    assert.ok(error.message.startsWith('The hub could not install dependencies from the lockfile.'));
    assert.ok(error.message.includes('ERR_SSL_WRONG_VERSION_NUMBER'));
    assert.ok(error.message.includes('http://proxy.invalid:8080'));
    assert.ok(error.message.includes('~/npm/file'));
    assert.ok(!/fixture-user|fixture%40password|fixture@password|username-only|query-fixture|assignment-fixture|auth-fixture|header-fixture|\/home\/fixture|fixture-windows|log-fixture|\u001b/.test(error.message),
      'The plan error exposed private data.');
    return true;
  });
  assert.deepEqual(await readdir(paths.staging), []);
});

test('npm preflight checks active workspaces and leaves standalone nested packages alone', async t => {
  const { directory } = await tempHub(t);
  await mkdir(join(directory, 'standalone'));
  await json(join(directory, 'package.json'), { name: 'fixture' });
  await json(join(directory, 'standalone', 'package.json'), {
    name: 'standalone', dependencies: { marker: 'github:owner/marker' },
  });
  await json(join(directory, 'package-lock.json'), emptyLock);
  const manifest = fixtureManifest({ type: 'local', path: directory }, { runtime: { install: 'npm-ci' } });
  let runs = 0;
  const options = { npmCache: join(directory, 'cache'), execute: argv => {
    runs++;
    assert.ok(argv.includes('ci') && argv.includes('--ignore-scripts'));
    return { code: 0 };
  } };
  assert.equal(await installDependencies(directory, manifest, options), true);
  await json(join(directory, 'package.json'), { name: 'fixture', workspaces: ['standalone'] });
  await assert.rejects(installDependencies(directory, manifest, options), /full 40-character commit SHA/);
  assert.equal(runs, 1);
});

const COMMIT = 'a'.repeat(40);
const PIN = 'github:fixture/marker#' + COMMIT;
const GIT_URL = 'https://codeload.github.com/fixture/marker/tar.gz/' + COMMIT;
const GIT_RESOLVED = 'git+ssh://git@github.com/fixture/marker.git#' + COMMIT;

test('npm accepts a full GitHub commit archive URL only with a locked integrity digest', async t => {
  const { directory } = await tempHub(t);
  const manifest = fixtureManifest({ type: 'local', path: directory }, { runtime: { install: 'npm-ci' } });
  const writeInputs = async (resolved, integrity) => {
    const pkg = { name: 'fixture', version: '1.0.0', dependencies: { marker: resolved } };
    await json(join(directory, 'package.json'), pkg);
    await json(join(directory, 'package-lock.json'), { ...emptyLock, packages: {
      '': pkg, 'node_modules/marker': { version: '1.0.0', resolved, integrity },
    } });
  };
  let calls = 0;
  const options = { npmCache: join(directory, 'cache'), execute: async argv => {
    calls++;
    assert.ok(argv.includes('ci') && argv.includes('--ignore-scripts'));
    return { code: 0 };
  } };
  const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
  await writeInputs(GIT_URL, integrity);
  assert.equal(await installDependencies(directory, manifest, options), true);
  await writeInputs(GIT_URL, undefined);
  await assert.rejects(installDependencies(directory, manifest, options), /strong integrity digest/);
  await writeInputs(GIT_URL.replace(COMMIT, 'main'), integrity);
  await assert.rejects(installDependencies(directory, manifest, options), /unsafe npm dependency source/);
  assert.equal(calls, 1);
});

async function gitFixture(directory, { installScripts = ['fixture-marker', 'fixture-peer'], integrity, spec = PIN,
  resolved = GIT_RESOLVED } = {}) {
  const ref = await localApp(directory, {
    runtime: { install: 'npm-ci', npmProjects: ['peer'] },
    permissions: { installScripts, files: ['{app}'] },
  });
  const peer = join(directory, 'peer');
  await mkdir(peer);
  const packages = { name: 'fixture-peer', version: '1.0.0', dependencies: { 'fixture-marker': spec },
    scripts: { postinstall: 'node marker.cjs', prepare: 'node after.cjs' } };
  await json(join(peer, 'package.json'), packages);
  await json(join(peer, 'package-lock.json'), {
    lockfileVersion: 2, packages: { '': packages, 'node_modules/fixture-marker': {
      version: '1.0.0', resolved, integrity, hasInstallScript: true,
    } },
    dependencies: { 'fixture-marker': { version: GIT_RESOLVED } },
  });
  await writeFile(join(peer, 'marker.cjs'), [
    "const fs = require('node:fs');",
    "if (fs.readFileSync('node_modules/fixture-marker/marker.txt', 'utf8') !== 'installed\\n') process.exit(2);",
    "fs.appendFileSync('peer.txt', 'postinstall\\n');",
  ].join('\n'));
  await writeFile(join(peer, 'after.cjs'), "require('node:fs').appendFileSync('peer.txt', 'prepare\\n');\n");
  return ref;
}

function gitArchive(scripts = { postinstall: 'node marker.cjs', test: 'node never.cjs' }, dependencies) {
  const dir = 'marker-' + COMMIT + '/';
  return tarFixture([
    { path: dir + 'package.json', contents: JSON.stringify({ name: 'fixture-marker', version: '1.0.0', scripts, dependencies }) },
    { path: dir + 'marker.cjs', contents: "require('node:fs').appendFileSync('marker.txt', 'installed\\n');\n" },
    { path: dir + 'never.cjs', contents: 'process.exit(1);' },
  ]);
}

test('a GitHub commit stages as a local tarball and runs its declared hooks after confirmation', async t => {
  const calls = [];
  const { directory, service } = await setup(t, { execute: run, fetch: async (url, options) => {
    // A plan also reads the official list (reserved app IDs, revocations); this test is about the Git archive.
    if (String(url).includes('/Trac-Systems/agent-hub-apps/')) return new Response(null, { status: 404 });
    calls.push(url);
    assert.equal(options.redirect, 'manual');
    return new Response(gitArchive());
  } });
  const source = join(directory, 'fixture');
  const ref = await gitFixture(source);
  const original = await readFile(join(source, 'peer/package-lock.json'));
  const plan = await service.plan(ref);
  assert.deepEqual(calls, [GIT_URL]);
  const [pin] = plan.gitDependencies;
  assert.equal(pin.commit, COMMIT);
  assert.equal(pin.source, GIT_RESOLVED);
  assert.equal(pin.path, 'peer/node_modules/fixture-marker');
  assert.match(pin.integrity, /^sha512-/);
  assert.deepEqual(pin.rewrittenFiles, ['peer/package-lock.json', 'peer/package.json']);
  const stagedLock = JSON.parse(await readFile(join(plan.stagingPath, 'peer/package-lock.json')));
  assert.equal(stagedLock.lockfileVersion, 3);
  assert.equal(stagedLock.dependencies, undefined);
  assert.equal(stagedLock.packages['node_modules/fixture-marker'].resolved, 'file:' + pin.archive.slice('peer/'.length));
  assert.equal(stagedLock.packages['node_modules/fixture-marker'].integrity, pin.integrity);
  assert.deepEqual(plan.installScripts.map(({ name, events }) => [name, events]),
    [['fixture-marker', ['postinstall']], ['fixture-peer', ['postinstall', 'prepare']]]);
  const marker = 'peer/node_modules/fixture-marker/marker.txt';
  for (const path of [marker, 'peer/peer.txt']) await assert.rejects(stat(join(plan.stagingPath, path)), { code: 'ENOENT' });
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /Run the security scan/);
  await service.scan(plan.stagingId);
  const { findings } = await service.scan(plan.stagingId, { rule: 'SEC-LOCK-URL' });
  assert.ok(findings.some(item => item.file === 'peer/package-lock.json' && item.evidence.startsWith('fixture-marker git+ssh:')));
  await service.submitReview(plan.stagingId, { ...PASS, checked: ['SEC-LOCK-URL'] });
  await assert.rejects(stat(join(plan.stagingPath, marker)), { code: 'ENOENT' });
  const installed = await service.confirm(plan.stagingId, { ...CONFIRM, acceptWarnings: true });
  assert.equal(await readFile(join(installed.app, marker), 'utf8'), 'installed\n');
  assert.equal(await readFile(join(installed.app, 'peer/peer.txt'), 'utf8'), 'postinstall\nprepare\n');
  assert.deepEqual(await readFile(join(source, 'peer/package-lock.json')), original);
  await assert.rejects(stat(join(source, marker)), { code: 'ENOENT' });
});

test('staging refuses mutable Git references and requires the declared commit to match the lockfile', async t => {
  const { directory, service } = await setup(t, { execute: async () => ({ code: 0 }) });
  const source = join(directory, 'fixture');
  for (const ref of ['main', 'v1.0.0', 'abc1234']) {
    const specification = 'github:fixture/marker#' + ref;
    await assert.rejects(service.plan(await gitFixture(join(source, ref), { spec: specification })), /full 40-character commit SHA/);
    await assert.rejects(service.plan(await gitFixture(join(source, ref + '-lock'), {
      resolved: 'git+ssh://git@github.com/fixture/marker.git#' + ref,
    })), /full 40-character commit SHA/);
  }
  await assert.rejects(service.plan(await gitFixture(join(source, 'missing'), {
    spec: 'github:fixture/marker#' + 'b'.repeat(40),
  })), /missing its exact commit/);
});

test('staging a GitHub package also resolves its transitive GitHub dependency from a local archive', async t => {
  const leaf = 'b'.repeat(40);
  const dependencies = { 'fixture-leaf': 'github:fixture/leaf#' + leaf };
  const { directory, service } = await setup(t, { fetch: async url => {
    if (url === GIT_URL) return new Response(gitArchive({}, dependencies));
    assert.equal(url, 'https://codeload.github.com/fixture/leaf/tar.gz/' + leaf);
    return new Response(tarFixture([{
      path: 'leaf-' + leaf + '/package.json',
      contents: JSON.stringify({ name: 'fixture-leaf', version: '1.0.0' }),
    }]));
  } });
  const source = join(directory, 'fixture');
  const ref = await gitFixture(source);
  const file = join(source, 'peer/package-lock.json');
  const lock = JSON.parse(await readFile(file));
  Object.assign(lock.packages['node_modules/fixture-marker'], { dependencies, hasInstallScript: false });
  lock.packages['node_modules/fixture-leaf'] = { version: '1.0.0', resolved: dependencies['fixture-leaf'] };
  await json(file, lock);
  const plan = await service.plan(ref);
  assert.deepEqual(plan.gitDependencies.map(({ commit, rewrittenFiles }) => [commit, rewrittenFiles]), [
    [COMMIT, ['peer/package-lock.json', 'peer/package.json']],
    [leaf, ['peer/package-lock.json']],
  ]);
  for (const { name, path } of plan.gitDependencies) {
    const installed = JSON.parse(await readFile(join(plan.stagingPath, path, 'package.json')));
    assert.equal(installed.name, name);
  }
});

test('GitHub staging rejects redirects, oversized archives, preparation hooks and digest mismatches', async t => {
  const { directory, init } = await setup(t);
  const source = join(directory, 'fixture');
  const ref = await gitFixture(source, { integrity: 'sha512-' + Buffer.alloc(64).toString('base64') });
  const cases = [
    [() => Response.redirect('https://fixture.invalid/archive', 302), /redirected away from GitHub/],
    [() => new Response(null, { headers: { 'content-length': String(32 * 1024 * 1024) } }), /size limit/],
    [() => new Response(gitArchive({ prepare: 'node never.cjs' })), /needs preparation before packaging/],
    [() => new Response(gitArchive()), /does not match its locked integrity/],
  ];
  for (const [fetch, message] of cases) {
    const service = new InstallService({ ...init, fetch: async url => {
      assert.equal(url, GIT_URL);
      return fetch();
    } });
    await assert.rejects(service.plan(ref), message);
  }
});

test('a locked Git integrity mismatch repacks once, reports both digests and prevents npm ci', async t => {
  const expected = 'sha512-' + Buffer.alloc(64).toString('base64');
  const downloads = [], digests = [], commands = [];
  let versions;
  const { directory, service } = await setup(t, {
    fetch: async url => {
      if (String(url).includes('/Trac-Systems/agent-hub-apps/')) return new Response(null, { status: 404 });
      downloads.push(url);
      return new Response(gitArchive());
    },
    execute: async (argv, options) => {
      const command = argv.find(word => ['pack', 'version', 'ci'].includes(word));
      commands.push(command);
      assert.notEqual(command, 'ci', 'a mismatched archive must never reach npm ci');
      const result = await run(argv, options);
      if (command === 'pack') {
        const destination = argv[argv.indexOf('--pack-destination') + 1];
        const [file] = await readdir(destination);
        const bytes = await readFile(join(destination, file));
        digests.push('sha512-' + createHash('sha512').update(bytes).digest('base64'));
      } else if (command === 'version') versions = JSON.parse(result.stdout);
      return result;
    },
  });
  const ref = await gitFixture(join(directory, 'fixture'), { integrity: expected });
  await assert.rejects(service.plan(ref), error => {
    for (const text of ['fixture-marker', 'fixture/marker#' + COMMIT, expected, digests[1],
      'Node.js ' + versions?.node, 'npm ' + versions?.npm]) {
      assert.ok(text && error.message.includes(text), error.message);
    }
    return true;
  });
  assert.deepEqual(downloads, [GIT_URL, GIT_URL]);
  assert.deepEqual(commands, ['pack', 'pack', 'version']);
  assert.equal(digests.length, 2);
});

test('npm bin linking never runs an undeclared workspace prepare script', async t => {
  const { directory, service } = await setup(t, { execute: run });
  const source = join(directory, 'fixture');
  const { ref, dep } = await lifecycleFixture(source, []);
  const file = join(source, dep, 'package.json');
  const pkg = JSON.parse(await readFile(file));
  await json(file, { ...pkg, scripts: { prepare: 'node marker.cjs' } });
  const plan = await reviewed(service, ref, { ...PASS, checked: ['SEC-INSTALL-DEP'] });
  const marker = join(dep, 'marker.txt');
  await assert.rejects(stat(join(plan.stagingPath, marker)), { code: 'ENOENT' });
  const installed = await service.confirm(plan.stagingId, { ...CONFIRM, acceptWarnings: true });
  await assert.rejects(stat(join(installed.app, marker)), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(join(installed.app, dep, 'package.json'))).scripts.prepare, 'node marker.cjs');
});

test('upgrade keeps one previous release, rolls back a failed check and logs why', async t => {
  let fail = false;
  const execute = async (argv, options) => {
    assert.equal(argv[0], process.execPath);
    assert.match(argv[1], /index\.mjs$/);
    assert.equal(argv[2], join(options.cwd, 'config.json'));
    return { code: 0, stdout: 'check output\n' + JSON.stringify({ ready: !fail }) };
  };
  const { directory, service, state, supervisor, activity } = await setup(t, { execute });
  const path = join(directory, 'fixture');
  const first = await reviewed(service, await localApp(path));
  const v1 = await service.confirm(first.stagingId, CONFIRM);
  const agentLoop = {
    schedule: { enabled: false, agent: 'claude', everyHours: 4, maxMinutes: 45, lastRun: null, nextRun: null },
    history: [],
  };
  state.update(snapshot => {
    snapshot.apps[v1.manifest.id].agentLoop = agentLoop;
    return snapshot;
  });
  const second = await reviewed(service, await localApp(path, { version: '1.1.0' }));
  const v2 = await service.confirm(second.stagingId, CONFIRM);
  assert.equal(v2.previous, v1.version);
  assert.deepEqual(v2.agentLoop, agentLoop);
  assert.ok((await stat(v1.app)).isDirectory());
  const check = { label: 'Fixture readiness', argv: ['{node}', '{app}/index.mjs', '{app}/config.json'], expect: 'ready == true' };
  const third = await reviewed(service, await localApp(path, { version: '1.2.0', install: { checks: [check] } }));
  const beforeCalls = supervisor.calls.length;
  fail = true;
  await assert.rejects(service.confirm(third.stagingId, CONFIRM), /Fixture readiness.*review was kept.*confirm again/);
  assert.equal(state.read().apps['fixture-app'].version, '1.1.0');
  assert.equal(state.read().apps['fixture-app'].previous, '1.0.0');
  assert.equal(supervisor.running.has('fixture-app'), true);
  assert.deepEqual(supervisor.calls.slice(beforeCalls), [['status', 'fixture-app'], ['stop', '1.1.0'], ['start', '1.1.0']]);
  assert.ok(activity.some(entry => entry.kind === 'rollback' && entry.text.includes('Fixture readiness')));
  assert.ok((await stat(v1.app)).isDirectory());
  await assert.rejects(stat(join(v2.app, '..', '1.2.0')), { code: 'ENOENT' });

  fail = false;
  const v3 = await service.confirm(third.stagingId, CONFIRM);
  await assert.rejects(stat(third.stagingPath), { code: 'ENOENT' });
  assert.equal(v3.previous, '1.1.0');
  await assert.rejects(stat(v1.app), { code: 'ENOENT' });
  assert.ok((await stat(v2.app)).isDirectory());
  await service.hold(v3.manifest.id, true);
  await service.skip(v3.manifest.id, '1.2.0');
  const rolledBack = await service.rollback(v3.manifest.id);
  assert.equal(rolledBack.version, '1.1.0');
  assert.equal(rolledBack.previous, '1.2.0');
  assert.equal(rolledBack.hold, true);
  assert.deepEqual(rolledBack.skip, ['1.2.0']);
  assert.deepEqual(rolledBack.agentLoop, agentLoop);
  await mkdir(rolledBack.data, { recursive: true });
  await service.uninstall(v3.manifest.id);
  assert.deepEqual(state.read().apps, {});
  assert.ok((await stat(rolledBack.data)).isDirectory());
});

test('a failed install keeps its original files and review for confirmation after the cause is fixed', async t => {
  let ready = false;
  const checks = [{ label: 'Fixture setup', argv: ['{node}', '{app}/index.mjs'] }];
  const { directory, paths, state, service, init } = await setup(t, {
    execute: async (argv, { cwd }) => {
      if (argv.includes('rebuild') && argv.includes('--ignore-scripts=false')) {
        await writeFile(join(cwd, 'generated.txt'), 'generated by an approved script');
      }
      if (argv[0] !== process.execPath || resolve(cwd, argv[1]) !== join(cwd, 'index.mjs')) return { code: 0 };
      assert.equal(await readFile(join(cwd, 'generated.txt'), 'utf8'), 'generated by an approved script');
      return { code: ready ? 0 : 1 };
    },
  });
  const fixture = join(directory, 'fixture');
  const ref = await localApp(fixture, { install: { checks }, permissions: { installScripts: ['fixture-app'] } });
  await json(join(fixture, 'package.json'), {
    name: 'fixture-app', version: '1.0.0', scripts: { postinstall: 'node index.mjs' },
  });
  const plan = await reviewed(service, ref, { ...PASS, checked: [...PASS.checked, 'SEC-INSTALL-DEP'] });
  // Older hub versions recorded the review only under the app version.
  await rm(join(paths.staging, plan.stagingId, 'review.json'));
  const original = await treeSnapshot(plan.stagingPath);
  const page = createPageInstalls({ paths, state, emit() {}, mutate: fn => fn(), redact: message => message });
  await assert.rejects(page.confirm(service, plan.stagingId, { ...CONFIRM, acceptWarnings: true }),
    /Fixture setup.*review was kept.*confirm again/);
  assert.deepEqual(state.read().apps, {});
  assert.deepEqual(await readdir(paths.apps), []);
  assert.deepEqual(await treeSnapshot(plan.stagingPath), original);
  assert.equal(page.get(plan.stagingId).ready, true);
  assert.match(page.get(plan.stagingId).message, /review was kept/);

  const restarted = new InstallService(init);
  await reviewed(restarted, ref, { ...PASS, summary: 'A separate review', checked: [...PASS.checked, 'SEC-INSTALL-DEP'] });
  assert.equal(page.get(plan.stagingId).review.summary, PASS.summary);
  ready = true;
  const installed = await page.confirm(restarted, plan.stagingId, { ...CONFIRM, acceptWarnings: true });
  assert.equal(installed.version, '1.0.0');
  assert.equal(await readFile(join(installed.app, 'generated.txt'), 'utf8'), 'generated by an approved script');
  await assert.rejects(stat(join(paths.staging, plan.stagingId)), { code: 'ENOENT' });
});

test('confirmation retries transient Windows rename errors and removes staging on success', async t => {
  const failures = ['EPERM', 'EACCES', 'EBUSY'];
  const waits = [];
  const { directory, paths, service } = await setup(t, {
    renamePath: (from, to) => renameInstallPath(from, to, {
      platform: 'win32', wait: async ms => waits.push(ms),
      move: async (...args) => {
        if (failures.length) throw Object.assign(new Error('Fixture lock'), { code: failures.shift() });
        return rename(...args);
      },
    }),
  });
  const plan = await reviewed(service, await localApp(join(directory, 'fixture')));
  const result = await service.confirm(plan.stagingId, CONFIRM);
  assert.equal(result.version, '1.0.0');
  assert.deepEqual(waits, [100, 200, 400]);
  assert.deepEqual(await readdir(paths.staging), []);
});

test('persistent Windows rename errors restore the running version and keep the reviewed update', async t => {
  let locked = false;
  let attempts = 0;
  const waits = [];
  const { directory, paths, state, supervisor, service } = await setup(t, {
    renamePath: (from, to) => renameInstallPath(from, to, {
      platform: 'win32', wait: async ms => waits.push(ms),
      move: async (...args) => {
        if (!locked) return rename(...args);
        attempts++;
        throw Object.assign(new Error('Fixture lock'), { code: 'EPERM' });
      },
    }),
  });
  const fixture = join(directory, 'fixture');
  const first = await reviewed(service, await localApp(fixture));
  await service.confirm(first.stagingId, CONFIRM);
  const update = await reviewed(service, await localApp(fixture, { version: '1.1.0' }));
  const { id, version } = update.manifest;
  locked = true;
  await assert.rejects(service.confirm(update.stagingId, CONFIRM), /Windows could not move.*review was kept.*confirm again/);
  assert.equal(attempts, 5);
  assert.deepEqual(waits, [100, 200, 400, 800]);
  assert.equal(state.read().apps[id].version, '1.0.0');
  assert.equal(supervisor.running.has(id), true);
  assert.deepEqual(await readdir(paths.staging), [update.stagingId]);
  await assert.rejects(stat(join(paths.apps, id, version)), { code: 'ENOENT' });

  locked = false;
  assert.equal((await service.confirm(update.stagingId, CONFIRM)).version, version);
  assert.deepEqual(await readdir(paths.staging), []);
});

test('a stop guard refuses an upgrade and a health failure restores the running version', async t => {
  const { directory, service, state, supervisor } = await setup(t);
  const path = join(directory, 'fixture');
  await service.confirm((await reviewed(service, await localApp(path))).stagingId, CONFIRM);
  const ref = await localApp(path, { version: '1.1.0' });
  const busy = await reviewed(service, ref);
  supervisor.refuseStop = true;
  await assert.rejects(service.confirm(busy.stagingId, CONFIRM), /Still busy/);
  assert.equal(state.read().apps['fixture-app'].version, '1.0.0');
  assert.equal(supervisor.running.has('fixture-app'), true);
  supervisor.refuseStop = false;
  supervisor.failHealth = true;
  const retry = await reviewed(service, ref);
  const before = supervisor.calls.length;
  await assert.rejects(service.confirm(retry.stagingId, CONFIRM), /health check/);
  assert.deepEqual(supervisor.calls.slice(before), [
    ['status', 'fixture-app'], ['stop', '1.0.0'], ['start', '1.1.0'], ['health', '1.1.0'],
    ['stop', '1.1.0'], ['start', '1.0.0'],
  ]);
  assert.equal(state.read().apps['fixture-app'].version, '1.0.0');
});

test('uninstall archives managed data intact and reinstall reports the archive', async t => {
  const now = () => Date.parse('2026-11-30T12:34:56Z');
  const { directory, paths, service, state, activity } = await setup(t, { now });
  const ref = await localApp(join(directory, 'fixture'));
  const { data, manifest: { id } } = await service.confirm((await reviewed(service, ref)).stagingId, CONFIRM);
  await mkdir(join(data, 'wallet'), { recursive: true });
  await writeFile(join(data, 'wallet', 'test-key'), 'fixture key');
  const archivedData = join(paths.dataArchive, id + '-20261130T123456Z');
  assert.deepEqual(await service.uninstall(id, { keepData: false }), { id, keptData: false, archivedData });
  assert.deepEqual(state.read().apps, {});
  await assert.rejects(stat(data), { code: 'ENOENT' });
  assert.equal(await readFile(join(archivedData, 'wallet', 'test-key'), 'utf8'), 'fixture key');
  assert.ok(activity.some(entry => entry.kind === 'uninstall' && entry.text.includes(archivedData)));

  const reinstalled = await service.confirm((await reviewed(service, ref)).stagingId, CONFIRM);
  assert.deepEqual(reinstalled.archivedData, [archivedData]);
  await assert.rejects(stat(join(reinstalled.data, 'wallet', 'test-key')), { code: 'ENOENT' });
});

test('an archive move failure restores the running installation', async t => {
  const { directory, paths, service, state, supervisor } = await setup(t);
  const ref = await localApp(join(directory, 'fixture'));
  const installed = await service.confirm((await reviewed(service, ref)).stagingId, CONFIRM);
  const { data, app, manifest: { id } } = installed;
  await mkdir(data);
  await writeFile(join(data, 'test-key'), 'fixture key');
  await symlink(join(directory, 'elsewhere'), paths.dataArchive, 'dir');
  const before = supervisor.calls.length;
  await assert.rejects(service.uninstall(id, { keepData: false }), /could not move .* archive/i);
  assert.deepEqual(supervisor.calls.slice(before), [['status', id], ['stop', installed.version], ['start', installed.version]]);
  assert.equal(state.read().apps[id].app, app);
  assert.equal(await readFile(join(data, 'test-key'), 'utf8'), 'fixture key');
  assert.ok((await stat(app)).isDirectory());
});

test('uninstall leaves an external data folder untouched', async t => {
  const { directory, service } = await setup(t);
  const ref = await localApp(join(directory, 'fixture'));
  const data = join(directory, 'external-data');
  await mkdir(data);
  await writeFile(join(data, 'test-key'), 'fixture key');
  const { manifest: { id } } = await service.confirm((await reviewed(service, ref)).stagingId, { ...CONFIRM, data });
  await assert.rejects(service.uninstall(id, { keepData: false }), /outside the hub/i);
  assert.deepEqual(await service.uninstall(id), { id, keptData: true });
  assert.equal(await readFile(join(data, 'test-key'), 'utf8'), 'fixture key');
});

function signedFixture(version, keys, flags = {}) {
  const key = 'ed25519:' + keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const source = { type: 'url', url: 'https://fixture.invalid/release.tar.gz' };
  const manifest = fixtureManifest(source, { publisher: { name: 'Fixture', key }, version });
  const archive = tarFixture([
    { path: 'agenthub.json', contents: JSON.stringify(manifest) },
    { path: 'index.mjs', contents: 'export const checked = true;' },
    { path: 'package-lock.json', contents: JSON.stringify(emptyLock) },
  ]);
  source.sha256 = sha256(archive);
  const signature = flags.unsigned ? undefined : sign(null, releaseSignatureBytes(manifest), keys.privateKey);
  return { archive, manifest, signature, releaseNotes: 'Security maintenance', sourceId: 'fixture', trust: 'community' };
}

test('publisher pin blocks a rotated key until the user explicitly accepts a signed update', async t => {
  const keys = generateKeyPairSync('ed25519');
  const nextKeys = generateKeyPairSync('ed25519');
  let current = signedFixture('1.0.0', keys);
  const sources = {
    list: () => [{ id: 'fixture', type: 'url', url: current.manifest.source.url }],
    releases: () => [current],
    resolve: () => current,
    fetch: async url => {
      assert.equal(url, current.manifest.source.url);
      return new Response(current.archive);
    },
  };
  const { state, service } = await setup(t, { sources });
  await service.confirm((await reviewed(service, 'fixture-app')).stagingId, CONFIRM);
  assert.equal(state.read().apps['fixture-app'].publisherKey, current.manifest.publisher.key);
  current = signedFixture('1.1.0', nextKeys);
  const [listed] = await service.checkUpdates();
  assert.equal(listed.security, true);
  assert.equal(listed.publisherKeyChanged, true);
  assert.equal(state.read().apps['fixture-app'].version, '1.0.0');
  const plan = await service.updatePlan('fixture-app');
  assert.ok(plan.diff.sections.includes('publisher'));
  await service.scan(plan.stagingId);
  await service.submitReview(plan.stagingId, PASS);
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /publisher key changed/);
  const v2 = await service.confirm(plan.stagingId, { ...CONFIRM, acceptNewPublisherKey: true });
  assert.equal(v2.publisherKey, current.manifest.publisher.key);

  current = signedFixture('1.2.0', nextKeys, { unsigned: true });
  const unsigned = await reviewed(service, 'fixture-app');
  await assert.rejects(service.confirm(unsigned.stagingId, CONFIRM), /prove its publisher key/);
});

test('a fresh install that never ran cleans up its folder even when the stop fails, so it can be installed again', async t => {
  const { directory, service, state, supervisor, paths } = await setup(t);
  const ref = await localApp(join(directory, 'fixture'));
  const start = supervisor.start;
  supervisor.start = function (id) { this.calls.push(['start', id]); throw new Error('Set FIXTURE_TOKEN first.'); };
  supervisor.stop = function (id) { this.calls.push(['stop', id]); throw new Error('The app has no config yet.'); };
  const plan = await reviewed(service, ref);
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /FIXTURE_TOKEN/);
  await assert.rejects(stat(join(paths.apps, plan.manifest.id, plan.manifest.version)), { code: 'ENOENT' });
  await assert.rejects(stat(join(paths.apps, plan.manifest.id, '.releases', plan.manifest.version + '.json')), { code: 'ENOENT' });
  assert.deepEqual(state.read().apps, {});
  supervisor.start = start;
  const again = await reviewed(service, ref);
  assert.equal((await service.confirm(again.stagingId, CONFIRM)).version, plan.manifest.version);
});

test('a status command failure before launch rolls back the release without calling stop', async t => {
  const { directory, init, paths, state } = await setup(t);
  const ref = await localApp(join(directory, 'fixture'));
  const calls = [];
  const supervisor = new Supervisor({ paths, getEntry: id => state.read().apps[id], redactor: createRedactor(), keychain: {},
    execute: async argv => {
      calls.push(argv);
      return { code: null, error: { code: 'ENOENT' }, stdout: '', stderr: '' };
    } });
  t.after(() => supervisor.close());
  const service = new InstallService({ ...init, supervisor });
  const plan = await reviewed(service, ref);
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /Could not check whether Fixture is running/);
  assert.equal(calls.length, 1);
  assert.deepEqual(state.read().apps, {});
  await assert.rejects(stat(join(paths.apps, plan.manifest.id, plan.manifest.version)), { code: 'ENOENT' });
  await assert.rejects(stat(join(paths.apps, plan.manifest.id, '.releases', plan.manifest.version + '.json')), { code: 'ENOENT' });
});

test('a failed start remains tracked when stop and status both fail, and a reviewed retry can recover it', async t => {
  const { directory, init, paths, state, supervisor, service } = await setup(t);
  const ref = await localApp(join(directory, 'fixture'));
  const { start, stop, status } = supervisor;
  supervisor.start = () => { throw new Error('Fixture start failed.'); };
  supervisor.stop = () => { throw new Error('Fixture stop unavailable.'); };
  supervisor.status = () => { throw new Error('Fixture status unavailable.'); };
  const plan = await reviewed(service, ref);
  await assert.rejects(service.confirm(plan.stagingId, CONFIRM), /Fixture start failed.*could not fully restore/);
  const { id, version } = plan.manifest;
  assert.equal(state.read().apps[id].version, version);
  assert.ok(state.read().apps[id].failedInstall);
  assert.ok((await stat(join(paths.apps, id, version))).isDirectory());
  assert.ok((await stat(join(paths.apps, id, '.releases', version + '.json'))).isFile());

  Object.assign(supervisor, { start, stop, status });
  const restartedService = new InstallService(init);
  const retry = await reviewed(restartedService, ref);
  assert.equal((await restartedService.confirm(retry.stagingId, CONFIRM)).version, version);
  assert.equal(state.read().apps[id].failedInstall, undefined);
});

for (const [failure, result] of [
  ['missing secret-tool', { code: null, error: { code: 'ENOENT' } }],
  ['missing D-Bus session', { code: 1, stderr: 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY' }],
  ['missing Secret Service', { code: 1, stderr: 'secret-tool: The name org.freedesktop.secrets was not provided by any .service files' }],
]) test('Linux install treats ' + failure + ' as unset only for optional secrets', async t => {
  const { directory, init, paths, state, supervisor } = await setup(t);
  let usable = false;
  const keychain = createKeychain({ paths, platform: 'linux', execute: async ([cmd, action]) => {
    assert.equal(cmd, 'secret-tool');
    if (!usable) return { stdout: '', stderr: '', ...result };
    assert.equal(action, 'lookup');
    return { code: 0, stdout: Buffer.from('synthetic-test-secret').toString('base64') };
  } });
  assert.equal((await keychain.available()).available, false);
  await keychain.remove('fixture-app', 'FIXTURE_TOKEN');
  await assert.rejects(keychain.set('fixture-app', 'FIXTURE_TOKEN', 'synthetic-test-secret'), /keychain is unavailable/);
  const start = supervisor.start;
  supervisor.start = async function (id) {
    const secrets = await appSecrets(state.read().apps[id].manifest, keychain);
    assert.equal('FIXTURE_TOKEN' in secrets, usable);
    return start.call(this, id);
  };
  const service = new InstallService({ ...init, keychain });
  const app = join(directory, 'fixture');
  const secret = { env: 'FIXTURE_TOKEN', label: 'Fixture token' };
  const optional = await reviewed(service, await localApp(app, { secrets: [{ ...secret, required: false }] }));
  await service.confirm(optional.stagingId, CONFIRM);
  const required = await reviewed(service, await localApp(app, {
    version: '1.1.0', secrets: [{ ...secret, required: true }],
  }));
  const before = supervisor.calls.length;
  await assert.rejects(service.confirm(required.stagingId, CONFIRM), /Linux system keychain is unavailable/);
  assert.equal(supervisor.calls.length, before);
  assert.equal(state.read().apps['fixture-app'].version, optional.manifest.version);
  assert.ok((await stat(required.stagingPath)).isDirectory());
  await assert.rejects(stat(join(paths.apps, 'fixture-app', '1.1.0')), { code: 'ENOENT' });
  await assert.rejects(stat(join(paths.apps, 'fixture-app', '.releases', '1.1.0.json')), { code: 'ENOENT' });
  usable = true;
  assert.equal((await service.confirm(required.stagingId, CONFIRM)).version, '1.1.0');
});

test('an update waits for an app that stops slowly, and restarts it when the stop never finishes', async t => {
  const { directory, service, state, supervisor } = await setup(t, { slowStopMs: 300 });
  const path = join(directory, 'fixture');
  const first = await reviewed(service, await localApp(path));
  await service.confirm(first.stagingId, CONFIRM);
  supervisor.running.add('fixture-app');
  // Slow stop: the supervisor gives up waiting, but the app finishes stopping shortly after.
  supervisor.stop = function (id) {
    this.calls.push(['stop', state.read().apps[id]?.version]);
    setTimeout(() => this.running.delete(id), 100);
    throw new Error('Fixture App is still stopping.');
  };
  const second = await reviewed(service, await localApp(path, { version: '1.1.0' }));
  const updated = await service.confirm(second.stagingId, CONFIRM);
  assert.equal(updated.version, '1.1.0');
  assert.ok(supervisor.running.has('fixture-app'));

  // A stop that never finishes fails the update, and the app is started again on its current version.
  supervisor.stop = function (id) {
    this.calls.push(['stop', state.read().apps[id]?.version]);
    throw new Error('Fixture App is still stopping.');
  };
  const third = await reviewed(service, await localApp(path, { version: '1.2.0' }));
  const before = supervisor.calls.length;
  await assert.rejects(service.confirm(third.stagingId, CONFIRM), /still stopping/);
  assert.equal(state.read().apps['fixture-app'].version, '1.1.0');
  assert.deepEqual(supervisor.calls.slice(before).filter(([kind]) => kind !== 'status').at(-1), ['start', '1.1.0']);
});

test('a Git dependency digest error names a Node.js build with a different compression library', async () => {
  const { otherCompressor } = await import('../src/install/git-dependencies.mjs');
  assert.equal(otherCompressor('1.3.0.1-motley-788cb3c'), '');
  assert.equal(otherCompressor(undefined), '');
  assert.match(otherCompressor('1.2.12'), /different compression library.*nodejs\.org/);
});

test('a Git reference inside a dependency is accepted when the lockfile pins that commit as a GitHub archive', async t => {
  // 11-30: intercom-dex 0.1.69 locks trac-msb as a codeload archive while trac-peer's package.json names it by Git.
  const { stageGitDependencies } = await import('../src/install/git-dependencies.mjs');
  const { directory } = await tempHub(t);
  const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
  const lock = commit => ({ lockfileVersion: 3, packages: {
    '': { name: 'fixture', version: '1.0.0', dependencies: { marker: GIT_URL, user: '1.0.0' } },
    'node_modules/marker': { version: '1.0.0', resolved: GIT_URL, integrity },
    'node_modules/user': { version: '1.0.0', resolved: 'https://registry.npmjs.org/user/-/user-1.0.0.tgz', integrity,
      dependencies: { marker: 'github:fixture/marker#' + commit } },
  } });
  const options = { fetch: async () => assert.fail('Nothing is downloaded from Git'), pack: async () => assert.fail('Nothing is packed') };
  assert.deepEqual(await stageGitDependencies(directory, lock(COMMIT), [], options), []);
  await assert.rejects(stageGitDependencies(directory, lock('b'.repeat(40)), [], options), /missing its exact commit/);
  const unlocked = lock(COMMIT);
  delete unlocked.packages['node_modules/marker'].integrity;
  await assert.rejects(stageGitDependencies(directory, unlocked, [], options), /missing its exact commit/);
});

test('unfinished plans can be cancelled and are pruned after a day or once their base version changed', async t => {
  let clock = Date.now();
  const { directory, service, paths } = await setup(t, { now: () => clock });
  const ref = await localApp(join(directory, 'fixture'));
  const staged = async () => (await readdir(paths.staging)).sort();
  const first = await service.plan(ref);
  const second = await service.plan(ref);
  assert.deepEqual(await staged(), [first.stagingId, second.stagingId].sort());

  assert.deepEqual(await service.discardStaging(first.stagingId), { stagingId: first.stagingId, id: first.manifest.id, discarded: true });
  await assert.rejects(service.confirm(first.stagingId, CONFIRM), /could not be found/);
  assert.deepEqual(await staged(), [second.stagingId]);

  assert.deepEqual(await service.pruneStaging(), []);
  clock += 25 * 60 * 60 * 1000;
  assert.deepEqual(await service.pruneStaging(), [second.stagingId]);
  assert.deepEqual(await staged(), []);

  clock = Date.now();
  const installedPlan = await reviewed(service, ref);
  await service.confirm(installedPlan.stagingId, CONFIRM);
  await localApp(join(directory, 'fixture'), { version: '1.0.1' });
  const update = await service.plan(ref);
  const stale = await service.plan(ref);
  await service.scan(update.stagingId);
  await service.submitReview(update.stagingId, PASS);
  await service.confirm(update.stagingId, CONFIRM);
  // The other plan was made against the version that was just replaced, so it can never be confirmed.
  assert.deepEqual(await service.pruneStaging(), [stale.stagingId]);
});

test('a release folder left by an older failed install without a state entry is moved aside, unless its process runs', async t => {
  const { directory, paths, state, service } = await setup(t);
  const ref = await localApp(join(directory, 'fixture'));
  const first = await service.plan(ref);
  const { id, version } = first.manifest;
  await service.cancel?.(first.stagingId).catch(() => {});
  const appDir = join(paths.apps, id, version);
  await mkdir(join(paths.apps, id, '.releases'), { recursive: true });
  await mkdir(appDir, { recursive: true });
  await writeFile(join(appDir, 'left-behind.txt'), 'x');
  await writeFile(join(paths.apps, id, '.releases', version + '.json'), '{}');
  await writeFile(join(paths.keepers, id + '.pid'), String(process.pid));
  await assert.rejects(service.plan(ref), /already on disk/);
  await writeFile(join(paths.keepers, id + '.pid'), '999999');
  const plan = await service.plan(ref);
  assert.equal(plan.manifest.version, version);
  assert.deepEqual(state.read().apps, {});
  await assert.rejects(stat(appDir), { code: 'ENOENT' });
  const [moved] = await readdir(join(paths.home, 'orphans'));
  assert.match(moved, new RegExp('^' + id + '-' + version.replace(/\./g, '\\.') + '-'));
  assert.equal(await readFile(join(paths.home, 'orphans', moved, 'app', 'left-behind.txt'), 'utf8'), 'x');
  assert.equal(await readFile(join(paths.home, 'orphans', moved, 'release.json'), 'utf8'), '{}');
});

test('an app cannot use, contain or sit inside another installed app\'s data folder (issue #12)', async t => {
  const { directory, service } = await setup(t);
  const victimData = join(directory, 'apps-data', 'wallet-app');
  await mkdir(join(victimData, 'node'), { recursive: true });
  await writeFile(join(victimData, 'node', 'keypair.json'), 'fixture key');
  await service.confirm((await reviewed(service, await localApp(join(directory, 'victim'), { id: 'wallet-app' }))).stagingId,
    { ...CONFIRM, data: victimData });
  for (const [name, data] of [['same', victimData], ['inside', join(victimData, 'node')], ['parent', join(directory, 'apps-data')]]) {
    const ref = await localApp(join(directory, 'other-' + name), { id: 'other-' + name, paths: { data } });
    await assert.rejects(service.plan(ref), /overlaps the data folder of the installed app wallet-app/, name);
  }
  // Through a symlink as well.
  const link = join(directory, 'link-to-wallet');
  await symlink(victimData, link, 'dir');
  await assert.rejects(service.plan(await localApp(join(directory, 'other-link'), { id: 'other-link', paths: { data: link } })),
    /overlaps the data folder/);
  // A separate folder is fine, and the plan names the resolved data folder for the reviewer.
  const own = join(directory, 'own-data');
  const plan = await service.plan(await localApp(join(directory, 'other-own'), { id: 'other-own', paths: { data: own } }));
  assert.equal(plan.dataFolder, own);
  // A chosen folder at install time is checked too.
  const chosen = await reviewed(service, await localApp(join(directory, 'other-chosen'), { id: 'other-chosen' }));
  await assert.rejects(service.confirm(chosen.stagingId, { ...CONFIRM, data: join(victimData, 'node') }), /overlaps the data folder/);
  assert.equal(await readFile(join(victimData, 'node', 'keypair.json'), 'utf8'), 'fixture key');
});
