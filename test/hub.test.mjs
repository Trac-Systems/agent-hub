import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  ElicitRequestSchema, ResourceListChangedNotificationSchema, ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { startDaemon } from '../src/daemon/index.mjs';
import { assertParity } from './parity.mjs';
import { cli, connectAgent, entry, eventually, runFixtureApp, temporary, writeState } from './support.mjs';

const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const allNames = async client => (await client.listTools()).tools.map(tool => tool.name);
const cleanExit = child => child.exitCode === null && child.signalCode === null ? once(child, 'exit') : Promise.resolve();

test('two MCP sessions share tools, prompts, resources, progress, approval and daemon state', { timeout: 35_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const first = entry(home);
  await mkdir(first.data);
  await writeState(paths, { 'echo-app': first });
  await writeFile(paths.inbox, JSON.stringify([{ text: 'A fixture update is available.' }]));

  const fixtureValue = randomUUID();
  const daemon = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/daemon.mjs', import.meta.url))], {
    env: { AGENT_HUB_HOME: home }, stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
  });
  const ready = new Promise((resolve, reject) => {
    daemon.once('message', resolve);
    daemon.once('error', reject);
    daemon.once('exit', (code, signal) => reject(new Error(`Test daemon exited before readiness (${code ?? signal}).`)));
  });
  daemon.stdin.end(fixtureValue);
  cleanup.push(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGTERM');
      await cleanExit(daemon);
    }
    await runFixtureApp('stop', first.data);
  });
  assert.deepEqual(await ready, 'ready');
  if (process.platform !== 'win32') {
    assert.equal((await stat(paths.socket)).mode & 0o777, 0o600);
    assert.equal((await stat(home)).mode & 0o777, 0o700);
  }

  const approvals = [];
  let approve = true;
  const agentA = await connectAgent(paths, 'fixture-agent-a', { capabilities: { elicitation: {} } }, client => {
    client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      approvals.push(params.message);
      return { action: 'accept', content: { approve } };
    });
  });
  cleanup.push(() => agentA.close());
  const agentB = await connectAgent(paths, 'fixture-agent-b');
  cleanup.push(() => agentB.close());
  assert.match(agentA.getInstructions(), /Before running any app code/);
  const names = await allNames(agentA);
  for (const name of ['hub_status', 'hub_confirm_update', 'echo_echo', 'echo_ping', 'echo_progress']) assert.ok(names.includes(name));
  assert.ok(!names.includes('echo_echo_ping'));
  assert.deepEqual(await allNames(agentB), names);
  const firstStatus = await call(agentA, 'hub_status');
  assert.equal(firstStatus.content[1].text, '1 AgentHub page request is waiting: call hub_inbox.');
  assert.equal(await assertParity({ hub: agentA, ...first, data: join(home, 'parity-data') }), 3);
  await assert.rejects(call(agentA, 'echo_echo', { protocolError: true }), {
    code: -32602, message: 'MCP error -32602: Fixture protocol failure.', data: { fixture: true },
  });

  const status = await eventually(async () => {
    const { structuredContent } = await call(agentA, 'hub_status');
    return structuredContent?.agents.length === 2 ? structuredContent : undefined;
  }, 'The hub did not identify both sessions.');
  assert.deepEqual(status.agents.map(agent => agent.name).sort(), ['fixture-agent-a', 'fixture-agent-b']);
  assert.equal(status.inboxCount, 1);
  assert.equal(status.apps[0].mcp, 'ready');
  assert.equal(status.apps[0].trust, 'community');
  assert.deepEqual(status.apps[0].pendingUpdates, [{ id: 'echo-app', version: '1.1.0' }]);

  assert.deepEqual((await agentA.listPrompts()).prompts.map(prompt => prompt.name), ['install', 'update', 'echo_greet']);
  const prompt = await agentA.getPrompt({ name: 'echo_greet', arguments: { name: 'Faye' } });
  assert.equal(prompt.messages[0].content.text, 'Hello Faye');
  const install = await agentA.getPrompt({ name: 'install', arguments: { app: 'echo-app' } });
  const update = await agentA.getPrompt({ name: 'update', arguments: { app: 'echo-app' } });
  assert.match(install.messages[0].content.text, /hub_confirm_install/);
  assert.match(update.messages[0].content.text, /hub_confirm_update/);
  const resources = (await agentA.listResources()).resources.map(resource => resource.uri);
  assert.deepEqual(resources, ['agent-hub://echo-app/skill', 'echo://fixed']);
  const skill = await agentA.readResource({ uri: resources[0] });
  assert.match(skill.contents[0].text, /Echo app/);
  assert.equal((await agentB.readResource({ uri: 'echo://fixed' })).contents[0].text, 'fixed value');
  assert.equal((await agentB.listResourceTemplates()).resourceTemplates[0].uriTemplate, 'echo://item/{name}');
  assert.equal((await agentB.readResource({ uri: 'echo://item/pear' })).contents[0].text, 'pear');

  const progress = [];
  await agentB.callTool({ name: 'echo_progress', arguments: { steps: 3 } }, undefined, {
    onprogress: step => progress.push(step),
  });
  assert.deepEqual(progress.map(step => step.progress), [1, 2, 3]);
  const abort = new AbortController();
  const reason = 'The fixture agent cancelled the request.';
  await assert.rejects(agentB.callTool({ name: 'echo_progress', arguments: { steps: 100, interval: 50 } }, undefined, {
    signal: abort.signal, onprogress: () => abort.abort(reason),
  }));
  await eventually(async () => {
    const recorded = await readFile(join(first.data, 'progress-cancelled'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return recorded === reason;
  }, 'Cancellation did not reach the app with the original reason.');

  await call(agentA, 'hub_settings', { id: first.manifest.id, moneyApproval: 'ask' });
  const { port } = JSON.parse(await readFile(paths.page, 'utf8'));
  const token = (await readFile(paths.pageToken, 'utf8')).trim();
  const origin = `http://127.0.0.1:${port}`;
  const pending = call(agentB, 'echo_ping');
  const waiting = await eventually(async () => {
    const response = await fetch(origin + '/api/approvals', { headers: { 'X-Hub-Token': token } });
    return (await response.json())[0];
  }, 'The page did not receive the agent’s approval request.');
  await fetch(origin + '/api/approvals/' + waiting.id, {
    method: 'POST', headers: { 'X-Hub-Token': token, 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ approve: false }),
  });
  assert.equal((await pending).isError, true);
  assert.equal(approvals.length, 0);
  assert.equal((await call(agentA, 'echo_ping')).content[0].text, 'pong');
  assert.match(approvals[0], /echo_ping/);
  approve = false;
  assert.equal((await call(agentA, 'echo_ping')).isError, true);
  assert.equal(approvals.length, 2);

  let toolChanges = 0;
  let resourceChanges = 0;
  agentB.setNotificationHandler(ToolListChangedNotificationSchema, () => { toolChanges++; });
  agentB.setNotificationHandler(ResourceListChangedNotificationSchema, () => { resourceChanges++; });
  await call(agentA, 'echo_echo', { notify: true });
  await eventually(() => toolChanges > 0, 'The fixture list change did not reach the other agent.');
  const beforeAdd = toolChanges;
  const second = entry(home, {}, { id: 'second', prefix: 'second' });
  await writeState(paths, { 'echo-app': { ...first, settings: { moneyApproval: 'ask' } }, second });
  await eventually(() => toolChanges > beforeAdd && resourceChanges > 0, 'Adding an app did not notify both lists.');
  await eventually(async () => (await allNames(agentA)).includes('second_echo'), 'The new app did not become visible.');
  const beforeRemoval = toolChanges;
  await writeState(paths, { 'echo-app': { ...first, settings: { moneyApproval: 'ask' } } });
  await eventually(async () => toolChanges > beforeRemoval && !(await allNames(agentB)).includes('second_echo'),
    'Removing an app did not update the tool list.');

  const beforeCrash = toolChanges;
  await assert.rejects(call(agentA, 'echo_progress', { crash: true }));
  const failed = await eventually(async () => {
    const { structuredContent } = await call(agentB, 'hub_status');
    const row = structuredContent?.apps[0];
    return row?.mcp === 'failing' ? row : undefined;
  }, 'The crashed app was not reported as failing.');
  assert.ok(!JSON.stringify(failed).includes(fixtureValue), 'MCP failure details exposed the fixture environment.');
  assert.ok(failed.mcpStderr.some(line => line.includes('[redacted]')));
  await eventually(async () => toolChanges > beforeCrash + 1 && (await allNames(agentB)).includes('echo_progress'),
    'The app MCP server did not restart and notify the list.');
  assert.equal((await call(agentB, 'echo_progress')).content[0].text, 'done');

  const exposed = await call(agentA, 'echo_echo', { showEnvironment: true });
  assert.ok(!JSON.stringify(exposed).includes(fixtureValue), 'An MCP tool exposed the fixture environment.');
  assert.equal(exposed.structuredContent.loaded, true);
  assert.equal(exposed.structuredContent.token, '[redacted]');
  assert.equal((await call(agentA, 'hub_start', { id: first.manifest.id })).structuredContent.running, true);
  await eventually(async () => {
    const logs = await call(agentA, 'hub_logs', { id: first.manifest.id });
    assert.ok(!JSON.stringify(logs).includes(fixtureValue), 'The log tool exposed the fixture environment.');
    return /Fixture environment \[redacted\]/.test(logs.structuredContent.logs);
  }, 'The app log never recorded the redacted startup line.');
  for (const file of [paths.activity, join(paths.logs, 'hub.log'), join(paths.logs, first.manifest.id + '.log')]) {
    assert.ok(!(await readFile(file, 'utf8')).includes(fixtureValue), 'A Hub file exposed the fixture environment.');
  }
  const activity = (await call(agentB, 'hub_activity', { kind: 'tool' })).structuredContent.items;
  assert.equal(activity.filter(row => row.money).length, 4);
  assert.equal(activity.filter(row => row.money && row.text.startsWith('Approval required')).length, 2);

  await writeFile(join(first.data, 'blocked'), '');
  const blocked = await call(agentA, 'hub_stop', { id: first.manifest.id, force: true });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /unfinished work/);
  await rm(join(first.data, 'blocked'));
  assert.equal((await call(agentA, 'hub_stop', { id: first.manifest.id })).structuredContent.running, false);
});

test('restarting the daemon reattaches foreground keepers and background apps at their original PIDs',
  { timeout: 25_000 }, async t => {
    const { home, paths, cleanup } = await temporary(t);
    const background = entry(home, { autostart: true }, { id: 'background', prefix: 'background', background: true });
    const attached = entry(home, { autostart: true }, { id: 'attached', prefix: 'attached' });
    const foreground = entry(home, {}, { id: 'foreground', prefix: 'foreground' });
    for (const fixture of [background, attached, foreground]) fixture.manifest.secrets = [];
    await writeState(paths, { background, attached, foreground });
    cleanup.push(async () => {
      await cli(paths, 'stop');
      await runFixtureApp('stop', attached.data);
      await runFixtureApp('stop', background.data);
      await runFixtureApp('stop', foreground.data);
    });
    assert.equal((await runFixtureApp('background', attached.data)).code, 0);
    const initially = await eventually(async () => {
      const status = JSON.parse((await runFixtureApp('status', attached.data)).stdout);
      return status.running && status;
    }, 'The standalone fixture did not start.');
    assert.equal(JSON.parse((await cli(paths, 'status')).stdout).running, false);
    const agent = await connectAgent(paths, 'autostart-agent');
    cleanup.push(() => agent.close());
    const attachedResult = (await call(agent, 'hub_start', { id: 'attached' })).structuredContent;
    assert.equal(attachedResult.attached, true);
    assert.equal(attachedResult.details.pid, initially.pid);
    assert.equal((await readFile(join(attached.data, 'starts'), 'utf8')).trim(), 'start');
    const backgroundBefore = await eventually(async () => {
      const status = JSON.parse((await runFixtureApp('status', background.data)).stdout);
      return status.running && status;
    },
      'The background app was not autostarted.');
    const foregroundBefore = (await call(agent, 'hub_start', { id: 'foreground' })).structuredContent;
    assert.equal(foregroundBefore.owned, true);
    assert.equal((await cli(paths, 'start')).stdout.trim(), 'AgentHub is already running.');
    assert.equal((await cli(paths, 'stop')).stdout.trim(), 'AgentHub stopped.');
    assert.equal(JSON.parse((await cli(paths, 'status')).stdout).running, false);
    assert.equal(JSON.parse((await runFixtureApp('status', attached.data)).stdout).running, true);
    assert.equal(JSON.parse((await runFixtureApp('status', background.data)).stdout).running, true);
    assert.equal(JSON.parse((await runFixtureApp('status', foreground.data)).stdout).pid, foregroundBefore.details.pid);
    assert.equal((await cli(paths, 'start')).code, 0);
    const after = JSON.parse((await cli(paths, 'status')).stdout).apps;
    const foregroundAfter = after.find(item => item.id === 'foreground');
    assert.equal(foregroundAfter.attached, true);
    assert.equal(foregroundAfter.keeperPid, foregroundBefore.keeperPid);
    assert.equal(foregroundAfter.details.pid, foregroundBefore.details.pid);
    const backgroundAfter = after.find(item => item.id === 'background');
    assert.equal(backgroundAfter.attached, true);
    assert.equal(backgroundAfter.details.pid, backgroundBefore.pid);
    assert.equal((await cli(paths, 'stop', '--all')).code, 0);
    for (const app of [foreground, background, attached]) {
      assert.equal(JSON.parse((await runFixtureApp('status', app.data)).stdout).running, false);
    }
  });

test('an app the user stopped stays stopped across a hub restart until the user starts it', { timeout: 25_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const app = entry(home, { autostart: true }, { id: 'background', prefix: 'background', background: true });
  app.manifest.secrets = [];
  await writeState(paths, { background: app });
  cleanup.push(async () => { await cli(paths, 'stop'); await runFixtureApp('stop', app.data); });
  assert.equal((await cli(paths, 'start')).code, 0);
  await eventually(async () => JSON.parse((await runFixtureApp('status', app.data)).stdout).running,
    'The app was not autostarted.');
  const agent = await connectAgent(paths, 'stop-agent');
  assert.equal((await call(agent, 'hub_stop', { id: 'background' })).structuredContent.running, false);
  await agent.close();
  assert.equal(JSON.parse(await readFile(paths.state, 'utf8')).apps.background.stopped, true);
  assert.equal((await cli(paths, 'stop')).code, 0);
  assert.equal((await cli(paths, 'start')).code, 0);
  await delay(1500);
  assert.equal(JSON.parse((await runFixtureApp('status', app.data)).stdout).running, false);
  const again = await connectAgent(paths, 'start-agent');
  cleanup.push(() => again.close());
  assert.equal((await call(again, 'hub_start', { id: 'background' })).structuredContent.running, true);
  assert.equal(JSON.parse(await readFile(paths.state, 'utf8')).apps.background.stopped, undefined);
});

test('a staged app joins the MCP gateway after activation finishes', { timeout: 12_000 }, async t => {
  const { home, paths, cleanup } = await temporary(t);
  const installed = entry(home);
  installed.manifest.secrets = [];
  installed.manifest.mcp.startsApp = true;
  const visibleInState = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let schedulerStarted = false;
  let schedulerStopped = false;
  const daemon = await startDaemon({
    paths,
    installFactory: async ({ state }) => ({
      scheduleUpdates() {
        schedulerStarted = true;
        return { stop: () => { schedulerStopped = true; } };
      },
      async confirm() {
        state.write({ version: 1, apps: { [installed.manifest.id]: installed } });
        visibleInState.resolve();
        await finish.promise;
        return installed;
      },
    }),
  });
  cleanup.push(() => daemon.close());
  cleanup.push(() => finish.resolve());
  assert.equal(schedulerStarted, true);
  const agent = await connectAgent(paths, 'install-agent');
  cleanup.push(() => agent.close());
  const confirm = call(agent, 'hub_confirm_install', { stagingId: 'fixture', userConfirmed: true });
  // Release this even if an assertion fails so the daemon can finish shutting down.
  try {
    await visibleInState.promise;
    await delay(150);
    assert.ok(!(await allNames(agent)).includes('echo_echo'));
  } finally {
    finish.resolve();
  }
  assert.equal((await confirm).isError, undefined);
  assert.ok((await allNames(agent)).includes('echo_echo'));
  await daemon.close();
  assert.equal(schedulerStopped, true);
});
