#!/usr/bin/env node
// AgentHub notify relay (the service behind https://openmayhem.ai/agenthub/v1/notify/*). Server side only.
//
// 1. Telegram alerts through one shared bot. A hub proves itself with a random secret (only its SHA-256 is stored).
//    Pairing: the hub asks for a code, the person opens t.me/<bot>?start=<code>, the bot links that chat to the hub.
//    The relay forwards short alert texts and returns snooze/stop button presses as events. Messages are not stored.
// 2. "My computers" mailbox. Hubs that were paired share a group key the relay never sees. They post end-to-end
//    encrypted summaries and tasks into a box named by a hash of that key; the relay only stores ciphertext.
//
// No IP addresses are stored or logged. Abuse limits use a salted hash of the client address, kept in memory for a day.
//   PORT=47392 DB=/var/lib/agenthub-notify/notify.db TELEGRAM_BOT_TOKEN_FILE=/etc/agenthub-notify/bot-token \
//     node notify/server.mjs
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const SECRET = /^[A-Za-z0-9_-]{43}$/;          // 32 random bytes, base64url
const HEX64 = /^[0-9a-f]{64}$/;
const MACHINE = /^[0-9a-f]{16}$/;
const B64 = /^[A-Za-z0-9_-]+$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const SNOOZE_HOURS = [1, 8, 24];
const sha = value => createHash('sha256').update(value).digest('hex');

export function createNotify({
  file, now = Date.now, telegram = null, sendsPerHour = 30, sendsPerDay = 300, invitesPerSourcePerHour = 10,
  requestsPerSourcePerHour = 600, maxCiphertext = 24 * 1024, maxBoxMessages = 2000,
}) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS tg_links (hub TEXT PRIMARY KEY, chat INTEGER NOT NULL, label TEXT, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tg_codes (code TEXT PRIMARY KEY, hub TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tg_events (n INTEGER PRIMARY KEY AUTOINCREMENT, hub TEXT NOT NULL, type TEXT NOT NULL,
      hours INTEGER, key TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS tg_events_hub ON tg_events(hub, n);
    CREATE TABLE IF NOT EXISTS tg_state (name TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS mb_boxes (box TEXT PRIMARY KEY, token TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mb_invites (code TEXT PRIMARY KEY, box TEXT NOT NULL, ct TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mb_msgs (n INTEGER PRIMARY KEY AUTOINCREMENT, box TEXT NOT NULL, sender TEXT NOT NULL,
      kind TEXT NOT NULL, recipient TEXT, ct TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS mb_msgs_box ON mb_msgs(box, n);`);
  const q = {
    link: db.prepare('SELECT chat, label FROM tg_links WHERE hub=?'),
    linkByChat: db.prepare('SELECT hub FROM tg_links WHERE chat=?'),
    setLink: db.prepare('INSERT INTO tg_links (hub, chat, label, at) VALUES (?,?,?,?) ON CONFLICT(hub) DO UPDATE SET chat=excluded.chat, label=excluded.label, at=excluded.at'),
    unlink: db.prepare('DELETE FROM tg_links WHERE hub=?'),
    unlinkChat: db.prepare('DELETE FROM tg_links WHERE chat=?'),
    addCode: db.prepare('INSERT INTO tg_codes (code, hub, expires) VALUES (?,?,?)'),
    takeCode: db.prepare('DELETE FROM tg_codes WHERE code=? AND expires>? RETURNING hub'),
    dropCodes: db.prepare('DELETE FROM tg_codes WHERE expires<=? OR hub=?'),
    addEvent: db.prepare('INSERT INTO tg_events (hub, type, hours, key, at) VALUES (?,?,?,?,?)'),
    events: db.prepare('SELECT n, type, hours, key, at FROM tg_events WHERE hub=? AND n>? ORDER BY n LIMIT 100'),
    pruneEvents: db.prepare('DELETE FROM tg_events WHERE at<?'),
    getState: db.prepare('SELECT value FROM tg_state WHERE name=?'),
    setState: db.prepare('INSERT INTO tg_state (name, value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value'),
    box: db.prepare('SELECT token FROM mb_boxes WHERE box=?'),
    addBox: db.prepare('INSERT INTO mb_boxes (box, token, at) VALUES (?,?,?)'),
    addInvite: db.prepare('INSERT INTO mb_invites (code, box, ct, expires) VALUES (?,?,?,?) ON CONFLICT(code) DO UPDATE SET box=excluded.box, ct=excluded.ct, expires=excluded.expires'),
    takeInvite: db.prepare('DELETE FROM mb_invites WHERE code=? AND expires>? RETURNING box, ct'),
    pruneInvites: db.prepare('DELETE FROM mb_invites WHERE expires<=?'),
    dropSummary: db.prepare("DELETE FROM mb_msgs WHERE box=? AND sender=? AND kind='summary'"),
    addMsg: db.prepare('INSERT INTO mb_msgs (box, sender, kind, recipient, ct, at) VALUES (?,?,?,?,?,?)'),
    msgs: db.prepare('SELECT n, sender, kind, recipient, ct, at FROM mb_msgs WHERE box=? AND n>? ORDER BY n LIMIT 200'),
    summaries: db.prepare("SELECT n, sender, kind, recipient, ct, at FROM mb_msgs WHERE box=? AND kind='summary' ORDER BY n"),
    countBox: db.prepare('SELECT count(*) AS c FROM mb_msgs WHERE box=?'),
    pruneMsgs: db.prepare("DELETE FROM mb_msgs WHERE kind!='summary' AND at<?"),
    pruneOldSummaries: db.prepare("DELETE FROM mb_msgs WHERE kind='summary' AND at<?"),
    dropMember: db.prepare('DELETE FROM mb_msgs WHERE box=? AND sender=?'),
  };

  let salt = randomBytes(16), saltDay = Math.floor(now() / DAY);
  const sources = new Map(), sends = new Map();
  function limit(map, key, max, window) {
    let entry = map.get(key);
    if (!entry || now() - entry.start >= window) map.set(key, entry = { start: now(), count: 0 });
    return ++entry.count <= max;
  }
  function allowSource(address, kind, max) {
    const day = Math.floor(now() / DAY);
    if (day !== saltDay) { salt = randomBytes(16); saltDay = day; sources.clear(); }
    const key = kind + ':' + createHash('sha256').update(salt).update(String(address)).digest('base64url').slice(0, 22);
    return limit(sources, key, max, HOUR);
  }

  const fail = (status, message) => Object.assign(new Error(message), { status });
  const hubOf = secret => {
    if (!SECRET.test(secret ?? '')) throw fail(401, 'Missing or invalid hub secret.');
    return sha(secret);
  };
  const newCode = () => Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

  // ---------- Telegram ----------
  const tg = {
    async pair(secret) {
      if (!telegram) throw fail(503, 'Telegram alerts are not set up on this relay yet.');
      const hub = hubOf(secret);
      q.dropCodes.run(now(), hub);
      const code = newCode();
      q.addCode.run(code, hub, now() + 15 * 60_000);
      return { code, link: 'https://t.me/' + (await telegram.username()) + '?start=' + code, expiresIn: 900 };
    },
    status(secret) {
      const row = q.link.get(hubOf(secret));
      return { paired: !!row, label: row?.label ?? null };
    },
    unpair(secret) {
      const hub = hubOf(secret);
      const row = q.link.get(hub);
      q.unlink.run(hub);
      q.dropCodes.run(now(), hub);
      if (row && telegram) void telegram.send(row.chat, 'AgentHub alerts are turned off for this chat.').catch(() => {});
      return { ok: true };
    },
    async send(secret, body) {
      if (!telegram) throw fail(503, 'Telegram alerts are not set up on this relay yet.');
      const hub = hubOf(secret);
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      const key = typeof body?.key === 'string' && /^[A-Za-z0-9:._-]{1,80}$/u.test(body.key) ? body.key : null;
      if (!text || text.length > 600) throw fail(400, 'Alert text must be 1 to 600 characters.');
      const row = q.link.get(hub);
      if (!row) throw fail(409, 'Telegram is not connected for this hub.');
      if (!limit(sends, 'h:' + hub, sendsPerHour, HOUR) || !limit(sends, 'd:' + hub, sendsPerDay, DAY)) {
        throw fail(429, 'Too many alerts; try again later.');
      }
      const buttons = [SNOOZE_HOURS.map(h => ({ text: 'Quiet ' + (h === 24 ? '1 day' : h + ' h'), callback_data: 's:' + h }))];
      if (key) buttons.push([{ text: 'Mute this alert', callback_data: 'm:' + key.slice(0, 60) }]);
      await telegram.send(row.chat, text, buttons);
      return { sent: true };
    },
    events(secret, after) {
      const hub = hubOf(secret);
      const rows = q.events.all(hub, Number.isSafeInteger(after) ? after : 0).map(r => ({ ...r }));
      return { events: rows, last: rows.at(-1)?.n ?? after ?? 0 };
    },
    // One Telegram update (from getUpdates).
    async update(u) {
      const msg = u.message;
      if (msg?.chat?.type === 'private' && typeof msg.text === 'string') {
        const chat = msg.chat.id;
        const [command, arg] = msg.text.trim().split(/\s+/u);
        if (command === '/start' && arg) {
          const row = q.takeCode.get(arg.toUpperCase().slice(0, 16), now());
          if (!row) return telegram.send(chat, 'This link has expired. Open Telegram alerts in AgentHub and use the new link.');
          const label = [msg.chat.first_name, msg.chat.username && '@' + msg.chat.username].filter(Boolean).join(' ').slice(0, 60) || 'Telegram';
          q.setLink.run(row.hub, chat, label, now());
          q.addEvent.run(row.hub, 'paired', null, null, now());
          return telegram.send(chat, 'Connected. AgentHub will send alerts from your apps here. Buttons under an alert let you quiet alerts for a while. Send /stop to disconnect.');
        }
        if (command === '/stop') {
          for (const { hub } of q.linkByChat.all(chat)) q.addEvent.run(hub, 'stopped', null, null, now());
          q.unlinkChat.run(chat);
          return telegram.send(chat, 'Disconnected. AgentHub will not send alerts here anymore.');
        }
        return telegram.send(chat, 'This bot only delivers AgentHub alerts. Connect it from AgentHub > Settings > Telegram alerts. Send /stop to disconnect.');
      }
      const cb = u.callback_query;
      if (cb?.message?.chat?.id && typeof cb.data === 'string') {
        const rows = q.linkByChat.all(cb.message.chat.id);
        const [kind, value] = [cb.data.slice(0, 1), cb.data.slice(2)];
        let answer = 'This chat is not connected anymore.';
        for (const { hub } of rows) {
          if (kind === 's' && SNOOZE_HOURS.includes(Number(value))) {
            q.addEvent.run(hub, 'snooze', Number(value), null, now());
            answer = 'Quiet for ' + (value === '24' ? '1 day' : value + ' h') + '.';
          } else if (kind === 'm' && /^[A-Za-z0-9:._-]{1,60}$/u.test(value)) {
            q.addEvent.run(hub, 'mute', null, value, now());
            answer = 'This alert is muted.';
          }
        }
        return telegram.answer(cb.id, answer);
      }
    },
  };

  // ---------- mailbox ----------
  function boxAuth(box, secret, create = false) {
    if (!HEX64.test(box ?? '')) throw fail(400, 'Invalid box.');
    const token = hubOf(secret);
    const row = q.box.get(box);
    if (!row) {
      if (!create) throw fail(404, 'Unknown box.');
      q.addBox.run(box, token, now());
      return;
    }
    const a = Buffer.from(row.token), b = Buffer.from(token);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw fail(403, 'Wrong box secret.');
  }
  const ct = value => {
    if (typeof value !== 'string' || !B64.test(value) || value.length > maxCiphertext) throw fail(400, 'Invalid ciphertext.');
    return value;
  };
  const mb = {
    invite(secret, body) {
      boxAuth(body?.box, secret, true);
      if (!HEX64.test(body?.code ?? '')) throw fail(400, 'Invalid invite.');
      q.pruneInvites.run(now());
      q.addInvite.run(body.code, body.box, ct(body.ct), now() + 15 * 60_000);
      return { ok: true, expiresIn: 900 };
    },
    take(code, address) {
      if (!allowSource(address, 'invite', invitesPerSourcePerHour)) throw fail(429, 'Too many tries; wait an hour.');
      if (!HEX64.test(code ?? '')) throw fail(400, 'Invalid invite.');
      const row = q.takeInvite.get(code, now());
      if (!row) throw fail(404, 'This code is unknown or expired.');
      return { box: row.box, ct: row.ct };
    },
    post(box, secret, body) {
      boxAuth(box, secret);
      const kind = body?.kind;
      if (!['summary', 'task', 'state', 'leave'].includes(kind)) throw fail(400, 'Invalid message kind.');
      if (!MACHINE.test(body?.from ?? '') || (body.to != null && !MACHINE.test(body.to))) throw fail(400, 'Invalid machine id.');
      if (q.countBox.get(box).c >= maxBoxMessages) throw fail(429, 'This box is full; try again later.');
      if (kind === 'summary') q.dropSummary.run(box, body.from);
      if (kind === 'leave') q.dropMember.run(box, body.from);
      const { lastInsertRowid } = q.addMsg.run(box, body.from, kind, body.to ?? null, ct(body.ct), now());
      return { ok: true, n: Number(lastInsertRowid) };
    },
    read(box, secret, after) {
      boxAuth(box, secret);
      const since = Number.isSafeInteger(after) && after > 0 ? after : 0;
      const fresh = q.msgs.all(box, since).map(r => ({ ...r }));
      // A newcomer (after=0) also gets every member's latest summary, which may be older than the newest 200 rows.
      const rows = since ? fresh : [...new Map([...q.summaries.all(box), ...fresh].map(r => [r.n, { ...r }])).values()];
      return { messages: rows, last: rows.reduce((m, r) => Math.max(m, r.n), since) };
    },
  };

  function prune() {
    q.pruneEvents.run(now() - 7 * DAY);
    q.pruneMsgs.run(now() - 7 * DAY);
    q.pruneOldSummaries.run(now() - 60 * DAY);
    q.pruneInvites.run(now());
    q.dropCodes.run(now(), '');
  }

  return {
    tg, mb, prune, allowSource, requestsPerSourcePerHour,
    offset: () => Number(q.getState.get('offset')?.value ?? 0),
    setOffset: n => q.setState.run('offset', String(n)),
    close: () => db.close(),
  };
}

export function createNotifyServer(notify, { base = '/agenthub/v1/notify' } = {}) {
  return createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? '/', 'http://relay');
    const address = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress;
    const secret = /^Bearer (\S+)$/u.exec(req.headers.authorization ?? '')?.[1];
    if (!url.pathname.startsWith(base + '/')) return send(404, { error: 'Not found.' });
    if (!notify.allowSource(address, 'all', notify.requestsPerSourcePerHour)) return send(429, { error: 'Too many requests.' });
    const parts = url.pathname.slice(base.length + 1).split('/');
    const after = Number(url.searchParams.get('after') ?? 0);
    void (async () => {
      const body = req.method === 'POST' ? await readJson(req) : null;
      const route = req.method + ' ' + parts.map((p, i) => (parts[0] === 'mb' && i >= 1 && p !== 'invite' ? ':x' : p)).join('/');
      switch (route) {
        case 'POST tg/pair': return notify.tg.pair(secret);
        case 'GET tg/status': return notify.tg.status(secret);
        case 'DELETE tg/pair': return notify.tg.unpair(secret);
        case 'POST tg/send': return notify.tg.send(secret, body);
        case 'GET tg/events': return notify.tg.events(secret, after);
        case 'POST mb/invite': return notify.mb.invite(secret, body);
        case 'GET mb/invite/:x': return notify.mb.take(parts[2], address);
        case 'POST mb/:x': return notify.mb.post(parts[1], secret, body);
        case 'GET mb/:x': return notify.mb.read(parts[1], secret, after);
        default: throw Object.assign(new Error('Not found.'), { status: 404 });
      }
    })().then(result => send(200, result), error => send(error.status ?? 500, { error: error.status ? error.message : 'The relay could not complete this request.' }));
  });
}

async function readJson(req, max = 32 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('Request too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON.'), { status: 400 }); }
}

/** Telegram Bot API client (long polling, no webhook). */
export function createTelegram(token, { fetchImpl = globalThis.fetch } = {}) {
  let name;
  async function call(method, body, timeoutMs = 15_000) {
    const res = await fetchImpl('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    if (!data?.ok) throw Object.assign(new Error('Telegram refused ' + method + ' (' + res.status + ')'), { status: 502 });
    return data.result;
  }
  return {
    async username() { return name ??= (await call('getMe')).username; },
    send: (chat, text, buttons) => call('sendMessage', {
      chat_id: chat, text, disable_web_page_preview: true, ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
    }),
    answer: (id, text) => call('answerCallbackQuery', { callback_query_id: id, text }),
    updates: offset => call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35_000),
  };
}

async function pollTelegram(notify, telegram, log) {
  for (;;) {
    try {
      const updates = await telegram.updates(notify.offset());
      for (const u of updates) {
        notify.setOffset(u.update_id + 1);
        await notify.tg.update(u).catch(e => log('update failed: ' + e.message));
      }
    } catch (e) {
      log('getUpdates failed: ' + e.message);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const log = message => console.log(new Date().toISOString() + ' ' + message);
  const tokenFile = process.env.TELEGRAM_BOT_TOKEN_FILE;
  const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim().replace(/^TELEGRAM_BOT_TOKEN=/u, '') : '';
  const telegram = token ? createTelegram(token) : null;
  const notify = createNotify({ file: process.env.DB ?? 'notify.db', telegram });
  setInterval(() => notify.prune(), HOUR).unref();
  createNotifyServer(notify).listen(Number(process.env.PORT ?? 47392), '127.0.0.1', () => log('notify relay listening'));
  if (telegram) void pollTelegram(notify, telegram, log);
  else log('no Telegram bot token: Telegram endpoints answer 503');
}
