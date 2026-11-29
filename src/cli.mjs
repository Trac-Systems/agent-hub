import { version } from './version.mjs';
import { connectionCommand } from './connector/connect.mjs';
import { startConnector } from './connector/mcp.mjs';
import { startDaemon } from './daemon/index.mjs';
import { daemonStatus, ensureDaemon, stopDaemon } from './daemon/control.mjs';
import { probeSocket } from './daemon/instance.mjs';
import { selfTest } from './updates/self-test.mjs';
import { satisfiesNodeRange } from './manifest/node-range.mjs';
import { hubPaths } from './paths.mjs';
import { readState } from './state.mjs';
import { openPage } from './page/open.mjs';
import { readSecret } from './secrets/input.mjs';
import { checkSecretNames, createKeychain } from './secrets/keychain.mjs';

function declaredSecrets(paths, id) {
  try { return readState(paths).apps[id]?.manifest.secrets?.map(secret => secret.env); } catch { return undefined; }
}

const usage = 'Use agent-hub start, stop [--all], status, open [--print], mcp, connect <claude|codex|desktop>, secret set <id> <ENV>, secret remove <id> <ENV>, doctor, version, or --self-test.\nagent-hub stop stops only AgentHub. Pass --all to stop the apps too.';

export async function cli(argv = process.argv.slice(2), {
  paths = hubPaths(), input = process.stdin, output = process.stdout, errorOutput = process.stderr,
  keychain = createKeychain({ paths }),
} = {}) {
  const [command, ...args] = argv;
  if (!['secret', 'open', 'connect', 'stop'].includes(command) && args.length) throw new Error(usage);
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
      write(connectionCommand(args[0]));
      return;
    case '__daemon':
      await startDaemon({ paths });
      return;
    case 'secret': {
      const [action, id, name] = args;
      if (args.length !== 3 || !['set', 'remove'].includes(action)) throw new Error(usage);
      checkSecretNames(id, name);
      if (process.platform === 'win32') throw new Error('AgentHub does not support Windows secret storage yet.');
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
