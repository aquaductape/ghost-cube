// Typed `window.postMessage` bridge to the optional unpacked Chrome extension
// (`extension/`). When the extension is not installed this stays quietly idle
// with zero overhead; when installed it syncs bound tab state, DOM/CDP input
// mode, tab navigation, and forwarded pointer/wheel/keyboard input events.

export type LiveTabInputMode = 'dom' | 'cdp';

export interface LiveTabCandidate {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly favIconUrl?: string;
}

export interface LiveTabBridgeState {
  readonly connected: boolean;
  readonly version: string | null;
  readonly inputMode: LiveTabInputMode;
  readonly cdpAttached: boolean;
  readonly squareViewport: boolean;
  readonly squareViewportSize: number;
  readonly desktopCapture: boolean;
  readonly boundTab: LiveTabCandidate | null;
  readonly tabs: readonly LiveTabCandidate[];
  readonly lastError: string | null;
}

export interface OpenAndCaptureResult {
  readonly streamId?: string;
  readonly tabId?: number | null;
  readonly canceled?: boolean;
  readonly fallback?: boolean;
  readonly error?: string;
}

export interface LiveTabPointerInput {
  readonly kind: 'move' | 'down' | 'up';
  readonly u: number;
  readonly v: number;
  readonly button: number;
  readonly buttons: number;
  readonly clickCount?: number;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

export interface LiveTabWheelInput {
  readonly kind: 'wheel';
  readonly u: number;
  readonly v: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

export interface LiveTabKeyInput {
  readonly kind: 'keydown' | 'keyup';
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly repeat?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

export interface LiveTabTextInput {
  readonly kind: 'text';
  readonly text: string;
}

export interface LiveTabBlurInput {
  readonly kind: 'blur';
}

export type LiveTabInputEvent =
  | LiveTabPointerInput
  | LiveTabWheelInput
  | LiveTabKeyInput
  | LiveTabTextInput
  | LiveTabBlurInput;

export interface LiveTabEditableRect {
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
  readonly inputType: string;
  readonly inputMode: string;
  readonly enterKeyHint: string;
  readonly multiline: boolean;
}

export interface LiveTabEditableFocus {
  readonly editable: boolean;
  readonly inputType: string;
  readonly inputMode: string;
  readonly enterKeyHint: string;
  readonly multiline: boolean;
  readonly seq: number;
  readonly rect?: { readonly u0: number; readonly v0: number; readonly u1: number; readonly v1: number } | null;
}

export interface LiveTabBridge {
  getState(): LiveTabBridgeState;
  onStateChange(listener: (state: LiveTabBridgeState) => void): () => void;
  onInputFocus(listener: (focus: LiveTabEditableFocus) => void): () => void;
  onEditableRects(listener: (rects: readonly LiveTabEditableRect[]) => void): () => void;
  ping(): void;
  refreshTabs(): void;
  openUrl(url: string, reuseBound?: boolean): void;
  openAndCaptureUrl(url: string): Promise<OpenAndCaptureResult>;
  bindTab(tabId: number): void;
  unbindTab(): void;
  setInputMode(mode: LiveTabInputMode): void;
  setSquareViewport(enabled: boolean, size?: number): void;
  resyncSquareViewport(): void;
  setStreaming(active: boolean): void;
  notifyCapturePicking(active: boolean): void;
  notifyCaptureStarted(label: string, displaySurface?: string, boundTabId?: number): void;
  navigate(action: 'back' | 'forward' | 'reload' | 'goto', url?: string): void;
  sendInput(event: LiveTabInputEvent): void;
  dispose(): void;
}

const CHANNEL = 'ghost-cube-live-bridge';

function parseCandidate(raw: unknown): LiveTabCandidate | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'number') return null;
  return {
    id: r.id,
    title: typeof r.title === 'string' && r.title ? r.title : (typeof r.url === 'string' ? r.url : `Tab ${r.id}`),
    url: typeof r.url === 'string' ? r.url : '',
    favIconUrl: typeof r.favIconUrl === 'string' && r.favIconUrl ? r.favIconUrl : undefined,
  };
}

export function createLiveTabBridge(): LiveTabBridge {
  let state: LiveTabBridgeState = {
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

  const listeners = new Set<(next: LiveTabBridgeState) => void>();
  const focusListeners = new Set<(focus: LiveTabEditableFocus) => void>();
  const editableRectsListeners = new Set<(rects: readonly LiveTabEditableRect[]) => void>();
  let nextRequestId = 1;
  const pendingCaptureRequests = new Map<number, (result: OpenAndCaptureResult) => void>();

  const notify = (): void => {
    for (const fn of listeners) fn(state);
  };

  const post = (payload: Record<string, unknown>): void => {
    try {
      window.postMessage({ channel: CHANNEL, dir: 'page', ...payload }, '*');
    } catch {
      // Ignore postMessage failures in restricted contexts.
    }
  };

  const onMessage = (event: MessageEvent): void => {
    if (event.source !== window) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || data.channel !== CHANNEL || data.dir !== 'ext') return;

    if (data.type === 'hello') {
      const version = typeof data.version === 'string' ? data.version : '0.1.0';
      if (!state.connected || state.version !== version) {
        state = { ...state, connected: true, version };
        notify();
      }
      post({ type: 'get-state' });
      return;
    }

    if (data.type === 'open-and-capture-result') {
      const reqId = typeof data.requestId === 'number' ? data.requestId : 0;
      const resolve = pendingCaptureRequests.get(reqId);
      if (resolve) {
        pendingCaptureRequests.delete(reqId);
        resolve({
          streamId: typeof data.streamId === 'string' ? data.streamId : undefined,
          tabId: typeof data.tabId === 'number' ? data.tabId : null,
          canceled: Boolean(data.canceled),
          fallback: Boolean(data.fallback),
          error: typeof data.error === 'string' ? data.error : undefined,
        });
      }
      return;
    }

    if (data.type === 'input-focus' && data.focus && typeof data.focus === 'object') {
      const f = data.focus as Record<string, unknown>;
      const rawRect = f.rect && typeof f.rect === 'object' ? f.rect as Record<string, unknown> : null;
      const rect = rawRect
        && typeof rawRect.u0 === 'number' && typeof rawRect.v0 === 'number'
        && typeof rawRect.u1 === 'number' && typeof rawRect.v1 === 'number'
        ? { u0: rawRect.u0, v0: rawRect.v0, u1: rawRect.u1, v1: rawRect.v1 }
        : null;
      const focus: LiveTabEditableFocus = {
        editable: Boolean(f.editable),
        inputType: typeof f.inputType === 'string' ? f.inputType : 'text',
        inputMode: typeof f.inputMode === 'string' ? f.inputMode : '',
        enterKeyHint: typeof f.enterKeyHint === 'string' ? f.enterKeyHint : '',
        multiline: Boolean(f.multiline),
        seq: typeof f.seq === 'number' ? f.seq : 0,
        rect,
      };
      for (const fn of focusListeners) fn(focus);
      return;
    }

    if (data.type === 'editable-rects' && Array.isArray(data.rects)) {
      const rects: LiveTabEditableRect[] = [];
      for (const item of data.rects) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        if (
          typeof r.u0 !== 'number' || typeof r.v0 !== 'number'
          || typeof r.u1 !== 'number' || typeof r.v1 !== 'number'
        ) continue;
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
      for (const fn of editableRectsListeners) fn(rects);
      return;
    }

    if (data.type === 'state') {
      const tabsRaw = Array.isArray(data.tabs) ? data.tabs : [];
      const tabs: LiveTabCandidate[] = [];
      for (const item of tabsRaw) {
        const parsed = parseCandidate(item);
        if (parsed) tabs.push(parsed);
      }
      const next: LiveTabBridgeState = {
        connected: true,
        version: typeof data.version === 'string' ? data.version : state.version,
        inputMode: data.inputMode === 'cdp' ? 'cdp' : 'dom',
        cdpAttached: Boolean(data.cdpAttached),
        squareViewport: Boolean(data.squareViewport),
        squareViewportSize: typeof data.squareViewportSize === 'number' && data.squareViewportSize > 0
          ? data.squareViewportSize
          : state.squareViewportSize,
        desktopCapture: Boolean(data.desktopCapture),
        boundTab: parseCandidate(data.boundTab),
        tabs,
        lastError: typeof data.lastError === 'string' && data.lastError ? data.lastError : null,
      };
      state = next;
      notify();
    }
  };

  window.addEventListener('message', onMessage);

  // Handshake immediately and once more after document_idle content scripts inject.
  post({ type: 'ping' });
  const retryTimer = window.setTimeout(() => {
    if (!state.connected) post({ type: 'ping' });
  }, 450);

  return {
    getState: () => state,
    onStateChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onInputFocus(listener) {
      focusListeners.add(listener);
      return () => { focusListeners.delete(listener); };
    },
    onEditableRects(listener) {
      editableRectsListeners.add(listener);
      return () => { editableRectsListeners.delete(listener); };
    },
    ping() {
      post({ type: 'ping' });
    },
    refreshTabs() {
      if (!state.connected) post({ type: 'ping' });
      else post({ type: 'refresh-tabs' });
    },
    openUrl(url, reuseBound = false) {
      post({ type: 'open-url', url, reuseBound });
    },
    openAndCaptureUrl(url) {
      if (!state.connected) {
        return Promise.resolve({ fallback: true });
      }
      const requestId = nextRequestId++;
      return new Promise<OpenAndCaptureResult>((resolve) => {
        pendingCaptureRequests.set(requestId, resolve);
        post({ type: 'open-and-capture', requestId, url });
      });
    },
    bindTab(tabId) {
      post({ type: 'bind-tab', tabId });
    },
    unbindTab() {
      post({ type: 'unbind-tab' });
    },
    setInputMode(mode) {
      post({ type: 'set-mode', mode });
    },
    setSquareViewport(enabled, size) {
      post({
        type: 'set-viewport',
        square: enabled,
        ...(typeof size === 'number' && Number.isFinite(size) ? { size } : {}),
      });
    },
    resyncSquareViewport() {
      post({ type: 'resync-viewport' });
    },
    setStreaming(active) {
      post({ type: 'set-streaming', active });
    },
    notifyCapturePicking(active) {
      post({ type: 'capture-picking', active });
    },
    notifyCaptureStarted(label, displaySurface, boundTabId) {
      post({
        type: 'capture-started',
        label,
        ...(displaySurface ? { displaySurface } : {}),
        ...(typeof boundTabId === 'number' ? { boundTabId } : {}),
      });
    },
    navigate(action, url) {
      post({ type: 'navigate', action, ...(url ? { url } : {}) });
    },
    sendInput(event) {
      if (!state.connected || !state.boundTab) return;
      post({ type: 'input', ...event });
    },
    dispose() {
      clearTimeout(retryTimer);
      window.removeEventListener('message', onMessage);
      for (const resolve of pendingCaptureRequests.values()) {
        resolve({ canceled: true });
      }
      pendingCaptureRequests.clear();
      listeners.clear();
      focusListeners.clear();
      editableRectsListeners.clear();
    },
  };
}
