import { readFileSync, statSync } from 'node:fs';
import { win32 } from 'node:path';

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
// npm's launcher ends with the quoted target followed by %*: "%dp0%\node_modules\pkg\bin\cli.js" %* (current
// cmd-shim) or "%~dp0\node_modules\pkg\bin\cli.js" %* (older npm).
const SHIM_TARGET = /"%(?:~dp0|dp0%)\\([^"\r\n]+)"[ \t]*%\*/g;

function envValue(env, name) {
  const key = Object.keys(env ?? {}).find(key => key.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** The path an npm .cmd launcher runs, or undefined when the file is not an npm launcher. */
export function npmShimTarget(text, dir) {
  const matches = [...String(text).matchAll(SHIM_TARGET)];
  return matches.length ? win32.resolve(dir, matches.at(-1)[1]) : undefined;
}

/**
 * Without a shell, Windows starts only .exe and .com files, but npm installs CLIs such as Codex and Claude Code as
 * .cmd/.ps1 launchers. Find the command on PATH in PATHEXT order and start what an npm launcher would start: its
 * JavaScript entry with Node, or its .exe. cmd.exe is never used: it caps the command line at 8,191 characters and
 * re-parses quotes in the agent prompt.
 * Returns { argv } to start, { argv } unchanged when nothing matches (spawn then reports ENOENT), or
 * { unsupported: file } for a launcher AgentHub cannot run without a shell.
 */
export function windowsCommand(argv, env, { node = process.execPath, exists = isFile, read = path => readFileSync(path, 'utf8') } = {}) {
  const [name, ...args] = argv;
  if (!name || /[\\/:]/.test(name)) return { argv };
  const extensions = (envValue(env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').map(ext => ext.trim().toLowerCase())
    .filter(ext => /^\.[a-z0-9]+$/.test(ext));
  const dirs = (envValue(env, 'PATH') ?? '').split(';').map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(dir => win32.isAbsolute(dir));
  for (const dir of dirs) {
    for (const ext of extensions) {
      const file = win32.join(dir, name + ext);
      if (!exists(file)) continue;
      if (ext === '.exe' || ext === '.com') return { argv: [file, ...args] };
      if (ext !== '.cmd' && ext !== '.bat') continue;
      let target;
      try { target = npmShimTarget(read(file), dir); } catch { target = undefined; }
      if (target && exists(target) && /\.[cm]?js$/i.test(target)) {
        // Like the launcher: the node.exe next to it when there is one, otherwise the Node that runs AgentHub.
        const local = win32.join(dir, 'node.exe');
        return { argv: [exists(local) ? local : node, target, ...args] };
      }
      if (target && exists(target) && /\.exe$/i.test(target)) return { argv: [target, ...args] };
      return { unsupported: file };
    }
  }
  return { argv };
}
