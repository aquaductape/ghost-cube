// Ghost Cube Live Tab Bridge — MV3 background service worker.
// Maintains the bound target tab and dispatches forwarded pointer, wheel, and
// keyboard events using EITHER:
//   - 'dom' mode: chrome.scripting content agent (no Chrome debugging banner)
//   - 'cdp' mode: chrome.debugger CDP Input.dispatch* (full native isTrusted:true fidelity)

import type { CastRoomCreds } from '../cast/cast-crypto';
import type { CastConnectionState, CastHostMeta } from '../cast/webrtc-cast';
import type {
  LiveTabCandidate,
  LiveTabEditableFocus,
  LiveTabInputEvent,
  LiveTabInputMode,
  LiveTabPointerInput,
  LiveTabWheelInput,
  OpenAndCaptureResult,
} from '../live-tab/live-tab-bridge';
import {
  inspectTabEditableFocus,
  inspectTabEditableRects,
  startCaptureAntiLockOnTab,
  stopCaptureAntiLockOnTab,
} from './editable-probe';
import type { EditableFocusProbe } from './editable-probe';
import {
  EXTENSION_VERSION,
  LIVE_APP_URL,
  PORT_OFFSCREEN,
  PORT_PAGE,
  PORT_POPUP,
} from './protocol';
import type {
  BgToOffscreenMessage,
  BgToPageMessage,
  BgToPopupMessage,
  ClientToBgMessage,
  DomInputEnvelope,
  ExtensionStatePayload,
  ManualOfferResult,
  OffscreenToBgMessage,
  StreamIdDiag,
} from './protocol';
import {
  beginTabHighlightAnimation,
  getActiveHighlightTabId,
  handleActiveHighlightTabUpdate,
  prepareTabHighlight,
  stopTabHighlight,
} from './tab-highlight';

const MODE_STORAGE_KEY = 'ghost-live-input-mode-v2';
const CAST_APP_URL_KEY = 'ghost-cast-app-url-v1';
const SQUARE_VIEWPORT_DEFAULT_SIZE = 900;
const SQUARE_VIEWPORT_MIN = 360;
const SQUARE_VIEWPORT_MAX = 1440;

interface ViewportEntry {
  readonly w: number;
  readonly h: number;
  readonly ts: number;
}

interface PendingPopupStreamResolver {
  resolve: (result: { streamId: string | null; error: string | null }) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CdpLayoutViewport {
  clientWidth?: number;
  clientHeight?: number;
}

interface CdpLayoutMetrics {
  cssVisualViewport?: CdpLayoutViewport;
  visualViewport?: CdpLayoutViewport;
  cssLayoutViewport?: CdpLayoutViewport;
  layoutViewport?: CdpLayoutViewport;
}

const pagePorts = new Map<chrome.runtime.Port, number | null>(); // port -> tabId (Ghost Cube tab)
const popupPorts = new Set<chrome.runtime.Port>();
let offscreenPort: chrome.runtime.Port | null = null;
let offscreenWaiters: { resolve: (port: chrome.runtime.Port) => void }[] = [];

// Standalone extension-to-phone WebRTC cast state (no desktop Ghost Cube tab needed).
let castActive = false;
let castTabId: number | null = null;
let castAppUrl: string = LIVE_APP_URL;
let castState: CastConnectionState = 'idle';
let castCreds: CastRoomCreds | null = null;
let castUrl: string | null = null;
let castRelays = 0;
let castError: string | null = null;
let castErrorDetails: string | null = null;
const pendingManualOfferResolvers: ((res: ManualOfferResult) => void)[] = [];
const pendingManualAnswerResolvers: ((ok: boolean) => void)[] = [];
let nextPopupStreamReqId = 1;
const pendingPopupStreamResolvers = new Map<number, PendingPopupStreamResolver>();

void chrome.storage.local.get(CAST_APP_URL_KEY).then((res) => {
  const saved = res?.[CAST_APP_URL_KEY];
  if (typeof saved === 'string' && /^https?:\/\//i.test(saved.trim())) {
    castAppUrl = saved.trim();
  }
}).catch(() => {});

let inputMode: LiveTabInputMode = 'cdp'; // 'cdp' | 'dom' (CDP is default for native fidelity)
let boundTabId: number | null = null;
let streamingActive = false;
let cdpAttachedTabId: number | null = null;
let cdpAttaching: { tabId: number; promise: Promise<boolean> } | null = null;
let squareViewport = true;
let squareViewportSize = SQUARE_VIEWPORT_DEFAULT_SIZE;
let squareAppliedTabId: number | null = null;
let squareAppliedSize = 0;
let squareResyncTimer: ReturnType<typeof setTimeout> | null = null;
let squareResyncSeq = 0;
let boundTabWasActivated = false;
let lastError: string | null = null;
const viewportCache = new Map<number, ViewportEntry>();
const viewportRefreshing = new Set<number>();

// Automatic captured-tab detection state
let capturePicking = false;
let capturePickStartedAt = 0;
let captureSenderTabId: number | null = null;
let captureReturnTabId: number | null = null;
let activatedDuringPickTabId: number | null = null;
let captureAutoBindUntil = 0;
let pickWaitResolver: ((tabId: number) => void) | null = null;
let lastNonGhostActiveTabId: number | null = null;

// Editable focus & rects synchronization state
let focusProbeToken = 0;
let focusProbeTimer: ReturnType<typeof setTimeout> | null = null;
let focusFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
let castFocusSeq = 0;
let editableRectsToken = 0;
let editableRectsTimer: ReturnType<typeof setTimeout> | null = null;
let lastEditableRectsKey = '';
let lastCastFocus: Omit<LiveTabEditableFocus, 'seq' | 'rect'> = {
  editable: false,
  inputType: '',
  inputMode: '',
  enterKeyHint: '',
  multiline: false,
};

// Viz AnimatedContentSampler anti-lock state
let antiLockTabId: number | null = null;

// Wheel-axis latching state
let wheelAxisLatch: 'x' | 'y' | 'free' | null = null;
let wheelAxisAt = 0;
let wheelAccX = 0;
let wheelAccY = 0;
let wheelBufX = 0;
let wheelBufY = 0;
let wheelOppAcc = 0;
const WHEEL_LATCH_IDLE_MS = 160;
const WHEEL_LATCH_COMMIT_PX = 4;
const WHEEL_LATCH_BREAK_PX = 10;

// Input queue state
let inputBusy = false;
let pendingMove: LiveTabPointerInput | null = null;
let pendingWheel: LiveTabWheelInput | null = null;
const inputQueue: LiveTabInputEvent[] = [];

void chrome.storage.local.get([MODE_STORAGE_KEY]).then((res) => {
  const mode = res[MODE_STORAGE_KEY];
  if (mode === 'dom' || mode === 'cdp') {
    inputMode = mode;
    if (inputMode === 'dom' && !streamingActive) {
      squareViewport = false;
    }
  }
}).catch(() => {});

function postToPage(port: chrome.runtime.Port, msg: BgToPageMessage): void {
  try { port.postMessage(msg); } catch { /* disconnected */ }
}

function postToPopup(port: chrome.runtime.Port, msg: BgToPopupMessage): void {
  try { port.postMessage(msg); } catch { /* disconnected */ }
}

function postToOffscreen(port: chrome.runtime.Port, msg: BgToOffscreenMessage): void {
  try { port.postMessage(msg); } catch { /* closing */ }
}

function isCapturableUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function summarizeTab(tab: chrome.tabs.Tab | null | undefined): LiveTabCandidate | null {
  if (!tab || typeof tab.id !== 'number') return null;
  return {
    id: tab.id,
    title: tab.title || tab.url || `Tab ${tab.id}`,
    url: tab.url || '',
    favIconUrl: tab.favIconUrl || '',
  };
}

function getGhostTabIds(): Set<number> {
  const ids = new Set<number>();
  for (const tid of pagePorts.values()) {
    if (typeof tid === 'number') ids.add(tid);
  }
  return ids;
}

async function listCandidateTabs(excludeTabIds: ReadonlySet<number> = new Set()): Promise<LiveTabCandidate[]> {
  const all = await chrome.tabs.query({});
  const out: LiveTabCandidate[] = [];
  for (const tab of all) {
    if (typeof tab.id !== 'number') continue;
    if (excludeTabIds.has(tab.id)) continue;
    if (!isCapturableUrl(tab.url)) continue;
    const summary = summarizeTab(tab);
    if (summary) out.push(summary);
  }
  return out;
}

function resetWheelAxisLatch(): void {
  wheelAxisLatch = null;
  wheelAxisAt = 0;
  wheelAccX = 0;
  wheelAccY = 0;
  wheelBufX = 0;
  wheelBufY = 0;
  wheelOppAcc = 0;
}

function clearInputQueues(): void {
  pendingWheel = null;
  pendingMove = null;
  inputQueue.length = 0;
  resetWheelAxisLatch();
}

async function bindTabInternal(nextId: number | null): Promise<void> {
  if (nextId === boundTabId) {
    await syncCdpLifecycle();
    return;
  }
  clearInputQueues();
  await detachCdp();
  boundTabId = nextId;
  boundTabWasActivated = false;
  lastError = null;
  viewportCache.clear();
  viewportRefreshing.clear();
  await syncCdpLifecycle();
}

async function isValidCandidateTab(tabId: number | null, ghostTabIds: ReadonlySet<number>): Promise<boolean> {
  if (typeof tabId !== 'number' || ghostTabIds.has(tabId)) return false;
  try {
    const t = await chrome.tabs.get(tabId);
    return Boolean(t && isCapturableUrl(t.url || t.pendingUrl));
  } catch {
    return false;
  }
}

function getExcludedTabIds(senderTabId: number | null = null): Set<number> {
  if (typeof senderTabId === 'number') return new Set([senderTabId]);
  if (typeof captureSenderTabId === 'number') return new Set([captureSenderTabId]);
  return getGhostTabIds();
}

function focusTabById(tabId: number | null): void {
  if (typeof tabId !== 'number') return;
  void chrome.tabs.get(tabId).then((tab) => {
    if (!tab || typeof tab.id !== 'number') return;
    void chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    if (typeof tab.windowId === 'number') {
      void chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
  }).catch(() => {});
}

function scheduleReturnFocusToSender(pickedTabId: number | null, fallbackSenderId: number | null = null): void {
  const returnId = typeof captureReturnTabId === 'number'
    ? captureReturnTabId
    : (typeof fallbackSenderId === 'number' ? fallbackSenderId : captureSenderTabId);
  captureReturnTabId = null;
  if (typeof returnId !== 'number' || returnId === pickedTabId) return;
  setTimeout(() => {
    focusTabById(returnId);
  }, 80);
  // Chrome's desktopCapture/getUserMedia sometimes activates the shared tab slightly after
  // capture-started resolves; verify once more and refocus Ghost Cube if the shared tab is active.
  setTimeout(() => {
    void chrome.tabs.get(returnId).then((tab) => {
      if (!tab || typeof tab.id !== 'number' || tab.active) return;
      if (typeof pickedTabId !== 'number') {
        focusTabById(returnId);
        return;
      }
      void chrome.tabs.get(pickedTabId).then((picked) => {
        if (picked && picked.active) focusTabById(returnId);
      }).catch(() => {});
    }).catch(() => {});
  }, 260);
}

async function findJustFocusedActiveTab(
  excludedTabIds: ReadonlySet<number>,
  senderWindowId: number | null,
): Promise<number | null> {
  try {
    const activeTabs = await chrome.tabs.query({ active: true });
    const activeCandidates = activeTabs
      .filter((t): t is chrome.tabs.Tab & { id: number } => (
        typeof t.id === 'number' && !excludedTabIds.has(t.id) && isCapturableUrl(t.url || t.pendingUrl)
      ))
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));

    // If Ghost Cube's own window now has a different active tab, Chrome switched straight to it.
    if (senderWindowId !== null) {
      const sameWin = activeCandidates.find((t) => t.windowId === senderWindowId);
      if (sameWin) return sameWin.id;
    }

    // Or Chrome focused a tab in another window after the picker opened.
    if (activeCandidates.length > 0 && capturePickStartedAt > 0) {
      const top = activeCandidates[0];
      if ((top.lastAccessed || 0) >= capturePickStartedAt - 250) {
        return top.id;
      }
    }
  } catch { /* ignore */ }
  return null;
}

async function waitForPickActivation(
  excludedTabIds: ReadonlySet<number>,
  senderWindowId: number | null,
  maxWaitMs = 450,
): Promise<number | null> {
  if (activatedDuringPickTabId !== null && await isValidCandidateTab(activatedDuringPickTabId, excludedTabIds)) {
    const picked = activatedDuringPickTabId;
    activatedDuringPickTabId = null;
    return picked;
  }
  const immediate = await findJustFocusedActiveTab(excludedTabIds, senderWindowId);
  if (immediate !== null) return immediate;

  return new Promise((resolve) => {
    let done = false;
    const finish = (tabId: number | null): void => {
      if (done) return;
      done = true;
      if (pickWaitResolver === onActivated) pickWaitResolver = null;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      resolve(tabId);
    };
    const onActivated = (tabId: number): void => {
      if (typeof tabId === 'number' && !excludedTabIds.has(tabId)) {
        finish(tabId);
      }
    };
    pickWaitResolver = onActivated;
    // Also poll once mid-wait in case macOS window-focus events lagged slightly.
    const pollTimer = setTimeout(() => {
      void findJustFocusedActiveTab(excludedTabIds, senderWindowId).then((found) => {
        if (found !== null) finish(found);
      });
    }, 160);
    const timer = setTimeout(() => finish(null), maxWaitMs);
  });
}

async function autoPickCapturedTab(
  trackLabel = '',
  displaySurface = '',
  senderTabId: number | null = null,
): Promise<void> {
  const excludedTabIds = getExcludedTabIds(senderTabId);

  // 1. Tab activated by Chrome's getDisplayMedia picker right before capture resolved.
  if (activatedDuringPickTabId !== null && await isValidCandidateTab(activatedDuringPickTabId, excludedTabIds)) {
    const picked = activatedDuringPickTabId;
    activatedDuringPickTabId = null;
    captureAutoBindUntil = 0;
    await bindTabInternal(picked);
    scheduleReturnFocusToSender(picked);
    return;
  }

  // 2. Wait briefly (up to 450ms, resolving in ~5-30ms as soon as Chrome activates the picked tab)
  // so capture-started arriving before tabs.onActivated never guesses a wrong fallback tab.
  if (displaySurface !== 'window' && displaySurface !== 'monitor') {
    let senderWindowId: number | null = null;
    const effSenderId = typeof senderTabId === 'number' ? senderTabId : captureSenderTabId;
    if (typeof effSenderId === 'number') {
      try {
        const senderTab = await chrome.tabs.get(effSenderId);
        if (typeof senderTab?.windowId === 'number') senderWindowId = senderTab.windowId;
      } catch { /* ignore */ }
    }
    const picked = await waitForPickActivation(excludedTabIds, senderWindowId, 450);
    if (picked !== null && await isValidCandidateTab(picked, excludedTabIds)) {
      captureAutoBindUntil = 0;
      await bindTabInternal(picked);
      scheduleReturnFocusToSender(picked);
      return;
    }
  }

  // 3. Title match against trackLabel when browser exposes a human title.
  const allTabs = await chrome.tabs.query({});
  const candidates = allTabs.filter((t): t is chrome.tabs.Tab & { id: number } => (
    typeof t.id === 'number' && !excludedTabIds.has(t.id) && isCapturableUrl(t.url || t.pendingUrl)
  ));
  const cleanLabel = (trackLabel || '').trim().toLowerCase();
  if (cleanLabel && !/^(?:web-contents-media-stream:|window:|screen:|monitor:|tab:|canvas)/i.test(cleanLabel)) {
    const match = candidates.find((t) => {
      const title = (t.title || '').trim().toLowerCase();
      return Boolean(title) && (cleanLabel === title || cleanLabel.includes(title) || title.includes(cleanLabel));
    });
    if (match) {
      await bindTabInternal(match.id);
      return;
    }
  }

  // 4. Most recently activated non-sender tab (or highest lastAccessed).
  // Keep captureAutoBindUntil alive so if tabs.onActivated fires later, it still overrides this fallback.
  if (lastNonGhostActiveTabId !== null && await isValidCandidateTab(lastNonGhostActiveTabId, excludedTabIds)) {
    await bindTabInternal(lastNonGhostActiveTabId);
    return;
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    await bindTabInternal(candidates[0].id);
  }
}

async function buildStatePayload(excludeTabIds: ReadonlySet<number> = new Set()): Promise<ExtensionStatePayload> {
  let boundTab: LiveTabCandidate | null = null;
  if (boundTabId !== null) {
    try {
      const t = await chrome.tabs.get(boundTabId);
      boundTab = summarizeTab(t);
    } catch {
      boundTabId = null;
    }
  }
  const tabs = await listCandidateTabs(excludeTabIds);
  return {
    type: 'state',
    version: EXTENSION_VERSION,
    inputMode,
    cdpAttached: cdpAttachedTabId !== null && cdpAttachedTabId === boundTabId,
    squareViewport,
    squareViewportApplied: squareAppliedTabId !== null && squareAppliedTabId === boundTabId,
    squareViewportSize,
    desktopCapture: Boolean(chrome.desktopCapture && typeof chrome.desktopCapture.chooseDesktopMedia === 'function'),
    streamingActive,
    boundTab,
    tabs,
    lastError,
    cast: {
      active: castActive,
      tabId: castTabId,
      appUrl: castAppUrl,
      state: castState,
      creds: castCreds,
      url: castUrl,
      relays: castRelays,
      error: castError,
      errorDetails: castErrorDetails,
    },
  };
}

function buildExtensionCastMeta(boundTab: LiveTabCandidate | null): CastHostMeta {
  return {
    label: (boundTab && boundTab.title) || 'Desktop tab',
    squareViewport,
    squareSize: squareViewportSize,
    canInput: boundTabId !== null,
    canSquare: boundTabId !== null,
  };
}

async function broadcastState(): Promise<void> {
  const payload = await buildStatePayload(getGhostTabIds());
  for (const port of pagePorts.keys()) {
    postToPage(port, payload);
  }
  for (const port of popupPorts) {
    postToPopup(port, payload);
  }
  if (castActive && offscreenPort) {
    postToOffscreen(offscreenPort, {
      type: 'cast-meta',
      meta: buildExtensionCastMeta(payload.boundTab),
    });
  }
}

async function ensureOffscreenPort(): Promise<chrome.runtime.Port> {
  if (offscreenPort) return offscreenPort;
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  let hasDoc = false;
  try {
    if (typeof chrome.runtime.getContexts === 'function') {
      const ctxs = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
        documentUrls: [offscreenUrl],
      });
      hasDoc = ctxs.length > 0;
    }
  } catch { /* ignore */ }

  if (hasDoc && !offscreenPort) {
    // An orphaned offscreen document survived a service worker restart without reconnecting;
    // recreate it cleanly so ensureOffscreenPort() never hangs waiting for a dead port.
    try {
      if (chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') {
        await chrome.offscreen.closeDocument();
      }
      hasDoc = false;
    } catch { /* ignore */ }
  }

  if (!hasDoc) {
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['USER_MEDIA' as chrome.offscreen.Reason, 'WEB_RTC' as chrome.offscreen.Reason],
        justification: 'Stream captured desktop tab to Mobile Chrome via P2P WebRTC.',
      });
    } catch (err) {
      // Ignore if an offscreen document already exists concurrently.
      if (!/single offscreen document/i.test(String(err))) throw err;
    }
  }

  if (offscreenPort) return offscreenPort;
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: (p: chrome.runtime.Port) => {
        clearTimeout(timer);
        resolve(p);
      },
    };
    const timer = setTimeout(() => {
      offscreenWaiters = offscreenWaiters.filter((w) => w !== waiter);
      reject(new Error('Timed out starting offscreen cast document.'));
    }, 5000);
    offscreenWaiters.push(waiter);
  });
}

async function closeOffscreenDocument(): Promise<void> {
  if (offscreenPort) {
    postToOffscreen(offscreenPort, { type: 'cast-stop' });
  }
  try {
    if (chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') {
      await chrome.offscreen.closeDocument();
    }
  } catch { /* ignore */ }
  offscreenPort = null;
}

async function stopExtensionCast(closeDoc = true): Promise<void> {
  const wasActive = castActive || castState !== 'idle';
  castActive = false;
  castTabId = null;
  castState = 'idle';
  castCreds = null;
  castUrl = null;
  castRelays = 0;
  castError = null;
  castErrorDetails = null;
  for (const entry of pendingPopupStreamResolvers.values()) {
    clearTimeout(entry.timer);
    entry.resolve({ streamId: null, error: 'Cast stopped.' });
  }
  pendingPopupStreamResolvers.clear();
  if (offscreenPort) {
    postToOffscreen(offscreenPort, { type: 'cast-stop' });
  }
  if (closeDoc) {
    await closeOffscreenDocument();
  }
  if (pagePorts.size === 0) {
    streamingActive = false;
    clearInputQueues();
    await detachCdp();
    void syncCaptureAntiLock();
  }
  if (wasActive) {
    await broadcastState();
  }
  cancelFocusProbes();
}

function cancelSquareResync(): void {
  squareResyncSeq++;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
}

function scheduleCastSquareResync(tabId: number, delayMs = 420): void {
  if (!squareViewport || !streamingActive || boundTabId !== tabId) return;
  const seq = ++squareResyncSeq;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
  squareResyncTimer = setTimeout(() => {
    squareResyncTimer = null;
    if (seq !== squareResyncSeq) return;
    if (!squareViewport || !streamingActive || boundTabId !== tabId || cdpAttachedTabId !== tabId) return;
    void resyncSquareViewportOverride(tabId, true);
  }, delayMs);
}

function cancelFocusProbes(): void {
  focusProbeToken++;
  editableRectsToken++;
  lastEditableRectsKey = '';
  if (focusProbeTimer !== null) {
    clearTimeout(focusProbeTimer);
    focusProbeTimer = null;
  }
  if (focusFollowUpTimer !== null) {
    clearTimeout(focusFollowUpTimer);
    focusFollowUpTimer = null;
  }
  if (editableRectsTimer !== null) {
    clearTimeout(editableRectsTimer);
    editableRectsTimer = null;
  }
}

function emitEditableFocus(info: EditableFocusProbe | null | undefined, forceBump = false): void {
  const editable = Boolean(info && info.editable);
  const next: Omit<LiveTabEditableFocus, 'seq' | 'rect'> = {
    editable,
    inputType: editable ? String(info?.inputType || 'text') : '',
    inputMode: editable ? String(info?.inputMode || '') : '',
    enterKeyHint: editable ? String(info?.enterKeyHint || '') : '',
    multiline: editable && Boolean(info?.multiline),
  };
  const rect = editable && info && info.rect && typeof info.rect === 'object' ? info.rect : null;
  const changed = next.editable !== lastCastFocus.editable
    || next.inputType !== lastCastFocus.inputType
    || next.inputMode !== lastCastFocus.inputMode
    || next.enterKeyHint !== lastCastFocus.enterKeyHint
    || next.multiline !== lastCastFocus.multiline;
  if (!changed && !(editable && forceBump)) return;
  lastCastFocus = next;
  castFocusSeq++;
  const focus: LiveTabEditableFocus = { ...next, seq: castFocusSeq, ...(rect ? { rect } : {}) };
  if (castActive && offscreenPort) {
    postToOffscreen(offscreenPort, { type: 'cast-input-focus', focus });
  }
  for (const port of pagePorts.keys()) {
    postToPage(port, { type: 'input-focus', focus });
  }
}

async function runCastEditableRectsSync(tabId: number, token: number, force = false): Promise<void> {
  if (token !== editableRectsToken || boundTabId !== tabId || !streamingActive) return;
  if (!castActive && pagePorts.size === 0) return;
  try {
    const rects = await inspectTabEditableRects(tabId, cdpAttachedTabId === tabId);
    if (token !== editableRectsToken || boundTabId !== tabId) return;
    const key = JSON.stringify(rects);
    if (!force && key === lastEditableRectsKey) return;
    lastEditableRectsKey = key;
    if (castActive && offscreenPort) {
      postToOffscreen(offscreenPort, { type: 'cast-editable-rects', rects });
    }
    for (const port of pagePorts.keys()) {
      postToPage(port, { type: 'editable-rects', rects });
    }
  } catch { /* ignore during navigation */ }
}

function scheduleCastEditableRectsSync(tabId: number, delayMs = 150, force = false): void {
  if (!castActive && pagePorts.size === 0) return;
  const token = ++editableRectsToken;
  if (editableRectsTimer !== null) {
    clearTimeout(editableRectsTimer);
    editableRectsTimer = null;
  }
  editableRectsTimer = setTimeout(() => {
    editableRectsTimer = null;
    void runCastEditableRectsSync(tabId, token, force);
  }, delayMs);
}

async function runCastFocusProbe(
  tabId: number,
  token: number,
  fromTap: boolean,
  allowFollowUp: boolean,
): Promise<void> {
  if (token !== focusProbeToken || boundTabId !== tabId || !streamingActive) return;
  try {
    const val = await inspectTabEditableFocus(tabId, cdpAttachedTabId === tabId);
    if (token !== focusProbeToken || boundTabId !== tabId) return;
    if (val && val.editable) {
      emitEditableFocus(val, fromTap);
    } else {
      emitEditableFocus({ editable: false }, false);
      if (allowFollowUp) {
        focusFollowUpTimer = setTimeout(() => {
          focusFollowUpTimer = null;
          void runCastFocusProbe(tabId, token, true, false);
        }, 140);
      }
    }
  } catch { /* ignore during navigation */ }
}

function scheduleCastFocusProbe(tabId: number, fromTap: boolean, delayMs: number): void {
  if (!castActive && pagePorts.size === 0) return;
  cancelFocusProbes();
  const token = focusProbeToken;
  focusProbeTimer = setTimeout(() => {
    focusProbeTimer = null;
    void runCastFocusProbe(tabId, token, fromTap, fromTap);
  }, delayMs);
}

async function isBoundTabSharingWindowWithGhost(tabId: number): Promise<{ sameWindow: boolean; active: boolean }> {
  try {
    const bound = await chrome.tabs.get(tabId);
    if (!bound || typeof bound.windowId !== 'number') return { sameWindow: false, active: false };
    if (castActive) return { sameWindow: false, active: Boolean(bound.active) };
    const ghostIds = getGhostTabIds();
    for (const gid of ghostIds) {
      if (gid === tabId) continue;
      try {
        const gt = await chrome.tabs.get(gid);
        if (gt && gt.windowId === bound.windowId) {
          return { sameWindow: true, active: Boolean(bound.active) };
        }
      } catch { /* ignore */ }
    }
    return { sameWindow: false, active: Boolean(bound.active) };
  } catch {
    return { sameWindow: false, active: false };
  }
}

async function applySquareViewportOverride(tabId: number, force = false): Promise<boolean> {
  if (!squareViewport || cdpAttachedTabId !== tabId) return false;
  const size = Math.round(Math.min(SQUARE_VIEWPORT_MAX, Math.max(SQUARE_VIEWPORT_MIN, squareViewportSize)));
  if (!force && squareAppliedTabId === tabId && squareAppliedSize === size) return true;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
      width: size,
      height: size,
      deviceScaleFactor: 0,
      mobile: false,
    });
    squareAppliedTabId = tabId;
    squareAppliedSize = size;
    viewportCache.set(tabId, { w: size, h: size, ts: Date.now() });
    scheduleCastEditableRectsSync(tabId, 140, true);
    return true;
  } catch (err) {
    squareAppliedTabId = null;
    squareAppliedSize = 0;
    lastError = err instanceof Error ? err.message : String(err);
    return false;
  }
}

async function clearSquareViewportOverride(tabId?: number): Promise<void> {
  const targetId = typeof tabId === 'number' ? tabId : squareAppliedTabId;
  squareAppliedTabId = null;
  squareAppliedSize = 0;
  if (typeof targetId !== 'number') return;
  viewportCache.delete(targetId);
  if (cdpAttachedTabId === targetId) {
    try {
      await chrome.debugger.sendCommand({ tabId: targetId }, 'Emulation.clearDeviceMetricsOverride');
    } catch {
      // Tab closed or debugger already detached.
    }
    void refreshTabCssViewport(targetId);
    scheduleCastEditableRectsSync(targetId, 160, true);
  }
}

// Re-apply Emulation.setDeviceMetricsOverride after a captured tab returns to the background
// (switching to the captured tab attaches Chrome's widescreen window view, leaving the capture
// surface widescreen with black space until cleared and re-applied while hidden).
async function resyncSquareViewportOverride(tabId: number, forceBounce = false): Promise<void> {
  const seq = ++squareResyncSeq;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
  if (!squareViewport || !streamingActive || boundTabId !== tabId || cdpAttachedTabId !== tabId) return;
  const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(tabId);
  if (seq !== squareResyncSeq) return;
  if (sameWindow && active) return;

  if (forceBounce || squareAppliedTabId === tabId) {
    await clearSquareViewportOverride(tabId);
    if (seq !== squareResyncSeq) return;
    await new Promise((r) => setTimeout(r, castActive ? 110 : 60));
    if (seq !== squareResyncSeq) return;
  }
  if (!squareViewport || !streamingActive || boundTabId !== tabId || cdpAttachedTabId !== tabId) return;
  await applySquareViewportOverride(tabId, true);
  boundTabWasActivated = false;
  void syncCaptureAntiLock();
  void broadcastState();
}

async function syncSquareViewportForTabActivation(): Promise<void> {
  if (!streamingActive || boundTabId === null) return;
  const tid = boundTabId;
  const seq = ++squareResyncSeq;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
  const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(tid);
  if (seq !== squareResyncSeq || boundTabId !== tid || !streamingActive) return;

  if (active) {
    boundTabWasActivated = true;
    if (sameWindow) {
      // Pause anti-lock while the user is actively viewing the captured tab so no
      // unnecessary transition frames are pumped during the viewport switch.
      if (antiLockTabId === tid) {
        antiLockTabId = null;
        void stopCaptureAntiLockOnTab(tid);
      }
      // User switched directly into the captured tab in the same window as Ghost Cube:
      // temporarily restore its native viewport while viewing it so it isn't half-black,
      // and cleanly re-apply square as soon as they switch back.
      if (squareViewport && cdpAttachedTabId === tid && squareAppliedTabId === tid) {
        await clearSquareViewportOverride(tid);
        void broadcastState();
      }
    }
    return;
  }

  // Captured tab is in the background (!active): only resync square when the captured
  // tab itself was actually visited or lost its override. Switching between Ghost Cube
  // and unrelated tabs leaves the square surface untouched with zero bounce frames.
  if (squareViewport && cdpAttachedTabId === tid && (boundTabWasActivated || squareAppliedTabId !== tid)) {
    squareResyncTimer = setTimeout(() => {
      squareResyncTimer = null;
      if (seq !== squareResyncSeq) return;
      void resyncSquareViewportOverride(tid, false);
    }, 90);
  } else {
    void syncCaptureAntiLock();
  }
}

async function syncSquareViewportOverride(force = false): Promise<void> {
  if (squareViewport && streamingActive && boundTabId !== null && cdpAttachedTabId === boundTabId) {
    const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(boundTabId);
    if (sameWindow && active) {
      if (squareAppliedTabId === boundTabId) {
        await clearSquareViewportOverride(boundTabId);
      }
      return;
    }
    await applySquareViewportOverride(boundTabId, force);
  } else if (squareAppliedTabId !== null) {
    await clearSquareViewportOverride(squareAppliedTabId);
  }
}

async function detachCdp(): Promise<void> {
  cancelSquareResync();
  boundTabWasActivated = false;
  const tid = cdpAttachedTabId;
  const wasSquare = tid !== null && squareAppliedTabId === tid;
  cdpAttachedTabId = null;
  cdpAttaching = null;
  if (wasSquare || squareAppliedTabId === tid) {
    squareAppliedTabId = null;
    squareAppliedSize = 0;
  }
  if (tid === null) return;
  if (wasSquare) {
    viewportCache.delete(tid);
    try {
      await chrome.debugger.sendCommand({ tabId: tid }, 'Emulation.clearDeviceMetricsOverride');
    } catch {
      // Ignore if tab already closed/navigating.
    }
  }
  try {
    await chrome.debugger.detach({ tabId: tid });
  } catch {
    // Already detached or tab closed.
  }
}

async function ensureCdpAttached(tabId: number): Promise<boolean> {
  if (cdpAttachedTabId === tabId) return true;
  if (cdpAttaching && cdpAttaching.tabId === tabId) {
    return cdpAttaching.promise;
  }
  await detachCdp();
  const promise = (async (): Promise<boolean> => {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      cdpAttachedTabId = tabId;
      lastError = null;
      if (squareViewport && streamingActive && boundTabId === tabId) {
        await syncSquareViewportOverride(true);
      } else {
        // Pre-warm CSS viewport metrics in the background so the first wheel/click has zero lookup stall.
        void refreshTabCssViewport(tabId);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If a stale debugger session lingered across an extension reload, detach once and retry cleanly.
      if (/already attached/i.test(msg)) {
        try {
          await chrome.debugger.detach({ tabId });
          await chrome.debugger.attach({ tabId }, '1.3');
          cdpAttachedTabId = tabId;
          lastError = null;
          if (squareViewport && streamingActive && boundTabId === tabId) {
            await syncSquareViewportOverride(true);
          } else {
            void refreshTabCssViewport(tabId);
          }
          return true;
        } catch { /* fall through */ }
      }
      cdpAttachedTabId = null;
      lastError = msg;
      return false;
    } finally {
      if (cdpAttaching && cdpAttaching.tabId === tabId) {
        cdpAttaching = null;
      }
      void broadcastState();
    }
  })();
  cdpAttaching = { tabId, promise };
  return promise;
}

function shouldDeferCdpForCastPopup(forceImmediate = false): boolean {
  if (forceImmediate) return false;
  // Calling chrome.debugger.attach() displays Chrome's browser-wide debugging infobar,
  // which immediately closes any open extension action popup before the user can scan
  // the Cast QR code. Keep CDP deferred while the popup is open (unless already attached
  // to this tab, or the phone has connected and needs Square 1:1 immediately); CDP will
  // attach automatically as soon as the popup closes, Square is requested remotely, or
  // the first remote input event arrives.
  if (!castActive || popupPorts.size === 0 || cdpAttachedTabId === boundTabId) return false;
  if (castState !== 'connected') return true;
  return !squareViewport;
}

async function syncCaptureAntiLock(forceReinstate = false): Promise<void> {
  let desired: number | null = streamingActive && boundTabId !== null ? boundTabId : null;
  if (desired !== null) {
    if (squareResyncTimer !== null) {
      desired = null;
    } else {
      const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(desired);
      if (!streamingActive || boundTabId !== desired || squareResyncTimer !== null || (sameWindow && active)) {
        desired = null;
      }
    }
  }
  if (antiLockTabId !== null && antiLockTabId !== desired) {
    const prev = antiLockTabId;
    antiLockTabId = null;
    await stopCaptureAntiLockOnTab(prev);
  }
  if (desired !== null && (antiLockTabId !== desired || forceReinstate)) {
    antiLockTabId = desired;
    await startCaptureAntiLockOnTab(desired);
  }
}

async function syncCdpLifecycle(forceImmediate = false): Promise<void> {
  const needCdp = (inputMode === 'cdp' || squareViewport) && streamingActive && boundTabId !== null;
  if (needCdp && boundTabId !== null) {
    if (shouldDeferCdpForCastPopup(forceImmediate)) {
      void syncCaptureAntiLock();
      return;
    }
    const ok = await ensureCdpAttached(boundTabId);
    if (ok) {
      await syncSquareViewportOverride();
    }
  } else if (cdpAttachedTabId !== null) {
    await detachCdp();
    void broadcastState();
  }
  void syncCaptureAntiLock();
}

async function refreshTabCssViewport(tabId: number): Promise<ViewportEntry> {
  if (viewportRefreshing.has(tabId)) return viewportCache.get(tabId) ?? { w: 1280, h: 720, ts: 0 };
  viewportRefreshing.add(tabId);
  try {
    const now = Date.now();
    if (cdpAttachedTabId === tabId) {
      const metrics = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics') as CdpLayoutMetrics | undefined;
      const v = metrics?.cssVisualViewport || metrics?.visualViewport || metrics?.cssLayoutViewport || metrics?.layoutViewport;
      const w = Math.max(1, Number(v?.clientWidth) || 1280);
      const h = Math.max(1, Number(v?.clientHeight) || 720);
      const entry: ViewportEntry = { w, h, ts: now };
      viewportCache.set(tabId, entry);
      return entry;
    }
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (): { w: number; h: number } => ({ w: window.innerWidth || 1280, h: window.innerHeight || 720 }),
    });
    const w = Math.max(1, Number(res?.result?.w) || 1280);
    const h = Math.max(1, Number(res?.result?.h) || 720);
    const entry: ViewportEntry = { w, h, ts: now };
    viewportCache.set(tabId, entry);
    return entry;
  } catch {
    return viewportCache.get(tabId) ?? { w: 1280, h: 720, ts: 0 };
  } finally {
    viewportRefreshing.delete(tabId);
  }
}

async function getTabCssViewport(tabId: number): Promise<{ w: number; h: number }> {
  const cached = viewportCache.get(tabId);
  const now = Date.now();
  // Return cached viewport immediately so 60-120Hz wheel/move never stalls on Page.getLayoutMetrics;
  // refresh asynchronously in the background if stale (> 8s).
  if (cached) {
    if (now - cached.ts > 8000) {
      void refreshTabCssViewport(tabId);
    }
    return { w: cached.w, h: cached.h };
  }
  const fresh = await refreshTabCssViewport(tabId);
  return { w: fresh.w, h: fresh.h };
}

function cdpModifiers(msg: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  return (msg.altKey ? 1 : 0)
    | (msg.ctrlKey ? 2 : 0)
    | (msg.metaKey ? 4 : 0)
    | (msg.shiftKey ? 8 : 0);
}

function cdpButtonName(button: number | undefined): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

// Mirror native OS trackpad axis-latching before dispatching wheel events (both CDP and DOM):
// Blink treats even 1px of `deltaX` alongside `deltaY` as a horizontal scroll over
// `overflow-x: auto` / `scroll-snap-type: x` carousels and drops vertical chaining.
function latchWheelAxes(rawDx: number, rawDy: number): { dx: number; dy: number } {
  const now = Date.now();
  if (now - wheelAxisAt > WHEEL_LATCH_IDLE_MS) {
    wheelAxisLatch = null;
    wheelAccX = 0;
    wheelAccY = 0;
    wheelBufX = 0;
    wheelBufY = 0;
    wheelOppAcc = 0;
  }
  wheelAxisAt = now;
  const ax = Math.abs(rawDx);
  const ay = Math.abs(rawDy);
  if (ax === 0 && ay === 0) return { dx: 0, dy: 0 };

  if (wheelAxisLatch === null) {
    wheelAccX += ax;
    wheelAccY += ay;
    wheelBufX += rawDx;
    wheelBufY += rawDy;
    if (Math.max(wheelAccX, wheelAccY) >= WHEEL_LATCH_COMMIT_PX) {
      if (wheelAccY >= wheelAccX * 1.5) wheelAxisLatch = 'y';
      else if (wheelAccX >= wheelAccY * 1.5) wheelAxisLatch = 'x';
      else if ((wheelAccX >= 8 && wheelAccY >= 8) || Math.max(wheelAccX, wheelAccY) >= 10) {
        wheelAxisLatch = 'free';
      }
    }
    if (wheelAxisLatch === null) {
      return { dx: 0, dy: 0 };
    }
    const bx = wheelBufX;
    const by = wheelBufY;
    wheelBufX = 0;
    wheelBufY = 0;
    if (wheelAxisLatch === 'y') return { dx: 0, dy: by };
    if (wheelAxisLatch === 'x') return { dx: bx, dy: 0 };
    return { dx: bx, dy: by };
  } else if (wheelAxisLatch === 'y') {
    if (ax > ay * 2) {
      wheelOppAcc += ax;
      if (wheelOppAcc >= WHEEL_LATCH_BREAK_PX) {
        wheelAxisLatch = 'x';
        wheelOppAcc = 0;
      }
    } else {
      wheelOppAcc = 0;
    }
  } else if (wheelAxisLatch === 'x') {
    if (ay > ax * 2) {
      wheelOppAcc += ay;
      if (wheelOppAcc >= WHEEL_LATCH_BREAK_PX) {
        wheelAxisLatch = 'y';
        wheelOppAcc = 0;
      }
    } else {
      wheelOppAcc = 0;
    }
  }

  if (wheelAxisLatch === 'y') return { dx: 0, dy: rawDy };
  if (wheelAxisLatch === 'x') return { dx: rawDx, dy: 0 };
  return { dx: rawDx, dy: rawDy };
}

async function dispatchCdpInput(tabId: number, msg: LiveTabInputEvent): Promise<void> {
  const attached = await ensureCdpAttached(tabId);
  if (!attached) {
    // If CDP couldn't attach (e.g. Chrome DevTools is open on this tab), fall back to DOM replay so clicks still work.
    await dispatchDomInput(tabId, msg);
    return;
  }

  if (msg.kind === 'move' || msg.kind === 'down' || msg.kind === 'up') {
    const modifiers = cdpModifiers(msg);
    const vp = await getTabCssViewport(tabId);
    const x = Math.max(0, Math.min(vp.w - 1, Math.round(msg.u * vp.w)));
    const y = Math.max(0, Math.min(vp.h - 1, Math.round(msg.v * vp.h)));
    const buttons = typeof msg.buttons === 'number' ? msg.buttons : 0;

    if (msg.kind === 'move') {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: buttons ? cdpButtonName(msg.button) : 'none',
        buttons,
        modifiers,
      });
    } else if (msg.kind === 'down') {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: cdpButtonName(msg.button),
        buttons: buttons || 1,
        clickCount: Math.max(1, Number(msg.clickCount) || 1),
        modifiers,
      });
    } else {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: cdpButtonName(msg.button),
        buttons,
        clickCount: Math.max(1, Number(msg.clickCount) || 1),
        modifiers,
      });
    }
    return;
  }

  if (msg.kind === 'wheel') {
    const modifiers = cdpModifiers(msg);
    const vp = await getTabCssViewport(tabId);
    const x = Math.max(0, Math.min(vp.w - 1, Math.round(msg.u * vp.w)));
    const y = Math.max(0, Math.min(vp.h - 1, Math.round(msg.v * vp.h)));
    const dx = Number(msg.deltaX) || 0;
    const dy = Number(msg.deltaY) || 0;
    if (dx === 0 && dy === 0) return;
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: dx,
      deltaY: dy,
      modifiers,
    });
    return;
  }

  if (msg.kind === 'text') {
    const text = typeof msg.text === 'string' ? msg.text : '';
    if (!text) return;
    await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text });
    return;
  }

  if (msg.kind === 'blur') {
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: '(() => { let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; if (el && el !== document.body && el !== document.documentElement && el.blur) el.blur(); })()',
      });
    } catch { /* ignore */ }
    lastCastFocus = { editable: false, inputType: '', inputMode: '', enterKeyHint: '', multiline: false };
    return;
  }

  if (msg.kind === 'keydown' || msg.kind === 'keyup') {
    const modifiers = cdpModifiers(msg);
    const key = typeof msg.key === 'string' ? msg.key : '';
    const code = typeof msg.code === 'string' ? msg.code : '';
    const vk = Number(msg.keyCode) || 0;
    const hasModifierChord = Boolean(msg.ctrlKey || msg.altKey || msg.metaKey);

    if (msg.kind === 'keydown') {
      let text = '';
      if (!hasModifierChord) {
        if (key === 'Enter') text = '\r';
        else if (key.length === 1) text = key;
      }
      // Omit `nativeVirtualKeyCode`: `vk` is a Windows VK code (`event.keyCode`), not
      // an OS hardware scancode — passing `16` (Shift) as `nativeVirtualKeyCode` on
      // macOS collides with native macOS key codes / browser accelerators.
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown',
        key,
        code,
        windowsVirtualKeyCode: vk,
        text: text || undefined,
        unmodifiedText: text || undefined,
        modifiers,
        autoRepeat: Boolean(msg.repeat),
      });
    } else {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: vk,
        modifiers,
      });
    }
  }
}

async function dispatchDomInput(tabId: number, msg: LiveTabInputEvent): Promise<void> {
  const envelope: DomInputEnvelope = { __ghostDomInput: true, payload: msg };
  try {
    await chrome.tabs.sendMessage(tabId, envelope);
    return;
  } catch {
    // Agent not yet injected (or tab just navigated) — inject once and retry.
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['target-dom-agent.js'],
  });
  await chrome.tabs.sendMessage(tabId, envelope);
}

async function pumpInputQueue(): Promise<void> {
  if (inputBusy) return;
  inputBusy = true;
  try {
    while (inputQueue.length > 0 || pendingWheel !== null || pendingMove !== null) {
      let next: LiveTabInputEvent | null = null;
      if (inputQueue.length > 0) {
        // Flush any accumulated wheel/move before discrete clicks or keys to preserve exact ordering.
        if (pendingWheel !== null) {
          next = pendingWheel;
          pendingWheel = null;
        } else if (pendingMove !== null && (inputQueue[0].kind === 'down' || inputQueue[0].kind === 'up')) {
          next = pendingMove;
          pendingMove = null;
        } else {
          next = inputQueue.shift() ?? null;
        }
      } else if (pendingWheel !== null) {
        // Prioritize coalesced scroll over stale hover moves so wheel scrolling stays instant with zero post-scroll tail.
        next = pendingWheel;
        pendingWheel = null;
        pendingMove = null;
      } else {
        next = pendingMove;
        pendingMove = null;
      }
      if (!next || boundTabId === null) continue;
      const tabId = boundTabId;
      const mode = inputMode;
      try {
        if (mode === 'cdp') {
          await dispatchCdpInput(tabId, next);
        } else {
          await dispatchDomInput(tabId, next);
        }
        if (next.kind === 'up' && (next.button === 0 || next.button === undefined)) {
          scheduleCastFocusProbe(tabId, true, 30);
          scheduleCastEditableRectsSync(tabId, 200, false);
        } else if (next.kind === 'wheel') {
          scheduleCastEditableRectsSync(tabId, 240, false);
        } else if (next.kind === 'keydown' && (next.key === 'Enter' || next.key === 'Escape' || next.key === 'Tab')) {
          scheduleCastFocusProbe(tabId, false, 60);
          scheduleCastEditableRectsSync(tabId, 200, false);
        } else if (next.kind === 'blur') {
          cancelFocusProbes();
          lastCastFocus = { editable: false, inputType: '', inputMode: '', enterKeyHint: '', multiline: false };
        }
        if (lastError !== null) {
          lastError = null;
          void broadcastState();
        }
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (text !== lastError) {
          lastError = text;
          void broadcastState();
        }
      }
    }
  } finally {
    inputBusy = false;
  }
}

function enqueueInput(msg: LiveTabInputEvent): void {
  if (boundTabId === null) return;
  if (msg.kind === 'move') {
    pendingMove = msg;
  } else if (msg.kind === 'wheel') {
    const { dx, dy } = latchWheelAxes(Number(msg.deltaX) || 0, Number(msg.deltaY) || 0);
    if (dx === 0 && dy === 0) return;
    if (pendingWheel !== null) {
      // Sum all wheel deltas arriving while CDP/DOM is busy into a single zero-backlog dispatch.
      pendingWheel = {
        ...msg,
        deltaX: wheelAxisLatch === 'y' ? 0 : (Number(pendingWheel.deltaX) || 0) + dx,
        deltaY: wheelAxisLatch === 'x' ? 0 : (Number(pendingWheel.deltaY) || 0) + dy,
      };
    } else {
      pendingWheel = { ...msg, deltaX: dx, deltaY: dy };
    }
  } else {
    inputQueue.push(msg);
  }
  void pumpInputQueue();
}

async function handleCommand(
  raw: unknown,
  senderTabId: number | null,
  senderPort: chrome.runtime.Port | null = null,
): Promise<void> {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as ClientToBgMessage;
  switch (msg.type) {
    case 'get-state':
    case 'refresh-tabs':
      await broadcastState();
      break;

    case 'set-mode': {
      const next: LiveTabInputMode = msg.mode === 'cdp' ? 'cdp' : 'dom';
      if (next !== inputMode) {
        inputMode = next;
        // Switching to DOM mode explicitly disables the Chrome debugger banner, so clear CDP viewport override too.
        if (next === 'dom' && squareViewport) {
          squareViewport = false;
        }
        lastError = null;
        await chrome.storage.local.set({ [MODE_STORAGE_KEY]: next }).catch(() => {});
        await syncCdpLifecycle();
      }
      await broadcastState();
      break;
    }

    case 'set-viewport': {
      cancelSquareResync();
      const nextSquare = Boolean(msg.square);
      const forceResync = Boolean(msg.forceResync);
      const rawSize = Number(msg.size);
      if (Number.isFinite(rawSize) && rawSize > 0) {
        squareViewportSize = Math.round(Math.min(SQUARE_VIEWPORT_MAX, Math.max(SQUARE_VIEWPORT_MIN, rawSize)));
      }
      squareViewport = nextSquare;
      lastError = null;
      await syncCdpLifecycle(Boolean(msg.fromCastRemote) || forceResync);
      if (cdpAttachedTabId !== null && cdpAttachedTabId === boundTabId) {
        if (nextSquare && (forceResync || squareAppliedTabId === boundTabId)) {
          await resyncSquareViewportOverride(boundTabId, true);
        } else {
          await syncSquareViewportOverride(true);
        }
      }
      await broadcastState();
      break;
    }

    case 'resync-viewport': {
      if (squareViewport && streamingActive && boundTabId !== null && cdpAttachedTabId === boundTabId) {
        await resyncSquareViewportOverride(boundTabId, true);
      }
      break;
    }

    case 'capture-picking': {
      capturePicking = Boolean(msg.active);
      if (capturePicking) {
        capturePickStartedAt = Date.now();
        captureSenderTabId = typeof senderTabId === 'number' ? senderTabId : null;
        captureReturnTabId = captureSenderTabId;
        activatedDuringPickTabId = null;
        captureAutoBindUntil = 0;
      } else {
        captureReturnTabId = null;
        stopTabHighlight(null, { restore: true });
      }
      break;
    }

    case 'capture-started': {
      capturePicking = false;
      streamingActive = true;
      lastError = null;
      if (typeof senderTabId === 'number') captureSenderTabId = senderTabId;
      stopTabHighlight(null, { restore: true });
      if (typeof msg.boundTabId === 'number') {
        captureAutoBindUntil = 0;
        await bindTabInternal(msg.boundTabId);
        scheduleReturnFocusToSender(msg.boundTabId, senderTabId);
      } else {
        const surface = typeof msg.displaySurface === 'string' ? msg.displaySurface : '';
        if (surface === 'window' || surface === 'monitor') {
          // Capturing a desktop application window or entire screen (not a Chrome tab):
          // unbind any previously bound tab & detach CDP so clicks never forward to the old tab.
          captureAutoBindUntil = 0;
          captureReturnTabId = null;
          activatedDuringPickTabId = null;
          await bindTabInternal(null);
        } else {
          // Keep a window after capture resolves in case Chrome fires tabs.onActivated slightly
          // after getDisplayMedia() resolves in the Ghost Cube tab.
          captureAutoBindUntil = Date.now() + 2500;
          await autoPickCapturedTab(
            typeof msg.label === 'string' ? msg.label : '',
            surface,
            senderTabId,
          );
        }
      }
      await syncCdpLifecycle();
      await broadcastState();
      break;
    }

    case 'set-streaming': {
      streamingActive = Boolean(msg.active) || castActive;
      if (!streamingActive) {
        capturePicking = false;
        captureAutoBindUntil = 0;
        captureReturnTabId = null;
        stopTabHighlight(null, { restore: true });
        clearInputQueues();
        lastError = null;
      }
      await syncCdpLifecycle();
      await broadcastState();
      break;
    }

    case 'bind-tab': {
      const nextId = typeof msg.tabId === 'number' ? msg.tabId : null;
      captureAutoBindUntil = 0;
      await bindTabInternal(nextId);
      await broadcastState();
      break;
    }

    case 'unbind-tab': {
      clearInputQueues();
      await detachCdp();
      boundTabId = null;
      lastError = null;
      viewportCache.clear();
      viewportRefreshing.clear();
      await broadcastState();
      break;
    }

    case 'open-and-capture': {
      const requestId = typeof msg.requestId === 'number' ? msg.requestId : 0;
      const reply = (payload: OpenAndCaptureResult): void => {
        if (!senderPort) return;
        postToPage(senderPort, { type: 'open-and-capture-result', requestId, ...payload });
      };
      const url = typeof msg.url === 'string' ? msg.url.trim() : '';
      if (!isCapturableUrl(url)) {
        reply({ error: 'Invalid URL' });
        return;
      }

      let senderTab: chrome.tabs.Tab | null = null;
      if (typeof senderTabId === 'number') {
        try {
          senderTab = await chrome.tabs.get(senderTabId);
        } catch { /* ignore */ }
      }

      // Open the URL in a background tab pinned at index 0 so it sits at the very top of Chrome's tab picker.
      const createOpts: chrome.tabs.CreateProperties = { url, active: false, index: 0 };
      if (senderTab && typeof senderTab.windowId === 'number') {
        createOpts.windowId = senderTab.windowId;
      }
      let targetTab: chrome.tabs.Tab | null = null;
      try {
        targetTab = await chrome.tabs.create(createOpts);
      } catch (err) {
        reply({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (!targetTab || typeof targetTab.id !== 'number') {
        reply({ error: 'Could not open tab' });
        return;
      }
      const targetTabId = targetTab.id;

      captureAutoBindUntil = 0;
      await bindTabInternal(targetTabId);
      void broadcastState();

      // Blocking startup: wait for the tab's real title & favicon and paint Frame ON + ▶ Title
      // BEFORE opening the picker so frame 1 already shows the highlighted real favicon (no globe).
      const preparedHighlight = await prepareTabHighlight(targetTabId);
      if (preparedHighlight) {
        await new Promise((r) => setTimeout(r, 60));
      }

      // Use chrome.desktopCapture with ['tab'] ONLY so Chrome hides "Window" and "Entire Screen" tabs.
      if (!chrome.desktopCapture || typeof chrome.desktopCapture.chooseDesktopMedia !== 'function' || !senderTab || typeof senderTab.id !== 'number') {
        beginTabHighlightAnimation(preparedHighlight);
        reply({ fallback: true, tabId: targetTabId });
        return;
      }

      // Refresh senderTab so its index/url are up to date after inserting index 0.
      const origSenderId = senderTab.id;
      try {
        senderTab = await chrome.tabs.get(origSenderId);
      } catch { /* keep previous */ }

      capturePicking = true;
      capturePickStartedAt = Date.now();
      captureSenderTabId = origSenderId;
      captureReturnTabId = origSenderId;
      activatedDuringPickTabId = null;

      try {
        chrome.desktopCapture.chooseDesktopMedia(['tab'], senderTab, (streamId) => {
          capturePicking = false;
          const runtimeErr = chrome.runtime.lastError;
          if (runtimeErr) {
            reply({ fallback: true, tabId: targetTabId, error: runtimeErr.message });
            return;
          }
          if (!streamId) {
            // User canceled the picker -> stop highlight and close the unused background tab we just created.
            captureReturnTabId = null;
            stopTabHighlight(targetTabId, { restore: false });
            void (async () => {
              try { await chrome.tabs.remove(targetTabId); } catch { /* ignore */ }
              if (boundTabId === targetTabId) {
                boundTabId = null;
                await detachCdp();
              }
              await broadcastState();
              reply({ canceled: true, tabId: null });
            })();
            return;
          }
          stopTabHighlight(targetTabId, { restore: true });
          // Chrome switches focus to the chosen tab as soon as desktopCapture starts;
          // return focus to the Ghost Cube tab right away (and again on capture-started).
          setTimeout(() => focusTabById(origSenderId), 80);
          reply({ streamId, tabId: targetTabId });
        });
        // Start the intro 3× blink ONLY AFTER the picker dialog has been triggered (+ settle delay)
        // so the user actually sees the full intro flash inside the dialog!
        beginTabHighlightAnimation(preparedHighlight);
      } catch (err) {
        capturePicking = false;
        beginTabHighlightAnimation(preparedHighlight);
        reply({ fallback: true, tabId: targetTabId, error: err instanceof Error ? err.message : String(err) });
      }
      break;
    }

    case 'open-url': {
      const url = typeof msg.url === 'string' ? msg.url.trim() : '';
      if (!isCapturableUrl(url)) return;
      let targetTab: chrome.tabs.Tab | null = null;
      if (msg.reuseBound && boundTabId !== null) {
        try {
          targetTab = (await chrome.tabs.update(boundTabId, { url })) ?? null;
        } catch {
          targetTab = null;
        }
      }
      if (!targetTab) {
        const createOpts: chrome.tabs.CreateProperties = { url, active: false };
        if (typeof senderTabId === 'number') {
          try {
            const senderTab = await chrome.tabs.get(senderTabId);
            if (typeof senderTab.windowId === 'number') createOpts.windowId = senderTab.windowId;
          } catch { /* ignore */ }
        }
        targetTab = await chrome.tabs.create(createOpts);
      }
      if (targetTab && typeof targetTab.id === 'number') {
        await bindTabInternal(targetTab.id);
      }
      await broadcastState();
      break;
    }

    case 'navigate': {
      if (boundTabId === null) return;
      try {
        if (msg.action === 'back') await chrome.tabs.goBack(boundTabId);
        else if (msg.action === 'forward') await chrome.tabs.goForward(boundTabId);
        else if (msg.action === 'reload') await chrome.tabs.reload(boundTabId);
        else if (msg.action === 'goto' && isCapturableUrl(msg.url)) {
          await chrome.tabs.update(boundTabId, { url: msg.url });
        }
        viewportCache.delete(boundTabId);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await broadcastState();
      break;
    }

    case 'input':
      enqueueInput(msg);
      break;

    case 'cast-set-app-url': {
      const rawUrl = typeof msg.appUrl === 'string' ? msg.appUrl.trim() : '';
      if (/^https?:\/\//i.test(rawUrl)) {
        castAppUrl = rawUrl;
        void chrome.storage.local.set({ [CAST_APP_URL_KEY]: castAppUrl }).catch(() => {});
        await broadcastState();
      }
      break;
    }

    case 'cast-start': {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : null;
      const rawAppUrl = typeof msg.appUrl === 'string' && /^https?:\/\//i.test(msg.appUrl.trim())
        ? msg.appUrl.trim()
        : castAppUrl;
      if (tabId === null) {
        castError = 'Unable to capture this tab.';
        castErrorDetails = `stage: cast-start\nMissing target tab ID.\ntimestamp: ${new Date().toISOString()}`;
        castState = 'error';
        await broadcastState();
        break;
      }
      castAppUrl = rawAppUrl;
      void chrome.storage.local.set({ [CAST_APP_URL_KEY]: castAppUrl }).catch(() => {});
      castActive = true;
      castTabId = tabId;
      castState = 'waiting';
      castError = null;
      castErrorDetails = null;
      streamingActive = true;
      lastError = null;

      await bindTabInternal(tabId);
      await syncCdpLifecycle();
      if (squareViewport && cdpAttachedTabId === tabId) {
        await syncSquareViewportOverride();
      }
      void broadcastState();

      let boundTabSummary: LiveTabCandidate | null = null;
      try {
        const t = await chrome.tabs.get(tabId);
        boundTabSummary = summarizeTab(t);
      } catch { /* ignore */ }

      try {
        const op = await ensureOffscreenPort();
        postToOffscreen(op, {
          type: 'cast-start',
          tabId,
          appUrl: castAppUrl,
          meta: buildExtensionCastMeta(boundTabSummary),
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        castActive = false;
        castTabId = null;
        castState = 'error';
        castError = errMsg;
        castErrorDetails = `stage: ensureOffscreenPort\n${errMsg}\ntabId: ${tabId}\ntimestamp: ${new Date().toISOString()}`;
      }
      await broadcastState();
      break;
    }

    case 'cast-stop': {
      await stopExtensionCast(true);
      break;
    }

    case 'cast-popup-stream-id-result': {
      const entry = pendingPopupStreamResolvers.get(msg.reqId);
      if (entry) {
        pendingPopupStreamResolvers.delete(msg.reqId);
        clearTimeout(entry.timer);
        entry.resolve({
          streamId: typeof msg.streamId === 'string' && msg.streamId ? msg.streamId : null,
          error: typeof msg.error === 'string' && msg.error ? msg.error : null,
        });
      }
      break;
    }

    case 'cast-manual-offer': {
      if (!castActive || !offscreenPort) {
        if (senderPort) {
          postToPopup(senderPort, { type: 'cast-manual-offer-result', offer: null, error: 'Cast not active.' });
        }
        break;
      }
      pendingManualOfferResolvers.push((res) => {
        if (senderPort) {
          postToPopup(senderPort, { type: 'cast-manual-offer-result', ...res });
        }
      });
      postToOffscreen(offscreenPort, { type: 'cast-manual-offer' });
      break;
    }

    case 'cast-manual-answer': {
      if (!castActive || !offscreenPort || typeof msg.answer !== 'string') {
        if (senderPort) {
          postToPopup(senderPort, { type: 'cast-manual-answer-result', ok: false });
        }
        break;
      }
      pendingManualAnswerResolvers.push((ok) => {
        if (senderPort) {
          postToPopup(senderPort, { type: 'cast-manual-answer-result', ok });
        }
      });
      postToOffscreen(offscreenPort, { type: 'cast-manual-answer', answer: msg.answer });
      break;
    }
  }
}

function handleOffscreenMessage(port: chrome.runtime.Port, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as OffscreenToBgMessage;

  switch (msg.type) {
    case 'cast-request-stream-id': {
      const reqId = msg.reqId;
      const requestedTabId = typeof msg.tabId === 'number' ? msg.tabId : castTabId;
      void (async () => {
        const reply = (
          payload: Omit<Extract<BgToOffscreenMessage, { type: 'cast-stream-id' }>, 'type' | 'reqId'>,
        ): void => {
          postToOffscreen(port, { type: 'cast-stream-id', reqId, ...payload });
        };
        const diag: StreamIdDiag = {
          version: EXTENSION_VERSION,
          tabId: requestedTabId,
          cdpAttached: cdpAttachedTabId !== null && cdpAttachedTabId === requestedTabId,
          squareViewport,
          inputMode,
          capturedTabs: [],
        };
        try {
          if (typeof chrome.tabCapture?.getCapturedTabs === 'function') {
            const captured = await new Promise<chrome.tabCapture.CaptureInfo[]>((resolve) => {
              chrome.tabCapture.getCapturedTabs((list) => {
                void chrome.runtime.lastError;
                resolve(Array.isArray(list) ? list : []);
              });
            });
            diag.capturedTabs = captured;
          }
        } catch { /* ignore */ }

        if (typeof requestedTabId !== 'number') {
          reply({
            streamId: null,
            error: 'No target tab selected for casting.',
            details: `stage: getMediaStreamId\nNo target tab selected.\ntimestamp: ${new Date().toISOString()}`,
            diag,
          });
          return;
        }

        let tab: chrome.tabs.Tab | null = null;
        try {
          tab = await chrome.tabs.get(requestedTabId);
        } catch (err) {
          const msgText = err instanceof Error ? err.message : String(err);
          reply({
            streamId: null,
            error: 'Target tab is no longer open.',
            details: `stage: chrome.tabs.get\n${msgText}\ntabId: ${requestedTabId}\ntimestamp: ${new Date().toISOString()}`,
            diag,
          });
          return;
        }

        diag.tabUrl = tab?.url || '';
        diag.tabStatus = tab?.status || '';
        diag.tabActive = Boolean(tab?.active);
        diag.tabIncognito = Boolean(tab?.incognito);

        if (!isCapturableUrl(diag.tabUrl)) {
          reply({
            streamId: null,
            error: 'Tab navigated to a non-capturable page.',
            details: `stage: validateTabUrl\nTab URL is not HTTP/HTTPS: ${diag.tabUrl || '(empty)'}\ntabId: ${requestedTabId}\ntimestamp: ${new Date().toISOString()}`,
            diag,
          });
          return;
        }

        // Mint a fresh single-use streamId in the background worker immediately before
        // offscreen.js calls getUserMedia() (~1-2ms round-trip, so the ID never expires).
        const swAttempt = await new Promise<{ streamId: string | null; error: string | null }>((resolve) => {
          try {
            chrome.tabCapture.getMediaStreamId({ targetTabId: requestedTabId }, (id) => {
              const err = chrome.runtime.lastError;
              if (err) resolve({ streamId: null, error: err.message ?? 'Unknown runtime error' });
              else if (!id) resolve({ streamId: null, error: 'Tab capture returned an empty stream ID.' });
              else resolve({ streamId: id, error: null });
            });
          } catch (err) {
            resolve({ streamId: null, error: err instanceof Error ? err.message : String(err) });
          }
        });

        if (swAttempt.streamId) {
          diag.streamIdSource = 'background';
          reply({ streamId: swAttempt.streamId, diag });
          return;
        }

        // Fallback: if an extension popup is currently open, try minting from the popup context.
        let popupErr: string | null = null;
        const popupPort = popupPorts.values().next().value;
        if (popupPort) {
          const pReqId = nextPopupStreamReqId++;
          const popupAttempt = await new Promise<{ streamId: string | null; error: string | null }>((resolve) => {
            const timer = setTimeout(() => {
              pendingPopupStreamResolvers.delete(pReqId);
              resolve({ streamId: null, error: 'Timed out waiting for popup stream ID fallback.' });
            }, 1500);
            pendingPopupStreamResolvers.set(pReqId, { resolve, timer });
            try {
              popupPort.postMessage({ type: 'cast-request-popup-stream-id', reqId: pReqId, tabId: requestedTabId } satisfies BgToPopupMessage);
            } catch (err) {
              clearTimeout(timer);
              pendingPopupStreamResolvers.delete(pReqId);
              resolve({ streamId: null, error: err instanceof Error ? err.message : String(err) });
            }
          });
          if (popupAttempt.streamId) {
            diag.streamIdSource = 'popup';
            reply({ streamId: popupAttempt.streamId, diag });
            return;
          }
          popupErr = popupAttempt.error;
        }

        const rawErr = swAttempt.error || popupErr || 'Unable to capture this tab.';
        const friendlyErr = /not been invoked|activeTab/i.test(rawErr)
          ? 'Tab capture permission expired — click the extension icon on this tab and press Retry.'
          : rawErr;
        const detailLines = [
          'stage: chrome.tabCapture.getMediaStreamId',
          `background error: ${swAttempt.error || 'none'}`,
          ...(popupErr ? [`popup fallback error: ${popupErr}`] : []),
          `tabId: ${requestedTabId}`,
          `tabUrl: ${diag.tabUrl}`,
          `tabState: status=${diag.tabStatus}, active=${diag.tabActive}, incognito=${diag.tabIncognito}`,
          `capturedTabs: ${diag.capturedTabs.length ? diag.capturedTabs.map((t) => `tab=${t.tabId}:${t.status}`).join(', ') : 'none'}`,
          `bridge: mode=${inputMode}, cdpAttached=${diag.cdpAttached}, square=${squareViewport}`,
          `timestamp: ${new Date().toISOString()}`,
        ];
        reply({
          streamId: null,
          error: friendlyErr,
          details: detailLines.join('\n'),
          diag,
        });
      })();
      break;
    }

    case 'cast-dc-open':
      if (castTabId !== null) {
        scheduleCastEditableRectsSync(castTabId, 60, true);
      }
      break;

    case 'cast-stream-live':
      // Phone already scanned the QR code and tab capture started: attach CDP and
      // apply Square 1:1 immediately, then bounce once after Chrome's debugging infobar
      // finishes animating so the captured video surface snaps cleanly to 1:1.
      void (async () => {
        await syncCdpLifecycle(true);
        if (squareViewport && castTabId !== null && boundTabId === castTabId && cdpAttachedTabId === castTabId) {
          scheduleCastSquareResync(castTabId, 420);
        }
        void broadcastState();
      })();
      break;

    case 'cast-status': {
      const prevState = castState;
      castState = msg.state || 'waiting';
      castUrl = msg.url || castUrl;
      castCreds = msg.creds || castCreds;
      castRelays = typeof msg.relays === 'number' ? msg.relays : 0;
      castError = msg.error || null;
      castErrorDetails = msg.errorDetails || (castError ? castError : null);
      if (castState === 'connected' && prevState !== 'connected') {
        void (async () => {
          await syncCdpLifecycle(true);
          if (squareViewport && castTabId !== null && boundTabId === castTabId && cdpAttachedTabId === castTabId) {
            scheduleCastSquareResync(castTabId, 380);
          }
          if (castTabId !== null) {
            scheduleCastEditableRectsSync(castTabId, 120, true);
          }
          void broadcastState();
        })();
      }
      void broadcastState();
      break;
    }

    case 'cast-error':
      castActive = false;
      castTabId = null;
      castState = 'error';
      castError = msg.error || 'Cast failed.';
      castErrorDetails = msg.details || castError;
      void broadcastState();
      break;

    case 'cast-stopped':
      void stopExtensionCast(true);
      break;

    case 'cast-input':
      if (msg.event) enqueueInput(msg.event);
      break;

    case 'cast-navigate':
      void handleCommand({ type: 'navigate', action: msg.action, url: msg.url }, null);
      break;

    case 'cast-square':
      void handleCommand({
        type: 'set-viewport',
        square: msg.enabled,
        size: msg.size,
        forceResync: Boolean(msg.forceResync),
        fromCastRemote: true,
      }, null);
      break;

    case 'cast-manual-offer-result': {
      const res: ManualOfferResult = {
        offer: msg.offer ?? null,
        ...(msg.error ? { error: msg.error } : {}),
        ...(msg.details ? { details: msg.details } : {}),
      };
      for (const fn of pendingManualOfferResolvers.splice(0)) fn(res);
      break;
    }

    case 'cast-manual-answer-result':
      for (const fn of pendingManualAnswerResolvers.splice(0)) fn(Boolean(msg.ok));
      break;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === PORT_PAGE) {
    const senderTabId = port.sender?.tab?.id ?? null;
    pagePorts.set(port, senderTabId);
    port.onMessage.addListener((msg) => {
      void handleCommand(msg, senderTabId, port);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      pagePorts.delete(port);
      if (pagePorts.size === 0 && !castActive) {
        streamingActive = false;
        stopTabHighlight(null, { restore: true });
        void detachCdp();
      }
    });
    void broadcastState();
  } else if (port.name === PORT_POPUP) {
    popupPorts.add(port);
    port.onMessage.addListener((msg) => {
      void handleCommand(msg, null, port);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      popupPorts.delete(port);
      if (castActive && popupPorts.size === 0) {
        void syncCdpLifecycle();
      }
    });
    void broadcastState();
  } else if (port.name === PORT_OFFSCREEN) {
    offscreenPort = port;
    for (const w of offscreenWaiters.splice(0)) w.resolve(port);
    port.onMessage.addListener((msg) => {
      handleOffscreenMessage(port, msg);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (offscreenPort === port) offscreenPort = null;
      if (castActive) {
        void stopExtensionCast(false);
      }
    });
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === cdpAttachedTabId) {
    cdpAttachedTabId = null;
    if (squareAppliedTabId === source.tabId) {
      squareAppliedTabId = null;
      squareAppliedSize = 0;
    }
    if (reason === 'canceled_by_user') {
      // User dismissed Chrome's debugging banner -> cleanly fall back to DOM mode and disable CDP viewport override.
      squareViewport = false;
      if (inputMode === 'cdp') {
        inputMode = 'dom';
        void chrome.storage.local.set({ [MODE_STORAGE_KEY]: 'dom' }).catch(() => {});
      }
    }
    void broadcastState();
  }
});

async function recordTabActivation(tabId: number): Promise<void> {
  const excludedTabIds = getExcludedTabIds();
  if (excludedTabIds.has(tabId)) return;
  const wasPicking = capturePicking;
  const wasWaiting = typeof pickWaitResolver === 'function';
  const wasInWindow = streamingActive && Date.now() <= captureAutoBindUntil;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !isCapturableUrl(tab.url || tab.pendingUrl)) return;
    lastNonGhostActiveTabId = tabId;
    if (typeof pickWaitResolver === 'function') {
      pickWaitResolver(tabId);
    } else if (capturePicking) {
      activatedDuringPickTabId = tabId;
    } else if (wasPicking || wasWaiting || wasInWindow || (streamingActive && Date.now() <= captureAutoBindUntil)) {
      captureAutoBindUntil = 0;
      await bindTabInternal(tabId);
      await broadcastState();
      scheduleReturnFocusToSender(tabId);
    }
  } catch { /* tab closed */ }
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  void recordTabActivation(activeInfo.tabId);
  void syncSquareViewportForTabActivation();
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  if (!capturePicking && typeof pickWaitResolver !== 'function' && !(streamingActive && Date.now() <= captureAutoBindUntil)) return;
  void chrome.tabs.query({ active: true, windowId }).then(([tab]) => {
    if (tab && typeof tab.id === 'number') {
      void recordTabActivation(tab.id);
    }
  }).catch(() => {});
});

// Automatically re-inject bridge-content.js into already-open Ghost Cube tabs after an extension
// install/reload/restart so users never need to refresh existing tabs!
async function reinjectExistingGhostTabs(): Promise<void> {
  try {
    const all = await chrome.tabs.query({});
    for (const tab of all) {
      if (typeof tab.id !== 'number' || !isCapturableUrl(tab.url)) continue;
      try {
        const [check] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (): boolean => Boolean(document.querySelector('svg#cube')),
        });
        if (check?.result) {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['bridge-content.js'],
          });
        }
      } catch {
        // Discarded or restricted tab — skip quietly.
      }
    }
  } catch { /* ignore */ }
}

if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    void reinjectExistingGhostTabs();
  });
}
if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    void reinjectExistingGhostTabs();
  });
}
void reinjectExistingGhostTabs();

chrome.tabs.onRemoved.addListener((tabId) => {
  viewportCache.delete(tabId);
  if (getActiveHighlightTabId() === tabId) {
    stopTabHighlight(tabId, { restore: false });
  }
  if (tabId === lastNonGhostActiveTabId) lastNonGhostActiveTabId = null;
  if (tabId === activatedDuringPickTabId) activatedDuringPickTabId = null;
  if (tabId === castTabId) {
    void stopExtensionCast(true);
  }
  if (tabId === antiLockTabId) {
    antiLockTabId = null;
  }
  if (tabId === boundTabId) {
    cancelSquareResync();
    boundTabWasActivated = false;
    boundTabId = null;
    if (cdpAttachedTabId === tabId) cdpAttachedTabId = null;
    if (squareAppliedTabId === tabId) {
      squareAppliedTabId = null;
      squareAppliedSize = 0;
    }
    void broadcastState();
  } else if (pagePorts.size > 0 || popupPorts.size > 0) {
    void broadcastState();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (getActiveHighlightTabId() === tabId) {
    if (changeInfo.favIconUrl || changeInfo.status === 'complete') {
      void handleActiveHighlightTabUpdate(tabId, changeInfo);
    }
    // Avoid spamming state broadcasts on our own ▶ / ▷ title blink ticks.
    if (changeInfo.title && !changeInfo.status && !changeInfo.url) return;
  }
  if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
    viewportCache.delete(tabId);
    if (changeInfo.status === 'complete' && tabId === boundTabId && streamingActive) {
      if (squareViewport && cdpAttachedTabId === tabId) {
        void syncSquareViewportOverride(true);
      }
      void syncCaptureAntiLock(true);
      scheduleCastEditableRectsSync(tabId, 180, true);
    }
    if (tabId === boundTabId || pagePorts.size > 0 || popupPorts.size > 0) {
      void broadcastState();
    }
  }
});
