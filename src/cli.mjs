import { parseArgs } from 'node:util';
import { version } from './version.mjs';
import { connectionCommand } from './connector/connect.mjs';
import { startConnector } from './connector/mcp.mjs';
import { startDaemon } from './daemon/index.mjs';
import { daemonRequest, daemonStatus, ensureDaemon, stopDaemon } from './daemon/control.mjs';
import { probeSocket } from './daemon/instance.mjs';
import { selfTest } from './updates/self-test.mjs';
import { satisfiesNodeRange } from './manifest/node-range.mjs';
import { hubPaths } from './paths.mjs';
import { inboxWaitText, waitForInbox } from './inbox-wait.mjs';
import { readState } from './state.mjs';
import { openPage } from './page/open.mjs';
import { readSecret } from './secrets/input.mjs';
import { checkSecretNames, createKeychain } from './secrets/keychain.mjs';

function declaredSecrets(paths, id) {
  try { return readState(paths).apps[id]?.manifest.secrets?.map(secret => secret.env); } catch { return undefined; }
}

const usage = 'Use agent-hub start, stop [--all], status, open [--print], mcp, inbox wait [--minutes <n>], connect <claude|codex|desktop>, secret set <id> <ENV>, secret remove <id> <ENV>, doctor, version, or --self-test. See agent-hub loop --help for agent loops.\nagent-hub stop stops only AgentHub. Pass --all to stop the apps too.';

const loopUsage = `Use agent-hub loop to list apps that offer a start prompt.
Use agent-hub loop <app-id> to show its settings, or add off or run.
To enable it, use agent-hub loop <app-id> --agent claude|codex --every 4h [--minutes 45].`;

function loopCommand(args) {
  const [id, ...options] = args;
  if (id === undefined) return ['list', {}];
  if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new Error(loopUsage);
  if (!options.length) return ['get', { id }];
  if (options.length === 1 && options[0] === 'off') return ['set', { id, schedule: { enabled: false } }];
  if (options.length === 1 && options[0] === 'run') return ['run', { id }];
  let parsed;
  try {
    parsed = parseArgs({ args: options, options: {
      agent: { type: 'string' }, every: { type: 'string' }, minutes: { type: 'string' },
    } }).values;
  } catch { throw new Error(loopUsage); }
  if (!parsed.agent || !/^\d+h$/.test(parsed.every ?? '') ||
      (parsed.minutes !== undefined && !/^\d+$/.test(parsed.minutes))) throw new Error(loopUsage);
  return ['set', { id, schedule: { enabled: true, agent: parsed.agent, everyHours: Number(parsed.every.slice(0, -1)),
    ...(parsed.minutes !== undefined && { maxMinutes: Number(parsed.minutes) }) } }];
}

export async function cli(argv = process.argv.slice(2), {
  paths = hubPaths(), input = process.stdin, output = process.stdout, errorOutput = process.stderr,
  keychain = createKeychain({ paths }),
} = {}) {
  const [command, ...args] = argv;
  if (!['secret', 'open', 'connect', 'stop', 'loop', 'inbox'].includes(command) && args.length) throw new Error(usage);
  const write = value => output.write(value + '\n');
  switch (command) {
    case 'start': {
      const { alreadyRunning } = await ensureDaemon(paths);
      write(alreadyRunning ? 'AgentHub is already running.' : 'AgentHub is running.');
      return;
    }
    case 'stop':
      if (args.length && (args.length !== 1 || args[0] !== '--all')) throw new Error(usage);
      write(await stopDaemon(paths, { all: args.length > 0 }) ? 'AgentHub stopped.' : 'AgentHub is not running.');
      return;
    case 'loop': {
      if (args.length === 1 && ['--help', '-h'].includes(args[0])) { write(loopUsage); return; }
      const [action, params] = loopCommand(args);
      await ensureDaemon(paths);
      const result = await daemonRequest(paths, 'agent-loop/' + action, params);
      if (result === undefined) throw new Error('AgentHub is not running.');
      write(JSON.stringify(result, null, 2));
      return;
    }
    case 'inbox': {
      // agent-hub inbox wait [--minutes <n>]: for agents that run it in the background (see instructions.mjs).
      const [action, ...rest] = args;
      let minutes = 0;
      if (action !== 'wait') throw new Error(usage);
      if (rest.length) {
        if (rest.length !== 2 || rest[0] !== '--minutes' || !/^\d{1,4}$/.test(rest[1]) || Number(rest[1]) < 1) throw new Error(usage);
        minutes = Number(rest[1]);
      }
      write(inboxWaitText(await waitForInbox(paths, { timeoutMs: minutes * 60_000 }), minutes));
      return;
    }
    case 'status':
      write(JSON.stringify(await daemonStatus(paths), null, 2));
      return;
    case 'open':
      if (args.length && (args.length !== 1 || args[0] !== '--print')) throw new Error(usage);
      await openPage(paths, { print: args.length > 0, input, output });
      return;
    case 'mcp':
      await startConnector({ paths });
      return;
    case 'connect':
      if (args.length !== 1) throw new Error(usage);
      write(connectionCommand(args[0], undefined, undefined, paths.home));
      return;
    case '__daemon':
      await startDaemon({ paths });
      return;
    case 'secret': {
      const [action, id, name] = args;
      if (args.length !== 3 || !['set', 'remove'].includes(action)) throw new Error(usage);
      checkSecretNames(id, name);
      if (action === 'set') {
        // Only names the app declares. Never echo the name: a pasted secret in its place must not reach the screen.
        const declared = declaredSecrets(paths, id);
        if (declared ? !declared.includes(name) : !/^[A-Z][A-Z0-9_]*$/.test(name)) {
          throw new Error(declared?.length ? `Use the secret name ${id} declares: ${declared.join(', ')}. Type the value when asked, not on the command line.`
            : 'Use the secret name the app declares, for example DEX_KEY_PASSWORD. Type the value when asked, not on the command line.');
        }
        await keychain.set(id, name, await readSecret(input, errorOutput));
        write('Secret saved to your keychain.');
      } else {
        await keychain.remove(id, name);
        write('Secret removed from your keychain.');
      }
      return;
    }
    case 'doctor': {
      const [socket, keychainStatus] = await Promise.all([
        probeSocket(paths.socket)
          .then(running => ({ path: paths.socket, running }))
          .catch(() => ({ path: paths.socket, running: false, message: 'AgentHub could not use this socket.' })),
        keychain.available(),
      ]);
      const node = { version: process.versions.node, supported: satisfiesNodeRange(process.versions.node, '>=22.13') };
      write(JSON.stringify({ node, socket, keychain: keychainStatus }, null, 2));
      return;
    }
    case '--self-test':
      write(JSON.stringify(await selfTest(paths)));
      return;
    case 'version':
    case '--version':
    case '-v':
      write(version);
      return;
    case undefined:
    case '--help':
    case '-h':
      write(usage);
      return;
    default:
      throw new Error(usage);
  }
}
