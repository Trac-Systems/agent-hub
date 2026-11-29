import assert from 'node:assert/strict';
import test from 'node:test';
import { applyKnownFindings, readKnownFindings } from '../src/security/known.mjs';
import { summarizeScan } from '../src/security/report.mjs';
import { finding } from '../src/security/rules.mjs';
import { advisoryAdd } from '../src/security/scan.mjs';

function collect(packages, runtime, incomplete = false) {
  const items = [];
  const add = advisoryAdd((...args) => items.push(finding(...args)), packages, { runtime: new Set(runtime) }, incomplete);
  return { items, add };
}

test('a high advisory stops only when the app loads the package', () => {
  const packages = [{ name: 'used', path: 'node_modules/used' }, { name: 'idle', path: 'node_modules/idle' }];
  const { items, add } = collect(packages, ['node_modules/used/index.js', 'src/main.js']);
  add('SEC-OSV-HIGH', 'package-lock.json', 1, 'used GHSA-1');
  add('SEC-OSV-HIGH', 'package-lock.json', 1, 'idle GHSA-2');
  add('SEC-OSV-UNSCORED', 'package-lock.json', 1, 'idle GHSA-3');
  assert.deepEqual(items.map(item => [item.rule, item.severity]),
    [['SEC-OSV-HIGH-RUNTIME', 'fail'], ['SEC-OSV-HIGH', 'info'], ['SEC-OSV-UNSCORED', 'info']]);
  assert.match(items[1].evidence, /never loads this package/);
});

test('an incomplete trace keeps advisories at their original level', () => {
  const { items, add } = collect([{ name: 'idle', path: 'node_modules/idle' }], [], true);
  add('SEC-OSV-HIGH', 'package-lock.json', 1, 'idle GHSA-2');
  assert.deepEqual(items.map(item => [item.rule, item.severity]), [['SEC-OSV-HIGH', 'warn']]);
});

test('publisher-known warnings become notes with the reason, failures stay', () => {
  const known = readKnownFindings([
    { rule: 'SEC-WRITE-OUTSIDE', file: 'src/locks.js', reason: 'Shared lock folder ~/.intercom-locks.' },
    { rule: 'SEC-SHELL', file: 'src/run.js', reason: 'Not accepted.' },
  ]);
  const result = applyKnownFindings({ status: 'fail', findings: [
    finding('SEC-WRITE-OUTSIDE', 'src/locks.js', 3, 'mkdir'),
    finding('SEC-SHELL', 'src/run.js', 9, 'sh -c'),
    finding('SEC-NETWORK', 'src/net.js', 1, 'example.com'),
  ] }, known);
  assert.deepEqual(result.findings.map(item => [item.rule, item.severity, !!item.known]),
    [['SEC-WRITE-OUTSIDE', 'info', true], ['SEC-SHELL', 'fail', false], ['SEC-NETWORK', 'warn', false]]);
  assert.match(result.findings[0].note, /Known to the publisher: Shared lock folder/);
  assert.equal(result.status, 'fail');
  assert.throws(() => readKnownFindings([{ rule: 'SEC-NOPE', file: 'a', reason: 'b' }]), /scan rule/);
});

test('the publisher can explain a runtime advisory only by its exact advisory ID', () => {
  const advisory = finding('SEC-OSV-HIGH-RUNTIME', 'package-lock.json', 1, 'bigint-buffer GHSA-3gc7-fjrx-p6mg');
  const other = finding('SEC-OSV-HIGH-RUNTIME', 'package-lock.json', 1, 'bigint-buffer GHSA-xxxx-yyyy-zzzz');
  const malware = finding('SEC-OSV-MALWARE', 'package-lock.json', 1, 'evil MAL-1');
  const known = readKnownFindings([
    { rule: 'SEC-OSV-HIGH-RUNTIME', file: 'package-lock.json', evidence: 'GHSA-3gc7-fjrx-p6mg', reason: 'Native add-on is never built.' },
    { rule: 'SEC-OSV-HIGH-RUNTIME', file: 'package-lock.json', reason: 'No advisory ID: must not match.' },
    { rule: 'SEC-OSV-MALWARE', file: 'package-lock.json', evidence: 'MAL-1', reason: 'Never accepted.' },
  ]);
  const result = applyKnownFindings({ status: 'fail', findings: [advisory, other, malware] }, known);
  assert.deepEqual(result.findings.map(item => item.severity), ['info', 'fail', 'fail']);
  assert.equal(result.status, 'fail');
  assert.equal(applyKnownFindings({ status: 'fail', findings: [advisory] }, known).status, 'pass');
});

test('the scan summary tells the agent how to report each level', () => {
  const go = summarizeScan({ stagingId: 's', status: 'warn', findings: [
    { ...finding('SEC-WRITE-OUTSIDE', 'a.js', 1, 'x'), severity: 'info', known: true },
    finding('SEC-NETWORK', 'b.js', 1, 'example.com'),
  ] });
  assert.equal(go.level, 'go');
  assert.equal(go.known, 1);
  assert.match(go.tellUser, /one line .* 2 note\(s\) with no blocking issue \(1 already explained/);
  const stop = summarizeScan({ stagingId: 's', status: 'fail', findings: [finding('SEC-OSV-HIGH-RUNTIME', 'package-lock.json', 1, 'x GHSA')] });
  assert.equal(stop.level, 'stop');
  assert.match(stop.tellUser, /^Stop: 1 blocking/);
});
