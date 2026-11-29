import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { prefixedName } from '../src/gateway/index.mjs';
import { expandArgv, expandEnv, resolveVars } from '../src/manifest/expand.mjs';

// Use only fixture arguments and an isolated data folder. Each tool is executed twice.
export async function assertParity({ hub, manifest, app, data, argsFile = join(app, 'args.json') }) {
  assert.ok(data, 'Provide a temporary data folder for the direct app.');
  const args = JSON.parse(await readFile(argsFile, 'utf8'));
  const vars = resolveVars(manifest, { app, data, node: process.execPath });
  const [command, ...argv] = expandArgv(manifest.mcp.argv, vars);
  const direct = new Client({ name: 'parity-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command, args: argv, cwd: app, env: expandEnv(manifest.mcp.env, vars), stderr: 'ignore',
  });
  try {
    await direct.connect(transport);
    const tools = [];
    const cursors = new Set();
    let cursor;
    do {
      const page = await direct.listTools(cursor === undefined ? undefined : { cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      assert.ok(cursor === undefined || !cursors.has(cursor), 'The direct server repeated a list cursor.');
      cursors.add(cursor);
    } while (cursor !== undefined);
    assert.ok(tools.length, 'The fixture lists no tools.');
    direct.cacheToolMetadata(tools);
    const hubTools = (await hub.listTools()).tools;
    for (const tool of tools) {
      assert.ok(Object.hasOwn(args, tool.name), 'Provide fixture arguments for ' + tool.name);
      const name = prefixedName(manifest, tool.name);
      assert.deepEqual(hubTools.find(item => item.name === name), { ...tool, name });
      const expected = await direct.callTool({ name: tool.name, arguments: args[tool.name] });
      const actual = await hub.callTool({ name, arguments: args[tool.name] });
      assert.deepEqual(actual, expected, 'Compare direct and hub results for ' + name);
    }
    return tools.length;
  } finally {
    await direct.close();
  }
}
