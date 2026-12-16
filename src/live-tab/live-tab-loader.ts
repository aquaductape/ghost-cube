// Lightweight types, URL/feature-detection helpers, and lazy facade for the
// live browser tab / remote headless Chromium sticker runtime.
// Keeps `live-tab-sticker-host.ts`, `live-tab-bridge.ts`, `remote-browser-client.ts`,
// and `sticker-overlay-blit.ts` completely out of the initial entry bundle until
// the user opens Stickers or invokes a live-tab action.

import type { HtmlStickerScene } from '../renderer';
import type { CastConnectionState } from '../cast/webrtc-cast';
import type { LiveTabBridge, LiveTabBridgeState, LiveTabEditableFocus, LiveTabEditableRect, LiveTabInputEvent, LiveTabInputMode, OpenAndCaptureResult } from './live-tab-bridge';
import type { RemoteBrowserBackend } from './remote-browser-client';
import type { HtmlStickerFit } from '../textures/html-sticker-meta';
import type { ShaderStickerAspect, ShaderStickerMapping } from '../textures/shader-sticker';
import type { StickerCubeBridge } from '../textures/sticker-cube-api';
import type { PreparedVideoBlitAtlas } from '../textures/sticker-overlay-blit';

export type { CastConnectionState, RemoteBrowserBackend };

export interface LiveTabStickerSettings {
  readonly mapping: ShaderStickerMapping;
  readonly aspect: ShaderStickerAspect;
  readonly fit: HtmlStickerFit;
}

export const DEFAULT_LIVE_TAB_SETTINGS: Readonly<LiveTabStickerSettings> = {
  mapping: 'face',
  aspect: 'cover',
  fit: 'sticker',
};

export type LiveTabState = 'idle' | 'starting' | 'live' | 'paused' | 'error';
export type LiveTabTransport = 'capture' | 'remote' | 'cast';

export interface LiveTabStatus {
  readonly state: LiveTabState;
  readonly active: boolean;
  readonly transport: LiveTabTransport | null;
  readonly remoteAvailable: boolean;
  readonly remoteBackend: RemoteBrowserBackend | null;
  readonly remoteCastHost: boolean;
  readonly remoteUrl: string | null;
  readonly remoteSquareViewport: boolean;
  readonly remoteSquareSize: number;
  readonly castState: CastConnectionState;
  readonly castUrl: string | null;
  readonly castLanUrl: string | null;
  readonly castRelays: number;
  readonly castLanHint: boolean;
  readonly castError: string | null;
  readonly castErrorDetails: string | null;
  readonly castCanInput: boolean;
  readonly castCanSquare: boolean;
  readonly label: string | null;
  readonly width: number;
  readonly height: number;
  readonly error: string | null;
  readonly errorDetails: string | null;
  readonly settings: LiveTabStickerSettings;
}

export interface LiveTabOverlaySource {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly aspect: ShaderStickerAspect;
  readonly mapping: ShaderStickerMapping;
  readonly focusedKey: string | null;
  readonly prepared?: PreparedVideoBlitAtlas | null;
  draw(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, scene: HtmlStickerScene): void;
}

export interface LiveTabSnapshotInfo {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly aspect: ShaderStickerAspect;
  readonly mapping: ShaderStickerMapping;
  readonly fit: HtmlStickerFit;
}

export interface LiveTabStickerHost {
  readonly bridge: LiveTabBridge;
  preload(): Promise<void>;
  start(): Promise<boolean>;
  startFromUrl(url: string): Promise<boolean>;
  startRemote(url?: string): Promise<boolean>;
  startCastHost(): Promise<string | null>;
  stopCastHost(): void;
  joinCast(roomId: string, key: string): Promise<boolean>;
  joinCastManual(offerCode: string): Promise<string | null>;
  createCastManualOffer(): Promise<string | null>;
  acceptCastManualAnswer(answerCode: string): Promise<boolean>;
  navigateRemote(action: 'back' | 'forward' | 'reload' | 'goto', url?: string): void;
  setRemoteSquareViewport(enabled: boolean, size?: number): void;
  sendRemoteText(text: string): void;
  sendRemoteKey(key: string, code?: string, keyCode?: number): void;
  refreshRemoteAvailability(): Promise<boolean>;
  attachStream(stream: MediaStream, knownBoundTabId?: number): Promise<boolean>;
  stop(): void;
  togglePause(): void;
  updateSettings(patch: Partial<LiveTabStickerSettings>): void;
  syncScene(): void;
  isActive(): boolean;
  isFocused(): boolean;
  isInteractiveReady(): boolean;
  clearFocus(): void;
  onFocusChange(listener: (focused: boolean) => void): () => void;
  getStatus(): LiveTabStatus;
  onStatusChange(listener: (status: LiveTabStatus) => void): () => void;
  getOverlaySource(): LiveTabOverlaySource | null;
  getSnapshotInfo(): LiveTabSnapshotInfo | null;
  onSnapshot(listener: () => void): () => void;
  dispose(): void;
}

const CAST_URL_HASH_RE = /(?:^|[#&])cast=([A-Za-z0-9_-]{8,32})\.([A-Za-z0-9_-]{16,44})(?:&|$)/;

export function parseCastUrlHash(hash: string): { roomId: string; key: string } | null {
  const m = CAST_URL_HASH_RE.exec(hash || '');
  if (!m) return null;
  return { roomId: m[1], key: m[2] };
}

export function stripCastHashFromUrl(href: string): string {
  try {
    const u = new URL(href);
    if (!u.hash) return href;
    const parts = u.hash.slice(1).split('&').filter((p) => !p.startsWith('cast='));
    u.hash = parts.length ? `#${parts.join('&')}` : '';
    return u.toString();
  } catch {
    return href;
  }
}

export function isLiveTabCaptureSupported(): boolean {
  return typeof navigator !== 'undefined'
    && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

export function isAndroidMobileBrowser(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');
}

const WEBSITE_URL_RE = /^(?:https?:\/\/\S+|www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?)$/i;

/**
 * Detect a bare website URL pasted into the Stickers field (e.g. `https://stripe.com`,
 * `http://localhost:3000`, `www.wikipedia.org`). Ignores CSS/HTML/SVG/color snippets.
 */
export function parseLiveWebsiteUrl(raw: string): { url: string; host: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s<>{};()]/.test(trimmed)) return null;
  if (!WEBSITE_URL_RE.test(trimmed)) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname;
    if (!host || (!host.includes('.') && host !== 'localhost')) return null;
    return { url: parsed.href, host: parsed.host };
  } catch {
    return null;
  }
}

const DEFAULT_BRIDGE_STATE: LiveTabBridgeState = {
  connected: false,
  version: null,
  inputMode: 'cdp',
  cdpAttached: false,
  squareViewport: true,
  squareViewportSize: 900,
  desktopCapture: false,
  boundTab: null,
  tabs: [],
  lastError: null,
};

export function createLazyLiveTabStickerHost(
  svg: SVGSVGElement,
  getScene: () => HtmlStickerScene,
  requestHostPaint: () => void,
  isHostCanvasActive: () => boolean,
  onActiveChange: (active: boolean, fit: HtmlStickerFit) => void,
  loadCubeBridge: () => Promise<StickerCubeBridge>,
): LiveTabStickerHost {
  let real: LiveTabStickerHost | null = null;
  let loadPromise: Promise<LiveTabStickerHost> | null = null;
  let disposed = false;

  let pendingSettings: LiveTabStickerSettings = { ...DEFAULT_LIVE_TAB_SETTINGS };
  let pendingRemoteSquare: { enabled: boolean; size?: number } | null = null;

  const statusListeners = new Set<(status: LiveTabStatus) => void>();
  const focusListeners = new Set<(focused: boolean) => void>();
  const snapshotListeners = new Set<() => void>();
  const bridgeListeners = new Set<(state: LiveTabBridgeState) => void>();
  const bridgeFocusListeners = new Set<(focus: LiveTabEditableFocus) => void>();
  const bridgeRectsListeners = new Set<(rects: readonly LiveTabEditableRect[]) => void>();
  let unsubRealStatus: (() => void) | null = null;
  let unsubRealFocus: (() => void) | null = null;
  let unsubRealSnapshot: (() => void) | null = null;
  let unsubRealBridge: (() => void) | null = null;
  let unsubRealBridgeFocus: (() => void) | null = null;
  let unsubRealBridgeRects: (() => void) | null = null;

  const getIdleStatus = (): LiveTabStatus => ({
    state: 'idle',
    active: false,
    transport: null,
    remoteAvailable: false,
    remoteBackend: null,
    remoteCastHost: false,
    remoteUrl: null,
    remoteSquareViewport: pendingRemoteSquare?.enabled ?? true,
    remoteSquareSize: pendingRemoteSquare?.size ?? 900,
    castState: 'idle',
    castUrl: null,
    castLanUrl: null,
    castRelays: 0,
    castLanHint: false,
    castError: null,
    castErrorDetails: null,
    castCanInput: false,
    castCanSquare: false,
    label: null,
    width: 0,
    height: 0,
    error: null,
    errorDetails: null,
    settings: { ...pendingSettings },
  });

  const emitStatus = (st: LiveTabStatus): void => {
    for (const fn of statusListeners) {
      try { fn(st); } catch { /* ignore */ }
    }
  };

  const emitFocus = (focused: boolean): void => {
    for (const fn of focusListeners) {
      try { fn(focused); } catch { /* ignore */ }
    }
  };

  const emitSnapshot = (): void => {
    for (const fn of snapshotListeners) {
      try { fn(); } catch { /* ignore */ }
    }
  };

  const emitBridge = (st: LiveTabBridgeState): void => {
    for (const fn of bridgeListeners) {
      try { fn(st); } catch { /* ignore */ }
    }
  };

  const emitBridgeFocus = (focus: LiveTabEditableFocus): void => {
    for (const fn of bridgeFocusListeners) {
      try { fn(focus); } catch { /* ignore */ }
    }
  };

  const emitBridgeRects = (rects: readonly LiveTabEditableRect[]): void => {
    for (const fn of bridgeRectsListeners) {
      try { fn(rects); } catch { /* ignore */ }
    }
  };

  const ensureReal = (): Promise<LiveTabStickerHost> => {
    if (real) return Promise.resolve(real);
    if (!loadPromise) {
      loadPromise = Promise.all([
        import('./live-tab-bridge'),
        import('./live-tab-sticker-host'),
        loadCubeBridge(),
      ])
        .then(([bridgeMod, hostMod, cubeBridge]) => {
          const bridge = bridgeMod.createLiveTabBridge();
          const host = hostMod.attachLiveTabStickerHost(
            svg,
            getScene,
            requestHostPaint,
            isHostCanvasActive,
            onActiveChange,
            bridge,
            cubeBridge,
          );
          if (disposed) {
            host.dispose();
            return host;
          }
          real = host;
          if (
            pendingSettings.mapping !== DEFAULT_LIVE_TAB_SETTINGS.mapping
            || pendingSettings.aspect !== DEFAULT_LIVE_TAB_SETTINGS.aspect
            || pendingSettings.fit !== DEFAULT_LIVE_TAB_SETTINGS.fit
          ) {
            host.updateSettings(pendingSettings);
          }
          if (pendingRemoteSquare) {
            host.setRemoteSquareViewport(pendingRemoteSquare.enabled, pendingRemoteSquare.size);
          }
          unsubRealStatus = host.onStatusChange(emitStatus);
          unsubRealFocus = host.onFocusChange(emitFocus);
          unsubRealSnapshot = host.onSnapshot(emitSnapshot);
          unsubRealBridge = host.bridge.onStateChange(emitBridge);
          unsubRealBridgeFocus = host.bridge.onInputFocus(emitBridgeFocus);
          unsubRealBridgeRects = host.bridge.onEditableRects(emitBridgeRects);
          emitStatus(host.getStatus());
          emitBridge(host.bridge.getState());
          return host;
        })
        .catch((err) => {
          loadPromise = null;
          throw err;
        });
    }
    return loadPromise;
  };

  const lazyBridge: LiveTabBridge = {
    getState: () => (real ? real.bridge.getState() : { ...DEFAULT_BRIDGE_STATE }),
    onStateChange(listener) {
      bridgeListeners.add(listener);
      return () => { bridgeListeners.delete(listener); };
    },
    onInputFocus(listener) {
      bridgeFocusListeners.add(listener);
      return () => { bridgeFocusListeners.delete(listener); };
    },
    onEditableRects(listener) {
      bridgeRectsListeners.add(listener);
      return () => { bridgeRectsListeners.delete(listener); };
    },
    ping() {
      if (real) real.bridge.ping();
      else void ensureReal().then((h) => h.bridge.ping());
    },
    refreshTabs() {
      if (real) real.bridge.refreshTabs();
      else void ensureReal().then((h) => h.bridge.refreshTabs());
    },
    openUrl(url: string, reuseBound?: boolean) {
      if (real) real.bridge.openUrl(url, reuseBound);
      else void ensureReal().then((h) => h.bridge.openUrl(url, reuseBound));
    },
    openAndCaptureUrl(url: string): Promise<OpenAndCaptureResult> {
      return ensureReal().then((h) => h.bridge.openAndCaptureUrl(url));
    },
    bindTab(tabId: number) {
      if (real) real.bridge.bindTab(tabId);
      else void ensureReal().then((h) => h.bridge.bindTab(tabId));
    },
    unbindTab() {
      real?.bridge.unbindTab();
    },
    setInputMode(mode: LiveTabInputMode) {
      if (real) real.bridge.setInputMode(mode);
      else void ensureReal().then((h) => h.bridge.setInputMode(mode));
    },
    setSquareViewport(enabled: boolean, size?: number) {
      if (real) real.bridge.setSquareViewport(enabled, size);
      else void ensureReal().then((h) => h.bridge.setSquareViewport(enabled, size));
    },
    resyncSquareViewport() {
      real?.bridge.resyncSquareViewport();
    },
    setStreaming(active: boolean) {
      if (real) real.bridge.setStreaming(active);
      else if (active) void ensureReal().then((h) => h.bridge.setStreaming(true));
    },
    notifyCapturePicking(active: boolean) {
      if (real) real.bridge.notifyCapturePicking(active);
      else if (active) void ensureReal().then((h) => h.bridge.notifyCapturePicking(true));
    },
    notifyCaptureStarted(label: string, displaySurface?: string, boundTabId?: number) {
      if (real) real.bridge.notifyCaptureStarted(label, displaySurface, boundTabId);
      else void ensureReal().then((h) => h.bridge.notifyCaptureStarted(label, displaySurface, boundTabId));
    },
    navigate(action: 'back' | 'forward' | 'reload' | 'goto', url?: string) {
      if (real) real.bridge.navigate(action, url);
      else void ensureReal().then((h) => h.bridge.navigate(action, url));
    },
    sendInput(event: LiveTabInputEvent) {
      real?.bridge.sendInput(event);
    },
    dispose() {
      real?.bridge.dispose();
    },
  };

  return {
    bridge: lazyBridge,
    preload: () => ensureReal().then(() => undefined),
    start: () => ensureReal().then((h) => h.start()),
    startFromUrl: (url: string) => ensureReal().then((h) => h.startFromUrl(url)),
    startRemote: (url?: string) => ensureReal().then((h) => h.startRemote(url)),
    startCastHost: () => ensureReal().then((h) => h.startCastHost()),
    stopCastHost() {
      real?.stopCastHost();
    },
    joinCast: (roomId: string, key: string) => ensureReal().then((h) => h.joinCast(roomId, key)),
    joinCastManual: (offerCode: string) => ensureReal().then((h) => h.joinCastManual(offerCode)),
    createCastManualOffer: () => ensureReal().then((h) => h.createCastManualOffer()),
    acceptCastManualAnswer: (answerCode: string) => ensureReal().then((h) => h.acceptCastManualAnswer(answerCode)),
    navigateRemote(action, url) {
      real?.navigateRemote(action, url);
    },
    setRemoteSquareViewport(enabled, size) {
      pendingRemoteSquare = { enabled, size };
      if (real) real.setRemoteSquareViewport(enabled, size);
      else void ensureReal().then((h) => h.setRemoteSquareViewport(enabled, size));
    },
    sendRemoteText(text) {
      real?.sendRemoteText(text);
    },
    sendRemoteKey(key, code, keyCode) {
      real?.sendRemoteKey(key, code, keyCode);
    },
    refreshRemoteAvailability: () => ensureReal().then((h) => h.refreshRemoteAvailability()),
    attachStream: (stream, knownBoundTabId) => ensureReal().then((h) => h.attachStream(stream, knownBoundTabId)),
    stop() {
      real?.stop();
    },
    togglePause() {
      real?.togglePause();
    },
    updateSettings(patch) {
      pendingSettings = { ...pendingSettings, ...patch };
      if (real) real.updateSettings(patch);
    },
    syncScene() {
      real?.syncScene();
    },
    isActive: () => (real ? real.isActive() : false),
    isFocused: () => (real ? real.isFocused() : false),
    isInteractiveReady: () => (real ? real.isInteractiveReady() : false),
    clearFocus() {
      real?.clearFocus();
    },
    onFocusChange(listener) {
      focusListeners.add(listener);
      return () => { focusListeners.delete(listener); };
    },
    getStatus: () => (real ? real.getStatus() : getIdleStatus()),
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    getOverlaySource: () => (real ? real.getOverlaySource() : null),
    getSnapshotInfo: () => (real ? real.getSnapshotInfo() : null),
    onSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => { snapshotListeners.delete(listener); };
    },
    dispose() {
      disposed = true;
      unsubRealStatus?.();
      unsubRealFocus?.();
      unsubRealSnapshot?.();
      unsubRealBridge?.();
      unsubRealBridgeFocus?.();
      unsubRealBridgeRects?.();
      unsubRealStatus = null;
      unsubRealFocus = null;
      unsubRealSnapshot = null;
      unsubRealBridge = null;
      unsubRealBridgeFocus = null;
      unsubRealBridgeRects = null;
      real?.dispose();
      real = null;
      statusListeners.clear();
      focusListeners.clear();
      snapshotListeners.clear();
      bridgeListeners.clear();
      bridgeFocusListeners.clear();
      bridgeRectsListeners.clear();
    },
  };
}
