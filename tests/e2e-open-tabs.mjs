// Spoiler Shield — tabs that were ALREADY OPEN when the extension was installed
// or updated must be protected without reloading them or restarting the browser.
//
// Regression for a buyer's report (Dec 2026): after updating on Windows,
// "Spoiler Shield did not actually work … until I quit Vivaldi and re-opened it".
// Chrome only runs content scripts in pages loaded after an install/update, so an
// open tab kept a disconnected old copy that could not hear the paid unlock.
//
// Real Chrome-for-Testing, extension loaded over CDP (Extensions.loadUnpacked) from
// a temp copy so it can be "updated" with chrome.runtime.reload().
// Run: npm run test:open-tabs   (SS_CHROME=/path/to/chrome to override the binary)
import { chromium } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 864e5, PORT = 9337;
const BIN = process.env.SS_CHROME || findChrome();
function findChrome() {
  const base = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  for (const d of fs.existsSync(base) ? fs.readdirSync(base).filter((n) => n.startsWith('chromium-')).sort().reverse() : []) {
    const p = path.join(base, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (fs.existsSync(p)) return p;
  }
  return undefined; // not macOS cache: let Playwright use its own Chromium
}

// Copy of the extension we can "update" in place
const EXT = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-ext-'));
for (const f of ['manifest.json', 'ExtPay.js', 'background', 'content', 'popup', 'styles', 'icons', 'onboarding']) {
  fs.cpSync(path.join(ROOT, f), path.join(EXT, f), { recursive: true });
}
// The sports page, served locally (request routing hangs over CDP in headless Chrome)
const PAGE = '<html><head><title>Arsenal 3-1 Chelsea - Sports News</title></head><body><h2 id="h">Arsenal 3-1 Chelsea: Saka scores twice in derby win</h2><h3 id="nfl">Chiefs beat Bills 27-24 to reach Super Bowl</h3><p>Weather today is sunny.</p></body></html>';
const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(PAGE); });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${srv.address().port}/`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-tabs-'));
const ctx = await chromium.launchPersistentContext(profile, {
  headless: true, ...(BIN ? { executablePath: BIN } : {}),
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--remote-debugging-port=${PORT}`, '--enable-unsafe-extension-debugging',
    // never touch the real ExtensionPay service (it would mint keys for this test profile)
    '--host-resolver-rules=MAP extensionpay.com 127.0.0.1:9, MAP *.extensionpay.com 127.0.0.1:9'],
});
const cleanup = () => { try { srv.close(); } catch {} };
process.on('exit', cleanup);

// Browser-level CDP (Extensions.loadUnpacked) over a plain WebSocket
async function browserCdp(method, params) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const res = await new Promise((r) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) r(m); }; ws.send(JSON.stringify({ id: 1, method, params })); });
  ws.close();
  if (res.error) throw new Error(method + ': ' + res.error.message);
  return res.result;
}

const results = [];
const step = async (name, fn) => { try { await fn(); results.push(1); console.log('  ✓ ' + name); } catch (e) { results.push(0); console.log('  ✗ ' + name + '\n      ' + e.message); } };
const assert = (c, m) => { if (!c) throw new Error(m); };
const waitFor = async (fn, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await fn()) return true; } catch {} await new Promise((r) => setTimeout(r, 200)); } return false; };

const scoreShown = (pg) => pg.evaluate(() => document.getElementById('h').textContent.includes('3-1'));
const masked = (pg) => pg.evaluate(() => { const t = document.getElementById('h').textContent; return !t.includes('3-1') && t.includes('🛡'); });

// 1. A tab is open BEFORE the extension exists
const tab = ctx.pages()[0] || await ctx.newPage();
await tab.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 15000 });
assert(await scoreShown(tab), 'setup: score should be visible before install');

const { id } = await browserCdp('Extensions.loadUnpacked', { path: EXT });
console.log(`Chrome ${ctx.browser()?.version?.() || ''} · extension ${id}`);
const ext = (p) => `chrome-extension://${id}/${p}`;
// Control handle: an extension page shares chrome.storage with the worker
async function control(fn, arg) {
  const pg = await ctx.newPage();
  try { await pg.goto(ext('onboarding/thanks.html')); return await pg.evaluate(fn, arg); } finally { await pg.close().catch(() => {}); }
}

await step('fresh install: a tab opened before install gets protected without reload', async () => {
  assert(await waitFor(() => masked(tab)), 'score still visible in the already-open tab');
  assert(await waitFor(() => tab.evaluate(() => !document.title.includes('3-1'))), 'tab title: ' + (await tab.title()));
  // v3.3.2: an NFL score over 15 is hidden too, not just the words around it
  assert(await waitFor(() => tab.evaluate(() => { const t = document.getElementById('nfl').textContent; return !t.includes('27') && !t.includes('24') && t.includes('🛡'); })),
    'NFL score still visible: ' + (await tab.evaluate(() => document.getElementById('nfl').textContent)));
});

await step('install injection leaves one working copy: off restores, on masks again', async () => {
  await control(() => chrome.storage.local.set({ enabled: false }));
  assert(await waitFor(async () => (await scoreShown(tab)) && !(await tab.evaluate(() => document.body.innerText.includes('🛡')))), 'off did not restore the page');
  await control(() => chrome.storage.local.set({ enabled: true }));
  assert(await waitFor(() => masked(tab)), 'on did not mask again');
});

// 2. The buyer's case: trial over on this computer (protection off), extension
//    updates, THEN the purchase is recognised. The open tab must follow.
await step('setup: trial ended, protection off, score visible in the open tab', async () => {
  await control(({ DAY }) => Promise.all([
    chrome.storage.sync.set({ installDate: Date.now() - 30 * DAY, extensionpay_api_key: 'key-buyer' }), chrome.storage.sync.remove('proUnlockedAt'),
    chrome.storage.local.set({ tier: 'free', enabled: false }),
  ]), { DAY });
  // The tab loads under the current version, like a page left open for days
  await tab.reload({ waitUntil: 'domcontentloaded' });
  assert(await waitFor(() => tab.evaluate(() => document.documentElement.hasAttribute('data-ss-ready'))), 'content script did not run on reload');
  assert(await waitFor(() => scoreShown(tab)), 'score should show while the trial is over');
});

await step('update while the tab is open', async () => {
  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  m.version = '99.0.0';
  fs.writeFileSync(path.join(EXT, 'manifest.json'), JSON.stringify(m, null, 2));
  // Same as the store pushing a new version: reload the unpacked copy in place
  const r = await browserCdp('Extensions.loadUnpacked', { path: EXT });
  assert(r.id === id, 'extension id changed on update: ' + r.id);
  assert(await waitFor(async () => (await control(() => chrome.runtime.getManifest().version)) === '99.0.0', 8000), 'extension did not update');
  assert(await scoreShown(tab), 'still unpaid → score should still show');
});

await step('purchase recognised after the update (paid unlock syncs in) → the open tab is protected, no reload', async () => {
  // Same signal a restore or a synced purchase from the other computer produces
  await control(() => chrome.storage.sync.set({ proUnlockedAt: Date.now() }));
  assert(await waitFor(async () => (await control(() => chrome.storage.local.get('tier'))).tier === 'pro'), 'worker did not turn Pro');
  assert(await waitFor(() => masked(tab)), 'score still visible in the open tab — it kept the old, disconnected copy');
});

await step('second update: still one working copy (on masks, off restores)', async () => {
  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  m.version = '99.0.1';
  fs.writeFileSync(path.join(EXT, 'manifest.json'), JSON.stringify(m, null, 2));
  // Same as the store pushing a new version: reload the unpacked copy in place
  const r = await browserCdp('Extensions.loadUnpacked', { path: EXT });
  assert(r.id === id, 'extension id changed on update: ' + r.id);
  assert(await waitFor(async () => (await control(() => chrome.runtime.getManifest().version)) === '99.0.1', 8000), 'extension did not update');
  assert(await waitFor(() => masked(tab)), 'not masked after second update');
  await control(() => chrome.storage.local.set({ enabled: false }));
  assert(await waitFor(async () => (await scoreShown(tab)) && !(await tab.evaluate(() => document.body.innerText.includes('🛡') || document.title.includes('🛡')))), 'off left the earlier copy\'s masks behind');
  await control(() => chrome.storage.local.set({ enabled: true }));
  assert(await waitFor(() => masked(tab)), 'on did not mask again after second update');
});

const ok = results.filter(Boolean).length;
console.log(`\n${ok}/${results.length} passed`);
await ctx.close().catch(() => {});
cleanup();
fs.rmSync(EXT, { recursive: true, force: true });
process.exit(ok === results.length ? 0 : 1);
