// Where the hub keeps its files. Everything lives under one folder the user owns (mode 0700).
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync, chmodSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';

// macOS allows 104 bytes for a Unix socket path, Linux 108. Longer hub folders get a short private folder in tmp.
const MAX_SOCKET_PATH = 100;

export function hubHome(env = process.env) {
  return resolve(env.AGENT_HUB_HOME || join(homedir(), '.agent-hub'));
}

export function hubPaths(home = hubHome()) {
  return {
    home,
    socket: socketPath(home),
    pidFile: join(home, 'hub.pid'),
    state: join(home, 'state.json'),          // installed apps (see docs/ARCHITECTURE.md)
    sourcePolicy: join(home, 'source-policy.json'), // last verified official IDs and reviewed revocations
    sources: join(home, 'sources.json'),      // added sources
    apps: join(home, 'apps'),                 // apps/<id>/<version>/
    staging: join(home, 'staging'),           // staging/<stagingId>/ before review
    reviews: join(home, 'reviews'),           // reviews/<id>/<version>.json
    data: join(home, 'data'),                 // default data folders when a manifest has none
    dataArchive: join(home, 'data-archive'),
    keyBackups: join(home, 'key-backups.json'),
    logs: join(home, 'logs'),                 // logs/hub.log, logs/<id>.log (captured app output)
    keepers: join(home, 'keepers'),           // foreground app process records
    hub: join(home, 'hub'),                   // versioned AgentHub releases
    activity: join(home, 'activity.jsonl'),
    inbox: join(home, 'inbox.json'),
    page: join(home, 'page.json'),
    pageToken: join(home, 'page.token'),
  };
}

export function socketPath(home, platform = process.platform) {
  const id = createHash('sha256').update(home).digest('hex').slice(0, 16);
  if (platform === 'win32') return '\\\\.\\pipe\\agent-hub-' + id;
  const inHome = join(home, 'hub.sock');
  if (Buffer.byteLength(inHome) <= MAX_SOCKET_PATH) return inHome;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return join(tmpdir(), `agent-hub-${uid}-${id}`, 'hub.sock');
}

// A socket folder outside the hub home must be ours and closed to everyone else.
function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : info.uid;
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid) {
    throw new Error(`AgentHub cannot use ${dir} for its socket: it is not a private folder owned by you.`);
  }
  if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

export function ensureHome(paths = hubPaths()) {
  for (const dir of [paths.home, paths.apps, paths.staging, paths.reviews, paths.data, paths.logs, paths.keepers, paths.hub]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') {
    chmodSync(paths.home, 0o700);
    const socketDir = dirname(paths.socket);
    if (socketDir !== paths.home) ensurePrivateDir(socketDir);
  }
  return paths;
}
