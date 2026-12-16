(() => {
  const LIVE_URL = 'https://aquaductape.github.io/ghost-cube/';
  const LOCAL_URL = 'http://localhost:5173/';
  const DEFAULT_LAN_URL = 'http://192.168.1.195:5173/';
  let lanUrl = DEFAULT_LAN_URL;

  const port = chrome.runtime.connect({ name: 'ghost-cube-popup' });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
  });
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const activeTabTitle = document.getElementById('active-tab-title');
  const activeTabUrl = document.getElementById('active-tab-url');
  const castIdleView = document.getElementById('cast-idle-view');
  const castActiveView = document.getElementById('cast-active-view');
  const castStartBtn = document.getElementById('cast-start-btn');
  const castDot = document.getElementById('cast-dot');
  const castStatusText = document.getElementById('cast-status-text');
  const castQrWrap = document.getElementById('cast-qr-wrap');
  const castSquareBtn = document.getElementById('cast-square-btn');
  const castCopyBtn = document.getElementById('cast-copy-btn');
  const castStopBtn = document.getElementById('cast-stop-btn');
  const presetSelect = document.getElementById('cast-app-preset');
  const presetLanOpt = document.getElementById('preset-lan-opt');
  const appUrlInput = document.getElementById('cast-app-url');

  const castErrDetails = document.getElementById('cast-err-details');
  const castErrSummary = document.getElementById('cast-err-summary');
  const castErrMsg = document.getElementById('cast-err-msg');
  const castErrCopyBtn = document.getElementById('cast-err-copy');
  const castErrRetryBtn = document.getElementById('cast-err-retry');

  const manualDetails = document.getElementById('cast-manual-details');
  const manualOfferBtn = document.getElementById('cast-manual-offer-btn');
  const manualOfferBox = document.getElementById('cast-manual-offer');
  const manualAnswerInput = document.getElementById('cast-manual-answer');
  const manualPairBtn = document.getElementById('cast-manual-pair-btn');

  const boundTitle = document.getElementById('bound-title');
  const boundUrl = document.getElementById('bound-url');
  const bindBtn = document.getElementById('bind-current');
  const unbindBtn = document.getElementById('unbind');
  const modeDomBtn = document.getElementById('mode-dom');
  const modeCdpBtn = document.getElementById('mode-cdp');
  const modeHint = document.getElementById('mode-hint');

  const errDetails = document.getElementById('err-details');
  const errSummary = document.getElementById('err-summary');
  const errMsg = document.getElementById('err-msg');
  const errCopyBtn = document.getElementById('err-copy');

  let activeTab = null;
  let lastState = null;
  let lastQrUrl = '';
  let currentAppUrl = LIVE_URL;
  let copyTimer = null;
  let castErrCopyTimer = null;
  let bridgeErrCopyTimer = null;
  let localCastErr = null; // { summary, details } | null

  function normalizeAppUrl(raw) {
    const trimmed = (raw || '').trim();
    if (!/^https?:\/\//i.test(trimmed)) return null;
    try {
      const u = new URL(trimmed);
      return `${u.origin}${u.pathname}`;
    } catch {
      return null;
    }
  }

  function syncPresetSelect() {
    const norm = normalizeAppUrl(currentAppUrl) || currentAppUrl;
    if (norm === LIVE_URL) {
      presetSelect.value = 'live';
    } else if (norm === LOCAL_URL) {
      presetSelect.value = 'local';
    } else if (norm === lanUrl) {
      presetSelect.value = 'lan';
    } else {
      presetSelect.value = 'custom';
    }
  }

  // Refresh LAN preset host dynamically if a local Vite dev server is running.
  (() => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 400) : 0;
    fetch('http://localhost:5173/__cast-signal/status', {
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && typeof data.lanIp === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(data.lanIp)) {
          lanUrl = `http://${data.lanIp}:5173/`;
          if (presetLanOpt) presetLanOpt.textContent = `LAN (${data.lanIp}:5173)`;
          syncPresetSelect();
        }
      })
      .catch(() => { /* fallback to DEFAULT_LAN_URL */ })
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  })();

  function activeShareUrl() {
    const cast = lastState?.cast;
    if (!cast || !cast.active || !cast.creds) return null;
    const base = normalizeAppUrl(currentAppUrl) || cast.appUrl || LIVE_URL;
    return globalThis.GhostCast.buildCastUrl(base, cast.creds);
  }

  function renderQrIfNeeded() {
    const url = activeShareUrl();
    if (!url) {
      lastQrUrl = '';
      castQrWrap.textContent = 'Preparing QR…';
      return;
    }
    if (url === lastQrUrl) return;
    lastQrUrl = url;
    try {
      const { viewSize, path } = globalThis.GhostCast.encodeQrSvg(url);
      castQrWrap.innerHTML =
        `<svg id="popup-cast-qr-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="180" height="180" shape-rendering="crispEdges" role="img" aria-label="QR code to cast tab to mobile browser">` +
        `<rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/>` +
        `<path d="${path}" fill="#000000"/>` +
        `</svg>`;
    } catch {
      castQrWrap.textContent = 'QR URL too long';
    }
  }

  function updateErrorDropdown(detailsEl, summaryEl, msgEl, summary, fullText) {
    if (summary) {
      const cleanSummary = String(summary).trim();
      const cleanFull = String(fullText || cleanSummary).trim();
      summaryEl.textContent = `Error: ${cleanSummary}`;
      msgEl.textContent = cleanFull;
      detailsEl.hidden = false;
    } else {
      detailsEl.hidden = true;
      detailsEl.open = false;
      summaryEl.textContent = 'Error details';
      msgEl.textContent = '';
    }
  }

  function setLocalCastError(summary, details = null) {
    localCastErr = summary ? { summary, details: details || summary } : null;
    const remoteErr = lastState?.cast?.error || null;
    const remoteDetails = lastState?.cast?.errorDetails || remoteErr;
    if (localCastErr) {
      updateErrorDropdown(castErrDetails, castErrSummary, castErrMsg, localCastErr.summary, localCastErr.details);
    } else {
      updateErrorDropdown(castErrDetails, castErrSummary, castErrMsg, remoteErr, remoteDetails);
    }
  }

  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    activeTab = tab || null;
    const capturable = Boolean(activeTab && typeof activeTab.id === 'number' && /^https?:\/\//i.test(activeTab.url || ''));
    bindBtn.disabled = !capturable;
    castStartBtn.disabled = !capturable;
    if (activeTab) {
      activeTabTitle.textContent = activeTab.title || activeTab.url || 'Current tab';
      activeTabUrl.textContent = capturable ? (activeTab.url || '') : 'Open an HTTP/HTTPS tab to cast';
    } else {
      activeTabTitle.textContent = 'No active tab';
      activeTabUrl.textContent = 'Open an HTTP/HTTPS website tab to cast';
    }
  }).catch(() => {
    bindBtn.disabled = true;
    castStartBtn.disabled = true;
  });

  function render(state) {
    if (!state) return;
    lastState = state;
    const cast = state.cast || { active: false, state: 'idle', appUrl: LIVE_URL, relays: 0, error: null, errorDetails: null };

    if (cast.appUrl && document.activeElement !== appUrlInput) {
      currentAppUrl = cast.appUrl;
      appUrlInput.value = cast.appUrl;
      syncPresetSelect();
    }

    const streaming = Boolean(state.streamingActive);
    if (cast.active) {
      statusDot.className = 'dot ' + (
        cast.state === 'connected' ? 'on' : cast.state === 'error' ? 'err' : 'wait'
      );
      statusText.textContent = cast.state === 'connected'
        ? 'Casting · P2P'
        : cast.state === 'error'
          ? 'Cast error'
          : cast.state === 'connecting'
            ? 'Connecting…'
            : 'Cast waiting';
    } else if (cast.state === 'error' && cast.error) {
      statusDot.className = 'dot err';
      statusText.textContent = 'Cast error';
    } else {
      statusDot.className = 'dot' + (streaming ? ' on' : '');
      statusText.textContent = streaming
        ? (state.cdpAttached ? 'Live · CDP' : 'Live')
        : state.boundTab ? 'Bound' : 'Idle';
    }

    castIdleView.hidden = Boolean(cast.active);
    castActiveView.hidden = !cast.active;
    manualDetails.hidden = !cast.active;

    if (cast.active) {
      castDot.className = 'dot ' + (
        cast.state === 'connected' ? 'on' : cast.state === 'error' ? 'err' : 'wait'
      );
      if (cast.state === 'connected') {
        castStatusText.textContent = 'Phone connected · P2P WebRTC';
      } else if (cast.state === 'connecting') {
        castStatusText.textContent = 'Connecting to phone…';
      } else if (cast.state === 'error') {
        castStatusText.textContent = 'Cast failed — expand error below';
      } else if (cast.relays > 0) {
        castStatusText.textContent = `Waiting for scan · ${cast.relays} relay${cast.relays === 1 ? '' : 's'}`;
      } else {
        castStatusText.textContent = 'Opening signaling relays…';
      }
      castSquareBtn.classList.toggle('active', Boolean(state.squareViewport));
      castCopyBtn.disabled = !cast.creds;
      renderQrIfNeeded();
    } else {
      lastQrUrl = '';
    }

    if (cast.error) {
      localCastErr = null;
      updateErrorDropdown(castErrDetails, castErrSummary, castErrMsg, cast.error, cast.errorDetails || cast.error);
    } else if (localCastErr) {
      updateErrorDropdown(castErrDetails, castErrSummary, castErrMsg, localCastErr.summary, localCastErr.details);
    } else {
      updateErrorDropdown(castErrDetails, castErrSummary, castErrMsg, null, null);
    }

    if (state.boundTab) {
      boundTitle.textContent = state.boundTab.title || state.boundTab.url;
      boundUrl.textContent = state.boundTab.url;
      unbindBtn.disabled = false;
    } else {
      boundTitle.textContent = 'No tab bound';
      boundUrl.textContent = 'Click "Bind this tab" on any HTTP/HTTPS tab';
      unbindBtn.disabled = true;
    }

    const isCdp = state.inputMode === 'cdp';
    modeDomBtn.classList.toggle('active', !isCdp);
    modeCdpBtn.classList.toggle('active', isCdp);
    modeHint.textContent = isCdp
      ? 'CDP (isTrusted: true): native hover, scrolling, typing, maps, and Square 1:1 viewport.'
      : 'DOM replay: clicks & scrolling with no Chrome debugging banner.';

    updateErrorDropdown(errDetails, errSummary, errMsg, state.lastError || null, state.lastError || null);
  }

  function applyAppUrl(url) {
    const norm = normalizeAppUrl(url);
    if (!norm) return;
    currentAppUrl = norm;
    appUrlInput.value = norm;
    syncPresetSelect();
    renderQrIfNeeded();
    port.postMessage({ type: 'cast-set-app-url', appUrl: norm });
  }

  function startCastForTab(tabId) {
    if (typeof tabId !== 'number') return;
    setLocalCastError(null);
    const appUrl = normalizeAppUrl(appUrlInput.value) || currentAppUrl || LIVE_URL;
    // Do NOT mint tabCapture streamId prematurely here — background.js mints a fresh
    // single-use streamId right when the phone scans the QR code and requests the stream,
    // so the ID never expires while scanning and the popup never closes early.
    port.postMessage({
      type: 'cast-start',
      tabId,
      appUrl,
    });
  }

  presetSelect.addEventListener('change', () => {
    const val = presetSelect.value;
    if (val === 'live') applyAppUrl(LIVE_URL);
    else if (val === 'local') applyAppUrl(LOCAL_URL);
    else if (val === 'lan') applyAppUrl(lanUrl);
    else if (val === 'custom') {
      appUrlInput.focus();
      appUrlInput.select();
    }
  });
  appUrlInput.addEventListener('change', () => applyAppUrl(appUrlInput.value));
  appUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyAppUrl(appUrlInput.value);
  });

  castStartBtn.addEventListener('click', () => {
    if (!activeTab || typeof activeTab.id !== 'number') return;
    startCastForTab(activeTab.id);
  });

  castErrRetryBtn.addEventListener('click', () => {
    const targetId = (activeTab && typeof activeTab.id === 'number' && /^https?:\/\//i.test(activeTab.url || ''))
      ? activeTab.id
      : lastState?.cast?.tabId;
    if (typeof targetId === 'number') {
      startCastForTab(targetId);
    } else {
      setLocalCastError('Open an HTTP/HTTPS tab to retry casting.');
    }
  });

  castErrCopyBtn.addEventListener('click', async () => {
    const text = castErrMsg.textContent || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      castErrCopyBtn.textContent = 'Copied!';
      castErrCopyBtn.classList.add('good');
      clearTimeout(castErrCopyTimer);
      castErrCopyTimer = setTimeout(() => {
        castErrCopyBtn.textContent = 'Copy error';
        castErrCopyBtn.classList.remove('good');
      }, 1500);
    } catch { /* ignore */ }
  });

  errCopyBtn.addEventListener('click', async () => {
    const text = errMsg.textContent || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      errCopyBtn.textContent = 'Copied!';
      errCopyBtn.classList.add('good');
      clearTimeout(bridgeErrCopyTimer);
      bridgeErrCopyTimer = setTimeout(() => {
        errCopyBtn.textContent = 'Copy error';
        errCopyBtn.classList.remove('good');
      }, 1500);
    } catch { /* ignore */ }
  });

  castSquareBtn.addEventListener('click', () => {
    const enabled = Boolean(lastState?.squareViewport);
    const applied = Boolean(lastState?.squareViewportApplied);
    if (enabled && !applied) {
      port.postMessage({ type: 'set-viewport', square: true, forceResync: true });
    } else {
      port.postMessage({ type: 'set-viewport', square: !enabled });
    }
  });

  castCopyBtn.addEventListener('click', async () => {
    const url = activeShareUrl();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      castCopyBtn.textContent = 'Copied!';
      castCopyBtn.classList.add('good');
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        castCopyBtn.textContent = 'Copy link';
        castCopyBtn.classList.remove('good');
      }, 1500);
    } catch { /* ignore */ }
  });

  castStopBtn.addEventListener('click', () => {
    setLocalCastError(null);
    port.postMessage({ type: 'cast-stop' });
  });

  manualOfferBtn.addEventListener('click', () => {
    manualOfferBtn.disabled = true;
    setLocalCastError(null);
    port.postMessage({ type: 'cast-manual-offer' });
  });

  manualPairBtn.addEventListener('click', () => {
    const answer = manualAnswerInput.value.trim();
    if (!answer) return;
    manualPairBtn.disabled = true;
    port.postMessage({ type: 'cast-manual-answer', answer });
  });

  port.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'state') {
      render(msg);
    } else if (msg.type === 'cast-request-popup-stream-id') {
      // On-demand fallback when background worker requests a fresh streamId while popup is open.
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : (activeTab?.id ?? null);
      if (typeof tabId !== 'number') {
        port.postMessage({ type: 'cast-popup-stream-id-result', reqId: msg.reqId, streamId: null, error: 'No active tab in popup.' });
        return;
      }
      try {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
          const err = chrome.runtime.lastError;
          port.postMessage({
            type: 'cast-popup-stream-id-result',
            reqId: msg.reqId,
            streamId: err ? null : (id || null),
            error: err ? err.message : (!id ? 'Empty stream ID from popup.' : null),
          });
        });
      } catch (err) {
        port.postMessage({
          type: 'cast-popup-stream-id-result',
          reqId: msg.reqId,
          streamId: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (msg.type === 'cast-manual-offer-result') {
      manualOfferBtn.disabled = false;
      if (msg.offer) {
        manualOfferBox.value = msg.offer;
        manualOfferBox.hidden = false;
        void navigator.clipboard.writeText(msg.offer).catch(() => {});
      } else if (msg.error) {
        setLocalCastError(msg.error, msg.details || msg.error);
      }
    } else if (msg.type === 'cast-manual-answer-result') {
      manualPairBtn.disabled = false;
      if (msg.ok) {
        manualAnswerInput.value = '';
        setLocalCastError(null);
      } else {
        setLocalCastError('Invalid answer code.');
      }
    }
  });

  bindBtn.addEventListener('click', () => {
    if (!activeTab || typeof activeTab.id !== 'number') return;
    port.postMessage({ type: 'bind-tab', tabId: activeTab.id });
  });

  unbindBtn.addEventListener('click', () => {
    port.postMessage({ type: 'unbind-tab' });
  });

  modeDomBtn.addEventListener('click', () => {
    port.postMessage({ type: 'set-mode', mode: 'dom' });
  });

  modeCdpBtn.addEventListener('click', () => {
    port.postMessage({ type: 'set-mode', mode: 'cdp' });
  });

  syncPresetButtons();
  port.postMessage({ type: 'get-state' });
})();
