/*
 * Steam Card Seller — background service worker.
 * While a sale batch is running, the content script asks to mark its tab as
 * non-discardable (autoDiscardable = false) so Chrome's Memory Saver does not
 * throw the tab away when the window is minimized. Best effort only.
 */
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== 'scs-set-auto-discardable') return undefined;
  const tabId = sender && sender.tab ? sender.tab.id : null;
  if (tabId == null) {
    sendResponse({ ok: false });
    return undefined;
  }
  chrome.tabs
    .update(tabId, { autoDiscardable: !!message.value })
    .then(function () {
      sendResponse({ ok: true });
    })
    .catch(function (err) {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
    });
  return true;
});
