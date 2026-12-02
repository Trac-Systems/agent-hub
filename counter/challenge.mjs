import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const DAY = 86_400_000;
const maxAge = 600_000;
const whitelistRepo = 'Trac-Systems/trac-testnet-challenge';
const findingRepo = 'Trac-Systems/main_settlement_bus';
const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const ed25519Spki = Buffer.from('302a300506032b6570032100', 'hex');
const authFields = ['address', 'publicKey', 'signedAt', 'signature', 'version'];
const findingFields = [...authFields, 'fingerprint', 'title', 'repro', 'evidence', 'security', 'contact'];
// The Challenge app accepts reproduction steps up to 8,000 and evidence up to 12,000 characters (src/findings.mjs).
// The relay must accept at least that, or every detailed finding fails with "the relay could not file it".
// A GitHub issue or advisory description holds 65,536 characters, which covers both fields plus the template.
const MAX_STEPS = 16_384;
const MAX_EVIDENCE = 16_384;
// JSON escaping can grow non-ASCII text up to 6 bytes per character; leave room for both text fields and the envelope.
const MAX_FINDING_BODY = 256 * 1024;
const notConfigured = { error: 'Submissions are not configured yet.' };

function testnetAddress(publicKey) {
  const prefix = 'testtrac';
  const hrp = [...prefix].map(char => char.charCodeAt(0));
  const words = [];
  let buffer = 0, bits = 0;
  for (const byte of publicKey) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((buffer >>> bits) & 31);
    }
  }
  if (bits) words.push((buffer << (5 - bits)) & 31);

  let checksum = 1;
  for (const word of [...hrp.map(n => n >> 5), 0, ...hrp.map(n => n & 31), ...words, 0, 0, 0, 0, 0, 0]) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ word;
    for (const [i, generator] of generators.entries()) {
      if ((top >>> i) & 1) checksum ^= generator;
    }
  }
  checksum ^= 0x2bc830a3;
  for (let shift = 25; shift >= 0; shift -= 5) words.push((checksum >>> shift) & 31);
  return prefix + '1' + words.map(word => alphabet[word]).join('');
}

// Request objects are schema-checked before encoding. Sort the nested repro keys too.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

function hasOnly(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key));
}

function matching(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function text(value, max) {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0;
}

function validRequest(kind, body, time) {
  if (!hasOnly(body, kind === 'finding' ? findingFields : authFields)) return false;
  const { address, publicKey, signature, signedAt, version, ...finding } = body;
  if (!matching(address, /^testtrac1[a-z0-9]{58}$/) || !matching(publicKey, /^[a-f0-9]{64}$/) ||
      !matching(signature, /^[a-f0-9]{128}$/) || !matching(version, /^\d{1,4}\.\d{1,4}\.\d{1,6}$/) ||
      !matching(signedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)) return false;
  const signedTime = Date.parse(signedAt);
  if (!Number.isFinite(signedTime) || Math.abs(time - signedTime) > maxAge ||
      new Date(signedTime).toISOString() !== signedAt) return false;

  if (kind === 'finding') {
    const { fingerprint, title, repro, evidence, security, contact } = finding;
    if (!matching(fingerprint, /^[a-f0-9]{64}$/) || !text(title, 200) || /[\r\n]/.test(title) ||
        !hasOnly(repro, ['mission', 'steps']) || !text(repro.mission, 200) || !text(repro.steps, MAX_STEPS) ||
        !text(evidence, MAX_EVIDENCE) || typeof security !== 'boolean' ||
        (contact !== undefined && (typeof contact !== 'string' || contact.length > 100))) return false;
  }
  const bytes = Buffer.from(publicKey, 'hex');
  if (testnetAddress(bytes) !== address) return false;
  const key = createPublicKey({ key: Buffer.concat([ed25519Spki, bytes]), format: 'der', type: 'spki' });
  const message = 'trac-testnet-challenge/' + kind + '/v1\n' +
    canonical({ address, publicKey, signedAt, version, ...finding });
  return verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(signature, 'hex'));
}

function readToken(file) {
  try {
    return file ? readFileSync(file, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');

// GitHub credentials: a GitHub App (preferred; installation tokens last one hour and are refreshed here) or a fixed
// token file. Returns undefined when neither is configured. Key and token values never leave this function's closure.
export function githubCredentials({ tokenFile, appId, installationId, appKeyFile, fetch, now = Date.now }) {
  if (appId && installationId && appKeyFile) {
    if (!/^\d+$/.test(String(appId)) || !/^\d+$/.test(String(installationId))) return undefined;
    let key;
    try {
      key = createPrivateKey(readFileSync(appKeyFile, 'utf8'));
    } catch {
      return undefined;
    }
    let cached, refreshing;
    async function refresh(signal) {
      const seconds = Math.floor(now() / 1000);
      const unsigned = b64url({ alg: 'RS256', typ: 'JWT' }) + '.' +
        b64url({ iat: seconds - 60, exp: seconds + 540, iss: String(appId) });
      const jwt = unsigned + '.' + sign('sha256', Buffer.from(unsigned), key).toString('base64url');
      const response = await fetch('https://api.github.com/app/installations/' + installationId + '/access_tokens', {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + jwt, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'agenthub-counter' },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('GitHub App authorization failed.');
      }
      const { token, expires_at: expiresAt } = await response.json();
      const expires = Date.parse(expiresAt);
      if (typeof token !== 'string' || !token || !Number.isFinite(expires)) throw new Error('GitHub App authorization failed.');
      cached = { token, expires };
      return token;
    }
    return async signal => {
      // Refresh five minutes before expiry; concurrent requests share one refresh.
      if (cached && cached.expires - now() > 300_000) return cached.token;
      refreshing ??= refresh(signal).finally(() => { refreshing = undefined; });
      return refreshing;
    };
  }
  const token = readToken(tokenFile);
  return token ? async () => token : undefined;
}

function githubClient(credentials, fetch) {
  return async (path, signal, body) => {
    const token = await credentials(signal);
    const response = await fetch('https://api.github.com' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'agenthub-counter',
      },
      redirect: 'error',
      signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('GitHub request failed.');
    }
    return response.json();
  };
}

function issueNumber(url, repo) {
  const root = 'https://github.com/' + repo;
  if (typeof url === 'string' && url.startsWith(root)) return /^\/issues\/([1-9]\d*)$/.exec(url.slice(root.length))?.[1];
}

function checkedUrl(url, repo, security = false) {
  const prefix = 'https://github.com/' + repo;
  const valid = security
    ? typeof url === 'string' && url.startsWith(prefix) && /^\/security\/advisories\/GHSA-[a-z0-9]{4}(?:-[a-z0-9]{4}){2}$/.test(url.slice(prefix.length))
    : issueNumber(url, repo);
  if (!valid) throw new Error('GitHub returned an invalid URL.');
  return url;
}

function readJson(req, limit) {
  return new Promise(resolve => {
    let chunks = [], size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        chunks = [];
        resolve({ status: 413, error: 'Request body is too large.' });
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (size > limit) return;
      try {
        const bytes = Buffer.concat(chunks);
        resolve({ body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) });
      } catch {
        resolve({ status: 400, error: 'Bad JSON.' });
      }
    });
    req.on('error', () => resolve({ status: 400, error: 'Could not read the request.' }));
  });
}

// Render report inputs as text so they cannot create extra markers or mention GitHub accounts.
function reportText(value) {
  return value.replace(/\r\n?/g, '\n').split('\n').map(line => '    ' + line).join('\n');
}

function findingDescription(body, at) {
  return [
    'Trac Testnet Challenge ' + body.version,
    '## Reproduction', reportText('Mission: ' + body.repro.mission + '\n' + body.repro.steps),
    '## Evidence', reportText(body.evidence),
    reporter(body, at),
    '<!-- msb-lab:' + body.fingerprint + ' -->',
  ].join('\n\n');
}

function reporter({ address, contact }, at) {
  const credit = 'Reported by ' + address + ' at ' + at;
  const singleLine = contact?.replace(/[\r\n]+/g, ' ').trim();
  if (!singleLine) return credit;
  const delimiter = '`'.repeat(Math.max(0, ...(singleLine.match(/`+/g) ?? []).map(run => run.length)) + 1);
  return credit + ' (contact ' + delimiter + ' ' + singleLine + ' ' + delimiter + ')';
}

export function createChallengeStore(db, now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS challenge_submissions (
      kind TEXT NOT NULL, key TEXT NOT NULL, address TEXT NOT NULL, contact TEXT,
      at TEXT NOT NULL, url TEXT NOT NULL, first INTEGER NOT NULL,
      PRIMARY KEY (kind, key, address)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS challenge_first ON challenge_submissions (kind, key) WHERE first = 1;
    CREATE TABLE IF NOT EXISTS challenge_daily (
      kind TEXT NOT NULL, address TEXT NOT NULL, day INTEGER NOT NULL, requests INTEGER NOT NULL,
      PRIMARY KEY (kind, address, day)
    );
  `);
  const prior = db.prepare('SELECT url, first FROM challenge_submissions WHERE kind = ? AND key = ? AND address = ?');
  const first = db.prepare('SELECT url FROM challenge_submissions WHERE kind = ? AND key = ? AND first = 1');
  const save = db.prepare('INSERT INTO challenge_submissions (kind, key, address, contact, at, url, first) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const limits = db.prepare(`
    INSERT INTO challenge_daily (kind, address, day, requests) VALUES (?, ?, ?, 1)
    ON CONFLICT (kind, address, day) DO UPDATE SET requests = requests + 1 WHERE requests < ?
  `);
  const clearOld = db.prepare('DELETE FROM challenge_daily WHERE day < ?');
  const allFindings = db.prepare(`
    SELECT key, address, contact, at, url, first FROM challenge_submissions
    WHERE kind = 'finding' ORDER BY key, first DESC, at, rowid
  `);
  let limitDay;
  const pending = new Map();

  function exclusively(kind, key, work) {
    const id = kind + ':' + key;
    const run = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    pending.set(id, run);
    return run.finally(() => {
      if (pending.get(id) === run) pending.delete(id);
    });
  }

  return function createChallengeHandler({ fetch = globalThis.fetch,
    githubTokenFile = process.env.GITHUB_TOKEN_FILE, githubAppId = process.env.GITHUB_APP_ID,
    githubInstallationId = process.env.GITHUB_APP_INSTALLATION_ID, githubAppKeyFile = process.env.GITHUB_APP_KEY_FILE,
    adminTokenFile = process.env.CHALLENGE_ADMIN_TOKEN_FILE } = {}) {
    const credentials = githubCredentials({ tokenFile: githubTokenFile, appId: githubAppId, installationId: githubInstallationId,
      appKeyFile: githubAppKeyFile, fetch, now });
    const adminToken = readToken(adminTokenFile);
    const adminDigest = adminToken && digest('Bearer ' + adminToken);
    const github = credentials && githubClient(credentials, fetch);

    async function matchingIssue(repo, query, marker, signal) {
      const q = new URLSearchParams({ q: 'repo:' + repo + ' is:issue ' + query });
      const result = await github('/search/issues?' + q, signal);
      return result.items.find(item => typeof item.body === 'string' && item.body.split(/\r?\n/).includes(marker))?.html_url;
    }

    async function whitelist(body, at, signal) {
      const marker = '<!-- challenge-whitelist:' + body.address + ' -->';
      const existing = await matchingIssue(whitelistRepo, 'is:open ' + body.address + ' in:body', marker, signal);
      if (existing) return checkedUrl(existing, whitelistRepo);
      const result = await github('/repos/' + whitelistRepo + '/issues', signal, {
        title: 'Validator whitelist request: ' + body.address,
        body: ['Please whitelist this Challenge wallet on the public MSB testnet.',
          'Address: `' + body.address + '`', 'Trac Testnet Challenge ' + body.version,
          'Requested at ' + at + '.', 'Close this issue after whitelisting.', marker].join('\n\n'),
      });
      return checkedUrl(result.html_url, whitelistRepo);
    }

    async function finding(body, at, existing, signal) {
      const repoPath = '/repos/' + findingRepo;
      if (existing && body.security) return existing;
      if (body.security) {
        const result = await github(repoPath + '/security-advisories', signal, {
          summary: body.title, description: findingDescription(body, at),
          vulnerabilities: [{ package: { ecosystem: 'npm', name: 'trac-msb' }, vulnerable_version_range: null }],
        });
        return checkedUrl(result.html_url, findingRepo, true);
      }

      const marker = '<!-- msb-lab:' + body.fingerprint + ' -->';
      const url = existing ?? await matchingIssue(findingRepo, body.fingerprint + ' in:body', marker, signal);
      if (url) {
        const number = issueNumber(url, findingRepo);
        if (!number) throw new Error('GitHub returned an invalid issue URL.');
        const credit = existing ? 'Also reported by ' + body.address + ' at ' + at : reporter(body, at);
        await github(repoPath + '/issues/' + number + '/comments', signal, { body: credit });
        return url;
      }
      const result = await github(repoPath + '/issues', signal, { title: body.title, body: findingDescription(body, at) });
      return checkedUrl(result.html_url, findingRepo);
    }

    return async function handleChallenge(req, send, kind, allowSource) {
      if (!github) {
        req.resume();
        return send(503, notConfigured);
      }
      if (!allowSource()) {
        req.resume();
        return send(429, 'Too many requests from this source.');
      }
      if (kind === 'winners') {
        if (!adminDigest) return send(503, notConfigured);
        if (!timingSafeEqual(adminDigest, digest(req.headers.authorization ?? ''))) {
          return send(401, { error: 'Unauthorized.' });
        }
        const findings = new Map();
        for (const { key, first, url, ...reporter } of allFindings.iterate()) {
          if (first) findings.set(key, { key, first: { ...reporter, url }, later: [] });
          else findings.get(key).later.push(reporter);
        }
        return send(200, { findings: [...findings.values()] });
      }
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
        req.resume();
        return send(415, { error: 'JSON only.' });
      }
      const { body, status, error } = await readJson(req, kind === 'whitelist' ? 1024 : MAX_FINDING_BODY);
      if (status) return send(status, { error });
      const time = now();
      if (!validRequest(kind, body, time)) return send(400, { error: 'Invalid or expired submission.' });
      const { address, contact } = body;
      const day = Math.floor(time / DAY);
      if (day !== limitDay) {
        clearOld.run(day);
        limitDay = day;
      }
      if (!limits.run(kind, address, day, kind === 'whitelist' ? 3 : 10).changes) {
        return send(429, 'Daily submission limit reached.');
      }

      const key = kind === 'whitelist' ? address : body.fingerprint;
      const at = new Date(time).toISOString();
      return exclusively(kind, key, async () => {
        const existing = first.get(kind, key)?.url;
        const isPublicIssue = Boolean(existing && issueNumber(existing, findingRepo));
        if (existing && kind === 'finding' && body.security === isPublicIssue) {
          return send(409, { error: 'This finding was submitted with a different visibility.' });
        }
        const duplicate = prior.get(kind, key, address);
        if (duplicate) {
          return send(200, kind === 'whitelist' ? { url: duplicate.url } : { url: duplicate.url, first: Boolean(duplicate.first) });
        }

        const signal = AbortSignal.timeout(15_000);
        let url;
        try {
          url = kind === 'whitelist' ? await whitelist(body, at, signal) : await finding(body, at, existing, signal);
        } catch {
          return send(502, { error: 'GitHub could not accept the submission.' });
        }
        save.run(kind, key, address, contact || null, at, url, Number(!existing));
        return send(200, kind === 'whitelist' ? { url } : { url, first: !existing });
      });
    };
  };
}
