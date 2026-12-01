import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { rm, writeFile } from 'node:fs/promises';
import { activateFixture, call, echoId, echoPath, ok, post, stageFixture } from './helpers/page-fixture.mjs';
import { connectAgent, eventually } from './support.mjs';

const { PW_CORE, PW_CHROME } = process.env;
const skip = !PW_CORE || !PW_CHROME ? 'Set PW_CORE and PW_CHROME to run the headless browser flows.' : false;

async function agentTool(agent, name, args) {
  const result = await call(agent, 'hub_' + name, args);
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.structuredContent;
}

async function review(agent, stagingId, warning = false) {
  await agentTool(agent, 'security_scan', { stagingId });
  await agentTool(agent, 'submit_review', { stagingId, review: {
    verdict: warning ? 'warn' : 'pass',
    summary: 'Reviewed the fixture lifecycle and MCP server.',
    checked: ['cli.mjs', 'server.mjs'],
    findings: warning ? [{ severity: 'warn', file: 'cli.mjs', line: 1, evidence: 'Fixture warning for the browser flow.' }] : [],
  } });
}

test('real daemon flows in Chrome Headless Shell', { skip, timeout: 45_000 }, async t => {
  assert.equal(basename(PW_CHROME), 'chrome-headless-shell');
  const page = await activateFixture(t);
  const { manifest, ref } = await stageFixture(page);
  await post(page, '/api/sources', { url: ref });
  const { chromium } = createRequire(import.meta.url)(PW_CORE);
  const browser = await chromium.launch({ executablePath: PW_CHROME, headless: true });
  page.cleanup.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on('pageerror', error => errors.push(error.message));
  try { await tab.goto(page.origin + '/#t=' + page.token); }
  catch { assert.fail('The browser could not open the local AgentHub page.'); }

  await tab.waitForSelector('.hcard');
  assert.ok(!tab.url().includes(page.token), 'The browser left the login token in the address.');
  assert.deepEqual((await ok(page, '/api/state')).agents, []);
  await tab.locator('.side').getByText('Echo', { exact: true }).click();
  await tab.locator('.hhead').getByRole('button', { name: 'Start', exact: true }).click();
  await tab.locator('.hhead').getByRole('button', { name: 'Stop', exact: true }).waitFor();
  // An app with a dashboard opens on it; the panels are on Overview.
  await tab.locator('#tab-overview').click();
  await tab.getByText('Panel arguments arrived.').waitFor();
  await writeFile(join(page.echo.data, 'blocked'), '');
  await tab.locator('.hhead').getByRole('button', { name: 'Stop', exact: true }).click();
  await tab.locator('.hhead').getByText(/unfinished work/).waitFor();
  await tab.locator('.hhead').getByRole('button', { name: 'OK', exact: true }).click();
  await rm(join(page.echo.data, 'blocked'));

  await tab.waitForSelector('#tab-dashboard');
  await tab.focus('#tab-overview');
  await tab.keyboard.press('ArrowLeft'); // Dashboard comes first
  await tab.frameLocator('iframe').getByText('Use Open in browser to view this dashboard.').waitFor();
  const opened = context.waitForEvent('page');
  await tab.getByRole('link', { name: 'Open in browser' }).click();
  const standalone = await opened;
  await standalone.getByText('Fixture dashboard').waitFor();
  await standalone.close();
  page.allowFrame(page.origin);
  await tab.locator('#tab-overview').click();
  await tab.locator('#tab-dashboard').click();
  await tab.frameLocator('iframe').getByText('Fixture dashboard').waitFor();
  await tab.locator('#tab-logs').click();
  await tab.getByText(/echo app started/).waitFor();

  await tab.keyboard.press('Control+k');
  await tab.locator('.palette input').fill('Check the fixture inbox.');
  await tab.keyboard.press('Enter');
  const handoff = tab.locator('.sheet.handoff');
  await handoff.getByRole('heading', { name: 'No agent connected' }).waitFor();
  assert.equal(await handoff.locator('.copy.prompt code').innerText(), 'Use AgentHub: Echo: Check the fixture inbox.');
  await handoff.locator('.cl-a').nth(2).waitFor();
  assert.deepEqual(await handoff.locator('.cl-a').allInnerTexts(), ['Claude Code', 'Codex', 'Claude Desktop']);
  const agent = await connectAgent(page.paths, 'Browser fixture');
  page.cleanup.push(() => agent.close());
  // Connected, but the agent still has to be told: the sheet shows the inbox line until the agent has the request.
  await handoff.getByRole('heading', { name: 'Agent connected' }).waitFor();
  await handoff.locator('.next.tell').getByText('Check the AgentHub inbox', { exact: true }).waitFor();
  assert.deepEqual(await handoff.locator('.next .nx-ag').allInnerTexts(), ['Browser fixture']);
  const inbox = await agentTool(agent, 'inbox');
  assert.equal(inbox.items[0].text, 'Echo: Check the fixture inbox.');
  assert.equal(inbox.items[0].appId, echoId);
  await handoff.getByText('Browser fixture has your request.').waitFor();
  await handoff.waitFor({ state: 'detached' });

  await post(page, echoPath + '/settings', { moneyApproval: 'ask' });
  await tab.locator('.side').getByText('Home', { exact: true }).click();
  const approval = call(agent, 'echo_ping', { amount: 2, unit: 'TNK' });
  await tab.locator('.strip.money').getByRole('button', { name: 'Approve' }).click();
  assert.equal((await approval).content[0].text, 'pong');
  await tab.locator('.strip.money').waitFor({ state: 'detached' });

  await tab.locator('.side').getByText('Library', { exact: true }).click();
  await tab.locator('.lcard').filter({ hasText: manifest.name }).getByRole('button', { name: 'Install' }).click();
  await tab.locator('.sheet').getByRole('button', { name: 'Send to agent' }).click();
  // Right in the sheet: who does the work, the line to tell the agent, who is connected, and that it waits.
  const next = tab.locator('.sheet .next.tell');
  await next.getByText('Next: tell your agent').waitFor();
  await next.getByText('Your agent does the review and install. Tell it:').waitFor();
  assert.equal(await next.locator('.copy.prompt code').innerText(), 'Check the AgentHub inbox');
  assert.deepEqual(await next.locator('.nx-ag').allInnerTexts(), ['Browser fixture']);
  await tab.locator('.sheet-f').getByText('Waiting for your agent').waitFor();
  await eventually(async () => (await ok(page, '/api/inbox')).length, 'The install request did not reach the inbox.');
  assert.match((await agentTool(agent, 'inbox')).items[0].text, /hub_install_plan/);
  await tab.locator('.sheet .next.on-it').getByText('Your agent is on it').waitFor();
  const stage = await agentTool(agent, 'install_plan', { ref: manifest.id });
  await review(agent, stage.stagingId, true);
  const accept = tab.locator('.sheet-f input[type=checkbox]');
  await accept.waitFor();
  const install = tab.locator('.sheet-f').getByRole('button', { name: 'Install ' + manifest.name });
  assert.equal(await install.isDisabled(), true);
  await accept.check();
  await install.click();
  await tab.locator('.sheet-f').getByRole('button', { name: 'Open ' + manifest.name }).click();
  await tab.getByRole('heading', { name: new RegExp(manifest.name) }).waitFor();

  await tab.locator('.side').getByText('Echo', { exact: true }).click();
  await tab.locator('.hhead').getByRole('button', { name: /Update to/ }).click();
  await tab.getByText('Security fixes for the fixture.').waitFor();
  await tab.locator('.sheet').getByRole('button', { name: 'Send to agent' }).click();
  await tab.locator('.sheet .next.tell').getByText('Your agent does the review and update. Tell it:').waitFor();
  await eventually(async () => (await ok(page, '/api/inbox')).length, 'The update request did not reach the inbox.');
  assert.match((await agentTool(agent, 'inbox')).items[0].text, /hub_update_plan/);
  const update = await agentTool(agent, 'update_plan', { id: echoId });
  await review(agent, update.stagingId);
  await tab.locator('.sheet-f').getByRole('button', { name: 'Update Echo' }).click();
  await tab.locator('.sheet-f').getByRole('button', { name: 'Open Echo' }).click();
  await tab.getByRole('heading', { name: /Echo.*1\.1\.0/ }).waitFor();

  await tab.keyboard.press('Control+k');
  await tab.locator('.palette input').fill('activity');
  await tab.keyboard.press('Enter');
  await tab.waitForSelector('#h-act');
  await tab.locator('.fchip').getByText('Money').click();
  await tab.waitForFunction(() => {
    const rows = [...document.querySelectorAll('.ev')];
    return rows.length > 0 && rows.every(row => row.classList.contains('money'));
  });

  // Keys against the real API: an app without declarations shows its data folder; an agent's request shows and is dismissed.
  assert.match((await agentTool(agent, 'keys_backup', {})).message, /Keys/);
  await tab.locator('.side a.nav[title="Keys"]').click();
  await tab.waitForSelector('#h-keys');
  const undeclared = tab.locator('.kcard').filter({ hasText: 'Not declared yet' });
  await undeclared.getByText(page.echo.data, { exact: true }).waitFor();
  const asked = tab.locator('.strip.kreq').filter({ hasText: 'Your agent asked to back up all keys' });
  await asked.getByRole('button', { name: 'Dismiss' }).click();
  await asked.waitFor({ state: 'detached' });
  assert.deepEqual((await ok(page, '/api/keys')).requests, []);

  await tab.locator('.side').getByText('Settings', { exact: true }).click();
  await tab.locator('.seg').getByText('Light').click();
  assert.equal(await tab.evaluate(() => document.documentElement.dataset.theme), 'light');
  const locked = await (await browser.newContext()).newPage();
  await locked.goto(page.origin + '/');
  await locked.getByText('Open AgentHub from your terminal').waitFor();
  assert.deepEqual(errors, []);
});
