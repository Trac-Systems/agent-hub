import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expandArgv, expandEnv } from '../../src/manifest/expand.mjs';
import { runtimeVars } from '../../src/supervisor/runtime.mjs';
import { run } from '../../src/exec.mjs';

export const disabled = process.env.AGENT_HUB_REAL !== '1' && 'Set AGENT_HUB_REAL=1 to run the real apps.';

export async function registryManifest(id) {
  return JSON.parse(await readFile(new URL('../../registry/manifests/' + id + '.json', import.meta.url)));
}

export async function checkedRun(argv, options, label) {
  const result = await run(argv, options);
  assert.ok(result.code === 0 && !result.truncated, label + (result.timedOut ? ' timed out' : ' failed'));
  return result.stdout;
}

export async function directClient(entry) {
  const { mcp } = entry.manifest;
  const vars = runtimeVars(entry);
  const [command, ...args] = expandArgv(mcp.argv, vars);
  const transport = new StdioClientTransport({
    command, args, cwd: entry.app, env: expandEnv(mcp.env, vars), stderr: 'ignore',
  });
  const client = new Client({ name: 'standalone-parity', version: '1' });
  try { await client.connect(transport, { timeout: 15_000 }); }
  catch (error) { await transport.close(); throw error; }
  return client;
}

export function call(client, name, args = {}, timeout = 35_000) {
  return client.callTool({ name, arguments: args }, undefined, { timeout });
}

export async function hubCall(client, name, args = {}, timeout) {
  const result = await call(client, name, args, timeout);
  assert.ok(!result.isError, name + ': ' + (result.isError ? result.content[0]?.text : ''));
  return result.structuredContent;
}

export async function toolDefinitions(t, direct, hub, manifest, inventory) {
  const standalone = (await direct.listTools()).tools;
  const nameInHub = name => name.startsWith(manifest.toolPrefix + '_') ? name : manifest.toolPrefix + '_' + name;
  const names = standalone.map(tool => nameInHub(tool.name));
  const proxied = (await hub.listTools()).tools.filter(tool => tool.name.startsWith(manifest.toolPrefix + '_'));
  const order = (left, right) => left.name.localeCompare(right.name);
  assert.deepEqual(proxied.toSorted(order), standalone.map(tool => ({ ...tool, name: nameInHub(tool.name) })).toSorted(order));
  assert.deepEqual(Object.keys(inventory.tools).sort(), standalone.map(({ name }) => name).sort());
  t.diagnostic(names.length + ' tool definitions match, including schemas, descriptions and annotations.');
  return nameInHub;
}

function different(left, right, path = '$') {
  if (isDeepStrictEqual(left, right)) return;
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const result = different(left[key], right[key], path + '.' + key);
      if (result) return result;
    }
  }
  return path;
}

export function assertSame(actual, expected, label) {
  const path = different(actual, expected);
  assert.ok(!path, label + ' differs at ' + path);
}
