// Things buttons do. Buttons act directly on the hub; open-ended work goes to the agent via the inbox.
import { api } from './api.js';
import { getState, setState, toast } from './store.js';
import { go } from './router.js';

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
  try { setState({ inbox: await api.get('/api/inbox') }); } catch { /* ignore */ }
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

export function sentTo(agents) {
  const names = agents.map((a) => a.name);
  return names.length === 1
    ? `Sent to ${names[0]}. It picks this up at its next turn.`
    : `Sent to ${names.slice(0, -1).join(', ')} and ${names.at(-1)}. The first to look picks this up at its next turn.`;
}

// Always queues. With an agent connected a toast says who gets it; without one a sheet shows the line to paste.
export async function askAgent(text, appId, line) {
  try {
    await api.post('/api/inbox', { text, appId: appId || undefined });
    const agents = getState().hub?.agents || [];
    if (agents.length) toast(sentTo(agents), { ms: 4200 });
    else setState({ handoff: { line: line || pasteLine(text) } });
    refreshInbox();
    return true;
  } catch (e) { toast(e.message, { error: true }); return false; }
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
