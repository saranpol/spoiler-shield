// Spoiler Shield — smoke test in REAL Vivaldi (macOS). Vivaldi ignores --load-extension and
// doesn't let Playwright open tabs, so: start Vivaldi with a debugging port, load the
// extension over CDP (Extensions.loadUnpacked), drive the single existing tab.
// Run: node tests/vivaldi-smoke.mjs  [VIVALDI=/path/to/Vivaldi]
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'out'); fs.mkdirSync(OUT, { recursive: true });
const BIN = process.env.VIVALDI || '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi';
const DAY = 864e5, PORT = 9335;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-viv-'));
const proc = spawn(BIN, [`--user-data-dir=${dir}`, `--remote-debugging-port=${PORT}`, '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { try { proc.kill(); } catch {} };
process.on('exit', cleanup);
const results = [];
const step = async (name, fn) => { try { await fn(); results.push(1); console.log('  ✓ ' + name); } catch (e) { results.push(0); console.log('  ✗ ' + name + '\n      ' + e.message); } };
const assert = (c, m) => { if (!c) throw new Error(m); };
const waitFor = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };

await new Promise((r) => setTimeout(r, 4000));
let browser = null;
for (let i = 0; i < 20 && !browser; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`, { timeout: 10000 }); } catch { await new Promise((r) => setTimeout(r, 1000)); } }
if (!browser) { console.log('could not attach to Vivaldi'); process.exit(1); }
const version = browser.version();
const ctx = browser.contexts()[0];
const paid = new Set(['key-paid-buyer']);
await ctx.route('https://extensionpay.com/**', (route) => {
  const u = new URL(route.request().url());
  if (u.pathname.endsWith('/api/v2/user')) {
    const p = paid.has(u.searchParams.get('api_key')); const now = new Date().toISOString();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ paid: p, paidAt: p ? now : null, installedAt: now, trialStartedAt: null, plan: null, email: null }) });
  }
  return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<h1>extensionpay stub</h1>' });
});
await ctx.route('https://spoiler-test.example/**', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
  body: '<html><head><title>Arsenal 3-1 Chelsea: Saka scores twice - Sports News</title></head><body><h2 id="h">Arsenal 3-1 Chelsea: Saka scores twice in derby win</h2><p>Weather today is sunny.</p></body></html>' }));
const page = ctx.pages()[0];
// A sports page is already open when the extension gets installed
await page.goto('https://spoiler-test.example/', { waitUntil: 'domcontentloaded' });
const openedBefore = await page.evaluate(() => document.getElementById('h').textContent.includes('3-1'));
const cdp = await browser.newBrowserCDPSession();
const { id } = await cdp.send('Extensions.loadUnpacked', { path: ROOT });
console.log(`Vivaldi ${version} · extension ${id}`);
await step('tab opened BEFORE install is protected without reload or restart', async () => {
  assert(openedBefore, 'setup: score should be visible before install');
  assert(await waitFor(() => page.evaluate(() => !document.getElementById('h').textContent.includes('3-1'))), 'score still visible in the already-open tab');
  assert(await waitFor(() => page.evaluate(() => !document.title.includes('3-1'))), 'tab title still shows the score');
});
// page.screenshot() hangs in Vivaldi; take it over CDP, give up after 8 s
const pageCdp = await ctx.newCDPSession(page);
async function shot(name) {
  try {
    const r = await Promise.race([pageCdp.send('Page.captureScreenshot', { format: 'png' }), new Promise((_, j) => setTimeout(() => j(new Error('t')), 8000))]);
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
  } catch { console.log('      (screenshot unavailable: ' + name + ')'); }
}
const ext = (p) => `chrome-extension://${id}/${p}`;
async function setState(sync, local) {
  await page.goto(ext('onboarding/thanks.html'));
  await page.evaluate(async ({ sync, local }) => { await chrome.storage.sync.clear(); await chrome.storage.local.clear(); await chrome.storage.sync.set(sync); await chrome.storage.local.set(local); }, { sync, local });
}
const popup = () => page.evaluate(() => { const v = (i) => { const e = document.getElementById(i); return !!e && getComputedStyle(e).display !== 'none'; };
  return { pro: v('paidBadge') && !v('tierBanner'), label: v('tierBanner') ? document.getElementById('tierLabel').textContent : null, restore: v('restoreRow'), keep: v('keepBtn'), upgrade: v('upgradeBtn') }; });

await step('2nd-computer buyer (paid key, cached "trial"): popup turns Pro by itself', async () => {
  await setState({ installDate: Date.now() - 2 * DAY, extensionpay_api_key: 'key-paid-buyer' }, { tier: 'trial', enabled: true });
  await page.goto(ext('popup/popup.html'));
  assert(await waitFor(async () => (await popup()).pro), JSON.stringify(await popup()));
  await shot('vivaldi-1-second-computer-pro.png');
});
await step('new computer, unpaid: Free Trial + "Restore purchase" visible', async () => {
  await setState({ installDate: Date.now() - DAY, extensionpay_api_key: 'key-unpaid' }, { tier: 'trial', enabled: true });
  await page.goto(ext('popup/popup.html')); await page.waitForTimeout(1200);
  const st = await popup(); assert(st.label === 'Free Trial' && st.restore && st.keep, JSON.stringify(st));
  await shot('vivaldi-2-trial-restore.png');
});
await step('expired + unpaid stays locked; restore + upgrade offered', async () => {
  await setState({ installDate: Date.now() - 30 * DAY, extensionpay_api_key: 'key-unpaid' }, { tier: 'free', enabled: false });
  await page.goto(ext('popup/popup.html')); await page.waitForTimeout(1200);
  const st = await popup(); assert(st.label === 'Trial Ended' && st.restore && st.upgrade && !st.pro, JSON.stringify(st));
});
await step('Pro: page score masked, tab title masked, normal text untouched', async () => {
  await setState({ installDate: Date.now() - 40 * DAY, proUnlockedAt: Date.now() - DAY, extensionpay_api_key: 'key-paid-buyer' }, { tier: 'pro', enabled: true });
  await page.goto('https://spoiler-test.example/');
  assert(await waitFor(() => page.evaluate(() => !document.body.innerText.includes('3-1'))), 'page score visible');
  assert(await waitFor(() => page.evaluate(() => !document.title.includes('3-1'))), 'tab title: ' + (await page.title()));
  assert(await page.evaluate(() => document.body.innerText.includes('Weather today is sunny')), 'normal text altered');
  await page.evaluate(() => { document.getElementById('h').textContent = 'Roma-Juventus 3-3 | Classic Highlights Serie A'; });
  assert(await waitFor(() => page.evaluate(() => !document.getElementById('h').textContent.includes('3-3'))), 'rewritten title not re-masked');
  await shot('vivaldi-3-masking.png');
});
await step('expired + unpaid: blocking off (paywall unchanged)', async () => {
  await setState({ installDate: Date.now() - 30 * DAY, extensionpay_api_key: 'key-unpaid' }, { tier: 'free', enabled: false });
  await page.goto('https://spoiler-test.example/'); await page.waitForTimeout(1500);
  assert(await page.evaluate(() => document.body.innerText.includes('3-1')), 'blocked while expired');
});
const ok = results.filter(Boolean).length;
console.log(`\n${ok}/${results.length} Vivaldi checks passed (${version}, macOS)`);
cleanup(); process.exit(ok === results.length ? 0 : 1);
