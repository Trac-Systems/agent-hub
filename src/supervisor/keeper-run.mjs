import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { acquirePid } from '../daemon/instance.mjs';
import { proxyCredentials } from '../proxy-env.mjs';
import { writeJsonAtomic } from '../state.mjs';
import { captureLogs } from './logs.mjs';
import { createRedactor } from '../secrets/redact.mjs';

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
await keepApp(JSON.parse(input));

async function keepApp({ paths, token, identity, argv, cwd, env, secrets, logFile }) {
  const redactor = createRedactor();
  const release = acquirePid(paths);
  if (!release) return;
  const state = { keeperPid: process.pid, token, identity };
  try {
    writeJsonAtomic(paths.state, state);
    const child = spawn(argv[0], argv.slice(1), { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    redactor.add(secrets);
    redactor.add(proxyCredentials(env));
    captureLogs(child, logFile, redactor);
    let exit;
    try {
      const closed = once(child, 'close');
      // Attach the rejection handler before publishing the process ID.
      const finished = closed.then(([code, signal]) => ({ code, signal }), () => ({ error: 'launch failed' }));
      if (child.pid) {
        state.pid = child.pid;
        writeJsonAtomic(paths.state, state);
      }
      exit = await finished;
    } finally {
      writeJsonAtomic(paths.state, { ...state, exit: exit ?? { error: 'keeper failed' } });
    }
  } finally {
    release();
  }
}
