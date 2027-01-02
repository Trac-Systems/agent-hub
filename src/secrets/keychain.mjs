import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { run } from '../exec.mjs';
import { hubPaths } from '../paths.mjs';
import { reservedSecretEnv } from '../proxy-env.mjs';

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

function windowsKeychain(paths, service, execute) {
  const unavailable = 'AgentHub could not use your system keychain.';
  const status = { backend: 'Windows DPAPI' };

  function secretFile(id, env) {
    checkSecretNames(id, env);
    // Keep distinct names on case-insensitive drives and avoid Windows device names.
    const name = createHash('sha256').update(String(env)).digest('hex') + '.dpapi';
    return join(paths.home, 'secrets', service, 'app-' + id, name);
  }

  async function dpapi(script, input, timeoutMs) {
    const command = Buffer.from(`
      $ErrorActionPreference = 'Stop'
      try {
        Add-Type -AssemblyName System.Security
        $entropy = [Text.Encoding]::UTF8.GetBytes('${service}')
        $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
        ${script}
      } catch { exit 1 }
    `, 'utf16le').toString('base64');
    const result = await execute(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
      { input, timeoutMs });
    if (result.code !== 0 || result.timedOut || result.truncated) throw new Error(unavailable);
    return result.stdout.trim();
  }

  return {
    async get(id, env) {
      const file = secretFile(id, env);
      let encrypted;
      try { encrypted = await readFile(file); }
      catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw new Error(unavailable);
      }
      try {
        const encoded = await dpapi(`
          $encrypted = [Convert]::FromBase64String([Console]::In.ReadLine())
          $value = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $entropy, $scope)
          [Console]::WriteLine([Convert]::ToBase64String($value))
        `, encrypted.toString('base64') + '\n');
        const bytes = Buffer.from(encoded, 'base64');
        if (!bytes.length || bytes.toString('base64') !== encoded) throw new Error(unavailable);
        return bytes.toString('utf8');
      } catch { throw new Error(unavailable); }
    },
    async set(id, env, value) {
      const file = secretFile(id, env);
      if (!value || value.includes('\0')) throw new Error('Enter a non-empty value for the secret.');
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        try {
          await dpapi(`
            $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
            $value = [Convert]::FromBase64String([Console]::In.ReadLine())
            $encrypted = [Security.Cryptography.ProtectedData]::Protect($value, $entropy, $scope)
            $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
            $acl = [Security.AccessControl.FileSecurity]::new()
            $acl.SetOwner($user)
            $acl.SetAccessRuleProtection($true, $false)
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
            $file = [IO.FileStream]::new($path, 'CreateNew', 'FullControl', 'None', 4096, 'None', $acl)
            try { $file.Write($encrypted, 0, $encrypted.Length); $file.Flush($true) }
            finally { $file.Dispose() }
          `, Buffer.from(temporary).toString('base64') + '\n' + Buffer.from(value).toString('base64') + '\n');
          await rename(temporary, file);
        } finally { await rm(temporary, { force: true }); }
      } catch { throw new Error(unavailable); }
    },
    async remove(id, env) {
      const file = secretFile(id, env);
      try { await rm(file, { force: true }); }
      catch { throw new Error(unavailable); }
    },
    async available() {
      try {
        await dpapi(`
          $sample = [byte[]]@(42)
          $encrypted = [Security.Cryptography.ProtectedData]::Protect($sample, $entropy, $scope)
          $result = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $entropy, $scope)
          if ($result.Length -ne 1 -or $result[0] -ne $sample[0]) { exit 1 }
        `, '', 3000);
        return { available: true, ...status };
      } catch { return { available: false, ...status, message: unavailable }; }
    },
  };
}

export function createKeychain({ paths = hubPaths(), platform = process.platform, execute = run } = {}) {
  const service = 'agent-hub-' + createHash('sha256').update(paths.home).digest('hex').slice(0, 24);
  if (platform === 'win32') return windowsKeychain(paths, service, execute);
  const supported = platform === 'darwin' || platform === 'linux';
  const unavailable = platform === 'linux' ? 'The Linux system keychain is unavailable. It needs secret-tool and a running Secret Service.'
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
// Installed manifests may predate the reserved-name check. Validate the
// entire list before fetching even the first value from the keychain.
function checkedSecrets(manifest) {
  const secrets = manifest?.secrets ?? [];
  for (const { env } of secrets) {
    if (reservedSecretEnv(env)) throw new Error(`Secret name ${env} is reserved by the hub.`);
  }
  return secrets;
}

export async function missingSecrets(manifest, keychain, { requireKeychain = false } = {}) {
  const missing = [];
  for (const { env, label, required } of checkedSecrets(manifest)) {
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
  for (const { env, required: requiredByApp } of checkedSecrets(manifest)) {
    const needed = required && requiredByApp;
    const value = await keychain.get(manifest.id, env, { required: needed });
    if (value === undefined && needed) {
      throw new Error(`Set ${env} for ${manifest.name} with agent-hub secret set ${manifest.id} ${env}.`);
    }
    if (value !== undefined) entries.push([env, value]);
  }
  return Object.fromEntries(entries);
}
