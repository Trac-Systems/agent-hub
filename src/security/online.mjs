import { request, jsonResponse } from '../sources/http.mjs';

const HOUR = 60 * 60 * 1000;
const BATCH = 500;

function cvss3(vector) {
  if (!/^CVSS:3\.[01]\//.test(vector)) return undefined;
  const metrics = Object.fromEntries(vector.split('/').slice(1).map(metric => metric.split(':')));
  const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[metrics.AV];
  const AC = { L: 0.77, H: 0.44 }[metrics.AC];
  const changed = metrics.S === 'C';
  const PR = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[metrics.PR];
  const UI = { N: 0.85, R: 0.62 }[metrics.UI];
  const impactWeight = { N: 0, L: 0.22, H: 0.56 };
  const iss = 1 - ['C', 'I', 'A'].reduce((result, field) => result * (1 - impactWeight[metrics[field]]), 1);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (![AV, AC, PR, UI, impact].every(Number.isFinite)) return undefined;
  if (impact <= 0) return 0;
  return Math.ceil(Math.min(10, (changed ? 1.08 : 1) * (impact + 8.22 * AV * AC * PR * UI)) * 10) / 10;
}

function severity(advisory) {
  const labels = [advisory.database_specific?.severity, advisory.ecosystem_specific?.severity];
  const scores = (advisory.severity ?? []).map(({ score }) => {
    if (typeof score === 'number' || (typeof score === 'string' && /^\d+(?:\.\d+)?$/.test(score))) return Number(score);
    return typeof score === 'string' ? cvss3(score) : undefined;
  }).filter(Number.isFinite);
  if (labels.some(label => /^(?:high|critical|important|severe)$/i.test(label)) || scores.some(score => score >= 7)) return 'high';
  if (labels.some(label => /^(?:moderate|medium|low)$/i.test(label)) || scores.length) return 'lower';
  return 'unknown';
}

async function parallel(items, workers, job, deadline) {
  let cursor = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(items.length, workers) }, async () => {
    while (cursor < items.length) {
      if (Date.now() >= deadline) { failed = true; return; }
      const item = items[cursor++];
      try { await job(item, Math.max(1, Math.min(4000, deadline - Date.now()))); }
      catch { failed = true; }
    }
  }));
  return failed;
}

export async function scanOnline(entries, { fetch, now, add, npmDates = true }) {
  const byVersion = new Map();
  for (const pkg of entries) {
    const ecosystem = pkg.ecosystem ?? 'npm';
    if (typeof pkg.version === 'string' && typeof pkg.name === 'string' && /^[a-z0-9@/~_.-]+$/i.test(pkg.name)) {
      byVersion.set(ecosystem + ':' + pkg.name + '@' + pkg.version, { ...pkg, ecosystem });
    }
  }
  const packages = [...byVersion.values()];
  const byName = Map.groupBy(npmDates ? packages.filter(pkg => pkg.ecosystem === 'npm') : [], pkg => pkg.name);
  const batches = [];
  for (let i = 0; i < packages.length; i += BATCH) batches.push(packages.slice(i, i + BATCH));
  const deadline = Date.now() + 30_000; // large apps (1000+ packages) need more than 10 s for npm publication dates
  const date = Number(new Date(now()));
  const osv = parallel(batches, 2, async (batch, timeoutMs) => {
    const queries = batch.map(({ name, version, ecosystem }) => ({ package: { ecosystem, name }, version }));
    const data = await jsonResponse(await request(fetch, 'https://api.osv.dev/v1/querybatch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ queries }), timeoutMs,
    }));
    if (!Array.isArray(data.results) || data.results.length !== batch.length) throw new Error('Incomplete OSV response.');
    const lookups = new Map();
    for (const [i, result] of data.results.entries()) {
      for (const entry of result.vulns ?? []) {
        if (typeof entry.id !== 'string') continue;
        if ([entry.id, ...(entry.aliases ?? [])].some(id => id.startsWith('MAL-'))) {
          add('SEC-OSV-MALWARE', batch[i].lockfile, 1, batch[i].name + ' ' + entry.id);
        } else if (entry.severity || entry.database_specific || entry.ecosystem_specific) {
          const level = severity(entry);
          if (level !== 'lower') add(level === 'high' ? 'SEC-OSV-HIGH' : 'SEC-OSV-UNSCORED', batch[i].lockfile, 1, batch[i].name + ' ' + entry.id);
        } else {
          if (!lookups.has(entry.id)) lookups.set(entry.id, []);
          lookups.get(entry.id).push(batch[i]);
        }
      }
    }
    const incomplete = await parallel([...lookups], 4, async ([id, affected], wait) => {
      try {
        const advisory = await jsonResponse(await request(fetch, 'https://api.osv.dev/v1/vulns/' + encodeURIComponent(id), { timeoutMs: wait }));
        if (advisory.withdrawn) return;
        const malware = [id, ...(advisory.aliases ?? [])].some(alias => alias.startsWith('MAL-'));
        const level = severity(advisory);
        if (!malware && level === 'lower') return;
        for (const pkg of affected) {
          add(malware ? 'SEC-OSV-MALWARE' : level === 'high' ? 'SEC-OSV-HIGH' : 'SEC-OSV-UNSCORED',
            pkg.lockfile, 1, pkg.name + ' ' + id);
        }
      } catch (error) {
        for (const pkg of affected) add('SEC-OSV-UNSCORED', pkg.lockfile, 1, pkg.name + ' ' + id);
        throw error;
      }
    }, deadline);
    if (incomplete) throw new Error('Some OSV advisories could not be scored.');
  }, deadline);
  // Large packages (TypeScript, @solana/web3.js, @types/node) have npm records above the download limit.
  // For those, read each version's publication date from deps.dev, which answers per version in a few hundred bytes.
  const depsDev = async (name, version, timeoutMs) => {
    const url = 'https://api.deps.dev/v3/systems/npm/packages/' + encodeURIComponent(name) + '/versions/' + encodeURIComponent(version);
    const { publishedAt } = await jsonResponse(await request(fetch, url, { headers: { accept: 'application/json' }, timeoutMs }), 64 * 1024);
    return publishedAt;
  };
  const npm = parallel([...byName], 12, async ([name, versions], timeoutMs) => {
    const url = 'https://registry.npmjs.org/' + encodeURIComponent(name);
    let time;
    try {
      const data = await jsonResponse(await request(fetch, url, { headers: { accept: 'application/json' }, timeoutMs }));
      if (!data.time || typeof data.time !== 'object') throw new Error('Missing publication dates.');
      time = data.time;
    } catch (error) {
      if (!/size limit/.test(error.message)) throw error;
      time = Object.fromEntries(await Promise.all(versions.map(async pkg => [pkg.version, await depsDev(name, pkg.version, timeoutMs)])));
    }
    for (const pkg of versions) {
      const age = date - Date.parse(time[pkg.version]);
      if (!Number.isFinite(age)) throw new Error('Missing publication date.');
      if (age >= 0 && age < 72 * HOUR) add('SEC-NPM-RECENT', pkg.lockfile, 1, name + '@' + pkg.version);
    }
  }, deadline);
  const [osvFailed, npmFailed] = await Promise.all([osv, npm]);
  if (osvFailed) add('SEC-SCAN-UNAVAILABLE', npmDates ? 'package-lock.json' : packages[0]?.lockfile ?? 'agenthub.json', 1, 'OSV vulnerability data');
  if (npmFailed) add('SEC-SCAN-UNAVAILABLE', 'package-lock.json', 1, 'npm publication dates');
}
