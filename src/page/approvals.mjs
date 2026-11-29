import { randomUUID } from 'node:crypto';
import { hideCredentials } from '../secrets/public-data.mjs';
import { httpError } from './server.mjs';

const alreadyAnswered = 'This approval was already answered.';

function moneyAmount(args) {
  const potential = args.amount ?? args.qty ?? args.quantity ?? args.value ?? args.units;
  const value = potential?.value ?? potential;
  const unit = potential?.unit ?? args.unit ?? args.asset ?? args.currency ?? args.symbol;
  return {
    value: typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) ? String(value) : '',
    unit: typeof unit === 'string' && /^[\w.-]{1,24}$/.test(unit) ? unit : '',
  };
}

export function createApprovals({ emit, redact, timeout = 120_000 }) {
  const pending = new Map();
  const answered = new Set();

  return {
    list: () => [...pending.values()].map(({ entry }) => entry),
    request({ id: appId, name, tool, args = {}, signal, ask }) {
      signal?.throwIfAborted();
      const id = randomUUID();
      const safeArgs = hideCredentials(redact(args));
      const amount = moneyAmount(safeArgs);
      const detail = Object.keys(safeArgs).length ? ' ' + JSON.stringify(safeArgs).slice(0, 400) : '';
      const entry = { id, appId, tool, summary: `Allow ${name} to use ${tool}?${detail}`, amount, at: new Date().toISOString() };

      return new Promise(resolve => {
        const prompt = new AbortController();
        const cancelled = () => settle(false, signal.reason);
        const timer = setTimeout(() => settle(false, new Error('The approval expired.')), timeout).unref();
        function settle(approve, reason) {
          if (!pending.delete(id)) return false;
          signal?.removeEventListener('abort', cancelled);
          clearTimeout(timer);
          answered.add(id);
          if (answered.size > 500) answered.delete(answered.values().next().value);
          if (reason) prompt.abort(reason);
          emit('approval', { id, done: true });
          resolve(approve);
          return true;
        }
        signal?.addEventListener('abort', cancelled, { once: true });
        pending.set(id, { entry, settle });
        emit('approval', { id });
        if (ask) {
          // A client may stop supporting elicitation while the owner still has the page open.
          Promise.resolve().then(() => {
            prompt.signal.throwIfAborted();
            return ask(name, tool, prompt.signal, entry.summary);
          }).then(approve => settle(approve === true)).catch(() => {});
        }
      });
    },
    answer(id, approve) {
      const item = pending.get(id);
      if (!item) throw httpError(answered.has(id) ? 409 : 404, answered.has(id) ? alreadyAnswered : 'Approval not found.');
      item.settle(approve, new Error(alreadyAnswered));
      return item.entry;
    },
    close() {
      for (const { settle } of pending.values()) settle(false, new Error('AgentHub is stopping.'));
    },
  };
}
