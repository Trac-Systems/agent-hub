import assert from 'node:assert/strict';
import test from 'node:test';
import { npmCommand } from '../src/install/npm.mjs';

const node = 'C:\\Program Files\\nodejs\\node.exe';
const besideNode = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';

test('macOS and Linux keep running npm from PATH', () => {
  assert.deepEqual(npmCommand('/usr/local/bin/node', { platform: 'darwin', exists: () => false }), ['npm']);
  assert.deepEqual(npmCommand('/usr/bin/node', { platform: 'linux', exists: () => false }), ['npm']);
});

test('Windows runs the npm CLI script next to Node instead of npm.cmd', () => {
  const files = new Set([besideNode]);
  assert.deepEqual(npmCommand(node, { platform: 'win32', exists: path => files.has(path), env: {} }), [node, besideNode]);
});

test('Windows falls back to the npm next to an npm.cmd on PATH', () => {
  const dir = 'C:\\Users\\Some User\\AppData\\Roaming\\nvm\\v24.11.0';
  const script = dir + '\\node_modules\\npm\\bin\\npm-cli.js';
  const files = new Set([dir + '\\npm.cmd', script]);
  const env = { Path: 'relative\\dir;C:\\Windows\\System32;' + dir };
  assert.deepEqual(npmCommand(node, { platform: 'win32', exists: path => files.has(path), env }), [node, script]);
});

test('Windows without npm gives a clear error', () => {
  assert.throws(() => npmCommand(node, { platform: 'win32', exists: () => false, env: { PATH: 'C:\\Windows' } }),
    /could not find npm next to Node/);
});

test('Windows uses the hub Node when no app Node is given', () => {
  const [runtime] = npmCommand(undefined, { platform: 'win32', exists: () => true, env: {} });
  assert.equal(runtime, process.execPath);
});
