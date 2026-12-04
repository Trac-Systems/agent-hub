import { html, useState, useEffect, useRef } from '../lib/html.js';
import { useStore, setState, toast } from '../lib/store.js';
import { api } from '../lib/api.js';
import { hrefFor } from '../lib/router.js';
import { openInstall, openUpdate, refreshIcons, refreshLibrary } from '../lib/actions.js';
import { Icon, Glyph, Trust, Seg, Chip } from './ui.js';
import { RequestButton } from './handoff.js';

export function Library() {
  const lib = useStore((s) => s.library);
  const hub = useStore((s) => s.hub);
  const [trust, setTrust] = useState('all');
  const [q, setQ] = useState('');
  useEffect(() => { refreshLibrary(); }, [hub?.apps.length, hub?.hub?.version]);

  const installing = new Map((hub?.installs || []).filter((i) => i.kind === 'install' && i.step !== 'done').map((i) => [i.id, i]));
  const items = (lib || []).filter((l) => (trust === 'all' || l.trust === trust) &&
    (!q || (l.name + ' ' + l.description).toLowerCase().includes(q.toLowerCase())));
  const sources = new Set((lib || []).map((l) => l.sourceId)).size;

  return html`<section class="view" aria-labelledby="h-lib">
    <header class="vh">
      <div><h1 id="h-lib">Library</h1><div class="sub">${lib ? `${lib.length} apps from ${sources} source${sources === 1 ? '' : 's'}` : ' '}</div></div>
      <div class="acts"><button class="btn" onClick=${() => setState({ overlay: { type: 'source' } })}><${Icon} name="plus" cls="ic-sm" />Add source</button></div>
    </header>
    <div class="toolbar">
      <div class="searchbox"><${Icon} name="search" cls="ic-sm" /><input class="input" placeholder="Search apps" aria-label="Search apps" value=${q} onInput=${(e) => setQ(e.target.value)} /></div>
      <${Seg} label="Trust" value=${trust} onChange=${setTrust} options=${[{ value: 'all', label: 'All' }, { value: 'verified', label: 'Verified' }, { value: 'community', label: 'Community' }]} />
    </div>
    <div class="lgrid">
      ${items.map((l) => {
        const inst = installing.get(l.id);
        return html`<article class="card lcard" aria-label=${l.name}>
          <div class="t"><${Glyph} id=${l.id} iconKey=${l.iconKey} name=${l.name} />
            <div><b>${l.name}</b><small><${Trust} trust=${l.trust} /><span>${l.publisher}</span></small></div></div>
          <p>${l.requiresAgentHub?.message ?? l.description}</p>
          <div class="f"><span class="mono faint" style="font-size:12px">${l.version}</span>
            <span class="end">${l.kind === 'hub'
              ? l.updateAvailable && html`<button class="btn sm" onClick=${() => openUpdate(l.id)}>Update AgentHub</button>`
              : l.requiresAgentHub && l.hubUpdate && !l.installed
                ? html`<button class="btn sm" onClick=${() => openUpdate('agent-hub')}>Update AgentHub</button>`
                : l.installed
              ? html`<a class="btn sm ghost" href=${hrefFor.app(l.id)}><${Icon} name="check" cls="ic-sm" />Installed</a>`
              : inst ? html`<button class="btn sm" onClick=${() => openInstall(l.id)}><span class="dot busy"></span>Installing…</button>`
              : html`<${RequestButton} kind="install" target=${l.id} onClick=${() => openInstall(l.id)}><${Icon} name="down" cls="ic-sm" />${l.requiresAgentHub ? 'Details' : 'Install'}<//>`}</span></div>
        </article>`;
      })}
    </div>
    ${lib && !items.length && html`<div class="empty"><p>No app matches.</p></div>`}
  </section>`;
}

export function AddSource({ onClose }) {
  const [url, setUrl] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      await api.post('/api/sources', { url });
      toast('Source added. Its apps show as Community.');
      refreshLibrary();
      refreshIcons();
      onClose();
    } catch (x) { setErr(x.message); }
    setBusy(false);
  };
  return html`<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="src-t">
    <div class="card-h"><h2 id="src-t">Add a source</h2><button class="btn ghost sm icon" style="margin-left:auto" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button></div>
    <form class="card-b" onSubmit=${submit}>
      <div class="field"><label for="src-url">GitHub repo or registry URL</label>
        <input id="src-url" ref=${ref} autofocus class="input mono" placeholder="github.com/owner/repo" value=${url} onInput=${(e) => setUrl(e.target.value)} aria-invalid=${err ? 'true' : undefined} aria-describedby="src-help" /></div>
      <p id="src-help" class=${err ? '' : 'note'} style=${err ? 'color:var(--bad);font-size:12.5px' : ''}>${err || html`<${Icon} name="info" cls="ic-sm" /><span>Apps from added sources show as Community. Each install still gets the full security review.</span>`}</p>
      <div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" class="btn ghost" onClick=${onClose}>Cancel</button>
        <button type="submit" class="btn pri" disabled=${!url.trim() || busy}>Add source</button></div>
    </form>
  </div>`;
}
