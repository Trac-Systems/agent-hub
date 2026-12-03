import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKeychain } from '../src/secrets/keychain.mjs';

async function smoke() {
  if (process.platform !== 'win32') return false;
  const home = await mkdtemp(join(tmpdir(), 'agent-hub-dpapi-smoke-'));
  try {
    const keychain = createKeychain({ paths: { home } });
    const id = 'windows-smoke';
    const env = 'SMOKE_VALUE';
    const value = randomUUID() + '\nWindows DPAPI 🐾';
    if (!(await keychain.available()).available) return false;
    await keychain.set(id, env, value);
    if (await keychain.get(id, env) !== value) return false;
    await keychain.set(id, env, value + '!');
    if (await keychain.get(id, env) !== value + '!') return false;
    await keychain.remove(id, env);
    return await keychain.get(id, env) === undefined;
  } finally { await rm(home, { recursive: true, force: true }); }
}

const passed = await smoke().catch(() => false);
console.log(passed ? 'PASS' : 'FAIL');
process.exitCode = passed ? 0 : 1;
