// Anonymous install counter. Once a day the hub sends a random install ID and its version, nothing else; the page shows
// how many hubs exist. The ID is made here and lives only in counter.json in the hub folder. Turn it off in Settings
// (or AGENT_HUB_COUNTER=off). Reading the total sends no ID.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './state.mjs';

export const COUNTER_URL = 'https://openmayhem.ai/agenthub/v1';
const DAY = 86_400_000;
const COUNT_EVERY = 6 * 3_600_000;

export function counterDisabledByEnv(env = process.env) {
  return env.AGENT_HUB_COUNTER === 'off' || Boolean(env.NODE_TEST_CONTEXT);
}

export function createInstallCounter({ paths, version, fetch = globalThis.fetch, now = Date.now, log = () => {},
  url = process.env.AGENT_HUB_COUNTER_URL || COUNTER_URL, disabled = counterDisabledByEnv(), changed = () => {} }) {
  const file = join(paths.home, 'counter.json');
  let total, timer, stopped = false;

  function settings() {
    const saved = readJson(file, null);
    if (saved && /^[0-9a-f]{32}$/.test(saved.id)) return { enabled: saved.enabled !== false, id: saved.id, pingedAt: saved.pingedAt ?? 0 };
    const fresh = { enabled: true, id: randomBytes(16).toString('hex'), pingedAt: 0 };
    writeJsonAtomic(file, fresh);
    return fresh;
  }

  async function call(path, body) {
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
    });
    const text = (await response.text()).slice(0, 4096);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return text ? JSON.parse(text) : null;
  }

  async function ping() {
    const current = settings();
    if (!current.enabled || now() - current.pingedAt < DAY - 60_000) return false;
    await call('/ping', { id: current.id, version });
    writeJsonAtomic(file, { ...current, pingedAt: now() });
    return true;
  }

  async function refresh() {
    const data = await call('/count');
    if (Number.isSafeInteger(data?.installs) && data.installs >= 0) {
      const next = { installs: data.installs, ...(Number.isSafeInteger(data.active7d) && { active7d: data.active7d }) };
      const differs = JSON.stringify(next) !== JSON.stringify(total);
      total = next;
      if (differs) changed();
    }
  }

  async function tick() {
    if (stopped) return;
    await ping().catch(() => {});
    await refresh().catch(() => {});
  }

  return {
    start() {
      if (disabled || timer) return;
      const first = setTimeout(() => void tick(), 20_000);
      first.unref?.();
      timer = setInterval(() => void tick(), COUNT_EVERY);
      timer.unref?.();
      this.cancel = () => clearTimeout(first);
    },
    stop() { stopped = true; clearInterval(timer); this.cancel?.(); },
    count: () => total,
    enabled: () => !disabled && settings().enabled,
    available: () => !disabled,
    setEnabled(enabled) {
      const current = settings();
      writeJsonAtomic(file, { ...current, enabled: Boolean(enabled) });
      log(enabled ? 'Install counter turned on.' : 'Install counter turned off.');
    },
    ping, refresh,
  };
}
