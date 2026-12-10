import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../page/', import.meta.url));
const assets = /^\/(?:app\.js|theme-boot\.js|styles\.css|(?:assets|components|lib|vendor)\/(?:[\w-]+\/)*[\w.-]+)$/;
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};
const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src http://127.0.0.1:* http://localhost:* 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const bodyLimit = 32 * 1024;

export function httpError(status, message, fields) {
  return Object.assign(new Error(message), { status, fields });
}

export function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function body(req, limit = bodyLimit) {
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw httpError(415, 'Send the request as JSON.');
  }
  const chunks = [];
  let size = 0;
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw httpError(413, 'This request is too large.');
  }
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw httpError(413, 'This request is too large.');
    }
    chunks.push(chunk);
  }
  let result;
  try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
  if (!object(result)) throw httpError(400, 'Enter a valid JSON object.');
  return result;
}

async function serveAsset(req, res, pathname) {
  const file = pathname === '/' ? '/index.html' : pathname;
  const type = types[extname(file)];
  if (!type || (file !== '/index.html' && !assets.test(file))) throw httpError(404, 'Page not found.');
  const bytes = await readFile(join(root, file)).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'EISDIR') throw error;
    throw httpError(404, 'Page not found.');
  });
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

export async function listenPage({ defaultPort = 4317, token: previousToken, log = () => {} } = {}) {
  const token = /^[A-Za-z0-9_-]{43}$/.test(previousToken) ? previousToken : randomBytes(32).toString('base64url');
  const expected = Buffer.from(token);
  let handler, appApi, port;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!error.status) log('The local page could not handle a request.');
      json(res, { ok: false, message: error.status ? error.message : 'The hub could not complete this request.', ...error.fields }, error.status ?? 500);
    });
  });

  async function handle(req, res) {
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const host = req.headers.host;
    if (req.headersDistinct.host?.length !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) {
      throw httpError(421, 'Use the local AgentHub address.');
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
      throw httpError(400, 'Invalid request address.');
    }
    const origin = 'http://' + host;
    const url = new URL(req.url, origin);
    // Running apps call the app API from their own process (no browser, no Origin); each request carries the app's token.
    if (url.pathname.startsWith('/app-api/v1/')) {
      if (req.headers.origin) throw httpError(403, 'The app API is not for pages.');
      if (!appApi) throw httpError(503, 'AgentHub is starting.');
      try {
        return json(res, await appApi(req, url, () => readBody(req)));
      } catch (error) {
        if (error.status) return json(res, { ok: false, error: { message: error.message } }, error.status);
        throw error;
      }
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const header = req.headers['x-hub-token'];
      const query = req.method === 'GET' && url.pathname === '/api/events' ? url.searchParams.get('token') : null;
      const given = Buffer.from(header ?? query ?? '');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return json(res, { error: 'Open AgentHub from your terminal.' }, 401);
      }
      if ((req.method === 'POST' || req.method === 'DELETE') && req.headers.origin !== origin) {
        throw httpError(403, 'Open this action from the AgentHub page.');
      }
      if (!handler) throw httpError(503, 'AgentHub is starting.');
      return handler.api(req, res, url, origin);
    }
    if (url.pathname.startsWith('/dashboard/') && handler) {
      return handler.navigate(req, res, url.pathname, origin);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'This page is read only.');
    await serveAsset(req, res, url.pathname);
  }

  for (let candidate = defaultPort; candidate <= 65535; candidate++) {
    try {
      await new Promise((resolve, reject) => {
        const fail = error => {
          server.removeListener('listening', ready);
          reject(error);
        };
        const ready = () => {
          server.removeListener('error', fail);
          resolve();
        };
        server.once('error', fail);
        server.once('listening', ready);
        server.listen(candidate, '127.0.0.1');
      });
      port = server.address().port;
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  if (port === undefined) throw new Error('No local port is available for AgentHub.');
  server.on('error', () => log('The local page server encountered an error.'));
  return {
    port, token, origin: `http://127.0.0.1:${port}`,
    setHandler: fn => { handler = fn; },
    setAppApi: fn => { appApi = fn; },
    close() {
      return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

async function readBody(req, max = 16 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw httpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw httpError(400, 'Send JSON.'); }
}
