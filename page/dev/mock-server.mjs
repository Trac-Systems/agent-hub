#!/usr/bin/env node
// Mock AgentHub: serves page/ and the local API (see page/API.md) with fixture data.
// Node built-ins only.
//
//   node page/dev/mock-server.mjs [--port 4317] [--token <t>] [--fresh] [--fast]
//
// --fresh  a first-run hub: no apps, no agents.
// --fast   the simulated agent works in ~1 s steps instead of ~3 s (used by the screenshot script).
// Prints the URL to open, with the session token in the fragment, as `agent-hub open` would.

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures, stagingFor } from './fixtures.mjs';
import { WEATHER_APP, setStationState, weatherCall, weatherDetail, weatherSummary } from './weather-station.mjs';
import { makeKeys, keysRoute, addRequest } from './keys-mock.mjs';

const HERE_ICONS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'icons');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? dflt : args[i + 1];
};
const PORT = Number(opt('port', process.env.PORT || 4317));
const TOKEN = opt('token', randomBytes(16).toString('hex'));
const FRESH = args.includes('--fresh');
const STEP = args.includes('--fast') ? 900 : 2600;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json',
  '.png': 'image/png', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};

const db = makeFixtures(Date.now(), { fresh: FRESH });
const keys = makeKeys({ fresh: FRESH });
const AGENTS = db.agents.length ? db.agents : [{ name: 'Claude Code', kind: 'terminal', tools: 31, connectedAt: new Date().toISOString() }];
const clients = new Set();
const loopStart = Date.now() - 3 * 3600_000;
const loops = FRESH ? {} : {
  'intercom-gator': {
    schedule: { enabled: true, agent: 'claude', everyHours: 4, maxMinutes: 45, lastRun: new Date(loopStart).toISOString(), nextRun: new Date(loopStart + 4 * 3600_000).toISOString() },
    running: null,
    runs: [{ startedAt: new Date(loopStart).toISOString(), endedAt: new Date(loopStart + 38 * 60_000).toISOString(), exitCode: 0, reason: 'completed', agent: 'claude' }],
    log: 'Read 12 notes and 31 earlier results.\nChecked price agreement on 3 thin markets: all within 0.4%.\nSaved note: thin markets agree; next look at stablecoin pegs during spikes.\n',
  },
  reset: { schedule: null, running: null, runs: [], log: '' },
};
// How the simulated agent gets page requests (POST /api/dev/delivery, page/API.md "Inbox"):
//   auto   it reads each request about a step after it is queued (as if the user told it, or it was woken)
//   manual it waits until told: POST /api/dev/delivery { take: true } (the request stays `queued`)
//   push   the hub wakes the first agent (`pushed`, then read a step later)
//   legacy an older hub: no delivery fields, a read request just leaves the inbox
// { hold: true } with push or legacy: the agent waits until told, as in manual.
let delivery = { mode: 'auto', hold: false };
db.inboxHistory = [];
const receipt = ({ text, ...r }) => r;

// ---------- helpers ----------
const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve) => {
  let s = '';
  req.on('data', (c) => { s += c; if (s.length > 1e5) req.destroy(); });
  req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } });
});
const emit = (event, data) => {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(msg);
};
const logActivity = (e) => {
  const ev = { at: new Date().toISOString(), ...e };
  db.activity.unshift(ev);
  emit('activity', ev);
};
const findApp = (id) => db.apps.find((h) => h.id === id);
function syncStation() {
  const app = findApp(WEATHER_APP.id);
  if (app && db.station) Object.assign(app, weatherSummary(db.station));
  pushState();
}

function publicState() {
  return {
    hub: db.hub,
    agents: delivery.mode === 'legacy' ? db.agents.map(({ canReceiveInboxPush, ...a }) => a) : db.agents,
    apps: db.apps,
    inbox: db.inbox.length,
    ...(delivery.mode !== 'legacy' && { inboxItems: [...db.inbox.map(receipt), ...db.inboxHistory] }),
    installs: Object.values(db.installs).filter((s) => s.step !== 'done' || Date.now() - s.doneAt < 60_000)
      .map(({ stagingId, id, name, kind, step }) => ({ stagingId, id, name, kind, step })),
  };
}
const pushState = () => emit('state', publicState());

function stagingView(s) {
  const { scanResult, reviewResult, timers, ...rest } = s;
  return rest;
}

// ---------- simulated agent ----------
function startInstall(item, kind = 'install') {
  const existing = Object.values(db.installs).find((s) => s.id === item.id && !['done', 'failed'].includes(s.step));
  if (existing) return existing;
  const s = { ...stagingFor(item), stagingId: 'stg_' + randomUUID().slice(0, 8), kind, step: 'fetch', scan: null, review: null, ready: false };
  if (kind === 'update') {
    const u = db.updates.find((x) => x.id === item.id);
    s.version = u?.to || item.version;
    s.manifest.version = s.version;
    s.from = u?.from;
  }
  db.installs[s.stagingId] = s;
  const tick = () => { emit('install', stagingView(s)); pushState(); };
  tick();
  setTimeout(() => { s.step = 'scan'; s.scan = { status: 'running', findings: [] }; tick(); }, STEP);
  setTimeout(() => {
    s.scan = { status: s.scanResult.status, packages: s.scanResult.packages, nativeFiles: s.scanResult.nativeFiles, findings: s.scanResult.findings };
    s.step = 'review'; tick();
  }, STEP * 2);
  setTimeout(() => {
    s.review = s.reviewResult; s.step = 'confirm'; s.ready = s.review.verdict !== 'fail' && s.scan.status !== 'fail'; tick();
    logActivity({ appId: item.id, kind: 'security', text: `Review ${s.review.verdict === 'pass' ? 'passed' : 'done with warnings'} for ${item.name} ${s.version}.`, agent: s.review.agent });
  }, STEP * 3);
  return s;
}

// The agent picks up a staged release (added from a link, or one it left after the scan): scan if needed, then review.
function finishReview(s) {
  const tick = () => { emit('install', stagingView(s)); pushState(); };
  if (!s.scan) {
    s.scan = { status: 'running', findings: [] }; s.step = 'scan'; tick();
    setTimeout(() => {
      s.scan = { status: s.scanResult.status, packages: s.scanResult.packages, nativeFiles: s.scanResult.nativeFiles, findings: s.scanResult.findings };
      s.step = 'review'; tick();
    }, STEP);
  }
  setTimeout(() => {
    s.review = s.reviewResult; s.step = 'confirm'; s.ready = s.review.verdict !== 'fail' && s.scan.status !== 'fail'; tick();
  }, s.scan?.status === 'running' ? STEP * 2 : STEP);
}

// An agent that staged and scanned but stopped before its review (the sheet waits at step 3).
function stageScanned(item, kind = 'install') {
  const s = { ...stagingFor(item), stagingId: 'stg_' + randomUUID().slice(0, 8), kind, step: 'review', review: null, ready: false };
  s.scan = { status: s.scanResult.status, packages: s.scanResult.packages, nativeFiles: s.scanResult.nativeFiles, findings: s.scanResult.findings };
  db.installs[s.stagingId] = s;
  emit('install', stagingView(s)); pushState();
  return s;
}

function stageInstant(item, kind = 'install') {
  const s = { ...stagingFor(item), stagingId: 'stg_' + randomUUID().slice(0, 8), kind, step: 'confirm' };
  s.scan = { status: s.scanResult.status, packages: s.scanResult.packages, nativeFiles: s.scanResult.nativeFiles, findings: s.scanResult.findings };
  s.review = s.reviewResult;
  s.ready = true;
  db.installs[s.stagingId] = s;
  pushState();
  return s;
}

function finishInstall(s) {
  s.step = 'start';
  emit('install', stagingView(s)); pushState();
  setTimeout(() => {
    s.step = 'done'; s.doneAt = Date.now();
    if (s.kind === 'update') {
      const h = findApp(s.id);
      if (h) { h.version = s.version; delete h.update; }
      db.updates = db.updates.filter((u) => u.id !== s.id);
      logActivity({ appId: s.id, kind: 'update', text: `Updated ${s.name} ${s.from} → ${s.version}. Checks passed.`, agent: 'Claude Code' });
    } else {
      const item = db.library.find((l) => l.id === s.id);
      if (item) item.installed = true;
      db.apps.push({
        id: s.id, name: s.name, version: s.version, trust: s.trust, ...(s.trustLabel && { trustLabel: s.trustLabel }), sourceId: s.sourceId, revoked: false,
        running: true, phase: 'Starting', mcp: 'ok',
        keyNumber: { label: 'Just installed', value: 0 }, trend: [],
      });
      db.details[s.id] = {
        description: s.manifest.description, publisher: s.manifest.publisher, toolPrefix: s.id.slice(0, 5), tools: 6,
        dataDir: `~/.${s.id}`, settings: { autostart: true, moneyApproval: s.permissions.money ? 'ask' : null, hold: false },
        secrets: s.permissions.secrets.map((label) => ({ env: label.toUpperCase().replace(/\W+/g, '_'), label, set: false })),
        permissions: s.permissions, status: {}, panels: [], logsTail: [{ t: new Date().toISOString().slice(11, 19), level: 'info', msg: 'started' }],
      };
      logActivity({ appId: s.id, kind: 'user', text: `You installed ${s.name} ${s.version}. Checks passed.` });
    }
    emit('install', stagingView(s)); pushState();
  }, STEP);
}

function agentPicksUp(req, now = false) {
  if (delivery.mode === 'manual' || delivery.hold) return;
  setTimeout(() => {
    if (!db.inbox.some((r) => r.id === req.id)) return;
    db.inbox = db.inbox.filter((r) => r.id !== req.id);
    if (delivery.mode !== 'legacy') db.inboxHistory = [...db.inboxHistory, receipt({ ...req, delivery: 'seen', seenAt: new Date().toISOString() })].slice(-100);
    logActivity({ appId: req.appId || null, kind: 'agent', text: `Picked up your request: “${req.text}”`, agent: db.agents[0]?.name || 'Your agent' });
    const m = /^(install|update) (.+?) with AgentHub/i.exec(req.text);
    const staged = /\(stagingId ([\w-]+)\)/.exec(req.text);
    if (staged && db.installs[staged[1]]) finishReview(db.installs[staged[1]]);
    else if (m) {
      const name = m[2].toLowerCase();
      if (m[1].toLowerCase() === 'install') {
        const item = db.library.find((l) => l.name.toLowerCase() === name || l.id === name);
        if (item && !item.installed) startInstall(item);
      } else {
        const h = db.apps.find((x) => x.name.toLowerCase() === name || x.id === name);
        const item = h && db.library.find((l) => l.id === h.id);
        if (item) startInstall(item, 'update');
      }
    }
    pushState();
  }, now ? 0 : STEP);
}

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;
  const m = (re) => re.exec(p);
  const method = req.method;
  let r;

  if (p === '/api/state' && method === 'GET') return json(res, 200, publicState());
  // 0.2.43: alerts, Telegram, computers, optional features (invented values).
  db.notify ??= {
    alerts: db.apps.length ? [
      { id: 'a1b2c3d4e5f60718', appId: db.apps[0].id, key: 'disk:Macintosh HD', level: 'warn', title: 'Disk almost full: Macintosh HD (about 3 days left)', text: null, path: null, at: new Date(Date.now() - 40 * 60_000).toISOString(), updatedAt: new Date(Date.now() - 12 * 60_000).toISOString(), clearedAt: null },
    ] : [],
    telegram: { paired: false, label: null, minLevel: 'alarm', apps: {}, snoozedUntil: null, muted: [], available: true, pairing: null },
    system: { enabled: true, minLevel: 'warn', available: true },
    machines: { self: { id: '0123456789abcdef', name: 'Studio Mac', os: 'darwin' }, paired: true, available: true,
      machines: [{ id: 'fedcba9876543210', name: 'build-server', os: 'linux', lastSeen: new Date(Date.now() - 4 * 60_000).toISOString(), apps: ['intercom-kempt'] },
        { id: '1111222233334444', name: 'Gaming PC', os: 'win32', lastSeen: new Date(Date.now() - 9 * 3_600_000).toISOString(), apps: ['intercom-kempt'] }] },
  };
  if (p === '/api/alerts' && method === 'GET') return json(res, 200, { alerts: db.notify.alerts });
  if ((r = m(/^\/api\/alerts\/([0-9a-f]{16})\/dismiss$/)) && method === 'POST') { db.notify.alerts = db.notify.alerts.filter((a) => a.id !== r[1]); return json(res, 200, { ok: true }); }
  if (p === '/api/telegram' && method === 'GET') return json(res, 200, db.notify.telegram);
  if (p === '/api/telegram/pair' && method === 'POST') { const link = 'https://t.me/agenthub_alerts_bot?start=K7M2Q9XA'; db.notify.telegram.pairing = { link }; setTimeout(() => { Object.assign(db.notify.telegram, { paired: true, label: 'Sam', pairing: null }); }, 6000); return json(res, 200, { link, expiresAt: new Date(Date.now() + 900_000).toISOString() }); }
  if (p === '/api/telegram/unpair' && method === 'POST') { Object.assign(db.notify.telegram, { paired: false, label: null }); return json(res, 200, db.notify.telegram); }
  if (p === '/api/telegram/test' && method === 'POST') return json(res, 200, { sent: true });
  if (p === '/api/system-notify' && method === 'GET') return json(res, 200, db.notify.system);
  if (p === '/api/system-notify' && method === 'POST') { const b = await readBody(req); Object.assign(db.notify.system, b); return json(res, 200, db.notify.system); }
  if (p === '/api/system-notify/test' && method === 'POST') return json(res, 200, { sent: true });
  if (p === '/api/telegram' && method === 'POST') { const b = await readBody(req); if (b.minLevel) db.notify.telegram.minLevel = b.minLevel; if (b.apps) Object.assign(db.notify.telegram.apps, b.apps); if (b.snoozeHours !== undefined) db.notify.telegram.snoozedUntil = b.snoozeHours ? new Date(Date.now() + b.snoozeHours * 3_600_000).toISOString() : null; return json(res, 200, db.notify.telegram); }
  if (p === '/api/machines' && method === 'GET') return json(res, 200, db.notify.machines);
  if (p === '/api/machines/invite' && method === 'POST') return json(res, 200, { code: 'K7M2-Q9XA', expiresAt: new Date(Date.now() + 900_000).toISOString() });
  if (p === '/api/machines/join' && method === 'POST') return json(res, 200, db.notify.machines);
  if ((r = m(/^\/api\/app\/([a-z0-9-]+)\/features\/([a-z0-9-]+)$/)) && method === 'POST') {
    const b = await readBody(req); const h = db.apps.find((x) => x.id === r[1]); const f = h?.features?.find((x) => x.id === r[2]);
    if (!f) return json(res, 404, { message: 'No such feature.' });
    if (b.enabled && f.requires.some((q) => !q.installed)) return json(res, 409, { message: f.title + ' needs ' + f.requires.map((q) => q.name).join(', ') + '. Install it first, then turn this on.' });
    f.enabled = b.enabled;
    let loop;
    if (f.runs) {
      if (b.enabled && !f.schedule?.enabled) { f.schedule = { enabled: true, agent: b.agent || 'claude', everyHours: 8, maxMinutes: 15, nextRun: new Date(Date.now() + 8 * 3_600_000).toISOString(), byFeature: f.id }; loop = { schedule: 'started', agent: f.schedule.agent }; }
      if (!b.enabled && f.schedule?.byFeature === f.id) { f.schedule = { ...f.schedule, enabled: false, nextRun: null }; loop = { schedule: 'stopped' }; }
    }
    pushState(); return json(res, 200, { ok: true, restarted: true, ...(loop && { loop }), features: h.features });
  }
  // Two apps with their own icon, the rest keep letter tiles.
  if (p === '/api/icons' && method === 'GET') {
    const icon = async (f) => 'data:image/svg+xml;base64,' + (await readFile(path.join(HERE_ICONS, f))).toString('base64');
    // Installed apps by id, library rows by iconKey (source id + app id), as the hub sends them.
    const kite = await icon('kite.svg');
    return json(res, 200, { 'intercom-gator': await icon('gator.svg'), 'trac/intercom-gator': await icon('gator.svg'), social: await icon('rocket.svg'),
      'trac/social': await icon('rocket.svg'), 'trac-reviewed/kite-notes': kite, 'kite-notes': kite });
  }

  // Agent loops (page/API.md "Agent loops"): Gator has one set up with a finished run, RESET offers one, the rest do not.
  if ((r = m(/^\/api\/app\/([\w-]+)\/(prompts|loop(?:\/(?:run|stop|history))?)$/))) {
    const [, id, action] = r;
    if (!findApp(id)) return json(res, 404, { error: 'This app is not installed.' });
    const loop = loops[id];
    const view = () => ({ id, available: Boolean(loop), schedule: loop?.schedule ?? null, running: loop?.running ?? null });
    if (action === 'prompts') return json(res, 200, { start: loop ? { name: id.split('-').pop() + '_start', text: `Run ${id} continuously: read your notes, pick the least covered area, test one idea, save a note, repeat.` } : null });
    if (!loop && !(action === 'loop' && method === 'GET')) return json(res, 409, { error: 'This app does not offer a start prompt.' });
    if (action === 'loop' && method === 'GET') return json(res, 200, view());
    if (action === 'loop/history') return json(res, 200, { id, runs: loop.runs, log: loop.log });
    if (action === 'loop' && method === 'POST') {
      const patch = await readBody(req);
      const cur = loop.schedule ?? { enabled: true, agent: 'claude', everyHours: 4, maxMinutes: 45, lastRun: null, nextRun: null };
      const next = { ...cur, ...patch };
      if (next.maxMinutes > next.everyHours * 60 - 10) return json(res, 400, { error: 'Choose a run limit at least 10 minutes shorter than the interval.' });
      next.nextRun = next.enabled ? (cur.enabled && cur.everyHours === next.everyHours && cur.nextRun ? cur.nextRun : new Date(Date.now() + next.everyHours * 3600_000).toISOString()) : null;
      loop.schedule = next;
    } else if (action === 'loop/run' && method === 'POST') {
      if (loop.running) return json(res, 409, { error: 'An agent loop run is already active for this app.' });
      loop.running = { startedAt: new Date().toISOString(), agent: loop.schedule.agent };
    } else if (action === 'loop/stop' && method === 'POST') {
      if (loop.running) {
        loop.runs.unshift({ startedAt: loop.running.startedAt, endedAt: new Date().toISOString(), exitCode: null, reason: 'stopped', agent: loop.running.agent });
        loop.running = null;
      }
      emit('loop', { id });
      return json(res, 200, { id, stopped: true });
    }
    emit('loop', { id });
    return json(res, 200, view());
  }

  if ((r = m(/^\/api\/app\/([\w-]+)$/)) && method === 'GET') {
    const h = findApp(r[1]);
    if (!h) return json(res, 404, { error: 'not installed' });
    const d = h.id === WEATHER_APP.id && db.station ? { ...db.details[h.id], ...weatherDetail(db.station) } : db.details[h.id];
    // Real dashboards live on the app's own port. Serve the stand-ins from the other loopback name, so the frame is
    // cross-origin to the page here too.
    const host = (req.headers.host || '').startsWith('localhost') ? '127.0.0.1' : 'localhost';
    const dashboardUrl = d.dashboardUrl?.startsWith('/') ? `http://${host}:${PORT}${d.dashboardUrl}` : d.dashboardUrl;
    return json(res, 200, { ...h, ...d, dashboardUrl, approvals: db.approvals.filter((a) => a.appId === h.id) });
  }
  if ((r = m(/^\/api\/app\/([\w-]+)\/(start|stop)$/)) && method === 'POST') {
    const h = findApp(r[1]);
    if (!h) return json(res, 404, { ok: false, message: 'Not installed.' });
    const body = await readBody(req);
    if (r[2] === 'stop') {
      if (h.id === 'intercom-dex' && !body.force) {
        return json(res, 409, { ok: false, blocked: true, guard: 'no unfinished trades', canForce: false, message: 'DEX has 1 unfinished trade. It stops by itself once T-1042 settles or refunds.' });
      }
      h.running = false; h.phase = 'Stopped'; h.mcp = 'off';
      logActivity({ appId: h.id, kind: 'user', text: `You stopped ${h.name}.` });
      pushState();
      return json(res, 200, { ok: true, message: `${h.name} stopped.` });
    }
    h.phase = 'Starting'; pushState();
    setTimeout(() => {
      h.running = true; h.phase = 'Running'; h.mcp = 'ok';
      logActivity({ appId: h.id, kind: 'user', text: `You started ${h.name}.` });
      pushState();
    }, 1200);
    return json(res, 200, { ok: true, message: `Starting ${h.name}…` });
  }
  if ((r = m(/^\/api\/app\/([\w-]+)\/settings$/)) && method === 'POST') {
    const d = db.details[r[1]];
    if (!d) return json(res, 404, { ok: false });
    const body = await readBody(req);
    for (const k of ['autostart', 'moneyApproval', 'hold']) if (k in body) d.settings[k] = body[k];
    return json(res, 200, { ok: true, settings: d.settings });
  }
  if ((r = m(/^\/api\/app\/([\w-]+)\/call$/)) && method === 'POST') {
    const body = await readBody(req);
    const h = findApp(r[1]);
    if (h?.id === WEATHER_APP.id && db.station) {
      const out = weatherCall(db.station, body, {
        step: STEP,
        log: (e) => logActivity({ appId: h.id, ...e }),
        later: (fn, ms) => setTimeout(() => { fn(); syncStation(); }, ms),
      });
      if (out.body.ok) syncStation();
      return json(res, out.status, out.body);
    }
    if (/(lock|transfer|send|claim|topup|withdraw)/.test(String(body.tool))) {
      return json(res, 403, { ok: false, message: 'Money tools go through approvals, not panel buttons.' });
    }
    logActivity({ appId: r[1], kind: 'user', text: `You ran ${body.tool}.` });
    return json(res, 200, { ok: true, message: `${h?.name || 'App'} did it.` });
  }

  if (p === '/api/activity' && method === 'GET') {
    const kind = url.searchParams.get('kind');
    const appId = url.searchParams.get('appId');
    const limit = Number(url.searchParams.get('limit') || 200);
    let a = db.activity;
    if (kind) a = a.filter((e) => kind.split(',').includes(e.kind));
    if (appId) a = a.filter((e) => e.appId === appId);
    return json(res, 200, a.slice(0, limit));
  }

  if (p === '/api/library' && method === 'GET') return json(res, 200, db.library);
  if (p === '/api/sources' && method === 'GET') return json(res, 200, db.sources);
  if (p === '/api/sources' && method === 'POST') {
    const body = await readBody(req);
    const u = String(body.url || '').trim();
    const gh = /^(?:https:\/\/)?(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u.replace(/^github:/, ''));
    if (!gh && !/^https:\/\/[^\s/]+\/\S+$/.test(u)) return json(res, 400, { ok: false, message: 'Enter a GitHub owner/repo, a GitHub URL or an HTTPS link.' });
    const src = gh
      ? { id: 'gh-' + randomUUID().slice(0, 6), name: gh[1], type: 'github', repo: gh[1], url: 'https://github.com/' + gh[1], trust: 'community', builtIn: false, count: 0, lastError: null }
      : { id: 'url-' + randomUUID().slice(0, 6), name: new URL(u).hostname, type: 'url', url: u, trust: 'community', builtIn: false, count: 0, lastError: null };
    db.sources.push(src);
    logActivity({ appId: null, kind: 'security', text: `You added the source ${src.name}.` });
    return json(res, 200, { ok: true, source: src });
  }
  if ((r = m(/^\/api\/sources\/([\w-]+)$/)) && method === 'DELETE') {
    const src = db.sources.find((s) => s.id === r[1]);
    if (!src) return json(res, 404, { ok: false, message: 'That source could not be found.' });
    if (src.builtIn) return json(res, 400, { ok: false, message: 'Built-in sources cannot be removed.' });
    db.sources = db.sources.filter((s) => s.id !== r[1]);
    db.library = db.library.filter((l) => l.sourceId !== r[1] || l.installed);
    return json(res, 200, { ok: true });
  }
  if ((r = m(/^\/api\/sources\/([\w-]+)\/refresh$/)) && method === 'POST') {
    const src = db.sources.find((s) => s.id === r[1]);
    if (!src) return json(res, 404, { ok: false, message: 'That source could not be found.' });
    await new Promise((done) => setTimeout(done, 300));
    if (src.type === 'url' && src.lastError) return json(res, 502, { ok: false, message: src.lastError });
    src.lastError = null;
    return json(res, 200, { ok: true, source: src });
  }
  // Add an app from a link: stage it at once (no scan yet), as the hub does. "kite-labs/kite-notes" is a reviewed
  // release; any other GitHub repo or https:// archive becomes a community app named after it.
  if (p === '/api/library/add-app' && method === 'POST') {
    const body = await readBody(req);
    const link = String(body.link || '').trim();
    const gh = /^(?:github:|https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/releases\/tag\/([\w.+-]+)|@([\w.+-]+))?\/?$/.exec(link);
    const archive = /^https:\/\/[^\s/]+\/(?:\S*\/)?([a-z][\w-]*?)(?:-v?\d[\w.]*)?\.(?:tar\.gz|tgz)$/i.exec(link);
    if (!link) return json(res, 400, { ok: false, message: 'Enter a GitHub app or an HTTPS archive URL.' });
    if (!gh && !archive) return json(res, 400, { ok: false, message: 'Use a GitHub owner/repo, a GitHub repository or release link, or an https:// link to a .tar.gz archive.' });
    const appId = (gh ? gh[2] : archive[1]).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
    const listed = db.library.find((l) => l.id === appId);
    if (listed?.revoked) return json(res, 400, { ok: false, message: `Trac revoked ${listed.name} ${listed.version}: ${listed.revocation.reason}` });
    if (findApp(appId)) return json(res, 400, { ok: false, message: `${listed?.name || appId} is already installed.` });
    const item = listed || { id: appId, name: appId, version: (gh?.[3] || gh?.[4] || '1.0.0').replace(/^v/, ''), trust: 'community', sourceId: 'link',
      publisher: gh ? gh[1] : new URL(link).hostname, description: 'Added from a link.' };
    const s = { ...stagingFor(item), stagingId: 'stg_' + randomUUID().slice(0, 8), kind: 'install', step: 'scan', scan: null, review: null, ready: false };
    db.installs[s.stagingId] = s;
    emit('install', stagingView(s)); pushState();
    return json(res, 200, { ok: true, stagingId: s.stagingId, install: stagingView(s) });
  }
  // { id, reason? } marks an installed app's release revoked (screenshots and tests); { id, clear: true } undoes it.
  if (p === '/api/dev/revoke' && method === 'POST') {
    const body = await readBody(req);
    const h = findApp(body.id);
    if (!h) return json(res, 404, { ok: false });
    if (body.clear) { h.revoked = false; delete h.revocation; }
    else { h.revoked = true; h.revocation = { id: h.id, version: h.version, reason: body.reason || 'A dependency in this release was compromised.', at: new Date().toISOString() }; }
    pushState();
    return json(res, 200, { ok: true });
  }

  if ((r = m(/^\/api\/installs\/([\w-]+)$/)) && method === 'GET') {
    const s = db.installs[r[1]];
    return s ? json(res, 200, stagingView(s)) : json(res, 404, { error: 'unknown staging id' });
  }
  if ((r = m(/^\/api\/installs\/([\w-]+)\/confirm$/)) && method === 'POST') {
    const s = db.installs[r[1]];
    if (!s) return json(res, 404, { ok: false, message: 'Unknown install.' });
    const body = await readBody(req);
    if (!s.ready) return json(res, 409, { ok: false, message: 'The scan and the agent review must both be done first.' });
    const warns = s.scan.status === 'warn' || s.review.verdict === 'warn';
    if (warns && !body.acceptWarnings) return json(res, 409, { ok: false, message: 'Accept the warnings first.' });
    finishInstall(s);
    return json(res, 200, { ok: true, message: 'Installing…' });
  }

  if (p === '/api/updates' && method === 'GET') return json(res, 200, db.updates);
  if ((r = m(/^\/api\/updates\/([\w-]+)\/(hold|skip)$/)) && method === 'POST') {
    const u = db.updates.find((x) => x.id === r[1]);
    if (!u) return json(res, 404, { ok: false });
    db.updates = db.updates.filter((x) => x !== u);
    const h = findApp(r[1]);
    if (h) delete h.update;
    if (r[2] === 'hold' && db.details[r[1]]) db.details[r[1]].settings.hold = true;
    logActivity({ appId: r[1], kind: 'update', text: r[2] === 'skip' ? `You skipped ${u.name} ${u.to}.` : `You held ${u.name} on ${u.from}.` });
    pushState();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/inbox' && method === 'GET') return json(res, 200, db.inbox);
  if (p === '/api/inbox' && method === 'POST') {
    const body = await readBody(req);
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) return json(res, 400, { ok: false, message: 'Empty request.' });
    const item = { id: 'in_' + randomUUID().slice(0, 8), at: new Date().toISOString(), appId: body.appId || null, text };
    if (delivery.mode !== 'legacy') item.delivery = 'queued';
    const woken = delivery.mode === 'push' && db.agents.find((a) => a.canReceiveInboxPush);
    if (woken) Object.assign(item, { delivery: 'pushed', pushedTo: woken.name, pushedAt: new Date().toISOString() });
    db.inbox.push(item);
    pushState();
    if (db.agents.length) agentPicksUp(item);
    return json(res, 200, { ok: true, id: item.id });
  }
  if ((r = m(/^\/api\/inbox\/([\w-]+)$/)) && method === 'DELETE') {
    const gone = db.inbox.find((x) => x.id === r[1]);
    if (gone && delivery.mode !== 'legacy') db.inboxHistory.push(receipt({ ...gone, delivery: 'handled', handledAt: new Date().toISOString() }));
    db.inbox = db.inbox.filter((x) => x.id !== r[1]);
    pushState();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/prompt' && method === 'GET') {
    const action = url.searchParams.get('action');
    const id = url.searchParams.get('id');
    const name = db.library.find((l) => l.id === id)?.name || findApp(id)?.name || id;
    const text = {
      install: `Install ${name} with AgentHub.`,
      update: `Update ${name} with AgentHub.`,
      uninstall: `Uninstall ${name} with AgentHub. Keep its data folder.`,
    }[action];
    return text ? json(res, 200, { text }) : json(res, 400, { error: 'unknown action' });
  }

  if (p === '/api/connect' && method === 'GET') {
    return json(res, 200, [
      { agent: 'Claude Code', command: 'claude mcp add agent-hub -- /usr/local/bin/node ~/agent-hub/bin/agent-hub.mjs mcp', note: 'Run it in your terminal, then restart Claude Code.' },
      { agent: 'Codex', command: 'codex mcp add agent-hub -- /usr/local/bin/node ~/agent-hub/bin/agent-hub.mjs mcp', note: 'Run it in your terminal, then start a new Codex session.' },
      { agent: 'Claude Desktop', command: 'agent-hub connect claude-desktop', note: 'Opens the AgentHub extension in Claude Desktop. Click Install there.' },
    ]);
  }

  if (p === '/api/keys' || p.startsWith('/api/keys/')) {
    const out = keysRoute(keys, {
      method, path: p, body: method === 'POST' ? await readBody(req) : {}, apps: db.apps, details: db.details,
      changed: () => emit('keys', {}), log: (text) => logActivity({ appId: null, kind: 'user', text }),
    });
    if (out.file) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': out.file.bytes.length, 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="${out.file.filename}"` });
      return res.end(out.file.bytes);
    }
    return json(res, out.status, out.body);
  }

  if (p === '/api/approvals' && method === 'GET') return json(res, 200, db.approvals);
  if ((r = m(/^\/api\/approvals\/([\w-]+)$/)) && method === 'POST') {
    const a = db.approvals.find((x) => x.id === r[1]);
    if (!a) return json(res, 404, { ok: false, message: 'Already handled.' });
    const body = await readBody(req);
    db.approvals = db.approvals.filter((x) => x !== a);
    const h = findApp(a.appId);
    if (h) h.attention = (h.attention || []).filter((x) => x.kind !== 'money');
    logActivity({ appId: a.appId, kind: 'money', text: body.approve ? `You approved: ${a.summary}` : `You declined: ${a.summary}`, amount: `${a.amount.value} ${a.amount.unit}` });
    emit('approval', { id: a.id, done: true });
    pushState();
    return json(res, 200, { ok: true, message: body.approve ? 'Approved. DEX is locking the escrow.' : 'Declined. Nothing moved.' });
  }

  // dev helpers for screenshots and manual testing
  if (p === '/api/dev/weather-station' && method === 'POST') {
    if (!db.station) return json(res, 404, { ok: false });
    setStationState(db.station, await readBody(req));
    syncStation();
    return json(res, 200, { ok: true });
  }
  // { connected: false } disconnects every agent; { connected: true } connects them again and they pick up the inbox.
  // { count: 1 } connects only the first. { drop: true } empties the inbox first (resets between screenshots).
  if (p === '/api/dev/agents' && method === 'POST') {
    const body = await readBody(req);
    if (body.drop) { db.inbox = []; db.inboxHistory = []; }
    if (body.connected) {
      db.agents = AGENTS.slice(0, body.count || AGENTS.length).map((a) => ({ ...a, connectedAt: new Date().toISOString() }));
      for (const item of db.inbox) agentPicksUp(item);
    } else db.agents = [];
    pushState();
    return json(res, 200, { ok: true });
  }
  // { mode: 'auto'|'manual'|'push'|'legacy', hold? } sets how the simulated agent gets requests (see `delivery` above);
  // { take: true } makes it read everything waiting now; { handled: true } marks what it read as handled.
  // { id } stages that library app scanned but not reviewed (an agent that stopped after the scan).
  if (p === '/api/dev/stage-scanned' && method === 'POST') {
    const body = await readBody(req);
    const item = db.library.find((l) => l.id === body.id);
    if (!item) return json(res, 404, { ok: false });
    return json(res, 200, { ok: true, stagingId: stageScanned(item).stagingId });
  }
  if (p === '/api/dev/delivery' && method === 'POST') {
    const body = await readBody(req);
    if (body.mode) {
      delivery = { mode: body.mode, hold: !!body.hold };
      for (const a of db.agents) a.canReceiveInboxPush = body.mode === 'push' && a === db.agents[0];
      for (const a of AGENTS) a.canReceiveInboxPush = body.mode === 'push' && a === AGENTS[0];
    }
    if (body.take) { const mode = delivery; delivery = { mode: mode.mode === 'legacy' ? 'legacy' : 'auto' }; for (const item of db.inbox) agentPicksUp(item, true); delivery = mode; }
    if (body.handled) {
      const at = new Date().toISOString();
      db.inboxHistory = db.inboxHistory.map((x) => (x.delivery === 'seen' ? { ...x, delivery: 'handled', handledAt: at } : x));
    }
    pushState();
    return json(res, 200, { ok: true, delivery });
  }
  // { action: 'backup'|'restore', selection? } queues an agent request for the Keys page; { clear: true } drops them all;
  // { reset: true } puts the fixture keys, archives and the one pending request back.
  if (p === '/api/dev/keys' && method === 'POST') {
    const body = await readBody(req);
    if (body.reset) Object.assign(keys, makeKeys({ fresh: FRESH }));
    if (body.clear) keys.requests = [];
    const made = body.action ? addRequest(keys, body) : null;
    emit('keys', {});
    return json(res, 200, { ok: true, id: made?.id });
  }
  if ((r = m(/^\/api\/dev\/stage\/([\w-]+)$/)) && method === 'POST') {
    const item = db.library.find((l) => l.id === r[1]);
    if (!item) return json(res, 404, { ok: false });
    const s = stageInstant(item);
    return json(res, 200, { ok: true, stagingId: s.stagingId });
  }

  return json(res, 404, { error: 'not found' });
}

function sse(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`);
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

// A stand-in for an app's own dashboard (the real one lives on the app's own port).
// Gator's stand-in is a long page that posts its height (page/API.md, "Dashboard height"); DEX's does not.
function dashboard(res, id) {
  const tall = id === 'intercom-gator';
  const rows = Array.from({ length: tall ? 60 : 3 }, (_, i) => `<tr><td>${String(15 - Math.floor(i / 6)).padStart(2, '0')}:${String(59 - (i * 7) % 60).padStart(2, '0')}</td><td>${['offer accepted', 'peer joined', 'config reloaded', 'block synced', 'channel opened', 'fee paid'][i % 6]}</td></tr>`).join('');
  const post = tall ? `<script>
const send = () => parent.postMessage({ type: 'agenthub:height', height: Math.ceil(document.documentElement.getBoundingClientRect().height) }, '*');
if (window.parent !== window) { new ResizeObserver(send).observe(document.documentElement); addEventListener('load', send); }
</script>` : '';
  const name = { 'intercom-dex': 'DEX trader', 'intercom-gator': 'Gator node' }[id] || id;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>${name}</title>
<style>body{margin:0;font:14px/1.5 -apple-system,system-ui,sans-serif;background:#101114;color:#cfd3da}
header{padding:14px 20px;border-bottom:1px solid #23252b;display:flex;gap:12px;align-items:center}
header b{font-size:15px}header span{color:#7d828c;font-size:12px}main{padding:20px;display:grid;gap:14px;grid-template-columns:repeat(3,1fr)}
.c{background:#16181d;border:1px solid #23252b;border-radius:8px;padding:14px}.c small{color:#7d828c;display:block}.c b{font-size:22px}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{text-align:left;padding:8px;border-bottom:1px solid #23252b}th{color:#7d828c;font-weight:500}</style>
<header><b>${name}</b><span>standalone dashboard · 127.0.0.1</span></header>
<main><div class="c"><small>Uptime</small><b>5 h 12 m</b></div><div class="c"><small>Peers</small><b>9</b></div><div class="c"><small>Version</small><b>${findApp(id)?.version || ''}</b></div>
<div class="c" style="grid-column:1/-1"><table><tr><th>Time</th><th>Event</th></tr>${rows}</table></div></main>
<footer style="padding:14px 20px;color:#7d828c;font-size:12px">${tall ? 'End of page · sized by agenthub:height' : 'No height messages · fills the hub viewport'}</footer>${post}`);
}

async function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT + path.sep) || rel.includes('\0') || rel.startsWith('/dev/')) {
    res.writeHead(404); return res.end('not found');
  }
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error('not a file');
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  try {
    // A real dashboard takes a moment: the hub shows its spinner until the page draws.
    if (url.pathname.startsWith('/dev/dashboard/')) { await new Promise((r) => setTimeout(r, 700)); return dashboard(res, url.pathname.split('/').pop()); }
    if (url.pathname.startsWith('/api/')) {
      const tok = url.pathname === '/api/events' ? url.searchParams.get('token') : req.headers['x-hub-token'];
      if (tok !== TOKEN) return json(res, 401, { error: 'bad or missing session token' });
      if (url.pathname === '/api/events') return sse(req, res);
      return await api(req, res, url);
    }
    return await serveStatic(res, url.pathname);
  } catch (e) {
    console.error(e);
    json(res, 500, { error: 'mock server error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`AgentHub mock${FRESH ? ' (fresh install)' : ''}: http://127.0.0.1:${server.address().port}/#t=${TOKEN}`);
});
