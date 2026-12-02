// The page's request handoff states (page/lib/handoff.js): what the user sees after a request goes to the inbox.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INBOX_LINE, PUSH_GRACE_MS, ON_IT_MS, DONE_MS, deliveryOf, phaseOf, visible, recordFor, stagingFor, kindOf, stateText,
  agentLabel, canPush, nameList, leadFor,
} from '../page/lib/handoff.js';

const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const iso = (ms) => new Date(T0 + ms).toISOString();
const entry = { id: 'r1', at: T0, kind: 'install', target: 'social', name: 'Social', text: 'Install Social with AgentHub.', line: 'Use AgentHub to install social' };
const code = { name: 'claude-code', kind: 'terminal', tools: 28, canReceiveInboxPush: true };
const desktop = { name: 'Claude Desktop', kind: 'extension', tools: 28 };

test('the line to tell the agent is the one the hub documents', () => {
  assert.equal(INBOX_LINE, 'Check the AgentHub inbox');
  assert.equal(PUSH_GRACE_MS, 20_000);
});

test('delivery reads the hub fields and treats anything missing as queued', () => {
  assert.deepEqual(deliveryOf(undefined), { state: 'queued' });
  assert.equal(deliveryOf({ id: 'r1', text: 'x' }).state, 'queued', 'an older hub sends no delivery');
  assert.equal(deliveryOf({ delivery: 'nonsense' }).state, 'queued');
  const pushed = deliveryOf({ delivery: 'pushed', pushedTo: 'claude-code', pushedAt: iso(2) });
  assert.deepEqual(pushed, { state: 'pushed', to: 'claude-code', pushedAt: T0 + 2, seenAt: undefined, handledAt: undefined, removedAt: undefined });
  assert.equal(deliveryOf({ delivery: 'seen', pushedAt: iso(2), seenAt: iso(900) }).state, 'seen');
  assert.equal(deliveryOf({ delivery: 'handled', seenAt: iso(900), handledAt: iso(5000) }).state, 'handled');
  // A timestamp ahead of a stale state word wins; an object shape works too.
  assert.equal(deliveryOf({ delivery: 'pushed', seenAt: iso(900) }).state, 'seen');
  assert.equal(deliveryOf({ delivery: { state: 'pushed', client: 'codex', pushedAt: iso(1) } }).to, 'codex');
  assert.equal(deliveryOf({ delivery: 'handled' }).state, 'handled');
  assert.equal(deliveryOf({ delivery: 'removed', removedAt: iso(5000) }).state, 'removed');
});

test('queued with an agent connected: tell it, right away', () => {
  const p = phaseOf(entry, { record: { id: 'r1', delivery: 'queued' }, agents: [code, desktop], now: T0 + 500 });
  assert.equal(p.phase, 'tell');
  assert.equal(p.tell, true);
  assert.equal(p.wait, true);
  assert.deepEqual(p.names, ['Claude Code', 'Claude Desktop']);
  assert.equal(stateText(p), 'Waiting for your agent');
  // An older hub (no delivery fields) reads the same.
  assert.equal(phaseOf(entry, { record: { id: 'r1', text: 'x' }, agents: [desktop], now: T0 + 500 }).phase, 'tell');
});

test('pushed: "sent automatically" for 20 s, then the line to tell it as well', () => {
  const record = { id: 'r1', delivery: 'pushed', pushedTo: 'claude-code', pushedAt: iso(10) };
  const early = phaseOf(entry, { record, agents: [code], now: T0 + 5_000 });
  assert.equal(early.phase, 'sent');
  assert.equal(early.tell, false);
  assert.equal(early.agent, 'Claude Code');
  assert.equal(stateText(early), 'Sent to Claude Code automatically');
  assert.ok(early.left > 14_000 && early.left <= PUSH_GRACE_MS);
  const late = phaseOf(entry, { record, agents: [code], now: T0 + 10 + PUSH_GRACE_MS });
  assert.equal(late.phase, 'nudge');
  assert.equal(late.tell, true);
  assert.equal(stateText(late), 'Sent to Claude Code, not picked up yet');
});

test('seen or gone from an older hub: the agent is on it; handled: done', () => {
  const seen = phaseOf(entry, { record: { id: 'r1', delivery: 'seen', pushedTo: 'claude-code', seenAt: iso(900) }, agents: [code], now: T0 + 1000 });
  assert.equal(seen.phase, 'on-it');
  assert.equal(seen.wait, false);
  assert.equal(seen.agent, 'Claude Code');
  // Older hub: the request left the inbox after the page read it.
  assert.equal(phaseOf(entry, { record: undefined, listed: true, agents: [code], now: T0 + 3000 }).phase, 'on-it');
  // Not read since it was queued: a missing record means nothing yet.
  assert.equal(phaseOf(entry, { record: undefined, listed: false, agents: [code], now: T0 + 3000 }).phase, 'tell');
  const done = phaseOf(entry, { record: { id: 'r1', delivery: 'handled', handledAt: iso(4000) }, agents: [code], now: T0 + 5000 });
  assert.equal(done.phase, 'done');
  const removed = phaseOf(entry, { record: { id: 'r1', delivery: 'removed', removedAt: iso(4000) }, agents: [code], now: T0 + 5000 });
  assert.equal(removed.phase, 'done');
  assert.equal(stateText(removed), 'Removed before your agent read it');
});

test('no agent connected: the paste line, whatever the delivery says', () => {
  const p = phaseOf(entry, { record: { id: 'r1', delivery: 'queued' }, agents: [], now: T0 + 100 });
  assert.equal(p.phase, 'no-agent');
  assert.equal(p.tell, true);
  assert.equal(stateText(p), 'Waiting for an agent to connect');
});

test('an install or update in progress overrides the inbox state', () => {
  const hub = { installs: [{ stagingId: 's1', id: 'social', name: 'Social', kind: 'install', step: 'review' }, { stagingId: 's0', id: 'dex', kind: 'update', step: 'done' }] };
  const staging = stagingFor(entry, hub);
  assert.equal(staging.stagingId, 's1');
  const p = phaseOf(entry, { record: undefined, agents: [], staging });
  assert.equal(p.phase, 'on-it');
  assert.equal(stateText(p, 'install'), 'Your agent is on it: reviewing the code');
  assert.equal(stateText(phaseOf(entry, { staging: { ...staging, step: 'confirm' } }), 'install'), 'Reviewed. Waiting for your OK');
  assert.equal(phaseOf(entry, { staging: { ...staging, step: 'done' } }).phase, 'done');
  const failed = phaseOf(entry, { staging: { ...staging, step: 'failed' } });
  assert.equal(failed.phase, 'done');
  assert.equal(failed.failed, true);
  assert.equal(stagingFor({ ...entry, kind: 'ask' }, hub), undefined);
  assert.equal(stagingFor({ ...entry, kind: 'update', target: 'dex' }, hub).stagingId, 's0');
});

test('the global indicator lets go a little after the agent has the request', () => {
  const onIt = { phase: 'on-it' };
  assert.equal(visible(entry, { phase: 'tell' }, T0 + 3_600_000), true, 'waiting requests stay until they move');
  assert.equal(visible({ ...entry, onItAt: T0 }, onIt, T0 + ON_IT_MS - 1), true);
  assert.equal(visible({ ...entry, onItAt: T0 }, onIt, T0 + ON_IT_MS + 1), false);
  assert.equal(visible(entry, { phase: 'on-it', staging: { step: 'scan' } }, T0), false, 'the install sheet and card show progress');
  assert.equal(visible({ ...entry, doneAt: T0 }, { phase: 'done' }, T0 + DONE_MS + 1), false);
  assert.equal(visible(entry, { phase: 'done' }, T0), true, 'not stamped yet');
});

test('records come from the state history first, then the pending list', () => {
  const hub = { inboxItems: [{ id: 'r1', delivery: 'seen' }] };
  assert.equal(recordFor('r1', hub, [{ id: 'r1', delivery: 'queued' }]).delivery, 'seen');
  assert.equal(recordFor('r2', hub, [{ id: 'r2', delivery: 'queued' }]).delivery, 'queued');
  assert.equal(recordFor('r3', {}, []), undefined);
});

test('requests name their kind and app; agents read as people know them', () => {
  assert.deepEqual(kindOf('Install Social with AgentHub.'), { kind: 'install', target: 'Social' });
  assert.deepEqual(kindOf('Review the update for "dex" with hub_update_plan'), { kind: 'update', target: 'dex' });
  assert.deepEqual(kindOf('DEX: why did the last trade settle late?'), { kind: 'ask' });
  assert.equal(agentLabel('claude-code'), 'Claude Code');
  assert.equal(agentLabel('codex-mcp-client'), 'Codex');
  assert.equal(agentLabel('My Agent'), 'My Agent');
  assert.equal(canPush(code), true);
  assert.equal(canPush(desktop), false);
  assert.equal(nameList(['A', 'B', 'C']), 'A, B and C');
  assert.equal(leadFor('install'), 'Your agent does the review and install.');
  assert.equal(leadFor('update'), 'Your agent does the review and update.');
});
