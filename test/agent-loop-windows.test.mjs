import assert from 'node:assert/strict';
import test from 'node:test';
import { npmShimTarget, windowsCommand } from '../src/agent-loop/windows-command.mjs';

const node = 'C:\\Program Files\\nodejs\\node.exe';
const npmDir = 'C:\\Users\\Some User\\AppData\\Roaming\\npm';
const codexJs = npmDir + '\\node_modules\\@openai\\codex\\bin\\codex.js';
const prompt = 'Check "quotes", 100% & <arrows> | pipes\nand a second line';

// cmd-shim output for a package whose bin has a "#!/usr/bin/env node" line (npm 7 and later).
const currentShim = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL',
  'CALL :find_dp0', '', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (',
  '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ''].join('\r\n');
// Older npm (6) launchers.
const olderShim = '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n' +
  ') ELSE (\r\n  @SETLOCAL\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)';
// cmd-shim output for a bin without a "#!" line, such as a native executable.
const nativeShim = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n' +
  '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n';

function fakeFs(files) {
  return { exists: path => Object.hasOwn(files, path), read: path => files[path], node };
}

test('npm launchers of either npm generation name their JavaScript entry', () => {
  assert.equal(npmShimTarget(currentShim, npmDir), codexJs);
  assert.equal(npmShimTarget(olderShim, npmDir), codexJs);
  assert.equal(npmShimTarget('@echo off\r\nstart something.exe\r\n', npmDir), undefined);
});

test('an npm-installed CLI starts its JavaScript entry with Node and keeps the arguments unchanged', () => {
  const fs = fakeFs({ [npmDir + '\\codex.cmd']: currentShim, [npmDir + '\\codex.ps1']: '', [npmDir + '\\codex']: '', [codexJs]: '' });
  const env = { Path: 'C:\\Windows\\System32;' + npmDir, PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSH;.MSC;.PY;.PYW;.CPL' };
  assert.deepEqual(windowsCommand(['codex', 'exec', '--', prompt], env, fs), { argv: [node, codexJs, 'exec', '--', prompt] });
});

test('the node.exe beside an npm launcher wins, like the launcher itself', () => {
  const local = npmDir + '\\node.exe';
  const fs = fakeFs({ [npmDir + '\\codex.cmd']: olderShim, [codexJs]: '', [local]: '' });
  assert.deepEqual(windowsCommand(['codex', '-a'], { PATH: npmDir }, fs), { argv: [local, codexJs, '-a'] });
});

test('an npm launcher for a native executable starts that executable', () => {
  const exe = npmDir + '\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  const fs = fakeFs({ [npmDir + '\\claude.cmd']: nativeShim, [exe]: '' });
  assert.deepEqual(windowsCommand(['claude', '-p'], { PATH: npmDir }, fs), { argv: [exe, '-p'] });
});

test('an .exe found first on PATH starts directly', () => {
  const exe = 'C:\\Users\\Some User\\.local\\bin\\claude.exe';
  const fs = fakeFs({ [exe]: '', [npmDir + '\\claude.cmd']: nativeShim });
  const env = { PATH: '"C:\\Users\\Some User\\.local\\bin";' + npmDir };
  assert.deepEqual(windowsCommand(['claude', '-p'], env, fs), { argv: [exe, '-p'] });
});

test('PATHEXT order decides within one folder and the default applies when it is missing', () => {
  const exe = npmDir + '\\codex.exe';
  const fs = fakeFs({ [exe]: '', [npmDir + '\\codex.cmd']: currentShim, [codexJs]: '' });
  assert.deepEqual(windowsCommand(['codex'], { PATH: npmDir }, fs), { argv: [exe] });
  assert.deepEqual(windowsCommand(['codex'], { PATH: npmDir, PATHEXT: '.CMD;.EXE' }, fs), { argv: [node, codexJs] });
});

test('a launcher that is not an npm launcher is refused instead of run through cmd.exe', () => {
  const fs = fakeFs({ [npmDir + '\\codex.cmd']: '@echo off\r\ncall other.bat %*\r\n' });
  assert.deepEqual(windowsCommand(['codex'], { PATH: npmDir }, fs), { unsupported: npmDir + '\\codex.cmd' });
  const missing = fakeFs({ [npmDir + '\\codex.cmd']: currentShim });
  assert.deepEqual(windowsCommand(['codex'], { PATH: npmDir }, missing), { unsupported: npmDir + '\\codex.cmd' });
});

test('a command that is not on PATH, a relative PATH entry or a path name is left to spawn', () => {
  const fs = fakeFs({ ['relative\\codex.exe']: '' });
  assert.deepEqual(windowsCommand(['codex', 'x'], { PATH: 'relative;C:\\Windows' }, fs), { argv: ['codex', 'x'] });
  assert.deepEqual(windowsCommand(['C:\\tools\\codex.exe'], { PATH: npmDir }, fs), { argv: ['C:\\tools\\codex.exe'] });
});
