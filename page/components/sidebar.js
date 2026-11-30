import { html } from '../lib/html.js';
import { useStore, setSideCollapsed } from '../lib/store.js';
import { hrefFor } from '../lib/router.js';
import { openPalette } from '../lib/actions.js';
import { Icon, TracMark, Dot, Kbd, Glyph, modKey } from './ui.js';
import { PasteLines } from './handoff.js';
import { plural, fmtNum } from '../lib/format.js';

export function Sidebar() {
  const hub = useStore((s) => s.hub);
  const route = useStore((s) => s.route);
  const approvals = useStore((s) => s.approvals);
  const inbox = useStore((s) => s.inbox);
  const collapsed = useStore((s) => s.sideCollapsed);
  const apps = hub?.apps || [];
  const agents = hub?.agents || [];
  const cur = (name, id) => (route.name === name && (!id || route.params.id === id) ? 'page' : undefined);

  const keyRequests = useStore((s) => s.keys?.requests?.length || 0);
  const nav = (name, icon, label, href, end) => html`<a class="nav" href=${href} aria-current=${cur(name)} title=${label}>
    ${end ? html`<span class="nav-g"><${Icon} name=${icon} /><span class="nav-pip" aria-hidden="true"></span></span>` : html`<${Icon} name=${icon} />`}<span class="name">${label}</span>${end && html`<span class="end">${end}</span>`}</a>`;

  return html`<nav class="side" id="side-menu" aria-label="Main">
    <div class="brand-row">
      <a class="brand" href="#/" aria-label="AgentHub home" title="AgentHub home"><${TracMark} /><b>AgentHub</b><small>${hub?.hub?.version ? 'v' + hub.hub.version : ''}</small></a>
      <button class="side-toggle" onClick=${() => setSideCollapsed(!collapsed)} aria-expanded=${String(!collapsed)} aria-controls="side-menu"
        aria-label=${collapsed ? 'Expand menu' : 'Collapse menu to icons'} title=${collapsed ? 'Expand menu' : 'Collapse menu'}><${Icon} name="chev" cls="ic-sm" /></button>
    </div>
    <button class="search" onClick=${() => openPalette()} aria-label="Search, go to, or ask your agent" title=${'Search or ask (' + modKey + 'K)'} aria-keyshortcuts="Meta+K Control+K">
      <${Icon} name="search" cls="ic-sm" /><span>Search or ask</span><${Kbd}>${modKey}K<//>
    </button>
    ${nav('home', 'home', 'Home', hrefFor.home())}
    ${nav('library', 'library', 'Library', hrefFor.library())}
    ${nav('activity', 'activity', 'Activity', hrefFor.activity())}
    ${nav('keys', 'key', 'Keys', hrefFor.keys(), keyRequests > 0 && html`<span class="count" title="Your agent is waiting for you here">${keyRequests}</span>`)}

    ${apps.length > 0 && html`<div class="nav-label">Apps<a href="#/library" title="Add an app" aria-label="Add an app">+</a></div>
      <div class="sep-line"></div>`}
    ${apps.map((h) => {
      const money = approvals.filter((a) => a.appId === h.id).length;
      const other = (h.attention || []).filter((a) => a.kind !== 'money').length;
      return html`<a class=${'nav' + (h.running ? '' : ' off')} href=${hrefFor.app(h.id)} aria-current=${cur('app', h.id)} title=${h.name}>
        <span class="nav-g"><${Glyph} id=${h.id} name=${h.name} size="sm" /><${Dot} h=${h} /></span><span class="name">${h.name}</span>
        <span class="end">
          ${money > 0 && html`<span class="count money" title="Money action waiting for you">${money}</span>`}
          ${other > 0 && html`<span class="count" title="Needs you">${h.attention.find((a) => a.kind !== 'money').text.match(/^\d+/)?.[0] || other}</span>`}
          ${h.update && html`<span class=${'pill-upd' + (h.update.security ? ' sec' : '')} title=${h.update.security ? 'Security update available' : 'Update available'}>Update</span>`}
        </span>
      </a>`;
    })}

    <div class="side-foot">
      <div class="sep-line"></div>
      ${nav('settings', 'settings', 'Settings', hrefFor.settings())}
      ${!agents.length && inbox.length > 0 && html`<section class="side-inbox" aria-labelledby="si-h">
        <div class="si-h" id="si-h"><${Icon} name="inbox" cls="ic-sm" />${plural(inbox.length, 'request')} waiting</div>
        <p>Paste a line into a new chat with your agent:</p>
        <${PasteLines} items=${inbox} />
        ${inbox.length > 3 && html`<a class="si-more" href=${hrefFor.agents()}>See all ${inbox.length}</a>`}
      </section>`}
      ${hub?.hub?.installs && html`<div class="installs" title=${`AgentHub installs, counted anonymously${hub.hub.installs.active7d != null ? `. ${fmtNum(hub.hub.installs.active7d)} active this week.` : '.'}`}>
        <${Icon} name="globe" cls="ic-sm" /><span><b>${fmtNum(hub.hub.installs.installs)}</b> ${hub.hub.installs.installs === 1 ? 'install' : 'installs'}</span></div>`}
      <a class="agents-chip" href=${hrefFor.agents()} aria-current=${cur('agents')} title="Agents">
        <span class="stack">${agents.length ? agents.slice(0, 3).map(() => html`<span class="dot run"></span>`) : html`<span class="dot off"></span>`}</span>
        <div>${agents.length ? plural(agents.length, 'agent') + ' connected' : 'No agent connected'}
          <small>${hub?.inbox ? `${hub.inbox} waiting in inbox` : agents.length ? agents.map((a) => a.name).join(', ') : 'Connect one to get started'}</small></div>
      </a>
    </div>
  </nav>`;
}
