import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { activateFixture, call, echoId, echoPath, location, ok, post, stageFixture } from './helpers/page-fixture.mjs';
import { archiveUrl, native, nativePath, releaseFixture, repo, reviewedAt, reviewedFixture } from './helpers/reviewed-fixture.mjs';
import { connectAgent, eventually, temporary } from './support.mjs';
import { startDaemon } from '../src/daemon/index.mjs';
import { InstallService } from '../src/install/service.mjs';
import { SourceStore } from '../src/sources/index.mjs';
import { sha256 } from '../src/sources/signatures.mjs';
import { StateStore } from '../src/state.mjs';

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
  // Keep running: an app that asks for it keeps its page (not reloaded) in the dock on other hub pages.
  const inFrame = tab.frameLocator('iframe');
  const born = await inFrame.locator('#born').innerText();
  await inFrame.locator('#keep').click();
  await tab.locator('.side').getByText('Home', { exact: true }).click();
  await tab.locator('.kept-dock .kept iframe').waitFor();
  assert.equal(await inFrame.locator('#born').innerText(), born, 'the kept page was not reloaded');
  await eventually(async () => await inFrame.locator('#docked').innerText() === 'yes', 'The app did not hear it is docked.');
  await tab.locator('.kept-back').click();
  await tab.locator('.dash-slot iframe').waitFor();
  assert.equal(await tab.locator('.kept-dock .kept').count(), 0);
  assert.equal(await inFrame.locator('#born').innerText(), born, 'back on its tab, still the same page');
  await eventually(async () => await inFrame.locator('#docked').innerText() === 'no', 'The app did not hear it is back.');
  // Released: leaving the tab closes the page as before.
  await inFrame.locator('#release').click();
  await tab.locator('#tab-overview').click();
  await eventually(async () => await tab.locator('iframe').count() === 0, 'A released page did not close with its tab.');
  assert.equal(await tab.locator('.kept-dock .kept').count(), 0);
  await tab.locator('#tab-dashboard').click();
  await tab.frameLocator('iframe').getByText('Fixture dashboard').waitFor();
  assert.notEqual(await tab.frameLocator('iframe').locator('#born').innerText(), born, 'a new page after release');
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

// Library › Sources, Add app and the trust tiers against a real daemon with a signed reviewed list (test/helpers).
test('sources, add app, trust badges, icons and revocations in Chrome Headless Shell', { skip, timeout: 60_000 }, async t => {
  assert.equal(basename(PW_CHROME), 'chrome-headless-shell');
  const release = releaseFixture('1.0.0', { files: { [nativePath]: native } });
  const urlRelease = releaseFixture('1.0.0', { id: 'sidecar-app', url: archiveUrl, overrides: { name: 'Sidecar' } });
  const fixture = reviewedFixture({ releases: [release], urlRelease });
  const reviewedEntry = { ...release.entry, nativeFiles: { [nativePath]: sha256(native) } };
  fixture.setReviewed({ apps: [reviewedEntry] });
  const { paths, cleanup } = await temporary(t);
  const daemon = await startDaemon({ paths, keychain: { get: async () => undefined },
    pageOptions: { defaultPort: 0, fetch: fixture.fetch },
    installFactory: options => new InstallService({ ...options, offline: true, sources: new SourceStore({ ...options, ...fixture }) }),
  });
  cleanup.push(() => daemon.close());
  const page = await location(paths);
  const { chromium } = createRequire(import.meta.url)(PW_CORE);
  const browser = await chromium.launch({ executablePath: PW_CHROME, headless: true });
  cleanup.push(() => browser.close());
  const tab = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on('pageerror', error => errors.push(error.message));
  await tab.goto(page.origin + '/#t=' + page.token);
  await tab.waitForSelector('.side');
  await tab.evaluate(() => { location.hash = '/library'; });

  // The reviewed list introduces the app before its repository is a source.
  const card = tab.locator('.lcard').filter({ hasText: 'Fixture' });
  await card.locator('.trust.reviewed').getByText('Reviewed by Trac').waitFor();

  // Sources: both built-ins are labeled and cannot be removed.
  await tab.locator('#ltab-sources').click();
  const rows = tab.locator('.srcs .src');
  await rows.locator('.src-m b').nth(1).waitFor();
  assert.deepEqual(await rows.locator('.src-m b').allInnerTexts(), ['Trac Systems', 'Reviewed by Trac']);
  for (const name of ['Trac Systems', 'Reviewed by Trac']) {
    const row = tab.locator(`.src[aria-label="${name}"]`);
    await row.getByText('Built in').waitFor();
    assert.equal(await row.getByRole('button', { name: 'Remove ' + name }).count(), 0);
  }
  await tab.getByText('No sources of your own yet.', { exact: false }).waitFor();

  // Add sources through the dialog: an invalid one is refused in place, GitHub and archive links are listed.
  const addSource = async (url) => {
    await tab.locator('.vh').getByRole('button', { name: 'Add source' }).click();
    await tab.locator('#src-url').fill(url);
    await tab.locator('.dialog').getByRole('button', { name: 'Add source' }).click();
  };
  await addSource('invalid');
  await tab.locator('.dialog .ferr').waitFor();
  assert.equal(await tab.locator('#src-url').getAttribute('aria-invalid'), 'true');
  await tab.locator('.dialog').getByRole('button', { name: 'Cancel' }).click();
  await addSource(repo);
  await tab.locator(`.src[aria-label="${repo}"]`).getByText('1 app').waitFor();
  await addSource(archiveUrl);
  await addSource('https://broken.fixture.invalid/release.tgz');
  const broken = tab.locator('.src[aria-label="broken.fixture.invalid"]');
  await broken.getByRole('button', { name: 'Refresh broken.fixture.invalid' }).click();
  await broken.locator('.src-err').getByText(/HTTP 404/).waitFor();
  const github = tab.locator(`.src[aria-label="${repo}"]`);
  await github.getByRole('button', { name: 'Refresh ' + repo }).click();
  await tab.locator('.toast').getByText(`${repo} is up to date`).waitFor();
  // Remove asks first; Cancel keeps the source.
  await broken.getByRole('button', { name: 'Remove broken.fixture.invalid' }).click();
  await broken.getByRole('button', { name: 'Cancel' }).click();
  await broken.getByRole('button', { name: 'Remove broken.fixture.invalid' }).click();
  await broken.locator('[data-confirm]').click();
  await broken.waitFor({ state: 'detached' });
  assert.ok(!(await ok(page, '/api/sources')).some(source => source.name === 'broken.fixture.invalid'));

  // Apps: each tier has its badge, and GitHub and archive apps show their own icons (by iconKey).
  await tab.locator('#ltab-apps').click();
  const sidecar = tab.locator('.lcard').filter({ hasText: 'Sidecar' });
  await sidecar.locator('.trust.community').getByText('Community').waitFor();
  await card.locator('.glyph.img img').waitFor();
  await sidecar.locator('.glyph.img img').waitFor();
  const library = await ok(page, '/api/library');
  const icons = await ok(page, '/api/icons');
  for (const [name, row] of [['Fixture', library.find(item => item.id === 'fixture-app')], ['Sidecar', library.find(item => item.id === 'sidecar-app')]]) {
    assert.equal(await tab.locator('.lcard').filter({ hasText: name }).locator('.glyph img').getAttribute('src'), icons[row.iconKey]);
  }
  await tab.locator('.seg').getByRole('button', { name: 'Reviewed' }).click();
  assert.deepEqual(await tab.locator('.lcard b').allInnerTexts(), ['Fixture']);
  await tab.locator('.seg').getByRole('button', { name: 'All' }).click();

  // Add app: an invalid link stays in the dialog with the hub's message.
  await tab.locator('.vh').getByRole('button', { name: 'Add app' }).click();
  await tab.locator('#add-url').fill('/a/local/path');
  await tab.locator('.dialog').getByRole('button', { name: 'Continue' }).click();
  await tab.locator('.dialog .ferr').waitFor();
  // A repository link stages the reviewed release and continues into the install sheet.
  await tab.locator('#add-url').fill(repo);
  await tab.locator('.dialog').getByRole('button', { name: 'Continue' }).click();
  const sheet = tab.locator('.sheet');
  await sheet.getByRole('heading', { name: 'Install Fixture' }).waitFor();
  await sheet.locator('.sheet-h .trust.reviewed').getByText('Reviewed by Trac').waitFor();
  await sheet.getByText('Waits for your agent to run the hub scan.', { exact: false }).waitFor();
  await tab.locator('.sheet-f').getByRole('button', { name: 'Ask agent to review' }).waitFor();
  assert.equal(await tab.locator('.dialog').count(), 0);
  const [staged] = (await ok(page, '/api/state')).installs;
  assert.equal(staged.id, 'fixture-app');
  const agent = await connectAgent(paths, 'Browser fixture');
  cleanup.push(() => agent.close());
  await review(agent, staged.stagingId);
  const files = sheet.locator('.native');
  await files.getByText('1 native file, pinned by hash').waitFor();
  assert.equal(await files.locator('.p').innerText(), nativePath);
  assert.equal(await files.locator('.h').innerText(), sha256(native).slice(0, 12));
  await tab.locator('.sheet-f').getByRole('button', { name: 'Install Fixture' }).waitFor();
  assert.equal(await tab.locator('.sheet-f').getByRole('button', { name: 'Install Fixture' }).isDisabled(), false);
  await tab.locator('.sheet-f').getByRole('button', { name: 'Cancel install' }).click();
  await eventually(async () => !(await ok(page, '/api/state')).installs.some(item => item.stagingId === staged.stagingId), 'The staged release was not cancelled.');
  await tab.keyboard.press('Escape');

  // Trac revokes the release: the card says why and cannot install it; an installed copy says so on its page.
  fixture.setReviewed({ apps: [reviewedEntry], revoked: [{ id: 'fixture-app', version: '1.0.0', reason: 'Release withdrawn', at: reviewedAt }] });
  await post(page, '/api/sources/trac/refresh', {});
  await post(page, '/api/sources/trac/refresh', {});
  await tab.reload();
  await tab.evaluate(() => { location.hash = '/library'; });
  await card.locator('.revoked').getByText('Release withdrawn', { exact: false }).waitFor();
  assert.equal(await card.getByRole('button', { name: 'Revoked' }).isDisabled(), true);
  await tab.evaluate(() => { location.hash = '/library?install=fixture-app'; });
  await sheet.locator('.revoked').getByText('Revoked by Trac').waitFor();
  assert.equal(await tab.locator('.sheet-f').count(), 0);
  await tab.keyboard.press('Escape');

  const app = join(paths.apps, 'fixture-app', '1.0.0');
  await mkdir(app, { recursive: true });
  await writeFile(join(app, 'index.mjs'), 'console.log(JSON.stringify({ running: false }));\n');
  new StateStore(paths).write({ version: 1, apps: { 'fixture-app': {
    manifest: release.manifest, app, data: join(paths.data, 'fixture-app'), version: '1.0.0', sourceId: 'trac-reviewed',
    source: release.manifest.source, trust: 'reviewed', settings: { autostart: false, enabled: false },
  } } });
  await post(page, '/api/sources/trac/refresh', {});
  await eventually(async () => (await ok(page, '/api/state')).apps[0]?.revoked, 'The installed release was not marked revoked.');
  await tab.reload();
  await tab.evaluate(() => { location.hash = '/app/fixture-app/overview'; });
  await tab.locator('.hhead .trust.reviewed').getByText('Reviewed by Trac').waitFor();
  await tab.locator('.revoked-strip').getByText('Revoked by Trac: Release withdrawn').waitFor();
  assert.deepEqual(errors, []);
});
