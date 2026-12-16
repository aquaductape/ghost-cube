// Ghost Cube Live Tab Bridge — SolidJS 2.0 extension action popup.
// Compiled into `extension/popup.js` via `npm run build:extension`.

import { Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { buildCastUrl } from '../cast/cast-crypto';
import { encodeQrSvg } from '../cast/qr-svg';
import {
  DEFAULT_LAN_APP_URL,
  LIVE_APP_URL,
  LOCAL_APP_URL,
  PORT_POPUP,
} from './protocol';
import type {
  BgToPopupMessage,
  ClientToBgMessage,
  ExtensionCastState,
  ExtensionStatePayload,
} from './protocol';

type AppUrlPreset = 'live' | 'local' | 'lan' | 'custom';

interface LocalErrorInfo {
  readonly summary: string;
  readonly details: string;
}

const DEFAULT_CAST: ExtensionCastState = {
  active: false,
  tabId: null,
  appUrl: LIVE_APP_URL,
  state: 'idle',
  creds: null,
  url: null,
  relays: 0,
  error: null,
  errorDetails: null,
};

function normalizeAppUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

function isHttpUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function formatLanOptionLabel(url: string): string {
  try {
    const u = new URL(url);
    return `LAN (${u.host})`;
  } catch {
    return 'LAN (192.168.1.195:5173)';
  }
}

export const PopupApp: VoidComponent = () => {
  const [activeTab, setActiveTab] = createSignal<chrome.tabs.Tab | null>(null);
  const [tabLoaded, setTabLoaded] = createSignal(false);
  const [state, setState] = createSignal<ExtensionStatePayload | null>(null);
  const [lanUrl, setLanUrl] = createSignal(DEFAULT_LAN_APP_URL);
  const [appUrl, setAppUrl] = createSignal(LIVE_APP_URL);
  const [appUrlInput, setAppUrlInput] = createSignal(LIVE_APP_URL);
  const [customPresetActive, setCustomPresetActive] = createSignal(false);
  const [localCastErr, setLocalCastErr] = createSignal<LocalErrorInfo | null>(null);

  const [copyLinkDone, setCopyLinkDone] = createSignal(false);
  const [copyCastErrDone, setCopyCastErrDone] = createSignal(false);
  const [copyBridgeErrDone, setCopyBridgeErrDone] = createSignal(false);

  const [manualOffer, setManualOffer] = createSignal<string | null>(null);
  const [manualOfferBusy, setManualOfferBusy] = createSignal(false);
  const [manualAnswer, setManualAnswer] = createSignal('');
  const [manualPairBusy, setManualPairBusy] = createSignal(false);

  let port: chrome.runtime.Port | null = null;
  let presetSelectEl: HTMLSelectElement | undefined;
  let appUrlInputEl: HTMLInputElement | undefined;
  let copyLinkTimer: ReturnType<typeof setTimeout> | null = null;
  let copyCastErrTimer: ReturnType<typeof setTimeout> | null = null;
  let copyBridgeErrTimer: ReturnType<typeof setTimeout> | null = null;

  const post = (msg: ClientToBgMessage): void => {
    if (!port) return;
    try {
      port.postMessage(msg);
    } catch { /* service worker restarting */ }
  };

  onSettled(() => {
    const p = chrome.runtime.connect({ name: PORT_POPUP });
    port = p;
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === p) port = null;
    });

    p.onMessage.addListener((raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as BgToPopupMessage;
      switch (msg.type) {
        case 'state': {
          setState(msg);
          if (msg.cast?.appUrl && document.activeElement !== appUrlInputEl) {
            setAppUrl(msg.cast.appUrl);
            setAppUrlInput(msg.cast.appUrl);
            setCustomPresetActive(false);
          }
          if (msg.cast?.error) {
            setLocalCastErr(null);
          }
          break;
        }
        case 'cast-request-popup-stream-id': {
          // On-demand fallback when background worker requests a fresh streamId while popup is open.
          const currentTab = activeTab();
          const tabId = typeof msg.tabId === 'number' ? msg.tabId : (currentTab?.id ?? null);
          if (typeof tabId !== 'number') {
            post({
              type: 'cast-popup-stream-id-result',
              reqId: msg.reqId,
              streamId: null,
              error: 'No active tab in popup.',
            });
            return;
          }
          try {
            chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
              const err = chrome.runtime.lastError;
              post({
                type: 'cast-popup-stream-id-result',
                reqId: msg.reqId,
                streamId: err ? null : (id || null),
                error: err ? (err.message ?? 'Unknown tab capture error') : (!id ? 'Empty stream ID from popup.' : null),
              });
            });
          } catch (err) {
            post({
              type: 'cast-popup-stream-id-result',
              reqId: msg.reqId,
              streamId: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        }
        case 'cast-manual-offer-result': {
          setManualOfferBusy(false);
          if (msg.offer) {
            setManualOffer(msg.offer);
            void navigator.clipboard.writeText(msg.offer).catch(() => {});
          } else if (msg.error) {
            setLocalCastErr({ summary: msg.error, details: msg.details || msg.error });
          }
          break;
        }
        case 'cast-manual-answer-result': {
          setManualPairBusy(false);
          if (msg.ok) {
            setManualAnswer('');
            setLocalCastErr(null);
          } else {
            setLocalCastErr({ summary: 'Invalid answer code.', details: 'Invalid answer code.' });
          }
          break;
        }
      }
    });

    post({ type: 'get-state' });

    void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      setActiveTab(tab || null);
      setTabLoaded(true);
    }).catch(() => {
      setActiveTab(null);
      setTabLoaded(true);
    });

    // Refresh LAN preset host dynamically if a local Vite dev server is running.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const probeTimer = controller ? setTimeout(() => controller.abort(), 400) : null;
    void fetch('http://localhost:5173/__cast-signal/status', {
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { lanIp?: unknown } | null) => {
        if (data && typeof data.lanIp === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(data.lanIp)) {
          setLanUrl(`http://${data.lanIp}:5173/`);
        }
      })
      .catch(() => { /* fallback to DEFAULT_LAN_APP_URL */ })
      .finally(() => {
        if (probeTimer !== null) clearTimeout(probeTimer);
      });

    return () => {
      if (probeTimer !== null) clearTimeout(probeTimer);
      controller?.abort();
      if (copyLinkTimer !== null) clearTimeout(copyLinkTimer);
      if (copyCastErrTimer !== null) clearTimeout(copyCastErrTimer);
      if (copyBridgeErrTimer !== null) clearTimeout(copyBridgeErrTimer);
      if (port === p) port = null;
      try { p.disconnect(); } catch { /* ignore */ }
    };
  });

  const cast = createMemo<ExtensionCastState>(() => state()?.cast ?? DEFAULT_CAST);

  const capturableActiveTab = createMemo(() => {
    const tab = activeTab();
    return Boolean(tab && typeof tab.id === 'number' && isHttpUrl(tab.url));
  });

  const selectedPreset = createMemo<AppUrlPreset>(() => {
    if (customPresetActive()) return 'custom';
    const norm = normalizeAppUrl(appUrl()) || appUrl();
    if (norm === LIVE_APP_URL) return 'live';
    if (norm === LOCAL_APP_URL) return 'local';
    if (norm === lanUrl()) return 'lan';
    return 'custom';
  });

  createEffect(
    () => selectedPreset(),
    (val) => {
      if (presetSelectEl && presetSelectEl.value !== val) {
        presetSelectEl.value = val;
      }
    },
  );

  const headerBadge = createMemo(() => {
    const st = state();
    const c = cast();
    if (c.active) {
      return {
        dotClass: c.state === 'connected' ? 'dot on' : c.state === 'error' ? 'dot err' : 'dot wait',
        text: c.state === 'connected'
          ? 'Casting · P2P'
          : c.state === 'error'
            ? 'Cast error'
            : c.state === 'connecting'
              ? 'Connecting…'
              : 'Cast waiting',
      };
    }
    if (c.state === 'error' && c.error) {
      return { dotClass: 'dot err', text: 'Cast error' };
    }
    const streaming = Boolean(st?.streamingActive);
    return {
      dotClass: streaming ? 'dot on' : 'dot',
      text: streaming
        ? (st?.cdpAttached ? 'Live · CDP' : 'Live')
        : st?.boundTab
          ? 'Bound'
          : 'Idle',
    };
  });

  const castStatusDisplay = createMemo(() => {
    const c = cast();
    const dotClass = c.state === 'connected' ? 'dot on' : c.state === 'error' ? 'dot err' : 'dot wait';
    if (c.state === 'connected') return { dotClass, text: 'Phone connected · P2P WebRTC' };
    if (c.state === 'connecting') return { dotClass, text: 'Connecting to phone…' };
    if (c.state === 'error') return { dotClass, text: 'Cast failed — expand error below' };
    if (c.relays > 0) {
      return { dotClass, text: `Waiting for scan · ${c.relays} relay${c.relays === 1 ? '' : 's'}` };
    }
    return { dotClass, text: 'Opening signaling relays…' };
  });

  const activeShareUrl = createMemo<string | null>(() => {
    const c = cast();
    if (!c.active || !c.creds) return null;
    const base = normalizeAppUrl(appUrl()) || c.appUrl || LIVE_APP_URL;
    return buildCastUrl(base, c.creds);
  });

  const qrState = createMemo<{
    readonly svg: { readonly viewSize: number; readonly path: string } | null;
    readonly fallbackText: string;
  }>(() => {
    const url = activeShareUrl();
    if (!url) return { svg: null, fallbackText: 'Preparing QR…' };
    try {
      const { viewSize, path } = encodeQrSvg(url);
      return { svg: { viewSize, path }, fallbackText: '' };
    } catch {
      return { svg: null, fallbackText: 'QR URL too long' };
    }
  });

  const effectiveCastError = createMemo<LocalErrorInfo | null>(() => {
    const c = cast();
    if (c.error) {
      const summary = String(c.error).trim();
      const details = String(c.errorDetails || c.error).trim();
      return { summary, details };
    }
    const local = localCastErr();
    if (local) {
      return { summary: local.summary.trim(), details: local.details.trim() };
    }
    return null;
  });

  const effectiveBridgeError = createMemo<string | null>(() => {
    const err = state()?.lastError;
    return err ? String(err).trim() : null;
  });

  const isCdp = createMemo(() => (state()?.inputMode ?? 'cdp') === 'cdp');

  const applyAppUrl = (raw: string): void => {
    const norm = normalizeAppUrl(raw);
    if (!norm) return;
    setCustomPresetActive(false);
    setAppUrl(norm);
    setAppUrlInput(norm);
    post({ type: 'cast-set-app-url', appUrl: norm });
  };

  const startCastForTab = (tabId: number): void => {
    setLocalCastErr(null);
    const resolvedUrl = normalizeAppUrl(appUrlInput()) || appUrl() || LIVE_APP_URL;
    // Do NOT mint tabCapture streamId prematurely here — background.ts mints a fresh
    // single-use streamId right when the phone scans the QR code and requests the stream,
    // so the ID never expires while scanning and the popup never closes early.
    post({
      type: 'cast-start',
      tabId,
      appUrl: resolvedUrl,
    });
  };

  const handlePresetChange = (val: string): void => {
    if (val === 'live') {
      applyAppUrl(LIVE_APP_URL);
    } else if (val === 'local') {
      applyAppUrl(LOCAL_APP_URL);
    } else if (val === 'lan') {
      applyAppUrl(lanUrl());
    } else if (val === 'custom') {
      setCustomPresetActive(true);
      appUrlInputEl?.focus();
      appUrlInputEl?.select();
    }
  };

  const handleStartCast = (): void => {
    const tab = activeTab();
    if (!tab || typeof tab.id !== 'number') return;
    startCastForTab(tab.id);
  };

  const handleRetryCast = (): void => {
    const tab = activeTab();
    const targetId = tab && typeof tab.id === 'number' && isHttpUrl(tab.url)
      ? tab.id
      : cast().tabId;
    if (typeof targetId === 'number') {
      startCastForTab(targetId);
    } else {
      const msg = 'Open an HTTP/HTTPS tab to retry casting.';
      setLocalCastErr({ summary: msg, details: msg });
    }
  };

  const handleToggleSquare = (): void => {
    const st = state();
    const enabled = Boolean(st?.squareViewport);
    const applied = Boolean(st?.squareViewportApplied);
    if (enabled && !applied) {
      post({ type: 'set-viewport', square: true, forceResync: true });
    } else {
      post({ type: 'set-viewport', square: !enabled });
    }
  };

  const handleCopyShareLink = async (): Promise<void> => {
    const url = activeShareUrl();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopyLinkDone(true);
      if (copyLinkTimer !== null) clearTimeout(copyLinkTimer);
      copyLinkTimer = setTimeout(() => setCopyLinkDone(false), 1500);
    } catch { /* ignore */ }
  };

  const handleCopyCastError = async (): Promise<void> => {
    const err = effectiveCastError();
    if (!err?.details) return;
    try {
      await navigator.clipboard.writeText(err.details);
      setCopyCastErrDone(true);
      if (copyCastErrTimer !== null) clearTimeout(copyCastErrTimer);
      copyCastErrTimer = setTimeout(() => setCopyCastErrDone(false), 1500);
    } catch { /* ignore */ }
  };

  const handleCopyBridgeError = async (): Promise<void> => {
    const err = effectiveBridgeError();
    if (!err) return;
    try {
      await navigator.clipboard.writeText(err);
      setCopyBridgeErrDone(true);
      if (copyBridgeErrTimer !== null) clearTimeout(copyBridgeErrTimer);
      copyBridgeErrTimer = setTimeout(() => setCopyBridgeErrDone(false), 1500);
    } catch { /* ignore */ }
  };

  const handleStopCast = (): void => {
    setLocalCastErr(null);
    setManualOffer(null);
    post({ type: 'cast-stop' });
  };

  const handleGenerateManualOffer = (): void => {
    setManualOfferBusy(true);
    setLocalCastErr(null);
    post({ type: 'cast-manual-offer' });
  };

  const handleApplyManualAnswer = (): void => {
    const answer = manualAnswer().trim();
    if (!answer) return;
    setManualPairBusy(true);
    post({ type: 'cast-manual-answer', answer });
  };

  const handleBindCurrent = (): void => {
    const tab = activeTab();
    if (!tab || typeof tab.id !== 'number') return;
    post({ type: 'bind-tab', tabId: tab.id });
  };

  return (
    <>
      <div class="head">
        <span class="title">Ghost Cube Bridge</span>
        <span class="badge">
          <span id="status-dot" class={headerBadge().dotClass} />
          <span id="status-text">{headerBadge().text}</span>
        </span>
      </div>

      <div class="card">
        <div class="label">Cast to Phone (1-Way QR)</div>

        <Show
          when={cast().active}
          fallback={(
            <div id="cast-idle-view">
              <div id="active-tab-title" class="tab-name">
                {!tabLoaded()
                  ? 'Loading active tab…'
                  : activeTab()
                    ? (activeTab()?.title || activeTab()?.url || 'Current tab')
                    : 'No active tab'}
              </div>
              <div id="active-tab-url" class="tab-url">
                {!tabLoaded()
                  ? ''
                  : activeTab()
                    ? (capturableActiveTab() ? (activeTab()?.url || '') : 'Open an HTTP/HTTPS tab to cast')
                    : 'Open an HTTP/HTTPS website tab to cast'}
              </div>
              <div class="row">
                <button
                  id="cast-start-btn"
                  class="primary"
                  type="button"
                  disabled={!capturableActiveTab()}
                  onClick={handleStartCast}
                >
                  Cast this tab to phone
                </button>
              </div>
            </div>
          )}
        >
          <div id="cast-active-view">
            <div class="cast-status">
              <span id="cast-dot" class={castStatusDisplay().dotClass} />
              <span id="cast-status-text">{castStatusDisplay().text}</span>
            </div>
            <div id="cast-qr-wrap" class="qr-wrap">
              <Show
                when={qrState().svg}
                fallback={<span>{qrState().fallbackText}</span>}
              >
                {(q) => (
                  <svg
                    id="popup-cast-qr-svg"
                    viewBox={`0 0 ${q().viewSize} ${q().viewSize}`}
                    width="180"
                    height="180"
                    shape-rendering="crispEdges"
                    role="img"
                    aria-label="QR code to cast tab to mobile browser"
                  >
                    <rect width={q().viewSize} height={q().viewSize} fill="#ffffff" />
                    <path d={q().path} fill="#000000" />
                  </svg>
                )}
              </Show>
            </div>
            <div class="row">
              <button
                id="cast-square-btn"
                type="button"
                class={state()?.squareViewport ? 'active' : ''}
                title="Resize tab to 900×900 square via CDP"
                onClick={handleToggleSquare}
              >
                Square 1:1
              </button>
              <button
                id="cast-copy-btn"
                type="button"
                class={copyLinkDone() ? 'good' : ''}
                disabled={!cast().creds}
                onClick={() => void handleCopyShareLink()}
              >
                {copyLinkDone() ? 'Copied!' : 'Copy link'}
              </button>
              <button
                id="cast-stop-btn"
                class="danger"
                type="button"
                onClick={handleStopCast}
              >
                Stop
              </button>
            </div>
          </div>
        </Show>

        <select
          id="cast-app-preset"
          ref={(el) => { presetSelectEl = el; }}
          class="preset-select"
          aria-label="Ghost Cube app URL preset"
          value={selectedPreset()}
          onChange={(e) => handlePresetChange(e.currentTarget.value)}
        >
          <option value="live">Live (GitHub Pages)</option>
          <option value="local">Local (localhost:5173)</option>
          <option value="lan" id="preset-lan-opt">{formatLanOptionLabel(lanUrl())}</option>
          <option value="custom">Custom URL</option>
        </select>

        <input
          id="cast-app-url"
          ref={(el) => { appUrlInputEl = el; }}
          class="url-input"
          type="text"
          spellcheck={false}
          placeholder={LIVE_APP_URL}
          aria-label="Ghost Cube App URL for QR code"
          value={appUrlInput()}
          onInput={(e) => setAppUrlInput(e.currentTarget.value)}
          onChange={(e) => applyAppUrl(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') applyAppUrl(e.currentTarget.value);
          }}
        />

        <Show when={effectiveCastError()}>
          {(err) => (
            <details id="cast-err-details" class="err-dropdown">
              <summary>
                <span id="cast-err-summary" class="err-summary-text">Error: {err().summary}</span>
              </summary>
              <pre id="cast-err-msg" class="err-msg">{err().details}</pre>
              <div class="err-actions">
                <button
                  id="cast-err-copy"
                  type="button"
                  class={copyCastErrDone() ? 'good' : ''}
                  onClick={() => void handleCopyCastError()}
                >
                  {copyCastErrDone() ? 'Copied!' : 'Copy error'}
                </button>
                <button
                  id="cast-err-retry"
                  class="primary"
                  type="button"
                  onClick={handleRetryCast}
                >
                  Retry
                </button>
              </div>
            </details>
          )}
        </Show>

        <Show when={cast().active}>
          <details id="cast-manual-details">
            <summary>Offline manual pairing</summary>
            <div class="details-body">
              <button
                id="cast-manual-offer-btn"
                type="button"
                disabled={manualOfferBusy()}
                onClick={handleGenerateManualOffer}
              >
                Generate &amp; copy offer
              </button>
              <Show when={manualOffer()}>
                {(offer) => (
                  <textarea
                    id="cast-manual-offer"
                    rows={2}
                    readonly
                    value={offer()}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                )}
              </Show>
              <div class="row">
                <input
                  id="cast-manual-answer"
                  type="text"
                  placeholder="Paste phone answer code…"
                  value={manualAnswer()}
                  onInput={(e) => setManualAnswer(e.currentTarget.value)}
                />
                <button
                  id="cast-manual-pair-btn"
                  type="button"
                  style={{ flex: '0 0 auto' }}
                  disabled={manualPairBusy()}
                  onClick={handleApplyManualAnswer}
                >
                  Pair
                </button>
              </div>
            </div>
          </details>
        </Show>
      </div>

      <div class="card">
        <div class="label">Input Method</div>
        <div class="row">
          <button
            id="mode-cdp"
            type="button"
            class={isCdp() ? 'active' : ''}
            onClick={() => post({ type: 'set-mode', mode: 'cdp' })}
          >
            CDP (Native)
          </button>
          <button
            id="mode-dom"
            type="button"
            class={!isCdp() ? 'active' : ''}
            onClick={() => post({ type: 'set-mode', mode: 'dom' })}
          >
            DOM
          </button>
        </div>
        <div id="mode-hint" class="hint">
          {isCdp()
            ? 'CDP (isTrusted: true): native hover, scrolling, typing, maps, and Square 1:1 viewport.'
            : 'DOM replay: clicks & scrolling with no Chrome debugging banner.'}
        </div>

        <Show when={effectiveBridgeError()}>
          {(err) => (
            <details id="err-details" class="err-dropdown">
              <summary>
                <span id="err-summary" class="err-summary-text">Error: {err()}</span>
              </summary>
              <pre id="err-msg" class="err-msg">{err()}</pre>
              <div class="err-actions">
                <button
                  id="err-copy"
                  type="button"
                  class={copyBridgeErrDone() ? 'good' : ''}
                  onClick={() => void handleCopyBridgeError()}
                >
                  {copyBridgeErrDone() ? 'Copied!' : 'Copy error'}
                </button>
              </div>
            </details>
          )}
        </Show>

        <details class="section-sep">
          <summary>Desktop tab binding</summary>
          <div class="details-body">
            <div id="bound-title" class="tab-name">
              {state()?.boundTab ? (state()?.boundTab?.title || state()?.boundTab?.url) : 'No tab bound'}
            </div>
            <div id="bound-url" class="tab-url">
              {state()?.boundTab
                ? state()?.boundTab?.url
                : 'Click "Bind this tab" on any HTTP/HTTPS tab'}
            </div>
            <div class="row">
              <button
                id="bind-current"
                class="primary"
                type="button"
                disabled={!capturableActiveTab()}
                onClick={handleBindCurrent}
              >
                Bind this tab
              </button>
              <button
                id="unbind"
                class="danger"
                type="button"
                disabled={!state()?.boundTab}
                onClick={() => post({ type: 'unbind-tab' })}
              >
                Unbind
              </button>
            </div>
          </div>
        </details>
      </div>
    </>
  );
};
