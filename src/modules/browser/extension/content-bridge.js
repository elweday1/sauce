/* global chrome, window */

(() => {
  if (window.__sauceContentBridgeInstalled) return;
  window.__sauceContentBridgeInstalled = true;

  let sentBridgeEvent = false;
  const isTop = window === window.top;

  function sendToBackground(msg) {
    try {
      const pending = chrome.runtime.sendMessage(msg);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch {
      // Ignore invalidated extension context after extension reload.
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__sauceBridge !== 1) return;
    sentBridgeEvent = true;
    sendToBackground({
      type: 'page_bridge_event',
      frameUrl: window.location.href,
      isTop,
      ...data,
    });
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'media_control') {
      window.postMessage(
        {
          __sauceBridgeCmd: 1,
          action: msg.action,
          value: msg.value,
        },
        '*'
      );
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'notification_action') {
      window.postMessage(
        {
          __sauceBridgeNotifCmd: 1,
          notifId: msg.notifId,
          action: msg.action,
        },
        '*'
      );
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  window.addEventListener('pagehide', () => {
    if (!isTop && !sentBridgeEvent) return;
    sendToBackground({
      type: 'page_bridge_event',
      frameUrl: window.location.href,
      isTop,
      kind: 'unload',
    });
  });
})();
