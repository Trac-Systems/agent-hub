import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { run, parseJsonOutput } from '../exec.mjs';
import { expandArgv, expandEnv, evaluateExpect, resolveVars } from '../manifest/expand.mjs';
import { appProxyEnvironment } from '../proxy-env.mjs';
import { containerCommand, containerVars } from '../runtime/container.mjs';
import { runtimePlaceholders } from '../runtime/placeholders.mjs';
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
