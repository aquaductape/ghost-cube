(() => {
  const GH_URL = 'https://aquaductape.github.io/ghost-cube/';
  const LOCAL_URL = 'http://localhost:5173/';

  const port = chrome.runtime.connect({ name: 'ghost-cube-popup' });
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
  const presetGhBtn = document.getElementById('preset-gh');
  const presetLocalBtn = document.getElementById('preset-local');
  const appUrlInput = document.getElementById('cast-app-url');
  const castErr = document.getElementById('cast-err');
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
  const errBox = document.getElementById('err-box');

  let activeTab = null;
  let lastState = null;
  let lastQrUrl = '';
  let currentAppUrl = GH_URL;
  let copyTimer = null;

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

  function syncPresetButtons() {
    const norm = normalizeAppUrl(currentAppUrl) || currentAppUrl;
    presetGhBtn.classList.toggle('active', norm === GH_URL);
    presetLocalBtn.classList.toggle('active', norm === LOCAL_URL);
  }

  function activeShareUrl() {
    const cast = lastState?.cast;
    if (!cast || !cast.active || !cast.creds) return null;
    const base = normalizeAppUrl(currentAppUrl) || cast.appUrl || GH_URL;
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

  function setCastError(msg) {
    if (msg) {
      castErr.textContent = msg;
      castErr.hidden = false;
    } else {
      castErr.hidden = true;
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
    const cast = state.cast || { active: false, state: 'idle', appUrl: GH_URL, relays: 0, error: null };

    if (cast.appUrl && document.activeElement !== appUrlInput) {
      currentAppUrl = cast.appUrl;
      appUrlInput.value = cast.appUrl;
      syncPresetButtons();
    }

    const streaming = Boolean(state.streamingActive);
    statusDot.classList.toggle('on', streaming || cast.state === 'connected');
    statusText.textContent = cast.active
      ? (cast.state === 'connected' ? 'Casting · P2P' : 'Cast waiting')
      : streaming
        ? (state.cdpAttached ? 'Live · CDP' : 'Live')
        : state.boundTab ? 'Bound' : 'Idle';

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
        castStatusText.textContent = cast.error || 'Cast error';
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

    setCastError(cast.error || null);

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

    if (state.lastError) {
      errBox.textContent = state.lastError;
      errBox.hidden = false;
    } else {
      errBox.hidden = true;
    }
  }

  function applyAppUrl(url) {
    const norm = normalizeAppUrl(url);
    if (!norm) return;
    currentAppUrl = norm;
    appUrlInput.value = norm;
    syncPresetButtons();
    renderQrIfNeeded();
    port.postMessage({ type: 'cast-set-app-url', appUrl: norm });
  }

  presetGhBtn.addEventListener('click', () => applyAppUrl(GH_URL));
  presetLocalBtn.addEventListener('click', () => applyAppUrl(LOCAL_URL));
  appUrlInput.addEventListener('change', () => applyAppUrl(appUrlInput.value));
  appUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyAppUrl(appUrlInput.value);
  });

  castStartBtn.addEventListener('click', async () => {
    if (!activeTab || typeof activeTab.id !== 'number') return;
    setCastError(null);
    castStartBtn.disabled = true;
    const prevText = castStartBtn.textContent;
    castStartBtn.textContent = 'Starting cast…';
    try {
      const appUrl = normalizeAppUrl(appUrlInput.value) || currentAppUrl || GH_URL;
      const streamId = await new Promise((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: activeTab.id }, (id) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else if (!id) reject(new Error('Tab capture returned empty stream ID.'));
          else resolve(id);
        });
      });
      port.postMessage({
        type: 'cast-start',
        tabId: activeTab.id,
        streamId,
        appUrl,
      });
    } catch (err) {
      setCastError(err instanceof Error ? err.message : 'Unable to capture this tab.');
    } finally {
      castStartBtn.textContent = prevText;
      castStartBtn.disabled = false;
    }
  });

  castSquareBtn.addEventListener('click', () => {
    const next = !Boolean(lastState?.squareViewport);
    port.postMessage({ type: 'set-viewport', square: next });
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
    port.postMessage({ type: 'cast-stop' });
  });

  manualOfferBtn.addEventListener('click', () => {
    manualOfferBtn.disabled = true;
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
    } else if (msg.type === 'cast-manual-offer-result') {
      manualOfferBtn.disabled = false;
      if (msg.offer) {
        manualOfferBox.value = msg.offer;
        manualOfferBox.hidden = false;
        void navigator.clipboard.writeText(msg.offer).catch(() => {});
      }
    } else if (msg.type === 'cast-manual-answer-result') {
      manualPairBtn.disabled = false;
      if (msg.ok) {
        manualAnswerInput.value = '';
        setCastError(null);
      } else {
        setCastError('Invalid answer code.');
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
