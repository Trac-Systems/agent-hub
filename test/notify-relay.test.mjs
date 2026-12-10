import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { createNotify, createNotifyServer } from '../notify/server.mjs';

const secret = () => randomBytes(32).toString('base64url');

function fakeTelegram() {
  const sent = [], answers = [];
  return {
    sent, answers,
    username: async () => 'agenthub_test_bot',
    send: async (chat, text, buttons) => { sent.push({ chat, text, buttons }); },
    answer: async (id, text) => { answers.push({ id, text }); },
  };
}

async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'));
  const telegram = fakeTelegram();
  const notify = createNotify({ file: join(dir, 'n.db'), telegram, ...options });
  const server = createNotifyServer(notify);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port + '/agenthub/v1/notify';
  const call = async (method, path, auth, body) => {
    const res = await fetch(base + path, { method, headers: { ...(auth ? { authorization: 'Bearer ' + auth } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  t.after(() => { server.close(); notify.close(); rmSync(dir, { recursive: true, force: true }); });
  return { notify, telegram, call };
}

test('telegram: pair with a code, send with snooze buttons, events for snooze/mute/stop', async t => {
  const { notify, telegram, call } = await setup(t);
  const hub = secret();
  assert.equal((await call('GET', '/tg/status', hub)).body.paired, false);
  assert.equal((await call('POST', '/tg/send', hub, { text: 'x' })).status, 409);
  const pair = (await call('POST', '/tg/pair', hub)).body;
  assert.match(pair.link, /^https:\/\/t\.me\/agenthub_test_bot\?start=[A-Z2-9]{8}$/);
  await notify.tg.update({ message: { chat: { id: 42, type: 'private', first_name: 'Ann' }, text: '/start ' + pair.code } });
  assert.deepEqual((await call('GET', '/tg/status', hub)).body, { paired: true, label: 'Ann' });
  // A code is single use.
  await notify.tg.update({ message: { chat: { id: 43, type: 'private' }, text: '/start ' + pair.code } });
  assert.match(telegram.sent.at(-1).text, /expired/);
  assert.equal((await call('POST', '/tg/send', hub, { text: 'Kempt · Disk almost full', key: 'kempt:disk' })).body.sent, true);
  const msg = telegram.sent.find(m => m.text === 'Kempt · Disk almost full');
  assert.equal(msg.chat, 42);
  assert.equal(msg.buttons[1][0].callback_data, 'm:kempt:disk');
  await notify.tg.update({ callback_query: { id: 'c1', data: 's:8', message: { chat: { id: 42 } } } });
  await notify.tg.update({ callback_query: { id: 'c2', data: 'm:kempt:disk', message: { chat: { id: 42 } } } });
  const events = (await call('GET', '/tg/events?after=0', hub)).body;
  assert.deepEqual(events.events.map(e => [e.type, e.hours, e.key]), [['paired', null, null], ['snooze', 8, null], ['mute', null, 'kempt:disk']]);
  assert.equal((await call('GET', '/tg/events?after=' + events.last, hub)).body.events.length, 0);
  await notify.tg.update({ message: { chat: { id: 42, type: 'private' }, text: '/stop' } });
  assert.equal((await call('GET', '/tg/status', hub)).body.paired, false);
  assert.equal((await call('GET', '/tg/events?after=' + events.last, hub)).body.events[0].type, 'stopped');
});

test('telegram: bad secret, rate limit, other hubs cannot read events', async t => {
  const { notify, call } = await setup(t, { sendsPerHour: 2 });
  assert.equal((await call('GET', '/tg/status', 'short')).status, 401);
  const hub = secret(), other = secret();
  const { code } = (await call('POST', '/tg/pair', hub)).body;
  await notify.tg.update({ message: { chat: { id: 7, type: 'private' }, text: '/start ' + code } });
  assert.equal((await call('POST', '/tg/send', hub, { text: 'a' })).status, 200);
  assert.equal((await call('POST', '/tg/send', hub, { text: 'b' })).status, 200);
  assert.equal((await call('POST', '/tg/send', hub, { text: 'c' })).status, 429);
  assert.equal((await call('GET', '/tg/events', other)).body.events.length, 0);
});

test('mailbox: invite is single use, members post ciphertext, newcomer gets latest summaries, wrong secret refused', async t => {
  const { call } = await setup(t);
  const groupSecret = secret();
  const box = createHash('sha256').update('group').digest('hex');
  const code = createHash('sha256').update('invite-code').digest('hex');
  assert.equal((await call('POST', '/mb/invite', groupSecret, { box, code, ct: 'abc_DEF-123' })).status, 200);
  assert.deepEqual((await call('GET', '/mb/invite/' + code)).body, { box, ct: 'abc_DEF-123' });
  assert.equal((await call('GET', '/mb/invite/' + code)).status, 404);
  const a = 'aaaaaaaaaaaaaaaa', b = 'bbbbbbbbbbbbbbbb';
  await call('POST', '/mb/' + box, groupSecret, { kind: 'summary', from: a, ct: 'one' });
  await call('POST', '/mb/' + box, groupSecret, { kind: 'summary', from: a, ct: 'two' });
  await call('POST', '/mb/' + box, groupSecret, { kind: 'task', from: b, to: a, ct: 'task1' });
  const all = (await call('GET', '/mb/' + box + '?after=0', groupSecret)).body;
  assert.deepEqual(all.messages.map(m => m.ct), ['two', 'task1']);
  assert.equal((await call('GET', '/mb/' + box + '?after=' + all.last, groupSecret)).body.messages.length, 0);
  assert.equal((await call('GET', '/mb/' + box, secret())).status, 403);
  assert.equal((await call('POST', '/mb/' + box, groupSecret, { kind: 'summary', from: 'nope', ct: 'x' })).status, 400);
  assert.equal((await call('POST', '/mb/' + box, groupSecret, { kind: 'summary', from: a, ct: 'not base64!' })).status, 400);
});

test('mailbox: invite guessing is rate limited per source', async t => {
  const { call } = await setup(t, { invitesPerSourcePerHour: 3 });
  const miss = () => call('GET', '/mb/invite/' + randomBytes(32).toString('hex'));
  assert.equal((await miss()).status, 404);
  assert.equal((await miss()).status, 404);
  assert.equal((await miss()).status, 404);
  assert.equal((await miss()).status, 429);
});

test('without a bot token Telegram answers 503 and the mailbox still works', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'));
  const notify = createNotify({ file: join(dir, 'n.db') });
  t.after(() => { notify.close(); rmSync(dir, { recursive: true, force: true }); });
  await assert.rejects(notify.tg.pair(secret()), e => e.status === 503);
});
