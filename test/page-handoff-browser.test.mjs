// The next step after a request goes to the agent, in Chrome Headless Shell against the mock hub (page/dev): each
// delivery state the hub reports (page/API.md "Inbox"), an older hub without them, and no agent connected.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { PW_CORE, PW_CHROME } = process.env;
const skip = !PW_CORE || !PW_CHROME ? 'Set PW_CORE and PW_CHROME to run the headless browser flows.' : false;
const mock = join(fileURLToPath(new URL('..', import.meta.url)), 'page/dev/mock-server.mjs');

async function hub(t, port) {
  const child = spawn(process.execPath, [mock, '--port', String(port), '--token', 'tok', '--fast'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  const base = `http://127.0.0.1:${port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'X-Hub-Token': 'tok', 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  return { base, post, inbox: () => fetch(base + '/api/inbox', { headers: { 'X-Hub-Token': 'tok' } }).then((r) => r.json()) };
}

async function browse(t, h, hash, clock = false) {
  const { chromium } = createRequire(import.meta.url)(PW_CORE);
  const browser = await chromium.launch({ executablePath: PW_CHROME, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  if (clock) await context.clock.install();
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on('pageerror', (e) => errors.push(e.message));
  await tab.goto(h.base + '/#t=tok');
  await tab.waitForSelector('.shell');
  await tab.evaluate((u) => { location.hash = u; }, hash);
  return { tab, context, errors };
}

const sendInstall = async (tab) => {
  await tab.locator('.sheet-f').getByRole('button', { name: 'Send to agent' }).click();
};

test('a form select without a value shows and sends its first option', { skip, timeout: 40_000 }, async (t) => {
  const h = await hub(t, 4476);
  await h.post('/api/dev/delivery', { mode: 'manual' });
  const { tab, errors } = await browse(t, h, '#/app/weather-station/sampling');
  assert.equal(await tab.getByLabel('Sensor', { exact: true }).inputValue(), 'Temperature');
  await tab.getByRole('button', { name: 'Send request' }).click();
  await tab.locator('.fnext').waitFor();
  assert.equal((await h.inbox())[0].text, 'Weather Station: sample temperature every 10 minutes');
  assert.deepEqual(errors, []);
});

test('queued: the sheet, the card and the indicator tell the user to tell the agent', { skip, timeout: 40_000 }, async (t) => {
  assert.equal(basename(PW_CHROME), 'chrome-headless-shell');
  const h = await hub(t, 4471);
  await h.post('/api/dev/delivery', { mode: 'manual' });
  const { tab, errors } = await browse(t, h, '#/library?install=social');
  await sendInstall(tab);
  const next = tab.locator('.sheet .next.tell');
  await next.getByText('Next: tell your agent').waitFor();
  assert.equal(await next.locator('.copy.prompt code').innerText(), 'Check the AgentHub inbox');
  assert.deepEqual(await next.locator('.nx-ag').allInnerTexts(), ['Claude Code', 'Claude Desktop']);
  assert.equal((await h.inbox())[0].delivery, 'queued');
  // Closed: the card says it waits, and the indicator carries the line.
  await tab.keyboard.press('Escape');
  await tab.locator('.lcard').filter({ hasText: 'Social' }).getByRole('button', { name: 'Waiting for your agent' }).waitFor();
  const dock = tab.locator('.dock');
  await dock.getByText('Tell your agent').waitFor();
  await dock.getByRole('button', { name: 'Copy: Check the AgentHub inbox' }).waitFor();
  // The agent reads it: the indicator says so, the card shows the install, and the indicator lets go.
  await h.post('/api/dev/delivery', { take: true });
  await tab.locator('.lcard').filter({ hasText: 'Social' }).getByRole('button', { name: 'Installing…' }).waitFor();
  await dock.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('pushed: "sent automatically", then the line after 20 s without the agent reading it; seen: on it', { skip, timeout: 40_000 }, async (t) => {
  const h = await hub(t, 4472);
  await h.post('/api/dev/delivery', { mode: 'push', hold: true });
  const { tab, context, errors } = await browse(t, h, '#/app/intercom-dex', true);
  await tab.waitForSelector('.hhead');
  await tab.keyboard.press('Control+k');
  await tab.locator('.palette input').fill('why did the last trade settle late');
  await tab.keyboard.press('Enter');
  const dock = tab.locator('.dock.open');
  await dock.locator('.next.sent').getByText('Sent to Claude Code automatically').waitFor();
  assert.equal(await dock.locator('.next .copy').count(), 0, 'nothing to copy while the push is fresh');
  await dock.locator('.nx-ag').filter({ hasText: 'Claude Code' }).getByText('auto').waitFor();
  assert.equal((await h.inbox())[0].delivery, 'pushed');
  await context.clock.fastForward(21_000);
  await dock.locator('.next.nudge').getByText('Not picked up yet. If your agent is idle, tell it:').waitFor();
  assert.equal(await dock.locator('.next .copy.prompt code').innerText(), 'Check the AgentHub inbox');
  await h.post('/api/dev/delivery', { take: true });
  await dock.locator('.next.on-it').getByText('Your agent is on it').waitFor();
  await dock.getByText('Claude Code read your request.').waitFor();
  assert.deepEqual(errors, []);
});

test('an older hub without delivery fields: queued until the request leaves the inbox', { skip, timeout: 40_000 }, async (t) => {
  const h = await hub(t, 4473);
  await h.post('/api/dev/delivery', { mode: 'legacy', hold: true });
  const { tab, errors } = await browse(t, h, '#/library?install=social');
  await sendInstall(tab);
  await tab.locator('.sheet .next.tell').waitFor();
  assert.equal((await h.inbox())[0].delivery, undefined);
  await h.post('/api/dev/delivery', { take: true });
  await tab.locator('.sheet .nx-on').waitFor();
  assert.deepEqual(errors, []);
});

test('no agent connected: the paste line in the sheet, then the inbox line once one connects', { skip, timeout: 40_000 }, async (t) => {
  const h = await hub(t, 4474);
  await h.post('/api/dev/delivery', { mode: 'manual' });
  await h.post('/api/dev/agents', { connected: false });
  const { tab, errors } = await browse(t, h, '#/library?install=social');
  await sendInstall(tab);
  const next = tab.locator('.sheet .next.no-agent');
  await next.getByText('Connect your agent, then paste this').waitFor();
  assert.equal(await next.locator('.copy.prompt code').innerText(), 'Use AgentHub to install social');
  await next.locator('summary').click();
  await next.locator('.cl-a').nth(2).waitFor();
  await h.post('/api/dev/agents', { connected: true, count: 1 });
  await tab.locator('.sheet .next.tell').getByText('Check the AgentHub inbox', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('staged and scanned without a review: the sheet asks the agent to finish that staging', { skip, timeout: 40_000 }, async (t) => {
  const h = await hub(t, 4475);
  await h.post('/api/dev/delivery', { mode: 'manual' });
  const { stagingId } = await h.post('/api/dev/stage-scanned', { id: 'social' });
  const { tab, errors } = await browse(t, h, '#/library?install=social');
  const ask = tab.locator('.sheet-f').getByRole('button', { name: 'Ask agent to review' });
  await ask.waitFor();
  await tab.locator('.sheet').getByText('The scan is in, but no review yet.').waitFor();
  await ask.click();
  await tab.locator('.sheet-f').getByText(/Waiting for (your agent|an agent)/).waitFor();
  const inbox = await h.inbox();
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].text, new RegExp(`stagingId ${stagingId}`));
  assert.match(inbox[0].text, /hub_submit_review/);
  assert.deepEqual(errors, []);
});
