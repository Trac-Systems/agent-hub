import { createHash } from 'node:crypto';
import { run } from '../exec.mjs';
import { hubPaths } from '../paths.mjs';

const MAC = '/usr/bin/security';
const LINUX = 'secret-tool';
const MAC_MISSING = 44;
const NO_SECRET_SERVICE = [
  /cannot autolaunch d-bus/i,
  /org\.freedesktop\.secrets[^\r\n]*(?:was not provided|not available)/i,
  /could not connect: (?:no such file or directory|connection refused)/i,
  /(?:cannot|failed to) connect to (?:the )?(?:d-bus|session bus)/i,
];

export function checkSecretNames(id, env) {
  if (!/^[a-z0-9-]{2,40}$/.test(id) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) {
    throw new Error('Enter an app ID and an environment variable name.');
  }
}

export function createKeychain({ paths = hubPaths(), platform = process.platform, execute = run } = {}) {
  const service = 'agent-hub-' + createHash('sha256').update(paths.home).digest('hex').slice(0, 24);
  const supported = platform === 'darwin' || platform === 'linux';
  const unavailable = platform === 'win32'
    ? 'AgentHub does not support Windows secret storage yet.'
    : platform === 'linux' ? 'The Linux system keychain is unavailable. It needs secret-tool and a running Secret Service.'
      : 'AgentHub could not use your system keychain.';

  function identifiers(id, env) {
    checkSecretNames(id, env);
    if (!supported) throw new Error(unavailable);
    return platform === 'darwin'
      ? ['-s', service, '-a', id + ':' + env]
      : ['service', service, 'app', id, 'env', env];
  }

  function missing(result) {
    return platform === 'darwin'
      ? result.code === MAC_MISSING
      : result.code === 1 && !result.stderr.trim();
  }

  function noSecretService(result) {
    return platform === 'linux' && (result.error?.code === 'ENOENT' || (result.code !== 0 &&
      NO_SECRET_SERVICE.some(pattern => pattern.test(result.stderr))));
  }

  async function get(id, env, { required = false } = {}) {
    // Without system secret storage nothing can be stored, so every secret reads as not set. Optional secrets then
    // stay unset and the app starts; a required one still asks for agent-hub secret set, which explains the limit.
    if (!supported) { checkSecretNames(id, env); return undefined; }
    const args = identifiers(id, env);
    const argv = platform === 'darwin'
      ? [MAC, 'find-generic-password', ...args, '-w']
      : [LINUX, 'lookup', ...args];
    const result = await execute(argv);
    if (missing(result) || (!required && noSecretService(result))) return undefined;
    if (result.code !== 0 || result.truncated) throw new Error(unavailable);
    return Buffer.from(result.stdout.trim(), 'base64').toString('utf8');
  }

  async function set(id, env, value) {
    const args = identifiers(id, env);
    if (!value || value.includes('\0')) throw new Error('Enter a non-empty value for the secret.');
    const encoded = Buffer.from(value, 'utf8').toString('base64');
    let result;
    if (platform === 'darwin') {
      // security's interactive mode accepts commands through stdin without exposing them in argv.
      const hex = Buffer.from(encoded).toString('hex');
      const input = ['add-generic-password', '-U', ...args, '-X', hex].join(' ') + '\n';
      if (input.length >= 4095) throw new Error('This secret is too long for the macOS keychain command.');
      result = await execute([MAC, '-i'], { input });
    } else {
      result = await execute([LINUX, 'store', '--label=AgentHub ' + id + ' ' + env, ...args], { input: encoded });
    }
    if (result.code !== 0) throw new Error(unavailable);
  }

  async function remove(id, env) {
    const args = identifiers(id, env);
    const argv = platform === 'darwin'
      ? [MAC, 'delete-generic-password', ...args]
      : [LINUX, 'clear', ...args];
    const result = await execute(argv);
    if (result.code !== 0 && !missing(result) && !noSecretService(result)) throw new Error(unavailable);
  }

  async function available() {
    if (!supported) return { available: false, message: unavailable };
    const result = platform === 'darwin'
      ? await execute([MAC, 'default-keychain'], { timeoutMs: 3000 })
      : await execute([LINUX, 'lookup', 'service', service, 'probe', 'availability'], { timeoutMs: 3000 });
    return result.code === 0 || (platform === 'linux' && missing(result))
      ? { available: true }
      : { available: false, message: unavailable };
  }

  return { get, set, remove, available };
}

/** Required secrets an app declares that are not in the keychain yet, as [{ env, label }]. */
export async function missingSecrets(manifest, keychain, { requireKeychain = false } = {}) {
  const missing = [];
  for (const { env, label, required } of manifest?.secrets ?? []) {
    if (!required) continue;
    const lookup = keychain.get(manifest.id, env, { required: requireKeychain });
    const value = await (requireKeychain ? lookup : lookup.catch(() => undefined));
    if (value === undefined) missing.push({ env, label: label ?? env });
  }
  return missing;
}

export function missingSecretsMessage(manifest, missing) {
  const commands = missing.map(({ env }) => `agent-hub secret set ${manifest.id} ${env}`).join(' and ');
  return `Set ${missing.map(({ label }) => label).join(' and ')} for ${manifest.name} first: run ${commands} in your terminal, then confirm again.`;
}

export async function appSecrets(manifest, keychain, { required = true } = {}) {
  const entries = [];
  for (const { env, required: requiredByApp } of manifest.secrets ?? []) {
    const needed = required && requiredByApp;
    const value = await keychain.get(manifest.id, env, { required: needed });
    if (value === undefined && needed) {
      throw new Error(`Set ${env} for ${manifest.name} with agent-hub secret set ${manifest.id} ${env}.`);
    }
    if (value !== undefined) entries.push([env, value]);
  }
  return Object.fromEntries(entries);
}
