// Lightweight content script that bridges Ghost Cube pages (`window.postMessage`)
// to the extension background service worker over a persistent `chrome.runtime.Port`.
// Exits immediately on non-Ghost-Cube pages with near-zero overhead.

import { BRIDGE_CHANNEL, EXTENSION_VERSION, PORT_PAGE } from './protocol';

declare global {
  interface Window {
    __ghostCubeBridgePing?: () => void;
  }
}

(() => {
  if (typeof window.__ghostCubeBridgePing === 'function' && chrome.runtime?.id) {
    window.__ghostCubeBridgePing();
    return;
  }

  function isGhostCubePage(): boolean {
    return Boolean(document.querySelector('svg#cube'));
  }

  let activated = false;
  let tornDown = false;
  let inBfCache = false;
  let port: chrome.runtime.Port | null = null;
  let reconnectTimer = 0;

  function postToPage(payload: Record<string, unknown>): void {
    window.postMessage({ channel: BRIDGE_CHANNEL, dir: 'ext', ...payload }, '*');
  }

  function disconnectPort(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = 0;
    }
    const cur = port;
    port = null;
    if (cur) {
      try { cur.disconnect(); } catch { /* ignore */ }
    }
  }

  function teardown(): void {
    if (tornDown) return;
    tornDown = true;
    activated = false;
    disconnectPort();
    window.removeEventListener('message', onWindowMessage);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    delete window.__ghostCubeBridgePing;
  }

  function onPageHide(): void {
    inBfCache = true;
    // Disconnect cleanly before Chrome moves the page into back/forward cache
    // so Chrome never logs an unchecked BFCache runtime.lastError.
    disconnectPort();
  }

  function onPageShow(event: PageTransitionEvent): void {
    inBfCache = false;
    if (tornDown || !activated || !event.persisted) return;
    const p = ensurePort();
    if (p) p.postMessage({ type: 'get-state' });
  }

  function ensurePort(): chrome.runtime.Port | null {
    if (tornDown || inBfCache) return null;
    if (!chrome.runtime?.id) {
      teardown();
      return null;
    }
    if (port) return port;
    try {
      const next = chrome.runtime.connect({ name: PORT_PAGE });
      port = next;
      next.onMessage.addListener((msg: unknown) => {
        if (tornDown || !msg || typeof msg !== 'object') return;
        postToPage(msg as Record<string, unknown>);
      });
      next.onDisconnect.addListener(() => {
        // Always consume runtime.lastError (e.g. BFCache eviction or SW sleep) so Chrome
        // never surfaces "Unchecked runtime.lastError" on chrome://extensions.
        void chrome.runtime.lastError;
        if (port === next) port = null;
        if (!chrome.runtime?.id) {
          // Extension reloaded/disabled -> clean up old invalidated script immediately so
          // the freshly re-injected bridge-content.js takes over with zero page refresh.
          teardown();
          return;
        }
        // Reconnect lazily if the MV3 service worker cycled while Ghost Cube stayed open.
        if (activated && !inBfCache && !reconnectTimer) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = 0;
            if (activated && !inBfCache && !tornDown && !port) {
              const p = ensurePort();
              if (p) p.postMessage({ type: 'get-state' });
            }
          }, 500);
        }
      });
      return next;
    } catch {
      teardown();
      return null;
    }
  }

  function activate(): void {
    if (tornDown || activated) return;
    if (!chrome.runtime?.id) {
      teardown();
      return;
    }
    activated = true;
    document.documentElement.dataset.ghostLiveBridge = EXTENSION_VERSION;
    postToPage({ type: 'hello', version: EXTENSION_VERSION });
    const p = ensurePort();
    if (p) p.postMessage({ type: 'get-state' });
  }

  function onWindowMessage(event: MessageEvent): void {
    if (tornDown || event.source !== window) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || data.channel !== BRIDGE_CHANNEL || data.dir !== 'page') return;
    if (!chrome.runtime?.id) {
      teardown();
      return;
    }
    if (!activated) activate();
    if (data.type === 'ping') {
      postToPage({ type: 'hello', version: EXTENSION_VERSION });
      const p = ensurePort();
      if (p) p.postMessage({ type: 'get-state' });
      return;
    }
    const p = ensurePort();
    if (p) {
      const { channel: _c, dir: _d, ...rest } = data;
      try {
        p.postMessage(rest);
      } catch {
        if (!chrome.runtime?.id) teardown();
        else port = null;
      }
    }
  }

  window.__ghostCubeBridgePing = () => {
    if (tornDown || !chrome.runtime?.id) {
      teardown();
      return;
    }
    if (!activated && isGhostCubePage()) activate();
    else if (activated) {
      postToPage({ type: 'hello', version: EXTENSION_VERSION });
      const p = ensurePort();
      if (p) p.postMessage({ type: 'get-state' });
    }
  };

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);

  if (isGhostCubePage()) {
    activate();
  }
})();
