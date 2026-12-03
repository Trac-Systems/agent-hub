import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [agent, ...args] = process.argv.slice(2);
const options = existsSync('fixture-options.json') ? JSON.parse(readFileSync('fixture-options.json')) : {};
const id = basename(process.cwd());
let configFile, server;
if (agent === 'claude') {
  configFile = args[args.indexOf('--mcp-config') + 1];
  const { mcpServers } = JSON.parse(readFileSync(configFile));
  assert.deepEqual(Object.keys(mcpServers), ['agent-hub']);
  server = mcpServers['agent-hub'];
} else {
  const config = args[args.indexOf('-c') + 1];
  const [, command, mcpArgs] = /command = ("[^"]+"), args = (\[[^\]]+\])/.exec(config);
  const names = /env_vars = (\[[^\]]+\])/.exec(config)[1];
  server = { command: JSON.parse(command), args: JSON.parse(mcpArgs),
    env: Object.fromEntries(JSON.parse(names).map(name => [name, process.env[name]])) };
}
const { env, ...command } = server;
writeFileSync('fixture-run.json', JSON.stringify({
  agent, args, command, configFile, hubHome: env.AGENT_HUB_HOME, hasLoopToken: Boolean(env.AGENT_HUB_LOOP_TOKEN),
  envNames: Object.keys(process.env),
}));

if (!options.largeOutput) {
  process.stdout.write('Fake standard output.\n');
  process.stderr.write('Fake standard error.\n');
}

if (options.inspect) {
  const client = new Client({ name: 'fake-agent-cli', version: '1.0.0' });
  const transport = new StdioClientTransport({ ...command, env, stderr: 'ignore' });
  await client.connect(transport);
  try {
    assert.equal(client.getInstructions(), 'Follow the app’s start prompt using its tools.');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), [options.ownTool]);
    assert.equal((await client.callTool({ name: options.ownTool })).content[0].text, id);
    for (const name of [options.otherTool, 'hub_agent_loop', 'hub_status']) {
      await assert.rejects(client.callTool({ name }), /Unknown tool|Only this app/);
    }
    assert.deepEqual((await client.listPrompts()).prompts, []);
    // Only this app's own manual is readable.
    const own = 'agent-hub://' + id + '/skill';
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map(resource => resource.uri), [own]);
    assert.ok((await client.readResource({ uri: own })).contents[0].text.length > 0);
    await assert.rejects(client.readResource({ uri: 'agent-hub://' + options.otherTool.split('_')[0] + '/skill' }), /Only this app/);
    writeFileSync('fixture-scoped', 'ok');
  } finally { await client.close(); }
}

if (options.tree) {
  const script = "const fs = require('node:fs'); fs.writeFileSync('fixture-child-started', 'ok');" +
    "setTimeout(() => fs.writeFileSync('fixture-child-survived', 'yes'), 1000);";
  const child = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
  child.unref();
}
if (options.largeOutput) {
  for (let count = 0; count < 1800; count++) process.stdout.write('a'.repeat(800) + '\n');
  process.stdout.write('Fake standard output.\n');
  process.stderr.write('Fake standard error.\n');
}

if (options.wait) {
  process.on('SIGTERM', () => {});
  await delay(2500);
}
