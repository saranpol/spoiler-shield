// Re-check with ExtensionPay before sending anyone to the payment page: an
// install that is already paid (bought on another computer, restored by email)
// gets unlocked instead of landing on the Stripe billing page.
function recheckLicense() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (t) => { if (!settled) { settled = true; resolve(t); } };
    setTimeout(() => finish(null), 8000);
    Promise.resolve()
      .then(() => chrome.runtime.sendMessage({ type: 'ss-recheck-license' }))
      .then((resp) => finish(resp && resp.tier ? resp.tier : null), () => finish(null));
  });
}

const unlockBtn = document.getElementById('unlockBtn');
const unlockLabel = unlockBtn.textContent;

function showUnlocked() {
  unlockBtn.textContent = 'Unlocked — protection is back on';
  unlockBtn.disabled = true;
}

unlockBtn.addEventListener('click', async () => {
  if (unlockBtn.disabled) return;
  unlockBtn.disabled = true;
  unlockBtn.textContent = 'Checking…';
  const tier = await recheckLicense();
  if (tier === 'pro') { showUnlocked(); return; }
  unlockBtn.disabled = false;
  unlockBtn.textContent = unlockLabel;
  ExtPay('spoiler-shield').openPaymentPage();
});

document.getElementById('restoreBtn').addEventListener('click', () => {
  ExtPay('spoiler-shield').openLoginPage();
  document.getElementById('restoreHint').hidden = false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.tier && changes.tier.newValue === 'pro') showUnlocked();
});

// Coming back to this tab after clicking the emailed link elsewhere → re-check
function recheckQuietly() { recheckLicense().then((tier) => { if (tier === 'pro') showUnlocked(); }); }
document.addEventListener('visibilitychange', () => { if (!document.hidden) recheckQuietly(); });
recheckQuietly();
