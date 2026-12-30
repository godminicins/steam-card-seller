const STORAGE_LAST_STEAMID = 'scs_last_steamid_v1';
const FALLBACK_INVENTORY_URL = 'https://steamcommunity.com/my/inventory/#753';

// Канонический адрес инвентаря карточек: /profiles/<SteamID>/inventory/#753.
// SteamID запоминается content-скриптом при заходе на страницу инвентаря.
document.getElementById('openInventory').addEventListener('click', function () {
  let done = false;
  const open = function (url) {
    if (done) return;
    done = true;
    chrome.tabs.create({ url: url || FALLBACK_INVENTORY_URL });
    window.close();
  };

  try {
    chrome.storage.local
      .get(STORAGE_LAST_STEAMID)
      .then(function (res) {
        const sid = res && res[STORAGE_LAST_STEAMID];
        if (typeof sid === 'string' && /^\d{17}$/.test(sid)) {
          open('https://steamcommunity.com/profiles/' + sid + '/inventory/#753');
        } else {
          open(FALLBACK_INVENTORY_URL);
        }
      })
      .catch(function () {
        open(FALLBACK_INVENTORY_URL);
      });
  } catch (e) {
    open(FALLBACK_INVENTORY_URL);
  }
});
