import { hubHome } from '../paths.mjs';
import { fileURLToPath } from 'node:url';

// Absolute paths, so the agent finds AgentHub without a global install. The launcher always follows the current
// version pointer, so the command keeps working after AgentHub updates itself.
const launcher = fileURLToPath(new URL('../../bin/agent-hub.mjs', import.meta.url));
const quote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";

export function mcpServerCommand(node = process.execPath, bin = launcher) {
  return { command: node, args: [bin, 'mcp'] };
}

function connections(node, bin, home) {
  const server = mcpServerCommand(node, bin);
  const customHome = home && home !== hubHome({});
  if (customHome) server.env = { AGENT_HUB_HOME: home };
  const run = [server.command, ...server.args].map(quote).join(' ');
  return {
    claude: { agent: 'Claude Code', command: 'claude mcp add agent-hub ' + (customHome ? '--env ' + quote('AGENT_HUB_HOME=' + home) + ' ' : '') + '-- ' + run,
      note: 'Run this in your terminal and restart Claude Code.' },
    codex: { agent: 'Codex', command: 'codex mcp add agent-hub ' + (customHome ? '--env ' + quote('AGENT_HUB_HOME=' + home) + ' ' : '') + '-- ' + run,
      note: 'Run this in your terminal and start a new Codex session.' },
    desktop: { agent: 'Claude Desktop', command: JSON.stringify({ mcpServers: { 'agent-hub': server } }),
      note: 'Add this server in the Claude Desktop developer configuration, then restart Claude Desktop.' },
  };
}

export const connectionInstructions = (node, bin, home) => Object.values(connections(node, bin, home));

export function connectionCommand(agent, node, bin, home) {
  const all = connections(node, bin, home);
  if (!Object.hasOwn(all, agent)) throw new Error('Use agent-hub connect claude, codex, or desktop.');
  return all[agent].command;
}
