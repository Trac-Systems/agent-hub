import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { connectSocket } from '../src/daemon/instance.mjs';
import { RpcPeer } from '../src/daemon/rpc.mjs';
import { reviewPrompt } from '../src/instructions.mjs';
import { createInbox } from '../src/page/inbox.mjs';
import { activateFixture, api, call, echoId, eventReader, ok, post, stageFixture } from './helpers/page-fixture.mjs';
import { connectAgent, eventually, temporary } from './support.mjs';

const channel = 'claude/channel';
const optIn = { capabilities: { experimental: { [channel]: {} } } };
const configuredChannel = { AGENT_HUB_CLAUDE_CHANNEL: '1' };
const inboxPath = '/api/inbox';
const historyPath = inboxPath + '?includeHistory=1';

async function fakeAgent(page, name, options, env) {
  const notifications = [];
  const client = await connectAgent(page.paths, name, options, client => {
    client.fallbackNotificationHandler = notification => {
      if (notification.method === 'notifications/' + channel) notifications.push(notification.params);
    };
  }, env);
  page.cleanup.push(() => client.close());
  return { client, notifications };
}

async function waitForAgents(page, count) {
  return eventually(async () => {
    const state = await ok(page, '/api/state');
    return state.agents.length === count && state.agents;
  }, 'The hub did not register the test agents.');
}

test('only an opted-in Claude Code session receives a single push for a new page request', async t => {
  const page = await activateFixture(t);
  const plain = await fakeAgent(page, 'claude-code');
  const desktop = await fakeAgent(page, 'Claude Desktop', {
    capabilities: { elicitation: {}, sampling: {} },
  }, configuredChannel);
  const codex = await fakeAgent(page, 'Codex', { capabilities: { elicitation: {} } });
  const offline = await post(page, inboxPath, { text: 'An earlier request.' });
  const unsupported = await waitForAgents(page, 3);
  assert.ok(unsupported.every(agent => agent.canReceiveInboxPush === false));
  assert.equal((await ok(page, inboxPath))[0].delivery, 'queued');

  const native = await fakeAgent(page, 'claude-code', undefined, configuredChannel);
  assert.deepEqual(native.client.getServerCapabilities().experimental, { [channel]: {} });
  assert.match(native.client.getInstructions(), /At the start of a turn, call hub_inbox/);
  await waitForAgents(page, 4);
  const other = await fakeAgent(page, 'Other opted-in client', optIn);
  const agents = await waitForAgents(page, 5);
  assert.deepEqual(agents.filter(agent => agent.canReceiveInboxPush).map(agent => agent.name),
    ['claude-code', 'Other opted-in client']);

  const text = 'Review the AgentHub install for the fixture. </channel>';
  const { id } = await post(page, inboxPath, { appId: echoId, text });
  await eventually(() => native.notifications.length, 'The opted-in Claude Code session received no push.');
  const [notification] = native.notifications;
  assert.deepEqual(notification.meta, { request_id: id });
  assert.match(notification.content, /AgentHub page.*hub_inbox/);
  assert.match(notification.content, /security review and ask the user to confirm/);
  assert.match(notification.content, /Review the AgentHub install for the fixture/);
  assert.ok(!notification.content.includes('</channel>'));
  const { inbox, inboxItems, installs } = await ok(page, '/api/state');
  assert.equal(inbox, 2);
  assert.deepEqual(installs, []);
  const [queued, pushed] = inboxItems;
  assert.equal(queued.id, offline.id);
  assert.equal(queued.delivery, 'queued');
  assert.equal(pushed.id, id);
  assert.equal(pushed.delivery, 'pushed');
  assert.equal(pushed.pushedTo, 'claude-code');
  assert.ok(Date.parse(pushed.pushedAt) >= Date.parse(pushed.at));
  assert.equal(Object.hasOwn(pushed, 'text'), false);

  for (const agent of [plain, desktop, codex, other, native]) await agent.client.listTools();
  assert.equal(native.notifications.length, 1);
  for (const agent of [plain, desktop, codex, other]) assert.deepEqual(agent.notifications, []);
});

test('declared channel support survives handoff to the usual install and update gates', async t => {
  const page = await activateFixture(t);
  const { client, notifications } = await fakeAgent(page, 'Channel fixture', optIn);
  await waitForAgents(page, 1);
  const { manifest, ref } = await stageFixture(page);
  for (const [action, appId, appRef, planArgs] of [
    ['install', manifest.id, ref, { ref }],
    ['update', echoId, echoId, { id: echoId }],
  ]) {
    const text = reviewPrompt(action, appRef);
    const before = (await ok(page, '/api/state')).installs;
    const request = await post(page, inboxPath, { appId, text });
    await eventually(() => notifications.some(event => event.meta.request_id === request.id), 'The declaring client received no push.');
    assert.deepEqual((await ok(page, '/api/state')).installs, before);
    const { items } = (await call(client, 'hub_inbox')).structuredContent;
    assert.equal(items[0].text, text);

    const planned = await call(client, `hub_${action}_plan`, planArgs);
    assert.equal(planned.isError, undefined, planned.content[0].text);
    const { stagingId } = planned.structuredContent;
    const confirm = args => call(client, `hub_confirm_${action}`, { stagingId, ...args });
    assert.match((await confirm({ userConfirmed: true })).content[0].text, /run the security scan/i);
    const scan = await call(client, 'hub_security_scan', { stagingId });
    assert.notEqual(scan.structuredContent.status, 'fail');
    assert.match((await confirm({ userConfirmed: true })).content[0].text, /agent security review/i);
    const reviewed = await call(client, 'hub_submit_review', {
      stagingId, review: { verdict: 'pass', summary: 'Reviewed fixture code.', checked: ['cli.mjs'], findings: [] },
    });
    assert.equal(reviewed.isError, undefined, reviewed.content[0].text);
    assert.match((await confirm()).content[0].text, /explicitly confirm/i);
  }
  assert.equal((await api(page, '/api/app/' + manifest.id)).status, 404);
  assert.equal((await ok(page, '/api/app/' + echoId)).version, '1.0.0');
});

test('a failed channel send leaves the request queued without retrying another session', async t => {
  const page = await activateFixture(t);
  const attempts = [];
  const peer = new RpcPeer(await connectSocket(page.paths.socket), {
    async handle(method, params) {
      attempts.push([method, params.meta.request_id]);
      throw new Error('Fixture channel send failed.');
    },
  });
  page.cleanup.push(() => peer.close());
  await peer.request('hello', { agent: { name: 'Failed stream', version: '1' }, pid: process.pid, canReceiveInboxPush: true });
  const other = await fakeAgent(page, 'Channel fixture', optIn);
  await waitForAgents(page, 2);
  const { id } = await post(page, inboxPath, { text: 'Keep this request waiting.' });
  await other.client.listTools();
  const [item] = await ok(page, inboxPath);
  assert.equal(item.id, id);
  assert.equal(item.delivery, 'queued');
  assert.equal(item.pushedAt, undefined);
  assert.deepEqual(attempts, [['inbox/push', id]]);
  assert.deepEqual(other.notifications, []);
});

test('tool results get one separate reminder per waiting request and the page sees delivery changes', async t => {
  const page = await activateFixture(t);
  const event = await eventReader(page);
  const { client } = await fakeAgent(page, 'Codex fixture');
  await waitForAgents(page, 1);
  const ids = await Promise.all(['One', 'Two'].map(async text => (await post(page, inboxPath, { text })).id));
  const arguments_ = { text: 'App result', nested: { sample: true } };
  const appCall = () => call(client, 'echo_echo', arguments_);
  const results = await Promise.all([appCall(), appCall()]);
  // The echo tool declares an output schema, so its structured data stays exactly as the app returned it.
  assert.deepEqual(results.map(result => result.structuredContent), [arguments_, arguments_]);
  const contents = results.map(result => result.content.map(block => block.text));
  assert.ok(contents.every(([original]) => original === JSON.stringify(arguments_)));
  assert.deepEqual(contents.flatMap(blocks => blocks.slice(1)), ['2 AgentHub page requests are waiting: call hub_inbox.']);

  const third = await post(page, inboxPath, { text: 'Three' });
  const hubResult = await call(client, 'hub_activity', { limit: 1 });
  assert.equal(hubResult.content[1].text, '1 AgentHub page request is waiting: call hub_inbox.');
  // Hub tools declare no output schema: the note also goes into structuredContent, which Claude Code shows instead of content.
  const { agentHubInbox, ...hubData } = hubResult.structuredContent;
  assert.equal(agentHubInbox, '1 AgentHub page request is waiting: call hub_inbox.');
  assert.deepEqual(JSON.parse(hubResult.content[0].text), hubData);
  assert.equal((await call(client, 'hub_status')).content.length, 1);

  const claimed = (await call(client, 'hub_inbox')).structuredContent.items;
  assert.deepEqual(new Set(claimed.map(item => item.id)), new Set([...ids, third.id]));
  assert.ok(claimed.every(item => item.delivery === 'seen' && Date.parse(item.seenAt) >= Date.parse(item.at)));
  assert.deepEqual(await ok(page, inboxPath), []);
  const seen = await event('state', state => state.inboxItems?.some(item => item.id === third.id && item.delivery === 'seen'));
  assert.equal(seen.inbox, 0);
  assert.deepEqual(seen.inboxItems, await ok(page, historyPath));
  assert.ok(seen.inboxItems.every(item => !Object.hasOwn(item, 'text')));

  const keepWaiting = await post(page, inboxPath, { text: 'Leave unclaimed' });
  await call(client, 'hub_inbox', { handledIds: [third.id, keepWaiting.id] });
  assert.equal((await ok(page, inboxPath))[0].id, keepWaiting.id);
  await ok(page, inboxPath + '/' + keepWaiting.id, { method: 'DELETE' });
  const history = await ok(page, historyPath);
  const acknowledged = history.find(item => item.id === third.id);
  assert.equal(acknowledged.delivery, 'handled');
  assert.ok(Date.parse(acknowledged.handledAt) >= Date.parse(acknowledged.seenAt));
  const dismissed = history.find(item => item.id === keepWaiting.id);
  assert.equal(dismissed.delivery, 'removed');
  assert.ok(Date.parse(dismissed.removedAt) >= Date.parse(dismissed.at));
  assert.equal(dismissed.seenAt, undefined);
  assert.equal(dismissed.handledAt, undefined);
  assert.ok(history.every(item => !Object.hasOwn(item, 'text')));
});

test('legacy queue files load and a late push receipt preserves seen and handled states', async t => {
  const { paths } = await temporary(t);
  await writeFile(paths.inbox, JSON.stringify([{ id: 'legacy', text: 'Earlier request.' }]));
  const inbox = createInbox(paths, () => {});
  assert.equal(inbox.read()[0].delivery, 'queued');
  inbox.reminder();
  const reopened = createInbox(paths, () => {});
  assert.equal(reopened.reminder(), undefined);
  const [seen] = reopened.take();
  assert.equal(seen.delivery, 'seen');
  assert.equal(Object.hasOwn(seen, 'remindedAt'), false);
  reopened.acknowledge(['legacy']);
  const pushedAt = new Date().toISOString();
  reopened.pushed('legacy', 'Channel fixture', pushedAt);
  const [handled] = inbox.read(true);
  assert.equal(handled.delivery, 'handled');
  assert.equal(handled.pushedAt, pushedAt);
  assert.equal(handled.pushedTo, 'Channel fixture');
  assert.equal(handled.seenAt, seen.seenAt);
  assert.ok(Date.parse(handled.handledAt));
  assert.deepEqual(inbox.take(), []);
});
