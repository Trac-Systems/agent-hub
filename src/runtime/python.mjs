import { lstat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { npmEnvironment } from '../install/npm.mjs';
import { matchesPython } from '../manifest/python-range.mjs';
import { readLockText, requirementsPackages, uvPackages } from '../security/runtime-locks.mjs';

const VENV = '.agenthub-venv';

export function venvPython(app, platform = process.platform) {
  return platform === 'win32' ? join(app, VENV, 'Scripts', 'python.exe') : join(app, VENV, 'bin', 'python');
}

async function exists(path) {
  try { return await lstat(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function planPython(app, manifest, { execute, findTool, pythonCandidates }) {
  if (await exists(join(app, VENV))) throw new Error('The Python release already contains the reserved virtual environment folder.');
  const lockfile = manifest.runtime.lockfile ?? (await exists(join(app, 'uv.lock')) ? 'uv.lock' : 'requirements.txt');
  if (!await exists(join(app, lockfile))) throw new Error(`The Python release needs a ${lockfile} lockfile.`);
  const lock = readLockText(app, lockfile);
  const env = npmEnvironment();
  let uv;
  if (lockfile === 'uv.lock') {
    uvPackages(lock, lockfile, { installing: true });
    if (!await exists(join(app, 'pyproject.toml'))) throw new Error('uv.lock requires a root pyproject.toml.');
    uv = findTool('uv');
    if (!uv) throw new Error('This Python app requires uv to install its uv.lock.');
  } else {
    requirementsPackages(lock, lockfile, { requireHashes: true });
  }
  for (const candidate of pythonCandidates()) {
    const result = await execute([candidate, '-I', '--version'], { env, timeoutMs: 3000, maxBytes: 4096 });
    const version = /^Python (\d+\.\d+\.\d+)\s*$/.exec(result.stdout || result.stderr)?.[1];
    if (result.code === 0 && !result.timedOut && version && matchesPython(version, manifest.runtime.python)) {
      return { lockfile, interpreter: candidate, ...(uv && { uv }) };
    }
  }
  throw new Error(`${manifest.name} needs Python ${manifest.runtime.python}. Install a matching Python and try again.`);
}

export async function installPython(app, { lockfile, interpreter, uv }, execute) {
  const env = npmEnvironment();
  const venv = join(app, VENV);
  const options = { cwd: app, env, timeoutMs: 240_000 };
  async function executeInstall(argv, options, message) {
    const result = await execute(argv, options);
    if (result.code !== 0 || result.timedOut) throw new Error(message);
  }
  if (uv) {
    await executeInstall([uv, 'sync', '--frozen', '--no-install-workspace', '--no-build', '--no-config', '--no-cache',
      '--no-managed-python', '--no-python-downloads', '--python', interpreter], {
      ...options, env: { ...env, UV_PROJECT_ENVIRONMENT: venv },
    }, 'Could not sync the Python environment from uv.lock.');
  } else {
    await executeInstall([interpreter, '-I', '-m', 'venv', venv], options, 'Could not create the Python virtual environment.');
    await executeInstall([venvPython(app), '-I', '-m', 'pip', '--isolated', '--disable-pip-version-check',
      '--no-input', 'install', '--require-hashes', '--no-deps', '--only-binary=:all:', '--no-cache-dir', '-r', join(app, lockfile)], {
      ...options, env: { ...env, PIP_CONFIG_FILE: devNull },
    }, 'Could not install the Python dependencies from requirements.txt.');
  }
  if (!await exists(venvPython(app))) throw new Error('The Python virtual environment has no interpreter.');
}
