// Page requests on their way to the agent: what the page queued, where each one is, and what the user should do next.
// Pure functions here (tested in test/page-handoff.test.mjs); the store glue is in actions.js, the views in
// components/handoff.js.
//
// Delivery fields come from the hub (page/API.md, "Inbox"): per request `delivery` = queued | pushed | seen | handled
// with `pushedTo`, `pushedAt`, `seenAt`, `handledAt`; per agent `canReceiveInboxPush`. An older hub sends none of
// them: every request then reads as `queued`, and a request that left the inbox was read by the agent.

/** The exact line the user tells a connected agent. */
export const INBOX_LINE = 'Check the AgentHub inbox';
/** After a push, how long the page waits for the agent to read the request before it shows the line anyway. */
export const PUSH_GRACE_MS = 20_000;
/** How long a request stays in the global indicator once the agent has it, and once it is done. */
export const ON_IT_MS = 12_000;
export const DONE_MS = 6_000;
/** Requests older than this are forgotten by the page (the hub keeps its own record). */
export const KEEP_MS = 2 * 60 * 60_000;

const STATES = new Set(['queued', 'pushed', 'seen', 'handled', 'removed']);
const time = (v) => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : undefined; };

/** One request's delivery, from whatever the hub sent. Absent or unknown fields read as `queued`. */
export function deliveryOf(record) {
  if (!record) return { state: 'queued' };
  const d = record.delivery;
  const raw = typeof d === 'string' ? d : d && typeof d === 'object' ? d.state || d.status : undefined;
  const o = d && typeof d === 'object' ? d : {};
  const out = {
    state: STATES.has(raw) ? raw : 'queued',
    to: record.pushedTo || o.pushedTo || o.client || o.to || undefined,
    pushedAt: time(record.pushedAt || o.pushedAt),
    seenAt: time(record.seenAt || o.seenAt),
    handledAt: time(record.handledAt || o.handledAt),
    removedAt: time(record.removedAt || o.removedAt),
  };
  // A later timestamp wins over a stale state word. A removed request was never claimed by an agent.
  if (out.removedAt) out.state = 'removed';
  else if (out.handledAt) out.state = 'handled';
  else if (out.seenAt && out.state !== 'handled') out.state = 'seen';
  else if (out.pushedAt && out.state === 'queued') out.state = 'pushed';
  return out;
}

/** Agents that can be woken by the hub (Claude Code channels and the like). */
export const canPush = (a) => !!(a && (a.canReceiveInboxPush ?? a.push ?? a.canPush));

const KNOWN = { 'claude-code': 'Claude Code', 'claude-ai': 'Claude Desktop', 'claude-desktop': 'Claude Desktop', codex: 'Codex', 'codex-mcp-client': 'Codex' };
/** MCP client names as people know them ("claude-code" → "Claude Code"). */
export const agentLabel = (name) => KNOWN[String(name || '').toLowerCase()] || name || 'your agent';

export function nameList(names) {
  const n = [...new Set(names.filter(Boolean))];
  if (n.length <= 1) return n[0] || '';
  return n.slice(0, -1).join(', ') + ' and ' + n.at(-1);
}

/** What a request is about, from its text: the install and update prompts name the app. */
export function kindOf(text) {
  const t = String(text || '');
  const m = /^Review the (install|update) for "([^"]+)"/.exec(t) || /^(install|update) (.+?) with AgentHub\b/i.exec(t);
  return m ? { kind: m[1].toLowerCase(), target: m[2] } : { kind: 'ask' };
}

/**
 * Where one request is, and what the user sees.
 *   phase: 'no-agent' | 'tell' | 'sent' | 'nudge' | 'on-it' | 'done'
 *   tell = show the line to tell the agent; wait = still waiting for the agent.
 * ctx.record: the hub's record for this id (pending or history), or undefined when the hub no longer lists it.
 * ctx.listed: whether the page has read the inbox since this request was queued (only then a missing record means
 *   the agent took it).
 * ctx.staging: the install or update this request started, if the agent got that far.
 */
export function phaseOf(entry, { record, listed = true, agents = [], staging, now = Date.now() } = {}) {
  const names = agents.map((a) => agentLabel(a.name));
  const base = { names, tell: false, wait: false };
  if (staging) {
    if (staging.step === 'done') return { ...base, phase: 'done', staging };
    if (staging.step === 'failed') return { ...base, phase: 'done', failed: true, staging };
    return { ...base, phase: 'on-it', staging };
  }
  if (!record && listed) {
    // Gone from the hub: an older hub drops a request once the agent reads it.
    return { ...base, phase: 'on-it' };
  }
  const d = deliveryOf(record);
  if (d.state === 'removed') return { ...base, phase: 'done', removed: true, delivery: d };
  if (d.state === 'handled') return { ...base, phase: 'done', delivery: d };
  if (d.state === 'seen') return { ...base, phase: 'on-it', delivery: d, agent: d.to && agentLabel(d.to) };
  if (!agents.length) return { ...base, phase: 'no-agent', tell: true, wait: true, delivery: d };
  if (d.state === 'pushed') {
    const since = now - (d.pushedAt ?? entry.at ?? now);
    const agent = agentLabel(d.to || agents.find(canPush)?.name || agents[0].name);
    return since < PUSH_GRACE_MS
      ? { ...base, phase: 'sent', wait: true, delivery: d, agent, left: PUSH_GRACE_MS - since }
      : { ...base, phase: 'nudge', tell: true, wait: true, delivery: d, agent };
  }
  return { ...base, phase: 'tell', tell: true, wait: true, delivery: d };
}

/** Whether a request still belongs in the global indicator, given when the page first saw it reach its phase. */
export function visible(entry, p, now = Date.now()) {
  if (p.phase === 'done') return now - (entry.doneAt ?? now) < DONE_MS;
  if (p.phase === 'on-it') return !p.staging && now - (entry.onItAt ?? now) < ON_IT_MS;
  return true;
}

/** The hub's record for a request: from the state's inboxItems (pending and history) or the pending list. */
export function recordFor(id, hub, inbox) {
  return hub?.inboxItems?.find((r) => r.id === id) || inbox?.find((r) => r.id === id);
}

/** The install or update a request started: the newest one for that app and kind. */
export function stagingFor(entry, hub) {
  if (entry.kind !== 'install' && entry.kind !== 'update') return undefined;
  return (hub?.installs || []).filter((i) => i.kind === entry.kind && (i.id === entry.target || i.name === entry.target)).pop();
}

/** Short state words for one request in a list. */
export function stateText(p, kind = 'ask') {
  switch (p.phase) {
    case 'no-agent': return 'Waiting for an agent to connect';
    case 'tell': return 'Waiting for your agent';
    case 'sent': return `Sent to ${p.agent} automatically`;
    case 'nudge': return `Sent to ${p.agent}, not picked up yet`;
    case 'on-it': return p.staging ? stepText(p.staging, kind) : `${p.agent || 'Your agent'} is on it`;
    case 'done': return p.removed ? 'Removed before your agent read it' : p.failed ? 'Stopped. Nothing was installed.' : 'Done';
    default: return '';
  }
}

const STEP = { fetch: 'fetching the release', scan: 'the hub is scanning it', review: 'reviewing the code', confirm: 'ready for your OK', start: 'starting it' };
export function stepText(s, kind) {
  if (s.step === 'confirm') return 'Reviewed. Waiting for your OK';
  return `Your agent is on it: ${STEP[s.step] || (kind === 'update' ? 'updating' : 'installing')}`;
}

/** The lead sentence for a kind of request. */
export const leadFor = (kind) => (kind === 'install' ? 'Your agent does the review and install.' : kind === 'update' ? 'Your agent does the review and update.' : 'Your agent takes it from here.');
