import { startDaemon } from './index.mjs';
import { hubPaths } from '../paths.mjs';
import { selfTest } from '../updates/self-test.mjs';

const [action, expected] = process.argv.slice(2);
const paths = hubPaths();
try {
  if (action === '--self-test') {
    const result = await selfTest(paths, expected);
    process.stdout.write(JSON.stringify(result) + '\n');
  } else {
    await startDaemon({ paths, handoffId: action });
  }
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
}
