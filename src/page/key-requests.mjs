import { randomUUID } from 'node:crypto';
import { KeysError } from '../keys/error.mjs';

export const keysHandoff = 'Open the AgentHub page → Keys to finish';
const lifetime = 24 * 60 * 60_000;

export function createKeyRequests(changed, now = Date.now) {
  const pending = new Map();
  function list() {
    for (const [id, request] of pending) if (request.expires <= now()) pending.delete(id);
    return [...pending.values()].map(({ expires, ...request }) => request);
  }

  return {
    list,
    create(action, selection = {}) {
      list();
      if (pending.size >= 100) throw new KeysError('The Keys page has too many pending requests.');
      const id = randomUUID();
      const time = now();
      pending.set(id, { id, action, selection, at: new Date(time).toISOString(), expires: time + lifetime });
      changed();
      return { requestId: id, message: keysHandoff };
    },
    require(id, action) {
      if (id === undefined) return;
      list();
      const item = pending.get(id);
      if (item?.action !== action) throw new KeysError('This Keys request expired or was dismissed.');
      return item;
    },
    remove(id) {
      if (pending.delete(id)) changed();
    },
  };
}
