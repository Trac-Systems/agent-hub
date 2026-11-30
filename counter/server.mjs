#!/usr/bin/env node
// AgentHub install counter (the service behind https://openmayhem.ai/agenthub/v1).
// For each install, stores the random ID the hub made, the first and last day it was seen, and the hub version.
// No IP addresses are stored or logged. Abuse limits use a salted hash of the client address, kept in memory for a day.
// POST /challenge/whitelist and /challenge/finding accept wallet-signed requests under the same base path.
// GitHub access: GITHUB_APP_ID + GITHUB_APP_INSTALLATION_ID + GITHUB_APP_KEY_FILE (a GitHub App, preferred), or
// GITHUB_TOKEN_FILE (a file holding a token). Either needs issues and repository security advisories write access.
// GET /challenge/winners requires a bearer token from CHALLENGE_ADMIN_TOKEN_FILE.
//   PORT=47390 DB=/var/lib/agenthub-counter/counter.db node counter/server.mjs
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { createChallengeStore } from './challenge.mjs';

const DAY = 86_400_000;
const ID = /^[0-9a-f]{32}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;

export function createCounter({ file, now = Date.now, newPerSourcePerDay = 5, requestsPerSourcePerHour = 60, newPerHour = 2000 }) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS installs (id TEXT PRIMARY KEY, first_day INTEGER NOT NULL, last_day INTEGER NOT NULL, version TEXT)`);
  const find = db.prepare('SELECT 1 FROM installs WHERE id=?');
  const insert = db.prepare('INSERT INTO installs (id, first_day, last_day, version) VALUES (?, ?, ?, ?)');
  const touch = db.prepare('UPDATE installs SET last_day=?, version=? WHERE id=?');
  const totals = db.prepare(`SELECT count(*) AS installs, sum(last_day>=?) AS active7d, sum(last_day>=?) AS active1d FROM installs`);
  let salt = randomBytes(16), saltDay = Math.floor(now() / DAY);
  const sources = new Map(); // hashed source -> { hour, requests, day, created }
  let hourStart = now(), createdThisHour = 0, cached;

  function source(address) {
    const day = Math.floor(now() / DAY);
    if (day !== saltDay) { salt = randomBytes(16); saltDay = day; sources.clear(); }
    const key = createHash('sha256').update(salt).update(String(address)).digest('base64url').slice(0, 22);
    let entry = sources.get(key);
    if (!entry) sources.set(key, entry = { hour: now(), requests: 0, created: 0 });
    if (now() - entry.hour >= 3_600_000) { entry.hour = now(); entry.requests = 0; }
    return entry;
  }

  function withinHourlyLimit(entry) {
    return ++entry.requests <= requestsPerSourcePerHour;
  }

  return {
    allowRequest: address => withinHourlyLimit(source(address)),
    createChallengeHandler: createChallengeStore(db, now),
    ping(address, { id, version }) {
      if (!ID.test(id ?? '') || (version !== undefined && !VERSION.test(version))) return 'invalid';
      const limits = source(address);
      if (!withinHourlyLimit(limits)) return 'limited';
      const day = Math.floor(now() / DAY);
      if (find.get(id)) { touch.run(day, version ?? null, id); return 'ok'; }
      if (now() - hourStart >= 3_600_000) { hourStart = now(); createdThisHour = 0; }
      if (limits.created >= newPerSourcePerDay || createdThisHour >= newPerHour) return 'limited';
      insert.run(id, day, day, version ?? null);
      limits.created++;
      createdThisHour++;
      cached = undefined;
      return 'ok';
    },
    count() {
      if (cached && now() - cached.at < 60_000) return cached.value;
      const day = Math.floor(now() / DAY);
      const row = totals.get(day - 6, day);
      const value = { installs: row.installs, active7d: row.active7d ?? 0, active1d: row.active1d ?? 0 };
      cached = { at: now(), value };
      return value;
    },
    close: () => db.close(),
  };
}

export function createCounterServer(counter, { base = '/agenthub/v1', ...challengeOptions } = {}) {
  const challenge = counter.createChallengeHandler(challengeOptions);
  return createServer((req, res) => {
    const send = (status, body, cache = false) => {
      const plain = typeof body === 'string';
      res.writeHead(status, { 'content-type': plain ? 'text/plain; charset=utf-8' : 'application/json',
        'cache-control': cache ? 'public, max-age=300' : 'no-store',
        'x-content-type-options': 'nosniff' });
      res.end(plain ? body : JSON.stringify(body));
    };
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === base + '/count') return send(200, counter.count(), true);
    // Caddy sets X-Forwarded-For; only the first hop identifies the client. Used for limits, never stored.
    const address = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress;
    const challengeBase = base + '/challenge/';
    if (path.startsWith(challengeBase)) {
      const kind = path.slice(challengeBase.length);
      if ((req.method === 'POST' && (kind === 'whitelist' || kind === 'finding')) ||
          (req.method === 'GET' && kind === 'winners')) {
        void challenge(req, send, kind, () => counter.allowRequest(address)).catch(() => {
          if (!res.headersSent) send(500, { error: 'Could not process the submission.' });
        });
        return;
      }
    }
    if (req.method !== 'POST' || path !== base + '/ping') return send(404, { error: 'Not found.' });
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(415, { error: 'JSON only.' });
    let size = 0;
    const chunks = [];
    req.on('data', chunk => { size += chunk.length; if (size > 256) req.destroy(); else chunks.push(chunk); });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'Bad JSON.' }); }
      const result = counter.ping(address, body ?? {});
      send(result === 'invalid' ? 400 : result === 'limited' ? 429 : 204);
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const counter = createCounter({ file: process.env.DB || 'counter.db' });
  const server = createCounterServer(counter);
  server.listen(Number(process.env.PORT || 47390), '127.0.0.1');
  const stop = () => server.close(() => { counter.close(); process.exit(0); });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
