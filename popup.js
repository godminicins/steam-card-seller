document.getElementById('openInventory').addEventListener('click', function () {
  chrome.tabs.create({ url: 'https://steamcommunity.com/id/me/inventory/#753_6' });
  window.close();
});
