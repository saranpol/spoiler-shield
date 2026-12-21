/**
 * Spoiler Shield — license / tier regression tests.
 *
 * Runs the REAL background/service-worker.js and popup/popup.js in Node `vm`
 * sandboxes against a fake `chrome.*` API, a fake ExtPay client and a fake
 * ExtensionPay server. One "server" is shared by every simulated browser, the
 * way extensionpay.com is shared by a buyer's Mac and Windows PC.
 *
 * Origin (2026-12-21): a buyer paid on Vivaldi/Mac, opened Spoiler Shield on
 * Vivaldi/Windows 11, still saw "Free Trial", pressed "Keep it forever" and
 * landed on the Stripe billing page ("All caught up") — the server already
 * knew that install was paid, but the popup only reads a cached tier and had
 * no way to re-check, and there was no "Restore purchase" path at all.
 *
 * Run: node test-license.js   (exit 0 = all pass)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = __dirname;
const SW_SRC = fs.readFileSync(path.join(ROOT, 'background', 'service-worker.js'), 'utf8');
const POPUP_SRC = fs.readFileSync(path.join(ROOT, 'popup', 'popup.js'), 'utf8');
const POPUP_HTML = fs.readFileSync(path.join(ROOT, 'popup', 'popup.html'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Fake ExtensionPay server (shared across browsers)
// ---------------------------------------------------------------------------

class FakeServer {
  constructor() {
    this.keys = new Map();     // api_key -> { email, paidAt }
    this.paidEmails = new Set();
    this.pendingLogins = new Map(); // token -> { key, email }
    this.n = 0;
    this.offline = false;
  }
  newKey() { const k = 'key-' + (++this.n); this.keys.set(k, { email: null, paidAt: null }); return k; }
  pay(key, email) { const u = this.keys.get(key); u.email = email; u.paidAt = new Date(); this.paidEmails.add(email); }
  // ExtensionPay's /reactivate: typing an email only SENDS a link; nothing is unlocked yet
  requestLogin(key, email) { const t = 'tok-' + (++this.n); this.pendingLogins.set(t, { key, email }); return t; }
  // Clicking the emailed link (needs access to that inbox)
  clickEmailLink(token) {
    const p = this.pendingLogins.get(token);
    if (!p) throw new Error('bad token');
    this.pendingLogins.delete(token);
    const u = this.keys.get(p.key);
    u.email = p.email;
    if (this.paidEmails.has(p.email)) u.paidAt = new Date();
  }
  user(key) {
    if (this.offline) throw new Error('offline');
    const u = this.keys.get(key);
    if (!u) throw new Error('Invalid API key');
    return { paid: !!u.paidAt, paidAt: u.paidAt, email: u.email };
  }
}

// ---------------------------------------------------------------------------
// Fake browser profile: storage, runtime messaging, tabs, ExtPay client
// ---------------------------------------------------------------------------

function makeArea(store, onChange, log, name) {
  return {
    async get(keys) {
      const out = {};
      const list = keys == null ? Object.keys(store) : (Array.isArray(keys) ? keys : [keys]);
      for (const k of list) if (k in store) out[k] = clone(store[k]);
      return out;
    },
    async set(obj) {
      log.push({ area: name, obj: clone(obj) });
      const changes = {};
      for (const [k, v] of Object.entries(obj)) { changes[k] = { oldValue: store[k], newValue: v }; store[k] = clone(v); }
      onChange(changes, name);
    },
  };
}
function clone(v) { return v === undefined ? v : JSON.parse(JSON.stringify(v)); }

class Browser {
  constructor(server, { sync = {}, local = {}, apiKey, activeUrl = 'https://www.youtube.com/' } = {}) {
    this.server = server;
    this.sync = sync;                 // pass the SAME object to two browsers to model working browser sync
    this.local = local;
    this.writes = [];
    this.tabs = [];
    this.paymentPagesOpened = 0;
    this.loginPagesOpened = 0;
    this.changeListeners = [];
    this.msgListeners = [];
    this.installListeners = [];
    this.alarmListeners = [];
    this.activeUrl = activeUrl;
    if (apiKey) this.sync.extensionpay_api_key = apiKey;
  }
  emitChange(changes, area) { for (const { fn } of this.changeListeners) fn(changes, area); }

  // owner = 'sw' | 'page' — restarting the worker drops only the worker's listeners
  chrome(owner = 'page') {
    const b = this;
    const onChange = (c, a) => b.emitChange(c, a);
    return {
      storage: {
        sync: makeArea(b.sync, onChange, b.writes, 'sync'),
        local: makeArea(b.local, onChange, b.writes, 'local'),
        onChanged: { addListener: (fn) => b.changeListeners.push({ fn, owner }) },
      },
      runtime: {
        id: 'spoiler-shield-test',
        setUninstallURL() {},
        getURL: (p) => 'chrome-extension://test/' + p,
        getManifest: () => MANIFEST,
        onInstalled: { addListener: (l) => b.installListeners.push(l) },
        onMessage: { addListener: (l) => b.msgListeners.push(l) },
        lastError: undefined,
        sendMessage(msg, cb) {
          // Delivered to the service worker's listeners; chrome wakes the worker if it's asleep
          const p = (b.msgListeners.length ? Promise.resolve() : b.startWorker()).then(() => new Promise((resolve) => {
            let answered = false;
            const respond = (r) => { if (!answered) { answered = true; resolve(r); } };
            let async = false;
            for (const l of b.msgListeners) {
              const r = l(msg, { id: 'spoiler-shield-test' }, respond);
              if (r === true) async = true;
            }
            if (!async) respond(undefined);
          }));
          if (typeof cb === 'function') { p.then(cb); return undefined; }
          return p;
        },
      },
      alarms: { create() {}, onAlarm: { addListener: (l) => b.alarmListeners.push(l) } },
      tabs: {
        create: async ({ url }) => { b.tabs.push(url); },
        query: async () => [{ url: b.activeUrl }],
      },
      commands: { onCommand: { addListener() {} } },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    };
  }

  // Minimal ExtPay client with the same storage contract as ExtPay.js:
  // the api key lives in storage.sync, a key is minted only when a payment or
  // login page is opened, and onPaid fires the first time paidAt appears.
  extPayFactory() {
    const b = this;
    const paidCallbacks = [];
    const getKey = () => b.sync.extensionpay_api_key || null;
    const ensureKey = () => { if (!getKey()) b.sync.extensionpay_api_key = b.server.newKey(); return getKey(); };
    return function ExtPay() {
      return {
        startBackground() {},
        onPaid: { addListener: (cb) => paidCallbacks.push(cb) },
        async getUser() {
          const key = getKey();
          if (!key) return { paid: false, paidAt: null };
          const u = b.server.user(key);
          const seen = b.sync.extensionpay_user && b.sync.extensionpay_user.paidAt;
          if (u.paidAt && !seen) paidCallbacks.forEach((cb) => cb(u));
          b.sync.extensionpay_user = { paidAt: u.paidAt ? String(u.paidAt) : null };
          return u;
        },
        async openPaymentPage() {
          const key = ensureKey();
          b.paymentPagesOpened++;
          // Real behaviour: a paid key is redirected to manage-plan → Stripe billing ("All caught up")
          b.lastPaymentPage = b.server.user(key).paid ? 'stripe-billing-all-caught-up' : 'choose-plan';
        },
        async openLoginPage() { b.lastLoginKey = ensureKey(); b.loginPagesOpened++; },
        openTrialPage() {},
      };
    };
  }

  // ---- service worker lifecycle ----
  async startWorker() {
    this.changeListeners = this.changeListeners.filter((l) => l.owner !== 'sw');
    this.msgListeners = [];
    this.installListeners = [];
    this.alarmListeners = [];
    const ctx = {
      chrome: this.chrome('sw'),
      ExtPay: this.extPayFactory(),
      importScripts() {},
      console, setTimeout, clearTimeout, Date, Promise, Math, JSON, Array, Object, URL,
    };
    vm.createContext(ctx);
    vm.runInContext(SW_SRC, ctx, { filename: 'service-worker.js' });
    this.sw = ctx;
    await settle();
  }
  async install(reason = 'install') {
    await this.startWorker();
    for (const l of this.installListeners) await l({ reason });
    await settle();
  }
  async alarm() { for (const l of this.alarmListeners) l({ name: 'checkTrial' }); await settle(); }

  // ---- popup ----
  async openPopup() {
    const doc = new FakeDocument(POPUP_HTML);
    const ctx = {
      chrome: this.chrome(),
      ExtPay: this.extPayFactory(),
      document: doc,
      console, setTimeout, clearTimeout, Date, Promise, Math, JSON, Array, Object, URL,
    };
    vm.createContext(ctx);
    vm.runInContext(POPUP_SRC, ctx, { filename: 'popup.js' });
    await doc.fire('DOMContentLoaded');
    await settle();
    return new PopupView(doc);
  }
}

async function settle() {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
}

// ---------------------------------------------------------------------------
// Tiny DOM: just enough for popup.js (ids parsed from the real popup.html)
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(id, tag, attrs) {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.listeners = {};
    this.textContent = '';
    this.className = (attrs.match(/class="([^"]*)"/) || [])[1] || '';
    const inline = (attrs.match(/style="([^"]*)"/) || [])[1] || '';
    this.style = { display: /display:\s*none/.test(inline) ? 'none' : '' };
    this.checked = /\bchecked\b/.test(attrs);
    this.disabled = false;
    const el = this;
    this.classList = {
      add: (c) => { const s = new Set(el.className.split(/\s+/).filter(Boolean)); s.add(c); el.className = [...s].join(' '); },
      remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      toggle: (c, on) => { (on === undefined ? !el.classList.contains(c) : on) ? el.classList.add(c) : el.classList.remove(c); },
      contains: (c) => el.className.split(/\s+/).includes(c),
    };
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  async fire(type) { for (const fn of this.listeners[type] || []) await fn({ preventDefault() {} }); await settle(); }
  get visible() { return this.style.display !== 'none'; }
}

class FakeDocument {
  constructor(html) {
    this.els = {};
    this.listeners = {};
    const re = /<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g;
    let m;
    while ((m = re.exec(html))) this.els[m[3]] = new FakeElement(m[3], m[1], m[2] + ' ' + m[4]);
  }
  getElementById(id) { return this.els[id] || null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  async fire(type) { for (const fn of this.listeners[type] || []) await fn(); }
}

class PopupView {
  constructor(doc) { this.doc = doc; }
  el(id) { const e = this.doc.getElementById(id); if (!e) throw new Error('popup.html has no #' + id); return e; }
  get isPro() { return this.el('paidBadge').visible && !this.el('tierBanner').visible; }
  get tierLabel() { return this.el('tierBanner').visible ? this.el('tierLabel').textContent : '(none)'; }
  get restoreVisible() { const row = this.doc.getElementById('restoreRow'); const btn = this.doc.getElementById('restoreBtn'); return !!row && !!btn && row.visible && btn.visible; }
  click(id) { return this.el(id).fire('click'); }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }

test('existing buyer: paid browser stays Pro, no pay/restore buttons', async () => {
  const server = new FakeServer();
  const key = server.newKey(); server.pay(key, 'buyer@example.com');
  const mac = new Browser(server, { apiKey: key, sync: { installDate: Date.now() - 40 * DAY, proUnlockedAt: Date.now() - 20 * DAY }, local: { tier: 'pro', enabled: true } });
  await mac.startWorker();
  const p = await mac.openPopup();
  assert(p.isPro, 'popup should show Pro');
  assert(!p.el('keepBtn').visible && !p.el('upgradeBtn').visible, 'no pay buttons for a buyer');
  assert(!p.restoreVisible, 'no restore button for a buyer');
});

test('second computer, browser sync carried the paid key, cached tier still "trial" (reported 2026-12-21): popup unlocks on open', async () => {
  const server = new FakeServer();
  const key = server.newKey(); server.pay(key, 'buyer@example.com');
  // Windows: same ExtPay key (synced), but this worker cached 'trial' before the key arrived
  const win = new Browser(server, { apiKey: key, sync: { installDate: Date.now() - 2 * DAY }, local: { tier: 'trial', enabled: true } });
  const p = await win.openPopup();
  assert(p.isPro, 'popup should re-check and show Pro, got tier label "' + p.tierLabel + '"');
  assert(win.paymentPagesOpened === 0, 'must not send a buyer to the payment page');
});

test('second computer, paid key, user presses "Keep it forever" before the popup re-check lands: no billing page, unlocks instead', async () => {
  const server = new FakeServer();
  const key = server.newKey(); server.pay(key, 'buyer@example.com');
  const win = new Browser(server, { apiKey: key, sync: { installDate: Date.now() - 2 * DAY }, local: { tier: 'trial', enabled: true } });
  server.offline = true;            // popup-open re-check fails…
  const p = await win.openPopup();
  server.offline = false;           // …then the click goes through
  await p.click('keepBtn');
  assert(win.paymentPagesOpened === 0, 'opened the payment page (' + win.lastPaymentPage + ') for an already-paid install');
  assert(p.isPro, 'popup should show Pro after the click re-check');
});

test('new computer, no browser sync: shows "Restore purchase" which opens the ExtensionPay email login, not the payment page', async () => {
  const server = new FakeServer();
  const macKey = server.newKey(); server.pay(macKey, 'buyer@example.com');
  const win = new Browser(server, {});
  await win.install();
  const p = await win.openPopup();
  assert(p.tierLabel === 'Free Trial', 'fresh install should be on trial, got ' + p.tierLabel);
  assert(p.restoreVisible, 'restore button missing on trial');
  await p.click('restoreBtn');
  assert(win.loginPagesOpened === 1, 'restore should open the login page');
  assert(win.paymentPagesOpened === 0, 'restore must not open the payment page');
});

test('restore completes only after the emailed link is clicked; then the open popup turns Pro', async () => {
  const server = new FakeServer();
  const macKey = server.newKey(); server.pay(macKey, 'buyer@example.com');
  const win = new Browser(server, {});
  await win.install();
  const p = await win.openPopup();
  await p.click('restoreBtn');
  const token = server.requestLogin(win.lastLoginKey, 'buyer@example.com');
  await win.alarm(); // worker wakes before the link is clicked
  assert(!p.isPro, 'typing the email alone must not unlock');
  server.clickEmailLink(token);
  // ExtensionPay's success page posts "extpay-fetch-user" → worker re-checks; model that as a worker wake
  await win.startWorker();
  assert(win.local.tier === 'pro', 'worker should store Pro after a verified login, got ' + win.local.tier);
  assert(p.isPro, 'already-open popup should switch to Pro via storage change');
});

test('restore link opened on ANOTHER device (phone) still unlocks the next time the popup opens', async () => {
  const server = new FakeServer();
  const macKey = server.newKey(); server.pay(macKey, 'buyer@example.com');
  const win = new Browser(server, {});
  await win.install();
  let p = await win.openPopup();
  await p.click('restoreBtn');
  server.clickEmailLink(server.requestLogin(win.lastLoginKey, 'buyer@example.com')); // no message reaches the Windows extension
  p = await win.openPopup();
  assert(p.isPro, 'popup open should pick up the verified login');
});

test('unauthorised: someone else\'s email without inbox access never unlocks; forged re-check message changes nothing', async () => {
  const server = new FakeServer();
  const victim = server.newKey(); server.pay(victim, 'buyer@example.com');
  const attacker = new Browser(server, { sync: { installDate: Date.now() - 30 * DAY }, local: { tier: 'free', enabled: false } });
  await attacker.startWorker();
  let p = await attacker.openPopup();
  await p.click('restoreBtn');
  server.requestLogin(attacker.lastLoginKey, 'buyer@example.com'); // link goes to the buyer's inbox, never clicked
  await attacker.chrome().runtime.sendMessage({ type: 'ss-recheck-license' });
  await attacker.alarm();
  p = await attacker.openPopup();
  assert(attacker.local.tier === 'free', 'tier should stay free, got ' + attacker.local.tier);
  assert(!attacker.sync.proUnlockedAt, 'proUnlockedAt must not be set');
  assert(p.tierLabel === 'Trial Ended', 'popup should still say Trial Ended');
});

test('brand-new user: trial starts, welcome page opens once, restore offered, no paywall', async () => {
  const server = new FakeServer();
  const b = new Browser(server, {});
  await b.install();
  assert(b.sync.installDate, 'installDate set');
  assert(b.local.tier === 'trial', 'tier trial');
  assert(b.tabs.filter((u) => u.includes('welcome.html')).length === 1, 'welcome page once');
  const p = await b.openPopup();
  assert(p.el('keepBtn').visible, 'keep button visible during trial');
});

test('reinstall on the same synced browser after 30 days: no fresh trial', async () => {
  const server = new FakeServer();
  const b = new Browser(server, { sync: { installDate: Date.now() - 30 * DAY } });
  await b.install();
  assert(b.local.tier === 'free', 'reinstall must not restart the trial, got ' + b.local.tier);
});

test('installing on a new computer never writes proUnlockedAt:null into synced storage (would wipe the buyer\'s other computer)', async () => {
  const server = new FakeServer();
  const b = new Browser(server, {});
  await b.install();
  await b.alarm();
  const bad = b.writes.filter((w) => w.area === 'sync' && 'proUnlockedAt' in w.obj && !w.obj.proUnlockedAt);
  assert(bad.length === 0, 'sync.set wrote proUnlockedAt=' + JSON.stringify(bad.map((w) => w.obj.proUnlockedAt)));
});

test('paid flag arriving by sync on an EXPIRED second computer turns protection back on', async () => {
  const server = new FakeServer();
  const b = new Browser(server, { sync: { installDate: Date.now() - 60 * DAY, proUnlockedAt: Date.now() - DAY }, local: { tier: 'free', enabled: false } });
  await b.startWorker();
  assert(b.local.tier === 'pro', 'tier pro');
  assert(b.local.enabled === true, 'protection should be re-enabled, got enabled=' + b.local.enabled);
});

test('paid flag arriving by sync while the worker is running unlocks at once (no hour-long wait)', async () => {
  const server = new FakeServer();
  const b = new Browser(server, { sync: { installDate: Date.now() - 60 * DAY }, local: { tier: 'free', enabled: false } });
  await b.startWorker();
  assert(b.local.tier === 'free', 'starts expired');
  // browser sync delivers the flag written on the buyer's other computer
  b.sync.proUnlockedAt = Date.now();
  b.emitChange({ proUnlockedAt: { newValue: b.sync.proUnlockedAt } }, 'sync');
  await settle();
  assert(b.local.tier === 'pro' && b.local.enabled === true, 'got tier=' + b.local.tier + ' enabled=' + b.local.enabled);
});

test('restore never re-opens the trial-ended paywall for someone who just unlocked', async () => {
  const server = new FakeServer();
  const key = server.newKey();
  const b = new Browser(server, { apiKey: key, sync: { installDate: Date.now() - 30 * DAY }, local: { tier: 'trial', enabled: true } });
  server.keys.get(key).paidAt = new Date(); server.paidEmails.add('buyer@example.com');
  await b.startWorker();      // wake: trial→free transition and the restore check race
  assert(b.local.tier === 'pro', 'tier ' + b.local.tier);
  assert(!b.tabs.some((u) => u.includes('expired.html')), 'paywall tab opened for a paid user: ' + b.tabs.join(','));
});

test('expired user: Trial Ended, upgrade opens payment page, restore offered, toggle stays locked', async () => {
  const server = new FakeServer();
  const b = new Browser(server, { sync: { installDate: Date.now() - 30 * DAY }, local: { tier: 'free', enabled: false } });
  await b.startWorker();
  const p = await b.openPopup();
  assert(p.tierLabel === 'Trial Ended', 'label');
  assert(p.restoreVisible, 'restore visible when expired');
  await p.click('upgradeBtn');
  assert(b.paymentPagesOpened === 1 && b.lastPaymentPage === 'choose-plan', 'upgrade → choose-plan');
  p.el('masterToggle').checked = true;
  await p.el('masterToggle').fire('change');
  assert(p.el('masterToggle').checked === false, 'toggle must not turn on when expired');
});

test('paid user whose trial date is old never expires', async () => {
  const server = new FakeServer();
  const key = server.newKey(); server.pay(key, 'buyer@example.com');
  const b = new Browser(server, { apiKey: key, sync: { installDate: Date.now() - 400 * DAY, proUnlockedAt: Date.now() - 380 * DAY }, local: { tier: 'pro', enabled: true } });
  await b.startWorker();
  await b.alarm();
  assert(b.local.tier === 'pro', 'still pro');
});

test('offline: popup still renders the cached tier and nothing throws', async () => {
  const server = new FakeServer();
  server.offline = true;
  const b = new Browser(server, { apiKey: 'key-x', sync: { installDate: Date.now() - DAY }, local: { tier: 'trial', enabled: true } });
  await b.startWorker();
  const p = await b.openPopup();
  assert(p.tierLabel === 'Free Trial', 'cached trial shown');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.log('  ✗ ' + t.name + '\n      ' + e.message); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} license tests passed`);
  process.exit(failed ? 1 : 0);
})();
