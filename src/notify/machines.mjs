// "My computers": hubs on several computers form a group and share short app summaries (for example Kempt's health
// verdict) and hand tasks to each other. Everything travels through the notify relay's mailbox, encrypted end to end
// with a group key that only the paired hubs hold. Pairing: one hub shows an 8-character code (15 minutes, single use),
// the other hub enters it. The relay only ever sees ciphertext, a hash of the group key and a hash of the code.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomInt, scryptSync } from 'node:crypto';
import { hostname, platform } from 'node:os';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { AlertError, createRelayClient, notifyDisabledByEnv } from './alerts.mjs';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const APP = /^[a-z0-9-]{2,40}$/;
const MACHINE = /^[0-9a-f]{16}$/;
const SUMMARY_MAX = 8 * 1024;
const MIN_SUMMARY_GAP = 5 * 60_000;
const iso = t => new Date(t).toISOString();
const b64 = buffer => Buffer.from(buffer).toString('base64url');

export function groupParts(key) {
  return {
    box: createHash('sha256').update('agenthub-box:').update(key).digest('hex'),
    secret: b64(createHmac('sha256', key).update('agenthub-relay-token').digest()),
    aead: Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'agenthub-mailbox', 32)),
  };
}

export function seal(key, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return b64(Buffer.concat([iv, cipher.getAuthTag(), body]));
}

export function open(key, text) {
  const raw = Buffer.from(text, 'base64url');
  if (raw.length < 29) throw new Error('short ciphertext');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
}

const normalCode = code => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/gu, '');
const codeHash = code => createHash('sha256').update('agenthub-invite:' + code).digest('hex');
const codeKey = code => scryptSync(code, 'agenthub-invite', 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function createMachines({
  paths, now = Date.now, log = () => {}, changed = () => {}, relay = createRelayClient(), disabled = notifyDisabledByEnv(),
  deliverTask = async () => { throw new AlertError(404, 'No app for this task here.'); }, pollEvery = 60_000,
}) {
  const file = join(paths.home, 'machines.json');
  let timer, polling = false, closed = false;
  const lastSent = new Map();

  function load() {
    const saved = readJson(file, null);
    if (saved && MACHINE.test(saved.id)) return saved;
    const fresh = { id: randomBytes(8).toString('hex'), name: hostname().split('.')[0].slice(0, 40) || 'This computer',
      os: platform(), group: null, members: {}, apps: {}, lastN: 0, tasks: {} };
    writeJsonAtomic(file, fresh);
    return fresh;
  }
  const save = state => { writeJsonAtomic(file, state); changed('machines'); };
  const parts = state => {
    const key = Buffer.from(state.group.key, 'base64url');
    return { key, ...groupParts(key) };
  };

  async function post(state, kind, data, to) {
    const g = parts(state);
    const ct = seal(g.aead, { v: 1, from: state.id, name: state.name, os: state.os, at: iso(now()), data });
    return relay('POST', '/mb/' + g.box, g.secret, { kind, from: state.id, ...(to ? { to } : {}), ct });
  }

  function view() {
    const s = load();
    return {
      self: { id: s.id, name: s.name, os: s.os }, paired: !!s.group, available: !disabled,
      machines: Object.entries(s.members).map(([id, m]) => ({ id, name: m.name, os: m.os, lastSeen: m.lastSeen, apps: Object.keys(m.apps ?? {}) })),
    };
  }

  async function invite() {
    if (disabled) throw new AlertError(503, 'Pairing computers is turned off on this hub.');
    const state = load();
    if (!state.group) state.group = { key: b64(randomBytes(32)), since: iso(now()) };
    const g = parts(state);
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const ct = seal(codeKey(code), { key: state.group.key, from: state.id, name: state.name });
    await relay('POST', '/mb/invite', g.secret, { box: g.box, code: codeHash(code), ct });
    save(state);
    await post(state, 'summary', state.apps).catch(error => log('Computers: first summary failed: ' + error.message));
    schedule(5000);
    return { code: code.slice(0, 4) + '-' + code.slice(4), expiresAt: iso(now() + 15 * 60_000) };
  }

  async function joinGroup(input, name) {
    if (disabled) throw new AlertError(503, 'Pairing computers is turned off on this hub.');
    const code = normalCode(input);
    if (code.length !== 8) throw new AlertError(400, 'Enter the 8-character code shown on your other computer.');
    const state = load();
    const found = await relay('GET', '/mb/invite/' + codeHash(code));
    let invited;
    try { invited = open(codeKey(code), found.ct); } catch { throw new AlertError(400, 'This code does not match. Check it on the other computer.'); }
    const key = Buffer.from(invited.key, 'base64url');
    if (key.length !== 32 || groupParts(key).box !== found.box) throw new AlertError(400, 'This code does not match.');
    if (state.group && state.group.key !== invited.key) {
      throw new AlertError(409, 'This computer already belongs to another group. Remove it there first.');
    }
    state.group = { key: invited.key, since: iso(now()) };
    if (typeof name === 'string' && name.trim()) state.name = name.trim().slice(0, 40);
    state.lastN = 0;
    save(state);
    await post(state, 'summary', state.apps);
    await poll();
    return view();
  }

  async function leave() {
    const state = load();
    if (state.group && !disabled) await post(state, 'leave', {}).catch(error => log('Computers: leave failed: ' + error.message));
    Object.assign(state, { group: null, members: {}, lastN: 0, tasks: {} });
    save(state);
    return view();
  }

  function rename(name) {
    const state = load();
    const clean = String(name ?? '').trim().slice(0, 40);
    if (!clean) throw new AlertError(400, 'Enter a name.');
    state.name = clean;
    save(state);
    return view();
  }

  // From an app on this computer (POST /app-api/v1/machine-summary).
  async function summary(appId, body) {
    if (!APP.test(appId)) throw new AlertError(400, 'Invalid app.');
    const text = JSON.stringify(body ?? null);
    if (!body || typeof body !== 'object' || Array.isArray(body) || text.length > SUMMARY_MAX) {
      throw new AlertError(400, 'A summary is a JSON object up to 8 KB.');
    }
    const state = load();
    state.apps[appId] = { ...body, at: iso(now()) };
    save(state);
    if (!state.group || disabled) return { ok: true, shared: false };
    if (now() - (lastSent.get(appId) ?? 0) < MIN_SUMMARY_GAP) return { ok: true, shared: 'later' };
    lastSent.set(appId, now());
    await post(state, 'summary', state.apps);
    return { ok: true, shared: true };
  }

  // GET /app-api/v1/machines for one app: the other computers' latest summaries of the same app.
  function forApp(appId) {
    const state = load();
    return {
      self: { id: state.id, name: state.name, os: state.os },
      machines: Object.entries(state.members).map(([id, m]) => ({
        id, name: m.name, os: m.os, lastSeen: m.lastSeen, summary: m.apps?.[appId] ?? null,
      })),
    };
  }

  // POST /app-api/v1/tasks with `machine`: forward to that computer's hub.
  async function sendTask(appId, task) {
    const state = load();
    if (!state.group) throw new AlertError(409, 'This computer is not paired with others.');
    if (!Object.hasOwn(state.members, task.machine)) throw new AlertError(404, 'Unknown computer.');
    const id = randomBytes(8).toString('hex');
    await post(state, 'task', { id, appId, title: task.title, tool: task.tool, args: task.args }, task.machine);
    state.tasks[id] = { appId, machine: task.machine, at: iso(now()), state: 'sent' };
    save(state);
    return { ok: true, id };
  }

  async function poll() {
    if (polling || closed || disabled) return;
    const state = load();
    if (!state.group) return;
    polling = true;
    try {
      const g = parts(state);
      const { messages = [], last } = await relay('GET', '/mb/' + g.box + '?after=' + (state.lastN || 0), g.secret);
      for (const m of messages) {
        if (m.sender === state.id) continue;
        let body;
        try { body = open(g.aead, m.ct); } catch { log('Computers: a message could not be decrypted'); continue; }
        if (body?.from !== m.sender) continue;
        if (m.kind === 'leave') { delete state.members[m.sender]; continue; }
        const member = state.members[m.sender] ??= {};
        Object.assign(member, { name: String(body.name ?? '').slice(0, 40), os: String(body.os ?? '').slice(0, 20), lastSeen: body.at });
        if (m.kind === 'summary' && body.data && typeof body.data === 'object') member.apps = body.data;
        if (m.kind === 'task' && m.recipient === state.id) {
          const t = body.data ?? {};
          try {
            await deliverTask(t.appId, { title: t.title, tool: t.tool, args: t.args, fromMachine: member.name || m.sender });
            await post(state, 'state', { id: t.id, state: 'queued' }, m.sender);
          } catch (error) {
            await post(state, 'state', { id: t.id, state: 'failed', reason: error.message.slice(0, 200) }, m.sender).catch(() => {});
          }
        }
        if (m.kind === 'state' && m.recipient === state.id && state.tasks[body.data?.id]) {
          Object.assign(state.tasks[body.data.id], { state: body.data.state, reason: body.data.reason ?? null, updatedAt: body.at });
        }
      }
      state.lastN = last ?? state.lastN;
      save(state);
    } catch (error) {
      log('Computers: ' + error.message);
    } finally {
      polling = false;
      schedule(pollEvery);
    }
  }
  function schedule(ms) {
    clearTimeout(timer);
    if (closed || disabled) return;
    timer = setTimeout(() => void poll(), ms);
    timer.unref?.();
  }

  return { view, invite, join: joinGroup, leave, rename, summary, forApp, sendTask, poll, start() { schedule(3000); }, close() { closed = true; clearTimeout(timer); } };
}
