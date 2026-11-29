#!/usr/bin/env node
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hubPaths } from '../src/paths.mjs';
import { currentDirectory } from '../src/updates/hub-launch.mjs';

try {
  const entry = join(currentDirectory(hubPaths()), 'src', 'cli.mjs');
  const { cli } = await import(pathToFileURL(entry).href);
  await cli();
} catch (error) {
  process.stderr.write((error.message ?? 'AgentHub could not complete the command.') + '\n');
  process.exitCode = 1;
}
