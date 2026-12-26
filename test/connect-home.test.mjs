import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionCommand, connectionInstructions } from '../src/connector/connect.mjs';
import { hubHome } from '../src/paths.mjs';

test('custom home is preserved in all connection instructions', async () => {
  const home = hubHome({ AGENT_HUB_HOME: 'custom hub' });
  const instructions = connectionInstructions('/node', '/launcher', home);
  assert.match(instructions[0].command, /--env 'AGENT_HUB_HOME=/);
  assert.match(instructions[1].command, /--env 'AGENT_HUB_HOME=/);
  assert.equal(JSON.parse(instructions[2].command).mcpServers['agent-hub'].env.AGENT_HUB_HOME, home);

});

test('default home keeps existing commands', () => {
  assert.equal(connectionCommand('claude', '/node', '/launcher', hubHome({})), 'claude mcp add agent-hub -- /node /launcher mcp');
  assert.equal(JSON.parse(connectionCommand('desktop', '/node', '/launcher', hubHome({}))).mcpServers['agent-hub'].env, undefined);
});

