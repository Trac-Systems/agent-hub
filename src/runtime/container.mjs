import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { npmEnvironment } from '../install/npm.mjs';
import { inside } from '../install/tree.mjs';
import { appProxyEnvironment } from '../proxy-env.mjs';

const MANAGED = 'io.agenthub.instance';
const INSPECT = '{"id":{{json .Id}},"identity":{{json (index .Config.Labels "' + MANAGED +
  '")}},"running":{{json .State.Running}},"mounts":{{json .Mounts}},"privileged":{{json .HostConfig.Privileged}}' +
  ',"network":{{json .HostConfig.NetworkMode}},"ports":{{json .HostConfig.PortBindings}}}';
const ENGINE_ENV = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY',
  'CONTAINER_HOST', 'CONTAINER_CONNECTION', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];

function engineEnv() {
  const env = npmEnvironment();
  for (const name of ENGINE_ENV) if (process.env[name]) env[name] = process.env[name];
  return env;
}

export async function selectContainerEngine(execute, findTool) {
  for (const name of ['docker', 'podman']) {
    const executable = findTool(name);
    if (!executable) continue;
    const format = name === 'docker' ? '{{.ServerVersion}}' : '{{.Version.Version}}';
    const result = await execute([executable, 'info', '--format', format], {
      env: engineEnv(), timeoutMs: 5000, maxBytes: 4096,
    });
    if (result.code === 0 && !result.timedOut) return { name, executable };
  }
  throw new Error('This container app needs a running Docker or Podman engine.');
}

function engineCommand(entry, args) {
  const executable = entry.containerEngine?.executable;
  if (!executable) throw new Error('The app has no configured Docker or Podman engine.');
  return { argv: [executable, ...args], env: engineEnv() };
}

function invoke(entry, args, execute, timeoutMs = 15_000) {
  const { argv, env } = engineCommand(entry, args);
  return execute(argv, { env, timeoutMs });
}

const failed = result => result.code !== 0 || result.timedOut || result.error;
const dataTarget = entry => entry.manifest.runtime.dataTarget ?? '/data';

function imageReference(entry) {
  const { image } = entry.manifest.runtime;
  const slash = image.indexOf('/');
  if (slash < 0) return 'docker.io/library/' + image;
  const first = image.slice(0, slash);
  return first === 'localhost' || /[.:]/.test(first) ? image : 'docker.io/' + image;
}

function identity(entry) {
  return createHash('sha256').update(JSON.stringify([entry.app, entry.data, entry.manifest.runtime])).digest('hex');
}

const containerName = entry => 'agenthub-' + entry.manifest.id + '-' + identity(entry).slice(0, 24);

export function containerVars(entry, vars) {
  const data = dataTarget(entry);
  let config;
  if (vars.config) config = data + '/' + relative(vars.data, vars.config).split(sep).join('/');
  return { ...vars, app: '.', data, config, node: 'node' };
}

export function containerCommand(entry, { argv, env }, interactive) {
  const proxy = appProxyEnvironment(env);
  const prepared = engineCommand(entry, ['container', 'exec', ...(interactive ? ['--interactive'] : []),
    ...Object.entries(env).flatMap(([key, value]) => ['--env', Object.hasOwn(proxy, key) ? key : key + '=' + value]),
    '--', containerName(entry), ...argv]);
  return { ...prepared, env: { ...prepared.env, ...proxy } };
}

export async function containerKeyCommand(entry, paths, data, argv, secrets, execute) {
  const source = await mountSource({ ...entry, data }, paths);
  await imageVolumes(entry, execute);
  const env = { ...appProxyEnvironment(), ...secrets };
  const prepared = engineCommand(entry, ['container', 'run', '--rm', '--pull=never', '--network', 'none',
    '--security-opt', 'no-new-privileges', '--read-only',
    '--mount', 'type=bind,src=' + source + ',dst=' + dataTarget(entry) + ',readonly',
    ...Object.keys(env).flatMap(name => ['--env', name]),
    '--entrypoint=' + argv[0], imageReference(entry), ...argv.slice(1)]);
  return { ...prepared, env: { ...prepared.env, ...env } };
}

async function imageVolumes(entry, execute) {
  const result = await invoke(entry, ['image', 'inspect', '--format', '{{json .Config.Volumes}}',
    imageReference(entry)], execute);
  if (failed(result) || result.truncated) throw new Error('Could not inspect the digest-pinned container image.');
  const volumes = JSON.parse(result.stdout.trim());
  if (volumes && Object.keys(volumes).some(target => target !== dataTarget(entry))) {
    throw new Error('The container image declares an additional volume.');
  }
}

export async function installContainer(entry, execute) {
  const result = await invoke(entry, ['pull', imageReference(entry)], execute, 240_000);
  if (failed(result)) throw new Error('Could not pull the digest-pinned container image.');
  await imageVolumes(entry, execute);
}

async function inspect(entry, execute, timeoutMs) {
  const result = await invoke(entry, ['container', 'inspect', '--format', INSPECT, containerName(entry)], execute, timeoutMs);
  if (result.code === 1 && !result.timedOut && !result.error &&
      /no such (?:container|object)/i.test(result.stderr)) return null;
  if (failed(result) && !result.error && !result.timedOut && entry.containerEngine.name === 'podman') {
    const found = await invoke(entry, ['container', 'exists', containerName(entry)], execute, timeoutMs);
    if (found.code === 1 && !found.timedOut) return null;
  }
  if (failed(result) || result.truncated) throw new Error('Could not inspect the app container.');
  const state = JSON.parse(result.stdout.trim());
  if (state.identity !== identity(entry) || !/^[a-f0-9]{64}$/.test(state.id) || typeof state.running !== 'boolean') {
    throw new Error('An existing container does not match this AgentHub installation.');
  }
  return state;
}

async function resolveDataPath(path) {
  try { return await realpath(path); }
  catch (error) {
    const parent = dirname(path);
    if (error.code !== 'ENOENT' || parent === path) throw error;
    return join(await resolveDataPath(parent), basename(path));
  }
}

async function mountSource(entry, paths, create = false) {
  const source = create ? await resolveDataPath(entry.data) : await realpath(entry.data);
  const home = await realpath(paths.home);
  const defaultData = await realpath(paths.data).then(path => join(path, entry.manifest.id));
  if ((source !== defaultData && (inside(home, source) || inside(source, home))) ||
      inside(source, entry.app) || inside(entry.app, source) || /[,"\x00-\x1f]/.test(source)) {
    throw new Error('Choose an app data folder that can be safely mounted by the container engine.');
  }
  if (create) await mkdir(source, { mode: 0o700, recursive: true });
  return source;
}

function portKey(port) {
  return port.container + '/' + (port.protocol ?? 'tcp');
}

function checkContainer(entry, state, source) {
  const mounts = state.mounts ?? [];
  if (state.privileged !== false || !['bridge', 'default'].includes(state.network) || !Array.isArray(mounts) ||
      mounts.length !== 1 || mounts[0].Type !== 'bind' || mounts[0].Source !== source ||
      mounts[0].Destination !== dataTarget(entry)) throw new Error('The container engine did not honor the app isolation settings.');
  const published = [];
  for (const [target, bindings] of Object.entries(state.ports ?? {})) {
    for (const binding of bindings ?? []) {
      if (binding.HostIp !== '127.0.0.1') throw new Error('The container engine did not bind app ports to loopback.');
      published.push(target + ':' + binding.HostPort);
    }
  }
  const expected = (entry.manifest.runtime.ports ?? []).map(port => portKey(port) + ':' + port.host);
  if (JSON.stringify(expected.sort()) !== JSON.stringify(published.sort())) {
    throw new Error('The container engine did not honor the app port declarations.');
  }
}

export async function containerStatus(entry, paths, execute, timeoutMs) {
  const state = await inspect(entry, execute, timeoutMs);
  if (state?.running) checkContainer(entry, state, await mountSource(entry, paths));
  return { running: state?.running ?? false };
}

export async function startContainer(entry, paths, prepared, execute, timeoutMs) {
  const { manifest } = entry;
  const source = await mountSource(entry, paths, true);
  const previous = await inspect(entry, execute);
  if (previous?.running) {
    checkContainer(entry, previous, source);
    return;
  }
  if (previous) {
    const removed = await invoke(entry, ['container', 'rm', previous.id], execute);
    if (failed(removed)) throw new Error('Could not remove the stopped app container.');
  }
  await imageVolumes(entry, execute);
  const ports = (manifest.runtime.ports ?? []).flatMap(port => ['--publish', '127.0.0.1:' + port.host + ':' + portKey(port)]);
  const { argv, env } = prepared;
  const definitions = [];
  for (const [name, value] of Object.entries(env)) {
    if (/[\r\n\0]/.test(value)) throw new Error('Container environment values must fit on one line.');
    definitions.push(name + '=' + value);
  }
  const temp = definitions.length ? await mkdtemp(join(tmpdir(), 'agenthub-container-')) : undefined;
  let id;
  try {
    const envFile = temp && join(temp, 'env');
    if (envFile) await writeFile(envFile, definitions.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    const args = ['container', 'create', '--name', containerName(entry), '--label', MANAGED + '=' + identity(entry),
      '--network', 'bridge', '--pull=never', '--security-opt', 'no-new-privileges',
      '--mount', 'type=bind,src=' + source + ',dst=' + dataTarget(entry), ...ports,
      ...(envFile ? ['--env-file', envFile] : []), ...(argv.length ? ['--entrypoint=' + argv[0]] : []),
      imageReference(entry), ...argv.slice(1)];
    const created = await invoke(entry, args, execute, timeoutMs);
    if (failed(created)) {
      if (/mounts? denied|bind source path does not exist|not shared from the host/i.test(created.stderr)) {
        throw new Error('The container engine cannot access the app data folder.');
      }
      throw new Error('Could not create the app container.');
    }
    id = created.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('The engine returned an invalid app container ID.');
    const state = await inspect(entry, execute);
    if (!state || state.id !== id) throw new Error('Could not confirm the identity of the new app container.');
    checkContainer(entry, state, source);
    const started = await invoke(entry, ['container', 'start', id], execute, timeoutMs);
    if (failed(started)) throw new Error('Could not start the app container.');
  } catch (error) {
    const state = await inspect(entry, execute).catch(() => null);
    if (state && (!id || state.id === id)) await invoke(entry, ['container', 'rm', '--force', state.id], execute).catch(() => {});
    throw error;
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

export async function stopContainer(entry, execute, timeoutMs) {
  const state = await inspect(entry, execute);
  if (!state?.running) return;
  const stopped = await invoke(entry, ['container', 'stop', state.id], execute, timeoutMs);
  if (failed(stopped) || (await inspect(entry, execute))?.running) throw new Error('Could not stop the app container.');
}

export async function removeContainer(entry, execute) {
  const state = await inspect(entry, execute);
  if (!state) return;
  if (state.running) throw new Error('Stop the app container before removing it.');
  const result = await invoke(entry, ['container', 'rm', state.id], execute);
  if (failed(result)) throw new Error('Could not remove the stopped app container.');
}

export async function containerLogs(entry, execute, lines) {
  const state = await inspect(entry, execute);
  if (!state) return '';
  const result = await invoke(entry, ['container', 'logs', '--tail', String(lines), state.id], execute);
  if (failed(result)) throw new Error('Could not read app container logs.');
  return [result.stdout, result.stderr].join('').trimEnd();
}
