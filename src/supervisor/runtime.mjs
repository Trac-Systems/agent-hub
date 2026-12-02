import { homedir } from 'node:os';
import { expandArgv, expandEnv, resolveVars } from '../manifest/expand.mjs';
import { appProxyEnvironment, proxyCredentials } from '../proxy-env.mjs';
import { containerCommand, containerVars } from '../runtime/container.mjs';
import { runtimePlaceholders } from '../runtime/placeholders.mjs';
import { appSecrets } from '../secrets/keychain.mjs';

export function runtimeVars({ manifest, app, data }) {
  return resolveVars(manifest, { app, data, home: homedir(), ...runtimePlaceholders(manifest, app) });
}

export async function prepareCommand(entry, command, {
  keychain, redactor, baseEnv = {}, requireSecrets, containerStart = false, interactive = false,
},
  vars = runtimeVars(entry)) {
  const secrets = await appSecrets(entry.manifest, keychain, { required: requireSecrets });
  redactor.add(secrets);
  const container = entry.manifest.runtime?.type === 'container';
  const commandVars = container ? containerVars(entry, vars) : vars;
  const env = { ...baseEnv, ...appProxyEnvironment(), ...expandEnv(command.env, commandVars) };
  for (const { env: name } of entry.manifest.secrets ?? []) delete env[name];
  const childEnv = { ...env, ...secrets };
  redactor.add(proxyCredentials(childEnv));
  const argv = expandArgv(command.argv ?? [], commandVars);
  if (container && !containerStart) {
    return { ...containerCommand(entry, { argv, env }, interactive), cwd: vars.app };
  }
  return { argv, cwd: vars.app, env: childEnv };
}
