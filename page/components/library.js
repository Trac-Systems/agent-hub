import { html, useState, useEffect, useRef } from '../lib/html.js';
import { useStore, setState, toast } from '../lib/store.js';
import { api } from '../lib/api.js';
import { hrefFor, go } from '../lib/router.js';
import { openInstall, openUpdate, refreshIcons, refreshLibrary, refreshSources, refreshState } from '../lib/actions.js';
import { Icon, Glyph, Trust, Seg, Chip, Revoked, trustText } from './ui.js';
import { RequestButton } from './handoff.js';
import { plural } from '../lib/format.js';

const TRUST_FILTER = [
  { value: 'all', label: 'All' }, { value: 'verified', label: 'Official' },
  { value: 'reviewed', label: 'Reviewed' }, { value: 'community', label: 'Community' },
];

export function Library() {
  const route = useStore((s) => s.route);
  const tab = route.params?.tab === 'sources' ? 'sources' : 'apps';
  const lib = useStore((s) => s.library);
  const hub = useStore((s) => s.hub);
  useEffect(() => { refreshLibrary(); }, [hub?.apps.length, hub?.hub?.version]);
  const sources = new Set((lib || []).map((l) => l.sourceId)).size;
  const tabs = [{ id: 'apps', label: 'Apps', href: hrefFor.library() }, { id: 'sources', label: 'Sources', href: hrefFor.library('sources') }];
  const onTabKey = (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const next = tab === 'apps' ? 'sources' : 'apps';
    go(hrefFor.library(next === 'apps' ? '' : next).slice(1));
    setTimeout(() => document.getElementById('ltab-' + next)?.focus(), 0);
  };

  return html`<section class="view" aria-labelledby="h-lib">
    <header class="vh">
      <div><h1 id="h-lib">Library</h1><div class="sub">${lib ? `${plural(lib.length, 'app')} from ${plural(sources, 'source')}` : ' '}</div></div>
      <div class="acts">
        ${tab === 'sources' && html`<button class="btn" onClick=${() => setState({ overlay: { type: 'source' } })}><${Icon} name="plus" cls="ic-sm" />Add source</button>`}
        <button class="btn pri" onClick=${() => setState({ overlay: { type: 'add-app' } })}><${Icon} name="plus" cls="ic-sm" />Add app</button>
      </div>
    </header>
    <div class="tabs" role="tablist" aria-label="Library sections" onKeyDown=${onTabKey}>
      ${tabs.map((t) => html`<a class="tab" role="tab" id=${'ltab-' + t.id} href=${t.href} aria-selected=${String(tab === t.id)} tabindex=${tab === t.id ? 0 : -1}>${t.label}</a>`)}
    </div>
    <div role="tabpanel" aria-labelledby=${'ltab-' + tab} class="stack">
      ${tab === 'sources' ? html`<${Sources} />` : html`<${Apps} lib=${lib} hub=${hub} />`}
    </div>
  </section>`;
}

function Apps({ lib, hub }) {
  const [trust, setTrust] = useState('all');
  const [q, setQ] = useState('');
  const installing = new Map((hub?.installs || []).filter((i) => i.kind === 'install' && i.step !== 'done').map((i) => [i.id, i]));
  const items = (lib || []).filter((l) => (trust === 'all' || l.trust === trust) &&
    (!q || (l.name + ' ' + l.description).toLowerCase().includes(q.toLowerCase())));
  return html`<div class="toolbar">
      <div class="searchbox"><${Icon} name="search" cls="ic-sm" /><input class="input" placeholder="Search apps" aria-label="Search apps" value=${q} onInput=${(e) => setQ(e.target.value)} /></div>
      <${Seg} label="Trust" value=${trust} onChange=${setTrust} options=${TRUST_FILTER} />
    </div>
    <div class="lgrid">
      ${items.map((l) => {
        const inst = installing.get(l.id);
        return html`<article class=${'card lcard' + (l.revoked ? ' is-revoked' : '')} aria-label=${l.name} key=${l.sourceId + '/' + l.id}>
          <div class="t"><${Glyph} id=${l.id} iconKey=${l.iconKey} name=${l.name} />
            <div><b>${l.name}</b><small><${Trust} trust=${l.trust} trustLabel=${l.trustLabel} /><span>${l.publisher}</span></small></div></div>
          <p>${l.requiresAgentHub?.message ?? l.description}</p>
          ${l.revoked && html`<${Revoked} revocation=${l.revocation} compact />`}
          <div class="f"><span class="mono faint" style="font-size:12px">${l.version}</span>
            <span class="end">${l.kind === 'hub'
              ? l.updateAvailable && html`<button class="btn sm" onClick=${() => openUpdate(l.id)}>Update AgentHub</button>`
              : l.requiresAgentHub && l.hubUpdate && !l.installed
                ? html`<button class="btn sm" onClick=${() => openUpdate('agent-hub')}>Update AgentHub</button>`
                : l.installed
              ? html`<a class="btn sm ghost" href=${hrefFor.app(l.id)}><${Icon} name="check" cls="ic-sm" />Installed</a>`
              : l.revoked ? html`<button class="btn sm" disabled title=${`Trac revoked ${l.version}. It cannot be installed.`}><${Icon} name="x" cls="ic-sm" />Revoked</button>`
              : inst ? html`<button class="btn sm" onClick=${() => openInstall(l.id)}><span class="dot busy"></span>Installing…</button>`
              : html`<${RequestButton} kind="install" target=${l.id} onClick=${() => openInstall(l.id)}><${Icon} name="down" cls="ic-sm" />${l.requiresAgentHub ? 'Details' : 'Install'}<//>`}</span></div>
        </article>`;
      })}
    </div>
    ${lib && !items.length && html`<div class="empty"><p>${lib.length ? 'No app matches.' : 'The library is empty. Add an app from a link, or add a source.'}</p></div>`}`;
}

const TYPE = {
  trac: ['Trac registry', 'shieldCheck'], reviewed: ['Signed review list', 'shieldCheck'], github: ['GitHub', 'box'],
  url: ['Archive link', 'globe'], local: ['Folder', 'folder'],
};

function Sources() {
  const sources = useStore((s) => s.sources);
  useEffect(() => { refreshSources(); }, []);
  if (!sources) return html`<div class="card srcs" aria-busy="true">${[1, 2].map(() => html`<div class="src"><div class="skel" style="height:38px"></div></div>`)}</div>`;
  if (sources.failed) {
    return html`<div class="empty"><h2>Could not read the sources</h2><p>${sources.failed}</p>
      <div class="acts"><button class="btn" onClick=${refreshSources}>Try again</button></div></div>`;
  }
  const own = sources.filter((s) => !s.builtIn);
  return html`<div class="card srcs">${sources.map((s) => html`<${SourceRow} s=${s} key=${s.id} />`)}</div>
    ${!own.length && html`<div class="empty sm"><p>No sources of your own yet. Add a GitHub repository or an archive link, and its apps join the library.</p>
      <div class="acts"><button class="btn" onClick=${() => setState({ overlay: { type: 'source' } })}><${Icon} name="plus" cls="ic-sm" />Add source</button></div></div>`}
    <p class="note"><${Icon} name="info" cls="ic-sm" /><span>Trac's registry and the Reviewed by Trac list are built in. Apps from your own sources are Community apps unless Trac reviewed that release, and every install gets the full security review.</span></p>`;
}

function SourceRow({ s }) {
  const [busy, setBusy] = useState('');
  const [ask, setAsk] = useState(false);
  const [err, setErr] = useState('');
  const [type, icon] = TYPE[s.type] || [s.type || 'Source', 'globe'];
  const refresh = async () => {
    setBusy('refresh'); setErr('');
    try {
      const r = await api.post(`/api/sources/${encodeURIComponent(s.id)}/refresh`);
      toast(r.source?.lastError ? `${s.name} refreshed with problems` : `${s.name} is up to date`, { error: !!r.source?.lastError });
    } catch (e) { setErr(e.message); }
    await refreshSources(); refreshLibrary(); refreshIcons();
    setBusy('');
  };
  const remove = async () => {
    setBusy('remove'); setErr('');
    try {
      await api.del('/api/sources/' + encodeURIComponent(s.id));
      toast(`Removed ${s.name}`);
      setAsk(false);
      await refreshSources(); refreshLibrary(); refreshIcons();
    } catch (e) { setErr(e.message); }
    setBusy('');
  };
  const error = err || s.lastError;
  return html`<div class=${'src' + (error ? ' err' : '')} aria-label=${s.name}>
    <span class=${'src-ic t-' + (s.trust || 'community')} aria-hidden="true"><${Icon} name=${icon} /></span>
    <div class="src-m">
      <div class="l"><b>${s.name}</b>${s.builtIn && html`<${Chip}>Built in<//>`}${s.trust !== 'community' && trustText(s.trust) !== s.name && html`<${Trust} trust=${s.trust} pos="below start" />`}</div>
      <div class="d"><span>${type}</span><span class="mono">${s.url}</span></div>
      ${error && html`<div class="src-err" role="status"><${Icon} name="alert" cls="ic-sm" /><span>${error}</span></div>`}
    </div>
    <span class="src-n">${plural(s.count ?? 0, 'app')}</span>
    <div class="src-a">
      ${ask ? html`<span class="faint" style="font-size:12.5px">Remove ${s.name}? Installed apps stay.</span>
          <button class="btn sm ghost" onClick=${() => setAsk(false)} disabled=${!!busy}>Cancel</button>
          <button class="btn sm danger" data-confirm onClick=${remove} disabled=${!!busy}>Remove</button>`
        : html`<button class="btn sm ghost" onClick=${refresh} disabled=${!!busy} aria-label=${'Refresh ' + s.name}><${Icon} name="update" cls=${'ic-sm' + (busy === 'refresh' ? ' spin' : '')} />Refresh</button>
          ${!s.builtIn && html`<button class="btn sm ghost danger" onClick=${() => setAsk(true)} disabled=${!!busy} aria-label=${'Remove ' + s.name}><${Icon} name="trash" cls="ic-sm" />Remove</button>`}`}
    </div>
  </div>`;
}

function LinkDialog({ title, id, label, placeholder, help, submitText, busyText, onSubmit, onClose }) {
  const [value, setValue] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try { await onSubmit(value.trim()); } catch (x) { setErr(x.message); setBusy(false); }
  };
  return html`<div class="dialog" role="dialog" aria-modal="true" aria-labelledby=${id + '-t'}>
    <div class="card-h"><h2 id=${id + '-t'}>${title}</h2><button class="btn ghost sm icon" style="margin-left:auto" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button></div>
    <form class="card-b" onSubmit=${submit}>
      <div class="field"><label for=${id + '-url'}>${label}</label>
        <input id=${id + '-url'} ref=${ref} autofocus class="input mono" placeholder=${placeholder} value=${value} autocomplete="off" spellcheck="false"
          onInput=${(e) => { setValue(e.target.value); setErr(''); }} aria-invalid=${err ? 'true' : undefined} aria-describedby=${id + '-help'} /></div>
      ${err && html`<p class="ferr" role="alert"><${Icon} name="alert" cls="ic-sm" /><span>${err}</span></p>`}
      <div id=${id + '-help'} class="stack-sm">${help}</div>
      <div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" class="btn ghost" onClick=${onClose}>Cancel</button>
        <button type="submit" class="btn pri" disabled=${!value.trim() || busy}>${busy ? busyText : submitText}</button></div>
    </form>
  </div>`;
}

const LINK_FORMS = html`<p class="faint mono forms"><span>owner/repo</span><span>github.com/owner/repo</span><span>…/releases/tag/v1.2.0</span><span>https://…/app.tar.gz</span></p>`;

export function AddSource({ onClose }) {
  return html`<${LinkDialog} title="Add a source" id="src" label="GitHub repository or registry link" placeholder="owner/repo"
    submitText="Add source" busyText="Adding…" onClose=${onClose}
    help=${html`<p class="note"><${Icon} name="info" cls="ic-sm" /><span>A source adds every app it publishes to the library. They are Community apps unless Trac reviewed the release, and each install still gets the full security review.</span></p>`}
    onSubmit=${async (url) => {
      const r = await api.post('/api/sources', { url });
      toast(`Added ${r.source?.name || 'the source'}`);
      refreshSources(); refreshLibrary(); refreshIcons();
      onClose();
    }} />`;
}

export function AddApp({ onClose }) {
  return html`<${LinkDialog} title="Add an app from a link" id="add" label="GitHub repository, release or archive link" placeholder="owner/repo"
    submitText="Continue" busyText="Fetching the release…" onClose=${onClose}
    help=${html`${LINK_FORMS}<p class="note"><${Icon} name="shield" cls="ic-sm" /><span>Apps from links are Community apps unless Trac reviewed that exact release. They get the full security review: the hub scans the files, your agent reads the code, and nothing runs until you approve it.</span></p>`}
    onSubmit=${async (link) => {
      const r = await api.post('/api/library/add-app', { link });
      const s = r.install;
      if (s?.stagingId) setState((st) => ({ installLive: { ...(st.installLive || {}), [s.stagingId]: s } }));
      await refreshState();
      refreshLibrary(); refreshIcons();
      setState({ overlay: null });
      (s?.kind === 'update' ? openUpdate : openInstall)(s?.id);
    }} />`;
}
