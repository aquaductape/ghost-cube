// Lightweight WebSocket client for Ghost Cube's local headless Chromium
// remote-browser server (`scripts/remote-browser-server.mjs`) and the companion
// Android background WebView bridge (`android-bridge/` on 127.0.0.1:17420).
// - Auto-discovers the Android loopback bridge on Android browsers, same-origin
//   `/__remote-browser` (Vite dev server / LAN / Tailscale), or an explicit
//   `?remote=ws://host:5174/__remote-browser` override.
// - Decodes binary JPEG screencast frames off the main thread via `createImageBitmap`
//   with latest-frame drop-stale backpressure so mobile GPUs never queue lag.

import type { LiveTabEditableRect, LiveTabInputEvent } from './live-tab-bridge';

export const ANDROID_BRIDGE_PORT = 17420;
export const ANDROID_BRIDGE_ORIGIN = `http://127.0.0.1:${ANDROID_BRIDGE_PORT}`;
export const ANDROID_BRIDGE_STATUS_URL = `${ANDROID_BRIDGE_ORIGIN}/__remote-browser/status`;
export const ANDROID_BRIDGE_DEEP_LINK_START = 'ghostcube-bridge://start';
export const ANDROID_BRIDGE_DEEP_LINK_SIGNIN = 'ghostcube-bridge://signin';
export const ANDROID_BRIDGE_DEEP_LINK_CAST = 'ghostcube-bridge://cast';

export type RemoteBrowserBackend = 'android-webview' | 'remote-browser';

export interface DiscoveredRemoteBrowser {
  readonly wsUrl: string;
  readonly backend: RemoteBrowserBackend;
  readonly castHost: boolean;
}

export type AndroidBridgeCastState = 'idle' | 'waiting' | 'connecting' | 'connected' | 'error';

export interface AndroidBridgeCastStatus {
  readonly state: AndroidBridgeCastState;
  readonly url: string | null;
  readonly relays: number;
  readonly error: string | null;
  readonly errorDetails: string | null;
}

export function isAndroidBrowser(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');
}

export type RemoteBrowserInputEvent =
  | LiveTabInputEvent
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'blur' };

export interface RemoteEditableFocus {
  readonly editable: boolean;
  readonly inputType: string;
  readonly inputMode: string;
  readonly enterKeyHint: string;
  readonly multiline: boolean;
  readonly seq: number;
  readonly rect?: {
    readonly u0: number;
    readonly v0: number;
    readonly u1: number;
    readonly v1: number;
  } | null;
}

export interface RemoteBrowserState {
  readonly connected: boolean;
  readonly streaming: boolean;
  readonly url: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly squareViewport: boolean;
  readonly squareSize: number;
  readonly error: string | null;
}

export interface RemoteBrowserSession {
  start(url?: string, options?: { square?: boolean; size?: number }): Promise<boolean>;
  navigate(action: 'back' | 'forward' | 'reload' | 'goto', url?: string): void;
  setSquareViewport(enabled: boolean, size?: number, forceResync?: boolean): void;
  pause(): void;
  resume(): void;
  sendInput(event: RemoteBrowserInputEvent): void;
  stop(): void;
  getState(): RemoteBrowserState;
}

const DEFAULT_STATE: Readonly<RemoteBrowserState> = {
  connected: false,
  streaming: false,
  url: '',
  title: 'Remote tab',
  width: 0,
  height: 0,
  squareViewport: true,
  squareSize: 900,
  error: null,
};

function parseExplicitRemoteWsUrl(): string | null {
  if (typeof location === 'undefined') return null;
  try {
    const raw = new URLSearchParams(location.search).get('remote')?.trim();
    if (!raw) return null;
    if (/^wss?:\/\//i.test(raw)) return raw;
    if (/^https?:\/\//i.test(raw)) {
      const u = new URL(raw);
      const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      const path = u.pathname && u.pathname !== '/' ? u.pathname : '/__remote-browser';
      return `${proto}//${u.host}${path}`;
    }
    return null;
  } catch {
    return null;
  }
}

async function probeRemoteStatus(
  statusUrl: string,
  wsOrigin: string,
  timeoutMs: number,
): Promise<DiscoveredRemoteBrowser | null> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : 0;
  try {
    const res = await fetch(statusUrl, {
      cache: 'no-store',
      credentials: 'omit',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return null;
    const data = await res.json() as {
      ok?: boolean;
      wsPath?: string;
      wsUrl?: string;
      backend?: string;
      capabilities?: { castHost?: boolean };
    };
    if (!data?.ok) return null;
    const explicitWsUrl = typeof data.wsUrl === 'string' && /^wss?:\/\//i.test(data.wsUrl)
      ? data.wsUrl
      : null;
    const wsPath = typeof data.wsPath === 'string' && data.wsPath.startsWith('/')
      ? data.wsPath
      : '/__remote-browser';
    const backend: RemoteBrowserBackend = data.backend === 'android-webview'
      ? 'android-webview'
      : 'remote-browser';
    return {
      wsUrl: explicitWsUrl ?? `${wsOrigin}${wsPath}`,
      backend,
      castHost: Boolean(data.capabilities?.castHost),
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Probe whether the companion Android loopback bridge (`127.0.0.1:17420`) or a
 * local/remote headless browser server is reachable.
 */
export async function discoverRemoteBrowser(): Promise<DiscoveredRemoteBrowser | null> {
  const explicit = parseExplicitRemoteWsUrl();
  if (explicit) {
    return { wsUrl: explicit, backend: 'remote-browser', castHost: false };
  }
  if (typeof location === 'undefined' || (location.protocol !== 'http:' && location.protocol !== 'https:')) {
    return null;
  }

  // On Android browsers, prefer the on-device companion bridge on loopback so both
  // GitHub Pages (HTTPS) and localhost dev sessions stream natively without a desktop host.
  if (isAndroidBrowser()) {
    const androidBridge = await probeRemoteStatus(
      ANDROID_BRIDGE_STATUS_URL,
      `ws://127.0.0.1:${ANDROID_BRIDGE_PORT}`,
      500,
    );
    if (androidBridge) return androidBridge;
  }

  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return probeRemoteStatus(
    '/__remote-browser/status',
    `${wsProto}//${location.host}`,
    1500,
  );
}

/**
 * Probe whether a local/remote browser bridge is reachable.
 * Returns the WebSocket URL to connect to, or `null` when unavailable.
 */
export async function discoverRemoteBrowserWsUrl(): Promise<string | null> {
  const discovered = await discoverRemoteBrowser();
  return discovered ? discovered.wsUrl : null;
}

function parseAndroidBridgeCastStatus(raw: unknown): AndroidBridgeCastStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawState = typeof obj.state === 'string' ? obj.state : 'idle';
  const state: AndroidBridgeCastState = (
    rawState === 'waiting'
    || rawState === 'connecting'
    || rawState === 'connected'
    || rawState === 'error'
  ) ? rawState : 'idle';
  const url = typeof obj.url === 'string' && obj.url ? obj.url : null;
  const relays = typeof obj.relays === 'number' && Number.isFinite(obj.relays) ? obj.relays : 0;
  const error = typeof obj.error === 'string' && obj.error ? obj.error : null;
  const errorDetails = typeof obj.errorDetails === 'string' && obj.errorDetails ? obj.errorDetails : error;
  return { state, url, relays, error, errorDetails };
}

async function fetchBridgeJson(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; timeoutMs?: number } = {},
): Promise<Record<string, unknown> | null> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? 8000;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : 0;
  try {
    const res = await fetch(`${ANDROID_BRIDGE_ORIGIN}${path}`, {
      method,
      cache: 'no-store',
      credentials: 'omit',
      ...(options.body ? {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options.body),
      } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchAndroidBridgeCastStatus(): Promise<AndroidBridgeCastStatus | null> {
  const data = await fetchBridgeJson('/__remote-browser/cast/status', { timeoutMs: 2000 });
  return parseAndroidBridgeCastStatus(data);
}

export async function startAndroidBridgeCast(appUrl?: string): Promise<AndroidBridgeCastStatus | null> {
  const data = await fetchBridgeJson('/__remote-browser/cast/start', {
    method: 'POST',
    body: appUrl ? { appUrl } : {},
    timeoutMs: 12_000,
  });
  return parseAndroidBridgeCastStatus(data);
}

export async function stopAndroidBridgeCast(): Promise<boolean> {
  const data = await fetchBridgeJson('/__remote-browser/cast/stop', {
    method: 'POST',
    timeoutMs: 3000,
  });
  return Boolean(data?.ok);
}

export async function createAndroidBridgeManualOffer(appUrl?: string): Promise<string | null> {
  const data = await fetchBridgeJson('/__remote-browser/cast/manual-offer', {
    method: 'POST',
    body: appUrl ? { appUrl } : {},
    timeoutMs: 15_000,
  });
  return typeof data?.offer === 'string' && data.offer ? data.offer : null;
}

export async function acceptAndroidBridgeManualAnswer(answer: string): Promise<boolean> {
  const data = await fetchBridgeJson('/__remote-browser/cast/manual-answer', {
    method: 'POST',
    body: { answer },
    timeoutMs: 8000,
  });
  return Boolean(data?.ok);
}

function sniffImageMime(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return 'image/png';
  }
  if (
    b.length >= 12
    && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return 'image/webp';
  }
  return 'image/jpeg';
}

export function createRemoteBrowserSession(
  wsUrl: string,
  callbacks: {
    onFrame: (bitmap: ImageBitmap) => void;
    onState: (state: RemoteBrowserState) => void;
    onInputFocus?: (focus: RemoteEditableFocus) => void;
    onEditableRects?: (rects: readonly LiveTabEditableRect[]) => void;
    onClose: (reason?: string) => void;
  },
): RemoteBrowserSession {
  let ws: WebSocket | null = null;
  let state: RemoteBrowserState = { ...DEFAULT_STATE };
  let closed = false;
  let decoding = false;
  let queuedBuf: ArrayBuffer | null = null;

  const emitState = (patch: Partial<RemoteBrowserState>): void => {
    state = { ...state, ...patch };
    callbacks.onState(state);
  };

  const sendJson = (payload: Record<string, unknown>): void => {
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch { /* ignore */ }
  };

  const decodeNext = (): void => {
    if (closed || decoding || !queuedBuf) return;
    const buf = queuedBuf;
    queuedBuf = null;
    decoding = true;
    const blob = new Blob([buf], { type: sniffImageMime(buf) });
    createImageBitmap(blob).then(
      (bitmap) => {
        decoding = false;
        if (closed) {
          bitmap.close();
          return;
        }
        callbacks.onFrame(bitmap);
        if (queuedBuf) decodeNext();
      },
      () => {
        decoding = false;
        if (queuedBuf) decodeNext();
      },
    );
  };

  const stop = (): void => {
    if (closed) return;
    closed = true;
    queuedBuf = null;
    callbacks.onInputFocus?.({
      editable: false,
      inputType: '',
      inputMode: '',
      enterKeyHint: '',
      multiline: false,
      seq: 0,
    });
    const cur = ws;
    ws = null;
    if (cur) {
      if (cur.readyState === WebSocket.OPEN) {
        try { cur.send(JSON.stringify({ type: 'stop' })); } catch { /* ignore */ }
      }
      try { cur.close(); } catch { /* ignore */ }
    }
  };

  const start = async (
    url?: string,
    options?: { square?: boolean; size?: number },
  ): Promise<boolean> => {
    if (closed) return false;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      let socket: WebSocket;
      try {
        socket = new WebSocket(wsUrl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to connect to remote browser.';
        emitState({ error: msg, connected: false, streaming: false });
        finish(false);
        return;
      }
      socket.binaryType = 'arraybuffer';
      ws = socket;

      const openTimeout = window.setTimeout(() => {
        if (!settled) {
          emitState({ error: 'Timed out connecting to local remote browser server.', connected: false });
          stop();
          finish(false);
        }
      }, 10_000);

      socket.addEventListener('open', () => {
        clearTimeout(openTimeout);
        if (closed || ws !== socket) {
          finish(false);
          return;
        }
        emitState({ connected: true, error: null });
        const dpr = typeof window !== 'undefined'
          ? Math.min(2, Math.max(1, window.devicePixelRatio || 1))
          : 1;
        sendJson({
          type: 'start',
          dpr,
          ...(url ? { url } : {}),
          ...(typeof options?.square === 'boolean' ? { square: options.square } : {}),
          ...(typeof options?.size === 'number' ? { size: options.size } : {}),
        });
        finish(true);
      });

      socket.addEventListener('message', (event) => {
        if (closed || ws !== socket) return;
        if (event.data instanceof ArrayBuffer) {
          queuedBuf = event.data;
          decodeNext();
          return;
        }
        if (typeof event.data === 'string') {
          try {
            const msg = JSON.parse(event.data) as Record<string, unknown>;
            if (msg.type === 'state') {
              emitState({
                connected: true,
                streaming: Boolean(msg.streaming),
                url: typeof msg.url === 'string' ? msg.url : state.url,
                title: typeof msg.title === 'string' && msg.title ? msg.title : state.title,
                width: typeof msg.width === 'number' ? msg.width : state.width,
                height: typeof msg.height === 'number' ? msg.height : state.height,
                squareViewport: typeof msg.squareViewport === 'boolean' ? msg.squareViewport : state.squareViewport,
                squareSize: typeof msg.squareSize === 'number' && msg.squareSize > 0 ? msg.squareSize : state.squareSize,
                error: typeof msg.error === 'string' && msg.error ? msg.error : null,
              });
            } else if (msg.type === 'input-focus') {
              const rawRect = msg.rect && typeof msg.rect === 'object'
                ? (msg.rect as Record<string, unknown>)
                : null;
              const rect = rawRect
                && typeof rawRect.u0 === 'number'
                && typeof rawRect.v0 === 'number'
                && typeof rawRect.u1 === 'number'
                && typeof rawRect.v1 === 'number'
                ? { u0: rawRect.u0, v0: rawRect.v0, u1: rawRect.u1, v1: rawRect.v1 }
                : null;
              callbacks.onInputFocus?.({
                editable: Boolean(msg.editable),
                inputType: typeof msg.inputType === 'string' ? msg.inputType : '',
                inputMode: typeof msg.inputMode === 'string' ? msg.inputMode : '',
                enterKeyHint: typeof msg.enterKeyHint === 'string' ? msg.enterKeyHint : '',
                multiline: Boolean(msg.multiline),
                seq: typeof msg.seq === 'number' ? msg.seq : 0,
                rect,
              });
            } else if (msg.type === 'editable-rects' && Array.isArray(msg.rects)) {
              const rects: LiveTabEditableRect[] = [];
              for (const item of msg.rects) {
                if (!item || typeof item !== 'object') continue;
                const r = item as Record<string, unknown>;
                if (
                  typeof r.u0 === 'number'
                  && typeof r.v0 === 'number'
                  && typeof r.u1 === 'number'
                  && typeof r.v1 === 'number'
                ) {
                  rects.push({
                    u0: r.u0,
                    v0: r.v0,
                    u1: r.u1,
                    v1: r.v1,
                    inputType: typeof r.inputType === 'string' ? r.inputType : 'text',
                    inputMode: typeof r.inputMode === 'string' ? r.inputMode : '',
                    enterKeyHint: typeof r.enterKeyHint === 'string' ? r.enterKeyHint : '',
                    multiline: Boolean(r.multiline),
                  });
                }
              }
              callbacks.onEditableRects?.(rects);
            }
          } catch { /* ignore */ }
        }
      });

      socket.addEventListener('error', () => {
        clearTimeout(openTimeout);
        if (!settled) {
          emitState({ error: 'Could not reach local remote browser server.', connected: false });
          finish(false);
        }
      });

      socket.addEventListener('close', () => {
        clearTimeout(openTimeout);
        if (!settled) finish(false);
        if (!closed) {
          closed = true;
          queuedBuf = null;
          ws = null;
          callbacks.onInputFocus?.({
            editable: false,
            inputType: '',
            inputMode: '',
            enterKeyHint: '',
            multiline: false,
            seq: 0,
          });
          callbacks.onClose(state.error ?? undefined);
        }
      });
    });
  };

  return {
    start,
    navigate(action, url) {
      sendJson({ type: 'navigate', action, ...(url ? { url } : {}) });
    },
    setSquareViewport(enabled, size, forceResync) {
      sendJson({
        type: 'set-viewport',
        square: enabled,
        ...(typeof size === 'number' && Number.isFinite(size) ? { size } : {}),
        ...(forceResync ? { forceResync: true } : {}),
      });
    },
    pause() {
      sendJson({ type: 'pause' });
    },
    resume() {
      sendJson({ type: 'resume' });
    },
    sendInput(event) {
      sendJson({ type: 'input', ...event });
    },
    stop,
    getState: () => state,
  };
}
