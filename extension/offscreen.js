// MV3 Offscreen Document hosting the active tab MediaStream and P2P WebRTC
// Cast connection so casting continues uninterrupted after the extension popup closes.
(() => {
  const port = chrome.runtime.connect({ name: 'ghost-cube-offscreen' });

  let activeStream = null;
  let activeTrack = null;
  let castHost = null;
  let activeMeta = {
    label: 'Desktop tab',
    squareViewport: false,
    squareSize: 900,
    canInput: true,
    canSquare: true,
  };

  function post(msg) {
    try {
      port.postMessage(msg);
    } catch { /* service worker restarting */ }
  }

  function stopCast(notify = true) {
    if (castHost) {
      const h = castHost;
      castHost = null;
      try { h.close(); } catch { /* ignore */ }
    }
    if (activeTrack) {
      activeTrack.onended = null;
      activeTrack = null;
    }
    if (activeStream) {
      for (const t of activeStream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      activeStream = null;
    }
    if (notify) {
      post({ type: 'cast-stopped' });
    }
  }

  async function startCast(msg) {
    stopCast(false);
    const streamId = typeof msg.streamId === 'string' ? msg.streamId : '';
    const appUrl = typeof msg.appUrl === 'string' && msg.appUrl ? msg.appUrl : 'http://localhost:5173/';
    if (msg.meta && typeof msg.meta === 'object') {
      activeMeta = { ...activeMeta, ...msg.meta };
    }
    if (!streamId) {
      post({ type: 'cast-error', error: 'Missing tab capture stream ID.' });
      return;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
            minWidth: 16,
            minHeight: 16,
            maxWidth: 1920,
            maxHeight: 1920,
            maxFrameRate: 60,
          },
        },
      });
    } catch (err) {
      post({
        type: 'cast-error',
        error: err instanceof Error ? err.message : 'Unable to capture this tab.',
      });
      return;
    }

    const track = stream.getVideoTracks()[0];
    if (!track) {
      for (const t of stream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      post({ type: 'cast-error', error: 'Captured stream has no video track.' });
      return;
    }

    activeStream = stream;
    activeTrack = track;
    track.onended = () => {
      stopCast(true);
    };

    try {
      let hostRef = null;
      const host = await globalThis.GhostCast.createCastHost({
        appUrl,
        getStream: () => activeStream,
        getMeta: () => activeMeta,
        onRemoteInput: (event) => {
          post({ type: 'cast-input', event });
        },
        onRemoteNavigate: (action, url) => {
          post({ type: 'cast-navigate', action, ...(url ? { url } : {}) });
        },
        onRemoteSquare: (enabled, size) => {
          post({ type: 'cast-square', enabled, ...(typeof size === 'number' ? { size } : {}) });
        },
        onStatusChange: (st) => {
          if (hostRef && castHost !== hostRef) return;
          post({
            type: 'cast-status',
            state: st.state,
            url: st.url,
            creds: st.creds,
            relays: st.relays,
            error: st.error,
          });
        },
      });
      hostRef = host;
      if (activeStream !== stream) {
        host.close();
        return;
      }
      castHost = host;
      const st = host.getStatus();
      post({
        type: 'cast-status',
        state: st.state,
        url: st.url,
        creds: st.creds,
        relays: st.relays,
        error: st.error,
      });
    } catch (err) {
      stopCast(false);
      post({
        type: 'cast-error',
        error: err instanceof Error ? err.message : 'Failed to start WebRTC cast host.',
      });
    }
  }

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'cast-start') {
      void startCast(msg);
    } else if (msg.type === 'cast-meta') {
      if (msg.meta && typeof msg.meta === 'object') {
        activeMeta = { ...activeMeta, ...msg.meta };
        if (castHost) castHost.sendMeta(activeMeta);
      }
    } else if (msg.type === 'cast-stop') {
      stopCast(true);
    } else if (msg.type === 'cast-manual-offer') {
      if (!castHost) {
        post({ type: 'cast-manual-offer-result', offer: null });
        return;
      }
      void castHost.createManualOffer().then((offer) => {
        post({ type: 'cast-manual-offer-result', offer });
      }).catch(() => {
        post({ type: 'cast-manual-offer-result', offer: null });
      });
    } else if (msg.type === 'cast-manual-answer') {
      if (!castHost || typeof msg.answer !== 'string') {
        post({ type: 'cast-manual-answer-result', ok: false });
        return;
      }
      void castHost.acceptManualAnswer(msg.answer).then((ok) => {
        post({ type: 'cast-manual-answer-result', ok });
      }).catch(() => {
        post({ type: 'cast-manual-answer-result', ok: false });
      });
    }
  });

  port.onDisconnect.addListener(() => {
    stopCast(false);
  });
})();
