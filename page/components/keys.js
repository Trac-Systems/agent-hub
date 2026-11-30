// Keys: every wallet and identity the apps declare, where it lives, and plain backup, restore and reveal flows.
// Secrets (passphrases, revealed values) live only in the open sheet's local state and go away when it closes.
import { html, useEffect, useState, useRef } from '../lib/html.js';
import { useStore, setState, toast } from '../lib/store.js';
import { api } from '../lib/api.js';
import { hrefFor } from '../lib/router.js';
import { refreshKeys, closeOverlay } from '../lib/actions.js';
import { Icon, Glyph, Chip, copyText } from './ui.js';
import { Sheet } from './sheets.js';
import { ago, plural } from '../lib/format.js';

// ---------- small helpers ----------
const KINDS = {
  'trac-wallet': 'Trac wallet', 'network-identity': 'Network identity', 'evm-wallet': 'EVM wallet',
  'solana-wallet': 'Solana wallet', 'bitcoin-wallet': 'Bitcoin wallet', other: 'Other',
};
export const kindLabel = (kind) => KINDS[kind] || String(kind || 'Key').replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
export const shorten = (v, head = 10, tail = 8) => (v && v.length > head + tail + 3 ? `${v.slice(0, head)}…${v.slice(-tail)}` : v || '');
const mainPublic = (p = {}) => p.address || p.publicKey || '';
const nameOf = (keys, id) => keys?.apps?.find((a) => a.id === id)?.name || id;
const keyOf = (keys, appId, keyId) => keys?.apps?.find((a) => a.id === appId)?.keys.find((k) => k.id === keyId);
const MIN = 10;

// Keys with files that were never backed up. Home and app pages show a one-line hint for these.
export function unbacked(keys, appId) {
  const out = [];
  for (const a of keys?.apps || []) {
    if (appId && a.id !== appId) continue;
    for (const k of a.keys || []) if (k.available && !k.lastBackupAt) out.push({ app: a, key: k });
  }
  return out;
}

// "all keys" / "Gator's keys" / "Gator's Trac wallet"
export function scopeText(keys, sel = {}) {
  if (!sel.appId) return 'all keys';
  const app = nameOf(keys, sel.appId);
  if (!sel.keyId) return `${app}'s keys`;
  return `${app}'s ${keyOf(keys, sel.appId, sel.keyId)?.label || sel.keyId}`;
}
function scopeKeys(keys, sel = {}) {
  const out = [];
  for (const a of keys?.apps || []) {
    if (sel.appId && a.id !== sel.appId) continue;
    for (const k of a.keys || []) if (k.available && (!sel.keyId || k.id === sel.keyId)) out.push({ app: a, key: k });
  }
  return out;
}

export function strength(p) {
  const s = String(p || '');
  if (s.length < MIN) return { score: 0, label: s ? `Too short · ${MIN - s.length} more` : `At least ${MIN} characters` };
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9\s]/, /\s/].filter((r) => r.test(s)).length;
  const unique = new Set(s.toLowerCase()).size;
  let score = 1 + (s.length >= 14) + (s.length >= 20) + (kinds >= 3);
  if (unique < 5 || /^(.{1,3})\1+$/.test(s)) score = 1;
  score = Math.min(score, 4);
  return { score, label: ['', 'Weak', 'Okay', 'Good', 'Strong'][score] };
}

const backedText = (iso) => (iso ? `Backed up ${ago(iso)}` : 'Never backed up');
const fmtSize = (n) => (n == null ? '–' : n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
const fmtDate = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export const openBackup = (selection = {}, requestId) => setState({ overlay: { type: 'keys-backup', selection, requestId } });
export const openRestore = (requestId) => setState({ overlay: { type: 'keys-restore', requestId } });
const openReveal = (appId, keyId) => setState({ overlay: { type: 'keys-reveal', appId, keyId } });
const openShare = (share) => setState({ overlay: { type: 'keys-share', ...share } });

// A public value: shortened, full on hover and on "Show all", with a copy button.
function Value({ text, what = 'address' }) {
  const [full, setFull] = useState(false);
  const long = text.length > 24;
  return html`<span class=${'kval' + (full ? ' full' : '')}>
    <code class="mono" title=${text}>${full || !long ? text : shorten(text)}</code>
    ${long && html`<button type="button" class="kbtn" aria-expanded=${String(full)} onClick=${() => setFull(!full)}
      aria-label=${(full ? 'Shorten ' : 'Show full ') + what}>${full ? 'Less' : 'Full'}</button>`}
    <button type="button" class="kbtn icon" onClick=${() => copyText(text, 'Copied')} aria-label=${'Copy ' + what} title=${'Copy ' + what}>
      <${Icon} name="copy" cls="ic-sm" /></button>
  </span>`;
}

function PathLine({ path, label = 'Copy path' }) {
  return html`<span class="kpath"><code class="mono" title=${path}><span dir="ltr">${path}</span></code>
    <button type="button" class="kbtn icon" onClick=${() => copyText(path, 'Path copied')} aria-label=${label + ': ' + path} title=${label}>
      <${Icon} name="copy" cls="ic-sm" /></button></span>`;
}

// ---------- page ----------
export function Keys() {
  const keys = useStore((s) => s.keys);
  useEffect(() => { refreshKeys(); }, []);

  const apps = keys?.apps || [];
  const declared = apps.filter((a) => a.declared || a.error);
  const undeclared = apps.filter((a) => !a.declared && !a.error);
  const all = apps.flatMap((a) => (a.keys || []).filter((k) => k.available));
  const never = all.filter((k) => !k.lastBackupAt).length;
  const sub = !keys ? 'Loading…'
    : !apps.length ? 'No apps installed yet'
    : [plural(all.length, 'key'), plural(apps.length, 'app'), never ? `${never} never backed up` : 'all backed up'].join(' · ');

  return html`<section class="view keys" aria-labelledby="h-keys">
    <header class="vh"><div><h1 id="h-keys">Keys</h1><div class="sub">${sub}</div></div>
      <div class="acts">
        <button class="btn" onClick=${() => openRestore()}><${Icon} name="update" cls="ic-sm" />Restore from backup</button>
        <button class="btn pri" disabled=${!all.length} onClick=${() => openBackup()}><${Icon} name="down" cls="ic-sm" />Back up all keys</button>
      </div>
    </header>
    <p class="keys-lead"><${Icon} name="shield" cls="ic-sm" /><span>The wallets and identities your apps use. A backup is one file locked with a passphrase you choose.
      Removing an app never deletes its keys.</span></p>

    ${keys?.failed && html`<div class="strip bad"><span class="si"><${Icon} name="alert" /></span><div class="txt"><b>Could not load keys</b><span>${keys.failed}</span></div>
      <button class="btn sm" onClick=${refreshKeys}>Try again</button></div>`}
    ${(keys?.requests || []).length > 0 && html`<div class="needs" aria-label="Agent requests">${keys.requests.map((r) => html`<${RequestStrip} r=${r} keys=${keys} />`)}</div>`}

    ${!keys ? html`<div class="skel" style="height:220px" aria-hidden="true"></div>`
      : apps.length ? html`<div class="kcards">${declared.map((a) => html`<${AppKeys} a=${a} />`)}
          ${undeclared.length > 0 && html`<${Undeclared} apps=${undeclared} />`}</div>`
      : !keys.failed && html`<div class="card"><div class="stopped"><div class="ring"><${Icon} name="key" /></div>
          <p>When you install an app that uses a wallet or an identity, it shows up here.</p>
          <a class="btn" href=${hrefFor.library()}>Open the library</a></div></div>`}

    ${keys && !keys.failed && html`<${Archives} keys=${keys} />`}
  </section>`;
}

function RequestStrip({ r, keys }) {
  const backup = r.action === 'backup';
  const dismiss = async () => {
    try { await api.del(`/api/keys/requests/${r.id}`); toast('Request dismissed'); } catch (e) { toast(e.message, { error: true }); }
    refreshKeys();
  };
  return html`<div class="strip kreq" role="group" aria-label="Request from your agent">
    <span class="si"><${Icon} name="sparkle" /></span>
    <div class="txt"><b>${backup ? `Your agent asked to back up ${scopeText(keys, r.selection)}` : 'Your agent asked to restore keys from a backup'}</b>
      <span>${ago(r.at)} · nothing happens until you continue</span></div>
    <div class="acts"><button class="btn ghost sm" onClick=${dismiss}>Dismiss</button>
      <button class="btn pri sm" onClick=${() => (backup ? openBackup(r.selection, r.id) : openRestore(r.id))}>Continue</button></div>
  </div>`;
}

function AppKeys({ a }) {
  const available = (a.keys || []).filter((k) => k.available);
  return html`<article class="card kcard" aria-labelledby=${'k-' + a.id}>
    <div class="card-h">
      <${Glyph} id=${a.id} name=${a.name} size="sm" />
      <h2 id=${'k-' + a.id}><a href=${hrefFor.app(a.id)}>${a.name}</a></h2>
      ${a.declared ? html`<span class="faint kcount">${plural((a.keys || []).length, 'key')}</span>` : html`<${Chip}>Not declared<//>`}
      <div class="end">${a.declared && available.length > 0 && html`<button class="btn sm" onClick=${() => openBackup({ appId: a.id })}
        aria-label=${`Back up ${a.name}'s keys`}><${Icon} name="down" cls="ic-sm" />Back up</button>`}</div>
    </div>
    ${a.error && html`<p class="kerr"><${Icon} name="alert" cls="ic-sm" />${a.error}</p>`}
    ${!a.declared ? html`<div class="knone">
        <p>This app hasn't declared its keys yet. If it has a wallet or an identity, it is somewhere in its data folder:</p>
        <${PathLine} path=${a.dataDir} label="Copy data folder" />
      </div>`
      : !(a.keys || []).length ? html`<div class="knone"><p>This app uses no keys.</p></div>`
      : html`<div class="krows">${a.keys.map((k) => html`<${KeyRow} a=${a} k=${k} />`)}</div>`}
  </article>`;
}

// Apps that have not said which files hold their keys: one card, each with its data folder.
function Undeclared({ apps }) {
  return html`<article class="card kcard" aria-labelledby="k-undeclared">
    <div class="card-h"><${Icon} name="folder" cls="ic-sm" /><h2 id="k-undeclared">Not declared yet</h2><span class="faint kcount">${plural(apps.length, 'app')}</span></div>
    <p class="karch-lead">These apps haven't declared their keys yet. If one has a wallet or an identity, it is somewhere in its data folder.</p>
    <div class="krows">${apps.map((a) => html`<div class="krow und">
      <div class="kt"><${Glyph} id=${a.id} name=${a.name} size="sm" /><a href=${hrefFor.app(a.id)}><b>${a.name}</b></a></div>
      <div class="kline"><span class="kl">Data folder</span><${PathLine} path=${a.dataDir} label="Copy data folder" /></div>
    </div>`)}</div>
  </article>`;
}

function KeyRow({ a, k }) {
  const p = k.public || {};
  return html`<div class="krow">
    <div class="km">
      <div class="kt"><${Icon} name="key" cls="ic-sm" /><b>${k.label}</b><span class="kbadge">${kindLabel(k.kind)}</span></div>
      ${!k.available ? html`<p class="faint ksmall">No key file yet. The app creates it when it first needs it.</p>`
        : html`
          ${p.address && html`<div class="kline"><span class="kl">Address</span><${Value} text=${p.address} what="address" /></div>`}
          ${p.publicKey && html`<div class="kline"><span class="kl">Public key</span><${Value} text=${p.publicKey} what="public key" /></div>`}
          ${p.note && html`<p class="faint ksmall">${p.note}</p>`}
          ${k.publicUnavailable && html`<p class="faint ksmall">The app could not show the public address right now.</p>`}`}
      ${k.error && html`<p class="kerr"><${Icon} name="alert" cls="ic-sm" />${k.error}</p>`}
      ${(k.files || []).map((f, i) => html`<div class="kline where"><span class="kl">${i ? '' : k.files.length > 1 ? 'Files' : 'File'}</span><${PathLine} path=${f} /></div>`)}
      ${k.shareable && (k.shareTargets || []).length > 0 && html`<div class="kline"><span class="kl">Shared</span><span class="kshare">
        ${k.shareTargets.map((t) => t.samePublicKey
          ? html`<span class="kbadge" key=${t.appId}><${Icon} name="check" cls="ic-sm" />Same identity in ${t.appName}</span>`
          : html`<button key=${t.appId} class="btn sm" onClick=${() => openShare({ fromApp: a.id, fromKey: k.id, toApp: t.appId, toKey: t.keyId })}
              aria-label=${`Use ${a.name}'s ${k.label} in ${t.appName}`}><${Icon} name="key" cls="ic-sm" />Use in ${t.appName}</button>`)}</span></div>`}
    </div>
    <div class="ks">
      ${k.available && html`<span class=${'kbk' + (k.lastBackupAt ? ' ok' : ' warn')} title=${k.lastBackupAt ? fmtDate(k.lastBackupAt) : 'Back it up so you can get it back if this computer fails.'}>
        <${Icon} name=${k.lastBackupAt ? 'check' : 'alert'} cls="ic-sm" />${backedText(k.lastBackupAt)}</span>`}
      <div class="kacts">
        ${k.canReveal && html`<button class="btn sm ghost" onClick=${() => openReveal(a.id, k.id)} aria-label=${`Reveal ${a.name}'s ${k.label}`}>Reveal</button>`}
        ${k.available && html`<button class="btn sm" onClick=${() => openBackup({ appId: a.id, keyId: k.id })} aria-label=${`Back up ${a.name}'s ${k.label}`}>
          <${Icon} name="down" cls="ic-sm" />Back up</button>`}
      </div>
    </div>
  </div>`;
}

function Archives({ keys }) {
  const list = [...(keys.archives || [])].sort((x, y) => String(y.date).localeCompare(String(x.date)));
  return html`<section class="card" aria-labelledby="k-arch">
    <div class="card-h"><${Icon} name="box" cls="ic-sm" /><h2 id="k-arch">Archives</h2><span class="faint kcount">${list.length || ''}</span></div>
    <p class="karch-lead">AgentHub never deletes these. They hold old app data and replaced keys.</p>
    ${keys.archiveUnavailable ? html`<p class="kerr pad"><${Icon} name="alert" cls="ic-sm" />Could not list the archives right now.</p>`
      : !list.length ? html`<p class="faint pad">No archives yet.</p>`
      : html`<div class="karch" role="table" aria-label="Archives">
        <div class="kar head" role="row"><span role="columnheader">App</span><span role="columnheader">Holds</span><span role="columnheader">Date</span><span role="columnheader">Size</span><span role="columnheader">Folder</span></div>
        ${list.map((x) => html`<div class="kar" role="row">
          <span role="cell" class="ka-app"><${Glyph} id=${x.appId} name=${nameOf(keys, x.appId)} size="sm" />${nameOf(keys, x.appId)}</span>
          <span role="cell"><span class=${'kbadge' + (x.kind === 'keys' ? ' acc' : '')}>${x.kind === 'keys' ? 'Replaced keys' : 'App data'}</span></span>
          <span role="cell" class="faint">${fmtDate(x.date)}</span>
          <span role="cell" class="faint num">${fmtSize(x.size)}</span>
          <span role="cell" class="ka-path"><${PathLine} path=${x.path} label="Copy folder" /></span>
        </div>`)}
      </div>`}
  </section>`;
}

// ---------- sheets ----------
function Head({ icon, title, sub }) {
  return html`<div class="sheet-h"><span class="ksi"><${Icon} name=${icon} /></span>
    <div><h2>${title}</h2>${sub && html`<div class="sub">${sub}</div>`}</div>
    <button class="btn ghost icon x" aria-label="Close" onClick=${closeOverlay}><${Icon} name="x" /></button></div>`;
}

function Passphrase({ id, label, value, onInput, show, autofocus, describedBy }) {
  return html`<div class="field"><label for=${id}>${label}</label>
    <input id=${id} class="input mono" type=${show ? 'text' : 'password'} autocomplete="new-password" spellcheck=${false} autocapitalize="off"
      value=${value} onInput=${(e) => onInput(e.target.value)} data-autofocus=${autofocus ? '' : undefined} aria-describedby=${describedBy} /></div>`;
}

export function BackupSheet({ selection = {}, requestId }) {
  const keys = useStore((s) => s.keys);
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState(null);

  const items = scopeKeys(keys, selection);
  const st = strength(p1);
  const mismatch = p2.length > 0 && p1 !== p2;
  const ready = p1.length >= MIN && p1 === p2 && !busy && items.length > 0;
  const title = selection.keyId ? `Back up ${keyOf(keys, selection.appId, selection.keyId)?.label || 'key'}` : selection.appId ? `Back up ${nameOf(keys, selection.appId)}` : 'Back up all keys';

  const submit = async (e) => {
    e?.preventDefault();
    if (!ready) return;
    setBusy(true); setErr('');
    try {
      const { blob, filename } = await api.download('/api/keys/backup', { ...selection, passphrase: p1, ...(requestId && { requestId }) });
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement('a'), { href: url, download: filename });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      setP1(''); setP2('');
      setDone(filename);
      refreshKeys();
    } catch (e2) { setErr(e2.message); }
    setBusy(false);
  };

  if (done) {
    return html`<${Sheet} label="Backup saved" onClose=${closeOverlay} cls="keys-sheet">
      <${Head} icon="check" title="Backup saved" sub=${scopeText(keys, selection).replace(/^./, (c) => c.toUpperCase())} />
      <div class="sheet-b">
        <div class="done-box" role="status"><${Icon} name="check" /><b>Saved as <span class="mono">${done}</span></b>
          <span class="muted">Look in your Downloads folder.</span></div>
        <ul class="ktips">
          <li>Keep a copy somewhere other than this computer, like a USB stick or your password manager.</li>
          <li>Keep the passphrase apart from the file. You need both to restore.</li>
        </ul>
      </div>
      <div class="sheet-f"><span class="end"><button class="btn pri" onClick=${closeOverlay}>Done</button></span></div>
    <//>`;
  }

  return html`<${Sheet} label=${title} onClose=${closeOverlay} cls="keys-sheet">
    <${Head} icon="down" title=${title} sub=${requestId ? 'Your agent asked for this backup' : plural(items.length, 'key') + ' in one file'} />
    <form class="sheet-b" id="kb-form" onSubmit=${submit}>
      <section class="stack-sm" aria-label="Included keys">
        <div class="sec-title">In this backup</div>
        ${items.length ? html`<ul class="kinc">${items.map(({ app, key }) => html`<li><${Glyph} id=${app.id} name=${app.name} size="sm" />
            <span><b>${key.label}</b> <span class="faint">· ${app.name}</span></span>
            ${mainPublic(key.public) && html`<code class="mono faint" title=${mainPublic(key.public)}>${shorten(mainPublic(key.public), 8, 6)}</code>`}</li>`)}</ul>`
          : html`<p class="faint">There are no key files to back up yet.</p>`}
      </section>
      <section class="stack-sm" aria-label="Choose a passphrase">
        <${Passphrase} id="kb-p1" label="Passphrase" value=${p1} onInput=${setP1} show=${show} autofocus describedBy="kb-st" />
        <div class="kmeter" id="kb-st" aria-live="polite"><div class=${'kbar s' + st.score}><i></i><i></i><i></i><i></i></div><span>${st.label}</span></div>
        <${Passphrase} id="kb-p2" label="Passphrase again" value=${p2} onInput=${setP2} show=${show} describedBy=${mismatch ? 'kb-mm' : undefined} />
        ${mismatch && html`<p class="kerr" id="kb-mm"><${Icon} name="alert" cls="ic-sm" />The two passphrases are not the same.</p>`}
        <label class="kshow"><input type="checkbox" checked=${show} onChange=${(e) => setShow(e.target.checked)} />Show passphrase</label>
        <p class="note">Longer is stronger. A few unrelated words work well.</p>
      </section>
      <div class="kwarn" role="note"><${Icon} name="alert" cls="ic-sm" /><span><b>Without this passphrase the backup cannot be opened. AgentHub cannot recover it.</b>
        Write it down and keep it safe.</span></div>
      ${err && html`<p class="kerr" role="alert"><${Icon} name="alert" cls="ic-sm" />${err}</p>`}
    </form>
    <div class="sheet-f"><span class="end"><button class="btn ghost" onClick=${closeOverlay}>Cancel</button>
      <button class="btn pri" type="submit" form="kb-form" disabled=${!ready}><${Icon} name="down" cls="ic-sm" />${busy ? 'Saving…' : 'Download backup'}</button></span></div>
  <//>`;
}

function previewStatus(keys, row) {
  if (!row.changed) return { id: 'same', label: 'Same', tone: 'ok' };
  return keyOf(keys, row.appId, row.keyId)?.available ? { id: 'different', label: 'Different', tone: 'warn' } : { id: 'new', label: 'New', tone: 'info' };
}
const listNames = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

export function RestoreSheet({ requestId }) {
  const keys = useStore((s) => s.keys);
  const hubApps = useStore((s) => s.hub?.apps || []);
  const [file, setFile] = useState(null);
  const [pass, setPass] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const input = useRef(null);

  const check = async (e) => {
    e?.preventDefault();
    if (!file || !pass || busy) return;
    if (file.size > 10 * 1024 * 1024) { setErr({ message: 'This file is too large to be an AgentHub backup.' }); return; }
    setBusy(true); setErr(null);
    try {
      const backup = await file.text();
      const r = await api.post('/api/keys/restore/preview', { backup, passphrase: pass, ...(requestId && { requestId }) });
      setPass('');
      setPreview(r);
    } catch (e2) { setErr({ message: e2.message }); }
    setBusy(false);
  };
  const confirm = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api.post('/api/keys/restore/confirm', { previewId: preview.previewId, confirm: true });
      setResult(r);
      refreshKeys();
    } catch (e2) { setErr({ message: e2.message, archives: e2.body?.archives }); refreshKeys(); }
    setBusy(false);
  };

  const rows = preview?.keys || [];
  const changedApps = [...new Set(rows.filter((r) => r.changed).map((r) => r.appId))];
  const restarting = changedApps.filter((id) => hubApps.find((h) => h.id === id)?.running).map((id) => nameOf(keys, id));
  const sentence = !changedApps.length ? 'Every key already matches. Nothing will change.'
    : `${restarting.length ? `${listNames(restarting)} will restart.` : 'The app will restart if it is running.'} Your current keys are saved to the archive first.`;

  const errBox = err && html`<div class="kerr box" role="alert"><${Icon} name="alert" cls="ic-sm" /><div><p>${err.message}</p>
    ${err.archives?.length > 0 && html`<p class="faint">Your previous keys are saved here:</p>${err.archives.map((x) => html`<${PathLine} path=${x.path} label="Copy folder" />`)}`}</div></div>`;

  let body, foot;
  if (result) {
    body = html`<div class="done-box" role="status"><${Icon} name="check" /><b>${result.changed ? 'Keys restored' : 'Nothing to change'}</b>
        <span class="muted">${result.changed ? 'The apps use the keys from the backup now.' : 'Your keys already matched the backup.'}</span></div>
      <${PreviewList} keys=${keys} rows=${rows} result />
      ${result.archives?.length > 0 && html`<section class="stack-sm"><div class="sec-title">Your previous keys</div>
        <p class="note">Saved here. AgentHub never deletes them.</p>${result.archives.map((x) => html`<${PathLine} path=${x.path} label="Copy folder" />`)}</section>`}`;
    foot = html`<span class="end"><button class="btn pri" onClick=${closeOverlay}>Done</button></span>`;
  } else if (preview) {
    body = html`<p class="muted">Check that the addresses in the backup are the ones you expect.</p>
      <${PreviewList} keys=${keys} rows=${rows} />
      <div class=${'kconfirm' + (changedApps.length ? '' : ' calm')}><${Icon} name=${changedApps.length ? 'info' : 'check'} cls="ic-sm" /><p>${sentence}</p></div>
      ${errBox}`;
    foot = html`<button class="btn ghost" onClick=${() => { setPreview(null); setErr(null); }}>Back</button>
      <span class="end"><button class="btn ghost" onClick=${closeOverlay}>Cancel</button>
      <button class="btn pri" data-autofocus disabled=${busy} onClick=${confirm}>${busy ? 'Restoring…' : changedApps.length ? 'Restore keys' : 'Finish'}</button></span>`;
  } else {
    body = html`<form id="kr-form" class="stack-sm" onSubmit=${check}>
        <div class="field"><span class="lbl" id="kr-fl">Backup file</span>
          <label class=${'kfile' + (file ? ' has' : '')}>
            <input ref=${input} type="file" accept=".akb" aria-labelledby="kr-fl" data-autofocus onChange=${(e) => { setFile(e.target.files?.[0] || null); setErr(null); }} />
            <${Icon} name="file" />
            <span>${file ? html`<b>${file.name}</b><small>${fmtSize(file.size)}</small>` : html`<b>Choose a .akb file</b><small>An AgentHub keys backup</small>`}</span>
          </label></div>
        <${Passphrase} id="kr-p" label="Passphrase" value=${pass} onInput=${setPass} show=${show} />
        <label class="kshow"><input type="checkbox" checked=${show} onChange=${(e) => setShow(e.target.checked)} />Show passphrase</label>
      </form>
      <p class="note"><${Icon} name="info" cls="ic-sm" /><span>Nothing changes yet. You see what is in the backup first.</span></p>
      ${errBox}`;
    foot = html`<span class="end"><button class="btn ghost" onClick=${closeOverlay}>Cancel</button>
      <button class="btn pri" type="submit" form="kr-form" disabled=${!file || !pass || busy}>${busy ? 'Opening…' : 'Open backup'}</button></span>`;
  }

  return html`<${Sheet} label="Restore from backup" onClose=${closeOverlay} cls="keys-sheet">
    <${Head} icon="update" title="Restore from backup" sub=${requestId ? 'Your agent asked for this restore' : result ? 'Done' : preview ? 'Step 2 of 2 · Check and confirm' : 'Step 1 of 2 · Open the file'} />
    <div class="sheet-b">${body}</div>
    <div class="sheet-f">${foot}</div>
  <//>`;
}

function PreviewList({ keys, rows, result = false }) {
  if (!rows.length) return html`<p class="faint">This backup holds no keys for the apps installed here.</p>`;
  return html`<table class="t kprev">
    <thead><tr><th>Key</th><th>Now → in backup</th><th class="end">${result ? 'Result' : 'Change'}</th></tr></thead>
    <tbody>${rows.map((r) => {
      const st = previewStatus(keys, r);
      const now = mainPublic(r.current), then = mainPublic(r.imported);
      return html`<tr class=${'kp-' + st.id}>
        <td><b>${r.label}</b><small>${nameOf(keys, r.appId)}${r.backupVersion && r.backupVersion !== r.version ? ` · saved with ${r.backupVersion}` : ''}</small></td>
        <td class="mono"><span title=${now}>${now ? shorten(now, 8, 6) : '–'}</span><span class="arrow" aria-label="becomes">→</span><span title=${then}>${then ? shorten(then, 8, 6) : '–'}</span></td>
        <td class="end">${result
          ? html`<${Chip} tone=${r.changed ? 'ok' : ''}>${r.changed ? 'Restored' : 'Unchanged'}<//>`
          : html`<${Chip} tone=${st.tone}>${st.label}<//>`}</td>
      </tr>`;
    })}</tbody>
  </table>`;
}

export function RevealSheet({ appId, keyId }) {
  const keys = useStore((s) => s.keys);
  const [value, setValue] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // Drop the secret on close and when the tab is hidden for a while.
  useEffect(() => {
    const hide = () => { if (document.hidden) setValue(null); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); setValue(null); };
  }, []);
  const k = keyOf(keys, appId, keyId);
  const app = nameOf(keys, appId);
  const reveal = async () => {
    setBusy(true); setErr('');
    try { setValue((await api.post('/api/keys/reveal', { appId, keyId, confirm: true })).value); } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  const close = () => { setValue(null); closeOverlay(); };

  return html`<${Sheet} label=${'Reveal ' + (k?.label || 'key')} onClose=${close} cls="keys-sheet">
    <div class="sheet-h"><span class="ksi warn"><${Icon} name="key" /></span>
      <div><h2>Reveal ${k?.label || 'key'}</h2><div class="sub">${app}</div></div>
      <button class="btn ghost icon x" aria-label="Close" onClick=${close}><${Icon} name="x" /></button></div>
    <div class="sheet-b">
      <div class="kwarn" role="note"><${Icon} name="alert" cls="ic-sm" /><span><b>Anyone who sees this can take what this key holds.</b>
        Make sure nobody is watching your screen. Never paste it into a chat, not even with your agent.</span></div>
      ${value == null
        ? html`<p class="muted">You only need this to move the key to another wallet app. For a safe copy, use Back up instead.</p>`
        : html`<div class="ksecret" role="group" aria-label="Secret">
            <code class="mono">${value}</code>
            <div class="row"><button class="btn sm" onClick=${() => copyText(value, 'Copied. Clear your clipboard when you are done.')}><${Icon} name="copy" cls="ic-sm" />Copy</button>
              <span class="faint">AgentHub does not keep this. It disappears when you close this.</span></div>
          </div>`}
      ${err && html`<p class="kerr" role="alert"><${Icon} name="alert" cls="ic-sm" />${err}</p>`}
    </div>
    <div class="sheet-f"><span class="end">
      ${value == null
        ? html`<button class="btn ghost" onClick=${close}>Cancel</button><button class="btn warn" data-autofocus disabled=${busy} onClick=${reveal}>${busy ? 'Opening…' : 'Yes, show the secret'}</button>`
        : html`<button class="btn pri" onClick=${close}>Hide and close</button>`}
    </span></div>
  <//>`;
}

export function ShareSheet({ fromApp, fromKey, toApp, toKey }) {
  const keys = useStore((s) => s.keys);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const k = keyOf(keys, fromApp, fromKey);
  const from = nameOf(keys, fromApp), to = nameOf(keys, toApp);
  const share = async () => {
    setBusy(true); setErr('');
    try {
      await api.post('/api/keys/share', { fromApp, fromKey, toApp, toKey, confirm: true });
      toast(`${to} now uses the same identity as ${from}`);
      refreshKeys();
      closeOverlay();
    } catch (e) { setErr(e.message); setBusy(false); }
  };
  return html`<${Sheet} label=${'Use the same identity in ' + to} onClose=${closeOverlay} cls="keys-sheet">
    <${Head} icon="key" title=${'Use the same identity in ' + to} sub=${from + ' · ' + (k?.label || 'Identity')} />
    <div class="sheet-b">
      <p>${to} will post and appear as the same account as ${from}. Both apps can run at the same time.</p>
      <p class="muted">AgentHub copies only ${from}'s ${k?.label || 'identity'} to ${to}, keeps ${to}'s current key as a backup,
        and restarts ${to}. Each app keeps its own network connection key.</p>
      ${err && html`<p class="kerr" role="alert"><${Icon} name="alert" cls="ic-sm" />${err}</p>`}
    </div>
    <div class="sheet-f"><span class="end"><button class="btn ghost" onClick=${closeOverlay}>Cancel</button>
      <button class="btn pri" data-autofocus disabled=${busy} onClick=${share}>${busy ? 'Switching…' : 'Use the same identity'}</button></span></div>
  <//>`;
}

// One quiet line for Home and app pages when keys were never backed up.
export function KeysHint({ appId }) {
  const keys = useStore((s) => s.keys);
  const list = unbacked(keys, appId);
  if (!list.length) return null;
  const apps = [...new Set(list.map((x) => x.app.name))];
  const text = appId
    ? `${plural(list.length, 'key')} of this app ${list.length === 1 ? 'was' : 'were'} never backed up.`
    : `${apps.length === 1 ? apps[0] + ' has' : listNames(apps) + ' have'} keys that were never backed up.`;
  return html`<p class="khint"><${Icon} name="key" cls="ic-sm" /><span>${text}</span><a class="link" href=${hrefFor.keys()}>Open Keys</a></p>`;
}
