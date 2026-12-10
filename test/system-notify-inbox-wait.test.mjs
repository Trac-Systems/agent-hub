import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAlerts } from '../src/notify/alerts.mjs';
import { createSystemNotifier, systemNotifyCommand } from '../src/notify/system-notify.mjs';
import { inboxWaitText, waitForInbox } from '../src/inbox-wait.mjs';
import { INBOX_WAIT, instructions, instructionsFor } from '../src/instructions.mjs';
import { cli } from '../src/cli.mjs';

const home = t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-sysnote-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { home: dir, inbox: join(dir, 'inbox.json') };
};

test('system notifications: off by default, on shows alerts at the chosen level, text never becomes script', async t => {
  const shown = [];
  const alerts = createAlerts({ paths: home(t), disabled: true, systemOff: false, appName: () => 'Kempt',
    system: async note => { shown.push(note); return 'sent'; } });
  t.after(() => alerts.close());
  assert.deepEqual(alerts.system.view().enabled, false);
  assert.equal((await alerts.raise('intercom-kempt', { level: 'alarm', key: 'a:1', title: 'Disk full' })).system, 'off');
  assert.equal(shown.length, 0);

  alerts.system.set({ enabled: true });
  assert.equal(alerts.system.view().minLevel, 'warn');
  assert.equal((await alerts.raise('intercom-kempt', { level: 'warn', key: 'a:2', title: 'Disk almost full', text: '2 days left' })).system, 'sent');
  assert.deepEqual(shown.at(-1), { title: 'Kempt', text: 'Disk almost full · 2 days left' });
  // Same alert again at the same level: quiet. Rising to alarm: shown again.
  assert.equal((await alerts.raise('intercom-kempt', { level: 'warn', key: 'a:2', title: 'Disk almost full' })).system, 'off');
  assert.equal((await alerts.raise('intercom-kempt', { level: 'alarm', key: 'a:2', title: 'Disk full in hours' })).system, 'sent');
  assert.equal(shown.at(-1).title, 'Danger · Kempt');

  alerts.system.set({ minLevel: 'alarm' });
  assert.equal((await alerts.raise('intercom-kempt', { level: 'warn', key: 'a:3', title: 'Low memory' })).system, 'off');
  assert.throws(() => alerts.system.set({ enabled: 'yes' }), e => e.status === 400);
  assert.deepEqual(await alerts.system.test(), { sent: true });

  // Alert text is an argument (macOS, Linux) or an environment value (Windows), never part of the script.
  const evil = { title: 'x" & do shell script "touch /tmp/p', text: "$(touch /tmp/p)'; Remove-Item C:\\" };
  const mac = systemNotifyCommand('darwin', evil);
  assert.equal(mac.file, '/usr/bin/osascript');
  assert.deepEqual(mac.args.slice(-2), [evil.title, evil.text]);
  assert.ok(!mac.args.slice(0, -2).join(' ').includes('touch'));
  const linux = systemNotifyCommand('linux', evil);
  assert.deepEqual(linux.args.slice(-3), ['--', evil.title, evil.text]);
  const win = systemNotifyCommand('win32', evil, { SystemRoot: 'C:\\Windows' });
  assert.ok(!win.args.join(' ').includes('touch') && !win.args.join(' ').includes('Remove-Item'));
  assert.equal(win.env.AGENTHUB_NOTE_TEXT, evil.text);
  assert.equal(systemNotifyCommand('aix', evil), null);

  // Missing tool = unavailable, other errors = failed.
  const missing = createSystemNotifier({ platform: 'linux', run: (f, a, o, done) => done(Object.assign(new Error('x'), { code: 'ENOENT' })) });
  assert.equal(await missing({ title: 'a', text: 'b' }), 'unavailable');
  const broken = createSystemNotifier({ platform: 'darwin', run: (f, a, o, done) => done(new Error('x')) });
  assert.equal(await broken({ title: 'a', text: 'b' }), 'failed');
});

test('inbox wait: returns when a request is waiting, never claims it, honours --minutes', async t => {
  const paths = home(t);
  assert.deepEqual(await waitForInbox(paths, { timeoutMs: 30, every: 5 }), { waiting: 0 });
  setTimeout(() => writeFileSync(paths.inbox, JSON.stringify({ items: [{ id: 'r1', text: 'Kempt asks your agent', delivery: 'queued' }], history: [] })), 40);
  assert.deepEqual(await waitForInbox(paths, { timeoutMs: 5000, every: 10 }), { waiting: 1 });
  // The request is still there for hub_inbox to claim.
  assert.deepEqual(await waitForInbox(paths, { timeoutMs: 10, every: 5 }), { waiting: 1 });
  assert.match(inboxWaitText({ waiting: 1 }), /^1 AgentHub request is waiting\. Call hub_inbox now/);
  assert.match(inboxWaitText({ waiting: 0 }, 5), /No AgentHub request arrived in 5 min/);

  const out = [];
  const output = { write: value => { out.push(value); } };
  await cli(['inbox', 'wait'], { paths, output });
  assert.match(out.join(''), /1 AgentHub request is waiting/);
  assert.doesNotMatch(out.join(''), /Kempt asks/);
  await assert.rejects(cli(['inbox', 'wait', '--minutes', '0'], { paths, output }));
  await assert.rejects(cli(['inbox', 'list'], { paths, output }));
});

test('instructions tell agents to keep the inbox watcher running, with the real command', () => {
  assert.ok(instructions.includes(INBOX_WAIT));
  const text = instructionsFor('/usr/local/bin/node /opt/agent-hub/bin/agent-hub.mjs inbox wait');
  assert.ok(!text.includes(INBOX_WAIT));
  assert.match(text, /start \/usr\/local\/bin\/node \/opt\/agent-hub\/bin\/agent-hub\.mjs inbox wait that way once per session/);
  assert.match(text, /When it ends, call hub_inbox/);
});

test('app API: an app reads only its own agent schedule', async () => {
  const { createAppApi, appToken } = await import('../src/notify/app-api.mjs');
  const secret = 'fixture-secret';
  const apps = { 'intercom-kempt': { manifest: { id: 'intercom-kempt' } }, other: { manifest: { id: 'other' } } };
  const asked = [];
  const api = createAppApi({ secret, state: { read: () => ({ apps }) }, alerts: {}, machines: {}, inbox: {}, pushInbox: async () => {},
    prefixedName: () => '', agentLoop: async id => { asked.push(id); return { id, available: true, running: null,
      schedule: { enabled: true, agent: 'claude', everyHours: 8, maxMinutes: 15, lastRun: null, nextRun: '2026-12-10T20:00:00.000Z', byFeature: 'community' } }; } });
  const req = { method: 'GET', headers: { authorization: 'Bearer ' + appToken(secret, 'intercom-kempt') } };
  const view = await api.handle(req, new URL('http://127.0.0.1/app-api/v1/agent-loop'), async () => ({}));
  assert.deepEqual(asked, ['intercom-kempt']);
  assert.deepEqual(view, { available: true, running: false, schedule: { enabled: true, agent: 'claude', everyHours: 8,
    nextRun: '2026-12-10T20:00:00.000Z', lastRun: null, byFeature: 'community' } });
});
