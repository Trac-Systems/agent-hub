import { trustLabel } from '../sources/reviewed.mjs';
import { getPath, expandString } from '../manifest/expand.mjs';
import { runtimeVars } from '../supervisor/runtime.mjs';
import { prefixedName } from '../gateway/index.mjs';
import { hideCredentials, hidePrivateLinks } from '../secrets/public-data.mjs';
import { object } from './server.mjs';

// Browser features an app's own dashboard page may use inside the hub's frame (manifest dashboard.allow).
const FRAME_FEATURES = ['microphone', 'camera', 'display-capture', 'autoplay', 'fullscreen'];
export function dashboardAllow(manifest) {
  const list = manifest?.dashboard?.allow;
  return Array.isArray(list) ? FRAME_FEATURES.filter(feature => list.includes(feature)) : [];
}

export function activityView(row) {
  const kind = row.money === true ? 'money' : ({
    tool: row.agent ? 'agent' : 'app', install: 'app', 'install-failed': 'security',
    rollback: 'update', 'update-failed': 'update', uninstall: 'app', cleanup: 'app',
  })[row.kind] ?? row.kind;
  return { at: row.at ?? row.time, appId: row.appId ?? null, kind, text: hidePrivateLinks(row.text ?? ''), agent: row.agent, amount: row.amount };
}

export function releaseNotes(notes) {
  if (Array.isArray(notes)) return notes;
  return String(notes ?? '').split(/\r?\n/).flatMap(line => {
    const text = line.trim().replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+)+/, '').trim();
    if (!text) return [];
    const kind = /\bsecur|\bCVE-/i.test(text) ? 'security' : /\bbreaking\b/i.test(text) ? 'breaking'
      : /\b(?:new|add|introduce)/i.test(text) ? 'new' : 'fix';
    return [{ kind, text }];
  });
}

export function updateView(row) {
  const breaking = row.breaking ?? row.compat?.breaking;
  return { id: row.id, name: row.name, from: row.from ?? row.currentVersion, to: row.to ?? row.version,
    security: Boolean(row.security), breaking: breaking === true ? 'This release cannot talk to older peers.' : breaking || false,
    notes: releaseNotes(row.notes ?? row.releaseNotes), compat: row.compat?.peers ?? (typeof row.compat === 'string' ? row.compat : ''),
    ...(row.kind === 'hub' && { kind: row.kind, message: row.message, status: row.status, waitingFor: row.waitingFor }),
    ...(row.requiresAgentHub && { requiresAgentHub: row.requiresAgentHub, hubUpdate: row.hubUpdate }),
  };
}

export function settingsView(entry) {
  return { autostart: Boolean(entry.settings?.autostart), moneyApproval: entry.manifest.permissions?.money
    ? entry.settings?.moneyApproval ?? 'agent' : null, hold: Boolean(entry.hold) };
}

export function logsView(log) {
  return log.split(/\r?\n/).filter(Boolean).map(line => {
    const match = /^(?:\[?(?:\d{4}-\d\d-\d\d[T ])?(\d\d:\d\d:\d\d)(?:\.\d+)?Z?\]?\s+)?(?:\[?(info|warn(?:ing)?|error|fatal)\]?[:\s]+)?(.*)$/i.exec(line);
    if (!match) return { t: '', level: 'info', msg: line };
    const [, t = '', level = '', msg] = match;
    return { t, level: /^(error|fatal)$/i.test(level) ? 'error' : /^warn/i.test(level) ? 'warn' : 'info', msg };
  });
}

export function toolData(result) {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find(item => item.type === 'text')?.text;
  try { return JSON.parse(text); } catch { return text; }
}

const scalar = value => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

// The open app page reloads its panels every few seconds, so a panel never carries more than this many rows or items.
// The page draws them in steps and says how many the app had in total.
export const PANEL_ROWS_MAX = 1000;
const capped = (list, field) => list.length > PANEL_ROWS_MAX
  ? { list: list.slice(0, PANEL_ROWS_MAX), extra: { [field]: list.length } } : { list, extra: {} };

function normalizeData(type, data) {
  switch (type) {
    case 'number':
      if (object(data) && scalar(data.value)) return data;
      return scalar(data) ? { value: data } : undefined;
    case 'list': {
      const all = Array.isArray(data) ? data : data?.items;
      if (!Array.isArray(all)) return;
      const { list: items, extra } = capped(all, 'itemsTotal');
      return { ...(!Array.isArray(data) && data), ...extra, items: items.map(item => object(item)
        ? { ...item, title: item.title ?? item.name ?? item.asset ?? item.id ?? '', text: item.text ?? item.description ?? '' }
        : { title: String(item ?? ''), text: '' }) };
    }
    case 'table': {
      const all = Array.isArray(data) ? data : data?.rows;
      if (!Array.isArray(all)) return;
      const { list: rows, extra } = capped(all, 'rowsTotal');
      const entries = rows.map(row => object(row) ? row : { value: row });
      const columns = data.columns ?? [...new Set(entries.flatMap(row => Object.keys(row)))].map(key => ({ key, label: key }));
      return { ...(!Array.isArray(data) && data), ...extra, columns, rows: entries.map(row => Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, value == null || scalar(value) || columns.some(col => col.key === key && col.format === 'chip')
          ? value : JSON.stringify(value)]),
      )) };
    }
    case 'chart':
      return Array.isArray(data?.series?.[0]?.points) ? data : undefined;
    case 'timeline': {
      const all = object(data) && Array.isArray(data.items) ? data.items : Array.isArray(data) ? data : undefined;
      if (!all) return;
      const { list: items, extra } = capped(all, 'itemsTotal');
      return { ...(!Array.isArray(data) && data), ...extra, items };
    }
    case 'form':
      return Array.isArray(data?.fields) && (data.submit?.to === 'tool' ? typeof data.submit.tool === 'string'
        : typeof data.submit?.template === 'string') ? data : undefined;
    case 'kv':
    case 'checks':
      return object(data) && Array.isArray(data.items) ? { ...data, items: data.items.slice(0, PANEL_ROWS_MAX) } : undefined;
    case 'status':
      return object(data) && typeof data.state === 'string' && typeof data.label === 'string' ? data : undefined;
  }
}

async function httpPanel(url, fetch) {
  const address = URL.parse(url);
  if (!address || !['http:', 'https:'].includes(address.protocol) || address.username || address.password) return;
  const signal = AbortSignal.timeout(3000);
  const response = await fetch(address, { signal, redirect: 'error' });
  if (!response.ok) { await response.body?.cancel(); return; }
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 512 * 1024) return;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

export async function panelViews(entry, status, { gateway, fetch, actionsOnly = false }) {
  const panels = (entry.manifest.panels ?? []).filter(({ type }) => !actionsOnly || ['status', 'list', 'form'].includes(type));
  const resolved = await Promise.all(panels.map(async ({ type, title, source, tab, wide }) => {
    try {
      let value;
      if (source.status) value = getPath(status, source.status);
      else if (source.tool) {
        const result = await gateway.callTool({ name: prefixedName(entry.manifest, source.tool), arguments: source.args ?? {} },
          { panel: true, appId: entry.manifest.id, signal: AbortSignal.timeout(3000) });
        if (!result.isError) value = toolData(result);
      } else if (source.http) {
        value = await httpPanel(expandString(source.http, runtimeVars(entry)), fetch);
      }
      value = hideCredentials(value);
      if (source.path) value = getPath(value, source.path);
      const data = normalizeData(type, value);
      return data && { type, title, data, tab, wide };
    } catch { return undefined; }
  }));
  return resolved.filter(Boolean);
}

export function panelActions(panels) {
  return panels.flatMap(({ type, data }) => {
    if (type === 'status') return data.action ? [data.action] : [];
    if (type === 'list') return data.items.flatMap(item => Array.isArray(item.actions) ? item.actions : []);
    // A form with submit.to 'tool' calls that tool with the form's values; money tools need submit.money (callPanelTool).
    if (type === 'form' && data.submit?.to === 'tool') {
      const { money } = data.submit;
      return [{ tool: data.submit.tool, form: true,
        ...(object(money) && typeof money.field === 'string' && typeof money.unit === 'string' && { money }) }];
    }
    return [];
  }).filter(action => object(action) && typeof action.tool === 'string');
}

// The Home card's key number: the first number panel. A status-sourced one is read from the status output; a
// tool-sourced one (an app's own panel tool) comes from the page API's background cache (homeNumber below).
// Without a number panel, the lead value of the first tool-sourced kv panel stands in (Agent Credit's status card).
export function homeNumberPanel(manifest) {
  const panels = manifest.panels ?? [];
  return panels.find(panel => panel.type === 'number' && (panel.source?.status || panel.source?.tool)) ??
    panels.find(panel => panel.type === 'kv' && panel.source?.tool);
}

export async function toolNumber(entry, panel, { gateway }) {
  const result = await gateway.callTool({ name: prefixedName(entry.manifest, panel.source.tool), arguments: panel.source.args ?? {} },
    { panel: true, appId: entry.manifest.id, signal: AbortSignal.timeout(3000) });
  if (result.isError) return undefined;
  let value = hideCredentials(toolData(result));
  if (panel.source.path) value = getPath(value, panel.source.path);
  if (panel.type === 'kv') {
    const lead = object(value) && object(value.lead) ? value.lead : undefined;
    return lead && scalar(lead.value) ? { value: lead.value, ...(typeof lead.caption === 'string' && { label: lead.caption }) } : undefined;
  }
  return normalizeData('number', value) ?? undefined;
}

export function appSummary(entry, process, mcp, update, attention, starting, cachedNumber) {
  const { id, name, panels = [], tabs } = entry.manifest;
  const status = hideCredentials(process.details ?? {});
  const running = process.running === true;
  const result = {
    id, name, version: entry.version ?? entry.manifest.version, trust: entry.trust ?? 'community', ...trustLabel(entry.trust), sourceId: entry.sourceId ?? null,
    revoked: Boolean(entry.revocation), ...(entry.revocation && { revocation: entry.revocation }), running,
    ...(entry.manifest.dashboard && { dashboard: true }),
    phase: process.unresponsive ? 'Not answering' : running ? typeof status.phase === 'string' && status.phase || 'Running'
      : process.starting || starting ? 'Starting' : 'Stopped',
    ...(process.step && { step: process.step }),
    mcp: ({ ready: 'ok', failing: 'failing' })[mcp] ?? 'off',
    ...(tabs && { tabs: tabs.map(({ id, label, count, tone }) => ({ id, label, count, tone })) }),
    ...(update && { update: { version: update.to, security: update.security, summary: update.notes[0]?.text ?? '',
      ...(update.requiresAgentHub && { requiresAgentHub: update.requiresAgentHub, hubUpdate: update.hubUpdate }),
    } }),
    ...(attention.length > 0 && { attention }),
  };
  if (panels.some(({ tab, wide }) => tab !== undefined || wide !== undefined)) {
    result.panels = panels.map(({ type, title, tab, wide }) => ({ type, title, tab, wide }));
  }
  const number = homeNumberPanel(entry.manifest);
  const data = number?.source.status ? normalizeData('number', getPath(status, number.source.status)) : number && cachedNumber;
  if (running && data) {
    result.keyNumber = { label: data.label ?? number.title, value: data.value, unit: data.unit };
    if (Array.isArray(data.trend)) result.trend = data.trend.slice(-24);
    else if (Number.isFinite(data.value)) result.trend = recordTrend(id, data.value);
  }
  return result;
}

// Apps that report only the current number (most do) still get a Home sparkline: the hub keeps the last
// TREND_POINTS values itself, one every TREND_STEP_MS, in memory. A restart of the hub starts a new line.
export const TREND_STEP_MS = 120_000;
const TREND_POINTS = 24;
const trends = new Map();

export function recordTrend(id, value, now = Date.now()) {
  let trend = trends.get(id);
  if (!trend) trends.set(id, trend = { at: -Infinity, values: [] });
  if (now - trend.at >= TREND_STEP_MS) {
    trend.values.push(value);
    if (trend.values.length > TREND_POINTS) trend.values.shift();
    trend.at = now;
  } else if (trend.values.length) {
    trend.values[trend.values.length - 1] = value; // The newest point follows the live number.
  }
  return [...trend.values];
}
