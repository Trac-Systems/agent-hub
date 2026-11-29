import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { bundledRegistry, BUNDLED_REGISTRY } from '../src/sources/registry.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const filename = 'agent-hub.mcpb';
const mcpb = ['exec', '--yes', '--ignore-scripts', '--package=@anthropic-ai/mcpb@2.1.2', '--', 'mcpb'];
const runtime = [
  'package.json', 'package-lock.json', 'bin/agent-hub.mjs', 'src',
  'registry/index.json', 'registry/index.json.sig', 'schema/agenthub.v1.schema.json',
  'page/index.html', 'page/app.js', 'page/styles.css', 'page/theme-boot.js',
  'page/assets', 'page/components', 'page/lib', 'page/vendor',
];
const excluded = [
  '**/test/**', '**/tests/**', '**/__tests__/**', '**/fixtures/**', '**/__fixtures__/**', '**/shots/**',
  '**/*.test.*', '**/*.spec.*', '**/.env*', '**/.npmrc', '**/*.pem', '**/*.key',
];

function npm(directory, cache, label, ...args) {
  const installer = process.env.npm_execpath;
  const [command, argv] = installer ? [process.execPath, [installer]] : ['npm', []];
  const result = spawnSync(command, [
    ...argv, '--cache', cache, '--userconfig', join(directory, '.empty-userconfig'),
    '--globalconfig', join(directory, '.empty-globalconfig'), ...args,
  ], { cwd: directory, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw new Error(label + ' failed.');
}

async function pack() {
  await bundledRegistry(BUNDLED_REGISTRY);
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const entry = metadata.bin['agent-hub'];
  const manifest = {
    manifest_version: '0.3',
    name: metadata.name,
    display_name: 'AgentHub',
    version: metadata.version,
    description: metadata.description,
    author: { name: 'Trac Systems' },
    license: metadata.license,
    server: {
      type: 'node',
      entry_point: entry,
      mcp_config: { command: 'node', args: ['${__dirname}/' + entry, 'mcp'] },
    },
    tools_generated: true,
    prompts_generated: true,
    compatibility: { runtimes: { node: metadata.engines.node } },
  };
  await mkdir(dist, { recursive: true });
  const work = await mkdtemp(join(dist, '.desktop-'));
  try {
    const stage = join(work, 'bundle');
    const archive = join(work, filename);
    const cache = join(work, 'npm-cache');
    await Promise.all(runtime.map(path => cp(join(root, path), join(stage, path), { recursive: true })));
    await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(join(stage, '.mcpbignore'), excluded.join('\n') + '\n');
    npm(stage, cache, 'Installing the locked production dependencies', 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund');
    const smoke = spawnSync(process.execPath, [join(stage, entry), 'version'], {
      cwd: stage, env: { ...process.env, AGENT_HUB_HOME: join(work, 'smoke-home') }, encoding: 'utf8', windowsHide: true,
    });
    if (smoke.status !== 0 || smoke.stdout.trim() !== metadata.version) {
      throw new Error('The staged AgentHub could not start. ' + (smoke.stderr || smoke.error?.message || ''));
    }
    npm(work, cache, 'MCPB manifest validation', ...mcpb, 'validate', join(stage, 'manifest.json'));
    npm(work, cache, 'MCPB packaging', ...mcpb, 'pack', stage, archive);
    await rename(archive, join(dist, filename));
    console.log('Built dist/' + filename);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

try { await pack(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
