// Real-YouTube check of the watch-page title (GitHub issue #1). Not part of npm test (needs network).
import { chromium } from '@playwright/test';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'out'); fs.mkdirSync(OUT, { recursive: true });
const VIDEO = process.argv[2] || 'hZzde4JYtrI';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-yt-'));
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true,
  ...(process.env.SS_CHROME ? { executablePath: process.env.SS_CHROME } : {}),
  args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  viewport: { width: 1280, height: 900 } });
let id = null;
for (let i = 0; i < 100 && !id; i++) { const u = [...ctx.serviceWorkers().map(w => w.url()), ...ctx.pages().map(p => p.url())].find(u => u.startsWith('chrome-extension://')); if (u) id = new URL(u).host; else await new Promise(r => setTimeout(r, 100)); }
const ctl = await ctx.newPage(); await ctl.goto(`chrome-extension://${id}/onboarding/thanks.html`);
await ctl.evaluate(async () => { await chrome.storage.sync.set({ installDate: Date.now() - 40 * 864e5, proUnlockedAt: Date.now() }); await chrome.storage.local.set({ tier: 'pro', enabled: true }); });
const page = await ctx.newPage();
const read = () => page.evaluate(() => ({
  h1: (document.querySelector('ytd-watch-metadata h1, #title h1, h1.ytd-watch-metadata') || {}).textContent?.trim().slice(0, 80) || null,
  tab: document.title.slice(0, 80),
}));
const log = []; process.on("exit", () => console.log(JSON.stringify(log, null, 1)));
// 1) direct load of the watch page
await page.goto(`https://www.youtube.com/watch?v=${VIDEO}`, { waitUntil: 'domcontentloaded' });
for (const t of [2, 5, 9, 14]) { await page.waitForTimeout(t === 2 ? 2000 : (t - [2,5,9,14][[2,5,9,14].indexOf(t)-1]) * 1000); log.push(['direct ' + t + 's', await read()]); }
await page.screenshot({ path: path.join(OUT, 'yt-watch-direct.png') });
// 2) SPA navigation: home → search → click result (how people actually arrive)
await page.goto(`https://www.youtube.com/results?search_query=${encodeURIComponent('roma juventus classic highlights 2025/26')}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(5000);
const link = await page.$(`a#video-title[href*="${VIDEO}"], a[href*="watch?v=${VIDEO}"]`);
if (link) {
  await link.evaluate((a) => a.click());
  for (const t of [2, 5, 9]) { await page.waitForTimeout(t === 2 ? 2000 : (t === 5 ? 3000 : 4000)); log.push(['spa ' + t + 's', await read()]); }
  await page.screenshot({ path: path.join(OUT, 'yt-watch-spa.png') });
} else log.push(['spa', 'result link not found']);

await ctx.close(); fs.rmSync(dir, { recursive: true, force: true });
