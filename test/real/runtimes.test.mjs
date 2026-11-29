import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../../src/exec.mjs';
import { selectContainerEngine } from '../../src/runtime/container.mjs';
import { findTool, pythonCandidates } from '../../src/runtime/tools.mjs';
import { createRedactor } from '../../src/secrets/redact.mjs';
import { sha256 } from '../../src/sources/signatures.mjs';
import { prepareCommand } from '../../src/supervisor/runtime.mjs';
import {
  assetFile, checkLifecycle, confirmRuntime, externalRelease, lifecycle, platformAsset, runtimeFixture,
} from '../helpers/runtime-fixtures.mjs';

async function openPort() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

test('real binary smoke installs and supervises a shell-script release asset', {
  skip: !['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'].includes(platformAsset) &&
    'The smoke asset requires a POSIX shell on a supported binary platform.',
}, async t => {
  const script = Buffer.from(`#!/bin/sh
set -eu
command="$1"
dir="$2"
case "$command" in
  start)
    mkdir -p "$dir"
    sleep 60 >/dev/null 2>&1 &
    echo "$!" > "$dir/process-id"
    ;;
  stop)
    if [ -f "$dir/process-id" ]; then
      kill "$(cat "$dir/process-id")" 2>/dev/null || true
      rm -f "$dir/process-id"
    fi
    ;;
  status|health)
    if [ -f "$dir/process-id" ] && kill -0 "$(cat "$dir/process-id")" 2>/dev/null; then
      printf '%s\\n' '{"running":true}'
    else
      printf '%s\\n' '{"running":false}'
    fi
    ;;
  logs)
    printf '%s\\n' 'fixture is ready'
    ;;
esac
`);
  const external = externalRelease({
    runtime: { type: 'binary', assets: { [platformAsset]: { file: assetFile, sha256: sha256(script) } } },
    run: lifecycle('{binary}'), mcp: { transport: 'stdio', argv: ['{binary}', 'mcp'] },
  }, { 'README.md': 'Disposable shell fixture.\n' }, { file: assetFile, bytes: script });
  const { service, supervisor, makeSupervisor } = await runtimeFixture(t, external);
  const plan = await service.plan('fixture-app');
  const entry = await confirmRuntime(service, plan);
  try { await checkLifecycle(supervisor, makeSupervisor, entry.manifest.id); }
  finally { await service.uninstall(entry.manifest.id); }
});

const pythonApp = `import json
import os
from pathlib import Path
import sys
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

command, directory = sys.argv[1:3]
data = Path(directory)
port_file = data / "port"
if command == "start":
    data.mkdir(parents=True, exist_ok=True)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"fixture is ready")
            if self.path == "/stop":
                threading.Thread(target=self.server.shutdown).start()

    with ThreadingHTTPServer(("127.0.0.1", int(os.environ["FIXTURE_PORT"])), Handler) as server:
        port_file.write_text(str(server.server_port))
        (data / "interpreter").write_text(sys.executable)
        print("fixture is ready", flush=True)
        server.serve_forever()
    port_file.unlink(missing_ok=True)
else:
    try:
        route = "stop" if command == "stop" else "health"
        with urllib.request.urlopen("http://127.0.0.1:" + port_file.read_text() + "/" + route, timeout=1) as response:
            running = response.status == 200
    except (OSError, ValueError):
        running = False
    print(json.dumps({"running": running}))
`;

for (const lockfile of ['requirements.txt', 'uv.lock']) test('real Python HTTP smoke with ' + lockfile, async t => {
  const candidates = pythonCandidates();
  if (!candidates.length) return t.skip('No Python 3 executable is available on PATH.');
  if (lockfile === 'uv.lock' && !findTool('uv')) return t.skip('uv is unavailable on PATH.');
  const port = await openPort();
  const run = lifecycle('{python}', 'foreground', ['{app}/server.py']);
  run.start.env = { FIXTURE_PORT: String(port) };
  run.health = { http: 'http://127.0.0.1:' + port + '/health' };
  run.logs = { captured: true };
  const files = {
    'server.py': pythonApp,
    ...(lockfile === 'requirements.txt' ? { [lockfile]: '# This app uses the standard library.\n' } : {
      [lockfile]: 'version = 1\nrevision = 3\nrequires-python = ">=3.10"\n\n' +
        '[[package]]\nname = "fixture-runtime"\nversion = "1.0.0"\nsource = { virtual = "." }\n',
      'pyproject.toml': '[project]\nname = "fixture-runtime"\nversion = "1.0.0"\nrequires-python = ">=3.10"\n',
    }),
  };
  const external = externalRelease({
    runtime: { type: 'python', python: '>=3.10,<4', lockfile }, run,
    mcp: { transport: 'stdio', argv: ['{python}', '{app}/server.py', 'mcp'] },
  }, files);
  const { service, supervisor } = await runtimeFixture(t, external);
  const plan = await service.plan('fixture-app');
  const entry = await confirmRuntime(service, plan);
  try {
    assert.equal((await supervisor.status(entry)).owned, true);
    assert.deepEqual(await supervisor.health(entry), { ok: true });
    assert.match(await supervisor.logs(entry), /fixture is ready/);
    assert.ok((await readFile(join(entry.data, 'interpreter'), 'utf8')).startsWith(join(entry.app, '.agenthub-venv')));
    await supervisor.stop(entry);
    assert.equal((await supervisor.status(entry)).running, false);
    assert.equal((await supervisor.start(entry)).running, true);
  } finally {
    await service.uninstall(entry.manifest.id);
  }
});

test('real container smoke binds a loopback port and re-attaches to a digest-pinned image', async t => {
  let engine;
  try { engine = await selectContainerEngine(run, findTool); }
  catch { return t.skip('Neither Docker nor Podman has a running engine.'); }
  t.diagnostic('Container engine: ' + engine.name);
  const port = await openPort();
  const image = 'docker.io/library/alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf';
  const health = 'http://127.0.0.1:' + port + '/health';
  const server = '#!/bin/sh\n' +
    'while IFS= read -r line && [ "$line" != "$(printf \'\\r\')" ]; do :; done\n' +
    "printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 16\\r\\nConnection: close\\r\\n\\r\\nfixture is ready'\n";
  const external = externalRelease({
    runtime: { type: 'container', image, ports: [{ host: port, container: 8080 }] },
    run: { start: { argv: ['busybox', 'nc', '-lk', '-p', '8080', '-e', '{data}/health-server'] }, health: { http: health } },
    mcp: { transport: 'stdio', argv: ['busybox', 'cat'] },
    permissions: { processes: ['busybox'] },
  }, { 'health-server.sh': server });
  const { service, supervisor, makeSupervisor } = await runtimeFixture(t, external);
  const data = await mkdtemp(join(tmpdir(), 'agenthub-container-smoke-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  await writeFile(join(data, 'health-server'), server, { mode: 0o700 });
  const plan = await service.plan('fixture-app');
  const entry = await confirmRuntime(service, plan, { data });
  try {
    const { argv, ...options } = await prepareCommand(entry, entry.manifest.mcp,
      { keychain: {}, redactor: createRedactor(), interactive: true });
    const piped = await run(argv, { ...options, input: 'fixture stdio\n' });
    assert.equal(piped.code, 0, piped.stderr);
    assert.equal(piped.stdout, 'fixture stdio\n');
    assert.equal(typeof await supervisor.logs(entry), 'string');
    await checkLifecycle(supervisor, makeSupervisor, entry.manifest.id, false);
  } finally {
    await service.uninstall(entry.manifest.id);
  }
});
