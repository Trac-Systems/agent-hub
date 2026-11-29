// ⌘K: go to, start/stop, update, install, and "ask agent" (queues into the hub inbox).
import { html, useState, useEffect, useLayoutEffect, useRef, useMemo } from '../lib/html.js';
import { useStore, getState, applyTheme } from '../lib/store.js';
import { hrefFor, go } from '../lib/router.js';
import { startApp, stopApp, openUpdate, openInstall, askAgent, closeOverlay } from '../lib/actions.js';
import { Icon, Glyph, Kbd } from './ui.js';

function score(q, text) {
  if (!q) return 1;
  const t = text.toLowerCase();
  const s = q.toLowerCase().trim();
  if (t.startsWith(s)) return 100;
  const i = t.indexOf(s);
  if (i >= 0) return 80 - i;
  const words = s.split(/\s+/);
  if (words.every((w) => t.includes(w))) return 50;
  let j = 0;
  for (const ch of t) if (ch === s[j]) j++;
  return j === s.length ? 20 : 0;
}

export function Palette({ prefill = '' }) {
  const hub = useStore((s) => s.hub);
  const lib = useStore((s) => s.library);
  const route = useStore((s) => s.route);
  const [q, setQ] = useState(prefill);
  const [sel, setSel] = useState(0);
  const input = useRef(null);
  const list = useRef(null);
  useLayoutEffect(() => { input.current?.focus(); }, []);

  const ctx = route.name === 'app' ? hub?.apps.find((h) => h.id === route.params.id) : null;

  const commands = useMemo(() => {
    const out = [];
    const nav = (label, href, icon) => out.push({ group: 'Go to', label, icon, run: () => go(href.slice(1)) });
    nav('Home', hrefFor.home(), 'home');
    for (const h of hub?.apps || []) out.push({ group: 'Go to', label: h.name, glyph: h, hint: h.running ? 'Running' : 'Stopped', run: () => go(hrefFor.app(h.id).slice(1)) });
    nav('Library', hrefFor.library(), 'library');
    nav('Activity', hrefFor.activity(), 'activity');
    nav('Agents', hrefFor.agents(), 'agents');
    nav('Settings', hrefFor.settings(), 'settings');
    for (const h of hub?.apps || []) {
      if (h.running) out.push({ group: 'Actions', label: `Stop ${h.name}`, icon: 'stop', run: () => stopApp(h) });
      else out.push({ group: 'Actions', label: `Start ${h.name}`, icon: 'play', run: () => startApp(h) });
      if (h.update) out.push({ group: 'Actions', label: `Update ${h.name} to ${h.update.version}`, icon: h.update.security ? 'shield' : 'update', run: () => openUpdate(h.id) });
      out.push({ group: 'Actions', label: `${h.name} logs`, icon: 'file', run: () => go(hrefFor.app(h.id, 'logs').slice(1)) });
    }
    for (const l of (lib || []).filter((x) => !x.installed)) out.push({ group: 'Actions', label: `Install ${l.name}`, icon: 'down', hint: l.trust === 'community' ? 'Community' : '', run: () => openInstall(l.id) });
    const t = getState().theme;
    out.push({ group: 'Actions', label: t === 'light' ? 'Switch to dark theme' : 'Switch to light theme', icon: 'sun', run: () => applyTheme(t === 'light' ? 'dark' : 'light') });
    return out;
  }, [hub, lib]);

  const results = useMemo(() => {
    const r = commands.map((c) => ({ ...c, s: score(q, c.label) })).filter((c) => c.s > 0);
    if (q.trim()) r.sort((a, b) => b.s - a.s);
    const ask = q.trim() ? [{ group: 'Ask agent', ask: true, label: q.trim(), icon: 'sparkle', run: () => askAgent(ctx ? `${ctx.name}: ${q.trim()}` : q.trim(), ctx?.id) }] : [];
    // A sentence reads like a request: put "ask agent" first.
    const sentence = q.trim().split(/\s+/).length >= 3 || !r.length;
    return sentence ? [...ask, ...r.slice(0, 8)] : [...r.slice(0, 8), ...ask];
  }, [q, commands]);

  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [sel]);

  const run = (c) => { closeOverlay(); c.run(); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(results.length - 1, s + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); results[sel] && run(results[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); closeOverlay(); }
  };

  let lastGroup = null;
  return html`<div class="scrim" onClick=${closeOverlay}></div>
  <div class="palette" role="dialog" aria-modal="true" aria-label="Commands">
    <div class="in"><${Icon} name="search" />
      <input ref=${input} autofocus value=${q} onInput=${(e) => setQ(e.target.value)} onKeyDown=${onKey}
        placeholder=${ctx ? `Go to, run, or ask your agent about ${ctx.name}…` : 'Go to, run, or ask your agent…'}
        role="combobox" aria-expanded="true" aria-controls="pal-list" aria-activedescendant=${'pal-' + sel} aria-label="Command or request" />
      ${ctx && html`<span class="chip acc ctx">${ctx.name}</span>`}
    </div>
    <div class="list" id="pal-list" role="listbox" ref=${list}>
      ${results.map((c, i) => {
        const head = c.group !== lastGroup ? html`<div class="grp" role="presentation">${c.group}</div>` : null;
        lastGroup = c.group;
        return html`${head}<div class=${'opt' + (c.ask ? ' ask' : '')} role="option" id=${'pal-' + i} aria-selected=${String(i === sel)}
          onMouseMove=${() => sel !== i && setSel(i)} onClick=${() => run(c)}>
          ${c.glyph ? html`<${Glyph} id=${c.glyph.id} name=${c.glyph.name} size="sm" />` : html`<${Icon} name=${c.icon} />`}
          ${c.ask ? html`<span>Ask agent: <b>${c.label}</b></span>` : html`<span>${c.label}</span>`}
          <span class="hint">${c.ask ? html`goes to the inbox` : c.hint || ''}${i === sel && html`<${Kbd}>enter<//>`}</span>
        </div>`;
      })}
      ${!results.length && html`<div class="none">Type to search or ask.</div>`}
    </div>
    <div class="foot"><span><${Kbd}>↑<//><${Kbd}>↓<//>move</span><span><${Kbd}>enter<//>run</span><span><${Kbd}>esc<//>close</span></div>
  </div>`;
}
