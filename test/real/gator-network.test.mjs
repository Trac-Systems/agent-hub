import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { hubPaths } from '../../src/paths.mjs';
import { api, location, ok, post } from '../helpers/page-fixture.mjs';
import { bin, eventually, temporary } from '../support.mjs';
import { checkedRun, hubCall } from './support.mjs';

const id = 'intercom-gator';
const version = '0.1.20';
const skip = process.env.AGENT_HUB_E2E !== '1' && 'Set AGENT_HUB_E2E=1 to test the signed GitHub release.';

test('the signed Gator GitHub release installs through the connector and page', { skip, timeout: 540_000 }, async t => {
  const { home, cleanup } = await temporary(t);
  const paths = hubPaths(join(home, 'hub'));
  const userHome = join(home, 'isolated-user');
  const data = join(userHome, '.intercom-gator');
  await mkdir(userHome, { mode: 0o700 });
  const env = {
    HOME: userHome, USERPROFILE: userHome, AGENT_HUB_HOME: paths.home, PATH: process.env.PATH ?? '',
    TMPDIR: userHome, TMP: userHome, TEMP: userHome,
    ...(process.env.SYSTEMROOT && { SYSTEMROOT: process.env.SYSTEMROOT }),
  };
  const cli = command => checkedRun([process.execPath, bin, command], { env, timeoutMs: 35_000 }, 'AgentHub ' + command);
  const started = performance.now();
  let last = started;
  function timed(label) {
    const now = performance.now();
    t.diagnostic(label + ' in ' + ((now - last) / 1000).toFixed(2) + 's');
    last = now;
  }

  cleanup.push(() => cli('stop'));
  await cli('start');
  const page = await location(paths);
  const hub = new Client({ name: 'Gator network E2E', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], env, stderr: 'ignore' });
  cleanup.push(() => hub.close());
  await hub.connect(transport, { timeout: 15_000 });
  const { items } = await hubCall(hub, 'hub_search', { query: 'Gator' });
  assert.deepEqual(items.map(item => [item.id, item.version, item.sourceId, item.trust]),
    [[id, version, 'trac', 'verified']]);
  timed('Daemon, SDK connector and bundled registry search');

  const plan = await hubCall(hub, 'hub_install_plan', { ref: id }, 240_000);
  assert.equal(plan.sourceId, 'trac');
  assert.equal(plan.trust, 'verified');
  const { manifest: { source } } = plan;
  assert.deepEqual([source.type, source.repo, source.tag], ['github', 'Trac-Systems/intercom-gator', 'v' + version]);
  const bundled = JSON.parse(await readFile(new URL('../../registry/index.json', import.meta.url)));
  assert.equal(source.sha256, bundled.apps.find(entry => entry.manifest.id === id).manifest.source.sha256);
  timed('GitHub download, pinned checksum and dependency staging');

  const { stagingId } = plan;
  const scan = await hubCall(hub, 'hub_security_scan', { stagingId }, 90_000);
  const { fail, warn, info } = scan.counts;
  timed(`Online scan (${fail} failures, ${warn} warnings, ${info} notes)`);
  const warnings = scan.groups.filter(group => group.severity === 'warn');
  t.diagnostic('Warning rules: ' + warnings.map(({ rule, count }) => rule + ' (' + count + ')').join(', '));
  const blocked = scan.groups.filter(group => group.severity === 'fail');
  for (const { rule, count, examples } of blocked) {
    t.diagnostic(rule + ' (' + count + '): ' + examples.map(({ file, line }) => file + ':' + line).join(', '));
  }
  const unavailable = scan.groups.find(group => group.rule === 'SEC-SCAN-UNAVAILABLE');
  if (unavailable) t.diagnostic('Unavailable online checks: ' + unavailable.examples.map(({ evidence }) => evidence).join(', '));
  assert.equal(scan.groups.some(group => group.rule === 'SEC-SCAN-OFFLINE'), false);
  assert.ok(!unavailable, 'The online scan must complete both dependency checks.');
  await hubCall(hub, 'hub_submit_review', { stagingId, review: {
    verdict: scan.status,
    summary: 'Reviewed the findings and declared permissions for the pinned Gator release in a disposable hub.',
    checked: warnings.length ? [...new Set(warnings.map(group => group.rule))] : ['Release manifest and online scan'],
    findings: [...blocked, ...warnings].flatMap(({ rule, severity, examples }) =>
      examples.map(({ file, line, evidence }) => ({ rule, severity, file, line, evidence }))),
  } });
  const stagePath = '/api/installs/' + stagingId;
  if (blocked.length) {
    assert.equal((await api(page, stagePath + '/confirm', { method: 'POST', data: { acceptWarnings: true } })).status, 409);
    assert.fail('The signed Gator release failed its security scan. The page refused installation.');
  }
  assert.equal((await ok(page, stagePath)).ready, true);
  await post(page, stagePath + '/confirm', { acceptWarnings: true });
  await eventually(async () => {
    const stage = await ok(page, stagePath);
    if (stage.step === 'failed') throw new Error(stage.message);
    return stage.step === 'done';
  }, 'The page did not finish installing Gator.', 120_000);
  const { dataDir } = await ok(page, '/api/app/' + id);
  assert.equal(dataDir, data);
  timed('Agent review, authenticated page confirmation and Gator start');

  const { tools } = await hub.listTools();
  assert.ok(tools.some(tool => tool.name === 'gator_node_status'));
  const status = await hub.callTool({ name: 'gator_node_status', arguments: {} });
  assert.ok(!status.isError && status.content.length, 'Gator should answer node status.');
  timed(tools.filter(tool => tool.name.startsWith('gator_')).length + ' Gator tools and node status');
  assert.equal((await hubCall(hub, 'hub_stop', { id }, 60_000)).running, false);
  await cli('stop');
  timed('Gator and daemon shutdown');
  t.diagnostic('Total ' + ((performance.now() - started) / 1000).toFixed(2) + 's');
});
