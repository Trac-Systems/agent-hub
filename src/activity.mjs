import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hidePrivateLinks } from './secrets/public-data.mjs';
import { hubPaths } from './paths.mjs';

export function createActivity(paths = hubPaths(), { now = () => new Date(), redact = value => value, onAppend = () => {} } = {}) {
  let pending = Promise.resolve();
  return {
    logActivity({ kind, appId, text, money, agent, amount, eventId }) {
      const row = redact({ time: new Date(now()).toISOString(), kind, appId, text: typeof text === 'string' ? hidePrivateLinks(text) : text, money, agent, amount, eventId });
      const write = pending.then(async () => {
        if (eventId) {
          const contents = await readFile(paths.activity, 'utf8').catch(error => {
            if (error.code === 'ENOENT') return '';
            throw error;
          });
          if (contents.includes(JSON.stringify('eventId') + ':' + JSON.stringify(eventId))) return;
        }
        await mkdir(dirname(paths.activity), { recursive: true, mode: 0o700 });
        await appendFile(paths.activity, JSON.stringify(row) + '\n', { mode: 0o600 });
        onAppend(row);
      });
      pending = write.catch(() => {});
      return write;
    },
    async readActivity({ limit = 50, kind, filter = () => true } = {}) {
      await pending;
      if (limit === 0) return [];
      const contents = await readFile(paths.activity, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const rows = [];
      for (const line of contents.trimEnd().split('\n').reverse()) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row !== 'object') continue;
        if ((kind === undefined || row.kind === kind) && filter(row)) rows.push(row);
        if (rows.length >= limit) break;
      }
      return rows;
    },
  };
}

const defaultActivity = createActivity();
export const { logActivity, readActivity } = defaultActivity;
