import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { readFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { daemonRequest } from '../src/daemon/control.mjs';
import { extractTarGz } from '../src/install/tar.mjs';
import { walkTree } from '../src/install/tree.mjs';
import { requireManifest } from '../src/manifest/validate.mjs';
import { sha256 } from '../src/sources/signatures.mjs';
import { writeJsonAtomic } from '../src/state.mjs';
import { currentRelease, pendingHandoff, pointerFile, releaseDirectory } from '../src/updates/hub-launch.mjs';
import { version } from '../src/version.mjs';
import { app, cli, connectAgent, entry, eventually, fixture, runFixtureApp, temporary, writeState } from './support.mjs';
import { tarFixture } from './helpers/fixtures.mjs';
import { location, ok, post } from './helpers/page-fixture.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const hubManifest = JSON.parse(await readFile(join(root, 'agenthub.json'), 'utf8'));
const nextVersion = version.replace(/\d+$/, patch => String(Number(patch) + 1));

async function runtimeArchive(target, { failure = false, retrySelfCheck = false } = {}) {
  const entries = [];
  for (const dir of ['bin', 'src', 'schema', 'registry', 'page']) {
    for await (const { file, path, stat } of walkTree(join(root, dir), { skip: (_, name) => dir === 'page' && name === 'dev' })) {
      if (!stat.isFile()) continue;
      const name = dir + '/' + file;
      let contents = await readFile(path);
      if (failure && name === 'src/daemon/run.mjs') {
        contents = contents.toString().replace('await startDaemon(',
          'await new Promise(resolve => setTimeout(resolve, 60_000));\n    await startDaemon(');
      }
      if (retrySelfCheck && name === 'src/updates/self-test.mjs') {
        contents = contents.toString().replace('  if (version !== expected)',
          '  if (await readFile(paths.home + "/block-self-check").catch(() => undefined)) throw new Error("Fixture self-check blocked.");\n' +
          '  if (version !== expected)');
      }
      entries.push({ path: name, contents, mode: stat.mode & 0o777 });
    }
  }
  for (const file of ['package.json', 'package-lock.json']) {
    const data = JSON.parse(await readFile(join(root, file), 'utf8'));
    data.version = target;
    if (file === 'package-lock.json') data.packages[''].version = target;
    entries.push({ path: file, contents: JSON.stringify(data) });
  }
  return tarFixture(entries);
}

async function echoArchive() {
  const entries = [{ path: 'package-lock.json', contents: JSON.stringify({
    lockfileVersion: 3, packages: { '': { name: 'echo-app', version: fixture.version } },
  }) }];
  for await (const { file, path, stat } of walkTree(app)) {
    if (stat.isFile()) entries.push({ path: file, contents: await readFile(path) });
  }
  return tarFixture(entries);
}

function release(manifest, archive) {
  const file = manifest.id + '-' + manifest.version + '.tar.gz';
  return { manifest: { ...manifest, source: {
    type: 'url', url: 'https://fixture.example/' + file, sha256: sha256(archive),
  } }, archive, file };
}

function hubRelease(archive) {
  return release({ ...hubManifest, version: nextVersion,
    runtime: { ...hubManifest.runtime, install: process.env.AGENT_HUB_A4_REAL_NPM === '1' ? 'npm-ci' : 'none' },
  }, archive);
}

async function startFixtureHub(paths, cleanup, releases, distribution) {
  const directory = join(paths.home, 'fake-registry');
  await mkdir(directory);
  const index = Buffer.from(JSON.stringify({ version: 1, generatedAt: '2099-01-01T00:00:00Z',
    apps: releases.map(({ manifest }) => ({ manifest })) }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicBytes = publicKey.export({ type: 'spki', format: 'der' });
  await Promise.all([
    writeFile(join(directory, 'index.json'), index),
    writeFile(join(directory, 'index.json.sig'), sign(null, index, privateKey).toString('base64')),
    ...releases.map(({ archive, file }) => writeFile(join(directory, file), archive)),
  ]);
  const child = spawn(process.execPath, [join(root, 'test/fixtures/self-update-daemon.mjs'), directory,
    ...(distribution ? [distribution] : []),
  ], {
    env: { PATH: process.env.PATH, AGENT_HUB_HOME: paths.home, TRAC_INDEX_URL: 'off',
      A4_FIXTURE_REGISTRY_KEY: 'ed25519:' + publicBytes.subarray(-32).toString('base64') },
    stdio: 'ignore', windowsHide: true,
  });
  cleanup.push(async () => {
    await eventually(() => !pendingHandoff(paths), 'Test handoff did not finish before cleanup.', 30_000);
    await cli(paths, 'stop', '--all');
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
    }
  });
  await eventually(async () => {
    const health = await daemonRequest(paths, 'daemon/health');
    return health?.pid === child.pid && health.ready;
  }, 'The fixture daemon failed to start.');
  return child.pid;
}

async function call(agent, name, args = {}) {
  const result = await agent.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), false, result.content[0]?.text);
  return result.structuredContent;
}

async function aliveVersion(paths, expected, oldPid) {
  try {
    return await eventually(async () => {
      const health = await daemonRequest(paths, 'daemon/health').catch(() => undefined);
      return health?.ready && health.pid !== oldPid && health.version === expected && !pendingHandoff(paths) && health;
    }, 'The expected AgentHub version did not start.', 24_000);
  } catch (error) {
    const diagnostics = await Promise.all([paths.activity, join(paths.logs, 'hub.log')]
      .map(file => readFile(file, 'utf8').catch(() => '')));
    throw new Error(error.message + '\n' + diagnostics.join('\n'));
  }
}

test('signed local self-update waits for idle, preserves Echo and the MCP session, and honors compatibility', {
  timeout: 45_000,
}, async t => {
  const { paths, cleanup } = await temporary(t);
  const data = join(paths.data, fixture.id);
  // Cleanup runs even if an assertion fails while the fixture is busy.
  cleanup.push(() => runFixtureApp('stop', data));
  const echo = { ...fixture, paths: {}, secrets: [], update: { channel: 'registry', whenIdle: true } };
  const newEcho = { ...echo, version: '1.1.0', compatibility: { agentHub: '>=' + nextVersion } };
  const future = { ...newEcho, id: 'future-app', name: 'Future app' };
  const [archive, appArchive] = await Promise.all([runtimeArchive(nextVersion, { retrySelfCheck: true }), echoArchive()]);
  const oldPid = await startFixtureHub(paths, cleanup, [
    hubRelease(archive), release(echo, appArchive), release(newEcho, appArchive), release(future, appArchive),
  ]);
  cleanup.push(() => rm(join(data, 'blocked'), { force: true }));
  const agent = await connectAgent(paths, 'AgentHub self-update test');
  cleanup.push(() => agent.close());
  const plan = await call(agent, 'hub_install_plan', { ref: 'echo-app@1.0.0' });
  const scan = await call(agent, 'hub_security_scan', { stagingId: plan.stagingId });
  assert.notEqual(scan.status, 'fail', JSON.stringify(scan.groups));
  await call(agent, 'hub_submit_review', {
    stagingId: plan.stagingId, review: { verdict: 'pass', summary: 'Reviewed the Echo fixture.',
      checked: ['fixture files', ...scan.groups.filter(group => group.severity === 'warn').map(group => group.rule)], findings: [] },
  });
  await call(agent, 'hub_confirm_install', { stagingId: plan.stagingId, userConfirmed: true });
  const before = (await call(agent, 'hub_status')).apps[0];
  assert.equal(before.running, true);
  assert.ok(before.appPid > 0 && before.keeperPid > 0);
  assert.equal((await call(agent, 'echo_echo', { value: 'before' })).value, 'before');

  for (const [name, args] of [
    ['hub_install_plan', { ref: 'future-app' }], ['hub_update_plan', { id: 'echo-app' }],
  ]) {
    const result = await agent.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^Update AgentHub first\./);
    assert.equal(result.structuredContent.hubUpdate.version, nextVersion);
    assert.equal(result.structuredContent.requiresAgentHub.range, '>=' + nextVersion);
  }
  const page = await location(paths);
  const rows = await ok(page, '/api/updates');
  assert.deepEqual(rows.map(row => row.id), ['agent-hub', 'echo-app']);
  assert.equal(rows[1].hubUpdate.version, nextVersion);
  const pageState = await ok(page, '/api/state');
  assert.equal(pageState.hub.update.to, nextVersion);
  assert.equal(pageState.apps[0].update.requiresAgentHub.range, '>=' + nextVersion);
  assert.ok(pageState.installs.some(stage => stage.id === 'future-app' && stage.requiresAgentHub));

  await writeFile(join(data, 'blocked'), '');
  const update = await call(agent, 'hub_update_plan', { id: 'agent-hub' });
  assert.equal(update.kind, 'hub');
  assert.equal(update.verified, true);
  const refused = await agent.callTool({ name: 'hub_confirm_update', arguments: { stagingId: update.stagingId } });
  assert.match(refused.content[0].text, /explicitly confirm/);
  const flag = join(paths.home, 'block-self-check');
  await writeFile(flag, '');
  const failed = await agent.callTool({ name: 'hub_confirm_update', arguments: { stagingId: update.stagingId, userConfirmed: true } });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /failed its self-check.*staged release was kept.*confirm again/);
  await assert.rejects(stat(releaseDirectory(paths, nextVersion)), { code: 'ENOENT' });
  assert.equal((await ok(page, '/api/installs/' + update.stagingId)).ready, true);
  assert.equal((await daemonRequest(paths, 'daemon/health')).pid, oldPid);
  await rm(flag);
  const approved = await call(agent, 'hub_confirm_update', { stagingId: update.stagingId, userConfirmed: true });
  assert.equal(approved.status, 'waiting');
  assert.deepEqual(approved.waitingFor, [{ id: 'echo-app', name: 'Echo' }]);
  assert.equal((await ok(page, '/api/state')).hub.update.status, 'waiting');
  await new Promise(resolve => setTimeout(resolve, 1250));
  assert.equal((await daemonRequest(paths, 'daemon/health')).pid, oldPid);
  assert.equal(currentRelease(paths), null);
  assert.equal(pendingHandoff(paths), undefined);

  await rm(join(data, 'blocked'));
  const after = await aliveVersion(paths, nextVersion, oldPid);
  assert.notEqual(after.pid, oldPid);
  assert.deepEqual(currentRelease(paths), { version: nextVersion, previous: version });
  const attached = (await call(agent, 'hub_status')).apps[0];
  assert.equal(attached.attached, true);
  assert.equal(attached.appPid, before.appPid);
  assert.equal(attached.keeperPid, before.keeperPid);
  assert.equal((await call(agent, 'echo_echo', { value: 'after' })).value, 'after');
  assert.equal((await readFile(join(data, 'starts'), 'utf8')).trim(), 'start');
  assert.equal((await ok(page, '/api/state')).hub.version, nextVersion);
  assert.equal((await cli(paths, 'version')).stdout.trim(), nextVersion);
  if (process.env.AGENT_HUB_A4_REAL_NPM === '1') {
    const sdk = join(releaseDirectory(paths, nextVersion), 'node_modules/@modelcontextprotocol/sdk/package.json');
    assert.ok((await stat(sdk)).isFile());
  }
  assert.equal((await cli(paths, 'stop')).code, 0);
  assert.equal((await cli(paths, 'start')).code, 0);
  assert.equal((await daemonRequest(paths, 'daemon/health')).version, nextVersion);
  assert.equal((await call(agent, 'hub_status')).apps[0].appPid, before.appPid);
  t.diagnostic(`AgentHub ${version} → ${nextVersion}, daemon ${oldPid} → ${after.pid}, Echo PID ${before.appPid}, keeper PID ${before.keeperPid}, same MCP client answered before and after.`);
});

test('a daemon that cannot become healthy rolls back to the installed previous version', { timeout: 40_000 }, async t => {
  const { paths, cleanup } = await temporary(t);
  const previous = releaseDirectory(paths, version);
  const [previousArchive, unhealthyArchive] = await Promise.all([
    runtimeArchive(version), runtimeArchive(nextVersion, { failure: true }),
  ]);
  await extractTarGz(previousArchive, previous);
  writeJsonAtomic(pointerFile(paths), { version });
  const oldPid = await startFixtureHub(paths, cleanup, [hubRelease(unhealthyArchive)], previous);
  const page = await location(paths);
  const { stagingId } = await post(page, '/api/updates/agent-hub/plan');
  assert.equal((await ok(page, '/api/installs/' + stagingId)).ready, true);
  assert.equal((await post(page, '/api/installs/' + stagingId + '/confirm')).ok, true);
  await aliveVersion(paths, version, oldPid);
  assert.deepEqual(currentRelease(paths), { version });
  assert.ok((await stat(previous)).isDirectory());
  assert.ok((await stat(releaseDirectory(paths, nextVersion))).isDirectory());
  const events = await ok(page, '/api/activity');
  assert.match(events.find(event => event.appId === 'agent-hub')?.text, /did not start successfully\. Restored AgentHub/);
  assert.equal((await cli(paths, 'version')).stdout.trim(), version);
});

test('self-check validates original spec 1 manifests without writing the app state', async t => {
  const { home, paths } = await temporary(t);
  assert.equal(requireManifest(hubManifest, { allowSha256Placeholder: true }).kind, 'hub');
  assert.throws(() => requireManifest({ ...hubManifest, kind: 'app' }, { allowSha256Placeholder: true }), /agent-hub ID/);
  const old = entry(home);
  delete old.manifest.runtime;
  await writeState(paths, { [old.manifest.id]: old });
  const bytes = await readFile(paths.state);
  const before = await stat(paths.state);
  assert.deepEqual(JSON.parse((await cli(paths, '--self-test')).stdout), { ok: true, version });
  assert.deepEqual(await readFile(paths.state), bytes);
  assert.equal((await stat(paths.state)).mtimeMs, before.mtimeMs);
  old.manifest.spec = 2;
  await writeState(paths, { [old.manifest.id]: old });
  const invalid = await cli(paths, '--self-test');
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /manifest.spec/);
});
