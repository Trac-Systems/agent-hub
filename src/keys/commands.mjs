import { relative, sep } from 'node:path';
import { parseJsonOutput } from '../exec.mjs';
import { npmEnvironment } from '../install/npm.mjs';
import { expandArgv } from '../manifest/expand.mjs';
import { proxyCredentials } from '../proxy-env.mjs';
import { containerKeyCommand, containerVars } from '../runtime/container.mjs';
import { appSecrets } from '../secrets/keychain.mjs';
import { hidePrivateLinks } from '../secrets/public-data.mjs';
import { runtimeVars } from '../supervisor/runtime.mjs';
import { KeysError } from './error.mjs';

const hookError = name => new KeysError('The app’s key ' + name + ' command failed.');

export function publicFields(value) {
  const fields = {};
  for (const name of ['address', 'publicKey', 'note']) {
    const field = value?.[name];
    if (typeof field === 'string' && field.length <= 1024 && !/[\x00-\x1f\x7f]/.test(field)) {
      fields[name] = hidePrivateLinks(field);
    }
  }
  return fields;
}

export async function keyCommand(execute, entry, key, name, { data, keyFile, paths, keychain, redactor }) {
  try {
    const vars = runtimeVars({ ...entry, data });
    const container = entry.manifest.runtime?.type === 'container';
    const commandVars = container ? containerVars(entry, vars) : vars;
    if (keyFile) commandVars.keyFile = container
      ? commandVars.data + '/' + relative(data, keyFile).split(sep).join('/') : keyFile;
    const argv = expandArgv(key[name].argv, commandVars);
    const secrets = keychain ? await appSecrets(entry.manifest, keychain, { required: false }) : {};
    redactor?.add(secrets);
    const prepared = container ? await containerKeyCommand(entry, paths, data, argv, secrets, execute)
      : { argv, env: { ...npmEnvironment(vars.node, { app: true }), ...secrets } };
    redactor?.add(proxyCredentials(prepared.env));
    const result = await execute(prepared.argv, { cwd: entry.app, env: prepared.env, timeoutMs: 4000, maxBytes: 8192 });
    if (result.code !== 0 || result.timedOut || result.truncated) throw new KeysError();
    const output = parseJsonOutput(result.stdout);
    if (!output || typeof output !== 'object' || Array.isArray(output)) throw new KeysError();
    if (name === 'reveal') {
      if (typeof output.value !== 'string' || !output.value || output.value.length > 4096) throw new KeysError();
      return { value: output.value };
    }
    if (output.ok === false || output.valid === false) throw new KeysError();
    const fields = publicFields(redactor ? redactor.json(output) : output);
    if (name === 'public' && key.shareable && (!fields.publicKey?.trim() || fields.publicKey !== output.publicKey)) {
      delete fields.publicKey;
    }
    return fields;
  } catch { throw hookError(name); }
}
