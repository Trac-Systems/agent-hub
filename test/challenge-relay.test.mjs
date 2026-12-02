import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createCounter, createCounterServer } from '../counter/server.mjs';

const whitelistRepo = 'Trac-Systems/trac-testnet-challenge';
const findingRepo = 'Trac-Systems/main_settlement_bus';
const issue = 'https://github.com/' + findingRepo + '/issues/22';
const advisory = 'https://github.com/' + findingRepo + '/security/advisories/GHSA-abcd-efgh-1234';
const whitelistUrl = 'https://github.com/' + whitelistRepo + '/issues/7';
const githubToken = 'fixture-github-authorization';
const adminToken = 'fixture-admin-authorization';

// Addresses generated with trac-crypto-api.address.encode from the fixture public keys.
const wallets = [
  'testtrac132yw8ht5p8cetl2jmvknewjawt9xwzdlrk2pyxlnwjyqrdq0dawqq9jzkz',
  'testtrac1syuhwr4g05t4744r23nvxnr7en9cmz53knhr0gja7c84hr7fkw2qudl0s5',
].map((address, i) => {
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, i + 1)]);
  const key = createPrivateKey({ key: pkcs8, type: 'pkcs8', format: 'der' });
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { address, publicKey, key };
});
const [alice, bob] = wallets;
const report = { title: 'Functional test failed', fingerprint: 'a'.repeat(64), evidence: 'Observed a mismatch.',
  repro: { steps: 'Run the epoch check.', mission: 'epochs' }, security: false };

function signed(kind, time, wallet, fields = {}, signer = wallet.key) {
  const sortedKeys = [...new Set(['address', 'publicKey', 'signedAt', 'version', 'mission', 'steps', ...Object.keys(fields)])].sort();
  const body = { ...fields, address: wallet.address, publicKey: wallet.publicKey,
    version: '0.2.7', signedAt: new Date(time).toISOString() };
  const msg = Buffer.from('trac-testnet-challenge/' + kind + '/v1\n' + JSON.stringify(body, sortedKeys));
  return { ...body, signature: sign(null, msg, signer).toString('hex') };
}

function fixture(t, { configured = true, adminConfigured = true, requestsPerSourcePerHour, fetcher } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'challenge-relay-test-'));
  const githubTokenFile = join(dir, 'github-token');
  const adminTokenFile = join(dir, 'admin-token');
  if (configured) writeFileSync(githubTokenFile, githubToken + '\n', { mode: 0o600 });
  if (adminConfigured) writeFileSync(adminTokenFile, adminToken + '\n', { mode: 0o600 });
  let time = Date.parse('2026-12-01T10:00:00.000Z');
  const calls = [];
  const fetch = async (target, options) => {
    const { origin, pathname, searchParams } = new URL(target);
    const body = options.body && JSON.parse(options.body);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(options.headers.Authorization, 'Bearer ' + githubToken);
    assert.equal(options.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(options.headers['User-Agent'], 'agenthub-counter');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    calls.push({ path: pathname, method: options.method, search: searchParams.get('q'), body });
    if (fetcher) return fetcher(pathname, body);
    if (pathname === '/search/issues') return Response.json({ items: [] });
    if (pathname.endsWith('/comments')) return Response.json({});
    return Response.json({ html_url: pathname.endsWith('/security-advisories') ? advisory
      : pathname.includes(whitelistRepo) ? whitelistUrl : issue });
  };

  let counter, server;
  function start() {
    counter = createCounter({ file: join(dir, 'counter.db'), now: () => time, requestsPerSourcePerHour });
    server = createCounterServer(counter, { base: '/fixture/v1', githubTokenFile, adminTokenFile, fetch });
  }
  start();
  t.after(() => { counter.close(); rmSync(dir, { recursive: true, force: true }); });

  // Exercise the HTTP server's route and stream handling without binding a socket.
  function request(path, { method = 'POST', body, headers = {} } = {}) {
    const req = Object.assign(new PassThrough(), {
      method, url: '/fixture/v1/' + path,
      headers: { 'content-type': 'application/json', ...headers },
      socket: { remoteAddress: '192.0.2.8' },
    });
    return new Promise(resolve => {
      let status, responseHeaders;
      server.emit('request', req, {
        get headersSent() { return Boolean(status); },
        writeHead(code, headers) { status = code; responseHeaders = headers; },
        end(raw) { resolve(new Response(raw ?? null, { status, headers: responseHeaders })); },
      });
      req.end(typeof body === 'string' ? body : body && JSON.stringify(body));
    });
  }

  return {
    calls, request,
    advance(delta) { time += delta; },
    restart() { counter.close(); start(); },
    submit(kind, wallet = alice, fields = {}) {
      return request('challenge/' + kind, { body: signed(kind, time, wallet, fields) });
    },
    winners(token) {
      return request('challenge/winners', { method: 'GET', headers: token ? { authorization: 'Bearer ' + token } : {} });
    },
  };
}

test('wallet signatures bind the address, route, time and complete request', async t => {
  const f = fixture(t);
  const at = Date.parse('2026-12-01T10:00:00.000Z');
  const valid = signed('finding', at, alice, report);
  const post = body => f.request('challenge/finding', { body });
  for (const bad of [
    signed('finding', at, alice, report, bob.key),
    signed('finding', at, { ...alice, address: bob.address }, report),
    signed('finding', at - 600_001, alice, report),
    signed('finding', at + 600_001, alice, report),
    signed('whitelist', at, alice, report),
    { ...valid, repro: { ...valid.repro, steps: 'Changed steps' } },
    { ...valid, contact: 'added after signing' },
  ]) assert.equal((await post(bad)).status, 400);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await (await post(valid)).json(), { url: issue, first: true });
});

test('same-address whitelist requests return one issue even when requests are concurrent', async t => {
  const f = fixture(t);
  const results = await Promise.all([f.submit('whitelist'), f.submit('whitelist')]);
  for (const response of results) assert.deepEqual(await response.json(), { url: whitelistUrl });
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[0].search, /is:open/);
  const { title, body } = f.calls[1].body;
  assert.equal(f.calls[1].path, '/repos/' + whitelistRepo + '/issues');
  assert.equal(title, 'Validator whitelist request: ' + alice.address);
  assert.ok(body.includes('<!-- challenge-whitelist:' + alice.address + ' -->'));
  assert.ok(body.includes('0.2.7') && body.includes('2026-12-01T10:00:00.000Z'));
});

test('a whitelist request reuses a matching issue already opened through GitHub CLI', async t => {
  const f = fixture(t, { fetcher(path) {
    assert.equal(path, '/search/issues');
    return Response.json({ items: [{ html_url: whitelistUrl, body: 'Legacy issue\n\n<!-- challenge-whitelist:' + alice.address + ' -->' }] });
  } });
  assert.deepEqual(await (await f.submit('whitelist')).json(), { url: whitelistUrl });
  assert.equal(f.calls.length, 1);
});

test('public findings credit the first wallet and only comment once per later wallet', async t => {
  const f = fixture(t);
  const firstContact = 'first@example.test', laterContact = 'later@example.test';
  const first = await f.submit('finding', alice, { ...report, contact: firstContact });
  assert.deepEqual(await first.json(), { url: issue, first: true });
  assert.ok(f.calls[1].body.body.includes('<!-- msb-lab:' + report.fingerprint + ' -->'));
  for (const value of ['Reported by ' + alice.address, firstContact, report.evidence, report.repro.steps]) {
    assert.ok(f.calls[1].body.body.includes(value));
  }

  f.advance(1000);
  const results = await Promise.all([
    f.submit('finding', bob, { ...report, contact: laterContact }),
    f.submit('finding', bob, { ...report, contact: laterContact }),
    f.submit('finding', alice, report),
  ]);
  assert.deepEqual(await Promise.all(results.map(r => r.json())),
    [{ url: issue, first: false }, { url: issue, first: false }, { url: issue, first: true }]);
  assert.deepEqual(f.calls[2], {
    method: 'POST', path: '/repos/' + findingRepo + '/issues/22/comments', search: null,
    body: { body: 'Also reported by ' + bob.address + ' at 2026-12-01T10:00:01.000Z' },
  });
  assert.equal(f.calls.length, 3);

  assert.equal((await f.winners()).status, 401);
  assert.equal((await f.winners(githubToken)).status, 401);
  const winners = await f.winners(adminToken);
  assert.equal(winners.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await winners.json(), { findings: [{
    key: report.fingerprint,
    first: { address: alice.address, contact: firstContact, at: '2026-12-01T10:00:00.000Z', url: issue },
    later: [{ address: bob.address, contact: laterContact, at: '2026-12-01T10:00:01.000Z' }],
  }] });
});

test('security findings use a draft advisory and keep later credit in the ledger', async t => {
  const f = fixture(t);
  const security = { ...report, security: true };
  const results = await Promise.all([f.submit('finding', alice, security), f.submit('finding', bob, security)]);
  assert.deepEqual(await Promise.all(results.map(r => r.json())), [{ url: advisory, first: true }, { url: advisory, first: false }]);
  assert.deepEqual(await (await f.submit('finding', bob, security)).json(), { url: advisory, first: false });
  assert.equal((await f.submit('finding', bob, report)).status, 409);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, '/repos/' + findingRepo + '/security-advisories');
  assert.equal(f.calls[0].body.summary, report.title);
  assert.match(f.calls[0].body.description, /Reported by testtrac1/);
  assert.equal(f.calls[0].body.state, undefined);
  const { findings } = await (await f.winners(adminToken)).json();
  assert.equal(findings[0].first.url, advisory);
  assert.deepEqual(findings[0].later.map(row => row.address), [bob.address]);
});

test('wallet daily limits survive a restart and reset the next UTC day', async t => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) {
    if (i < 3) assert.equal((await f.submit('whitelist')).status, 200);
    assert.equal((await f.submit('finding', alice, report)).status, 200);
  }
  f.restart();
  for (const kind of ['whitelist', 'finding']) {
    const limited = await f.submit(kind, alice, kind === 'finding' ? report : {});
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get('content-type'), /^text\/plain/);
    assert.match(await limited.text(), /Daily submission limit/);
  }
  assert.equal((await f.submit('whitelist', bob)).status, 200);
  f.advance(86_400_000);
  assert.equal((await f.submit('whitelist')).status, 200);
  assert.equal((await f.submit('finding', alice, report)).status, 200);
});

test('challenge requests share the counter source limit and enforce body and field limits', async t => {
  const f = fixture(t, { requestsPerSourcePerHour: 2 });
  assert.equal((await f.request('ping', { body: { id: 'a'.repeat(32) } })).status, 204);
  assert.equal((await f.request('challenge/whitelist', { body: ' '.repeat(1025) })).status, 413);
  assert.equal((await f.submit('whitelist')).status, 429);
  assert.equal(f.calls.length, 0);
  const other = fixture(t);
  assert.equal((await other.request('challenge/finding', { body: ' '.repeat(256 * 1024 + 1) })).status, 413);
  assert.equal((await other.submit('finding', alice, { ...report, evidence: '€'.repeat(16_385) })).status, 400);
  assert.equal((await other.submit('finding', alice, { ...report, contact: 'x'.repeat(101) })).status, 400);
  assert.equal((await other.submit('finding', alice, { ...report, title: 'x'.repeat(201) })).status, 400);
  assert.equal((await other.submit('finding', alice, { ...report, fingerprint: 'A'.repeat(64) })).status, 400);
});

test('missing tokens disable their routes and keep the counter available', async t => {
  const f = fixture(t, { configured: false });
  for (const response of [await f.submit('whitelist'), await f.submit('finding', alice, report), await f.winners(adminToken)]) {
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'Submissions are not configured yet.' });
  }
  assert.equal((await f.request('count', { method: 'GET' })).status, 200);
  assert.equal(f.calls.length, 0);
  const noAdmin = fixture(t, { adminConfigured: false });
  assert.equal((await noAdmin.winners(adminToken)).status, 503);
  assert.equal((await noAdmin.submit('whitelist')).status, 200);
});

test('upstream failures and malformed responses never echo credentials or prevent a retry', async t => {
  const logs = [];
  for (const level of ['debug', 'log', 'info', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(args));
  let attempts = 0;
  const f = fixture(t, { fetcher(path) {
    if (path === '/search/issues') return Response.json({ items: [] });
    if (++attempts === 1) throw new Error(githubToken);
    if (attempts === 2) return Response.json({ error: githubToken }, { status: 403 });
    if (attempts === 3) return Response.json({ html_url: 'https://invalid.test/' + githubToken });
    return Response.json({ html_url: issue });
  } });
  for (let i = 0; i < 3; i++) {
    const response = await f.submit('finding', alice, report);
    assert.equal(response.status, 502);
    const body = await response.text();
    assert.ok(!body.includes(githubToken) && !body.includes(adminToken));
  }
  assert.deepEqual(await (await f.submit('finding', alice, report)).json(), { url: issue, first: true });
  assert.deepEqual(logs, []);
});

test('GitHub App credentials sign a JWT, cache the installation token and refresh it before expiry', async t => {
  const { generateKeyPairSync, verify: verifySignature } = await import('node:crypto');
  const { githubCredentials } = await import('../counter/challenge.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'challenge-app-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyFile = join(dir, 'app.pem');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  let time = Date.parse('2026-12-01T10:00:00.000Z');
  let minted = 0;
  const fetch = async (target, options) => {
    assert.equal(target, 'https://api.github.com/app/installations/42/access_tokens');
    assert.equal(options.method, 'POST');
    const [header, payload, signature] = options.headers.Authorization.slice('Bearer '.length).split('.');
    assert.ok(verifySignature('sha256', Buffer.from(header + '.' + payload), publicKey, Buffer.from(signature, 'base64url')));
    assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, '7');
    minted++;
    return Response.json({ token: 'installation-' + minted, expires_at: new Date(time + 3_600_000).toISOString() });
  };
  const credentials = githubCredentials({ appId: '7', installationId: '42', appKeyFile: keyFile, fetch, now: () => time });
  assert.deepEqual(await Promise.all([credentials(), credentials()]), ['installation-1', 'installation-1']);
  time += 54 * 60_000;
  assert.equal(await credentials(), 'installation-1');
  time += 2 * 60_000;
  assert.equal(await credentials(), 'installation-2');
  assert.equal(githubCredentials({ appId: '7', installationId: '42', appKeyFile: join(dir, 'missing.pem'), fetch }), undefined);
  assert.equal(githubCredentials({ fetch }), undefined);
});

test('relay accepts findings as long as the Challenge app allows (8,000 steps, 12,000 evidence) and refuses longer', async t => {
  const f = fixture(t);
  const long = { ...report, fingerprint: 'c'.repeat(64), security: true,
    repro: { mission: 'epochs', steps: 'Step ü '.repeat(1143).slice(0, 8000) }, evidence: 'Latency – 1.6 s ≥ p95 '.repeat(546).slice(0, 12_000) };
  const accepted = await f.submit('finding', alice, long);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).url, advisory);
  const tooLong = await f.submit('finding', bob, { ...long, fingerprint: 'd'.repeat(64), evidence: 'E'.repeat(16_385) });
  assert.equal(tooLong.status, 400);
});
