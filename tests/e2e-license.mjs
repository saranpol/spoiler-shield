// Spoiler Shield — real-browser license e2e.
//
// Loads the unpacked extension into Playwright's Chromium and routes
// extensionpay.com to a local fake, so the REAL ExtPay.js, service worker,
// popup, content scripts and trial-ended page run end to end. No real
// payment, no real ExtensionPay account is touched.
//
// Run: npm run test:e2e        (screenshots → tests/out/)

import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'out');
fs.mkdirSync(OUT, { recursive: true });
const DAY = 86400000;

// ---- fake extensionpay.com ----
const server = { paidKeys: new Set(), n: 0 };
const opened = [];

async function routeExtPay(context) {
  await context.route('https://extensionpay.com/**', async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    const key = url.searchParams.get('api_key');
    if (p.endsWith('/api/new-key')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify('key-new-' + (++server.n)) });
    }
    if (p.endsWith('/api/v2/user')) {
      const paid = server.paidKeys.has(key);
      const now = new Date().toISOString();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        email: paid ? 'buyer@example.com' : null, installedAt: now, paid,
        paidAt: paid ? now : null, trialStartedAt: null, plan: null,
      }) });
    }
    if (p.endsWith('/reactivate-from-email')) {
      // ExtensionPay's real success page posts this message (verified in its JS bundle)
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
        body: '<h1>Success!</h1><script>window.postMessage("extpay-fetch-user","*")</script>' });
    }
    opened.push(p.split('/').pop() + (key ? '?' + key : ''));
    const page = server.paidKeys.has(key) && p.endsWith('/choose-plan') ? 'STRIPE BILLING — All caught up' : p.split('/').pop();
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<h1>${page}</h1>` });
  });
  await context.route('https://spoiler-test.example/restore', (route) => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: '<html><body><ul><li id="li">HUGE win: Patriots 27-20 Jets <b>🔥</b></li></ul><p>Weather today is sunny.</p></body></html>',
  }));
  await context.route('https://spoiler-test.example/', (route) => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: '<html><head><title>Arsenal 3-1 Chelsea: Saka scores twice - Sports News</title></head><body><h2 id="h">Arsenal 3-1 Chelsea: Saka scores twice in derby win</h2><p>Weather today is sunny.</p></body></html>',
  }));
}

async function launch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-e2e-'));
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    headless: true,
    // Reuse any Chrome-for-Testing already on the machine (set SS_CHROME to override)
    ...(process.env.SS_CHROME ? { executablePath: process.env.SS_CHROME } : {}),
    args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`],
    viewport: { width: 420, height: 640 },
  });
  await routeExtPay(context);
  // Extension id: from its service worker or the welcome tab a fresh install opens
  let id = null;
  for (let i = 0; i < 100 && !id; i++) {
    const urls = [...context.serviceWorkers().map((w) => w.url()), ...context.pages().map((p) => p.url())];
    const hit = urls.find((u) => u.startsWith('chrome-extension://'));
    if (hit) id = new URL(hit).host; else await new Promise((r) => setTimeout(r, 100));
  }
  if (!id) throw new Error('extension did not load');
  for (const pg of context.pages()) if (pg.url().includes('welcome.html')) await pg.close();
  // An extension page has the same chrome.storage as the worker — use it as the control handle
  const sw = await context.newPage();
  await sw.goto(`chrome-extension://${id}/onboarding/thanks.html`);
  return { context, sw, id, dir };
}

async function setState(sw, sync, local) {
  await sw.evaluate(async ({ sync, local }) => {
    await chrome.storage.sync.clear(); await chrome.storage.local.clear();
    await chrome.storage.sync.set(sync); await chrome.storage.local.set(local);
  }, { sync, local });
}

async function popupState(page) {
  return page.evaluate(() => {
    const vis = (id) => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none' && !e.hidden; };
    return { pro: vis('paidBadge') && !vis('tierBanner'), label: vis('tierBanner') ? document.getElementById('tierLabel').textContent : null,
      keep: vis('keepBtn'), upgrade: vis('upgradeBtn'), restore: vis('restoreRow') };
  });
}

const results = [];
async function step(name, fn) {
  try { await fn(); results.push(['✓', name]); console.log('  ✓ ' + name); }
  catch (e) { results.push(['✗', name, e.message]); console.log('  ✗ ' + name + '\n      ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m); }
const waitFor = async (fn, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 150)); } return false; };

const { context, sw, id, dir } = await launch();
const popupUrl = `chrome-extension://${id}/popup/popup.html`;

await step('2nd-computer buyer: paid key on a 2nd computer, cached "trial" → popup turns Pro by itself, no billing page', async () => {
  server.paidKeys.add('key-paid-buyer');
  await setState(sw, { installDate: Date.now() - 2 * DAY, extensionpay_api_key: 'key-paid-buyer' }, { tier: 'trial', enabled: true });
  opened.length = 0;
  const page = await context.newPage();
  await page.goto(popupUrl);
  assert(await waitFor(async () => (await popupState(page)).pro), 'popup never turned Pro: ' + JSON.stringify(await popupState(page)));
  await page.screenshot({ path: path.join(OUT, '1-second-computer-pro.png') });
  assert(opened.length === 0, 'opened ' + opened.join(','));
  await page.close();
});

await step('new computer, unpaid key: Free Trial + "Restore purchase"; restore opens ExtensionPay login (not payment)', async () => {
  await setState(sw, { installDate: Date.now() - DAY, extensionpay_api_key: 'key-win-unpaid' }, { tier: 'trial', enabled: true });
  opened.length = 0;
  const page = await context.newPage();
  await page.goto(popupUrl);
  await new Promise((r) => setTimeout(r, 800));
  const st = await popupState(page);
  assert(st.label === 'Free Trial' && st.restore && st.keep, JSON.stringify(st));
  await page.screenshot({ path: path.join(OUT, '2-trial-with-restore.png') });
  const winPromise = context.waitForEvent('page');
  await page.click('#restoreBtn');
  const loginWin = await winPromise;
  await loginWin.waitForLoadState();
  assert(loginWin.url().includes('/reactivate?api_key=key-win-unpaid'), 'login url ' + loginWin.url());
  assert(!opened.some((o) => o.startsWith('choose-plan')), 'payment page opened');
  assert(await page.isVisible('#restoreHint'), 'hint not shown');
  await page.screenshot({ path: path.join(OUT, '3-restore-clicked-hint.png') });
  await loginWin.close();

  // email typed but link not clicked yet → still trial
  await sw.evaluate(() => chrome.runtime.sendMessage({ type: 'ss-recheck-license' })); // worker re-check, server still says unpaid
  await new Promise((r) => setTimeout(r, 600));
  assert(!(await popupState(page)).pro, 'unlocked before the email link was clicked');

  // buyer clicks the emailed link in this browser → ExtensionPay success page → real ExtPay content script → worker
  server.paidKeys.add('key-win-unpaid');
  const success = await context.newPage();
  await success.goto('https://extensionpay.com/extension/spoiler-shield/reactivate-from-email?uuid=t');
  assert(await waitFor(async () => (await popupState(page)).pro, 8000), 'open popup did not flip to Pro after verified login: ' + JSON.stringify(await popupState(page)));
  await page.screenshot({ path: path.join(OUT, '4-after-restore-pro.png') });
  await success.close(); await page.close();
  for (const pg of context.pages()) if (pg !== sw && pg.url().includes('thanks.html')) await pg.close();
});

await step('unauthorised: unpaid key + forged re-check message stays locked (Trial Ended)', async () => {
  await setState(sw, { installDate: Date.now() - 30 * DAY, extensionpay_api_key: 'key-stranger' }, { tier: 'free', enabled: false });
  const page = await context.newPage();
  await page.goto(popupUrl);
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'ss-recheck-license' }));
  await new Promise((r) => setTimeout(r, 800));
  const st = await popupState(page);
  assert(st.label === 'Trial Ended' && st.upgrade && st.restore && !st.pro, JSON.stringify(st));
  const sync = await sw.evaluate(() => chrome.storage.sync.get(['proUnlockedAt']));
  assert(!sync.proUnlockedAt, 'proUnlockedAt set');
  await page.screenshot({ path: path.join(OUT, '5-expired-locked-with-restore.png') });
  opened.length = 0;
  await page.click('#upgradeBtn');
  assert(await waitFor(async () => context.pages().some((p) => p.url().includes('/choose-plan?api_key=key-stranger'))), 'upgrade did not open the payment page; pages=' + JSON.stringify(context.pages().map((p) => p.url())));
  await page.close();
  for (const pg of context.pages()) if (pg.url().includes('extensionpay.com')) await pg.close();
});

await step('trial-ended page shows "Restore your purchase" and opens the login page', async () => {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`chrome-extension://${id}/onboarding/expired.html`);
  await page.waitForTimeout(2500); // let the reveal animation finish before the screenshot
  assert(await page.isVisible('#restoreBtn'), 'no restore on expired page');
  await page.screenshot({ path: path.join(OUT, '6-expired-page.png'), fullPage: true });
  const winPromise = context.waitForEvent('page');
  await page.click('#restoreBtn');
  const w = await winPromise; await w.waitForLoadState();
  assert(w.url().includes('/reactivate?'), w.url());
  await w.close(); await page.close();
});

await step('spoiler blocking still works for a Pro user (score headline masked, normal text untouched)', async () => {
  await setState(sw, { installDate: Date.now() - 40 * DAY, proUnlockedAt: Date.now() - DAY, extensionpay_api_key: 'key-paid-buyer' }, { tier: 'pro', enabled: true });
  const page = await context.newPage();
  await page.goto('https://spoiler-test.example/');
  const masked = await waitFor(() => page.evaluate(() => !document.body.innerText.includes('3-1')));
  const normal = await page.evaluate(() => document.body.innerText.includes('Weather today is sunny'));
  await page.screenshot({ path: path.join(OUT, '7-blocking-pro.png') });
  assert(masked, 'score "3-1" still visible: ' + (await page.evaluate(() => document.body.innerText)));
  assert(normal, 'normal text was altered');
  await page.close();
});

await step('issue #1: tab title masked, and a title the site rewrites after masking gets masked again', async () => {
  await setState(sw, { installDate: Date.now() - 40 * DAY, proUnlockedAt: Date.now() - DAY, extensionpay_api_key: 'key-paid-buyer' }, { tier: 'pro', enabled: true });
  const page = await context.newPage();
  await page.goto('https://spoiler-test.example/');
  assert(await waitFor(() => page.evaluate(() => !document.title.includes('3-1'))), 'tab title still shows the score: ' + (await page.title()));
  // YouTube-style in-place re-render of an element we already masked
  await page.evaluate(() => { document.getElementById('h').textContent = 'Roma-Juventus 3-3 | Classic Highlights Serie A'; });
  assert(await waitFor(() => page.evaluate(() => !document.getElementById('h').textContent.includes('3-3'))), 'rewritten title not re-masked: ' + (await page.evaluate(() => document.getElementById('h').textContent)));
  // SPA-style title change
  await page.evaluate(() => { document.title = 'Roma-Juventus 3-3 | Classic Highlights - YouTube'; });
  assert(await waitFor(() => page.evaluate(() => !document.title.includes('3-3'))), 'new tab title not masked: ' + (await page.title()));
  await page.screenshot({ path: path.join(OUT, '8-rewritten-title-remasked.png') });
  // turning protection off restores the real title
  await sw.evaluate(() => chrome.storage.local.set({ enabled: false }));
  assert(await waitFor(() => page.evaluate(() => document.title.includes('3-3'))), 'title not restored when protection is turned off: ' + (await page.title()));
  await sw.evaluate(() => chrome.storage.local.set({ enabled: true }));
  await page.close();
});

await step('turning protection off restores the exact original text (re-checks must not overwrite it)', async () => {
  await setState(sw, { installDate: Date.now() - 40 * DAY, proUnlockedAt: Date.now() - DAY, extensionpay_api_key: 'key-paid-buyer' }, { tier: 'pro', enabled: true });
  const page = await context.newPage();
  await page.goto('https://spoiler-test.example/restore');
  const orig = 'HUGE win: Patriots 27-20 Jets 🔥';
  assert(await waitFor(() => page.evaluate((o) => document.getElementById('li').textContent !== o, orig)), 'nothing masked');
  await page.waitForTimeout(1500); // several scans run over the masked element
  await sw.evaluate(() => chrome.storage.local.set({ enabled: false }));
  const ok = await waitFor(() => page.evaluate((o) => document.getElementById('li').textContent === o, orig));
  const got = await page.evaluate(() => document.getElementById('li').textContent);
  await sw.evaluate(() => chrome.storage.local.set({ enabled: true }));
  await page.close();
  assert(ok, 'restored to "' + got + '"');
});

await step('trial expired + unpaid: blocking is OFF (paywall behaviour unchanged)', async () => {
  await setState(sw, { installDate: Date.now() - 30 * DAY, extensionpay_api_key: 'key-stranger' }, { tier: 'free', enabled: false });
  const page = await context.newPage();
  await page.goto('https://spoiler-test.example/');
  await new Promise((r) => setTimeout(r, 1200));
  assert(await page.evaluate(() => document.body.innerText.includes('3-1')), 'blocked while expired');
  await page.close();
});

await context.close();
fs.rmSync(dir, { recursive: true, force: true });
const failed = results.filter((r) => r[0] === '✗').length;
console.log(`\n${results.length - failed}/${results.length} e2e checks passed · screenshots in tests/out/`);
process.exit(failed ? 1 : 0);
