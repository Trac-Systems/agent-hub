import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureLogs } from '../supervisor/logs.mjs';
import { createRedactor } from '../secrets/redact.mjs';

export const loopTokenVariable = 'AGENT_HUB_LOOP_TOKEN';
const windows = process.platform === 'win32';
const guard = fileURLToPath(new URL('./process-guard.mjs', import.meta.url));

export function agentCommand(agent, { prompt, prefix, server, configFile, extraTools = [], web = false }) {
  if (agent === 'claude') return [
    'claude', '-p', '--mcp-config', configFile, '--strict-mcp-config',
    // Only the read-only MCP resource tools, so the agent can read the app's manual; no shell or files. Web search and
    // fetch only when a feature the person turned on declares it; tools of required apps only as listed by the feature.
    '--allowedTools', ['mcp__agent-hub__' + prefix + '_*', ...extraTools.map(name => 'mcp__agent-hub__' + name),
      ...(web ? ['WebSearch', 'WebFetch'] : [])].join(','),
    '--tools', ['ListMcpResourcesTool', 'ReadMcpResourceTool', ...(web ? ['WebSearch', 'WebFetch'] : [])].join(','),
    '--setting-sources', '', '--disable-slash-commands', '--no-chrome', '--no-session-persistence',
    '--output-format', 'text', '--', prompt,
  ];
  if (agent !== 'codex') throw new Error('Choose Claude Code or Codex for the agent loop.');
  const config = 'mcp_servers={ "agent-hub" = { command = ' + JSON.stringify(server.command) +
    ', args = ' + JSON.stringify(server.args) +
    ', env_vars = ' + JSON.stringify(['AGENT_HUB_HOME', loopTokenVariable]) + ', required = true, default_tools_approval_mode = "approve" } }';
  return [
    'codex', '-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only',
    '--skip-git-repo-check', '--ephemeral', '-c', config,
    '-c', 'features={ apps = false, shell_tool = false, unified_exec = false, multi_agent = false, multi_agent_v2 = false, code_mode = false, hooks = false }',
    '-c', web ? 'web_search="live"' : 'web_search="disabled"', '--', prompt,
  ];
}

export function agentEnvironment(source) {
  return Object.fromEntries(Object.entries(source).filter(([name, value]) => typeof value === 'string' &&
    // USER/LOGNAME: Claude Code finds its saved login in the macOS keychain by user name ("Not logged in" without it).
    (/^(?:PATH|HOME|USER|LOGNAME|TMPDIR)$/i.test(name) || /^(?:LANG|LANGUAGE|LC_[A-Z_]+)$/.test(name) ||
      (windows && /^(?:SystemRoot|USERPROFILE|USERNAME|APPDATA|LOCALAPPDATA|TEMP|TMP|PATHEXT|ComSpec)$/i.test(name)))));
}

export function runAgentCommand(argv, { cwd, env, file, token, redactor, signal, log }) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [guard], {
    cwd, env: agentEnvironment(env), detached: !windows,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  const privateValues = createRedactor();
  privateValues.add({ token });
  const logRedactor = {
    stream(write) {
      const privateStream = privateValues.stream(write);
      const stream = redactor.stream(text => privateStream.push(Buffer.from(text)));
      return { push: stream.push, flush() { stream.flush(); privateStream.flush(); } };
    },
  };
  return new Promise(resolve => {
    let result, write;
    const stop = () => { if (child.connected) child.send({ stop: true }, () => {}); };
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', () => {});
    child.once('message', message => { result = message; });
    child.once('close', () => {
      signal.removeEventListener('abort', stop);
      if (result?.launchError === 'ENOENT') {
        write?.(argv[0] + ' was not found on AgentHub’s PATH.\n');
        resolve({ exitCode: null, reason: 'missing-cli' });
      } else if (result?.launchError === 'EUNSUPPORTED') {
        write?.('Found ' + result.launcher + ', but AgentHub can start only .exe files and npm launchers. ' +
          'Reinstall ' + argv[0] + ' with npm or its official installer.\n');
        resolve({ exitCode: null, reason: 'could-not-start' });
      } else if (!result || result.launchError) {
        if (!signal.aborted) write?.('Could not launch ' + argv[0] + '.\n');
        resolve({ exitCode: null, reason: 'could-not-start' });
      } else {
        const { exitCode, exitSignal } = result;
        resolve({ exitCode, reason: exitCode === 0 && !exitSignal ? 'completed' : 'failed' });
      }
    });
    try {
      // The current file and one previous file keep at most 1 MiB per app.
      write = captureLogs(child, file, logRedactor, {
        maxBytes: 512 * 1024, copies: 1, onError: () => log('Could not write an agent run log.'),
      });
    } catch { log('Could not open an agent run log.'); }
    child.send({ argv, cwd, env }, () => {});
  });
}
