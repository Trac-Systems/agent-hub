import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { run } from '../src/exec.mjs';
import { ensureHome, hubPaths } from '../src/paths.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const bin = join(root, 'bin/agent-hub.mjs');
export const app = join(root, 'test/fixtures/echo-app');
export const fixture = JSON.parse(await readFile(join(app, 'agenthub.json'), 'utf8'));

export async function temporary(t) {
  const workspace = join(root, '.tmp');
  await mkdir(workspace, { recursive: true });
  const home = await mkdtemp(join(workspace, 'h-'));
  const paths = ensureHome(hubPaths(home));
  const cleanup = [];
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    await rm(home, { recursive: true, force: true });
    if (failures.length) throw new AggregateError(failures, 'Could not clean up test processes.');
  });
  return { home, paths, cleanup };
}

export function entry(home, settings = {}, { id = fixture.id, prefix = 'echo', background = false } = {}) {
  const manifest = structuredClone(fixture);
  manifest.id = id;
  manifest.toolPrefix = prefix;
  if (background) {
    manifest.run.start.mode = 'background';
    manifest.run.start.argv[2] = 'background';
  }
  return { manifest, app, version: manifest.version, data: join(home, id), trust: 'community', settings };
}

export async function writeState(paths, apps) {
  const temp = paths.state + '.test';
  await writeFile(temp, JSON.stringify({ version: 1, apps }), { mode: 0o600 });
  await rename(temp, paths.state);
}

export function cli(paths, ...args) {
  return run([process.execPath, bin, ...args], {
    env: { AGENT_HUB_HOME: paths.home, PATH: process.env.PATH ?? '', TRAC_INDEX_URL: 'off' }, timeoutMs: 35_000,
  });
}

export function runFixtureApp(command, data) {
  return run([process.execPath, join(app, 'cli.mjs'), command, data], {
    env: {}, timeoutMs: 5000,
  });
}

export async function connectAgent(paths, name, options, configure, env) {
  const client = new Client({ name, version: '1.0.0' }, options);
  configure?.(client);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [bin, 'mcp'], env: { ...env, AGENT_HUB_HOME: paths.home }, stderr: 'ignore',
  });
  try { await client.connect(transport, { timeout: 15_000 }); }
  catch (error) { await transport.close(); throw error; }
  return client;
}

export async function eventually(check, message, timeout = 6000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error(message);
}
