// Spoiler Shield - Background Service Worker

importScripts('../ExtPay.js');
const extpay = ExtPay('spoiler-shield');
extpay.startBackground();

const TRIAL_DAYS = 14;
const TRIAL_MS = TRIAL_DAYS * 24 * 60 * 60 * 1000;
const UNINSTALL_URL = 'https://saranpol.github.io/spoiler-shield/uninstall.html';

chrome.runtime.setUninstallURL(UNINSTALL_URL);

// --- Tier computation ---

// Dedupe concurrent invocations: on SW wake the top-level call runs alongside
// whichever event handler woke us (onInstalled / onAlarm), and the
// expiredPageShown check-then-set below is not atomic across two invocations
let tierPromise = null;
function computeTier() {
  if (!tierPromise) {
    tierPromise = computeTierImpl().finally(() => { tierPromise = null; });
  }
  return tierPromise;
}

async function computeTierImpl() {
  // installDate stored in sync (survives uninstall if user is signed into Chrome)
  const syncData = await chrome.storage.sync.get(['installDate', 'proUnlockedAt']);
  const localData = await chrome.storage.local.get(['tier']);

  // PRO user — never expires
  if (syncData.proUnlockedAt) {
    if (localData.tier !== 'pro') {
      // A paid flag can arrive by browser sync on a second computer whose trial
      // already expired there — protection was forced off, so turn it back on
      const patch = { tier: 'pro' };
      if (localData.tier === 'free') patch.enabled = true;
      await chrome.storage.local.set(patch);
    }
    return 'pro';
  }

  // No install date — first install ever.
  // Never write proUnlockedAt here (not even null): on a buyer's NEW computer
  // this runs before browser sync has delivered their data, and a synced null
  // would wipe the paid flag on the computer they bought on.
  if (!syncData.installDate) {
    await chrome.storage.sync.set({ installDate: Date.now() });
    await chrome.storage.local.set({ tier: 'trial' });
    return 'trial';
  }

  const elapsed = Date.now() - syncData.installDate;

  if (elapsed < TRIAL_MS) {
    if (localData.tier !== 'trial') await chrome.storage.local.set({ tier: 'trial' });
    return 'trial';
  }

  // Trial expired — force disable protection
  const wasAlreadyFree = localData.tier === 'free';
  await chrome.storage.local.set({ tier: 'free', enabled: false });
  // Open the "trial ended" pitch page exactly once, and only on the actual
  // trial→free transition (not for users who expired before this version —
  // popping a paywall tab at browser startup would read as an ambush)
  const { expiredPageShown } = await chrome.storage.local.get(['expiredPageShown']);
  // A restore may have landed while this run was in flight — re-read before
  // showing a paywall to someone who just unlocked
  const { proUnlockedAt: unlockedMeanwhile } = await chrome.storage.sync.get(['proUnlockedAt']);
  if (unlockedMeanwhile) return computeTierImpl();
  if (!expiredPageShown) {
    await chrome.storage.local.set({ expiredPageShown: true });
    if (!wasAlreadyFree) {
      chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/expired.html') });
    }
  }
  return 'free';
}

// --- Install / Update ---

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    await onInstalledImpl(details);
  } finally {
    // Protect tabs that were open before this install/update — even if the
    // tier step failed. Not on 'chrome_update': restored tabs already loaded
    // the current copy.
    if (details.reason === 'install' || details.reason === 'update') await injectIntoOpenTabs();
  }
});

async function onInstalledImpl(details) {
  if (details.reason === 'install') {
    // Check sync first — user may have installed before (reinstall)
    const syncData = await chrome.storage.sync.get(['installDate']);
    if (!syncData.installDate) {
      // Truly first install — start trial (see computeTierImpl: no proUnlockedAt write)
      await chrome.storage.sync.set({ installDate: Date.now() });
    }
    await chrome.storage.local.set({ enabled: true });
    const tier = await computeTier();
    // Onboarding page once per install, and only while a trial is running
    // (welcomeShown lives in local storage, so the top-level computeTier()
    // racing us on installDate can't suppress the page)
    const { welcomeShown } = await chrome.storage.local.get(['welcomeShown']);
    if (!welcomeShown && tier === 'trial') {
      await chrome.storage.local.set({ welcomeShown: true });
      chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/welcome.html') });
    }
  } else if (details.reason === 'update') {
    // Migrate: if installDate was in local but not sync, move it
    const syncData = await chrome.storage.sync.get(['installDate']);
    if (!syncData.installDate) {
      const localData = await chrome.storage.local.get(['installDate']);
      if (localData.installDate) {
        await chrome.storage.sync.set({ installDate: localData.installDate });
      }
    }
    await computeTier();
  }
}

// Chrome only runs content scripts in pages loaded AFTER an install or update.
// Tabs already open stay unprotected (fresh install) or keep a disconnected old
// copy that can't hear settings changes (update) until reloaded or the browser
// restarts. Inject the current copy into them now. Tabs we can't script
// (chrome://, the Web Store, discarded tabs) are skipped.
async function injectIntoOpenTabs() {
  if (!chrome.scripting) return;
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch { return; }
  await Promise.all(tabs.map(async (tab) => {
    if (tab.id == null || tab.discarded) return;
    // Web pages only (chrome://, extension pages, devtools are refused anyway)
    if (tab.url && !/^(https?|file):/.test(tab.url)) return;
    const target = { tabId: tab.id };
    try {
      // Order matters: executeScript resolves after the script has revealed the
      // page (data-ss-ready), so the page-hiding CSS can't blank it afterwards
      await chrome.scripting.executeScript({ target, files: ['content/blocker.js'] });
      await chrome.scripting.insertCSS({ target, files: ['styles/blocker.css'] });
    } catch { /* not scriptable — it picks up the new copy on its next load */ }
  }));
}

// --- ExtPay: listen for payment ---

// ExtPay can fire paid callbacks twice on one wake (two concurrent fetch_user
// calls) — synchronous module flag makes the thanks tab one-shot
let thanksOpened = false;
extpay.onPaid.addListener(async (user) => {
  const firstFire = !thanksOpened;
  thanksOpened = true;
  await chrome.storage.sync.set({ proUnlockedAt: Date.now() });
  // Re-enable protection immediately (it was forced off if the trial had expired)
  await chrome.storage.local.set({ tier: 'pro', enabled: true });
  updateBadge();
  if (firstFire) {
    chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/thanks.html') });
  }
});

// --- License re-check (restore on a new computer / reinstall / synced key) ---
//
// The ONLY thing that unlocks Pro is ExtensionPay saying this install's api
// key is paid. A key becomes paid by paying, or by ExtensionPay's email login
// (openLoginPage → a link sent to the address that paid; typing an email
// unlocks nothing until that link is clicked). Nothing here trusts a value
// sent by a page or the popup.

async function unlockFromServer() {
  const syncData = await chrome.storage.sync.get(['proUnlockedAt']);
  const localData = await chrome.storage.local.get(['tier']);
  if (!syncData.proUnlockedAt) await chrome.storage.sync.set({ proUnlockedAt: Date.now() });
  if (localData.tier !== 'pro') {
    const patch = { tier: 'pro' };
    // Restoring onto an expired install: protection was forced off, bring it back
    if (localData.tier === 'free' || localData.tier === undefined) patch.enabled = true;
    await chrome.storage.local.set(patch);
  }
}

async function recheckLicense() {
  try {
    // The first getUser() that sees paidAt on this browser also fires
    // extpay.onPaid (thanks page) — fine for a restore, it doubles as confirmation
    const user = await extpay.getUser();
    if (user && user.paid) await unlockFromServer();
  } catch (e) {
    // offline / ExtensionPay down — keep the cached tier
  }
  // A computeTier() already in flight may have read storage before the unlock
  // above; let it finish, then compute fresh so we never answer with a stale tier
  if (tierPromise) await tierPromise.catch(() => {});
  const tier = await computeTier();
  updateBadge();
  return tier;
}

// Popup / trial-ended page ask for a fresh check when they open and before
// sending anyone to the payment page (a paid install there would land on the
// Stripe billing page — "All caught up" — instead of being unlocked).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'ss-recheck-license') return false;
  if (sender && sender.id && sender.id !== chrome.runtime.id) return false;
  recheckLicense().then(
    (tier) => sendResponse({ tier }),
    () => sendResponse({ tier: null })
  );
  return true; // async response
});

// Also check ExtPay user status on every service worker wake
recheckLicense().catch(() => {});

// --- Hourly alarm to check trial expiry ---

chrome.alarms.create('checkTrial', { periodInMinutes: 60 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'checkTrial') {
    computeTier().then(updateBadge);
  }
});

// --- Compute tier on every service worker wake ---
computeTier().then(updateBadge);

// --- Alt+S keyboard shortcut toggle ---

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-shield') return;
  const stored = await chrome.storage.local.get(['enabled', 'tier']);
  // Trial expired — shield can't be re-enabled from the shortcut
  if (stored.tier === 'free') return;
  await chrome.storage.local.set({ enabled: stored.enabled === false });
});

// --- Badge: show ON/OFF state + tier ---

async function trialDaysLeft() {
  const { installDate } = await chrome.storage.sync.get(['installDate']);
  if (!installDate) return TRIAL_DAYS;
  const elapsed = Date.now() - installDate;
  return Math.max(0, TRIAL_DAYS - Math.floor(elapsed / (24 * 60 * 60 * 1000)));
}

async function updateBadge() {
  const { enabled, tier } = await chrome.storage.local.get(['enabled', 'tier']);
  const on = enabled !== false;

  if (!on && tier !== 'free') {
    chrome.action.setBadgeText({ text: 'OFF' });
    chrome.action.setBadgeBackgroundColor({ color: '#999' });
  } else if (tier === 'pro') {
    // Paid — clean, no badge needed
    chrome.action.setBadgeText({ text: '' });
  } else if (tier === 'free') {
    // Trial expired — nudge
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
  } else {
    // Trial — countdown badge for the last 3 days, otherwise clean
    const days = await trialDaysLeft();
    if (days <= 3) {
      chrome.action.setBadgeText({ text: days + 'd' });
      chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  }
}

// Sync badge on startup
updateBadge();

// Sync badge when storage changes; a paid flag arriving by browser sync
// (bought on another computer) unlocks this one right away
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.proUnlockedAt && changes.proUnlockedAt.newValue) {
    computeTier().then(updateBadge);
  } else {
    updateBadge();
  }
});
