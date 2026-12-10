// agent-hub inbox wait: returns as soon as an AgentHub request is waiting (a page request or a task the person started
// in an app). Agents that can run background commands (Claude Code) keep it running, so a request reaches the agent
// within seconds instead of waiting for its next AgentHub tool call. It only counts requests: it never claims one and
// never prints request text. The agent claims them with hub_inbox, where the normal safety rules apply.
import { setTimeout as sleep } from 'node:timers/promises';
import { readInboxState } from './daemon/services.mjs';

export const INBOX_POLL_MS = 2000;

export function waitingRequests(paths) {
  try { return readInboxState(paths).items.length; } catch { return 0; }
}

export async function waitForInbox(paths, { timeoutMs = 0, every = INBOX_POLL_MS, signal, now = Date.now } = {}) {
  const until = timeoutMs > 0 ? now() + timeoutMs : Infinity;
  for (;;) {
    const waiting = waitingRequests(paths);
    if (waiting > 0) return { waiting };
    if (now() >= until) return { waiting: 0 };
    await sleep(Math.min(every, Math.max(1, until - now())), undefined, { signal });
  }
}

export function inboxWaitText({ waiting }, minutes) {
  if (waiting > 0) {
    return `${waiting} AgentHub ${waiting === 1 ? 'request is' : 'requests are'} waiting. Call hub_inbox now and handle ` +
      `${waiting === 1 ? 'it' : 'them'}, then start agent-hub inbox wait again in the background.`;
  }
  return `No AgentHub request arrived in ${minutes} min. Start agent-hub inbox wait again in the background.`;
}
