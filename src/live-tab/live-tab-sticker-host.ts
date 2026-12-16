// Live browser tab / window / screen capture (`getDisplayMedia`) sticker host.
// - Zero backend: streams any live website tab, video, or app straight into an
//   offscreen `<video>` and composites it onto every Ghost Cube sticker via
//   `drawStickerSceneOverlays` + `makeVideoBitmapBlit`.
// - Composites into `#cube-canvas` when Chrome HTML-in-Canvas is active, OR onto
//   a lightweight transparent `<canvas id="cube-live-tab-overlay">` above `#cube`
//   SVG in Safari / Firefox / Chrome without `#canvas-draw-element`.
// - Uses `requestVideoFrameCallback` when available so static tabs consume near-zero
//   extra paints while animated/video tabs stream smoothly up to 60fps.
// - Direct HTML-sticker-like input bridge: when the optional companion Chrome
//   extension (`extension/`) is connected and bound to a target tab, hovering,
//   clicking, dragging, wheel-scrolling, and pressing keys directly on visible
//   sticker polygons immediately forwards input through the inverse affine UV
//   matrix into the real tab (DOM or CDP mode), while dragging on the black
//   cube body or background twists/orbits the cube normally.

import { STICKER_TEX_SIZE } from '../renderer';
import type { HtmlStickerDraw, HtmlStickerScene } from '../renderer';
import type { LiveTabBridge, LiveTabEditableFocus, LiveTabEditableRect, LiveTabInputEvent } from './live-tab-bridge';
import type {
  CastConnectionState,
  CastHostController,
  CastHostMeta,
  CastReceiverController,
} from '../cast/webrtc-cast';
import {
  acceptAndroidBridgeManualAnswer,
  createAndroidBridgeManualOffer,
  createRemoteBrowserSession,
  discoverRemoteBrowser,
  fetchAndroidBridgeCastStatus,
  isAndroidBrowser,
  startAndroidBridgeCast,
  stopAndroidBridgeCast,
} from './remote-browser-client';
import type {
  AndroidBridgeCastStatus,
  RemoteBrowserBackend,
  RemoteBrowserInputEvent,
  RemoteBrowserSession,
} from './remote-browser-client';
import { createMobileImeProxy } from './mobile-ime-proxy';
import { debugIosKb } from '../dev/ios-kb-debug';

function isAppleTouchDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
}
import {
  DEFAULT_LIVE_TAB_SETTINGS,
  isLiveTabCaptureSupported,
  parseLiveWebsiteUrl,
} from './live-tab-loader';
import type {
  LiveTabOverlaySource,
  LiveTabSnapshotInfo,
  LiveTabState,
  LiveTabStatus,
  LiveTabStickerHost,
  LiveTabStickerSettings,
  LiveTabTransport,
} from './live-tab-loader';
import type { HtmlStickerFit } from '../textures/html-sticker-meta';
import {
  getStickerInteractMode,
  onStickerInteractModeChange,
  setRemoteKeyboardOpen,
} from '../state/app-settings';

export {
  DEFAULT_LIVE_TAB_SETTINGS,
  isLiveTabCaptureSupported,
  parseLiveWebsiteUrl,
};
export type {
  LiveTabOverlaySource,
  LiveTabSnapshotInfo,
  LiveTabState,
  LiveTabStatus,
  LiveTabStickerHost,
  LiveTabStickerSettings,
  LiveTabTransport,
};
import { computeShaderBlitRect } from '../textures/shader-sticker';
import type { ShaderStickerAspect, ShaderStickerMapping } from '../textures/shader-sticker';
import type { StickerCubeBridge } from '../textures/sticker-cube-api';
import {
  WHOLE_CUBE_WRAP_TILE,
  drawStickerSceneOverlays,
  hitTestStickerScene,
  isSameStickerFace,
  makeVideoBitmapBlit,
  pointInPoly,
} from '../textures/sticker-overlay-blit';
import type { PreparedVideoBlitAtlas } from '../textures/sticker-overlay-blit';

const DOUBLE_CLICK_MS = 450;
const DOUBLE_CLICK_SLOP_PX = 8;
const TOUCH_TAP_SLOP_PX = 9;
const TOUCH_SCROLL_GAIN = 1.5;
const MOVE_THROTTLE_MS = 16;
const VIDEO_EDGE_BLEED = 8;
const VIDEO_FACE_BUCKETS = [512, 768, 1024, 1440, 2048] as const;
const VIDEO_FACE_MAX = VIDEO_FACE_BUCKETS[VIDEO_FACE_BUCKETS.length - 1];
const VIDEO_CUBE_TILE_MAX = 1024;
const VIDEO_CUBE_ATLAS_GUARD = 1;
const SNAPSHOT_PREVIEW_MAX = 1024;
const UI_IGNORE_SELECTOR = 'nav, .tools, .color-popover, dialog, #shared-html-prompt, #shader-focus-pill, #dev-panel, [role="dialog"]';
const TEXT_INPUT_SELECTOR = 'input, textarea, select, [contenteditable]';

type CaptureControllerExt = {
  setFocusBehavior?: (behavior: 'focus-captured-surface' | 'no-focus-change') => void;
};

type DisplayMediaOptionsExt = DisplayMediaStreamOptions & {
  preferCurrentTab?: boolean;
  selfBrowserSurface?: 'include' | 'exclude';
  monitorTypeSurfaces?: 'include' | 'exclude';
  surfaceSwitching?: 'include' | 'exclude';
  controller?: CaptureControllerExt;
};

type DisplayVideoConstraintsExt = MediaTrackConstraints & {
  displaySurface?: 'browser' | 'window' | 'monitor';
};

type TrackSettingsExt = MediaTrackSettings & {
  displaySurface?: string;
};

interface MediaStreamTrackProcessorExt {
  readonly readable: ReadableStream<VideoFrame>;
}

type MediaStreamTrackProcessorCtor = new (options: {
  track: MediaStreamTrack;
  maxBufferSize?: number;
}) => MediaStreamTrackProcessorExt;

function getTrackProcessorCtor(): MediaStreamTrackProcessorCtor | null {
  const ctor = (globalThis as unknown as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor })
    .MediaStreamTrackProcessor;
  return typeof ctor === 'function' ? ctor : null;
}

function getVideoFrameDims(frame: VideoFrame): { w: number; h: number } {
  return {
    w: frame.displayWidth || frame.codedWidth || 0,
    h: frame.displayHeight || frame.codedHeight || 0,
  };
}

function describeCaptureTrack(track: MediaStreamTrack | undefined): string {
  if (!track) return 'Live tab';
  const rawLabel = (track.label || '').trim();
  const isInternalLabel = !rawLabel
    || /^(?:web-contents-media-stream:|window:|screen:|monitor:|tab:|canvas)/i.test(rawLabel)
    || /^[0-9a-f-]{24,}$/i.test(rawLabel)
    || (!/\s/.test(rawLabel) && rawLabel.length >= 16 && /^[A-Za-z0-9_+/=-]+$/.test(rawLabel));
  if (!isInternalLabel) {
    return rawLabel.length > 34 ? `${rawLabel.slice(0, 33)}…` : rawLabel;
  }
  const surface = (track.getSettings?.() as TrackSettingsExt | undefined)?.displaySurface;
  if (surface === 'browser') return 'Browser tab';
  if (surface === 'window') return 'Window';
  if (surface === 'monitor') return 'Screen';
  return 'Live tab';
}

function isPickerDismissError(err: unknown): boolean {
  if (!(err instanceof DOMException)) return false;
  return err.name === 'NotAllowedError' || err.name === 'AbortError';
}

export function attachLiveTabStickerHost(
  svg: SVGSVGElement,
  getScene: () => HtmlStickerScene,
  requestHostPaint: () => void,
  isHostCanvasActive: () => boolean,
  onActiveChange: (active: boolean, fit: HtmlStickerFit) => void,
  bridge: LiveTabBridge,
  cubeBridge?: StickerCubeBridge,
): LiveTabStickerHost {
  let state: LiveTabState = 'idle';
  let transport: LiveTabTransport | null = null;
  let label: string | null = null;
  let error: string | null = null;
  let errorDetails: string | null = null;
  let displaySurface: string | null = null;
  let videoW = 0;
  let videoH = 0;
  let settings: LiveTabStickerSettings = { ...DEFAULT_LIVE_TAB_SETTINGS };
  let startSeq = 0;
  let disposed = false;

  // Local headless Chromium / Android WebView bridge state (Mobile Chrome / LAN).
  let remoteWsUrl: string | null = null;
  let remoteBackend: RemoteBrowserBackend | null = null;
  let remoteCastHost = false;
  let remoteProbePromise: Promise<boolean> | null = null;
  let lastAutoRemoteProbeAt = 0;
  let remoteSession: RemoteBrowserSession | null = null;
  let remoteFrame: ImageBitmap | null = null;
  let remoteUrl: string | null = null;
  let remoteSquareViewport = true;
  let remoteSquareSize = 900;

  // Cross-device P2P WebRTC cast state (Option 2: 1-way QR).
  let castHost: CastHostController | null = null;
  let castReceiver: CastReceiverController | null = null;
  let androidCastActive = false;
  let androidCastPollTimer = 0;
  let androidCastPollInFlight = false;
  let castState: CastConnectionState = 'idle';
  let castUrl: string | null = null;
  let castLanUrl: string | null = null;
  let castRelays = 0;
  let castLanHint = false;
  let castError: string | null = null;
  let castErrorDetails: string | null = null;
  let castCanInput = false;
  let castCanSquare = false;
  let cachedEditableRects: LiveTabEditableRect[] = [];
  let lastBridgeEditableRects: readonly LiveTabEditableRect[] = [];

  let stream: MediaStream | null = null;
  let videoTrack: MediaStreamTrack | null = null;
  let video: HTMLVideoElement | null = null;
  // Direct WebCodecs/Insertable-Streams frame reader (Chrome 94+): pulls GPU-backed
  // `VideoFrame`s straight from the `MediaStreamTrack` with `maxBufferSize: 1`,
  // bypassing `<video>` / `WebMediaPlayerMSCompositor` / detached-video 250ms idle
  // timers so scroll wakeups after >=1s of stillness paint on the very first frame.
  let trackReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  let trackPumpGen = 0;
  let liveFrame: VideoFrame | null = null;
  let lastVisibleAt = 0;
  let pendingHiddenPaint = false;
  let lastPaintedSquare = false;
  let lastStreamFrameW = 0;
  let lastStreamFrameH = 0;
  let freezeCanvas: HTMLCanvasElement | null = null;
  let freezeCtx: CanvasRenderingContext2D | null = null;
  let vfcHandle: number | null = null;
  let rafHandle = 0;
  let fallbackPaintRaf = 0;
  let squareResyncCheckTimer = 0;
  let lastSquareResyncAt = 0;
  let castSquareCheckTimer = 0;
  let castSquareCheckRetries = 0;
  let lastScene: HtmlStickerScene | null = null;

  // Offscreen GPU-backed staging canvases: copy `<video>` at most ONCE per incoming
  // video frame (never 100-600x per cube rotation frame) with aspect framing, letterbox
  // fill, and 8px clamped edge bleed pre-baked so every sticker and folded wall renders
  // in a single fast GPU canvas-to-canvas `drawImage` call.
  let videoFrameSeq = 0;
  let freezeFrameSeq = 0;
  let stageCanvas: HTMLCanvasElement | null = null;
  let stageCtx: CanvasRenderingContext2D | null = null;
  let rawStageCanvas: HTMLCanvasElement | null = null;
  let rawStageCtx: CanvasRenderingContext2D | null = null;
  let rawStageSeq = -1;
  let rawStagePaused = false;
  let rawStageW = 0;
  let rawStageH = 0;
  let stripHCanvas: HTMLCanvasElement | null = null;
  let stripHCtx: CanvasRenderingContext2D | null = null;
  let stripVCanvas: HTMLCanvasElement | null = null;
  let stripVCtx: CanvasRenderingContext2D | null = null;
  let preparedBlit: PreparedVideoBlitAtlas | null = null;
  let preparedSeq = -1;
  let preparedPaused = false;
  let preparedMapping: ShaderStickerMapping | null = null;
  let preparedAspect: ShaderStickerAspect | null = null;
  let preparedFacePx = 0;
  let preparedSrcW = 0;
  let preparedSrcH = 0;

  // Fallback transparent 2D overlay canvas used when Chrome HTML-in-Canvas is inactive.
  let overlayCanvas: HTMLCanvasElement | null = null;
  let overlayCtx: CanvasRenderingContext2D | null = null;
  let overlayRo: ResizeObserver | null = null;

  // Direct HTML-sticker-like interaction state (no separate tap-to-focus gate).
  let keyboardFocused = false;
  let hoveredSticker = false;
  let activeDragPointerId: number | null = null;
  let activeDragButton = 0;
  let activeDragKey: string | null = null;
  let touchGesture: {
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startU: number;
    startV: number;
    scrolled: boolean;
    dragKey: string;
    hitEditable: LiveTabEditableFocus | null;
  } | null = null;
  let lastMoveSentAt = 0;
  let lastWheelSentAt = 0;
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

  const resetWheelAxisLatch = (): void => {
    wheelAxisLatch = null;
    wheelAxisAt = 0;
    wheelAccX = 0;
    wheelAccY = 0;
    wheelBufX = 0;
    wheelBufY = 0;
    wheelOppAcc = 0;
  };

  // Match native macOS/iOS scroll-axis latching so tiny horizontal trackpad/finger drift
  // during vertical scrolling doesn't trap CDP `mouseWheel` (or DOM `scrollBy` on snap
  // carousels) inside horizontal carousels (`overflow-x: auto` / `scroll-snap-type: x`).
  const latchWheelAxes = (rawDx: number, rawDy: number): { dx: number; dy: number } => {
    const now = performance.now();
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
        if (wheelAccY >= wheelAccX * 1.5) {
          wheelAxisLatch = 'y';
        } else if (wheelAccX >= wheelAccY * 1.5) {
          wheelAxisLatch = 'x';
        } else if ((wheelAccX >= 8 && wheelAccY >= 8) || Math.max(wheelAccX, wheelAccY) >= 10) {
          // Deliberate ~45° diagonal pan (e.g. maps / canvases)
          wheelAxisLatch = 'free';
        }
      }
      if (wheelAxisLatch === null) {
        // Hold sub-4px finger-landing jitter until dominant direction is established.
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
  };
  let lastDownTime = 0;
  let lastDownX = 0;
  let lastDownY = 0;
  let lastDownButton = -1;
  let clickStreak = 0;
  let wheelRaf = 0;
  let pendingWheel: {
    u: number;
    v: number;
    deltaX: number;
    deltaY: number;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    metaKey: boolean;
  } | null = null;

  const stealHostFocus = (): void => {
    const active = document.activeElement;
    if (
      active instanceof Element
      && (active.id === 'live-tab-ime-input' || active.id === 'live-tab-ime-textarea')
    ) {
      return;
    }
    const stage = getStageElement();
    if (active === stage) return;
    if (
      (active instanceof HTMLElement || active instanceof SVGElement)
      && active !== document.body
      && active !== document.documentElement
    ) {
      try { active.blur(); } catch { /* ignore */ }
    }
    // Move DOM focus onto the non-editable cube stage (`tabindex="-1"`) rather than
    // leaving `document.activeElement === document.body`, so Chromium/WebView never
    // snaps focus back to a previously active `<textarea>` on the next keystroke.
    if (stage instanceof HTMLElement || stage instanceof SVGElement) {
      if (!stage.hasAttribute('tabindex')) stage.setAttribute('tabindex', '-1');
      try { stage.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };

  const sendForwardInput = (event: RemoteBrowserInputEvent): void => {
    if (transport === 'remote') {
      if (state === 'live' && remoteSession) remoteSession.sendInput(event);
      return;
    }
    if (transport === 'cast') {
      if (state === 'live' && castReceiver && castCanInput) {
        castReceiver.sendInput(event as LiveTabInputEvent);
      }
      return;
    }
    bridge.sendInput(event as LiveTabInputEvent);
  };

  let lastTouchTapAt = 0;
  const isMobileKeyboardContext = (): boolean => (
    (performance.now() - lastTouchTapAt) < 4000
    || window.innerWidth <= 640
    || (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
    || isAppleTouchDevice()
  );

  const findCachedEditableAt = (u: number, v: number): LiveTabEditableFocus | null => {
    if (cachedEditableRects.length === 0) return null;
    const pad = 0.008;
    let best: LiveTabEditableRect | null = null;
    let bestDist = Infinity;
    for (const r of cachedEditableRects) {
      if (u >= r.u0 && u <= r.u1 && v >= r.v0 && v <= r.v1) {
        return {
          editable: true,
          inputType: r.inputType,
          inputMode: r.inputMode,
          enterKeyHint: r.enterKeyHint,
          multiline: r.multiline,
          seq: 0,
          rect: { u0: r.u0, v0: r.v0, u1: r.u1, v1: r.v1 },
        };
      }
      if (u >= r.u0 - pad && u <= r.u1 + pad && v >= r.v0 - pad && v <= r.v1 + pad) {
        const dx = u < r.u0 ? r.u0 - u : u > r.u1 ? u - r.u1 : 0;
        const dy = v < r.v0 ? r.v0 - v : v > r.v1 ? v - r.v1 : 0;
        const d = Math.hypot(dx, dy);
        if (d < bestDist) {
          bestDist = d;
          best = r;
        }
      }
    }
    if (!best) return null;
    return {
      editable: true,
      inputType: best.inputType,
      inputMode: best.inputMode,
      enterKeyHint: best.enterKeyHint,
      multiline: best.multiline,
      seq: 0,
      rect: { u0: best.u0, v0: best.v0, u1: best.u1, v1: best.v1 },
    };
  };

  const mergeEditableFocusRect = (focus: LiveTabEditableFocus): void => {
    if (!focus.editable || !focus.rect) return;
    const fr = focus.rect;
    const exists = cachedEditableRects.some((r) => (
      Math.abs(r.u0 - fr.u0) < 0.02
      && Math.abs(r.v0 - fr.v0) < 0.02
      && Math.abs(r.u1 - fr.u1) < 0.02
      && Math.abs(r.v1 - fr.v1) < 0.02
    ));
    if (!exists) {
      cachedEditableRects = [
        ...cachedEditableRects.slice(-47),
        {
          u0: fr.u0,
          v0: fr.v0,
          u1: fr.u1,
          v1: fr.v1,
          inputType: focus.inputType,
          inputMode: focus.inputMode,
          enterKeyHint: focus.enterKeyHint,
          multiline: focus.multiline,
        },
      ];
    }
  };

  const mobileImeProxy = createMobileImeProxy({
    sendInput: (ev) => sendForwardInput(ev),
    onOpenChange: (open) => setRemoteKeyboardOpen(open),
  });

  const sendWheelNow = (w: {
    u: number;
    v: number;
    deltaX: number;
    deltaY: number;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    metaKey: boolean;
  }): void => {
    if (!isInteractiveReady()) return;
    if (w.deltaX === 0 && w.deltaY === 0) return;
    lastWheelSentAt = performance.now();
    sendForwardInput({
      kind: 'wheel',
      u: w.u,
      v: w.v,
      deltaX: w.deltaX,
      deltaY: w.deltaY,
      ctrlKey: w.ctrlKey,
      shiftKey: w.shiftKey,
      altKey: w.altKey,
      metaKey: w.metaKey,
    });
  };

  const enqueueWheelDelta = (
    u: number,
    v: number,
    rawDx: number,
    rawDy: number,
    mods: { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean },
  ): void => {
    const { dx, dy } = latchWheelAxes(rawDx, rawDy);
    if (dx === 0 && dy === 0) return;
    if (!wheelRaf) {
      sendWheelNow({ u, v, deltaX: dx, deltaY: dy, ...mods });
      wheelRaf = requestAnimationFrame(onWheelRaf);
      return;
    }
    if (pendingWheel) {
      pendingWheel.u = u;
      pendingWheel.v = v;
      pendingWheel.deltaX = wheelAxisLatch === 'y' ? 0 : pendingWheel.deltaX + dx;
      pendingWheel.deltaY = wheelAxisLatch === 'x' ? 0 : pendingWheel.deltaY + dy;
      pendingWheel.ctrlKey = mods.ctrlKey;
      pendingWheel.shiftKey = mods.shiftKey;
      pendingWheel.altKey = mods.altKey;
      pendingWheel.metaKey = mods.metaKey;
    } else {
      pendingWheel = { u, v, deltaX: dx, deltaY: dy, ...mods };
    }
  };

  const onWheelRaf = (): void => {
    wheelRaf = 0;
    const w = pendingWheel;
    pendingWheel = null;
    if (!w) return;
    sendWheelNow(w);
    if (isInteractiveReady()) {
      wheelRaf = requestAnimationFrame(onWheelRaf);
    }
  };

  const flushPendingWheel = (): void => {
    if (wheelRaf) {
      cancelAnimationFrame(wheelRaf);
      wheelRaf = 0;
    }
    const w = pendingWheel;
    pendingWheel = null;
    if (w) sendWheelNow(w);
  };

  const clearPendingWheel = (): void => {
    if (wheelRaf) {
      cancelAnimationFrame(wheelRaf);
      wheelRaf = 0;
    }
    pendingWheel = null;
    resetWheelAxisLatch();
  };

  const statusListeners = new Set<(status: LiveTabStatus) => void>();
  const snapshotListeners = new Set<() => void>();
  const focusListeners = new Set<(focused: boolean) => void>();
  let lastSnapshotNotify = 0;

  const isInteractiveReady = (): boolean => {
    if (transport === 'remote') {
      return state === 'live' && remoteSession !== null;
    }
    if (transport === 'cast') {
      return state === 'live' && castReceiver !== null && castCanInput;
    }
    if (displaySurface === 'window' || displaySurface === 'monitor') return false;
    const bs = bridge.getState();
    return state === 'live' && bs.connected && bs.boundTab !== null;
  };

  const isKeyRoutingActive = (): boolean => (
    isInteractiveReady() && (keyboardFocused || hoveredSticker)
  );

  const syncStageHoverAttr = (): void => {
    const showDefault = isInteractiveReady() && (hoveredSticker || activeDragPointerId !== null);
    const hostCanvas = document.getElementById('cube-canvas');
    if (showDefault) {
      svg.dataset.liveTabHover = 'true';
      if (hostCanvas) hostCanvas.dataset.liveTabHover = 'true';
    } else {
      delete svg.dataset.liveTabHover;
      if (hostCanvas) delete hostCanvas.dataset.liveTabHover;
    }
  };

  const getStatus = (): LiveTabStatus => ({
    state,
    active: state === 'live' || state === 'paused',
    transport,
    remoteAvailable: remoteWsUrl !== null,
    remoteBackend,
    remoteCastHost,
    remoteUrl,
    remoteSquareViewport,
    remoteSquareSize,
    castState,
    castUrl,
    castLanUrl,
    castRelays,
    castLanHint,
    castError,
    castErrorDetails,
    castCanInput,
    castCanSquare,
    label,
    width: videoW,
    height: videoH,
    error,
    errorDetails,
    settings,
  });

  const notifyStatus = (): void => {
    const snap = getStatus();
    for (const fn of statusListeners) fn(snap);
  };

  const notifySnapshot = (force = false): void => {
    if (!snapshotListeners.size) return;
    const now = performance.now();
    if (!force && now - lastSnapshotNotify < 50) return;
    lastSnapshotNotify = now;
    for (const fn of snapshotListeners) fn();
  };

  let lastNotifiedFocus = false;
  const syncFocusState = (): void => {
    const isFoc = isKeyRoutingActive();
    if (isFoc) document.documentElement.dataset.liveTabFocused = 'true';
    else delete document.documentElement.dataset.liveTabFocused;
    syncStageHoverAttr();
    if (isFoc !== lastNotifiedFocus) {
      lastNotifiedFocus = isFoc;
      cubeBridge?.setFocused(isFoc);
      for (const fn of focusListeners) fn(isFoc);
    }
  };

  const clearFocus = (): void => {
    mobileImeProxy.close({ blurRemote: false });
    const hadAny = keyboardFocused || hoveredSticker || activeDragPointerId !== null || activeDragKey !== null || touchGesture !== null;
    keyboardFocused = false;
    hoveredSticker = false;
    activeDragPointerId = null;
    activeDragKey = null;
    touchGesture = null;
    if (!hadAny) {
      syncFocusState();
      return;
    }
    syncFocusState();
  };

  const getStageElement = (): Element => {
    const hostCanvas = document.getElementById('cube-canvas');
    return isHostCanvasActive() && hostCanvas ? hostCanvas : svg;
  };

  const stopTrackPump = (): void => {
    trackPumpGen++;
    const reader = trackReader;
    trackReader = null;
    if (reader) {
      void reader.cancel().catch(() => {});
    }
    const prev = liveFrame;
    liveFrame = null;
    if (prev) {
      try { prev.close(); } catch { /* ignore */ }
    }
  };

  const attachHiddenVideoElement = (el: HTMLVideoElement): void => {
    // Keep fallback `<video>` attached to the DOM (1×1 visually invisible) so
    // browsers keep it in the active compositor tree instead of throttling rVFC.
    el.setAttribute('aria-hidden', 'true');
    el.tabIndex = -1;
    el.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0.001;pointer-events:none;z-index:-1;';
    try { document.body?.appendChild(el); } catch { /* ignore */ }
  };

  const cancelFramePump = (): void => {
    if (vfcHandle !== null && video?.cancelVideoFrameCallback) {
      try { video.cancelVideoFrameCallback(vfcHandle); } catch { /* ignore */ }
    }
    vfcHandle = null;
    if (rafHandle) {
      cancelAnimationFrame(rafHandle);
      rafHandle = 0;
    }
    if (fallbackPaintRaf) {
      cancelAnimationFrame(fallbackPaintRaf);
      fallbackPaintRaf = 0;
    }
    if (squareResyncCheckTimer) {
      clearTimeout(squareResyncCheckTimer);
      squareResyncCheckTimer = 0;
    }
    if (castSquareCheckTimer) {
      clearTimeout(castSquareCheckTimer);
      castSquareCheckTimer = 0;
    }
  };

  const scheduleCastSquareAspectCheck = (delayMs = 550): void => {
    if (castSquareCheckTimer) {
      clearTimeout(castSquareCheckTimer);
      castSquareCheckTimer = 0;
    }
    if (transport !== 'cast' || state !== 'live' || !remoteSquareViewport || !castCanSquare || !castReceiver) return;
    if (castSquareCheckRetries >= 2) return;
    castSquareCheckTimer = window.setTimeout(() => {
      castSquareCheckTimer = 0;
      if (
        disposed
        || transport !== 'cast'
        || state !== 'live'
        || !remoteSquareViewport
        || !castCanSquare
        || !castReceiver
        || (!video && !liveFrame && !trackReader)
      ) {
        return;
      }
      const vw = videoW || video?.videoWidth || 0;
      const vh = videoH || video?.videoHeight || 0;
      if (vw > 0 && vh > 0 && Math.abs(vw - vh) > Math.max(vw, vh) * 0.06) {
        castSquareCheckRetries++;
        castReceiver.setSquareViewport(true, remoteSquareSize, true);
        if (castSquareCheckRetries < 2) {
          scheduleCastSquareAspectCheck(1200);
        }
      }
    }, delayMs);
  };

  const resetStagingCache = (): void => {
    stageCanvas = null;
    stageCtx = null;
    rawStageCanvas = null;
    rawStageCtx = null;
    rawStageSeq = -1;
    rawStagePaused = false;
    rawStageW = 0;
    rawStageH = 0;
    stripHCanvas = null;
    stripHCtx = null;
    stripVCanvas = null;
    stripVCtx = null;
    preparedBlit = null;
    preparedSeq = -1;
    preparedPaused = false;
    preparedMapping = null;
    preparedAspect = null;
    preparedFacePx = 0;
    preparedSrcW = 0;
    preparedSrcH = 0;
  };

  const computeTargetFacePx = (
    scene: HtmlStickerScene | null,
    srcW: number,
    srcH: number,
    mapping: ShaderStickerMapping,
    aspect: ShaderStickerAspect,
    currentPx: number,
  ): number => {
    const maxUseful = mapping === 'cube'
      ? Math.min(VIDEO_CUBE_TILE_MAX, Math.max(64, Math.ceil(Math.max(srcW / 3, srcH / 2))))
      : Math.min(VIDEO_FACE_MAX, Math.max(64, aspect === 'cover' ? Math.min(srcW, srcH) : Math.max(srcW, srcH)));

    let maxFacePhys = 0;
    if (scene && scene.viewW > 0 && scene.viewH > 0) {
      const hostCanvas = isHostCanvasActive()
        ? (document.getElementById('cube-canvas') as HTMLCanvasElement | null)
        : overlayCanvas;
      const dpr = window.devicePixelRatio || 1;
      const cvW = hostCanvas && hostCanvas.width > 0 ? hostCanvas.width : Math.round((svg.clientWidth || scene.viewW) * dpr);
      const cvH = hostCanvas && hostCanvas.height > 0 ? hostCanvas.height : Math.round((svg.clientHeight || scene.viewH) * dpr);
      const scaleX = cvW / scene.viewW;
      const scaleY = cvH / scene.viewH;
      for (let i = 0; i < scene.draws.length; i++) {
        const d = scene.draws[i];
        if (d.isBack || d.poly.length < 6) continue;
        const fw = STICKER_TEX_SIZE * Math.hypot(d.a * scaleX, d.b * scaleY);
        const fh = STICKER_TEX_SIZE * Math.hypot(d.c * scaleX, d.d * scaleY);
        if (fw > maxFacePhys) maxFacePhys = fw;
        if (fh > maxFacePhys) maxFacePhys = fh;
      }
    }

    const minFloor = Math.min(maxUseful, VIDEO_FACE_BUCKETS[0]);
    if (
      currentPx >= minFloor
      && currentPx <= maxUseful
      && (maxFacePhys <= 0 || (
        currentPx >= Math.min(maxUseful, maxFacePhys * 1.05)
        && (currentPx <= maxFacePhys * 2.1 || currentPx <= minFloor)
      ))
    ) {
      return currentPx;
    }

    const desired = Math.min(maxUseful, Math.max(minFloor, maxFacePhys * 1.25));
    for (let i = 0; i < VIDEO_FACE_BUCKETS.length; i++) {
      if (VIDEO_FACE_BUCKETS[i] >= desired) {
        return Math.min(maxUseful, VIDEO_FACE_BUCKETS[i]);
      }
    }
    return maxUseful;
  };

  const isRoughlySquare = (w: number, h: number): boolean => (
    w > 0 && h > 0 && Math.abs(w - h) <= Math.max(w, h) * 0.06
  );

  const ensureRawStage = (
    src: CanvasImageSource,
    targetW: number,
    targetH: number,
    seq: number,
    isPaused: boolean,
  ): HTMLCanvasElement | null => {
    const rw = Math.max(1, targetW);
    const rh = Math.max(1, targetH);
    if (
      rawStageCanvas
      && rawStageCtx
      && rawStageSeq === seq
      && rawStagePaused === isPaused
      && rawStageW === rw
      && rawStageH === rh
    ) {
      return rawStageCanvas;
    }
    if (!rawStageCanvas) {
      rawStageCanvas = document.createElement('canvas');
      rawStageCtx = rawStageCanvas.getContext('2d', { alpha: false });
    }
    if (!rawStageCanvas || !rawStageCtx) return null;
    if (rawStageCanvas.width !== rw) rawStageCanvas.width = rw;
    if (rawStageCanvas.height !== rh) rawStageCanvas.height = rh;
    rawStageCtx.setTransform(1, 0, 0, 1, 0, 0);
    rawStageCtx.imageSmoothingEnabled = true;
    rawStageCtx.imageSmoothingQuality = 'high';
    rawStageCtx.drawImage(src, 0, 0, rw, rh);
    rawStageSeq = seq;
    rawStagePaused = isPaused;
    rawStageW = rw;
    rawStageH = rh;
    return rawStageCanvas;
  };

  const ensurePreparedBlit = (
    src: CanvasImageSource,
    srcW: number,
    srcH: number,
    seq: number,
    isPaused: boolean,
  ): PreparedVideoBlitAtlas | null => {
    const scene = lastScene ?? getScene();
    const mapping = settings.mapping;
    const aspect = settings.aspect;
    const targetFacePx = computeTargetFacePx(
      scene,
      srcW,
      srcH,
      mapping,
      aspect,
      preparedMapping === mapping ? preparedFacePx : 0,
    );

    if (
      preparedBlit
      && preparedSeq === seq
      && preparedPaused === isPaused
      && preparedMapping === mapping
      && preparedAspect === aspect
      && preparedFacePx === targetFacePx
      && preparedSrcW === srcW
      && preparedSrcH === srcH
    ) {
      return preparedBlit;
    }

    if (!stageCanvas) {
      stageCanvas = document.createElement('canvas');
      stageCtx = stageCanvas.getContext('2d', { alpha: false });
    }
    if (!stageCanvas || !stageCtx) return null;

    if (mapping === 'cube') {
      const cellSrcW = srcW / 3;
      const cellSrcH = srcH / 2;
      const cellMax = Math.max(cellSrcW, cellSrcH, 1);
      const scale = Math.min(1, targetFacePx / cellMax);
      const tileInnerW = Math.max(16, Math.round(cellSrcW * scale));
      const tileInnerH = Math.max(16, Math.round(cellSrcH * scale));
      const raw = ensureRawStage(src, tileInnerW * 3, tileInnerH * 2, seq, isPaused);
      if (!raw) return null;

      const padX = Math.max(2, Math.round(tileInnerW * (VIDEO_EDGE_BLEED / STICKER_TEX_SIZE)));
      const padY = Math.max(2, Math.round(tileInnerH * (VIDEO_EDGE_BLEED / STICKER_TEX_SIZE)));
      const guard = VIDEO_CUBE_ATLAS_GUARD;
      const px = padX + guard;
      const py = padY + guard;
      const slotW = tileInnerW + px * 2;
      const slotH = tileInnerH + py * 2;
      const atlasW = slotW * 3;
      const atlasH = slotH * 2;

      if (stageCanvas.width !== atlasW) stageCanvas.width = atlasW;
      if (stageCanvas.height !== atlasH) stageCanvas.height = atlasH;
      stageCtx.setTransform(1, 0, 0, 1, 0, 0);
      stageCtx.imageSmoothingEnabled = false;

      for (let row = 0; row < 2; row++) {
        for (let col = 0; col < 3; col++) {
          const ox = col * slotW;
          const oy = row * slotH;
          const sx = col * tileInnerW;
          const sy = row * tileInnerH;
          // Center tile
          stageCtx.drawImage(raw, sx, sy, tileInnerW, tileInnerH, ox + px, oy + py, tileInnerW, tileInnerH);
          // Left & right clamped edges
          stageCtx.drawImage(raw, sx, sy, 1, tileInnerH, ox, oy + py, px, tileInnerH);
          stageCtx.drawImage(raw, sx + tileInnerW - 1, sy, 1, tileInnerH, ox + px + tileInnerW, oy + py, px, tileInnerH);
          // Top clamped edge + top corners
          stageCtx.drawImage(raw, sx, sy, tileInnerW, 1, ox + px, oy, tileInnerW, py);
          stageCtx.drawImage(raw, sx, sy, 1, 1, ox, oy, px, py);
          stageCtx.drawImage(raw, sx + tileInnerW - 1, sy, 1, 1, ox + px + tileInnerW, oy, px, py);
          // Bottom clamped edge + bottom corners
          stageCtx.drawImage(raw, sx, sy + tileInnerH - 1, tileInnerW, 1, ox + px, oy + py + tileInnerH, tileInnerW, py);
          stageCtx.drawImage(raw, sx, sy + tileInnerH - 1, 1, 1, ox, oy + py + tileInnerH, px, py);
          stageCtx.drawImage(raw, sx + tileInnerW - 1, sy + tileInnerH - 1, 1, 1, ox + px + tileInnerW, oy + py + tileInnerH, px, py);
        }
      }

      preparedBlit = {
        canvas: stageCanvas,
        mapping: 'cube',
        bleedU: (padX / tileInnerW) * STICKER_TEX_SIZE,
        bleedV: (padY / tileInnerH) * STICKER_TEX_SIZE,
        slotW,
        slotH,
        guard,
        sampleW: tileInnerW + padX * 2,
        sampleH: tileInnerH + padY * 2,
      };
    } else {
      const facePx = targetFacePx;
      const padPx = Math.max(2, Math.round(facePx * (VIDEO_EDGE_BLEED / STICKER_TEX_SIZE)));
      const totalSize = facePx + padPx * 2;
      if (stageCanvas.width !== totalSize) stageCanvas.width = totalSize;
      if (stageCanvas.height !== totalSize) stageCanvas.height = totalSize;

      const rect = computeShaderBlitRect(srcW, srcH, aspect, STICKER_TEX_SIZE);
      const letterboxed = aspect === 'contain' && (rect.x > 0.5 || rect.y > 0.5);
      const k = facePx / STICKER_TEX_SIZE;
      const dx = padPx + rect.x * k;
      const dy = padPx + rect.y * k;
      const dw = rect.w * k;
      const dh = rect.h * k;

      stageCtx.setTransform(1, 0, 0, 1, 0, 0);
      stageCtx.imageSmoothingEnabled = true;
      stageCtx.imageSmoothingQuality = 'high';
      if (letterboxed) {
        stageCtx.fillStyle = '#16181f';
        stageCtx.fillRect(0, 0, totalSize, totalSize);
        stageCtx.drawImage(src, dx, dy, dw, dh);
      } else {
        stageCtx.drawImage(src, dx, dy, dw, dh);
        const ix0 = Math.max(0, Math.ceil(dx));
        const ix1 = Math.min(totalSize, Math.floor(dx + dw));
        const iy0 = Math.max(0, Math.ceil(dy));
        const iy1 = Math.min(totalSize, Math.floor(dy + dh));
        const iw = ix1 - ix0;
        const ih = iy1 - iy0;
        if (iw > 0 && ih > 0) {
          stageCtx.imageSmoothingEnabled = false;
          if (ix0 > 0 || ix1 < totalSize) {
            if (!stripVCanvas) {
              stripVCanvas = document.createElement('canvas');
              stripVCtx = stripVCanvas.getContext('2d', { alpha: false });
            }
            if (stripVCanvas && stripVCtx) {
              if (stripVCanvas.width !== 1) stripVCanvas.width = 1;
              if (stripVCanvas.height !== totalSize) stripVCanvas.height = totalSize;
              stripVCtx.imageSmoothingEnabled = false;
              if (ix0 > 0) {
                stripVCtx.drawImage(stageCanvas, ix0, iy0, 1, ih, 0, iy0, 1, ih);
                stageCtx.drawImage(stripVCanvas, 0, iy0, 1, ih, 0, iy0, ix0, ih);
              }
              if (ix1 < totalSize) {
                stripVCtx.drawImage(stageCanvas, ix1 - 1, iy0, 1, ih, 0, iy0, 1, ih);
                stageCtx.drawImage(stripVCanvas, 0, iy0, 1, ih, ix1, iy0, totalSize - ix1, ih);
              }
            }
          }
          if (iy0 > 0 || iy1 < totalSize) {
            if (!stripHCanvas) {
              stripHCanvas = document.createElement('canvas');
              stripHCtx = stripHCanvas.getContext('2d', { alpha: false });
            }
            if (stripHCanvas && stripHCtx) {
              if (stripHCanvas.width !== totalSize) stripHCanvas.width = totalSize;
              if (stripHCanvas.height !== 1) stripHCanvas.height = 1;
              stripHCtx.imageSmoothingEnabled = false;
              if (iy0 > 0) {
                stripHCtx.drawImage(stageCanvas, 0, iy0, totalSize, 1, 0, 0, totalSize, 1);
                stageCtx.drawImage(stripHCanvas, 0, 0, totalSize, 1, 0, 0, totalSize, iy0);
              }
              if (iy1 < totalSize) {
                stripHCtx.drawImage(stageCanvas, 0, iy1 - 1, totalSize, 1, 0, 0, totalSize, 1);
                stageCtx.drawImage(stripHCanvas, 0, 0, totalSize, 1, 0, iy1, totalSize, totalSize - iy1);
              }
            }
          }
        }
      }

      const bleed = (padPx / facePx) * STICKER_TEX_SIZE;
      preparedBlit = {
        canvas: stageCanvas,
        mapping: 'face',
        bleedU: bleed,
        bleedV: bleed,
        slotW: totalSize,
        slotH: totalSize,
        guard: 0,
        sampleW: totalSize,
        sampleH: totalSize,
      };
    }

    preparedSeq = seq;
    preparedPaused = isPaused;
    preparedMapping = mapping;
    preparedAspect = aspect;
    preparedFacePx = targetFacePx;
    preparedSrcW = srcW;
    preparedSrcH = srcH;
    return preparedBlit;
  };

  const syncOverlaySize = (): void => {
    if (!overlayCanvas) return;
    const rect = overlayCanvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (overlayCanvas.width !== w) overlayCanvas.width = w;
    if (overlayCanvas.height !== h) overlayCanvas.height = h;
  };

  const destroyFallbackOverlay = (): void => {
    overlayRo?.disconnect();
    overlayRo = null;
    overlayCanvas?.remove();
    overlayCanvas = null;
    overlayCtx = null;
  };

  const ensureFallbackOverlay = (): boolean => {
    if (isHostCanvasActive()) {
      destroyFallbackOverlay();
      return false;
    }
    if (!overlayCanvas) {
      const cv = document.createElement('canvas');
      cv.id = 'cube-live-tab-overlay';
      cv.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;';
      svg.after(cv);
      overlayCanvas = cv;
      overlayCtx = cv.getContext('2d');
      syncOverlaySize();
      overlayRo = new ResizeObserver(() => {
        syncOverlaySize();
        paintFallbackOverlay();
      });
      overlayRo.observe(cv);
    }
    return Boolean(overlayCanvas && overlayCtx);
  };

  const makeOverlaySource = (
    source: CanvasImageSource,
    width: number,
    height: number,
    prepared: PreparedVideoBlitAtlas | null,
  ): LiveTabOverlaySource => {
    const aspect = settings.aspect;
    const mapping = settings.mapping;
    return {
      source,
      width,
      height,
      aspect,
      mapping,
      focusedKey: null,
      prepared,
      draw(ctx, canvas, scene) {
        const blit = makeVideoBitmapBlit(source, width, height, aspect, mapping, prepared);
        drawStickerSceneOverlays(ctx, canvas, scene, blit, { focusedKey: null });
      },
    };
  };

  const getOverlaySource = (): LiveTabOverlaySource | null => {
    if (state === 'paused' && freezeCanvas && freezeCanvas.width > 0 && freezeCanvas.height > 0) {
      const prepared = ensurePreparedBlit(freezeCanvas, freezeCanvas.width, freezeCanvas.height, freezeFrameSeq, true);
      return makeOverlaySource(freezeCanvas, freezeCanvas.width, freezeCanvas.height, prepared);
    }
    if (
      transport === 'remote'
      && (state === 'live' || state === 'paused')
      && remoteFrame
      && remoteFrame.width > 0
      && remoteFrame.height > 0
    ) {
      const prepared = ensurePreparedBlit(remoteFrame, remoteFrame.width, remoteFrame.height, videoFrameSeq, false);
      return makeOverlaySource(remoteFrame, remoteFrame.width, remoteFrame.height, prepared);
    }
    if ((state === 'live' || state === 'paused') && liveFrame) {
      const { w, h } = getVideoFrameDims(liveFrame);
      if (w > 0 && h > 0) {
        const prepared = ensurePreparedBlit(liveFrame, w, h, videoFrameSeq, false);
        return makeOverlaySource(prepared ? prepared.canvas : liveFrame, w, h, prepared);
      }
    }
    if (state === 'live' && freezeCanvas && freezeCanvas.width > 0 && freezeCanvas.height > 0) {
      const prepared = ensurePreparedBlit(freezeCanvas, freezeCanvas.width, freezeCanvas.height, freezeFrameSeq, true);
      return makeOverlaySource(freezeCanvas, freezeCanvas.width, freezeCanvas.height, prepared);
    }
    if (
      (state === 'live' || state === 'paused')
      && video
      && video.readyState >= 2
      && video.videoWidth > 0
      && video.videoHeight > 0
    ) {
      const prepared = ensurePreparedBlit(video, video.videoWidth, video.videoHeight, videoFrameSeq, false);
      return makeOverlaySource(video, video.videoWidth, video.videoHeight, prepared);
    }
    return null;
  };

  const paintFallbackOverlay = (): void => {
    if (fallbackPaintRaf) {
      cancelAnimationFrame(fallbackPaintRaf);
      fallbackPaintRaf = 0;
    }
    if (isHostCanvasActive()) {
      destroyFallbackOverlay();
      return;
    }
    const scene = lastScene ?? getScene();
    const src = scene.liveTab ? getOverlaySource() : null;
    if (!src) {
      if (overlayCtx && overlayCanvas) {
        overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
        overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
      }
      return;
    }
    if (!ensureFallbackOverlay() || !overlayCanvas || !overlayCtx) return;
    if (!overlayCanvas.width || !overlayCanvas.height) syncOverlaySize();

    overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
    overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

    const blit = makeVideoBitmapBlit(src.source, src.width, src.height, src.aspect, src.mapping, src.prepared);
    drawStickerSceneOverlays(overlayCtx, overlayCanvas, scene, blit);
  };

  const scheduleFallbackOverlayPaint = (): void => {
    if (fallbackPaintRaf) return;
    fallbackPaintRaf = requestAnimationFrame(() => {
      fallbackPaintRaf = 0;
      paintFallbackOverlay();
    });
  };

  const paintOverlayOrHost = (coalesceFallback = false): void => {
    if (isHostCanvasActive()) {
      destroyFallbackOverlay();
      requestHostPaint();
    } else if (coalesceFallback) {
      scheduleFallbackOverlayPaint();
    } else {
      paintFallbackOverlay();
    }
  };

  const onVideoResize = (): void => {
    if (!video) return;
    const nw = video.videoWidth;
    const nh = video.videoHeight;
    if (nw > 0 && nh > 0 && (nw !== videoW || nh !== videoH)) {
      videoW = nw;
      videoH = nh;
      videoFrameSeq++;
      notifyStatus();
      paintOverlayOrHost();
      notifySnapshot(true);
    }
  };

  const startTrackPumpLoop = (
    reader: ReadableStreamDefaultReader<VideoFrame>,
    track: MediaStreamTrack,
    pendingFirstRead: Promise<ReadableStreamReadResult<VideoFrame>> | null = null,
  ): void => {
    const gen = ++trackPumpGen;
    trackReader = reader;
    void (async () => {
      let nextPromise = pendingFirstRead;
      try {
        while (!disposed && gen === trackPumpGen && videoTrack === track && trackReader === reader) {
          const result = await (nextPromise ?? reader.read());
          nextPromise = null;
          const frame = result.value;
          if (result.done || !frame) break;
          if (disposed || gen !== trackPumpGen || videoTrack !== track || trackReader !== reader) {
            try { frame.close(); } catch { /* ignore */ }
            break;
          }
          if (state === 'paused') {
            try { frame.close(); } catch { /* ignore */ }
            continue;
          }
          const { w, h } = getVideoFrameDims(frame);
          if (w <= 0 || h <= 0) {
            try { frame.close(); } catch { /* ignore */ }
            continue;
          }
          lastStreamFrameW = w;
          lastStreamFrameH = h;
          const hidden = document.visibilityState === 'hidden';
          const frameIsSquare = isRoughlySquare(w, h);
          const squareExpected = transport === 'capture'
            && displaySurface === 'browser'
            && bridge.getState().squareViewport
            && lastPaintedSquare;
          const inReturnGrace = !hidden && lastVisibleAt > 0 && (performance.now() - lastVisibleAt) < 450;
          if (squareExpected && !frameIsSquare && (hidden || inReturnGrace)) {
            // Skip transient widescreen frames emitted while visiting the captured tab or
            // during the ~90-150ms Square 1:1 re-apply window upon returning to Ghost Cube.
            try { frame.close(); } catch { /* ignore */ }
            continue;
          }
          const prev = liveFrame;
          liveFrame = frame;
          if (prev) {
            try { prev.close(); } catch { /* ignore */ }
          }
          if (freezeCanvas) {
            freezeCanvas = null;
            freezeCtx = null;
          }
          videoFrameSeq++;
          if (w !== videoW || h !== videoH) {
            videoW = w;
            videoH = h;
            notifyStatus();
          }
          if (hidden) {
            pendingHiddenPaint = true;
            continue;
          }
          pendingHiddenPaint = false;
          lastPaintedSquare = frameIsSquare;
          paintOverlayOrHost(true);
          notifySnapshot();
        }
      } catch {
        // Stream ended or canceled during stop/switch.
      } finally {
        if (trackReader === reader) {
          trackReader = null;
        }
      }
    })();
  };

  const openTrackFrameReader = async (
    track: MediaStreamTrack,
    firstFrameTimeoutMs: number,
  ): Promise<{
    reader: ReadableStreamDefaultReader<VideoFrame>;
    initialFrame: VideoFrame | null;
    pendingFirstRead: Promise<ReadableStreamReadResult<VideoFrame>> | null;
  } | null> => {
    const Processor = getTrackProcessorCtor();
    if (!Processor) return null;
    let reader: ReadableStreamDefaultReader<VideoFrame>;
    try {
      const processor = new Processor({ track, maxBufferSize: 1 });
      reader = processor.readable.getReader();
    } catch {
      return null;
    }

    const firstRead = reader.read();
    let timer = 0;
    const outcome = await Promise.race([
      firstRead.then(
        (res) => ({ kind: 'read' as const, res }),
        () => ({ kind: 'err' as const }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = window.setTimeout(() => resolve({ kind: 'timeout' }), firstFrameTimeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (outcome.kind === 'err') {
      void reader.cancel().catch(() => {});
      return null;
    }
    if (outcome.kind === 'read') {
      if (outcome.res.done || !outcome.res.value) {
        void reader.cancel().catch(() => {});
        return null;
      }
      return { reader, initialFrame: outcome.res.value, pendingFirstRead: null };
    }
    // Timed out waiting for the first frame (e.g. blank/throttled tab): keep the exact
    // in-flight read promise so the pump loop picks up the first frame the moment it arrives.
    return { reader, initialFrame: null, pendingFirstRead: firstRead };
  };

  const scheduleFramePump = (): void => {
    cancelFramePump();
    if (state !== 'live' || !video) return;
    const vid = video;
    if (typeof vid.requestVideoFrameCallback === 'function') {
      const tick = (): void => {
        vfcHandle = null;
        if (state !== 'live' || video !== vid) return;
        if (vid.videoWidth > 0 && vid.videoHeight > 0) {
          videoFrameSeq++;
          if (vid.videoWidth !== videoW || vid.videoHeight !== videoH) {
            videoW = vid.videoWidth;
            videoH = vid.videoHeight;
            notifyStatus();
          }
          // rVFC already runs inside the presentation step — paint fallback overlay
          // directly instead of queuing an extra rAF frame of latency.
          paintOverlayOrHost(false);
          notifySnapshot();
        }
        if (state === 'live' && video === vid) {
          vfcHandle = vid.requestVideoFrameCallback!(tick);
        }
      };
      vfcHandle = vid.requestVideoFrameCallback(tick);
    } else {
      const tick = (): void => {
        rafHandle = 0;
        if (state !== 'live' || video !== vid) return;
        if (vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0) {
          videoFrameSeq++;
          if (vid.videoWidth !== videoW || vid.videoHeight !== videoH) {
            videoW = vid.videoWidth;
            videoH = vid.videoHeight;
            notifyStatus();
          }
          paintOverlayOrHost(false);
          notifySnapshot();
        }
        if (state === 'live' && video === vid) {
          rafHandle = requestAnimationFrame(tick);
        }
      };
      rafHandle = requestAnimationFrame(tick);
    }
  };

  const buildCastHostMeta = (): CastHostMeta => {
    const bs = bridge.getState();
    const canControl = displaySurface !== 'window'
      && displaySurface !== 'monitor'
      && bs.connected
      && bs.boundTab !== null;
    return {
      label: bs.boundTab?.title || label || 'Desktop tab',
      squareViewport: bs.squareViewport,
      squareSize: bs.squareViewportSize || 900,
      canInput: canControl,
      canSquare: canControl,
    };
  };

  const DEFAULT_PUBLIC_CAST_APP_URL = 'https://aquaductape.github.io/ghost-cube/';

  const resolveAndroidCastAppUrl = (): string => {
    if (typeof location === 'undefined') return DEFAULT_PUBLIC_CAST_APP_URL;
    const host = location.hostname;
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    if (isLoopback || (location.protocol !== 'https:' && location.protocol !== 'http:')) {
      return DEFAULT_PUBLIC_CAST_APP_URL;
    }
    return `${location.origin}${location.pathname}`;
  };

  const stopAndroidCastPolling = (): void => {
    if (androidCastPollTimer) {
      clearInterval(androidCastPollTimer);
      androidCastPollTimer = 0;
    }
    androidCastPollInFlight = false;
  };

  const applyAndroidBridgeCastStatus = (st: AndroidBridgeCastStatus): void => {
    castState = st.state;
    castUrl = st.url;
    castLanUrl = null;
    castRelays = st.relays;
    castLanHint = false;
    castError = st.error;
    castErrorDetails = st.errorDetails;
    if (st.state === 'idle') {
      androidCastActive = false;
      stopAndroidCastPolling();
    }
    notifyStatus();
  };

  const pollAndroidBridgeCastOnce = async (): Promise<void> => {
    if (disposed || androidCastPollInFlight) return;
    androidCastPollInFlight = true;
    try {
      const st = await fetchAndroidBridgeCastStatus();
      if (disposed || !androidCastActive) return;
      if (st) applyAndroidBridgeCastStatus(st);
    } finally {
      androidCastPollInFlight = false;
    }
  };

  const startAndroidCastPolling = (): void => {
    if (androidCastPollTimer) return;
    androidCastPollTimer = window.setInterval(() => {
      if (disposed || !androidCastActive) {
        stopAndroidCastPolling();
        return;
      }
      void pollAndroidBridgeCastOnce();
    }, 1200);
  };

  const stopCastHost = (): void => {
    if (castHost) {
      const h = castHost;
      castHost = null;
      h.close();
    }
    const hadAndroidCast = androidCastActive || (transport === 'remote' && remoteBackend === 'android-webview' && castState !== 'idle');
    androidCastActive = false;
    stopAndroidCastPolling();
    if (hadAndroidCast) {
      void stopAndroidBridgeCast();
    }
    if (transport !== 'cast') {
      castState = 'idle';
      castUrl = null;
      castLanUrl = null;
      castRelays = 0;
      castLanHint = false;
      castError = null;
      castErrorDetails = null;
    }
    notifyStatus();
  };

  const releaseCurrentStream = (): void => {
    cancelFramePump();
    stopTrackPump();
    resetStagingCache();
    if (remoteSession) {
      const sess = remoteSession;
      remoteSession = null;
      sess.stop();
    }
    if (remoteFrame) {
      try { remoteFrame.close(); } catch { /* ignore */ }
      remoteFrame = null;
    }
    if (castReceiver) {
      const recv = castReceiver;
      castReceiver = null;
      recv.close();
      castState = 'idle';
      castError = null;
      castErrorDetails = null;
      castCanInput = false;
      castCanSquare = false;
    }
    cachedEditableRects = [];
    remoteUrl = null;
    transport = null;
    if (videoTrack) {
      videoTrack.removeEventListener('ended', handleTrackEnded);
      videoTrack = null;
    }
    if (stream) {
      stream.removeEventListener('inactive', handleTrackEnded);
      for (const t of stream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      stream = null;
    }
    if (video) {
      video.removeEventListener('resize', onVideoResize);
      try { video.pause(); } catch { /* ignore */ }
      video.srcObject = null;
      try { video.remove(); } catch { /* ignore */ }
      video = null;
    }
    freezeCanvas = null;
    freezeCtx = null;
    pendingHiddenPaint = false;
    lastPaintedSquare = false;
    lastStreamFrameW = 0;
    lastStreamFrameH = 0;
  };

  const stop = (): void => {
    startSeq++;
    const wasActive = state === 'live' || state === 'paused';
    const wasIdle = state === 'idle' && error === null && castState === 'idle';
    clearPendingWheel();
    clearFocus();
    if (castHost) {
      const h = castHost;
      castHost = null;
      h.close();
      castState = 'idle';
      castUrl = null;
      castLanUrl = null;
      castRelays = 0;
      castLanHint = false;
      castError = null;
      castErrorDetails = null;
    }
    if (androidCastActive) {
      // Stop local UI polling without killing the Android Bridge's independent Cast service.
      androidCastActive = false;
      stopAndroidCastPolling();
      castState = 'idle';
      castUrl = null;
      castLanUrl = null;
      castRelays = 0;
      castLanHint = false;
      castError = null;
      castErrorDetails = null;
    }
    releaseCurrentStream();
    state = 'idle';
    label = null;
    error = null;
    errorDetails = null;
    displaySurface = null;
    videoW = 0;
    videoH = 0;
    lastScene = null;
    destroyFallbackOverlay();
    if (wasActive) {
      bridge.setStreaming(false);
      onActiveChange(false, settings.fit);
    }
    if (!wasIdle || wasActive) {
      notifyStatus();
      notifySnapshot(true);
      paintOverlayOrHost();
    }
  };

  function handleTrackEnded(): void {
    stop();
  }

  const attachStream = async (nextStream: MediaStream, knownBoundTabId?: number): Promise<boolean> => {
    const seq = ++startSeq;
    const nextTrack = nextStream.getVideoTracks()[0];
    if (!nextTrack) {
      for (const t of nextStream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      return false;
    }

    // Notify extension immediately so it can bind the captured tab, attach CDP, and return focus
    // to Ghost Cube before waiting on the first frame (which can stall in a backgrounded tab).
    const surface = (nextTrack.getSettings?.() as TrackSettingsExt | undefined)?.displaySurface;
    bridge.notifyCaptureStarted(nextTrack.label || '', surface, knownBoundTabId);

    // Prefer direct MediaStreamTrackProcessor (`VideoFrame` stream) in Chrome to bypass
    // `<video>` / `WebMediaPlayerMSCompositor` idle throttling on scroll wakeups; fall
    // back to a DOM-attached hidden `<video>` in Safari/Firefox.
    const direct = await openTrackFrameReader(nextTrack, 1200);
    let nextVideo: HTMLVideoElement | null = null;
    if (!direct) {
      nextVideo = document.createElement('video');
      nextVideo.muted = true;
      nextVideo.playsInline = true;
      nextVideo.autoplay = true;
      attachHiddenVideoElement(nextVideo);
      nextVideo.srcObject = nextStream;

      try {
        await nextVideo.play();
      } catch {
        // Wait for metadata if play() rejected before the first frame arrived.
      }

      if (nextVideo.readyState < 2 || nextVideo.videoWidth <= 0) {
        const vidEl = nextVideo;
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            vidEl.removeEventListener('loadeddata', finish);
            vidEl.removeEventListener('loadedmetadata', finish);
            vidEl.removeEventListener('playing', finish);
            resolve();
          };
          const timer = window.setTimeout(finish, 1200);
          vidEl.addEventListener('loadeddata', finish, { once: true });
          vidEl.addEventListener('loadedmetadata', finish, { once: true });
          vidEl.addEventListener('playing', finish, { once: true });
        });
      }
    }

    if (seq !== startSeq || nextTrack.readyState === 'ended') {
      if (state !== 'live' && state !== 'paused') {
        bridge.setStreaming(false);
      }
      if (direct) {
        if (direct.initialFrame) {
          try { direct.initialFrame.close(); } catch { /* ignore */ }
        }
        void direct.reader.cancel().catch(() => {});
      }
      for (const t of nextStream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      if (nextVideo) {
        try { nextVideo.pause(); } catch { /* ignore */ }
        nextVideo.srcObject = null;
        try { nextVideo.remove(); } catch { /* ignore */ }
      }
      return false;
    }

    // Replace any previous stream only after the new one is live and ready.
    clearPendingWheel();
    clearFocus();
    releaseCurrentStream();
    transport = 'capture';
    stream = nextStream;
    videoTrack = nextTrack;
    video = nextVideo;
    if (direct) {
      liveFrame = direct.initialFrame;
      const dims = direct.initialFrame ? getVideoFrameDims(direct.initialFrame) : { w: 0, h: 0 };
      const st = nextTrack.getSettings?.();
      videoW = dims.w || (typeof st?.width === 'number' ? st.width : 0);
      videoH = dims.h || (typeof st?.height === 'number' ? st.height : 0);
    } else if (nextVideo) {
      videoW = nextVideo.videoWidth;
      videoH = nextVideo.videoHeight;
    }
    videoFrameSeq++;
    lastStreamFrameW = videoW;
    lastStreamFrameH = videoH;
    lastPaintedSquare = isRoughlySquare(videoW, videoH);
    pendingHiddenPaint = false;
    displaySurface = surface ?? null;
    label = describeCaptureTrack(nextTrack);
    error = null;
    state = 'live';

    nextTrack.addEventListener('ended', handleTrackEnded, { once: true });
    nextStream.addEventListener('inactive', handleTrackEnded, { once: true });
    if (nextVideo) {
      nextVideo.addEventListener('resize', onVideoResize);
    }

    if (castHost) {
      castHost.replaceStream(nextStream);
      castHost.sendMeta(buildCastHostMeta());
    }

    onActiveChange(true, settings.fit);
    notifyStatus();
    if (direct) {
      startTrackPumpLoop(direct.reader, nextTrack, direct.pendingFirstRead);
    } else {
      scheduleFramePump();
    }
    paintOverlayOrHost();
    notifySnapshot(true);
    return true;
  };

  const refreshRemoteAvailability = async (): Promise<boolean> => {
    if (disposed) return false;
    if (remoteProbePromise) return remoteProbePromise;
    remoteProbePromise = discoverRemoteBrowser()
      .then((found) => {
        if (disposed) return false;
        const nextUrl = found?.wsUrl ?? null;
        const nextBackend = found?.backend ?? null;
        const nextCastHost = Boolean(found?.castHost);
        const changed = nextUrl !== remoteWsUrl || nextBackend !== remoteBackend || nextCastHost !== remoteCastHost;
        remoteWsUrl = nextUrl;
        remoteBackend = nextBackend;
        remoteCastHost = nextCastHost;
        if (changed) notifyStatus();
        return remoteWsUrl !== null;
      })
      .finally(() => {
        remoteProbePromise = null;
      });
    return remoteProbePromise;
  };

  const startRemote = async (url?: string): Promise<boolean> => {
    if (transport === 'remote' && remoteSession && (state === 'live' || state === 'paused')) {
      if (url) {
        remoteSession.navigate('goto', url);
        if (state === 'paused') togglePause();
        return true;
      }
      if (state === 'paused') togglePause();
      return true;
    }

    const hadActiveStream = state === 'live' || state === 'paused';
    const seq = ++startSeq;
    if (!hadActiveStream) {
      state = 'starting';
      error = null;
      notifyStatus();
    }

    if (!remoteWsUrl) {
      await refreshRemoteAvailability();
      if (seq !== startSeq || disposed) return false;
    }
    if (!remoteWsUrl) {
      error = isAndroidBrowser()
        ? 'Android Bridge not running. Tap Start Bridge or toggle the Ghost Bridge Quick Settings tile.'
        : 'Local remote browser server not running. Run npm run dev:lan:remote on your computer.';
      if (!hadActiveStream) state = 'error';
      notifyStatus();
      return false;
    }

    clearPendingWheel();
    clearFocus();
    releaseCurrentStream();
    bridge.setStreaming(false);

    let sessionRef: RemoteBrowserSession | null = null;
    const sess = createRemoteBrowserSession(remoteWsUrl, {
      onFrame: (bitmap) => {
        if (disposed || remoteSession !== sessionRef) {
          bitmap.close();
          return;
        }
        const prev = remoteFrame;
        remoteFrame = bitmap;
        if (prev) {
          try { prev.close(); } catch { /* ignore */ }
        }
        videoFrameSeq++;
        const dimChanged = bitmap.width !== videoW || bitmap.height !== videoH;
        if (dimChanged) {
          videoW = bitmap.width;
          videoH = bitmap.height;
          notifyStatus();
        }
        if (state === 'live') {
          paintOverlayOrHost(true);
          notifySnapshot();
        }
      },
      onState: (rs) => {
        if (disposed || remoteSession !== sessionRef) return;
        remoteUrl = rs.url || remoteUrl;
        remoteSquareViewport = rs.squareViewport;
        remoteSquareSize = rs.squareSize;
        if (rs.title) {
          label = rs.title.length > 34 ? `${rs.title.slice(0, 33)}…` : rs.title;
        }
        if (rs.error) {
          error = rs.error;
        } else {
          error = null;
        }
        notifyStatus();
      },
      onInputFocus: (focus) => {
        if (disposed || remoteSession !== sessionRef) return;
        mergeEditableFocusRect(focus);
        if (focus.editable && state === 'live' && getStickerInteractMode() !== 'cube') {
          stealHostFocus();
          if (!keyboardFocused) {
            keyboardFocused = true;
            syncFocusState();
          }
          if (isMobileKeyboardContext()) {
            mobileImeProxy.open(focus);
          }
        } else if (!focus.editable) {
          mobileImeProxy.close({ blurRemote: false });
        }
      },
      onEditableRects: (rects) => {
        if (disposed || remoteSession !== sessionRef) return;
        cachedEditableRects = [...rects];
      },
      onClose: (reason) => {
        if (disposed || remoteSession !== sessionRef) return;
        const closeErr = reason || null;
        stop();
        if (closeErr) {
          error = closeErr;
          state = 'error';
          notifyStatus();
        }
        void refreshRemoteAvailability();
      },
    });
    sessionRef = sess;
    remoteSession = sess;
    transport = 'remote';
    remoteUrl = url || null;
    if (url) {
      try { label = new URL(url).hostname; } catch { label = 'Remote tab'; }
    } else {
      label = remoteBackend === 'android-webview' ? 'Android WebView' : 'Remote tab';
    }

    const ok = await sess.start(url, { square: remoteSquareViewport, size: remoteSquareSize });
    if (seq !== startSeq || disposed || remoteSession !== sess) {
      sess.stop();
      return false;
    }
    if (!ok) {
      const errMsg = sess.getState().error || (
        remoteBackend === 'android-webview'
          ? 'Could not reach Ghost Cube Bridge on 127.0.0.1:17420.'
          : 'Could not connect to local remote browser server.'
      );
      releaseCurrentStream();
      remoteWsUrl = null;
      remoteBackend = null;
      remoteCastHost = false;
      state = 'error';
      error = errMsg;
      notifyStatus();
      void refreshRemoteAvailability();
      return false;
    }

    error = null;
    state = 'live';
    onActiveChange(true, settings.fit);
    notifyStatus();
    paintOverlayOrHost();
    notifySnapshot(true);
    if (remoteBackend === 'android-webview' && remoteCastHost) {
      void fetchAndroidBridgeCastStatus().then((st) => {
        if (disposed || transport !== 'remote' || remoteBackend !== 'android-webview' || !st) return;
        if (st.state !== 'idle') {
          androidCastActive = true;
          applyAndroidBridgeCastStatus(st);
          startAndroidCastPolling();
        }
      });
    }
    return true;
  };

  const attachIncomingCastStream = async (remoteStream: MediaStream, expectedSeq: number): Promise<void> => {
    const nextTrack = remoteStream.getVideoTracks()[0];
    if (!nextTrack || expectedSeq !== startSeq || disposed) return;

    const direct = await openTrackFrameReader(nextTrack, 4000);
    let nextVideo: HTMLVideoElement | null = null;
    if (!direct) {
      nextVideo = document.createElement('video');
      nextVideo.muted = true;
      nextVideo.playsInline = true;
      nextVideo.autoplay = true;
      attachHiddenVideoElement(nextVideo);
      nextVideo.srcObject = remoteStream;

      try {
        await nextVideo.play();
      } catch { /* wait for metadata/playing */ }

      if (nextVideo.readyState < 2 || nextVideo.videoWidth <= 0) {
        const vidEl = nextVideo;
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            vidEl.removeEventListener('loadeddata', finish);
            vidEl.removeEventListener('loadedmetadata', finish);
            vidEl.removeEventListener('playing', finish);
            resolve();
          };
          const timer = window.setTimeout(finish, 4000);
          vidEl.addEventListener('loadeddata', finish, { once: true });
          vidEl.addEventListener('loadedmetadata', finish, { once: true });
          vidEl.addEventListener('playing', finish, { once: true });
        });
      }
    }

    if (expectedSeq !== startSeq || disposed || !castReceiver) {
      if (direct) {
        if (direct.initialFrame) {
          try { direct.initialFrame.close(); } catch { /* ignore */ }
        }
        void direct.reader.cancel().catch(() => {});
      }
      if (nextVideo) {
        try { nextVideo.pause(); } catch { /* ignore */ }
        nextVideo.srcObject = null;
        try { nextVideo.remove(); } catch { /* ignore */ }
      }
      return;
    }

    stopTrackPump();
    if (video) {
      video.removeEventListener('resize', onVideoResize);
      try { video.pause(); } catch { /* ignore */ }
      video.srcObject = null;
      try { video.remove(); } catch { /* ignore */ }
    }
    stream = remoteStream;
    videoTrack = nextTrack;
    video = nextVideo;
    if (direct) {
      liveFrame = direct.initialFrame;
      const dims = direct.initialFrame ? getVideoFrameDims(direct.initialFrame) : { w: 0, h: 0 };
      const st = nextTrack.getSettings?.();
      videoW = dims.w || (typeof st?.width === 'number' ? st.width : 0);
      videoH = dims.h || (typeof st?.height === 'number' ? st.height : 0);
    } else if (nextVideo) {
      videoW = nextVideo.videoWidth;
      videoH = nextVideo.videoHeight;
    }
    videoFrameSeq++;
    transport = 'cast';
    if (!label) label = 'Live cast';
    error = null;
    errorDetails = null;
    state = 'live';

    if (nextVideo) {
      nextVideo.addEventListener('resize', onVideoResize);
    }
    onActiveChange(true, settings.fit);
    notifyStatus();
    if (direct) {
      startTrackPumpLoop(direct.reader, nextTrack, direct.pendingFirstRead);
    } else {
      scheduleFramePump();
    }
    paintOverlayOrHost();
    notifySnapshot(true);
    castSquareCheckRetries = 0;
    scheduleCastSquareAspectCheck(550);
  };

  const startCastHost = async (): Promise<string | null> => {
    if (transport === 'remote' && remoteBackend === 'android-webview' && (state === 'live' || state === 'paused')) {
      if (androidCastActive && castUrl && castState !== 'idle' && castState !== 'error') {
        startAndroidCastPolling();
        return castUrl;
      }
      if (!remoteCastHost) {
        castState = 'error';
        castError = 'Update Ghost Cube Bridge APK (v0.3.0+) to cast to another device.';
        castErrorDetails = castError;
        notifyStatus();
        return null;
      }
      castState = 'waiting';
      castError = null;
      castErrorDetails = null;
      notifyStatus();
      const st = await startAndroidBridgeCast(resolveAndroidCastAppUrl());
      if (disposed || transport !== 'remote' || remoteBackend !== 'android-webview') return null;
      if (!st) {
        castState = 'error';
        castError = 'Could not start Android Bridge cast host on 127.0.0.1:17420.';
        castErrorDetails = castError;
        notifyStatus();
        return null;
      }
      androidCastActive = st.state !== 'idle';
      applyAndroidBridgeCastStatus(st);
      if (androidCastActive) {
        startAndroidCastPolling();
      }
      return st.url;
    }

    if (transport !== 'capture' || !stream || (state !== 'live' && state !== 'paused')) {
      castError = 'Start a live tab capture first.';
      castErrorDetails = castError;
      notifyStatus();
      return null;
    }
    if (castHost) return castHost.getStatus().url;
    const mod = await import('../cast/webrtc-cast');
    if (disposed || transport !== 'capture' || !stream) return null;
    let hostRef: CastHostController | null = null;
    const host = await mod.createCastHost({
      getStream: () => stream,
      getMeta: buildCastHostMeta,
      onRemoteInput: (ev) => {
        if (transport === 'capture' && state === 'live' && displaySurface !== 'window' && displaySurface !== 'monitor') {
          bridge.sendInput(ev);
        }
      },
      onRemoteNavigate: (action, url) => {
        if (transport === 'capture') bridge.navigate(action, url);
      },
      onRemoteSquare: (enabled, size, forceResync) => {
        if (transport !== 'capture') return;
        if (forceResync && enabled) bridge.resyncSquareViewport();
        else bridge.setSquareViewport(enabled, size);
      },
      onDataChannelOpen: () => {
        if (castHost && lastBridgeEditableRects.length > 0) {
          castHost.sendEditableRects(lastBridgeEditableRects);
        }
      },
      onStatusChange: (st) => {
        if (disposed || (hostRef && castHost !== hostRef)) return;
        castState = st.state;
        castUrl = st.url;
        castLanUrl = st.lanUrl;
        castRelays = st.relays;
        castLanHint = st.lanFallbackHint;
        castError = st.error;
        castErrorDetails = st.errorDetails;
        notifyStatus();
      },
    });
    hostRef = host;
    if (disposed || transport !== 'capture' || !stream) {
      host.close();
      return null;
    }
    castHost = host;
    const st = host.getStatus();
    castState = st.state;
    castUrl = st.url;
    castLanUrl = st.lanUrl;
    castRelays = st.relays;
    castLanHint = st.lanFallbackHint;
    castError = st.error;
    castErrorDetails = st.errorDetails;
    notifyStatus();
    return st.url;
  };

  const createCastManualOffer = async (): Promise<string | null> => {
    if (transport === 'remote' && remoteBackend === 'android-webview') {
      if (!remoteCastHost) return null;
      const offer = await createAndroidBridgeManualOffer(resolveAndroidCastAppUrl());
      if (offer && !disposed) {
        androidCastActive = true;
        startAndroidCastPolling();
        void pollAndroidBridgeCastOnce();
      }
      return offer;
    }
    if (!castHost) {
      const url = await startCastHost();
      if (!url || !castHost) return null;
    }
    return castHost.createManualOffer();
  };

  const acceptCastManualAnswer = async (answerCode: string): Promise<boolean> => {
    if (transport === 'remote' && remoteBackend === 'android-webview') {
      const ok = await acceptAndroidBridgeManualAnswer(answerCode);
      if (ok && !disposed) {
        androidCastActive = true;
        startAndroidCastPolling();
        void pollAndroidBridgeCastOnce();
      }
      return ok;
    }
    if (!castHost) return false;
    return castHost.acceptManualAnswer(answerCode);
  };

  const joinCast = async (roomId: string, key: string): Promise<boolean> => {
    const seq = ++startSeq;
    clearPendingWheel();
    clearFocus();
    if (castHost) {
      const h = castHost;
      castHost = null;
      h.close();
      castUrl = null;
    }
    releaseCurrentStream();
    bridge.setStreaming(false);

    transport = 'cast';
    state = 'starting';
    castState = 'connecting';
    castError = null;
    castErrorDetails = null;
    castCanInput = false;
    castCanSquare = false;
    label = 'Live cast';
    error = null;
    errorDetails = null;
    notifyStatus();

    const mod = await import('../cast/webrtc-cast');
    if (seq !== startSeq || disposed) return false;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      let recvRef: CastReceiverController | null = null;
      const recv = mod.createCastReceiver(roomId, key, {
        onStream: (remoteStream) => {
          if (seq !== startSeq || disposed || (recvRef && castReceiver !== recvRef)) return;
          void attachIncomingCastStream(remoteStream, seq).then(() => done(true));
        },
        onMeta: (meta) => {
          if (seq !== startSeq || disposed || (recvRef && castReceiver !== recvRef)) return;
          label = meta.label || 'Live cast';
          remoteSquareViewport = meta.squareViewport;
          remoteSquareSize = meta.squareSize;
          castCanInput = meta.canInput;
          castCanSquare = meta.canSquare;
          if (import.meta.env.DEV) {
            debugIosKb('cast.meta', {
              meta,
              isApple: isAppleTouchDevice(),
              isMobileKb: isMobileKeyboardContext(),
              mode: getStickerInteractMode(),
              ua: navigator.userAgent,
              platform: navigator.platform,
              mtp: navigator.maxTouchPoints,
            });
          }
          notifyStatus();
          if (meta.squareViewport && meta.canSquare) {
            scheduleCastSquareAspectCheck(550);
          }
        },
        onInputFocus: (focus) => {
          if (seq !== startSeq || disposed || (recvRef && castReceiver !== recvRef)) return;
          if (import.meta.env.DEV) {
            debugIosKb('cast.input-focus', {
              focus,
              imeOpen: mobileImeProxy.isOpen(),
              state,
              mode: getStickerInteractMode(),
            });
          }
          mergeEditableFocusRect(focus);
          if (focus.editable && state === 'live' && getStickerInteractMode() !== 'cube') {
            stealHostFocus();
            if (!keyboardFocused) {
              keyboardFocused = true;
              syncFocusState();
            }
            if (isMobileKeyboardContext()) {
              mobileImeProxy.open(focus);
            }
          } else if (!focus.editable) {
            mobileImeProxy.close({ blurRemote: false });
          }
        },
        onEditableRects: (rects) => {
          if (seq !== startSeq || disposed || (recvRef && castReceiver !== recvRef)) return;
          cachedEditableRects = [...rects];
          if (import.meta.env.DEV) {
            debugIosKb('cast.editable-rects', {
              count: rects.length,
              rects: rects.slice(0, 8),
            });
          }
        },
        onStateChange: (nextState, errMsg, errDetails) => {
          if (seq !== startSeq || disposed || (recvRef && castReceiver !== recvRef)) return;
          castState = nextState;
          castError = errMsg ?? null;
          castErrorDetails = errDetails ?? errMsg ?? null;
          if (nextState === 'error' && errMsg) {
            error = errMsg;
            errorDetails = errDetails ?? errMsg;
            if (state === 'starting') state = 'error';
          }
          notifyStatus();
        },
        onEnded: (reason, errDetails) => {
          if (seq !== startSeq || disposed || (recvRef && castReceiver !== recvRef)) return;
          const prevErrDetails = errDetails || errorDetails || castErrorDetails;
          const err = (state === 'starting' || state === 'error')
            ? (reason || error || 'Could not connect to live cast.')
            : null;
          stop();
          if (err) {
            error = err;
            errorDetails = prevErrDetails || err;
            state = 'error';
            castState = 'error';
            castError = err;
            castErrorDetails = prevErrDetails || err;
            notifyStatus();
          }
          done(false);
        },
      });
      recvRef = recv;
      castReceiver = recv;
    });
  };

  const joinCastManual = async (offerCode: string): Promise<string | null> => {
    const seq = ++startSeq;
    clearPendingWheel();
    clearFocus();
    releaseCurrentStream();
    bridge.setStreaming(false);

    transport = 'cast';
    state = 'starting';
    castState = 'connecting';
    castError = null;
    castErrorDetails = null;
    castCanInput = false;
    castCanSquare = false;
    label = 'Live cast';
    error = null;
    errorDetails = null;
    notifyStatus();

    const mod = await import('../cast/webrtc-cast');
    if (seq !== startSeq || disposed) return null;

    const res = await mod.createManualCastReceiver(offerCode, {
      onStream: (remoteStream) => {
        if (seq !== startSeq || disposed) return;
        void attachIncomingCastStream(remoteStream, seq);
      },
      onMeta: (meta) => {
        if (seq !== startSeq || disposed) return;
        label = meta.label || 'Live cast';
        remoteSquareViewport = meta.squareViewport;
        remoteSquareSize = meta.squareSize;
        castCanInput = meta.canInput;
        castCanSquare = meta.canSquare;
        notifyStatus();
        if (meta.squareViewport && meta.canSquare) {
          scheduleCastSquareAspectCheck(550);
        }
      },
      onInputFocus: (focus) => {
        if (seq !== startSeq || disposed) return;
        mergeEditableFocusRect(focus);
        if (focus.editable && state === 'live' && getStickerInteractMode() !== 'cube' && isMobileKeyboardContext()) {
          mobileImeProxy.open(focus);
        } else if (!focus.editable) {
          mobileImeProxy.close({ blurRemote: false });
        }
      },
      onEditableRects: (rects) => {
        if (seq !== startSeq || disposed) return;
        cachedEditableRects = [...rects];
      },
      onStateChange: (nextState, errMsg, errDetails) => {
        if (seq !== startSeq || disposed) return;
        castState = nextState;
        castError = errMsg ?? null;
        castErrorDetails = errDetails ?? errMsg ?? null;
        notifyStatus();
      },
      onEnded: () => {
        if (seq !== startSeq || disposed) return;
        stop();
      },
    });
    if (!res) {
      state = 'error';
      error = 'Invalid manual offer code.';
      errorDetails = error;
      notifyStatus();
      return null;
    }
    castReceiver = res.controller;
    return res.answerCode;
  };

  const navigateRemote = (action: 'back' | 'forward' | 'reload' | 'goto', url?: string): void => {
    if (transport === 'cast' && castReceiver && castCanInput) {
      castReceiver.navigate(action, url);
      if (state === 'paused' && action === 'goto') togglePause();
      return;
    }
    if (transport !== 'remote' || !remoteSession) return;
    remoteSession.navigate(action, url);
    if (state === 'paused' && action === 'goto') togglePause();
  };

  const setRemoteSquareViewport = (enabled: boolean, size?: number): void => {
    remoteSquareViewport = enabled;
    if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
      remoteSquareSize = Math.round(Math.min(1440, Math.max(360, size)));
    }
    if (transport === 'cast' && castReceiver && castCanSquare) {
      castReceiver.setSquareViewport(enabled, size);
    } else if (transport === 'remote' && remoteSession) {
      remoteSession.setSquareViewport(enabled, size);
    }
    notifyStatus();
  };

  const sendRemoteText = (text: string): void => {
    if (!text) return;
    if (transport === 'remote' && remoteSession && state === 'live') {
      remoteSession.sendInput({ kind: 'text', text });
    } else if (transport === 'cast' && castReceiver && castCanInput && state === 'live') {
      castReceiver.sendInput({ kind: 'text', text });
    }
  };

  const sendRemoteKey = (key: string, code = key, keyCode = 0): void => {
    if (!key) return;
    if (transport === 'remote' && remoteSession && state === 'live') {
      remoteSession.sendInput({ kind: 'keydown', key, code, keyCode });
      remoteSession.sendInput({ kind: 'keyup', key, code, keyCode });
    } else if (transport === 'cast' && castReceiver && castCanInput && state === 'live') {
      castReceiver.sendInput({ kind: 'keydown', key, code, keyCode });
      castReceiver.sendInput({ kind: 'keyup', key, code, keyCode });
    }
  };

  const start = async (): Promise<boolean> => {
    if (!isLiveTabCaptureSupported()) {
      if (remoteWsUrl || await refreshRemoteAvailability()) {
        return startRemote();
      }
      error = isAndroidBrowser()
        ? 'Android Bridge not running. Tap Start Bridge or toggle the Ghost Bridge tile.'
        : 'Live tab capture is not supported in this browser.';
      if (state === 'idle') state = 'error';
      notifyStatus();
      return false;
    }

    const hadActiveStream = state === 'live' || state === 'paused';
    const seq = ++startSeq;
    if (!hadActiveStream) {
      state = 'starting';
      error = null;
      notifyStatus();
    }

    let nextStream: MediaStream;
    const CaptureControllerCtor = (globalThis as unknown as { CaptureController?: new () => CaptureControllerExt }).CaptureController;
    const controller = typeof CaptureControllerCtor === 'function' ? new CaptureControllerCtor() : undefined;
    bridge.notifyCapturePicking(true);
    try {
      const videoConstraints: DisplayVideoConstraintsExt = {
        displaySurface: 'browser',
        frameRate: { ideal: 60 },
      };
      const options: DisplayMediaOptionsExt = {
        video: videoConstraints,
        audio: false,
        preferCurrentTab: false,
        selfBrowserSurface: 'exclude',
        monitorTypeSurfaces: 'exclude',
        surfaceSwitching: 'include',
        ...(controller ? { controller } : {}),
      };
      nextStream = await navigator.mediaDevices.getDisplayMedia(options);
      // Explicitly focus the captured tab so Chrome deterministically activates it for extension
      // auto-binding (the extension then switches focus right back to Ghost Cube).
      const pickedSurface = (nextStream.getVideoTracks()[0]?.getSettings?.() as TrackSettingsExt | undefined)?.displaySurface;
      if (controller?.setFocusBehavior && (!pickedSurface || pickedSurface === 'browser')) {
        try {
          controller.setFocusBehavior('focus-captured-surface');
        } catch { /* ignore */ }
      }
    } catch (err) {
      bridge.notifyCapturePicking(false);
      if (seq !== startSeq) return false;
      if (hadActiveStream) {
        // User canceled "Switch tab" — keep the existing stream running uninterrupted.
        return false;
      }
      if (isPickerDismissError(err)) {
        state = 'idle';
        error = null;
      } else {
        state = 'error';
        error = err instanceof Error ? err.message : 'Unable to capture tab.';
      }
      notifyStatus();
      return false;
    }

    if (seq !== startSeq) {
      bridge.notifyCapturePicking(false);
      for (const t of nextStream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      return false;
    }

    return attachStream(nextStream);
  };

  const startFromUrl = async (url: string): Promise<boolean> => {
    if (transport === 'cast' && castReceiver && castCanInput && (state === 'live' || state === 'paused')) {
      castReceiver.navigate('goto', url);
      if (state === 'paused') togglePause();
      return true;
    }

    if (transport === 'remote' && remoteSession && (state === 'live' || state === 'paused')) {
      remoteSession.navigate('goto', url);
      if (state === 'paused') togglePause();
      return true;
    }

    if (!isLiveTabCaptureSupported()) {
      if (remoteWsUrl || await refreshRemoteAvailability()) {
        return startRemote(url);
      }
      error = isAndroidBrowser()
        ? 'Android Bridge not running. Tap Start Bridge or toggle the Ghost Bridge tile.'
        : 'Live tab capture is not supported in this browser.';
      if (state === 'idle') state = 'error';
      notifyStatus();
      return false;
    }

    const bs = bridge.getState();

    // If already streaming and bound via the extension, navigate the live tab directly (zero dialog).
    if ((state === 'live' || state === 'paused') && bs.connected && bs.boundTab) {
      bridge.navigate('goto', url);
      if (state === 'paused') togglePause();
      return true;
    }

    // With the v0.3+ extension connected, open & bind the URL at tab index 0 and launch Chrome's
    // tabs-only picker (no Window or Entire Screen options) in a single click.
    if (bs.connected && bs.desktopCapture) {
      const hadActiveStream = state === 'live' || state === 'paused';
      const seq = ++startSeq;
      if (!hadActiveStream) {
        state = 'starting';
        error = null;
        notifyStatus();
      }

      const res = await bridge.openAndCaptureUrl(url);
      if (seq !== startSeq) return false;

      if (res.canceled) {
        if (!hadActiveStream) {
          state = 'idle';
          error = null;
          notifyStatus();
        }
        return false;
      }

      if (res.streamId && typeof navigator.mediaDevices?.getUserMedia === 'function') {
        try {
          const dpr = window.devicePixelRatio || 1;
          const maxWidth = Math.min(3840, Math.max(1920, Math.round(window.screen.width * dpr)));
          const maxHeight = Math.min(2160, Math.max(1080, Math.round(window.screen.height * dpr)));
          const nextStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
              mandatory: {
                chromeMediaSource: 'desktop',
                chromeMediaSourceId: res.streamId,
                maxWidth,
                maxHeight,
                maxFrameRate: 60,
              },
            } as unknown as MediaTrackConstraints,
          });
          if (seq !== startSeq) {
            for (const t of nextStream.getTracks()) {
              try { t.stop(); } catch { /* ignore */ }
            }
            return false;
          }
          return attachStream(nextStream, typeof res.tabId === 'number' ? res.tabId : undefined);
        } catch {
          if (seq !== startSeq) return false;
          // Fall back to getDisplayMedia if getUserMedia rejects the desktopCapture streamId.
        }
      }

      if (!hadActiveStream) {
        state = 'idle';
      }
      return start();
    }

    // Fallback (extension not installed or older version): open the tab and open the tab-focused picker.
    if (bs.connected) {
      bridge.openUrl(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
      try { window.focus(); } catch { /* ignore */ }
    }
    return start();
  };

  const togglePause = (): void => {
    if (transport === 'remote' && remoteSession) {
      if (state === 'live') {
        clearPendingWheel();
        clearFocus();
        if (remoteFrame && remoteFrame.width > 0 && remoteFrame.height > 0) {
          if (!freezeCanvas) {
            freezeCanvas = document.createElement('canvas');
            freezeCtx = freezeCanvas.getContext('2d');
          }
          if (freezeCanvas && freezeCtx) {
            freezeCanvas.width = remoteFrame.width;
            freezeCanvas.height = remoteFrame.height;
            freezeCtx.drawImage(remoteFrame, 0, 0, freezeCanvas.width, freezeCanvas.height);
            freezeFrameSeq++;
          }
        }
        remoteSession.pause();
        state = 'paused';
        notifyStatus();
        paintOverlayOrHost();
        notifySnapshot(true);
      } else if (state === 'paused') {
        freezeCanvas = null;
        freezeCtx = null;
        videoFrameSeq++;
        state = 'live';
        remoteSession.resume();
        notifyStatus();
        paintOverlayOrHost();
        notifySnapshot(true);
      }
      return;
    }
    if (trackReader || liveFrame) {
      if (state === 'live') {
        clearPendingWheel();
        clearFocus();
        if (liveFrame) {
          const { w, h } = getVideoFrameDims(liveFrame);
          if (w > 0 && h > 0) {
            if (!freezeCanvas) {
              freezeCanvas = document.createElement('canvas');
              freezeCtx = freezeCanvas.getContext('2d');
            }
            if (freezeCanvas && freezeCtx) {
              freezeCanvas.width = w;
              freezeCanvas.height = h;
              freezeCtx.drawImage(liveFrame, 0, 0, w, h);
              freezeFrameSeq++;
            }
          }
          try { liveFrame.close(); } catch { /* ignore */ }
          liveFrame = null;
        }
        state = 'paused';
        if (transport === 'capture') bridge.setStreaming(false);
        notifyStatus();
        paintOverlayOrHost();
        notifySnapshot(true);
      } else if (state === 'paused') {
        // Keep freezeCanvas as a seamless bridge on static tabs until the next VideoFrame arrives.
        videoFrameSeq++;
        state = 'live';
        if (transport === 'capture') bridge.setStreaming(true);
        notifyStatus();
        paintOverlayOrHost();
        notifySnapshot(true);
      }
      return;
    }
    if (!video) return;
    if (state === 'live') {
      clearPendingWheel();
      clearFocus();
      cancelFramePump();
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        if (!freezeCanvas) {
          freezeCanvas = document.createElement('canvas');
          freezeCtx = freezeCanvas.getContext('2d');
        }
        if (freezeCanvas && freezeCtx) {
          freezeCanvas.width = video.videoWidth;
          freezeCanvas.height = video.videoHeight;
          freezeCtx.drawImage(video, 0, 0, freezeCanvas.width, freezeCanvas.height);
          freezeFrameSeq++;
        }
      }
      try { video.pause(); } catch { /* ignore */ }
      state = 'paused';
      if (transport === 'capture') bridge.setStreaming(false);
      notifyStatus();
      paintOverlayOrHost();
      notifySnapshot(true);
    } else if (state === 'paused') {
      freezeCanvas = null;
      freezeCtx = null;
      videoFrameSeq++;
      state = 'live';
      if (transport === 'capture') bridge.setStreaming(true);
      void video.play().catch(() => { /* ignore */ });
      notifyStatus();
      scheduleFramePump();
      paintOverlayOrHost();
      notifySnapshot(true);
    }
  };

  const updateSettings = (patch: Partial<LiveTabStickerSettings>): void => {
    const next: LiveTabStickerSettings = {
      mapping: patch.mapping ?? settings.mapping,
      aspect: patch.aspect ?? settings.aspect,
      fit: patch.fit ?? settings.fit,
    };
    if (
      next.mapping === settings.mapping
      && next.aspect === settings.aspect
      && next.fit === settings.fit
    ) {
      return;
    }
    const fitChanged = next.fit !== settings.fit;
    const mappingChanged = next.mapping !== settings.mapping;
    settings = next;
    if (mappingChanged) {
      activeDragPointerId = null;
      activeDragKey = null;
    }
    if (fitChanged && (state === 'live' || state === 'paused')) {
      onActiveChange(true, settings.fit);
    }
    notifyStatus();
    paintOverlayOrHost();
    notifySnapshot(true);
  };

  // ---- Coordinate mapping & direct HTML-sticker-like input forwarding ----

  const isUiTarget = (target: EventTarget | null): boolean =>
    target instanceof Element && Boolean(target.closest(UI_IGNORE_SELECTOR));

  const isOverCubeBody = (
    scene: HtmlStickerScene,
    rect: DOMRect,
    clientX: number,
    clientY: number,
  ): boolean => {
    if (!rect.width || !rect.height) return false;
    const vx = (clientX - rect.left) * (scene.viewW / rect.width) - scene.originX;
    const vy = (clientY - rect.top) * (scene.viewH / rect.height) - scene.originY;
    const { occluders } = scene;
    for (let k = occluders.length - 1; k >= 0; k--) {
      const occ = occluders[k];
      if (vx < occ.minX || vx > occ.maxX || vy < occ.minY || vy > occ.maxY) continue;
      if (pointInPoly(vx, vy, occ.poly)) return true;
    }
    return false;
  };

  const findDrawByKey = (scene: HtmlStickerScene, key: string | null): HtmlStickerDraw | null => {
    if (!key) return null;
    for (let i = 0; i < scene.draws.length; i++) {
      const d = scene.draws[i];
      if (!d.isBack && `${d.pieceIndex}:${d.faceIndex}` === key) return d;
    }
    return null;
  };

  const findClosestFaceDraw = (
    scene: HtmlStickerScene,
    fDraw: HtmlStickerDraw,
    rect: DOMRect,
    clientX: number,
    clientY: number,
  ): HtmlStickerDraw => {
    const hit = hitTestStickerScene(scene, rect, clientX, clientY);
    if (hit && isSameStickerFace(hit, fDraw)) return hit;
    const sx = (clientX - rect.left) * (scene.viewW / rect.width) - scene.originX;
    const sy = (clientY - rect.top) * (scene.viewH / rect.height) - scene.originY;
    let best = fDraw;
    let bestDist = Infinity;
    for (let i = 0; i < scene.draws.length; i++) {
      const d = scene.draws[i];
      if (!isSameStickerFace(d, fDraw)) continue;
      const cx = (d.minX + d.maxX) * 0.5;
      const cy = (d.minY + d.maxY) * 0.5;
      const dist = Math.hypot(sx - cx, sy - cy);
      if (dist < bestDist) {
        bestDist = dist;
        best = d;
      }
    }
    return best;
  };

  const findClosestCubeDraw = (
    scene: HtmlStickerScene,
    rect: DOMRect,
    clientX: number,
    clientY: number,
  ): HtmlStickerDraw | null => {
    const hit = hitTestStickerScene(scene, rect, clientX, clientY);
    if (hit) return hit;
    const sx = (clientX - rect.left) * (scene.viewW / rect.width) - scene.originX;
    const sy = (clientY - rect.top) * (scene.viewH / rect.height) - scene.originY;
    let best: HtmlStickerDraw | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < scene.draws.length; i++) {
      const d = scene.draws[i];
      if (d.isBack) continue;
      const cx = (d.minX + d.maxX) * 0.5;
      const cy = (d.minY + d.maxY) * 0.5;
      const dist = Math.hypot(sx - cx, sy - cy);
      if (dist < bestDist) {
        bestDist = dist;
        best = d;
      }
    }
    return best;
  };

  const mapClientToTabUv = (
    draw: HtmlStickerDraw,
    scene: HtmlStickerScene,
    rect: DOMRect,
    clientX: number,
    clientY: number,
  ): { u: number; v: number; inFace: boolean; inVideo: boolean } | null => {
    if (!rect.width || !rect.height) return null;
    const srcW = Math.max(1, videoW || video?.videoWidth || 1280);
    const srcH = Math.max(1, videoH || video?.videoHeight || 720);
    const cssX = (clientX - rect.left) * (scene.viewW / rect.width);
    const cssY = (clientY - rect.top) * (scene.viewH / rect.height);
    const det = draw.a * draw.d - draw.b * draw.c;
    if (Math.abs(det) < 1e-6) return null;
    const rx = cssX - scene.originX - draw.e;
    const ry = cssY - scene.originY - draw.f;
    const u240 = (draw.d * rx - draw.c * ry) / det;
    const v240 = (-draw.b * rx + draw.a * ry) / det;
    const inFace = u240 >= 0 && u240 <= STICKER_TEX_SIZE && v240 >= 0 && v240 <= STICKER_TEX_SIZE;

    let normX: number;
    let normY: number;
    if (settings.mapping === 'cube') {
      const s = draw.shell >= 0 && draw.shell < 6 ? draw.shell : 2;
      const [col, row] = WHOLE_CUBE_WRAP_TILE[s];
      normX = (col + u240 / STICKER_TEX_SIZE) / 3;
      normY = (row + v240 / STICKER_TEX_SIZE) / 2;
    } else {
      const blitRect = computeShaderBlitRect(srcW, srcH, settings.aspect, STICKER_TEX_SIZE);
      normX = (u240 - blitRect.x) / blitRect.w;
      normY = (v240 - blitRect.y) / blitRect.h;
    }

    const inVideo = inFace && normX >= 0 && normX <= 1 && normY >= 0 && normY <= 1;
    const u = Math.max(0, Math.min(1, normX));
    const v = Math.max(0, Math.min(1, normY));
    return { u, v, inFace, inVideo };
  };

  const resolveActiveDragUv = (
    scene: HtmlStickerScene,
    rect: DOMRect,
    clientX: number,
    clientY: number,
  ): { u: number; v: number } | null => {
    let refDraw: HtmlStickerDraw | null;
    if (settings.mapping === 'cube') {
      refDraw = findClosestCubeDraw(scene, rect, clientX, clientY);
    } else {
      const base = findDrawByKey(scene, activeDragKey);
      refDraw = base
        ? findClosestFaceDraw(scene, base, rect, clientX, clientY)
        : hitTestStickerScene(scene, rect, clientX, clientY);
    }
    if (!refDraw) return null;
    const mapped = mapClientToTabUv(refDraw, scene, rect, clientX, clientY);
    return mapped ? { u: mapped.u, v: mapped.v } : null;
  };

  const onWindowTouchStart = (event: TouchEvent): void => {
    const mode = getStickerInteractMode();
    if (mode === 'cube' || !isInteractiveReady()) return;

    const targetEl = event.target instanceof Element ? event.target : null;
    if (isUiTarget(targetEl)) {
      mobileImeProxy.close({ blurRemote: false });
      if (keyboardFocused) {
        keyboardFocused = false;
        syncFocusState();
      }
      return;
    }

    if (event.touches.length > 1) {
      // Multi-touch (pinch-zoom / two-finger cube orbit) always belongs to the cube.
      touchGesture = null;
      activeDragPointerId = null;
      activeDragKey = null;
      clearPendingWheel();
      return;
    }

    const touch = event.changedTouches[0] ?? event.touches[0];
    if (!touch) return;

    const scene = lastScene ?? getScene();
    if (!scene.liveTab) return;
    const rect = getStageElement().getBoundingClientRect();
    const hit = hitTestStickerScene(scene, rect, touch.clientX, touch.clientY);
    if (!hit) {
      mobileImeProxy.close({ blurRemote: true });
      if (keyboardFocused || hoveredSticker) {
        keyboardFocused = false;
        hoveredSticker = false;
        syncFocusState();
      }
      return;
    }
    const mapped = mapClientToTabUv(hit, scene, rect, touch.clientX, touch.clientY);
    if (!mapped) return;

    const hitEditable = transport === 'cast' ? findCachedEditableAt(mapped.u, mapped.v) : null;
    if (import.meta.env.DEV) {
      debugIosKb('touch.start', {
        u: Math.round(mapped.u * 1000) / 1000,
        v: Math.round(mapped.v * 1000) / 1000,
        transport,
        mode,
        cachedCount: cachedEditableRects.length,
        hitEditable: Boolean(hitEditable),
        isApple: isAppleTouchDevice(),
        willPreventStart: mode === 'sticker' && !(hitEditable && isAppleTouchDevice()),
      });
    }
    if (mode === 'sticker') {
      // On iOS Safari, calling preventDefault() on touchstart/touchend over an editable hit
      // severs the trusted user gesture needed for synchronous input.focus() to open the
      // soft keyboard. Stopping propagation still blocks cube controls while touch-action:none
      // keeps the page from scrolling or zooming.
      if (!(hitEditable && isAppleTouchDevice())) {
        event.preventDefault();
      }
      event.stopImmediatePropagation();
    }
    flushPendingWheel();
    resetWheelAxisLatch();
    keyboardFocused = true;
    hoveredSticker = true;
    activeDragKey = `${hit.pieceIndex}:${hit.faceIndex}`;
    touchGesture = {
      pointerId: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      startU: mapped.u,
      startV: mapped.v,
      scrolled: false,
      dragKey: activeDragKey,
      hitEditable,
    };
    syncFocusState();
  };

  const onWindowTouchMove = (event: TouchEvent): void => {
    if (!touchGesture) return;
    const mode = getStickerInteractMode();
    if (mode === 'cube' || !isInteractiveReady()) {
      touchGesture = null;
      activeDragKey = null;
      clearPendingWheel();
      return;
    }
    if (event.touches.length > 1) {
      touchGesture = null;
      activeDragKey = null;
      clearPendingWheel();
      return;
    }
    let touch: Touch | null = null;
    for (let i = 0; i < event.changedTouches.length; i++) {
      if (event.changedTouches[i].identifier === touchGesture.pointerId) {
        touch = event.changedTouches[i];
        break;
      }
    }
    if (!touch) return;
    const scene = lastScene ?? getScene();
    if (!scene.liveTab) return;
    const rect = getStageElement().getBoundingClientRect();

    if (mode === 'sticker') {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    const travel = Math.hypot(touch.clientX - touchGesture.startX, touch.clientY - touchGesture.startY);
    if (!touchGesture.scrolled && travel > TOUCH_TAP_SLOP_PX) {
      touchGesture.scrolled = true;
    }
    if (touchGesture.scrolled) {
      const dx = touch.clientX - touchGesture.lastX;
      const dy = touch.clientY - touchGesture.lastY;
      touchGesture.lastX = touch.clientX;
      touchGesture.lastY = touch.clientY;
      const uv = resolveActiveDragUv(scene, rect, touch.clientX, touch.clientY)
        ?? { u: touchGesture.startU, v: touchGesture.startV };
      enqueueWheelDelta(uv.u, uv.v, -dx * TOUCH_SCROLL_GAIN, -dy * TOUCH_SCROLL_GAIN, {
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
      });
    }
  };

  const onWindowTouchEnd = (event: TouchEvent): void => {
    if (!touchGesture) return;
    let matched = false;
    for (let i = 0; i < event.changedTouches.length; i++) {
      if (event.changedTouches[i].identifier === touchGesture.pointerId) {
        matched = true;
        break;
      }
    }
    if (!matched) return;
    const g = touchGesture;
    touchGesture = null;
    activeDragKey = null;
    const mode = getStickerInteractMode();
    const isTap = mode !== 'cube' && !g.scrolled && isInteractiveReady();
    const syncEditable = isTap && transport === 'cast' && isMobileKeyboardContext()
      ? (g.hitEditable ?? findCachedEditableAt(g.startU, g.startV))
      : null;
    if (syncEditable) {
      // Open the mobile IME proxy synchronously inside touchend so iOS Safari (which blocks
      // async input.focus() from WebRTC DataChannel callbacks) raises the soft keyboard.
      mobileImeProxy.open(syncEditable, { fromGesture: true });
    } else if (isTap) {
      stealHostFocus();
    }
    if (mode === 'sticker') {
      if (!(syncEditable && isAppleTouchDevice())) {
        event.preventDefault();
      }
      event.stopImmediatePropagation();
    }
    if (import.meta.env.DEV) {
      debugIosKb('touch.end', {
        u: Math.round(g.startU * 1000) / 1000,
        v: Math.round(g.startV * 1000) / 1000,
        scrolled: g.scrolled,
        isTap,
        syncEditable: Boolean(syncEditable),
        willPreventEnd: mode === 'sticker' && !(syncEditable && isAppleTouchDevice()),
        activeAfter: document.activeElement?.id || document.activeElement?.tagName || 'none',
        vvH: window.visualViewport ? Math.round(window.visualViewport.height) : null,
        innerH: window.innerHeight,
      });
    }
    if (isTap) {
      const now = performance.now();
      lastTouchTapAt = now;
      if (
        lastDownButton === 0
        && now - lastDownTime <= DOUBLE_CLICK_MS
        && Math.hypot(g.startX - lastDownX, g.startY - lastDownY) <= DOUBLE_CLICK_SLOP_PX * 2
      ) {
        clickStreak = Math.min(3, clickStreak + 1);
      } else {
        clickStreak = 1;
      }
      lastDownTime = now;
      lastDownX = g.startX;
      lastDownY = g.startY;
      lastDownButton = 0;
      sendForwardInput({
        kind: 'move',
        u: g.startU,
        v: g.startV,
        button: 0,
        buttons: 0,
      });
      sendForwardInput({
        kind: 'down',
        u: g.startU,
        v: g.startV,
        button: 0,
        buttons: 1,
        clickCount: clickStreak,
      });
      sendForwardInput({
        kind: 'up',
        u: g.startU,
        v: g.startV,
        button: 0,
        buttons: 0,
        clickCount: clickStreak,
      });
    } else {
      flushPendingWheel();
    }
    hoveredSticker = false;
    syncFocusState();
  };

  const onWindowTouchCancel = (event: TouchEvent): void => {
    if (!touchGesture) return;
    for (let i = 0; i < event.changedTouches.length; i++) {
      if (event.changedTouches[i].identifier === touchGesture.pointerId) {
        touchGesture = null;
        activeDragKey = null;
        clearPendingWheel();
        hoveredSticker = false;
        syncFocusState();
        return;
      }
    }
  };

  const onWindowMouseDown = (event: MouseEvent): void => {
    const targetEl = event.target instanceof Element ? event.target : null;
    if (isUiTarget(targetEl)) return;
    // Prevent iOS Safari's synthetic mousedown (~45-170ms after touchend when preventDefault
    // was skipped to keep the trusted gesture) from blurring our active mobile IME proxy.
    if (mobileImeProxy.isOpen() || performance.now() - lastTouchTapAt < 650) {
      if (import.meta.env.DEV) {
        debugIosKb('mouse.down-prevented', {
          imeOpen: mobileImeProxy.isOpen(),
          dtMs: Math.round(performance.now() - lastTouchTapAt),
          target: targetEl?.tagName || 'none',
        });
      }
      event.preventDefault();
    }
  };

  const onWindowClick = (event: MouseEvent): void => {
    const targetEl = event.target instanceof Element ? event.target : null;
    if (isUiTarget(targetEl)) return;
    if (mobileImeProxy.isOpen() || performance.now() - lastTouchTapAt < 650) {
      if (import.meta.env.DEV) {
        debugIosKb('mouse.click', {
          imeOpen: mobileImeProxy.isOpen(),
          dtMs: Math.round(performance.now() - lastTouchTapAt),
          target: targetEl?.tagName || 'none',
          active: document.activeElement?.id || document.activeElement?.tagName || 'none',
        });
      }
      event.preventDefault();
    }
  };

  const onWindowPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    if (performance.now() - lastTouchTapAt < 650) return;
    const mode = getStickerInteractMode();
    if (mode === 'cube' || !isInteractiveReady()) return;

    const targetEl = event.target instanceof Element ? event.target : null;
    if (isUiTarget(targetEl)) {
      if (keyboardFocused) {
        keyboardFocused = false;
        syncFocusState();
      }
      return;
    }

    if (event.button > 2) return;

    const scene = lastScene ?? getScene();
    if (!scene.liveTab) return;
    const rect = getStageElement().getBoundingClientRect();
    const hit = hitTestStickerScene(scene, rect, event.clientX, event.clientY);

    if (!hit) {
      // Pressed on the black cube body seam or empty background -> let cube controls handle it
      // and release live-tab keyboard focus (matching HTML sticker behavior).
      if (keyboardFocused || hoveredSticker) {
        keyboardFocused = false;
        hoveredSticker = false;
        syncFocusState();
      }
      return;
    }

    // Pressed directly on a visible sticker polygon -> interact with the live tab immediately.
    const mapped = mapClientToTabUv(hit, scene, rect, event.clientX, event.clientY);
    if (!mapped) return;

    if (mode === 'sticker') {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    // Since preventDefault() above (and controls.ts in 'both' mode) suppresses native
    // focus changes on pointerdown, explicitly steal focus onto the cube stage so
    // typing and keyboard navigation immediately route into the clicked live tab element.
    stealHostFocus();
    flushPendingWheel();
    hoveredSticker = true;
    keyboardFocused = true;
    activeDragPointerId = event.pointerId;
    activeDragButton = event.button;
    activeDragKey = `${hit.pieceIndex}:${hit.faceIndex}`;
    syncFocusState();

    const now = performance.now();
    if (
      event.button === lastDownButton
      && now - lastDownTime <= DOUBLE_CLICK_MS
      && Math.hypot(event.clientX - lastDownX, event.clientY - lastDownY) <= DOUBLE_CLICK_SLOP_PX
    ) {
      clickStreak = Math.min(3, clickStreak + 1);
    } else {
      clickStreak = 1;
    }
    lastDownTime = now;
    lastDownX = event.clientX;
    lastDownY = event.clientY;
    lastDownButton = event.button;

    sendForwardInput({
      kind: 'down',
      u: mapped.u,
      v: mapped.v,
      button: event.button,
      buttons: event.buttons,
      clickCount: clickStreak,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    });
  };

  const onWindowPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    const mode = getStickerInteractMode();
    if (mode === 'cube' || !isInteractiveReady()) return;
    const scene = lastScene ?? getScene();
    if (!scene.liveTab) return;
    const rect = getStageElement().getBoundingClientRect();

    if (activeDragPointerId === event.pointerId) {
      if (mode === 'sticker') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      const uv = resolveActiveDragUv(scene, rect, event.clientX, event.clientY);
      if (uv) {
        const now = performance.now();
        if (now - lastMoveSentAt >= MOVE_THROTTLE_MS) {
          lastMoveSentAt = now;
          sendForwardInput({
            kind: 'move',
            u: uv.u,
            v: uv.v,
            button: activeDragButton,
            buttons: event.buttons,
            ctrlKey: event.ctrlKey,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            metaKey: event.metaKey,
          });
        }
      }
      return;
    }

    // Never interfere while dragging the cube body or background.
    if (event.buttons !== 0) return;

    const overUi = isUiTarget(event.target);
    const hit = overUi ? null : hitTestStickerScene(scene, rect, event.clientX, event.clientY);
    const nextHover = hit !== null;
    if (nextHover !== hoveredSticker) {
      hoveredSticker = nextHover;
      syncFocusState();
    }
    if (hit) {
      const now = performance.now();
      // Suppress idle hover moves briefly during active wheel scrolling so 100% of CDP frames go to scroll.
      if (now - lastWheelSentAt < 80 || now - lastMoveSentAt < MOVE_THROTTLE_MS) return;
      const mapped = mapClientToTabUv(hit, scene, rect, event.clientX, event.clientY);
      if (mapped) {
        lastMoveSentAt = now;
        sendForwardInput({
          kind: 'move',
          u: mapped.u,
          v: mapped.v,
          button: 0,
          buttons: 0,
          ctrlKey: event.ctrlKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
        });
      }
    }
  };

  const onWindowPointerUp = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    if (activeDragPointerId === event.pointerId) {
      const mode = getStickerInteractMode();
      if (mode === 'sticker') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      const scene = lastScene ?? getScene();
      const rect = getStageElement().getBoundingClientRect();
      if (mode !== 'cube' && isInteractiveReady() && scene.liveTab) {
        const uv = resolveActiveDragUv(scene, rect, event.clientX, event.clientY);
        if (uv) {
          sendForwardInput({
            kind: 'up',
            u: uv.u,
            v: uv.v,
            button: event.button,
            buttons: event.buttons,
            clickCount: Math.max(1, clickStreak),
            ctrlKey: event.ctrlKey,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            metaKey: event.metaKey,
          });
        }
      }
      activeDragPointerId = null;
      activeDragKey = null;
      hoveredSticker = mode !== 'cube'
        && !isUiTarget(event.target)
        && Boolean(scene.liveTab)
        && hitTestStickerScene(scene, rect, event.clientX, event.clientY) !== null;
      syncFocusState();
    }
  };

  const onWindowPointerCancel = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    if (activeDragPointerId === event.pointerId) {
      activeDragPointerId = null;
      activeDragKey = null;
      syncFocusState();
    }
  };

  const onWindowContextMenu = (event: MouseEvent): void => {
    if (getStickerInteractMode() !== 'sticker') return;
    if (!isInteractiveReady() || isUiTarget(event.target)) return;
    const scene = lastScene ?? getScene();
    if (!scene.liveTab) return;
    const rect = getStageElement().getBoundingClientRect();
    if (hitTestStickerScene(scene, rect, event.clientX, event.clientY)) {
      event.preventDefault();
    }
  };

  const onWindowWheel = (event: WheelEvent): void => {
    // Behave like HTML stickers: wheel/trackpad over the cube scrolls the live tab (keep
    // Ctrl/Meta pinch-zoom for the cube, and wheel outside the cube orbits/zooms the cube).
    const mode = getStickerInteractMode();
    if (mode === 'cube' || !isInteractiveReady() || event.ctrlKey || event.metaKey || isUiTarget(event.target)) return;
    const scene = lastScene ?? getScene();
    if (!scene.liveTab) return;
    const rect = getStageElement().getBoundingClientRect();
    const hit = hitTestStickerScene(scene, rect, event.clientX, event.clientY);
    if (!hit && !isOverCubeBody(scene, rect, event.clientX, event.clientY)) return;
    const refDraw = hit ?? findClosestCubeDraw(scene, rect, event.clientX, event.clientY);
    if (!refDraw) return;
    const mapped = mapClientToTabUv(refDraw, scene, rect, event.clientX, event.clientY);
    if (!mapped) return;

    if (mode === 'sticker') {
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    const mult = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 400 : 1;
    const dx = event.deltaX * mult;
    const dy = event.deltaY * mult;
    enqueueWheelDelta(mapped.u, mapped.v, dx, dy, {
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    });
  };

  const shouldForwardKey = (event: KeyboardEvent): boolean => {
    if (getStickerInteractMode() === 'cube') return false;
    if (!isKeyRoutingActive()) return false;
    // Keep browser Cmd/Meta shortcuts (Cmd+R, Cmd+L, Cmd+W, DevTools) intact.
    if (event.metaKey) return false;
    const active = document.activeElement;
    if (active instanceof Element && active.closest(TEXT_INPUT_SELECTOR)) return false;
    return true;
  };

  const onWindowKeyDown = (event: KeyboardEvent): void => {
    if (!shouldForwardKey(event)) return;
    flushPendingWheel();
    sendForwardInput({
      kind: 'keydown',
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      repeat: event.repeat,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    });
    if (getStickerInteractMode() === 'sticker') {
      event.stopImmediatePropagation();
      event.preventDefault();
    }
  };

  const onWindowKeyUp = (event: KeyboardEvent): void => {
    if (!shouldForwardKey(event)) return;
    sendForwardInput({
      kind: 'keyup',
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    });
    if (getStickerInteractMode() === 'sticker') {
      event.stopImmediatePropagation();
    }
  };

  const onWindowBlur = (): void => {
    clearPendingWheel();
    activeDragPointerId = null;
    activeDragKey = null;
    touchGesture = null;
    hoveredSticker = false;
    syncFocusState();
  };

  const maybeAutoRefreshRemote = (): void => {
    if (disposed) return;
    if (transport === 'remote' && (state === 'live' || state === 'paused')) return;
    const now = performance.now();
    if (now - lastAutoRemoteProbeAt < 750) return;
    lastAutoRemoteProbeAt = now;
    void refreshRemoteAvailability();
  };

  const onWindowFocus = (): void => {
    maybeAutoRefreshRemote();
  };

  const onDocumentFocusIn = (event: FocusEvent): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.id === 'live-tab-ime-input' || target.id === 'live-tab-ime-textarea') return;
    if (!isUiTarget(target) || !target.closest(TEXT_INPUT_SELECTOR)) return;
    if (keyboardFocused) {
      keyboardFocused = false;
      syncFocusState();
    }
    if (isInteractiveReady()) {
      sendForwardInput({ kind: 'blur' });
    }
  };

  // Safety net: if Ghost Cube returns to the foreground while CDP Square viewport is enabled
  // and Chrome's tab capturer is still emitting a widescreen surface (e.g. after visiting the
  // captured tab), ask the extension to bounce the CDP override once so the stream snaps 1:1.
  // On Mobile Chrome, also re-probe the companion Android bridge when returning from the app/tile.
  const onDocumentVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible') return;
    lastVisibleAt = performance.now();
    maybeAutoRefreshRemote();
    if (pendingHiddenPaint && state === 'live') {
      pendingHiddenPaint = false;
      paintOverlayOrHost(true);
      notifySnapshot(true);
    }
    if (state !== 'live' || (!video && !liveFrame && !trackReader)) return;
    const bs = bridge.getState();
    if (!bs.connected || !bs.boundTab || !bs.squareViewport) return;
    if (squareResyncCheckTimer) {
      clearTimeout(squareResyncCheckTimer);
      squareResyncCheckTimer = 0;
    }
    squareResyncCheckTimer = window.setTimeout(() => {
      squareResyncCheckTimer = 0;
      if (document.visibilityState !== 'visible' || state !== 'live' || (!video && !liveFrame && !trackReader)) return;
      const cur = bridge.getState();
      if (!cur.connected || !cur.boundTab || !cur.squareViewport) return;
      const vw = lastStreamFrameW || videoW || video?.videoWidth || 0;
      const vh = lastStreamFrameH || videoH || video?.videoHeight || 0;
      if (vw > 0 && vh > 0 && Math.abs(vw - vh) > Math.max(vw, vh) * 0.05) {
        const now = performance.now();
        if (now - lastSquareResyncAt > 1500) {
          lastSquareResyncAt = now;
          bridge.resyncSquareViewport();
        }
      }
    }, 360);
  };

  const unsubBridge = bridge.onStateChange((bs) => {
    if (transport === 'remote' || transport === 'cast') return;
    if (castHost) {
      castHost.sendMeta(buildCastHostMeta());
    }
    if (!bs.connected || !bs.boundTab) {
      clearPendingWheel();
      clearFocus();
    } else {
      syncFocusState();
    }
  });

  const unsubBridgeFocus = bridge.onInputFocus((focus) => {
    if (focus.editable && state === 'live' && getStickerInteractMode() !== 'cube') {
      stealHostFocus();
      if (!keyboardFocused) {
        keyboardFocused = true;
        syncFocusState();
      }
    }
    if (castHost) {
      castHost.sendInputFocus(focus);
    }
  });

  const unsubBridgeRects = bridge.onEditableRects((rects) => {
    lastBridgeEditableRects = rects;
    if (castHost) {
      castHost.sendEditableRects(rects);
    }
  });

  const unsubInteractMode = onStickerInteractModeChange((mode) => {
    if (mode === 'cube') {
      clearPendingWheel();
      clearFocus();
    }
  });

  // Discover Android loopback bridge / local headless Chromium endpoint in the background.
  void refreshRemoteAvailability();

  window.addEventListener('touchstart', onWindowTouchStart, { capture: true, passive: false });
  window.addEventListener('touchmove', onWindowTouchMove, { capture: true, passive: false });
  window.addEventListener('touchend', onWindowTouchEnd, { capture: true, passive: false });
  window.addEventListener('touchcancel', onWindowTouchCancel, { capture: true, passive: false });
  window.addEventListener('mousedown', onWindowMouseDown, { capture: true });
  window.addEventListener('click', onWindowClick, { capture: true });
  window.addEventListener('pointerdown', onWindowPointerDown, { capture: true });
  window.addEventListener('pointermove', onWindowPointerMove, { capture: true });
  window.addEventListener('pointerup', onWindowPointerUp, { capture: true });
  window.addEventListener('pointercancel', onWindowPointerCancel, { capture: true });
  window.addEventListener('contextmenu', onWindowContextMenu, { capture: true });
  window.addEventListener('wheel', onWindowWheel, { capture: true, passive: false });
  window.addEventListener('keydown', onWindowKeyDown, { capture: true });
  window.addEventListener('keyup', onWindowKeyUp, { capture: true });
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('focusin', onDocumentFocusIn, { capture: true });
  document.addEventListener('visibilitychange', onDocumentVisibilityChange);

  const syncScene = (): void => {
    const scene = getScene();
    lastScene = scene;
    if (!scene.liveTab) {
      clearFocus();
      if (overlayCanvas) destroyFallbackOverlay();
      return;
    }
    if (activeDragKey !== null && settings.mapping !== 'cube' && !findDrawByKey(scene, activeDragKey)) {
      activeDragPointerId = null;
      activeDragKey = null;
      syncFocusState();
    }
    if (!isHostCanvasActive()) {
      paintFallbackOverlay();
    } else if (overlayCanvas) {
      destroyFallbackOverlay();
    }
  };

  return {
    bridge,
    preload: () => Promise.resolve(),
    start,
    startFromUrl,
    startRemote,
    startCastHost,
    stopCastHost,
    joinCast,
    joinCastManual,
    createCastManualOffer,
    acceptCastManualAnswer,
    navigateRemote,
    setRemoteSquareViewport,
    sendRemoteText,
    sendRemoteKey,
    refreshRemoteAvailability,
    attachStream,
    stop,
    togglePause,
    updateSettings,
    syncScene,
    isActive: () => state === 'live' || state === 'paused',
    isFocused: () => isKeyRoutingActive(),
    isInteractiveReady,
    clearFocus,
    onFocusChange(listener) {
      focusListeners.add(listener);
      return () => { focusListeners.delete(listener); };
    },
    getStatus,
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    getOverlaySource,
    getSnapshotInfo(): LiveTabSnapshotInfo | null {
      if (state === 'paused' && freezeCanvas && freezeCanvas.width > 0 && freezeCanvas.height > 0) {
        return {
          source: freezeCanvas,
          width: freezeCanvas.width,
          height: freezeCanvas.height,
          aspect: settings.aspect,
          mapping: settings.mapping,
          fit: settings.fit,
        };
      }
      if (
        transport === 'remote'
        && (state === 'live' || state === 'paused')
        && remoteFrame
        && remoteFrame.width > 0
        && remoteFrame.height > 0
      ) {
        return {
          source: remoteFrame,
          width: remoteFrame.width,
          height: remoteFrame.height,
          aspect: settings.aspect,
          mapping: settings.mapping,
          fit: settings.fit,
        };
      }
      if ((state === 'live' || state === 'paused') && liveFrame) {
        const { w, h } = getVideoFrameDims(liveFrame);
        if (w > 0 && h > 0) {
          if (rawStageCanvas && rawStageSeq === videoFrameSeq && !rawStagePaused && rawStageW > 0 && rawStageH > 0) {
            return {
              source: rawStageCanvas,
              width: rawStageW,
              height: rawStageH,
              aspect: settings.aspect,
              mapping: settings.mapping,
              fit: settings.fit,
            };
          }
          const maxSide = Math.max(w, h, 1);
          const s = Math.min(1, SNAPSHOT_PREVIEW_MAX / maxSide);
          const pw = Math.max(1, Math.round(w * s));
          const ph = Math.max(1, Math.round(h * s));
          const staged = ensureRawStage(liveFrame, pw, ph, videoFrameSeq, false);
          if (staged) {
            return {
              source: staged,
              width: staged.width,
              height: staged.height,
              aspect: settings.aspect,
              mapping: settings.mapping,
              fit: settings.fit,
            };
          }
        }
      }
      if (state === 'live' && freezeCanvas && freezeCanvas.width > 0 && freezeCanvas.height > 0) {
        return {
          source: freezeCanvas,
          width: freezeCanvas.width,
          height: freezeCanvas.height,
          aspect: settings.aspect,
          mapping: settings.mapping,
          fit: settings.fit,
        };
      }
      if (
        (state === 'live' || state === 'paused')
        && video
        && video.readyState >= 2
        && video.videoWidth > 0
        && video.videoHeight > 0
      ) {
        if (rawStageCanvas && rawStageSeq === videoFrameSeq && !rawStagePaused && rawStageW > 0 && rawStageH > 0) {
          return {
            source: rawStageCanvas,
            width: rawStageW,
            height: rawStageH,
            aspect: settings.aspect,
            mapping: settings.mapping,
            fit: settings.fit,
          };
        }
        const maxSide = Math.max(video.videoWidth, video.videoHeight, 1);
        const s = Math.min(1, SNAPSHOT_PREVIEW_MAX / maxSide);
        const pw = Math.max(1, Math.round(video.videoWidth * s));
        const ph = Math.max(1, Math.round(video.videoHeight * s));
        const staged = ensureRawStage(video, pw, ph, videoFrameSeq, false);
        if (staged) {
          return {
            source: staged,
            width: staged.width,
            height: staged.height,
            aspect: settings.aspect,
            mapping: settings.mapping,
            fit: settings.fit,
          };
        }
        return {
          source: video,
          width: video.videoWidth,
          height: video.videoHeight,
          aspect: settings.aspect,
          mapping: settings.mapping,
          fit: settings.fit,
        };
      }
      return null;
    },
    onSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => { snapshotListeners.delete(listener); };
    },
    dispose() {
      disposed = true;
      stopAndroidCastPolling();
      mobileImeProxy.dispose();
      clearPendingWheel();
      unsubBridge();
      unsubBridgeFocus();
      unsubBridgeRects();
      unsubInteractMode();
      window.removeEventListener('touchstart', onWindowTouchStart, { capture: true });
      window.removeEventListener('touchmove', onWindowTouchMove, { capture: true });
      window.removeEventListener('touchend', onWindowTouchEnd, { capture: true });
      window.removeEventListener('touchcancel', onWindowTouchCancel, { capture: true });
      window.removeEventListener('mousedown', onWindowMouseDown, { capture: true });
      window.removeEventListener('click', onWindowClick, { capture: true });
      window.removeEventListener('pointerdown', onWindowPointerDown, { capture: true });
      window.removeEventListener('pointermove', onWindowPointerMove, { capture: true });
      window.removeEventListener('pointerup', onWindowPointerUp, { capture: true });
      window.removeEventListener('pointercancel', onWindowPointerCancel, { capture: true });
      window.removeEventListener('contextmenu', onWindowContextMenu, { capture: true });
      window.removeEventListener('wheel', onWindowWheel, { capture: true });
      window.removeEventListener('keydown', onWindowKeyDown, { capture: true });
      window.removeEventListener('keyup', onWindowKeyUp, { capture: true });
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('focusin', onDocumentFocusIn, { capture: true });
      document.removeEventListener('visibilitychange', onDocumentVisibilityChange);
      stop();
      statusListeners.clear();
      snapshotListeners.clear();
      focusListeners.clear();
    },
  };
}
