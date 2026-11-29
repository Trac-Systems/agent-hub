import { randomUUID } from 'node:crypto';
import { writeJsonAtomic } from '../state.mjs';
import { readInbox } from '../daemon/services.mjs';

export function createInbox(paths, changed) {
  const read = () => readInbox(paths);
  function write(items) {
    writeJsonAtomic(paths.inbox, items);
    changed();
  }
  return {
    read,
    enqueue({ text, appId }) {
      const item = { id: randomUUID(), at: new Date().toISOString(), appId: appId ?? null, text };
      write([...read(), item]);
      return item;
    },
    remove(id) {
      const items = read();
      const remaining = items.filter(item => item.id !== id);
      if (remaining.length !== items.length) write(remaining);
    },
    take() {
      const items = read();
      if (items.length) write([]);
      return items;
    },
  };
}
