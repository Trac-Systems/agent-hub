import { lstat, open, realpath } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { packageInventory } from '../install/npm.mjs';
import { inside, safeLink, walkTree } from '../install/tree.mjs';
import { BINARY_DIR } from '../runtime/binary.mjs';
import { isBinary, isSource, inspectCode } from './code.mjs';
import { npmLockfiles } from './lockfile.mjs';
import { releaseNetworkHosts } from './network.mjs';
import { scanOnline } from './online.mjs';
import { lifecycleCommands, manifestCommands, nodeInline, traceRuntime } from './reachability.mjs';
import { finding, RULES } from './rules.mjs';
import { runtimeLockPackages } from './runtime-locks.mjs';
import { similarPackage } from './top-npm.mjs';

export { RULES };

const SOURCE_LIMIT = 768 * 1024;
const DEP_LOCATION = /^(.*(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+)(?:\/|$)/;
const VIRTUAL_MANIFEST = 'agenthub.json';
const UNUSUAL_RESOLVED = /^(?:git(?:[+:]|hub:)|ssh:|https?:|file:|github:|gitlab:|bitbucket:)/i;

async function readPrefix(file, max) {
  const fd = await open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(max);
    const { bytesRead } = await fd.read(buffer);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fd.close();
  }
}

function packageIndex(inventory) {
  return new Map(inventory.map(entry => [entry.dir.split('\\').join('/'), entry]));
}

function exportsPaths(value, list) {
  if (typeof value === 'string') {
    if (value.startsWith('./') && !value.includes('*')) list.add(value);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) exportsPaths(item, list);
  }
}

function packageFiles(entry) {
  const files = new Set(['index.js']);
  for (const key of ['main', 'module', 'browser']) {
    if (typeof entry.pkg[key] === 'string') files.add(entry.pkg[key]);
  }
  if (typeof entry.pkg.bin === 'string') files.add(entry.pkg.bin);
  else for (const item of Object.values(entry.pkg.bin ?? {})) if (typeof item === 'string') files.add(item);
  exportsPaths(entry.pkg.exports, files);
  return files;
}

async function dependencyEntries(directory, inventory, packages, previousDir, manifest) {
  const previous = previousDir ? npmLockfiles(previousDir, manifest).flatMap(({ packages }) => packages) : [];
  const previousPackages = new Map(previous.map(pkg => [pkg.path, pkg]));
  const locked = new Map(packages.map(pkg => [pkg.path, pkg]));
  const paths = new Set();
  for (const entry of inventory) {
    if (entry.top || entry.link) continue;
    const key = entry.dir.split('\\').join('/');
    const before = previousPackages.get(key);
    const after = locked.get(key);
    if (before?.integrity && before.integrity === after?.integrity && before.version === after.version &&
        before.name === after.name && entry.pkg.version === after.version) continue;
    const base = resolve(directory, entry.dir);
    for (const file of packageFiles(entry)) {
      const target = resolve(base, file);
      if (!inside(base, target)) continue;
      for (const candidate of extname(target) ? [target] : [target, target + '.js', target + '.mjs', target + '.cjs', join(target, 'index.js')]) {
        try {
          const actual = await realpath(candidate);
          if (inside(directory, actual) && (await lstat(actual)).isFile()) { paths.add(actual); break; }
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        }
      }
    }
  }
  return paths;
}

function inspectLock({ file, packages }, indexed, manifest, add, pins) {
  const names = new Set();
  const allowed = new Set(manifest.permissions?.installScripts ?? []);
  for (const pkg of packages) {
    if (typeof pkg.resolved === 'string' && !pkg.resolved.startsWith('https://registry.npmjs.org/') && UNUSUAL_RESOLVED.test(pkg.resolved)) {
      const pin = pins.get(pkg.path);
      add('SEC-LOCK-URL', file, 1, pkg.name + ' ' + (pin?.source ?? pkg.resolved));
    }
    if (pkg.hasInstallScript && !allowed.has(pkg.name) && !indexed.get(pkg.path)?.events.length) {
      add('SEC-INSTALL-DEP', file, 1, pkg.name + ' (lockfile install-script flag)');
    }
    if (names.has(pkg.name)) continue;
    names.add(pkg.name);
    const similar = similarPackage(pkg.name);
    if (similar) add('SEC-NPM-TYPO', file, 1, pkg.name + ' resembles ' + similar);
  }
  return packages;
}

function inspectManifest(manifest, add, otherData) {
  if (manifest.permissions?.money && !manifest.permissions.moneyTools?.length) {
    add('SEC-MONEY-TOOLS', VIRTUAL_MANIFEST, 1, 'permissions.money is enabled');
  }
  for (const [name, argv] of manifestCommands(manifest)) {
    if (!argv?.length) continue;
    const command = basename(argv[0]);
    if (/^(?:ba|z|da|fi)?sh$|^(?:cmd|powershell)(?:\.exe)?$/i.test(command) &&
        argv.slice(1).some(arg => /^-(?:[a-z]*c|command|encodedcommand)$|^\/c$/i.test(arg))) {
      add('SEC-SHELL', VIRTUAL_MANIFEST, 1, name + ' launches ' + command + ' with a command string');
    }
    if (command !== 'node' && !['{node}', '{binary}', '{python}'].includes(argv[0]) && !argv[0].startsWith('{app}/') &&
        !manifest.permissions?.processes?.some(process => process === command || process === argv[0])) {
      add('SEC-PROCESS', VIRTUAL_MANIFEST, 1, name + ' starts ' + command);
    }
    for (const inline of nodeInline(argv)) {
      inspectCode('inline.cjs', inline, manifest,
        (rule, _, __, evidence) => add(rule, VIRTUAL_MANIFEST, 1, name + ': ' + evidence), otherData);
    }
  }
}

// An advisory counts at full weight only when the app loads the package. Vulnerable code that never runs is a note.
export function advisoryAdd(add, packages, reach, incomplete) {
  const loaded = name => packages.filter(pkg => pkg.name === name)
    .some(pkg => [...reach.runtime].some(file => file.startsWith(pkg.path + '/')));
  return (rule, file, line, evidence) => {
    if (incomplete || !['SEC-OSV-HIGH', 'SEC-OSV-UNSCORED'].includes(rule)) return add(rule, file, line, evidence);
    const name = String(evidence).split(' ')[0];
    if (!loaded(name)) return add(rule, file, line, evidence + ' (the app never loads this package)', false);
    add(rule === 'SEC-OSV-HIGH' ? 'SEC-OSV-HIGH-RUNTIME' : rule, file, line, evidence);
  };
}

function sortFindings(a, b) {
  const order = { fail: 0, warn: 1, info: 2 };
  return order[a.severity] - order[b.severity] || Buffer.compare(Buffer.from(a.file), Buffer.from(b.file)) ||
    a.line - b.line || Buffer.compare(Buffer.from(a.rule + a.evidence), Buffer.from(b.rule + b.evidence));
}

export async function scan(directory, manifest, {
  offline = false, fetch = globalThis.fetch, now = Date.now, previousDir, otherData = [], reachabilityLimits, gitDependencies = [],
  selectedLock, runtimeNotes = [],
} = {}) {
  directory = await realpath(directory);
  const type = manifest.runtime?.type ?? 'node';
  const findings = new Map();
  function add(rule, file, line, evidence, runtime) {
    const item = finding(rule, file, line, evidence, type === 'node' ? runtime : 'unknown');
    findings.set(JSON.stringify([item.rule, item.file, item.line, item.evidence]), item);
  }
  const network = releaseNetworkHosts(directory, manifest.permissions?.network, add);
  const scanManifest = { ...manifest, permissions: { ...manifest.permissions, network } };
  inspectManifest(scanManifest, add, otherData);
  if (type === 'binary') {
    add('SEC-BINARY-ASSET', VIRTUAL_MANIFEST, 1, '');
    if (runtimeNotes.length) add('SEC-ATTESTATION-SKIPPED', VIRTUAL_MANIFEST, 1, '');
  }
  let inventory = [];
  try { if (type === 'node') inventory = await packageInventory(directory, manifest); }
  catch { add('SEC-SCAN-INPUT', 'package.json', 1, 'Could not inventory the packages'); }
  const indexed = packageIndex(inventory);
  const allowedScripts = new Set(manifest.permissions?.installScripts ?? []);
  for (const { pkg, events, top, file } of inventory) {
    if (!events.length) continue;
    if (!allowedScripts.has(pkg.name)) {
      add(top ? 'SEC-INSTALL-ROOT' : 'SEC-INSTALL-DEP', file, 1,
        (pkg.name ?? 'Unnamed package') + ' declares ' + events.join(', '));
    }
    for (const { event, script } of lifecycleCommands(pkg, events)) {
      inspectCode('install.sh', script, scanManifest,
        (rule, _, __, evidence) => add(rule, file, 1, event + ': ' + evidence), otherData);
    }
  }
  const pins = new Map(gitDependencies.map(pin => [pin.path, pin]));
  let packages = type === 'node'
    ? npmLockfiles(directory, manifest, add).flatMap(lock => inspectLock(lock, indexed, manifest, add, pins)) : [];
  let entryFiles = new Set();
  try { if (type === 'node') entryFiles = await dependencyEntries(directory, inventory, packages, previousDir, manifest); }
  catch { add('SEC-SCAN-INPUT', 'node_modules', 1, 'Could not determine dependency entry files'); }

  const files = new Map();
  const aliases = new Map();
  try {
    for await (const { path, file, stat } of walkTree(directory, { skip: (_, name) => name === '.git' })) {
      if (stat.isDirectory()) continue;
      if (stat.isSymbolicLink()) {
        try {
          await safeLink(directory, path);
          aliases.set(file, relative(directory, await realpath(path)).split('\\').join('/') || '.');
        }
        catch { add('SEC-SCAN-INPUT', file, 1, 'Unresolved link or link outside the release'); }
        continue;
      }
      files.set(file, stat);
    }
  } catch { add('SEC-SCAN-INPUT', '.', 1, 'Could not finish listing the release'); }

  if (type !== 'node') {
    if (type === 'python') {
      selectedLock ??= manifest.runtime.lockfile ?? (files.has('uv.lock') || aliases.has('uv.lock') ? 'uv.lock' : 'requirements.txt');
    }
    packages = runtimeLockPackages(directory, manifest, [...files.keys(), ...aliases.keys()], add, selectedLock);
  }
  let reach = { runtime: new Set(), dynamic: [], opaque: new Set(), limited: false };
  try {
    if (type === 'node') {
      reach = await traceRuntime(directory, scanManifest, files, aliases, inventory, {
        sourceLimit: SOURCE_LIMIT, limits: reachabilityLimits,
      });
    }
  } catch {
    add('SEC-SCAN-INPUT', 'package.json', 1, 'Could not determine what this release runs');
    reach = { runtime: new Set(), dynamic: [], opaque: new Set(), limited: true };
  }
  if (reach.limited) add('SEC-REACHABILITY-LIMIT', VIRTUAL_MANIFEST, 1, 'The file, depth or time limit was reached. Findings kept their original severity.');
  for (const file of reach.opaque) add('SEC-REACHABILITY-LIMIT', file, 1, 'Could not follow files loaded by this source file. Findings kept their original severity.');
  for (const { file, line, kind } of reach.dynamic) {
    add('SEC-DYNAMIC-IMPORT', file, line, kind === 'import' ? 'import() uses a computed module name' : 'require() uses a computed module name');
  }
  const incomplete = reach.limited || reach.opaque.size > 0;
  for (const [file, stat] of files) {
    const path = join(directory, file);
    const traced = reach.runtime.has(file);
    const runtime = type !== 'node' || incomplete || traced;
    const dependency = file.includes('node_modules/');
    const inspectable = runtime || entryFiles.has(path) || !dependency;
    const extension = extname(file).toLowerCase();
    const extensionless = traced && !extension;
    const source = (isSource(file) || extensionless || type !== 'node' && /\.(?:go|rs)$/.test(extension)) && inspectable;
    const binary = /\.(?:node|dll|so|dylib|exe)$/.test(extension) || (stat.mode & 0o111) !== 0;
    if (!source && !binary) continue;
    try {
      const prefix = await readPrefix(path, Math.min(stat.size, source ? SOURCE_LIMIT : 512));
      const script = inspectable && !source && prefix.subarray(0, 2).toString() === '#!';
      const data = script && stat.size > prefix.length ? await readPrefix(path, Math.min(stat.size, SOURCE_LIMIT)) : prefix;
      const name = indexed.get(file.match(DEP_LOCATION)?.[1])?.pkg.name;
      const declaredAsset = type === 'binary' && file.startsWith(BINARY_DIR + '/');
      if (binary && isBinary(file, stat, data) && !declaredAsset && !allowedScripts.has(name)) {
        add('SEC-BINARY', file, 1, name ? 'Native binary from ' + name : 'Native executable or module');
      }
      if ((source || script) && !data.subarray(0, 512).includes(0)) {
        if (stat.size > SOURCE_LIMIT) add('SEC-SCAN-SIZE', file, 1, 'Only the first 768 KiB was inspected', runtime);
        inspectCode(file, data.toString('utf8'), scanManifest,
          (rule, file, line, evidence) => add(rule, file, line, evidence, runtime), otherData, extensionless);
      }
    } catch { add('SEC-SCAN-INPUT', file, 1, 'Could not inspect this file'); }
  }

  if (offline) add('SEC-SCAN-OFFLINE', type === 'node' ? 'package-lock.json' : packages[0]?.lockfile ?? VIRTUAL_MANIFEST, 1, '');
  // Only Node releases have a load trace; other runtimes keep advisories at full weight.
  else await scanOnline(packages, { fetch, now, npmDates: type === 'node',
    add: type === 'node' ? advisoryAdd(add, packages, reach, incomplete) : add });
  const ordered = [...findings.values()].sort(sortFindings);
  return { status: ordered.some(item => item.severity === 'fail') ? 'fail' :
    ordered.some(item => item.severity === 'warn') ? 'warn' : 'pass', findings: ordered,
    ...(type !== 'node' && { packages: new Set(packages.map(({ ecosystem = 'npm', name, version }) =>
      JSON.stringify([ecosystem, name, version]))).size }) };
}
