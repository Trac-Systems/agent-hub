#!/usr/bin/env node
// Clicks through the main flows against the mock hub and fails loudly if something does not happen.
//   PW_CORE=… PW_CHROME=… node page/dev/flow-test.mjs
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { WEATHER_APP } from './weather-station.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_CORE || 'playwright-core');
const BASE = 'http://127.0.0.1:4419';
const mockPost = (route, body) => fetch(BASE + route, {
  method: 'POST', headers: { 'X-Hub-Token': 'flow', 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const srv = spawn(process.execPath, [path.join(here, 'mock-server.mjs'), '--port', '4419', '--token', 'flow', '--fast'], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => srv.stdout.once('data', r));
const browser = await chromium.launch({ executablePath: process.env.PW_CHROME, headless: true });
const errors = [];
const step = (s) => console.log('·', s);
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errors.push(e.message));
  pg.on('console', (m) => m.type() === 'error' && !m.text().includes('409') && errors.push(m.text())); // 409 = DEX stop guard, expected

  step('token is taken from the URL and removed');
  await pg.goto(`${BASE}/#t=flow`);
  await pg.waitForSelector('.hcard');
  assert.ok(!pg.url().includes('flow'), 'token still in URL: ' + pg.url());

  step('money approval from Home');
  await pg.click('.strip.money >> text=Approve');
  await pg.waitForSelector('.strip.money', { state: 'detached' });

  step('Weather Station: Review on Home opens the Alerts tab');
  await pg.locator('.strip:has-text("sensor alert needs review")').getByRole('link', { name: 'Review' }).click();
  await pg.waitForSelector('#tab-alerts[aria-selected="true"]');
  await pg.getByRole('heading', { name: 'Rain gauge stopped reporting' }).waitFor();

  step('Weather Station: seven checks form a balanced row at 1280 px and wrap into 4 + 3 at 1024 and 768');
  await pg.click('#tab-overview');
  await pg.waitForSelector('.checks .ck >> nth=6');
  for (const [w, cols] of [[1440, 7], [1280, 7], [1024, 4], [768, 4]]) {
    await pg.setViewportSize({ width: w, height: 860 });
    await pg.waitForTimeout(150);
    const got = await pg.evaluate(() => ({
      cols: getComputedStyle(document.querySelector('.checks')).gridTemplateColumns.split(' ').length,
      hscroll: document.documentElement.scrollWidth > innerWidth,
      cut: [...document.querySelectorAll('.ck-l, .ck-t')].some((e) => e.scrollWidth > e.clientWidth),
    }));
    assert.deepEqual(got, { cols, hscroll: false, cut: false }, `sensor checks at ${w} px`);
  }
  await pg.setViewportSize({ width: 1280, height: 860 });
  assert.match(await pg.locator('.ck-card .card-h').innerText(), /46\/47 passed today/); // the not-run area does not count
  await pg.click('.ck.s-fail .ck-why.as-link');
  await pg.waitForSelector('#tab-alerts[aria-selected="true"]');

  step('Weather Station: pair a sensor, confirm the calibration fee and view the receipt');
  const station = body => mockPost('/api/dev/weather-station', body);
  assert.ok((await station({ mode: 'disconnected', balance: 10 })).ok);
  await pg.click('#tab-overview');
  const card = pg.locator('.scard.status');
  await card.getByText('Sensor disconnected', { exact: true }).waitFor({ timeout: 6000 });
  await card.getByRole('button', { name: 'Pair sensor' }).click();
  await card.getByText('Pairing…', { exact: true }).waitFor({ timeout: 6000 });
  await card.getByText('Ready to calibrate', { exact: true }).waitFor({ timeout: 6000 });
  await card.getByRole('button', { name: 'Calibrate sensor' }).click();
  await card.locator('.confirm.money').waitFor();
  assert.match(await card.locator('.confirm').innerText(), /\$2\.50 of the demo station balance/);
  await card.getByRole('button', { name: 'Confirm · 2.50 USD' }).click();
  await card.getByText('Calibrated', { exact: true }).waitFor({ timeout: 6000 });
  await pg.waitForSelector('.scard.kv >> text=7.50', { timeout: 6000 });
  await pg.click('#tab-sensors');
  await pg.getByText('DEMO-WR-0001', { exact: true }).waitFor();
  const topUp = pg.locator('.scard.has-qr');
  assert.match(await topUp.locator('.kv-text').innerText(), /Send demo credit/);
  const shown = await topUp.locator('dd.wrap .v').innerText();
  assert.ok(shown.startsWith('demostat1') && shown.length === 67, 'full address, not shortened: ' + shown);
  assert.ok(await topUp.locator('.qr svg[role="img"] path').getAttribute('d'), 'QR drawn');
  assert.equal(await topUp.evaluate((e) => e.closest('.srow').classList.contains('n1')), true, 'wide card on its own row');
  await pg.click('#tab-sampling');
  await pg.getByLabel('Sensor', { exact: true }).selectOption('Humidity');
  await pg.getByLabel('Interval (minutes)').fill('15');
  await pg.getByRole('button', { name: 'Send request' }).click();
  await pg.waitForSelector('.toast >> text=Sent to Claude Code');
  await pg.click('.side >> text=Activity');
  await pg.waitForSelector('.ev.money >> text=You paid $2.50 to calibrate the temperature sensor');
  await pg.getByText(/sample humidity every 15 minutes/).waitFor({ timeout: 6000 });

  step('Weather Station: the fee is refused without the confirmed amount');
  assert.ok((await station({ mode: 'ready', balance: 10 })).ok);
  const r = await mockPost(`/api/app/${WEATHER_APP.id}/call`, { tool: 'weather_calibrate_sensor', args: {} });
  assert.equal(r.status, 409);
  assert.ok((await station({ mode: 'calibrated', balance: 7.5 })).ok);

  step('DEX refuses to stop with an open trade');
  await pg.click('.side >> text=DEX');
  await pg.click('.hhead >> text=Stop');
  await pg.waitForSelector('text=unfinished trade');

  step('RESET starts');
  await pg.click('.side >> text=RESET');
  await pg.click('.hhead >> text=Start');
  await pg.waitForSelector('.hhead >> text=Stop', { timeout: 5000 });

  step('tabs switch with arrow keys');
  await pg.click('.side >> text=Gator');
  await pg.getByRole('heading', { name: 'BTC price' }).waitFor();
  await pg.waitForSelector('#tab-dashboard');
  await pg.focus('#tab-overview');
  await pg.keyboard.press('ArrowRight');
  await pg.waitForSelector('iframe');

  step('install: send to agent → scan → review → your OK → running');
  await pg.click('.side >> text=Library');
  await pg.click('.lcard:has-text("pixel-oracle") >> text=Install');
  await pg.waitForSelector('.sheet');
  const ok = pg.locator('.sheet-f .btn.pri');
  await pg.click('text=Send to agent');
  await pg.waitForSelector('.step.warn >> text=Hub scan', { timeout: 8000 });
  await pg.waitForSelector('.step.act >> text=Your OK', { timeout: 8000 });
  assert.equal(await ok.isDisabled(), true, 'Your OK must wait for accepting warnings');
  await pg.check('.sheet-f input[type=checkbox]');
  assert.equal(await ok.isDisabled(), false);
  await ok.click();
  await pg.waitForSelector('.sheet-f >> text=Open pixel-oracle', { timeout: 8000 });
  await pg.click('.sheet-f >> text=Open pixel-oracle');
  await pg.waitForSelector('h1:has-text("pixel-oracle")');

  step('update sheet: queue for the agent, then switch over');
  await pg.click('.side >> text=Gator');
  await pg.click('.hhead >> text=Update to');
  await pg.click('.sheet-f >> text=Send to agent');
  await pg.waitForSelector('.step.act >> text=Your OK', { timeout: 10000 });
  await pg.click('.sheet-f .btn.pri');
  await pg.waitForSelector('.sheet-f >> text=Open Gator', { timeout: 8000 });
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.sheet', { state: 'detached' });
  await pg.waitForSelector('h1:has-text("0.1.18")');

  step('palette: arrows + enter navigate; free text goes to the inbox');
  await pg.keyboard.press('Meta+k');
  await pg.waitForSelector('.palette input');
  await pg.keyboard.type('activity');
  await pg.keyboard.press('Enter');
  await pg.waitForSelector('#h-act');
  await pg.keyboard.press('Meta+k');
  await pg.keyboard.type('summarize recent temperature readings');
  await pg.keyboard.press('Enter');
  await pg.waitForSelector('.toast >> text=Sent to Claude Code'); // connected: a toast says who picks it up
  assert.equal(await pg.locator('.sheet.handoff').count(), 0);
  await pg.waitForSelector('text=Picked up your request', { timeout: 6000 });

  step('activity filter');
  await pg.click('.fchip:has-text("Money")');
  await pg.waitForFunction(() => [...document.querySelectorAll('.ev')].every((e) => e.classList.contains('money')));

  const agentsDev = (body) => mockPost('/api/dev/agents', body);
  const ho = pg.locator('.sheet.handoff');

  step('no agent: install still queues, and a sheet shows the line to paste and the connect commands');
  await agentsDev({ connected: false });
  await pg.waitForSelector('.agents-chip >> text=No agent connected');
  await pg.click('.side >> text=Library');
  await pg.click('.lcard:has-text("OpenMayhem") >> text=Install');
  await pg.click('.sheet-f >> text=Send to agent');
  await ho.locator('h2:has-text("No agent connected")').waitFor();
  assert.equal(await ho.locator('.copy.prompt code').innerText(), 'Use AgentHub to install openmayhem');
  await ho.locator('.copy.prompt button').click();
  assert.equal(await pg.evaluate(() => navigator.clipboard.readText()), 'Use AgentHub to install openmayhem');
  await ho.locator('.cl-a').nth(2).waitFor();
  assert.deepEqual(await ho.locator('.cl-a').allInnerTexts(), ['Claude Code', 'Codex', 'Claude Desktop']);
  assert.equal(await pg.locator('.toast:has-text("Queued")').count(), 0);
  await pg.keyboard.press('Escape');
  await ho.waitFor({ state: 'detached' });
  await pg.waitForSelector('.sheet .why >> text=Waiting for an agent to connect');
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.sheet', { state: 'detached' });

  step('no agent: a palette question opens the sheet too; sidebar and Agents view give each request its line');
  await pg.keyboard.press('Meta+k');
  await pg.keyboard.type('check the dex fees today');
  await pg.keyboard.press('Enter');
  await ho.locator('.copy.prompt code:text-is("Use AgentHub: check the dex fees today")').waitFor();
  await ho.locator('text=Done').click();
  await ho.waitFor({ state: 'detached' });
  // Lines come from the queued text; the mock's install prompt names the app ("Install OpenMayhem with AgentHub.").
  const queued = ['Use AgentHub to install OpenMayhem', 'Use AgentHub: check the dex fees today'];
  assert.deepEqual(await pg.locator('.side-inbox .paste-line span').allInnerTexts(), queued);
  await pg.click('.agents-chip');
  await pg.waitForSelector('#h-ag');
  assert.deepEqual(await pg.locator('.inbox-wait .paste code').allInnerTexts(), queued);

  step('an agent connects while the sheet is open: "Agent connected", the sheet closes, the inbox drains, the install runs');
  await pg.keyboard.press('Meta+k');
  await pg.keyboard.type('summarize my open trades please');
  await pg.keyboard.press('Enter');
  await ho.locator('h2:has-text("No agent connected")').waitFor();
  await agentsDev({ connected: true });
  await ho.locator('h2:has-text("Agent connected")').waitFor({ timeout: 4000 });
  await ho.waitFor({ state: 'detached', timeout: 5000 });
  await pg.waitForSelector('.inbox-wait', { state: 'detached', timeout: 6000 });
  await pg.waitForSelector('.card[aria-label="Inbox"]', { state: 'detached', timeout: 6000 });
  assert.equal(await pg.locator('.side-inbox').count(), 0);
  await pg.click('.side >> text=Library');
  await pg.click('.lcard:has-text("OpenMayhem") >> text=Install');
  await pg.waitForSelector('.step.done >> text=Fetch', { timeout: 8000 });
  await pg.keyboard.press('Escape');

  step('theme toggle');
  await pg.click('.side >> text=Settings');
  await pg.click('.seg >> text=Light');
  assert.equal(await pg.evaluate(() => document.documentElement.dataset.theme), 'light');

  step('menu collapses to icons by keyboard, the page takes the width, and the choice survives a reload');
  const mainWidth = () => pg.evaluate(() => document.getElementById('main').getBoundingClientRect().width);
  const wideMain = await mainWidth();
  await pg.getByRole('button', { name: 'Collapse menu to icons' }).focus();
  await pg.keyboard.press('Enter');
  await pg.waitForSelector('.shell.collapsed');
  assert.equal(await pg.getByRole('button', { name: 'Expand menu' }).getAttribute('aria-expanded'), 'false');
  assert.equal(await pg.locator('.side .nav .name').first().isVisible(), false);
  assert.ok(await mainWidth() > wideMain + 150, 'main did not take the freed width');
  await pg.reload();
  await pg.waitForSelector('.shell.collapsed');

  step('dashboard tab: a page that posts agenthub:height is sized to it; one that does not fills the viewport');
  await pg.goto(`${BASE}/#/app/intercom-gator/dashboard`);
  await pg.waitForSelector('.dash.sized iframe', { timeout: 5000 });
  const sized = await pg.evaluate(() => {
    const f = document.querySelector('.dash iframe');
    return { frame: f.clientHeight, view: innerHeight, inner: document.querySelector('.view').getBoundingClientRect().width, main: document.getElementById('main').clientWidth };
  });
  assert.ok(sized.frame > sized.view, `sized frame ${sized.frame}px should be taller than the viewport`);
  assert.ok(sized.main - sized.inner < 2, 'dashboard view is narrower than main');
  const inner = pg.frameLocator('.dash iframe');
  assert.equal(await inner.locator('html').evaluate((e) => e.scrollHeight > innerHeight + 1), false, 'sized frame scrolls inside');
  await pg.goto(`${BASE}/#/app/intercom-dex/dashboard`);
  await pg.waitForSelector('.dash iframe');
  await pg.waitForTimeout(400);
  const fill = await pg.evaluate(() => ({
    sized: !!document.querySelector('.dash.sized'), bottom: document.querySelector('.dash iframe').getBoundingClientRect().bottom,
    view: innerHeight, scrolls: document.getElementById('main').scrollHeight > document.getElementById('main').clientHeight,
  }));
  assert.deepEqual({ sized: fill.sized, scrolls: fill.scrolls }, { sized: false, scrolls: false });
  assert.ok(fill.view - fill.bottom < 40, `fill frame ends ${fill.view - fill.bottom}px above the viewport bottom`);
  await pg.getByRole('button', { name: 'Expand menu' }).click();
  await pg.waitForSelector('.shell:not(.collapsed)');

  step('no token → locked screen');
  const p2 = await (await browser.newContext()).newPage();
  await p2.goto(BASE + '/');
  await p2.waitForSelector('text=Open AgentHub from your terminal');
} finally {
  await browser.close();
  srv.kill();
}
if (errors.length) { console.error('Page errors:\n' + errors.join('\n')); process.exit(1); }
console.log('all flows ok');
