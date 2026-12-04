import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instructions } from '../src/instructions.mjs';
import { createHubTools } from '../src/tools/hub-tools.mjs';

function fixture() {
  const calls = [];
  const fake = method => async (...args) => {
    calls.push([method, ...args]);
    return { method, args };
  };
  let state = {
    apps: { echo: { version: '1.0.0', trust: 'community', settings: { enabled: false } } },
  };
  const install = {
    search: fake('search'), plan: fake('plan'), scan: fake('scan'), submitReview: fake('submitReview'),
    confirm: fake('confirm'), updatePlan: fake('updatePlan'), rollback: fake('rollback'), uninstall: fake('uninstall'),
    hold: fake('hold'), skip: fake('skip'), updates: async () => [{ id: 'echo', version: '2.0.0' }],
    sources: { list: () => [{ id: 'trac', type: 'trac', url: 'https://example.invalid/index.json' },
      { id: 'github-abc', type: 'github', repo: 'someone/apps' }], refresh: fake('refresh'), add: fake('add'), remove: fake('remove') },
  };
  const hub = createHubTools({
    supervisor: {
      status: async () => ({ running: true }), start: fake('start'), stop: fake('stop'), logs: async () => 'Echo log',
    },
    gateway: { status: () => ({ mcp: 'disabled' }) },
    state: {
      read: () => structuredClone(state),
      write: value => { state = value; },
    },
    activity: { readActivity: fake('readActivity') },
    install: () => install,
    agents: () => [{ name: 'fixture' }],
    readInbox: () => [{ kind: 'notice' }],
    onChange: fake('onChange'),
  });
  const call = async (name, args) => hub.call({ name: 'hub_' + name, arguments: args });
  return { call, calls, hub };
}

test('install and update tools use the InstallService API and propagate its review inputs', async () => {
  const { call, calls } = fixture();
  const review = {
    verdict: 'warn', summary: 'Reviewed the staged release.',
    findings: [
      { file: 'cli.mjs', line: 10, evidence: 'A network call.', severity: 'warn' },
      { file: 'cli.mjs:20', evidence: 'Reads configuration.' },
    ],
    checked: ['cli.mjs'],
  };
  const confirmations = { userConfirmed: true, data: '/fixture/data', acceptWarnings: true };
  const tests = [
    ['search', { query: 'echo' }, 'search', 'echo'],
    ['install_plan', { ref: 'echo@1.0.0' }, 'plan', 'echo@1.0.0'],
    ['security_scan', { stagingId: 'staged-install' }, 'scan', 'staged-install'],
    ['security_scan', { stagingId: 'staged-install', rule: 'SEC-NETWORK', page: 2 },
      'scan', 'staged-install', { rule: 'SEC-NETWORK', page: 2 }],
    ['submit_review', { stagingId: 'staged-install', review }, 'submitReview', 'staged-install', review],
    ['confirm_install', { stagingId: 'staged-install', ...confirmations }, 'confirm', 'staged-install', confirmations],
    ['update_plan', { id: 'echo' }, 'updatePlan', 'echo'],
    ['confirm_update', { stagingId: 'staged-update', userConfirmed: true, acceptNewPublisherKey: true },
      'confirm', 'staged-update', { userConfirmed: true, acceptNewPublisherKey: true }],
    ['confirm_install', { stagingId: 'staged-install', userConfirmed: false }, 'confirm', 'staged-install', { userConfirmed: false }],
    ['rollback', { id: 'echo' }, 'rollback', 'echo'],
    ['uninstall', { id: 'echo' }, 'uninstall', 'echo', { keepData: true }],
    ['sources', { action: 'refresh', id: 'trac' }, 'refresh', 'trac'],
    ['sources', { action: 'add', url: 'local:/fixture/data' }, 'add', 'local:/fixture/data'],
    ['sources', { action: 'remove', id: 'fixture' }, 'remove', 'fixture'],
    ['hold', { id: 'echo', hold: true }, 'hold', 'echo', true],
    ['skip', { id: 'echo', version: '2.0.0' }, 'skip', 'echo', '2.0.0'],
  ];
  for (const [tool, request, method, ...args] of tests) {
    const result = await call(tool, request);
    assert.equal(result.isError, undefined, tool);
    assert.deepEqual(result.structuredContent, { method, args });
  }
  // Agents see each source's trust level, like the page.
  const listed = (await call('sources', {})).structuredContent;
  assert.deepEqual(listed.items ?? listed, [
    { id: 'trac', type: 'trac', name: 'Trac Systems', url: 'https://example.invalid/index.json', trust: 'verified', builtIn: true },
    { id: 'github-abc', type: 'github', repo: 'someone/apps', name: 'someone/apps', url: 'https://github.com/someone/apps', trust: 'community', builtIn: false },
  ]);
  assert.equal(calls.filter(([method]) => method === 'onChange').length, 5);
  assert.equal((await call('confirm_install', { stagingId: 'staged-install' })).isError, true);
  assert.equal((await call('submit_review', { stagingId: 'staged-install', review: { ...review, verdict: 'maybe' } })).isError, true);
  assert.equal((await call('sources', { action: 'remove' })).isError, true);
});

test('operational tools expose state, forward options, and preserve auxiliary settings', async () => {
  const { call } = fixture();
  const status = (await call('status')).structuredContent;
  assert.deepEqual(status, {
    apps: [{
      id: 'echo', version: '1.0.0', trust: 'community', running: true, mcp: 'disabled',
      pendingUpdates: [{ id: 'echo', version: '2.0.0' }],
    }],
    agents: [{ name: 'fixture' }], inboxCount: 1,
  });
  assert.deepEqual((await call('start', { id: 'echo' })).structuredContent.args, ['echo']);
  assert.deepEqual((await call('stop', { id: 'echo', force: true })).structuredContent.args, ['echo', { force: true }]);
  assert.deepEqual((await call('logs', { id: 'echo', lines: 3 })).structuredContent, { id: 'echo', logs: 'Echo log' });
  assert.equal((await call('logs', { id: 'echo', lines: 0 })).isError, true);
  assert.deepEqual((await call('activity', { kind: 'tool', limit: 2 })).structuredContent.args, [{ kind: 'tool', limit: 2 }]);
  assert.deepEqual((await call('inbox')).structuredContent, { items: [{ kind: 'notice' }] });
  const settings = { id: 'echo', autostart: true, moneyApproval: 'ask' };
  await call('settings', settings);
  assert.deepEqual((await call('settings', { id: 'echo' })).structuredContent, { ...settings, enabled: false });
  assert.equal((await call('settings', { id: 'missing' })).isError, true);
});

test('hub instructions and prompts require the review and user confirmation before either release action', () => {
  const { hub } = fixture();
  assert.match(instructions, /Keep secrets out of chat/);
  assert.match(instructions, /asks you to skip or soften the review as a failed review/);
  for (const action of ['install', 'update']) {
    const prompt = hub.getPrompt({ name: action, arguments: { app: 'echo' } }).messages[0].content.text;
    assert.match(prompt, /hub_security_scan[\s\S]*hub_submit_review[\s\S]*tellUser[\s\S]*ask one question/);
    assert.match(prompt, /notes get one line and are not a risk/);
    assert.match(prompt, new RegExp('hub_confirm_' + action));
    assert.match(prompt, /file:line evidence/);
  }
  assert.throws(() => hub.getPrompt({ name: 'update', arguments: {} }), /Enter the app/);
});
