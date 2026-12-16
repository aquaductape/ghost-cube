// MV3 Offscreen Document hosting the active tab MediaStream and P2P WebRTC
// Cast connection so casting continues uninterrupted after the extension popup closes.

import { createCastHost } from '../cast/webrtc-cast';
import type { CastHostController, CastHostMeta } from '../cast/webrtc-cast';
import {
  LOCAL_APP_URL,
  PORT_OFFSCREEN,
} from './protocol';
import type {
  BgToOffscreenMessage,
  OffscreenToBgMessage,
  StreamIdDiag,
} from './protocol';

interface DetailedError extends Error {
  details?: string;
}

type StreamIdReply = Extract<BgToOffscreenMessage, { type: 'cast-stream-id' }>;

interface PendingStreamIdReq {
  resolve: (value: StreamIdReply) => void;
  reject: (err: DetailedError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ChromeTabCaptureConstraints extends MediaTrackConstraints {
  mandatory: {
    chromeMediaSource: 'tab';
    chromeMediaSourceId: string;
    maxWidth?: number;
    maxHeight?: number;
    maxFrameRate?: number;
  };
}

(() => {
  const port = chrome.runtime.connect({ name: PORT_OFFSCREEN });

  let activeStream: MediaStream | null = null;
  let activeTrack: MediaStreamTrack | null = null;
  let streamPromise: Promise<MediaStream | null> | null = null;
  let castSessionSeq = 0;
  let castTabId: number | null = null;
  let castHost: CastHostController | null = null;
  let nextStreamReqId = 1;
  const pendingStreamIdReqs = new Map<number, PendingStreamIdReq>();
  let activeMeta: CastHostMeta = {
    label: 'Desktop tab',
    squareViewport: true,
    squareSize: 900,
    canInput: true,
    canSquare: true,
  };

  function post(msg: OffscreenToBgMessage): void {
    try {
      port.postMessage(msg);
    } catch { /* service worker restarting */ }
  }

  function makeDetailedError(message: string, details?: string): DetailedError {
    const err = new Error(message) as DetailedError;
    if (details) err.details = details;
    return err;
  }

  function getErrorDetails(err: unknown): string | null {
    if (err && typeof err === 'object' && 'details' in err) {
      const d = (err as { details?: unknown }).details;
      if (typeof d === 'string' && d) return d;
    }
    return null;
  }

  function formatErrLine(err: unknown): string {
    if (!err) return 'Unknown error';
    if (typeof err === 'string') return err;
    const obj = err as { name?: unknown; message?: unknown; constraint?: unknown };
    const name = typeof obj.name === 'string' && obj.name ? obj.name : 'Error';
    const msg = typeof obj.message === 'string' && obj.message ? obj.message : String(err);
    const constraint = typeof obj.constraint === 'string' && obj.constraint ? ` (constraint=${obj.constraint})` : '';
    return `${name}: ${msg}${constraint}`;
  }

  function formatDiagLines(diag: StreamIdDiag | undefined): string[] {
    if (!diag || typeof diag !== 'object') return [];
    const lines: string[] = [];
    if (diag.version) lines.push(`extension: v${diag.version}`);
    if (diag.tabId !== undefined && diag.tabId !== null) lines.push(`tabId: ${diag.tabId}`);
    if (diag.tabUrl) lines.push(`tabUrl: ${diag.tabUrl}`);
    if (diag.tabStatus !== undefined) {
      lines.push(`tabState: status=${diag.tabStatus}, active=${Boolean(diag.tabActive)}, incognito=${Boolean(diag.tabIncognito)}`);
    }
    if (diag.streamIdSource) lines.push(`streamIdSource: ${diag.streamIdSource}`);
    if (typeof diag.cdpAttached === 'boolean') {
      lines.push(`bridge: mode=${diag.inputMode || 'unknown'}, cdpAttached=${diag.cdpAttached}, square=${Boolean(diag.squareViewport)}`);
    }
    if (Array.isArray(diag.capturedTabs)) {
      const summary = diag.capturedTabs.length === 0
        ? 'none'
        : diag.capturedTabs.map((t) => `tab=${t.tabId}:${t.status}`).join(', ');
      lines.push(`capturedTabs: ${summary}`);
    }
    lines.push(`timestamp: ${new Date().toISOString()}`);
    return lines;
  }

  function rejectAllPendingStreamReqs(reason: string): void {
    for (const entry of pendingStreamIdReqs.values()) {
      clearTimeout(entry.timer);
      entry.reject(makeDetailedError(reason, reason));
    }
    pendingStreamIdReqs.clear();
  }

  function requestFreshStreamId(expectedSeq: number): Promise<StreamIdReply | null> {
    if (expectedSeq !== castSessionSeq) {
      return Promise.resolve(null);
    }
    const reqId = nextStreamReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingStreamIdReqs.delete(reqId);
        const msg = 'Timed out requesting tab capture stream ID from background worker.';
        reject(makeDetailedError(msg, `stage: getMediaStreamId\n${msg}\ntabId: ${castTabId ?? 'none'}\ntimestamp: ${new Date().toISOString()}`));
      }, 6000);
      pendingStreamIdReqs.set(reqId, { resolve, reject, timer });
      post({ type: 'cast-request-stream-id', reqId, tabId: castTabId });
    });
  }

  function stopCast(notify = true): void {
    castSessionSeq++;
    castTabId = null;
    streamPromise = null;
    rejectAllPendingStreamReqs('Cast session stopped.');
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

  async function openTabStreamWithConstraints(streamId: string, minimal: boolean): Promise<MediaStream> {
    const video: ChromeTabCaptureConstraints = {
      mandatory: minimal
        ? {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
          }
        : {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
            maxWidth: 1920,
            maxHeight: 1920,
            maxFrameRate: 60,
          },
    };
    return navigator.mediaDevices.getUserMedia({ audio: false, video });
  }

  async function ensureStream(expectedSeq: number): Promise<MediaStream | null> {
    if (expectedSeq !== castSessionSeq) return null;
    if (activeStream && activeTrack && activeTrack.readyState === 'live') {
      return activeStream;
    }
    if (streamPromise) return streamPromise;

    const p = (async (): Promise<MediaStream | null> => {
      // Mint a fresh single-use streamId right before getUserMedia() so it never
      // expires while the user scans the QR code (and keeps the popup open while waiting).
      const firstIdRes = await requestFreshStreamId(expectedSeq);
      if (expectedSeq !== castSessionSeq || !firstIdRes) return null;
      if (!firstIdRes.streamId) {
        const errMsg = firstIdRes.error || 'Failed to obtain tab capture stream ID.';
        const details = firstIdRes.details || [
          'stage: getMediaStreamId',
          `error: ${errMsg}`,
          ...formatDiagLines(firstIdRes.diag),
        ].join('\n');
        throw makeDetailedError(errMsg, details);
      }

      let stream: MediaStream | null = null;
      let attempt1Err: unknown = null;
      try {
        stream = await openTabStreamWithConstraints(firstIdRes.streamId, false);
      } catch (err) {
        attempt1Err = err;
        // Single-use streamIds are consumed on the first getUserMedia attempt:
        // request a fresh streamId and retry once with minimal constraints.
        if (expectedSeq === castSessionSeq) {
          let retryIdRes: StreamIdReply | null = null;
          let retryIdErr: unknown = null;
          try {
            retryIdRes = await requestFreshStreamId(expectedSeq);
          } catch (e) {
            retryIdErr = e;
          }
          if (expectedSeq !== castSessionSeq) return null;
          if (retryIdRes && retryIdRes.streamId) {
            try {
              stream = await openTabStreamWithConstraints(retryIdRes.streamId, true);
            } catch (attempt2Err) {
              const primaryMsg = (attempt2Err instanceof Error && attempt2Err.message)
                || (attempt1Err instanceof Error && attempt1Err.message)
                || 'Error starting tab capture';
              const detailLines = [
                'stage: getUserMedia (tabCapture)',
                `attempt 1 (full constraints): ${formatErrLine(attempt1Err)}`,
                `attempt 2 (minimal constraints): ${formatErrLine(attempt2Err)}`,
                ...formatDiagLines(retryIdRes.diag || firstIdRes.diag),
              ];
              if (attempt2Err instanceof Error && attempt2Err.stack?.trim()) {
                detailLines.push(`stack:\n${attempt2Err.stack.trim()}`);
              }
              throw makeDetailedError(primaryMsg, detailLines.join('\n'));
            }
          } else {
            const primaryMsg = (attempt1Err instanceof Error && attempt1Err.message) || 'Error starting tab capture';
            const detailLines = [
              'stage: getUserMedia (tabCapture)',
              `attempt 1 (full constraints): ${formatErrLine(attempt1Err)}`,
              `retry getMediaStreamId failed: ${retryIdRes?.error || formatErrLine(retryIdErr)}`,
              ...formatDiagLines((retryIdRes && retryIdRes.diag) || firstIdRes.diag),
            ];
            if (retryIdRes?.details) detailLines.push(`retryDetails:\n${retryIdRes.details}`);
            throw makeDetailedError(primaryMsg, detailLines.join('\n'));
          }
        }
      }

      if (!stream || expectedSeq !== castSessionSeq) {
        if (stream) {
          for (const t of stream.getTracks()) {
            try { t.stop(); } catch { /* ignore */ }
          }
        }
        return null;
      }

      const track = stream.getVideoTracks()[0];
      if (!track) {
        for (const t of stream.getTracks()) {
          try { t.stop(); } catch { /* ignore */ }
        }
        const msg = 'Captured stream has no video track.';
        throw makeDetailedError(msg, [
          'stage: getVideoTracks',
          `error: ${msg}`,
          ...formatDiagLines(firstIdRes.diag),
        ].join('\n'));
      }
      activeStream = stream;
      activeTrack = track;
      track.onended = () => {
        if (expectedSeq === castSessionSeq) stopCast(true);
      };
      post({ type: 'cast-stream-live' });
      return stream;
    })();
    streamPromise = p;
    try {
      return await p;
    } finally {
      if (streamPromise === p) streamPromise = null;
    }
  }

  async function startCast(msg: Extract<BgToOffscreenMessage, { type: 'cast-start' }>): Promise<void> {
    stopCast(false);
    const seq = castSessionSeq;
    castTabId = typeof msg.tabId === 'number' ? msg.tabId : null;
    const appUrl = typeof msg.appUrl === 'string' && msg.appUrl ? msg.appUrl : LOCAL_APP_URL;
    if (msg.meta && typeof msg.meta === 'object') {
      activeMeta = { ...activeMeta, ...msg.meta };
    }
    if (castTabId === null) {
      post({
        type: 'cast-error',
        error: 'Missing target tab ID.',
        details: `stage: cast-start\nMissing target tab ID.\ntimestamp: ${new Date().toISOString()}`,
      });
      return;
    }

    try {
      let hostRef: CastHostController | null = null;
      const host = await createCastHost({
        appUrl,
        getStream: () => ensureStream(seq),
        getMeta: () => activeMeta,
        onRemoteInput: (event) => {
          post({ type: 'cast-input', event });
        },
        onRemoteNavigate: (action, url) => {
          post({ type: 'cast-navigate', action, ...(url ? { url } : {}) });
        },
        onRemoteSquare: (enabled, size, forceResync) => {
          post({
            type: 'cast-square',
            enabled,
            ...(typeof size === 'number' ? { size } : {}),
            ...(forceResync ? { forceResync: true } : {}),
          });
        },
        onDataChannelOpen: () => {
          post({ type: 'cast-dc-open' });
        },
        onStatusChange: (st) => {
          if (seq !== castSessionSeq || (hostRef && castHost !== hostRef)) return;
          post({
            type: 'cast-status',
            state: st.state,
            url: st.url,
            creds: st.creds,
            relays: st.relays,
            error: st.error,
            errorDetails: st.errorDetails || null,
          });
        },
      });
      hostRef = host;
      if (seq !== castSessionSeq) {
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
        errorDetails: st.errorDetails || null,
      });
    } catch (err) {
      if (seq === castSessionSeq) {
        stopCast(false);
        const message = err instanceof Error ? err.message : 'Failed to start WebRTC cast host.';
        const details = getErrorDetails(err)
          || `stage: createCastHost\n${formatErrLine(err)}\ntabId: ${castTabId ?? 'none'}\ntimestamp: ${new Date().toISOString()}`;
        post({
          type: 'cast-error',
          error: message,
          details,
        });
      }
    }
  }

  port.onMessage.addListener((raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as BgToOffscreenMessage;
    switch (msg.type) {
      case 'cast-start':
        void startCast(msg);
        break;
      case 'cast-stream-id': {
        const entry = pendingStreamIdReqs.get(msg.reqId);
        if (entry) {
          pendingStreamIdReqs.delete(msg.reqId);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
        break;
      }
      case 'cast-meta':
        if (msg.meta && typeof msg.meta === 'object') {
          activeMeta = { ...activeMeta, ...msg.meta };
          if (castHost) castHost.sendMeta(activeMeta);
        }
        break;
      case 'cast-input-focus':
        if (msg.focus && typeof msg.focus === 'object' && castHost) {
          castHost.sendInputFocus(msg.focus);
        }
        break;
      case 'cast-editable-rects':
        if (Array.isArray(msg.rects) && castHost) {
          castHost.sendEditableRects(msg.rects);
        }
        break;
      case 'cast-stop':
        stopCast(true);
        break;
      case 'cast-manual-offer':
        if (!castHost) {
          post({ type: 'cast-manual-offer-result', offer: null, error: 'Cast host not active.' });
          return;
        }
        void castHost.createManualOffer().then((offer) => {
          post({ type: 'cast-manual-offer-result', offer });
        }).catch((err: unknown) => {
          post({
            type: 'cast-manual-offer-result',
            offer: null,
            error: err instanceof Error ? err.message : String(err),
            details: getErrorDetails(err) || formatErrLine(err),
          });
        });
        break;
      case 'cast-manual-answer':
        if (!castHost || typeof msg.answer !== 'string') {
          post({ type: 'cast-manual-answer-result', ok: false });
          return;
        }
        void castHost.acceptManualAnswer(msg.answer).then((ok) => {
          post({ type: 'cast-manual-answer-result', ok });
        }).catch(() => {
          post({ type: 'cast-manual-answer-result', ok: false });
        });
        break;
    }
  });

  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    stopCast(false);
  });
})();
