import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [command, data] = process.argv.slice(2);
const marker = join(data, 'run.pid');

function currentPid() {
  try {
    const pid = Number(readFileSync(marker, 'utf8'));
    if (pid < 1) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch { return undefined; }
}

switch (command) {
  case 'foreground': {
    mkdirSync(data, { recursive: true });
    if (currentPid()) process.exit(1);
    const stop = () => {
      if (currentPid() === process.pid) unlinkSync(marker);
      process.exit(0);
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    if (existsSync(join(data, 'start-delay'))) await delay(Number(readFileSync(join(data, 'start-delay'), 'utf8')) || 350);
    if (process.env.AGENT_HUB_ORIGIN) writeFileSync(join(data, 'hub-origin'), process.env.AGENT_HUB_ORIGIN);
    writeFileSync(marker, String(process.pid));
    appendFileSync(join(data, 'starts'), 'start\n');
    process.stdout.write('The echo app started.\n');
    if (process.env.ECHO_TOKEN) process.stdout.write('Fixture environment ' + process.env.ECHO_TOKEN + '\n');
    setInterval(() => {}, 60_000);
    break;
  }
  case 'background': {
    if (currentPid()) break;
    const child = spawn(process.execPath, [import.meta.filename, 'foreground', data], {
      detached: true, stdio: 'ignore',
    });
    child.unref();
    break;
  }
  case 'stop': {
    const pid = currentPid();
    if (pid) {
      process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 100 && currentPid(); i++) await delay(20);
      if (currentPid()) process.exitCode = 1;
    }
    break;
  }
  case 'ticket': {
    const status = JSON.parse(readFileSync(join(data, 'fixture-status.json'), 'utf8'));
    const url = new URL(status.dashboardBase);
    url.searchParams.set('t', randomUUID());
    console.log(JSON.stringify({ url, expiresIn: 60 }));
    break;
  }
  case 'status': {
    const pid = currentPid();
    const localStatus = join(data, 'fixture-status.json');
    console.log(JSON.stringify({
      ...(existsSync(localStatus) ? JSON.parse(readFileSync(localStatus, 'utf8')) : {}),
      running: Boolean(pid), pid, blockers: existsSync(join(data, 'blocked')) ? ['unfinished work'] : [],
      ...(process.env.ECHO_TOKEN ? { environment: process.env.ECHO_TOKEN } : {}),
    }));
    break;
  }
  default:
    process.exitCode = 2;
}
