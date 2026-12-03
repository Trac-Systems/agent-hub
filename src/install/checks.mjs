import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { run, parseJsonOutput } from '../exec.mjs';
import { expandArgv, expandEnv, evaluateExpect, resolveVars } from '../manifest/expand.mjs';
import { appProxyEnvironment } from '../proxy-env.mjs';
import { containerCommand, containerVars } from '../runtime/container.mjs';
import { runtimePlaceholders } from '../runtime/placeholders.mjs';
import { canonicalPath } from './data-archive.mjs';
import { inside } from './tree.mjs';
import { npmEnvironment } from './npm.mjs';

export function releaseVars(manifest, { app, paths, node, data }) {
  if (data !== undefined && (typeof data !== 'string' || !isAbsolute(data))) throw new Error('Choose an absolute data folder path.');
  const vars = resolveVars(manifest, { app, ...runtimePlaceholders(manifest, app, node), home: homedir(),
    data: data ?? (!manifest.paths?.data ? join(paths.data, manifest.id) : undefined) });
  if (!isAbsolute(vars.data) || vars.data.includes('\0')) throw new Error('The manifest data folder must be an absolute path.');
  vars.data = resolve(vars.data);
  if (vars.data !== resolve(paths.data, manifest.id) &&
      (inside(resolve(paths.home), vars.data) || inside(vars.data, resolve(paths.home)))) {
    throw new Error('Choose a data folder outside the hub’s private files.');
  }
  if (manifest.paths?.config) {
    const resolved = resolve(vars.config);
    if (!isAbsolute(vars.config) || !inside(vars.data, resolved) || vars.config.includes('\0')) {
      throw new Error('The manifest config file must be inside the app data folder.');
    }
    vars.config = resolved;
  }
  return vars;
}

// A data folder that does not exist yet still has a canonical parent; fall back to the resolved
// spelling when a component cannot be canonicalized (for example it is a file, not a folder).
async function canonicalOrResolved(path) {
  try { return await canonicalPath(path); } catch { return resolve(path); }
}

/**
 * Rejects a data folder that overlaps the data folder of another installed app, in either direction:
 * equal to it, inside it, or containing it. `others` lists installed apps as { id, name, data }; the
 * app being installed is skipped so a reinstall or update keeps its own folder. Both sides are
 * canonicalized, so a symlink or a differently-spelled path to the same folder still collides.
 * Without this, an app could declare another app's data folder as its own and read that app's keys.
 */
export async function checkDataFolderCollision(manifest, vars, others = []) {
  const data = await canonicalOrResolved(vars.data);
  for (const other of others) {
    if (!other || other.id === manifest.id || typeof other.data !== 'string' || !other.data) continue;
    const otherData = await canonicalOrResolved(other.data);
    if (inside(data, otherData) || inside(otherData, data)) {
      throw new Error(`The data folder ${vars.data} overlaps the data folder of ${other.name ?? other.id} (${other.data}). ` +
        'Choose a data folder outside every installed app’s data folder.');
    }
  }
  return data;
}

export async function runInstallChecks(entry, vars, { execute = run, afterStart = false } = {}) {
  const { manifest } = entry;
  const container = manifest.runtime?.type === 'container';
  const commandVars = container ? containerVars(entry, vars) : vars;
  const health = manifest.run.health;
  for (const check of manifest.install?.checks ?? []) {
    // A check identical to the runtime health probe needs the app to be running.
    const running = container || !!(check.expect && health?.expect === check.expect && JSON.stringify(health.argv) === JSON.stringify(check.argv));
    if (running !== afterStart) continue;
    try {
      const argv = expandArgv(check.argv, commandVars);
      const env = expandEnv(check.env, commandVars);
      const prepared = container ? containerCommand(entry, { argv, env: { ...appProxyEnvironment(), ...env } }) :
        { argv, env: { ...npmEnvironment(vars.node, { app: true }), ...env } };
      const result = await execute(prepared.argv, {
        cwd: vars.app, env: prepared.env, timeoutMs: 60_000,
      });
      if (result.code !== 0 || result.timedOut ||
          (check.expect != null && !evaluateExpect(check.expect, parseJsonOutput(result.stdout)))) throw new Error();
    } catch {
      throw new Error('Install check failed: ' + check.label + '.');
    }
  }
}
