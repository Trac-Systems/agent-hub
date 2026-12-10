// App alerts and Telegram delivery. Apps raise short alerts through the app API (POST /app-api/v1/alerts); the hub
// keeps them in alerts.json, shows them on its page, shows them as system notifications when the person turned that
// on, and, when the person connected Telegram, forwards a short text through the shared AgentHub bot (notify relay). Telegram can only quiet alerts (snooze, mute one alert), never act.
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { COUNTER_URL } from '../counter.mjs';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { createSystemNotifier } from './system-notify.mjs';

export const NOTIFY_URL = COUNTER_URL + '/notify';
const LEVELS = { warn: 1, alarm: 2 };
const KEY = /^[A-Za-z0-9:._ -]{1,80}$/u;
// Telegram button data is short: a muted alert is named by a hash of app id and key.
const muteId = (appId, key) => createHash('sha256').update(appId + '\u0000' + key).digest('hex').slice(0, 16);
const MAX_ALERTS = 300;
const HOUR = 3_600_000;
const iso = t => new Date(t).toISOString();

export class AlertError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function notifyDisabledByEnv(env = process.env) {
  return env.AGENT_HUB_NOTIFY === 'off' || Boolean(env.NODE_TEST_CONTEXT);
}

const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max);

/** Relay client: bearer = this hub's random notify secret. */
export function createRelayClient({ url = process.env.AGENT_HUB_NOTIFY_URL || NOTIFY_URL, fetch = globalThis.fetch } = {}) {
  return async function call(method, path, secret, body) {
    const response = await fetch(url + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { ...(secret ? { authorization: 'Bearer ' + secret } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = (await response.text()).slice(0, 64 * 1024);
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!response.ok) throw new AlertError(response.status, data?.error ?? 'The AgentHub relay answered ' + response.status + '.');
    return data;
  };
}

export function createAlerts({
  paths, now = Date.now, log = () => {}, changed = () => {}, relay = createRelayClient(), disabled = notifyDisabledByEnv(),
  appName = id => id, perAppPerHour = 20, pollEvery = 60_000,
  system = null, systemOff = Boolean(process.env.NODE_TEST_CONTEXT),
}) {
  const showSystem = system ?? createSystemNotifier({ log });
  const file = join(paths.home, 'alerts.json');
  const tgFile = join(paths.home, 'telegram.json');
  const sysFile = join(paths.home, 'system-notify.json');
  const recent = new Map(); // appId -> [timestamps]
  let timer, polling = false, closed = false;

  const load = () => readJson(file, { alerts: [] });
  const save = state => { writeJsonAtomic(file, state); changed('alerts'); };
  const tgLoad = () => {
    const saved = readJson(tgFile, null);
    if (saved && /^[A-Za-z0-9_-]{43}$/.test(saved.secret)) return saved;
    const fresh = { secret: randomBytes(32).toString('base64url'), paired: false, label: null, minLevel: 'alarm',
      apps: {}, snoozedUntil: null, muted: [], lastEvent: 0, pairing: null };
    writeJsonAtomic(tgFile, fresh);
    return fresh;
  };
  const tgSave = state => { writeJsonAtomic(tgFile, state); changed('telegram'); };
  // System notifications: off until the person turns them on.
  const sysLoad = () => {
    const saved = readJson(sysFile, null);
    return { enabled: saved?.enabled === true, minLevel: Object.hasOwn(LEVELS, saved?.minLevel) ? saved.minLevel : 'warn' };
  };
  const sysSave = state => { writeJsonAtomic(sysFile, state); changed('system-notify'); };

  function allow(appId) {
    const list = (recent.get(appId) ?? []).filter(t => now() - t < HOUR);
    if (list.length >= perAppPerHour) { recent.set(appId, list); return false; }
    list.push(now());
    recent.set(appId, list);
    return true;
  }

  async function deliver(alert) {
    if (disabled) return 'off';
    const tg = tgLoad();
    if (!tg.paired) return 'off';
    if (tg.apps[alert.appId] === false || LEVELS[alert.level] < LEVELS[tg.minLevel]) return 'off';
    if (tg.snoozedUntil && Date.parse(tg.snoozedUntil) > now()) return 'snoozed';
    const muteKey = muteId(alert.appId, alert.key);
    if (tg.muted.includes(muteKey)) return 'snoozed';
    const text = (alert.level === 'alarm' ? '🔴 ' : '🟡 ') + appName(alert.appId) + ' · ' + alert.title +
      (alert.text ? '\n' + alert.text : '');
    try {
      await relay('POST', '/tg/send', tg.secret, { text: text.slice(0, 600), key: muteKey });
      return 'sent';
    } catch (error) {
      if (error.status === 409) { tg.paired = false; tgSave(tg); return 'off'; }
      if (error.status === 429) return 'limited';
      log('Telegram alert could not be sent: ' + error.message);
      return 'limited';
    }
  }

  async function deliverSystem(alert) {
    if (systemOff) return 'off';
    const sys = sysLoad();
    if (!sys.enabled || LEVELS[alert.level] < LEVELS[sys.minLevel]) return 'off';
    return showSystem({ title: (alert.level === 'alarm' ? 'Danger · ' : '') + appName(alert.appId), text: alert.title + (alert.text ? ' · ' + alert.text : '') });
  }
  const deliverAll = async alert => {
    const [telegram, system] = await Promise.all([deliver(alert), deliverSystem(alert)]);
    return { telegram, system };
  };

  async function raise(appId, body) {
    const level = body?.level;
    if (!Object.hasOwn(LEVELS, level)) throw new AlertError(400, 'Choose level alarm or warn.');
    if (typeof body.key !== 'string' || !KEY.test(body.key)) throw new AlertError(400, 'Give the alert a key (letters, digits, : . _ -; up to 80).');
    const title = clean(body.title, 120);
    if (!title) throw new AlertError(400, 'Give the alert a title.');
    const text = clean(body.text, 300) || null;
    const path = typeof body.path === 'string' && /^#?\/?[A-Za-z0-9/_.:%~-]{0,199}$/u.test(body.path) ? body.path : null;
    const state = load();
    const existing = state.alerts.find(a => a.appId === appId && a.key === body.key && !a.clearedAt);
    // Same open alert: update the text quietly; deliver again only when the level rises.
    if (existing) {
      const rises = LEVELS[level] > LEVELS[existing.level];
      Object.assign(existing, { level, title, text, path, updatedAt: iso(now()) });
      save(state);
      return { ok: true, id: existing.id, ...(rises && allow(appId) ? await deliverAll(existing) : { telegram: 'off', system: 'off' }) };
    }
    if (!allow(appId)) throw new AlertError(429, 'Too many alerts from this app; try again later.');
    const alert = { id: randomBytes(8).toString('hex'), appId, key: body.key, level, title, text, path, at: iso(now()), updatedAt: iso(now()), clearedAt: null };
    state.alerts.push(alert);
    while (state.alerts.length > MAX_ALERTS) {
      const index = state.alerts.findIndex(a => a.clearedAt);
      state.alerts.splice(index >= 0 ? index : 0, 1);
    }
    save(state);
    return { ok: true, id: alert.id, ...(await deliverAll(alert)) };
  }

  function clear(appId, key) {
    if (typeof key !== 'string' || !KEY.test(key)) throw new AlertError(400, 'Give the alert key.');
    const state = load();
    let found = false;
    for (const a of state.alerts) if (a.appId === appId && a.key === key && !a.clearedAt) { a.clearedAt = iso(now()); found = true; }
    if (found) save(state);
    return { ok: true };
  }

  function dismiss(id) {
    const state = load();
    const a = state.alerts.find(x => x.id === id);
    if (!a) throw new AlertError(404, 'This alert is gone.');
    a.clearedAt ??= iso(now());
    a.dismissed = true;
    save(state);
    return { ok: true };
  }

  const list = ({ open = true } = {}) => load().alerts.filter(a => !open || !a.clearedAt).reverse();

  // ---------- Telegram settings ----------
  const tgView = () => {
    const { secret, ...view } = tgLoad();
    return { ...view, available: !disabled };
  };
  async function tgPair() {
    if (disabled) throw new AlertError(503, 'Telegram alerts are turned off on this hub.');
    const tg = tgLoad();
    const pairing = await relay('POST', '/tg/pair', tg.secret);
    tg.pairing = { link: pairing.link, expiresAt: iso(now() + pairing.expiresIn * 1000) };
    tgSave(tg);
    schedule(5000);
    return { link: pairing.link, expiresAt: tg.pairing.expiresAt };
  }
  async function tgUnpair() {
    const tg = tgLoad();
    if (!disabled) await relay('DELETE', '/tg/pair', tg.secret).catch(error => log('Telegram disconnect: ' + error.message));
    Object.assign(tg, { paired: false, label: null, pairing: null });
    tgSave(tg);
    return tgView();
  }
  function tgSet(patch) {
    const tg = tgLoad();
    if (patch.minLevel !== undefined) {
      if (!Object.hasOwn(LEVELS, patch.minLevel)) throw new AlertError(400, 'Choose alarm or warn.');
      tg.minLevel = patch.minLevel;
    }
    if (patch.apps !== undefined) {
      if (!patch.apps || typeof patch.apps !== 'object') throw new AlertError(400, 'Choose apps.');
      for (const [id, on] of Object.entries(patch.apps)) if (/^[a-z0-9-]{2,40}$/.test(id) && typeof on === 'boolean') tg.apps[id] = on;
    }
    if (patch.snoozeHours !== undefined) {
      if (![0, 1, 8, 24].includes(patch.snoozeHours)) throw new AlertError(400, 'Choose 0, 1, 8 or 24 hours.');
      tg.snoozedUntil = patch.snoozeHours ? iso(now() + patch.snoozeHours * HOUR) : null;
    }
    if (patch.unmuteAll === true) tg.muted = [];
    tgSave(tg);
    return tgView();
  }
  async function tgTest() {
    const tg = tgLoad();
    if (!tg.paired) throw new AlertError(409, 'Connect Telegram first.');
    await relay('POST', '/tg/send', tg.secret, { text: 'AgentHub test alert. Alerts from your apps will look like this.' });
    return { sent: true };
  }

  // ---------- System notification settings ----------
  const sysView = () => ({ ...sysLoad(), available: !systemOff && ['darwin', 'linux', 'win32'].includes(process.platform) });
  function sysSet(patch) {
    const sys = sysLoad();
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new AlertError(400, 'Choose on or off.');
      sys.enabled = patch.enabled;
    }
    if (patch.minLevel !== undefined) {
      if (!Object.hasOwn(LEVELS, patch.minLevel)) throw new AlertError(400, 'Choose alarm or warn.');
      sys.minLevel = patch.minLevel;
    }
    sysSave(sys);
    return sysView();
  }
  async function sysTest() {
    if (systemOff) throw new AlertError(503, 'System notifications are off on this hub.');
    const result = await showSystem({ title: 'AgentHub', text: 'Test alert. Alerts from your apps will look like this.' });
    if (result === 'unavailable') throw new AlertError(503, 'This computer has no notification tool AgentHub can use.');
    if (result !== 'sent') throw new AlertError(502, 'The system did not show the notification.');
    return { sent: true };
  }

  // Poll relay events while pairing is pending (every 5 s) or paired (every minute).
  async function poll() {
    if (polling || closed || disabled) return;
    polling = true;
    try {
      const tg = tgLoad();
      const pending = tg.pairing && Date.parse(tg.pairing.expiresAt) > now();
      if (!tg.paired && !pending) return;
      const { events = [], last } = await relay('GET', '/tg/events?after=' + (tg.lastEvent || 0), tg.secret);
      for (const e of events) {
        if (e.type === 'paired') { tg.paired = true; tg.pairing = null; }
        else if (e.type === 'stopped') { tg.paired = false; tg.label = null; }
        else if (e.type === 'snooze') tg.snoozedUntil = iso(now() + e.hours * HOUR);
        else if (e.type === 'mute' && !tg.muted.includes(e.key)) tg.muted = [...tg.muted, e.key].slice(-200);
      }
      if (events.some(e => e.type === 'paired')) tg.label = (await relay('GET', '/tg/status', tg.secret))?.label ?? null;
      if (events.length || last !== tg.lastEvent) { tg.lastEvent = last ?? tg.lastEvent; tgSave(tg); }
    } catch (error) {
      log('Telegram events: ' + error.message);
    } finally {
      polling = false;
      if (!closed) {
        const tg = tgLoad();
        const pending = tg.pairing && Date.parse(tg.pairing.expiresAt) > now();
        schedule(pending ? 5000 : pollEvery);
      }
    }
  }
  function schedule(ms) {
    clearTimeout(timer);
    if (closed || disabled) return;
    timer = setTimeout(() => void poll(), ms);
    timer.unref?.();
  }

  return {
    raise, clear, dismiss, list,
    telegram: { view: tgView, pair: tgPair, unpair: tgUnpair, set: tgSet, test: tgTest },
    system: { view: sysView, set: sysSet, test: sysTest },
    start() { schedule(2000); },
    poll,
    close() { closed = true; clearTimeout(timer); },
  };
}
