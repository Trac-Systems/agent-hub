import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const WINDOWS_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const BACKOFF_MS = [100, 200, 400, 800];

export async function renameInstallPath(source, destination, {
  platform = process.platform, move = rename, wait = delay,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await move(source, destination); }
    catch (error) {
      if (platform !== 'win32' || !WINDOWS_BUSY.has(error.code)) throw error;
      if (attempt === BACKOFF_MS.length) {
        throw new Error('Windows could not move the release files.', { cause: error });
      }
      await wait(BACKOFF_MS[attempt]);
    }
  }
}
