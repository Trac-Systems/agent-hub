// Things buttons do. Buttons act directly on the hub; open-ended work goes to the agent via the inbox.
import { api } from './api.js';
import { getState, setState, toast } from './store.js';
import { go } from './router.js';
import { KEEP_MS, kindOf } from './handoff.js';

export async function refreshState() {
  try { setState({ hub: await api.get('/api/state') }); } catch (e) { if (e.status === 401) setState({ locked: true }); }
}
export async function refreshLibrary() {
  try { setState({ library: await api.get('/api/library') }); } catch { /* shown as empty */ }
}
// App icons as data URLs, by app id (installed apps and library apps that have one). Others keep their letter tile.
export async function refreshIcons() {
  try { setState({ icons: await api.get('/api/icons') }); } catch { /* letter tiles */ }
}
// GET /api/sources. `failed` keeps the last error so the Sources tab can say what went wrong.
export async function refreshSources() {
  try { setState({ sources: await api.get('/api/sources') }); } catch (e) {
    if (!Array.isArray(getState().sources)) setState({ sources: { failed: e.message } });
  }
}
export async function refreshUpdates() {
  try { setState({ updates: await api.get('/api/updates') }); } catch { /* ignore */ }
}
export async function refreshApprovals() {
  try { setState({ approvals: await api.get('/api/approvals') }); } catch { /* ignore */ }
}

export async function refreshKeys() {
  try { setState({ keys: await api.get('/api/keys') }); } catch (e) {
    if (!getState().keys || getState().keys.failed) setState({ keys: { failed: e.message, apps: [], archives: [], requests: [] } });
  }
}

export async function refreshInbox() {
  try { const at = Date.now(); setState({ inbox: await api.get('/api/inbox'), inboxAt: at }); } catch { /* ignore */ }
}
export async function refreshConnect() {
  if (getState().connect.length) return;
  try { setState({ connect: await api.get('/api/connect') }); } catch { /* ignore */ }
}

export async function startApp(h) {
  try {
    const r = await api.post(`/api/app/${h.id}/start`);
    toast(r.message || `Starting ${h.name}…`);
  } catch (e) { toast(e.message, { error: true }); }
}

export async function stopApp(h, force = false) {
  try {
    const r = await api.post(`/api/app/${h.id}/stop`, force ? { force: true } : {});
    toast(r.message || `${h.name} stopped`);
    return r;
  } catch (e) {
    toast(e.body?.message || e.message, { error: true, ms: 5000 });
    return e.body;
  }
}

export async function answerApproval(a, approve) {
  try {
    const r = await api.post(`/api/approvals/${a.id}`, { approve });
    toast(r.message || (approve ? 'Approved' : 'Declined'));
    refreshApprovals();
  } catch (e) { toast(e.message, { error: true }); }
}

// The short line a user pastes into a fresh agent chat for an inbox request.
export function pasteLine(text) {
  const t = String(text || '').trim();
  const m = /^Review the (install|update) for "([^"]+)"/.exec(t) || /^(install|update|uninstall) (.+?) with (?:AgentHub|hub_uninstall)\b/i.exec(t);
  return m ? `Use AgentHub to ${m[1].toLowerCase()} ${m[2]}` : `Use AgentHub: ${t}`;
}

// Requests this page queued, so the page can show where each one is until the agent has it (lib/handoff.js).
// Kept in localStorage so a reload keeps the state on the install sheet and in the indicator.
const HANDOFFS = 'agent-hub.handoffs';
export function loadHandoffs() {
  try {
    const list = JSON.parse(localStorage.getItem(HANDOFFS) || '[]');
    return Array.isArray(list) ? list.filter((e) => e && typeof e.id === 'string' && Date.now() - e.at < KEEP_MS) : [];
  } catch { return []; }
}
function saveHandoffs(list) {
  try { localStorage.setItem(HANDOFFS, JSON.stringify(list)); } catch { /* the page still tracks them until reload */ }
}
export function setHandoffs(fn) {
  setState((s) => {
    const handoffs = fn(s.handoffs).filter((e) => Date.now() - e.at < KEEP_MS).slice(-30);
    saveHandoffs(handoffs);
    return { handoffs };
  });
}
export const trackHandoff = (entry) => setHandoffs((list) => [...list.filter((e) => e.id !== entry.id), entry]);
export const patchHandoff = (id, patch) => setHandoffs((list) => list.map((e) => (e.id === id ? { ...e, ...patch } : e)));
export const forgetHandoff = (id) => setHandoffs((list) => list.filter((e) => e.id !== id));

export async function removeRequest(id) {
  try { await api.del('/api/inbox/' + id); } catch (e) { toast(e.message, { error: true }); return; }
  forgetHandoff(id);
  refreshState(); refreshInbox();
}

// Always queues, and returns the request id (or null). The page then shows the next step where the user clicked:
// `inline` callers (the install sheet, panel forms) draw it themselves; otherwise the global indicator opens. With no
// agent connected a sheet shows the line to paste and the connect commands, unless the caller shows those too.
export async function askAgent(text, appId, line, { inline = false, noAgentSheet = !inline, kind, target, name } = {}) {
  try {
    const r = await api.post('/api/inbox', { text, appId: appId || undefined });
    const k = kind ? { kind, target } : kindOf(text);
    const pasted = line || pasteLine(text);
    if (r?.id) trackHandoff({ id: r.id, at: Date.now(), text, line: pasted, appId: appId || null, name, ...k });
    const agents = getState().hub?.agents || [];
    if (!agents.length && noAgentSheet) setState({ handoff: { line: pasted, id: r?.id } });
    else if (agents.length && !inline) setState({ dockOpen: true });
    refreshInbox();
    return r?.id || true;
  } catch (e) { toast(e.message, { error: true }); return null; }
}
export const closeHandoff = () => setState({ handoff: null });

export async function getPrompt(action, id) {
  try { return (await api.get(`/api/prompt?action=${encodeURIComponent(action)}&id=${encodeURIComponent(id)}`)).text; } catch { return ''; }
}

// The hub checks either the confirmed amount and unit or a plain confirmation.
export async function callTool(appId, tool, args, confirm) {
  try {
    const r = await api.post(`/api/app/${appId}/call`, confirm ? { tool, args, confirm } : { tool, args });
    toast(r.message || 'Done');
    setState((s) => ({ detailTick: s.detailTick + 1 }));
    return r;
  } catch (e) { toast(e.message, { error: true }); return null; }
}

const base = () => (location.hash.replace(/^#/, '') || '/').split('?')[0];
export const openInstall = (id) => go(`${base()}?install=${encodeURIComponent(id)}`);
export const openUpdate = (id) => go(`${base()}?update=${encodeURIComponent(id)}`);
export const openPalette = (prefill = '') => setState({ overlay: { type: 'palette', prefill } });
export const closeOverlay = () => {
  const o = getState().overlay;
  if (o && (o.type === 'install' || o.type === 'update')) go(base());
  setState({ overlay: null });
};
