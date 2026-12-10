#!/usr/bin/env node
// Screenshots of every view, dark and light, with chrome-headless-shell via playwright-core.
//   PW_CORE=/path/to/node_modules/playwright-core PW_CHROME=/path/to/chrome-headless-shell node page/dev/shoot.mjs [only[,only…]]
// Starts its own mock servers on 4417/4418/4420 and writes <name>-<theme>.png to PW_SHOTS_DIR or page/dev/shots.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { WEATHER_APP } from './weather-station.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_CORE || 'playwright-core');
const executablePath = process.env.PW_CHROME;
if (executablePath && path.basename(executablePath) !== 'chrome-headless-shell') {
  throw new Error('PW_CHROME must point to chrome-headless-shell.');
}
const only = process.argv[2] || '';
const OUT = process.env.PW_SHOTS_DIR || path.join(here, 'shots');
await mkdir(OUT, { recursive: true });

const servers = [];
let freshPort = 0;
async function server(port, extra = []) {
  const p = spawn(process.execPath, [path.join(here, 'mock-server.mjs'), '--port', String(port), '--token', 'shot', '--fast', ...extra], { stdio: ['ignore', 'pipe', 'inherit'] });
  servers.push(p);
  p.base = `http://127.0.0.1:${port}`;
  await Promise.race([
    once(p.stdout, 'data'),
    once(p, 'exit').then(([code]) => { throw new Error(`Mock server on port ${port} exited with code ${code}.`); }),
  ]);
  return p;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const A = 'http://127.0.0.1:4417';
const F = 'http://127.0.0.1:4418';
const H = 'http://127.0.0.1:4420'; // own server for the agent hand-off shots, so their inbox and activity stay out of the others
const K = 'http://127.0.0.1:4421'; // own server for Keys: backups and restores change its state; each shot resets it
const api = (base, p, body = {}) => fetch(base + p, { method: 'POST', headers: { 'X-Hub-Token': 'shot', 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const stationRoute = '#/app/' + WEATHER_APP.id;
const setStation = body => api(A, '/api/dev/weather-station', body);
const resetStation = () => setStation({ mode: 'calibrated', balance: 10 });
const agents = (body) => api(H, '/api/dev/agents', { drop: true, ...body });
const noAgent = () => agents({ connected: false });
const sendInstall = async (pg) => { await pg.click('.sheet-f >> text=Send to agent'); await pg.waitForSelector('.sheet .next'); };
// The next step after a request (components/handoff.js). `fresh` shots get their own mock hub, so each install
// starts from the Install button; `hub(path, body)` posts to it.
const delivery = (hub, body) => hub('/api/dev/delivery', body);
const askDex = async (pg) => {
  await pg.keyboard.press('Meta+k'); await sleep(250);
  await pg.keyboard.type('why did the last trade settle late'); await pg.keyboard.press('Enter');
};
const installSocial = '#/library?install=social';
const handoffShots = [
  { name: '31-install-queued', url: installSocial, fresh: true, before: (hub) => delivery(hub, { mode: 'manual' }), after: sendInstall },
  { name: '31b-install-queued-narrow', url: installSocial, width: 390, height: 844, fresh: true, before: (hub) => delivery(hub, { mode: 'manual' }), after: sendInstall },
  { name: '32-install-pushed', url: installSocial, fresh: true, before: (hub) => delivery(hub, { mode: 'push', hold: true }), after: sendInstall },
  { name: '32b-install-pushed-not-read', url: installSocial, fresh: true, clock: true, before: (hub) => delivery(hub, { mode: 'push', hold: true }),
    after: async (pg, hub, ctx) => { await sendInstall(pg); await ctx.clock.fastForward(21_000); await pg.waitForSelector('.sheet .next.nudge'); } },
  { name: '33-install-seen', url: installSocial, fresh: true, before: (hub) => delivery(hub, { mode: 'push', hold: true }),
    after: async (pg, hub) => { await sendInstall(pg); await delivery(hub, { take: true }); await pg.waitForSelector('.sheet .nx-on'); } },
  { name: '34-install-no-agent', url: installSocial, fresh: true, before: (hub) => hub('/api/dev/agents', { connected: false }),
    after: async (pg) => { await sendInstall(pg); await pg.click('.sheet .next summary'); } },
  { name: '34b-install-no-agent-narrow', url: installSocial, width: 390, height: 844, fresh: true, before: (hub) => hub('/api/dev/agents', { connected: false }), after: sendInstall },
  { name: '35-library-waiting', url: installSocial, fresh: true, before: (hub) => delivery(hub, { mode: 'manual' }),
    after: async (pg) => { await sendInstall(pg); await pg.keyboard.press('Escape'); await pg.waitForSelector('.dock'); } },
  { name: '35b-library-waiting-narrow', url: installSocial, width: 390, height: 844, fresh: true, before: (hub) => delivery(hub, { mode: 'manual' }),
    after: async (pg) => { await sendInstall(pg); await pg.keyboard.press('Escape'); await pg.waitForSelector('.dock'); } },
  { name: '36-ask-indicator', url: '#/app/intercom-dex', fresh: true, before: (hub) => delivery(hub, { mode: 'manual' }),
    after: async (pg) => { await askDex(pg); await pg.waitForSelector('.dock.open'); } },
  { name: '36b-ask-indicator-narrow', url: '#/app/intercom-dex', width: 390, height: 844, fresh: true, before: (hub) => delivery(hub, { mode: 'manual' }),
    after: async (pg) => { await pg.evaluate(() => document.querySelector('.search')?.click()); await sleep(250); await pg.keyboard.type('why did the last trade settle late'); await pg.keyboard.press('Enter'); await pg.waitForSelector('.dock.open'); } },
  { name: '37-ask-pushed-on-it', url: '#/app/intercom-dex', fresh: true, before: (hub) => delivery(hub, { mode: 'push', hold: true }),
    after: async (pg, hub) => { await askDex(pg); await pg.waitForSelector('.dock .next.sent'); await delivery(hub, { take: true }); await pg.waitForSelector('.dock .next.on-it'); } },
  { name: '38-ask-no-agent-then-connected', url: '#/app/intercom-dex', fresh: true,
    before: async (hub) => { await delivery(hub, { mode: 'manual' }); await hub('/api/dev/agents', { connected: false }); },
    after: async (pg, hub) => { await askDex(pg); await pg.waitForSelector('.sheet.handoff'); await hub('/api/dev/agents', { connected: true, count: 1 }); await pg.waitForSelector('.sheet.handoff .next.tell'); } },
  { name: '39-agents-requests', url: '#/agents', fresh: true,
    before: async (hub) => { await delivery(hub, { mode: 'manual' }); for (const [text, appId] of [['Install OpenMayhem with AgentHub.'], ['DEX: why did the last trade settle late?', 'intercom-dex']]) await hub('/api/inbox', { text, appId }); } },
];
const pending = async () => {
  await noAgent();
  for (const [text, appId] of [['Install OpenMayhem with AgentHub.'], ['DEX: why did the last trade settle late?', 'intercom-dex'], ['Summarize hourly readings', WEATHER_APP.id]]) {
    await api(H, '/api/inbox', { text, appId });
  }
};

// Keys: a fresh key state per shot, a real (mock) backup file for the restore shots, typed passphrases.
const resetKeys = () => api(K, '/api/dev/keys', { reset: true });
const PASS = 'maple orbit 7 harbor';
let tmp;
async function backupFile() {
  const res = await fetch(K + '/api/keys/backup', { method: 'POST', headers: { 'X-Hub-Token': 'shot', 'content-type': 'application/json' }, body: JSON.stringify({ passphrase: PASS }) });
  tmp ??= await mkdtemp(path.join(os.tmpdir(), 'agenthub-keys-shots-'));
  const file = path.join(tmp, /filename="([^"]+)"/.exec(res.headers.get('content-disposition'))[1]);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
  return file;
}
const typeBackup = async (pg) => {
  await pg.getByRole('button', { name: 'Back up all keys' }).click();
  await pg.getByLabel('Passphrase', { exact: true }).fill(PASS);
  await pg.getByLabel('Passphrase again').fill(PASS);
};
const restorePreview = async (pg) => {
  const file = await backupFile();
  await pg.getByRole('button', { name: 'Restore from backup' }).click();
  await pg.locator('.kfile input').setInputFiles(file);
  await pg.getByLabel('Passphrase', { exact: true }).fill(PASS);
  await pg.getByRole('button', { name: 'Open backup' }).click();
  await pg.waitForSelector('table.kprev');
};
const keysShots = [
  { name: '40-keys', url: '#/keys' },
  { name: '40b-keys-full', url: '#/keys', height: 1640 },
  { name: '40c-keys-390', url: '#/keys', width: 390, height: 844 },
  { name: '40d-keys-390-full', url: '#/keys', width: 390, height: 3100 },
  { name: '40e-keys-menu-collapsed', url: '#/keys', collapsed: true },
  { name: '40f-keys-value-expanded', url: '#/keys', after: (pg) => pg.getByRole('button', { name: 'Show full address' }).first().click() },
  { name: '41-keys-backup', url: '#/keys', after: typeBackup },
  { name: '41b-keys-backup-390', url: '#/keys', width: 390, height: 844, after: typeBackup },
  { name: '41c-keys-backup-mismatch', url: '#/keys', after: async (pg) => { await typeBackup(pg); await pg.getByLabel('Passphrase again').fill('maple orbit'); } },
  { name: '41d-keys-backup-saved', url: '#/keys', after: async (pg) => { await typeBackup(pg); await pg.getByRole('button', { name: 'Download backup' }).click(); await pg.waitForSelector('text=Backup saved'); } },
  { name: '41e-keys-agent-request', url: '#/keys', after: (pg) => pg.getByRole('button', { name: 'Continue' }).click() },
  { name: '42-keys-restore-pick', url: '#/keys', after: (pg) => pg.getByRole('button', { name: 'Restore from backup' }).click() },
  { name: '42b-keys-restore-preview', url: '#/keys', after: restorePreview },
  { name: '42c-keys-restore-preview-390', url: '#/keys', width: 390, height: 844, after: restorePreview },
  { name: '42d-keys-restore-done', url: '#/keys', after: async (pg) => { await restorePreview(pg); await pg.getByRole('button', { name: 'Restore keys' }).click(); await pg.waitForSelector('text=Keys restored'); } },
  { name: '43-keys-reveal-confirm', url: '#/keys', after: (pg) => pg.getByRole('button', { name: /^Reveal / }).click() },
  { name: '43b-keys-reveal-shown', url: '#/keys', after: async (pg) => { await pg.getByRole('button', { name: /^Reveal / }).click(); await pg.getByRole('button', { name: 'Yes, show the secret' }).click(); await pg.waitForSelector('.ksecret'); } },
  { name: '43c-keys-reveal-shown-390', url: '#/keys', width: 390, height: 844, after: async (pg) => { await pg.getByRole('button', { name: /^Reveal / }).click(); await pg.getByRole('button', { name: 'Yes, show the secret' }).click(); await pg.waitForSelector('.ksecret'); } },
  { name: '44-keys-home-hint', url: '#/', height: 1200 },
  { name: '44b-keys-home-hint-390', url: '#/', width: 390, height: 2400 },
  { name: '44c-keys-gator-overview-hint', url: '#/app/intercom-gator', height: 1300 },
  { name: '45-loop-gator-overview', url: '#/app/intercom-gator/overview', height: 1500 },
  { name: '45b-loop-reset-stopped', url: '#/app/reset/overview', height: 900 },
  { name: '45c-loop-gator-narrow', url: '#/app/intercom-gator/overview', width: 390, height: 1900 },
  { name: '44d-keys-gator-settings', url: '#/app/intercom-gator/settings' },
  { name: '44e-keys-reset-settings-undeclared', url: '#/app/reset/settings' },
].map((s) => ({ ...s, base: K, before: resetKeys }));

const shots = [
  { name: '01-home-overview', url: '#/' },
  { name: '60-settings-telegram', url: '#/settings', height: 1100 },
  { name: '61-computers', url: '#/computers', height: 1100 },
  { name: '61b-computers-390', url: '#/computers', width: 390, height: 1400 },
  { name: '62-gator-settings-features', url: '#/app/intercom-gator/settings', height: 1200 },
  { name: '62b-gator-feature-on', url: '#/app/intercom-gator/settings', height: 1200, fresh: true,
    after: async (pg) => { await pg.click('[role=switch][aria-label="Community intel"]'); await pg.waitForSelector('text=Runs every 8 h'); } },
  { name: '02-weather-station-overview', url: stationRoute },
  { name: '02b-weather-station-sensors', url: stationRoute + '/sensors' },
  { name: '02c-weather-station-sampling', url: stationRoute + '/sampling' },
  { name: '02d-weather-station-alerts', url: stationRoute + '/alerts' },
  { name: '02e-weather-station-disconnected', url: stationRoute, before: () => setStation({ mode: 'disconnected', balance: 0 }), reset: resetStation },
  { name: '02f-weather-station-calibration-confirm', url: stationRoute, before: () => setStation({ mode: 'ready', balance: 10 }), reset: resetStation,
    after: pg => pg.getByRole('button', { name: 'Calibrate sensor' }).click() },
  { name: '03-dex-overview', url: '#/app/intercom-dex' },
  { name: '04-gator-overview', url: '#/app/intercom-gator' },
  { name: '05-dex-dashboard', url: '#/app/intercom-dex/dashboard' },
  { name: '06-weather-station-logs', url: stationRoute + '/logs' },
  { name: '07-dex-settings', url: '#/app/intercom-dex/settings' },
  { name: '08-reset-stopped', url: '#/app/reset' },
  { name: '09-library-overview', url: '#/library' },
  { name: '09b-library-add-source', url: '#/library', after: async (pg) => { await pg.click('text=Add source'); await sleep(250); await pg.keyboard.type('github.com/ava-x/apps'); } },
  { name: '10-openmayhem-install', url: '#/library?install=openmayhem' },
  { name: '11-pixel-oracle-review', url: '#/library?install=pixel-oracle', before: async (theme) => { if (theme === 'dark') await api(A, '/api/dev/stage/pixel-oracle'); },
    after: async (pg) => { await pg.click('.fnd >> text=Where'); } },
  { name: '12-gator-update', url: '#/app/intercom-gator?update=intercom-gator' },
  { name: '13-activity-feed', url: '#/activity' },
  { name: '14-connected-agents', url: '#/agents' },
  { name: '15-weather-station-command-palette', url: stationRoute, after: async (pg) => { await pg.keyboard.press('Meta+k'); await sleep(250); await pg.keyboard.type('summarize hourly readings'); } },
  { name: '16-command-palette-navigation', url: '#/', after: async (pg) => { await pg.keyboard.press('Meta+k'); await sleep(250); await pg.keyboard.type('gat'); } },
  { name: '17-hub-settings', url: '#/settings' },
  { name: '18-fresh', url: '#/', base: F },
  { name: '19-first-run-library', url: '#/library', base: F },
  { name: '20-home-narrow', url: '#/', width: 768 },
  { name: '21-weather-station-narrow', url: stationRoute, width: 768 },
  { name: '22-install-handoff', url: '#/library?install=openmayhem', base: H, before: noAgent, after: sendInstall },
  { name: '23-install-handoff-narrow', url: '#/library?install=openmayhem', base: H, width: 390, height: 844, before: noAgent, after: sendInstall },
  { name: '25-request-sent-indicator', url: '#/app/intercom-dex', base: H, before: () => agents({ connected: true, count: 1 }),
    after: async (pg) => { await askDex(pg); await pg.waitForSelector('.dock'); } },
  { name: '26-agents-inbox', url: '#/agents', base: H, before: pending },
  { name: '27-agents-inbox-narrow', url: '#/agents', base: H, width: 390, height: 844, before: pending },
  // Menu collapsed by the owner, and app dashboards embedded at full width (Gator's stand-in posts agenthub:height).
  { name: '28-home-menu-collapsed', url: '#/', collapsed: true },
  { name: '28b-home-1024', url: '#/', width: 1024 },
  { name: '28c-home-1024-menu-collapsed', url: '#/', width: 1024, collapsed: true },
  { name: '28d-weather-station-menu-collapsed', url: stationRoute, collapsed: true },
  { name: '29-gator-dashboard-sized', url: '#/app/intercom-gator/dashboard' },
  { name: '29b-gator-dashboard-sized-scrolled', url: '#/app/intercom-gator/dashboard', collapsed: true, after: (pg) => pg.evaluate(() => { const m = document.getElementById('main'); m.style.scrollBehavior = 'auto'; m.scrollTop = m.scrollHeight; }) },
  { name: '29c-gator-dashboard-sized-1024', url: '#/app/intercom-gator/dashboard', width: 1024, collapsed: true },
  { name: '30-dex-dashboard-fill', url: '#/app/intercom-dex/dashboard' },
  { name: '30b-dex-dashboard-fill-collapsed', url: '#/app/intercom-dex/dashboard', collapsed: true },
  { name: '30c-dex-dashboard-fill-1024', url: '#/app/intercom-dex/dashboard', width: 1024 },
  { name: '30d-dex-dashboard-fill-768', url: '#/app/intercom-dex/dashboard', width: 768 },
  ...keysShots,
  ...handoffShots,
];

const SENSOR_STATES = [
  ['Sensor disconnected', { mode: 'disconnected', balance: 0 }],
  ['Pairing…', { mode: 'pairing', balance: 10 }],
  ['Ready to calibrate', { mode: 'ready', balance: 0 }, 'Insufficient balance'],
  ['Ready to calibrate', { mode: 'ready', balance: 10 }],
  ['Ready to calibrate', { mode: 'ready', balance: 10 }, 'Confirm calibration'],
  ['Calibrating…', { mode: 'calibrating', balance: 7.5 }],
  ['Calibrated', { mode: 'calibrated', balance: 7.5 }],
  ['Calibration expired', { mode: 'expired', balance: 10 }],
  ['Sensor error', { mode: 'fault', balance: 10 }],
];
const SENSOR_SHOT = '02g-weather-station-sensor-states';
const CHECKS_SHOT = '02h-weather-station-checks-widths';

async function sensorStates(theme) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme, deviceScaleFactor: 2 });
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errors.push(`states/${theme}: ${e.message}`));
  const cards = [];
  for (const [index, [label, state, caption = label]] of SENSOR_STATES.entries()) {
    await setStation(state);
    await pg.goto(`${A}/?capture=${index}#t=shot`);
    await pg.waitForSelector('.shell');
    await pg.evaluate(route => { location.hash = route; }, stationRoute);
    const card = pg.locator('.scard.status');
    await card.locator('.lv').getByText(label, { exact: true }).waitFor();
    if (caption === 'Confirm calibration') {
      await card.getByRole('button', { name: 'Calibrate sensor' }).click();
      await card.locator('.confirm.money').waitFor();
    }
    cards.push([caption, (await card.screenshot()).toString('base64')]);
  }
  await resetStation();
  const bg = theme === 'dark' ? '#0B0B0C' : '#F5F5F5';
  const ink = theme === 'dark' ? '#A1A1AA' : '#52525B';
  await pg.setViewportSize({ width: 1240, height: 900 });
  await pg.setContent(`<body style="margin:0;background:${bg};font:500 13px system-ui;color:${ink}">
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:22px 18px;padding:28px">
    ${cards.map(([l, b]) => `<figure style="margin:0"><figcaption style="margin:0 0 8px 2px">${l}</figcaption><img style="width:100%;display:block" src="data:image/png;base64,${b}"></figure>`).join('')}
    </div></body>`);
  await sleep(200);
  await pg.screenshot({ path: path.join(OUT, `${SENSOR_SHOT}-${theme}.png`), fullPage: true });
  await ctx.close();
}

// Sensor checks at four viewport widths, in one picture per theme.
async function checkWidths(theme) {
  const cards = [];
  for (const w of [1440, 1280, 1024, 768]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, colorScheme: theme, deviceScaleFactor: 2 });
    const pg = await ctx.newPage();
    pg.on('pageerror', (e) => errors.push(`areas/${theme}/${w}: ${e.message}`));
    await pg.goto(`${A}/#t=shot`);
    await pg.waitForSelector('.shell');
    await pg.evaluate(route => { location.hash = route; }, stationRoute);
    await pg.waitForSelector('.ck-card');
    await sleep(500);
    cards.push([`${w} px`, w, (await pg.locator('.ck-card').screenshot()).toString('base64')]);
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: { width: 1240, height: 900 }, colorScheme: theme });
  const pg = await ctx.newPage();
  const bg = theme === 'dark' ? '#0B0B0C' : '#F5F5F5';
  const ink = theme === 'dark' ? '#A1A1AA' : '#52525B';
  await pg.setContent(`<body style="margin:0;background:${bg};font:500 13px system-ui;color:${ink}">
    <div style="display:grid;gap:22px;padding:28px">
    ${cards.map(([l, w, b]) => `<figure style="margin:0"><figcaption style="margin:0 0 8px 2px">${l}</figcaption><img style="width:${Math.round(w * 0.78)}px;display:block" src="data:image/png;base64,${b}"></figure>`).join('')}
    </div></body>`);
  await sleep(200);
  await pg.screenshot({ path: path.join(OUT, `${CHECKS_SHOT}-${theme}.png`), fullPage: true });
  await ctx.close();
}

const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];
try {
  await server(4417);
  await server(4418, ['--fresh']);
  await server(4420);
  await server(4421);
  for (const theme of ['dark', 'light']) {
    for (const s of shots) {
      if (only && !only.split(',').some((o) => s.name.includes(o))) continue;
      const own = s.fresh ? await server(4430 + (++freshPort % 60)) : null;
      const base = own ? own.base : s.base || A;
      const hub = (p, body) => api(base, p, body);
      if (s.before) await s.before(own ? hub : theme, hub);
      const ctx = await browser.newContext({ viewport: { width: s.width || 1440, height: s.height || 900 }, colorScheme: theme, deviceScaleFactor: 1 });
      if (s.clock) await ctx.clock.install();
      if (s.collapsed) await ctx.addInitScript(() => localStorage.setItem('agent-hub.side', 'collapsed'));
      const pg = await ctx.newPage();
      pg.on('console', (m) => { if (m.type() === 'error') errors.push(`${s.name}/${theme}: ${m.text()}`); });
      pg.on('pageerror', (e) => errors.push(`${s.name}/${theme}: ${e.message}`));
      await pg.goto(`${base}/#t=shot`);
      await pg.waitForSelector('.shell');
      await pg.evaluate((u) => { location.hash = u; }, s.url);
      await sleep(700);
      if (s.after) await s.after(pg, hub, ctx);
      await sleep(350);
      await pg.screenshot({ path: path.join(OUT, `${s.name}-${theme}.png`) });
      await ctx.close();
      if (own) { own.kill(); servers.splice(servers.indexOf(own), 1); }
      if (s.reset) await s.reset();
    }
    if (SENSOR_SHOT.includes(only)) await sensorStates(theme);
    if (CHECKS_SHOT.includes(only)) await checkWidths(theme);
  }
} finally {
  for (const server of servers) server.kill();
  await browser.close();
  if (tmp) await rm(tmp, { recursive: true, force: true });
}
if (errors.length) { console.log('Console errors:\n' + errors.join('\n')); process.exitCode = 1; }
else console.log('ok');
