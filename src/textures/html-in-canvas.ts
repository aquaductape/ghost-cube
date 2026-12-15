// Minimal Chrome HTML-in-Canvas (WICG html-in-canvas / #canvas-draw-element)
// wrapper that renders the live `#cube` SVG inside a `<canvas>` via
// `ctx.drawElementImage(...)`, supports true single-DOM cloned interactive HTML
// stickers via `preserveElementGeometry` + `updateElementGeometry`, and layers
// WebGL2 metallic chrome or glossy ABS/vinyl + 3D self-shadow post-processing.

import type { Mat3 } from '../math';
import { STICKER_TEX_SIZE } from '../renderer';
import type { HtmlStickerDraw, HtmlStickerScene, MetallicEnv, ShadowScene } from '../renderer';
import { isHtmlInCanvasSupported } from './html-in-canvas-loader';
import type {
  HtmlInCanvasController,
  HtmlInCanvasMode,
  HtmlInCanvasShaderKind,
  HtmlInCanvasStatus,
} from './html-in-canvas-loader';
import type { ShaderOverlaySource } from './shader-sticker-loader';
import type { LiveTabOverlaySource } from '../live-tab/live-tab-loader';
import { createMetallicShader } from './metallic-shader';
import type { MetallicShaderPass } from './metallic-shader';
import {
  DEFAULT_HTML_STICKER_SETTINGS,
  parseHtmlStickerSettings,
  upsertHtmlStickerMeta,
} from './html-sticker-meta';
import type { HtmlStickerSettings } from './html-sticker-meta';
import type { HtmlCubeStateBinder, StickerCubeBridge } from './sticker-cube-api';

export { isHtmlInCanvasSupported };
export type {
  HtmlInCanvasController,
  HtmlInCanvasMode,
  HtmlInCanvasShaderKind,
  HtmlInCanvasStatus,
};

interface DrawElementOptions {
  preserveElementGeometry?: boolean;
}

interface UpdateElementGeometryOptions {
  canvasTransform?: DOMMatrix;
  preserveHitTestOrder?: boolean;
}

interface DrawElementCanvas extends HTMLCanvasElement {
  requestPaint?: () => void;
  updateElementGeometry?: (element: Element, options?: UpdateElementGeometryOptions) => void;
  clearElementGeometry?: (element: Element) => void;
  getElementImageDefaultSize?: (element: Element) => { width: number; height: number };
}

interface DrawElementContext2D extends CanvasRenderingContext2D {
  drawElementImage(element: Element, dx: number, dy: number, options?: DrawElementOptions): DOMMatrix | void;
}

const LIVE_EVENTS = [
  'input', 'change', 'click', 'pointerdown', 'pointerup',
  'pointerover', 'pointerout', 'focusin', 'focusout', 'keyup', 'scroll', 'toggle', 'load',
  'loadeddata', 'playing', 'seeked',
] as const;

// Quantized offscreen snapshot sizes (physical px) for HTML stickers so text and
// vector UI stay Retina-sharp at default zoom and when zoomed in without reallocating
// on every orbit frame.
const HTML_SNAP_BUCKETS = [512, 768, 1024, 1440, 2048, 2560] as const;
const HTML_SNAP_MAX = HTML_SNAP_BUCKETS[HTML_SNAP_BUCKETS.length - 1];

export function createHtmlInCanvasSurface(): { canvas: DrawElementCanvas; context: DrawElementContext2D } | null {
  const canvas = document.createElement('canvas') as DrawElementCanvas;
  // Support both early and newer Chromium implementations.
  canvas.setAttribute('layoutsubtree', '');
  canvas.setAttribute('content', 'drawable');
  const context = canvas.getContext('2d') as DrawElementContext2D | null;
  return context && typeof context.drawElementImage === 'function' ? { canvas, context } : null;
}

function isLightScheme(): boolean {
  const scheme = document.documentElement.dataset.scheme;
  if (scheme === 'light') return true;
  if (scheme === 'dark') return false;
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches;
}

export function attachHtmlInCanvas(
  svg: SVGSVGElement,
  onLayoutChange: () => void,
  getView: () => Mat3,
  onEnvChange?: (env: MetallicEnv) => void,
  onRoundedBevelsChange?: (enabled: boolean) => void,
  getShadowScene?: () => ShadowScene,
  getHtmlStickerScene?: () => HtmlStickerScene,
  getShaderOverlaySource?: () => ShaderOverlaySource | null,
  loadCubeBridge?: () => Promise<StickerCubeBridge>,
  getLiveTabOverlaySource?: () => LiveTabOverlaySource | null,
): HtmlInCanvasController {
  interface HtmlStickerRuntime {
    readonly compat: typeof import('./html-sticker-compat');
    readonly cors: typeof import('./canvas-image-cors');
    readonly cubeApi: typeof import('./sticker-cube-api');
    readonly blit: typeof import('./sticker-overlay-blit');
    readonly cubeBridge: StickerCubeBridge | null;
  }

  let htmlRuntime: HtmlStickerRuntime | null = null;
  let htmlRuntimePromise: Promise<HtmlStickerRuntime | null> | null = null;

  const ensureHtmlRuntime = (): Promise<HtmlStickerRuntime | null> => {
    if (htmlRuntime) return Promise.resolve(htmlRuntime);
    if (!htmlRuntimePromise) {
      htmlRuntimePromise = Promise.all([
        import('./html-sticker-compat'),
        import('./canvas-image-cors'),
        import('./sticker-cube-api'),
        import('./sticker-overlay-blit'),
        loadCubeBridge ? loadCubeBridge() : Promise.resolve(null),
      ])
        .then(([compat, cors, cubeApi, blit, cubeBridge]) => {
          htmlRuntime = { compat, cors, cubeApi, blit, cubeBridge };
          if (active) requestPaint();
          return htmlRuntime;
        })
        .catch((err) => {
          htmlRuntimePromise = null;
          console.warn('[html-in-canvas] failed to load HTML sticker runtime:', err);
          return null;
        });
    }
    return htmlRuntimePromise;
  };
  const supported = isHtmlInCanvasSupported();
  let mode: HtmlInCanvasMode = 'always';
  let metallic = false;
  let active = false;
  let shaderEnabled = true;
  let roundedBevels = false;
  let shaderFailed = false;
  let paints = 0;

  let canvas: DrawElementCanvas | null = null;
  let ctx: DrawElementContext2D | null = null;
  let stage: HTMLDivElement | null = null;
  let ro: ResizeObserver | null = null;
  let schemeMo: MutationObserver | null = null;
  let schemeMql: MediaQueryList | null = null;
  let shader: MetallicShaderPass | null = null;
  let lastEnv: MetallicEnv = 'default';

  // Single live DOM element cloned across all visible stickers when HTML sticker mode is active.
  let htmlHost: HTMLDivElement | null = null;
  let htmlShadow: ShadowRoot | null = null;
  let htmlProjection: DOMMatrix | null = null;
  let htmlMo: MutationObserver | null = null;
  let htmlAnimRaf = 0;
  let htmlPostMountRaf = 0;
  let htmlRetryRaf = 0;
  let stageRetryRaf = 0;
  let stageRetryCount = 0;
  let mountedHtml: string | null = null;
  let mountedHtmlDomKey: string | null = null;
  let mountedAllowScripts = false;
  let mountedHtmlSettings: HtmlStickerSettings | null = null;
  let mountedHtmlViewportEl: HTMLElement | null = null;
  let mountedHtmlScrollEl: HTMLElement | null = null;
  let mountedHtmlRootEl: HTMLElement | null = null;
  let suspendedSnapEl: HTMLElement | null = null;
  let suspendedSnapPrev = '';
  let suspendedSnapTimer: number | undefined;
  // Offscreen bitmap snapshot of `htmlHost`: rasterized via `drawElementImage` at most
  // once per HTML change/animation tick, then GPU-blitted across all visible stickers via
  // `drawImage` so spinning/twisting the cube never replays the DOM paint list 27-54x/frame.
  let htmlCacheCanvas: HTMLCanvasElement | null = null;
  let htmlCacheCtx: CanvasRenderingContext2D | null = null;
  let htmlSnapshotDirty = true;
  let htmlCacheReady = false;
  let disposeHtmlProperties: (() => void) | null = null;
  let disposeHtmlScripts: (() => void) | null = null;
  let disposeHtmlImages: (() => void) | null = null;
  let disposeHtmlCubeApi: (() => void) | null = null;
  let unsubHtmlCubeState: (() => void) | null = null;
  let htmlCubeBinder: HtmlCubeStateBinder | null = null;
  let lastHtmlScene: HtmlStickerScene | null = null;
  let activeStickerKey: string | null = null;
  let htmlPointerDragging = false;
  let cubePointerDragging = false;
  let htmlKeyboardFocused = false;
  let hasLastPointer = false;
  let lastPointerX = 0;
  let lastPointerY = 0;
  const trustedScriptHtml = new Set<string>();
  const snapshotListeners = new Set<() => void>();
  let snapshotNotifyQueued = false;

  const notifySnapshotListeners = (): void => {
    if (snapshotListeners.size === 0 || snapshotNotifyQueued) return;
    snapshotNotifyQueued = true;
    queueMicrotask(() => {
      snapshotNotifyQueued = false;
      for (const fn of snapshotListeners) {
        try { fn(); } catch { /* ignore */ }
      }
    });
  };

  const syncEnv = (): void => {
    const nextEnv: MetallicEnv = active && shaderEnabled && !shaderFailed
      ? (isLightScheme() ? 'light' : 'dark')
      : 'default';
    if (nextEnv !== lastEnv) {
      lastEnv = nextEnv;
      onEnvChange?.(nextEnv);
    }
  };

  const onSchemeChange = (): void => {
    syncEnv();
    if (htmlHost) htmlSnapshotDirty = true;
    requestPaint();
  };

  const ensureShader = (): MetallicShaderPass | null => {
    if (!shaderEnabled || shaderFailed) return null;
    if (!shader) {
      shader = createMetallicShader();
      if (!shader) shaderFailed = true;
    }
    return shader;
  };

  const getStatus = (): HtmlInCanvasStatus => {
    const on = active && shaderEnabled && !shaderFailed;
    return {
      supported,
      active,
      mode,
      shader: on,
      shaderKind: !on ? 'off' : metallic ? 'metallic' : 'plastic',
      roundedBevels,
      paints,
      canvas,
      htmlStickerElement: htmlHost,
    };
  };

  const syncDataset = (): void => {
    document.documentElement.dataset.htmlInCanvas = !supported
      ? 'unsupported'
      : active
        ? 'active'
        : 'idle';
  };

  const syncSize = (entry?: ResizeObserverEntry): void => {
    if (!canvas) return;
    const dpc = entry?.devicePixelContentBoxSize?.[0];
    const w = dpc ? dpc.inlineSize : Math.round(canvas.clientWidth * window.devicePixelRatio);
    const h = dpc ? dpc.blockSize : Math.round(canvas.clientHeight * window.devicePixelRatio);
    if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
      canvas.width = w;
      canvas.height = h;
    }
  };

  const requestPaint = (): void => {
    if (!active || !canvas) return;
    const html = getHtmlStickerScene?.().html ?? null;
    syncHtmlStickerDom(html);
    if (typeof canvas.requestPaint === 'function') canvas.requestPaint();
    else onPaint();
  };

  const stopHtmlAnimLoop = (): void => {
    if (htmlAnimRaf) {
      cancelAnimationFrame(htmlAnimRaf);
      htmlAnimRaf = 0;
    }
  };

  const hasActiveTimedHtmlAnimation = (): boolean => {
    if (!htmlShadow) return false;
    for (const video of htmlShadow.querySelectorAll('video')) {
      if (!video.paused && !video.ended) return true;
    }
    if (typeof htmlShadow.getAnimations !== 'function') return false;
    // Ignore paused/finished animations and scroll/view-driven timelines (which only
    // advance on scroll events, not wall-clock frames).
    const ScrollTL = (globalThis as { ScrollTimeline?: new (...args: never[]) => unknown }).ScrollTimeline;
    for (const anim of htmlShadow.getAnimations()) {
      if (anim.playState !== 'running') continue;
      if (ScrollTL && anim.timeline instanceof ScrollTL) continue;
      return true;
    }
    return false;
  };

  const scheduleHtmlAnimPump = (): void => {
    if (!htmlAnimRaf && active && htmlShadow && htmlHost) {
      htmlAnimRaf = requestAnimationFrame(pumpHtmlAnimations);
    }
  };

  const markHtmlDirty = (): void => {
    htmlSnapshotDirty = true;
    requestPaint();
    scheduleHtmlAnimPump();
  };

  const onLiveHtmlActivity = (): void => {
    markHtmlDirty();
  };

  const onFontsLoaded = (): void => {
    if (htmlHost) markHtmlDirty();
  };

  const pumpHtmlAnimations = (): void => {
    htmlAnimRaf = 0;
    if (!active || !htmlShadow || !htmlHost) return;
    if (!hasActiveTimedHtmlAnimation()) return;
    if (document.visibilityState !== 'hidden') {
      htmlSnapshotDirty = true;
      requestPaint();
    }
    htmlAnimRaf = requestAnimationFrame(pumpHtmlAnimations);
  };

  const clearHtmlRuntime = (): void => {
    disposeHtmlScripts?.();
    disposeHtmlScripts = null;
    disposeHtmlCubeApi?.();
    disposeHtmlCubeApi = null;
    unsubHtmlCubeState?.();
    unsubHtmlCubeState = null;
    htmlCubeBinder = null;
    disposeHtmlProperties?.();
    disposeHtmlProperties = null;
    disposeHtmlImages?.();
    disposeHtmlImages = null;
  };

  const restoreSuspendedSnap = (repaint = true): void => {
    clearTimeout(suspendedSnapTimer);
    suspendedSnapTimer = undefined;
    if (suspendedSnapEl) {
      suspendedSnapEl.style.scrollSnapType = suspendedSnapPrev;
      suspendedSnapEl = null;
      suspendedSnapPrev = '';
      if (repaint && htmlHost) markHtmlDirty();
    }
  };

  const scheduleHtmlRetry = (): void => {
    if (!htmlRetryRaf && active && htmlHost) {
      htmlRetryRaf = requestAnimationFrame(() => {
        htmlRetryRaf = 0;
        if (active && htmlHost) requestPaint();
      });
    }
  };

  const scheduleStageRetry = (): void => {
    if (!stageRetryRaf && active && canvas) {
      stageRetryRaf = requestAnimationFrame(() => {
        stageRetryRaf = 0;
        if (active && canvas) requestPaint();
      });
    }
  };

  const destroyHtmlSticker = (): void => {
    stopHtmlAnimLoop();
    if (htmlPostMountRaf) { cancelAnimationFrame(htmlPostMountRaf); htmlPostMountRaf = 0; }
    if (htmlRetryRaf) { cancelAnimationFrame(htmlRetryRaf); htmlRetryRaf = 0; }
    clearHtmlRuntime();
    restoreSuspendedSnap(false);
    htmlMo?.disconnect();
    htmlMo = null;
    if (htmlShadow) {
      for (const evt of LIVE_EVENTS) htmlShadow.removeEventListener(evt, onLiveHtmlActivity, true);
    }
    if (htmlHost && canvas) {
      canvas.clearElementGeometry?.(htmlHost);
    }
    htmlProjection = null;
    htmlHost?.remove();
    htmlHost = null;
    htmlShadow = null;
    mountedHtml = null;
    mountedHtmlDomKey = null;
    mountedAllowScripts = false;
    mountedHtmlSettings = null;
    mountedHtmlViewportEl = null;
    mountedHtmlScrollEl = null;
    mountedHtmlRootEl = null;
    htmlCacheCanvas = null;
    htmlCacheCtx = null;
    htmlSnapshotDirty = true;
    htmlCacheReady = false;
    activeStickerKey = null;
    htmlPointerDragging = false;
    cubePointerDragging = false;
    htmlKeyboardFocused = false;
    delete document.documentElement.dataset.htmlStickerFocused;
    lastHtmlScene = null;
  };

  const setHtmlKeyboardFocused = (next: boolean): void => {
    if (htmlKeyboardFocused === next) return;
    htmlKeyboardFocused = next;
    if (next) document.documentElement.dataset.htmlStickerFocused = 'true';
    else delete document.documentElement.dataset.htmlStickerFocused;
  };

  const syncHtmlHitState = (hit: HtmlStickerDraw | null, scene: HtmlStickerScene): void => {
    const nextKey = hit ? `${hit.pieceIndex}:${hit.faceIndex}` : null;
    activeStickerKey = nextKey;
    if (htmlHost) {
      if (hit) htmlHost.dataset.hitActive = 'true';
      else delete htmlHost.dataset.hitActive;
    }
    applyHtmlStickerGeometry(hit, scene);
  };

  const applyHtmlStickerGeometry = (draw: HtmlStickerDraw | null, scene: HtmlStickerScene): void => {
    if (!canvas || !htmlHost) return;
    if (!draw || typeof canvas.updateElementGeometry !== 'function') {
      canvas.clearElementGeometry?.(htmlHost);
      htmlProjection = null;
      return;
    }
    const projection = new DOMMatrix([
      draw.a, draw.b, draw.c, draw.d,
      draw.e + scene.originX, draw.f + scene.originY,
    ]);
    canvas.updateElementGeometry(htmlHost, { canvasTransform: projection });
    htmlProjection = projection;
  };

  const measureFlatHtml = <T>(measure: () => T): T => {
    const surface = canvas, host = htmlHost, projection = htmlProjection;
    if (!surface?.updateElementGeometry || !host || !projection || projection.isIdentity) return measure();
    // A projected client rect is already an axis-aligned bounding box. Read it
    // with the drawable flat, then restore the same projection for pointer input.
    surface.updateElementGeometry(host, { canvasTransform: new DOMMatrix(), preserveHitTestOrder: true });
    try {
      return measure();
    } finally {
      if (htmlHost === host && htmlProjection === projection) {
        surface.updateElementGeometry(host, { canvasTransform: projection, preserveHitTestOrder: true });
      }
    }
  };

  const syncHtmlStickerDom = (html: string | null): boolean => {
    if (!canvas) return false;
    if (!html) {
      if (htmlHost) destroyHtmlSticker();
      return false;
    }
    const allowScripts = trustedScriptHtml.has(html.trim());
    if (html === mountedHtml && allowScripts === mountedAllowScripts && htmlHost && htmlShadow) return false;
    // Toggling `fit` only changes UV scale on the cube faces, not the Shadow DOM or scripts.
    const domKey = upsertHtmlStickerMeta(html, { fit: DEFAULT_HTML_STICKER_SETTINGS.fit });
    if (domKey === mountedHtmlDomKey && allowScripts === mountedAllowScripts && htmlHost && htmlShadow) {
      mountedHtml = html;
      if (mountedHtmlSettings) {
        mountedHtmlSettings = { ...mountedHtmlSettings, fit: parseHtmlStickerSettings(html).fit };
      }
      return false;
    }

    const rt = htmlRuntime;
    if (!rt) {
      void ensureHtmlRuntime();
      return true;
    }

    let created = false;
    if (!htmlHost || !htmlShadow) {
      const host = document.createElement('div');
      host.id = 'cube-html-sticker';
      host.setAttribute('drawable', '');
      host.dataset.hitGated = 'true';
      const shadow = host.attachShadow({ mode: 'open' });
      for (const evt of LIVE_EVENTS) shadow.addEventListener(evt, onLiveHtmlActivity, true);
      canvas.append(host);
      htmlHost = host;
      htmlShadow = shadow;
      created = true;
    }

    stopHtmlAnimLoop();
    if (htmlPostMountRaf) { cancelAnimationFrame(htmlPostMountRaf); htmlPostMountRaf = 0; }
    if (htmlRetryRaf) { cancelAnimationFrame(htmlRetryRaf); htmlRetryRaf = 0; }
    clearHtmlRuntime();
    restoreSuspendedSnap(false);
    htmlMo?.disconnect();
    mountedHtml = html;
    mountedHtmlDomKey = domKey;
    mountedAllowScripts = allowScripts;
    htmlSnapshotDirty = true;
    htmlCacheReady = false;
    activeStickerKey = null;
    htmlPointerDragging = false;
    cubePointerDragging = false;
    setHtmlKeyboardFocused(false);
    delete htmlHost.dataset.hitActive;

    const shadow = htmlShadow;
    const mounted = rt.compat.mountHtmlStickerIntoShadow(shadow, html, {
      allowScripts,
      mirrorRegisteredProperties: allowScripts,
      onAsyncUpdate: markHtmlDirty,
    });
    disposeHtmlProperties = mounted.disposeProperties;
    mountedHtmlSettings = mounted.settings;
    mountedHtmlViewportEl = mounted.viewportEl;
    mountedHtmlScrollEl = mounted.htmlEl;
    mountedHtmlRootEl = mounted.rootEl;
    disposeHtmlImages = rt.cors.prepareCanvasImages(shadow);

    // Bind live Ghost Cube discrete attributes (`data-cube-*`), opt-in continuous
    // CSS custom properties (`--cube-*`), and read-only JS `ghostCube` API.
    let scopedCubeApi: ReturnType<StickerCubeBridge['createScopedApi']> | null = null;
    if (rt.cubeBridge && htmlHost) {
      const usedContinuous = rt.cubeApi.detectContinuousCubeCssVars(html);
      htmlCubeBinder = rt.cubeApi.createHtmlCubeStateBinder(
        [htmlHost, mounted.htmlEl, mounted.rootEl],
        mounted.htmlEl,
        usedContinuous,
      );
      htmlCubeBinder.sync(rt.cubeBridge.state);
      unsubHtmlCubeState = rt.cubeBridge.onUpdate(() => {
        if (htmlCubeBinder?.sync(rt.cubeBridge!.state)) markHtmlDirty();
      });
      if (mounted.scripts.length > 0 || mounted.externalScripts.length > 0) {
        scopedCubeApi = rt.cubeBridge.createScopedApi();
        disposeHtmlCubeApi = scopedCubeApi.dispose;
      }
    }

    htmlMo = new MutationObserver(() => markHtmlDirty());
    htmlMo.observe(shadow, { subtree: true, childList: true, attributes: true, characterData: true });

    if (mounted.scripts.length > 0 || mounted.externalScripts.length > 0) {
      disposeHtmlScripts = rt.compat.runHtmlStickerScripts(shadow, mounted, mounted.scripts, {
        onRequestPaint: markHtmlDirty,
        measureFlat: measureFlatHtml,
        cubeApi: scopedCubeApi?.api,
      });
    }

    // Re-capture on the next animation frame after Blink lays out & paints the new Shadow DOM,
    // so replacing HTML or cold-loading never freezes a pre-layout/stale snapshot.
    htmlPostMountRaf = requestAnimationFrame(() => {
      htmlPostMountRaf = 0;
      if (active && htmlHost) markHtmlDirty();
    });

    scheduleHtmlAnimPump();
    return created;
  };

  const hitTestHtmlSticker = (clientX: number, clientY: number): HtmlStickerDraw | null => {
    const rt = htmlRuntime;
    if (!rt || !canvas || !lastHtmlScene || !lastHtmlScene.html) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const cssX = (clientX - rect.left) * (canvas.clientWidth / rect.width);
    const cssY = (clientY - rect.top) * (canvas.clientHeight / rect.height);
    const vx = cssX - lastHtmlScene.originX;
    const vy = cssY - lastHtmlScene.originY;
    const { draws, occluders } = lastHtmlScene;

    for (let i = draws.length - 1; i >= 0; i--) {
      const d = draws[i];
      if (d.isBack || d.poly.length < 6) continue;
      if (vx < d.minX || vx > d.maxX || vy < d.minY || vy > d.maxY) continue;
      if (!rt.blit.pointInPoly(vx, vy, d.poly)) continue;
      let occluded = false;
      for (let k = occluders.length - 1; k >= 0; k--) {
        const occ = occluders[k];
        if (occ.orderIndex <= d.orderIndex) break;
        if (vx < occ.minX || vx > occ.maxX || vy < occ.minY || vy > occ.maxY) continue;
        if (rt.blit.pointInPoly(vx, vy, occ.poly)) {
          occluded = true;
          break;
        }
      }
      if (!occluded) return d;
    }
    return null;
  };

  const onCanvasPointerMove = (event: PointerEvent): void => {
    hasLastPointer = true;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
    if (!htmlHost || !lastHtmlScene || !lastHtmlScene.html) return;
    // Never mutate hit-testing mid-drag:
    // - If drag started on an HTML sticker, keep hitActive on across black seams until pointerup.
    // - If drag started on the black cube body / background, keep hitActive OFF so the cube drag
    //   never hands off mid-swipe when crossing onto a sticker!
    if (event.buttons !== 0 || htmlPointerDragging || cubePointerDragging) return;
    const hit = hitTestHtmlSticker(event.clientX, event.clientY);
    const nextKey = hit ? `${hit.pieceIndex}:${hit.faceIndex}` : null;
    const hitActive = htmlHost.dataset.hitActive === 'true';
    if (nextKey === activeStickerKey && Boolean(hit) === hitActive) return;
    syncHtmlHitState(hit, lastHtmlScene);
  };

  const onCanvasPointerDown = (event: PointerEvent): void => {
    hasLastPointer = true;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
    if (!htmlHost || !lastHtmlScene || !lastHtmlScene.html) return;
    const hit = hitTestHtmlSticker(event.clientX, event.clientY);
    if (!hit) {
      htmlPointerDragging = false;
      cubePointerDragging = true;
      setHtmlKeyboardFocused(false);
      if (htmlShadow?.activeElement instanceof HTMLElement) {
        htmlShadow.activeElement.blur();
      }
      syncHtmlHitState(null, lastHtmlScene);
      // Guard against fast clicks/taps that targeted `#cube-html-sticker` before geometry cleared.
      if (event.target === htmlHost) {
        event.stopPropagation();
      }
      return;
    }
    cubePointerDragging = event.target !== htmlHost;
    htmlPointerDragging = event.target === htmlHost;
    setHtmlKeyboardFocused(true);
    syncHtmlHitState(hit, lastHtmlScene);
  };

  const onWindowPointerUp = (event: PointerEvent): void => {
    hasLastPointer = true;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
    if (!htmlPointerDragging && !cubePointerDragging) return;
    htmlPointerDragging = false;
    cubePointerDragging = false;
    if (!htmlHost || !lastHtmlScene || !lastHtmlScene.html) return;
    const hit = hitTestHtmlSticker(event.clientX, event.clientY);
    syncHtmlHitState(hit, lastHtmlScene);
  };

  const onWindowPointerDownOutside = (event: PointerEvent): void => {
    if (!htmlKeyboardFocused) return;
    if (canvas && event.target instanceof Node && canvas.contains(event.target)) return;
    setHtmlKeyboardFocused(false);
    if (htmlShadow?.activeElement instanceof HTMLElement) {
      htmlShadow.activeElement.blur();
    }
  };

  const onWindowPointerLeave = (): void => {
    hasLastPointer = false;
    if (htmlPointerDragging || !htmlHost || !lastHtmlScene || !lastHtmlScene.html) return;
    syncHtmlHitState(null, lastHtmlScene);
  };

  const isEditableElement = (el: Element | null): boolean => {
    if (!el) return false;
    if (el.matches('input, textarea, select, [contenteditable]')) return true;
    if (el instanceof HTMLElement && el.isContentEditable) return true;
    return false;
  };

  const onWindowKeyDown = (event: KeyboardEvent): void => {
    if (!active || !htmlHost || !lastHtmlScene?.html) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    // Never interfere with typing in Ghost Cube's own inputs/popovers/dialogs.
    const docActive = document.activeElement;
    if (
      docActive instanceof Element
      && docActive !== htmlHost
      && docActive.closest('input, textarea, select, dialog, .color-popover, [contenteditable]')
    ) {
      return;
    }

    // Let editable inputs/widgets inside the HTML sticker handle keyboard natively.
    const shadowActive = htmlShadow?.activeElement ?? null;
    if (isEditableElement(shadowActive)) return;

    // Only scroll the HTML sticker when scrolling is enabled and the user either clicked
    // into the sticker or is currently hovering over a visible sticker polygon.
    if (!mountedHtmlSettings?.scroll || !mountedHtmlScrollEl) return;
    if (!htmlKeyboardFocused && activeStickerKey === null) return;

    const key = event.key;
    const isScrollKey = key === 'ArrowDown'
      || key === 'ArrowUp'
      || key === 'ArrowLeft'
      || key === 'ArrowRight'
      || key === ' '
      || key === 'PageDown'
      || key === 'PageUp'
      || key === 'Home'
      || key === 'End';
    if (!isScrollKey) return;

    // Let focused buttons/links/summaries handle Spacebar natively rather than scrolling.
    if (
      key === ' '
      && shadowActive instanceof Element
      && shadowActive.matches('button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"]')
    ) {
      return;
    }

    const step = Math.max(40, Math.round(mountedHtmlSettings.viewport * 0.08));
    let dx = 0;
    let dy = 0;
    if (key === 'ArrowDown') dy = step;
    else if (key === 'ArrowUp') dy = -step;
    else if (key === 'ArrowRight') dx = step;
    else if (key === 'ArrowLeft') dx = -step;
    else if (key === ' ') dy = event.shiftKey ? -mountedHtmlSettings.viewport * 0.85 : mountedHtmlSettings.viewport * 0.85;
    else if (key === 'PageDown') dy = mountedHtmlSettings.viewport * 0.85;
    else if (key === 'PageUp') dy = -mountedHtmlSettings.viewport * 0.85;
    else if (key === 'Home') dy = -1;
    else if (key === 'End') dy = 1;

    const hit = hasLastPointer ? hitTestHtmlSticker(lastPointerX, lastPointerY) : null;
    const target = resolveStickerScrollTarget(
      hit,
      hasLastPointer ? lastPointerX : 0,
      hasLastPointer ? lastPointerY : 0,
      dx,
      dy,
    );
    if (!target) return;

    // Suspend mandatory scroll-snap briefly so keyboard step increments aren't snapped back to 0.
    if (suspendedSnapEl && suspendedSnapEl !== target) restoreSuspendedSnap();
    if (suspendedSnapEl === target) {
      clearTimeout(suspendedSnapTimer);
      suspendedSnapTimer = window.setTimeout(restoreSuspendedSnap, 180);
    } else if (getComputedStyle(target).scrollSnapType !== 'none') {
      suspendedSnapEl = target;
      suspendedSnapPrev = target.style.scrollSnapType;
      target.style.scrollSnapType = 'none';
      suspendedSnapTimer = window.setTimeout(restoreSuspendedSnap, 180);
    }

    if (key === 'Home') {
      target.scrollTo({ top: 0, behavior: 'instant' });
    } else if (key === 'End') {
      target.scrollTo({ top: target.scrollHeight, behavior: 'instant' });
    } else if (key === ' ' || key === 'PageDown' || key === 'PageUp') {
      const pageDelta = Math.max(40, Math.round(target.clientHeight * 0.85));
      const sign = key === 'PageUp' || (key === ' ' && event.shiftKey) ? -1 : 1;
      target.scrollBy({ top: sign * pageDelta, behavior: 'instant' });
    } else {
      target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    markHtmlDirty();
  };

  const isOverCubeBody = (clientX: number, clientY: number): boolean => {
    const rt = htmlRuntime;
    if (!rt || !canvas || !lastHtmlScene || !lastHtmlScene.html) return false;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const cssX = (clientX - rect.left) * (canvas.clientWidth / rect.width);
    const cssY = (clientY - rect.top) * (canvas.clientHeight / rect.height);
    const vx = cssX - lastHtmlScene.originX;
    const vy = cssY - lastHtmlScene.originY;
    const { occluders } = lastHtmlScene;
    for (let k = occluders.length - 1; k >= 0; k--) {
      const occ = occluders[k];
      if (vx < occ.minX || vx > occ.maxX || vy < occ.minY || vy > occ.maxY) continue;
      if (rt.blit.pointInPoly(vx, vy, occ.poly)) return true;
    }
    return false;
  };

  const canScrollAxis = (el: HTMLElement, dx: number, dy: number): boolean => {
    const cs = getComputedStyle(el);
    if (Math.abs(dy) >= Math.abs(dx) && dy !== 0) {
      const oy = cs.overflowY;
      if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 1) {
        if (dy > 0) return el.scrollTop < el.scrollHeight - el.clientHeight - 0.5;
        return el.scrollTop > 0.5;
      }
    }
    if (dx !== 0) {
      const ox = cs.overflowX;
      if ((ox === 'auto' || ox === 'scroll' || ox === 'overlay') && el.scrollWidth > el.clientWidth + 1) {
        if (dx > 0) return el.scrollLeft < el.scrollWidth - el.clientWidth - 0.5;
        return el.scrollLeft > 0.5;
      }
    }
    // Also allow vertical scroll if dy was non-zero alongside larger dx.
    if (dy !== 0) {
      const oy = cs.overflowY;
      if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 1) {
        if (dy > 0) return el.scrollTop < el.scrollHeight - el.clientHeight - 0.5;
        return el.scrollTop > 0.5;
      }
    }
    return false;
  };

  const resolveStickerScrollTarget = (
    hit: HtmlStickerDraw | null,
    clientX: number,
    clientY: number,
    dx: number,
    dy: number,
  ): HTMLElement | null => {
    if (!mountedHtmlScrollEl) return null;
    const candidates: HTMLElement[] = [];

    // 1. If we hit a specific sticker, map pointer -> virtual viewport (u, v) and check
    //    deepest scrollable descendants under that point first (e.g. inner feeds/carousels).
    if (hit && canvas && lastHtmlScene && mountedHtmlRootEl && mountedHtmlViewportEl && mountedHtmlSettings) {
      const rect = canvas.getBoundingClientRect();
      const vpRect = mountedHtmlViewportEl.getBoundingClientRect();
      const det = hit.a * hit.d - hit.b * hit.c;
      if (rect.width > 0 && rect.height > 0 && vpRect.width > 0 && vpRect.height > 0 && Math.abs(det) > 1e-6) {
        const cssX = (clientX - rect.left) * (canvas.clientWidth / rect.width);
        const cssY = (clientY - rect.top) * (canvas.clientHeight / rect.height);
        const rx = cssX - lastHtmlScene.originX - hit.e;
        const ry = cssY - lastHtmlScene.originY - hit.f;
        const u240 = (hit.d * rx - hit.c * ry) / det;
        const v240 = (-hit.b * rx + hit.a * ry) / det;
        const vpScale = mountedHtmlSettings.viewport / STICKER_TEX_SIZE;
        const vpX = u240 * vpScale;
        const vpY = v240 * vpScale;
        const sx = mountedHtmlSettings.viewport / vpRect.width;
        const sy = mountedHtmlSettings.viewport / vpRect.height;

        const innerHits: HTMLElement[] = [];
        for (const el of mountedHtmlRootEl.querySelectorAll<HTMLElement>('*')) {
          if (el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1) continue;
          const er = el.getBoundingClientRect();
          const left = (er.left - vpRect.left) * sx;
          const top = (er.top - vpRect.top) * sy;
          const right = (er.right - vpRect.left) * sx;
          const bottom = (er.bottom - vpRect.top) * sy;
          if (vpX >= left && vpX <= right && vpY >= top && vpY <= bottom) {
            innerHits.push(el);
          }
        }
        // Deepest DOM descendants come last in `querySelectorAll` order.
        for (let i = innerHits.length - 1; i >= 0; i--) candidates.push(innerHits[i]);
      }
    }

    // 2. Check `body` (`#html-sticker-root`) and `html` (`#html-sticker-html`).
    if (mountedHtmlRootEl) candidates.push(mountedHtmlRootEl);
    candidates.push(mountedHtmlScrollEl);

    for (const el of candidates) {
      if (canScrollAxis(el, dx, dy)) return el;
    }

    // 3. Fallback: if the page hides overflow on html/body and puts scrolling on a single
    //    inner container, find any scrollable descendant that can move in (dx, dy).
    if (mountedHtmlRootEl) {
      for (const el of mountedHtmlRootEl.querySelectorAll<HTMLElement>('*')) {
        if (canScrollAxis(el, dx, dy)) return el;
      }
    }
    return mountedHtmlScrollEl;
  };

  const onCanvasWheel = (event: WheelEvent): void => {
    if (!mountedHtmlSettings?.scroll || !mountedHtmlScrollEl || event.ctrlKey || event.metaKey) return;
    const hit = hitTestHtmlSticker(event.clientX, event.clientY);
    if (!hit && !isOverCubeBody(event.clientX, event.clientY)) return;
    const unitPx = event.deltaMode === 1
      ? 40
      : event.deltaMode === 2
        ? mountedHtmlSettings.viewport
        : 1;
    const scale = (mountedHtmlSettings.viewport / STICKER_TEX_SIZE) * unitPx;
    const dx = event.deltaX * scale;
    const dy = event.deltaY * scale;

    const target = resolveStickerScrollTarget(hit, event.clientX, event.clientY, dx, dy);
    if (!target) return;

    // Suspend mandatory scroll-snap during active wheel/trackpad ticks so small
    // deltas don't snap back to 0 every frame; restore shortly after scrolling stops.
    if (suspendedSnapEl && suspendedSnapEl !== target) restoreSuspendedSnap();
    if (suspendedSnapEl === target) {
      clearTimeout(suspendedSnapTimer);
      suspendedSnapTimer = window.setTimeout(restoreSuspendedSnap, 180);
    } else if (getComputedStyle(target).scrollSnapType !== 'none') {
      suspendedSnapEl = target;
      suspendedSnapPrev = target.style.scrollSnapType;
      target.style.scrollSnapType = 'none';
      suspendedSnapTimer = window.setTimeout(restoreSuspendedSnap, 180);
    }

    // Use `behavior: 'instant'` so CSS `html { scroll-behavior: smooth }` doesn't
    // restart a slow eased scroll animation on every wheel/trackpad tick.
    target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    event.preventDefault();
    event.stopPropagation();
    markHtmlDirty();
  };

  const computeTargetHtmlSnapSize = (
    scene: HtmlStickerScene,
    baseW: number,
    baseH: number,
    currentSize: number,
  ): number => {
    const baseMax = Math.max(baseW, baseH);
    if (!canvas || !scene.viewW || !scene.viewH) {
      return Math.min(HTML_SNAP_MAX, Math.max(HTML_SNAP_BUCKETS[0], baseMax));
    }
    const scaleX = canvas.width / scene.viewW;
    const scaleY = canvas.height / scene.viewH;
    let maxFacePhys = 0;
    for (let i = 0; i < scene.draws.length; i++) {
      const d = scene.draws[i];
      if (d.isBack || d.poly.length < 6) continue;
      const fw = STICKER_TEX_SIZE * Math.hypot(d.a * scaleX, d.b * scaleY);
      const fh = STICKER_TEX_SIZE * Math.hypot(d.c * scaleX, d.d * scaleY);
      if (fw > maxFacePhys) maxFacePhys = fw;
      if (fh > maxFacePhys) maxFacePhys = fh;
    }
    // Hysteresis prevents reallocating/re-capturing while orbiting at a fixed zoom.
    if (
      currentSize >= baseMax
      && currentSize >= maxFacePhys * 1.05
      && (currentSize <= maxFacePhys * 2.1 || currentSize <= HTML_SNAP_BUCKETS[0])
    ) {
      return currentSize;
    }
    const desired = Math.min(HTML_SNAP_MAX, Math.max(baseMax, maxFacePhys * 1.25));
    for (let i = 0; i < HTML_SNAP_BUCKETS.length; i++) {
      if (HTML_SNAP_BUCKETS[i] >= desired) return HTML_SNAP_BUCKETS[i];
    }
    return HTML_SNAP_MAX;
  };

  const ensureHtmlSnapshot = (host: HTMLDivElement, scene: HtmlStickerScene): HTMLCanvasElement | null => {
    if (!canvas || !ctx || canvas.width <= 0 || canvas.height <= 0) return null;
    const defSize = canvas.getElementImageDefaultSize?.(host);
    const baseW = Math.round(defSize && defSize.width > 0 ? defSize.width : STICKER_TEX_SIZE * (window.devicePixelRatio || 1));
    const baseH = Math.round(defSize && defSize.height > 0 ? defSize.height : STICKER_TEX_SIZE * (window.devicePixelRatio || 1));
    if (baseW <= 0 || baseH <= 0) return null;

    const currentSize = htmlCacheReady && htmlCacheCanvas ? htmlCacheCanvas.width : 0;
    const snapSize = computeTargetHtmlSnapSize(scene, baseW, baseH, currentSize);
    const w = snapSize;
    const h = snapSize;

    if (!htmlCacheCanvas || !htmlCacheCtx) {
      htmlCacheCanvas = document.createElement('canvas');
      htmlCacheCanvas.width = w;
      htmlCacheCanvas.height = h;
      htmlCacheCtx = htmlCacheCanvas.getContext('2d');
      htmlSnapshotDirty = true;
      htmlCacheReady = false;
    } else if (htmlCacheCanvas.width !== w || htmlCacheCanvas.height !== h) {
      htmlCacheCanvas.width = w;
      htmlCacheCanvas.height = h;
      htmlSnapshotDirty = true;
      htmlCacheReady = false;
    }
    if (!htmlCacheCtx) return null;

    if (htmlSnapshotDirty || !htmlCacheReady) {
      const capScaleX = w / baseW;
      const capScaleY = h / baseH;
      htmlCacheCtx.clearRect(0, 0, w, h);
      // Capture in a single pass when the snapshot fits in `canvas`, or tile cleanly when
      // zoomed way in on a shorter viewport so text stays full vector sharpness up to 2560px.
      for (let ty = 0; ty < h; ty += canvas.height) {
        const tileH = Math.min(canvas.height, h - ty);
        for (let tx = 0; tx < w; tx += canvas.width) {
          const tileW = Math.min(canvas.width, w - tx);
          ctx.reset();
          ctx.setTransform(capScaleX, 0, 0, capScaleY, -tx, -ty);
          ctx.drawElementImage(host, 0, 0, { preserveElementGeometry: true });
          htmlCacheCtx.drawImage(canvas, 0, 0, tileW, tileH, tx, ty, tileW, tileH);
        }
      }
      htmlSnapshotDirty = false;
      htmlCacheReady = true;
      notifySnapshotListeners();
    }
    return htmlCacheCanvas;
  };

  const drawHtmlStickers = (scene: HtmlStickerScene, snapshot: HTMLCanvasElement | null): void => {
    if (!canvas || !ctx || !htmlHost || !scene.html || !scene.viewW || !scene.viewH) return;
    const cv = canvas;
    const c2d = ctx;
    const host = htmlHost;
    const scaleX = cv.width / scene.viewW;
    const scaleY = cv.height / scene.viewH;
    // Map the snapshot's actual pixel dimensions (or the element's default device-pixel
    // size on direct fallback) 1:1 onto the 240×240 sticker texture coordinate space.
    const defSize = snapshot ? null : cv.getElementImageDefaultSize?.(host);
    const elemScaleX = snapshot
      ? snapshot.width / STICKER_TEX_SIZE
      : (defSize && defSize.width > 0 ? defSize.width / STICKER_TEX_SIZE : scaleX);
    const elemScaleY = snapshot
      ? snapshot.height / STICKER_TEX_SIZE
      : (defSize && defSize.height > 0 ? defSize.height / STICKER_TEX_SIZE : scaleY);
    const uxScale = scaleX / elemScaleX;
    const uyScale = scaleY / elemScaleX;
    const vxScale = scaleX / elemScaleY;
    const vyScale = scaleY / elemScaleY;

    const rt = htmlRuntime;
    if (!rt) return;

    const activeDraw = rt.blit.drawStickerSceneOverlays(
      c2d,
      cv,
      scene,
      (ctx2, a, b, c, dMat, e, f, ox, oy, sx, sy, _shell, _p, _f, isWall) => {
        ctx2.imageSmoothingEnabled = true;
        ctx2.imageSmoothingQuality = isWall ? 'low' : 'high';
        ctx2.setTransform(
          a * uxScale, b * uyScale,
          c * vxScale, dMat * vyScale,
          (e + ox) * sx, (f + oy) * sy,
        );
        if (snapshot) {
          ctx2.drawImage(snapshot, 0, 0);
        } else {
          (ctx2 as DrawElementContext2D).drawElementImage(host, 0, 0, { preserveElementGeometry: true });
        }
      },
      { trackKey: activeStickerKey },
    );

    // Keep the native interaction target strictly synced to the sticker under the pointer
    // (re-evaluating on cube motion so black body seams sliding under a stationary cursor
    // never leave `#cube-html-sticker` armed over the cube body, while leaving active drags untouched).
    if (cubePointerDragging) {
      syncHtmlHitState(null, scene);
    } else if (!htmlPointerDragging && hasLastPointer) {
      const liveHit = hitTestHtmlSticker(lastPointerX, lastPointerY);
      syncHtmlHitState(liveHit, scene);
    } else if (activeDraw) {
      htmlHost.dataset.hitActive = 'true';
      applyHtmlStickerGeometry(activeDraw, scene);
    } else {
      syncHtmlHitState(null, scene);
    }
  };

  const onPaint = (): void => {
    if (!active || !canvas || !ctx || !stage) return;
    // While `data-boot-wait` hides `#cube-canvas` via `visibility: hidden`, Blink has no
    // cached paint record for `stage`; wait until `data-boot-wait` clears (observed by `schemeMo`).
    if (document.documentElement.hasAttribute('data-boot-wait')) return;
    if (!canvas.width || !canvas.height) syncSize();
    if (!canvas.width || !canvas.height) return;

    const htmlScene = getHtmlStickerScene?.() ?? null;
    const justMountedHtml = syncHtmlStickerDom(htmlScene?.html ?? null);
    lastHtmlScene = htmlScene?.html ? htmlScene : null;

    let htmlSnapshot: HTMLCanvasElement | null = null;
    let htmlNeedsRetry = false;
    if (htmlScene?.html && htmlHost) {
      if (justMountedHtml) {
        htmlNeedsRetry = true;
      } else {
        try {
          htmlSnapshot = ensureHtmlSnapshot(htmlHost, htmlScene);
        } catch (snapErr) {
          if (snapErr instanceof DOMException && snapErr.name === 'InvalidStateError') {
            htmlSnapshotDirty = true;
            htmlCacheReady = false;
            htmlNeedsRetry = true;
          } else {
            throw snapErr;
          }
        }
      }
    }

    ctx.reset();
    try {
      const transform = ctx.drawElementImage(stage, 0, 0);
      stageRetryCount = 0;
      // Chrome 145–156 returns a DOMMatrix to keep DOM hit-testing synced;
      // Chrome 157+ returns void and synchronizes automatically.
      if (transform) stage.style.transform = transform.toString();

      if (htmlScene?.liveTab) {
        const liveSrc = getLiveTabOverlaySource?.() ?? null;
        if (liveSrc) liveSrc.draw(ctx, canvas, htmlScene);
      } else if (htmlScene?.html && htmlHost) {
        if (htmlNeedsRetry) {
          // Wait one paint cycle so Blink caches the new drawable child's paint record.
          scheduleHtmlRetry();
        } else {
          try {
            drawHtmlStickers(htmlScene, htmlSnapshot);
          } catch (htmlErr) {
            if (htmlErr instanceof DOMException && htmlErr.name === 'InvalidStateError') {
              htmlSnapshotDirty = true;
              htmlCacheReady = false;
              scheduleHtmlRetry();
            } else {
              throw htmlErr;
            }
          }
        }
      } else if (htmlScene?.shader) {
        const shaderSrc = getShaderOverlaySource?.() ?? null;
        if (shaderSrc) shaderSrc.draw(ctx, canvas, htmlScene);
      }

      const pass = ensureShader();
      if (pass) {
        try {
          const shaded = pass.render(canvas, getView(), isLightScheme(), metallic, roundedBevels, getShadowScene?.() ?? null);
          if (shaded) {
            ctx.globalCompositeOperation = 'copy';
            ctx.drawImage(shaded, 0, 0);
            ctx.globalCompositeOperation = 'source-over';
          }
        } catch (shaderErr) {
          console.warn('[metallic-shader] disabled after render error:', shaderErr);
          pass.dispose();
          shader = null;
          shaderFailed = true;
          syncEnv();
        }
      }
      paints++;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'InvalidStateError' && stageRetryCount < 30) {
        stageRetryCount++;
        scheduleStageRetry();
        return;
      }
      console.warn('[html-in-canvas] drawElementImage failed; falling back to SVG:', err);
      unmount();
      mode = 'off';
      syncDataset();
    }
  };

  const mount = (): void => {
    if (!supported || active) return;
    const surface = createHtmlInCanvasSurface();
    if (!surface) return;
    const { canvas: nextCanvas, context: nextCtx } = surface;
    nextCanvas.id = 'cube-canvas';

    const nextStage = document.createElement('div');
    nextStage.id = 'cube-stage';
    nextStage.setAttribute('drawable', '');

    svg.before(nextCanvas);
    nextStage.append(svg);
    nextCanvas.append(nextStage);

    canvas = nextCanvas;
    ctx = nextCtx;
    stage = nextStage;
    active = true;
    paints = 0;

    nextCanvas.addEventListener('paint', onPaint);
    nextCanvas.addEventListener('pointermove', onCanvasPointerMove, { capture: true });
    nextCanvas.addEventListener('pointerdown', onCanvasPointerDown, { capture: true });
    nextCanvas.addEventListener('pointerleave', onWindowPointerLeave);
    nextCanvas.addEventListener('wheel', onCanvasWheel, { capture: true, passive: false });
    window.addEventListener('pointerup', onWindowPointerUp, { capture: true });
    window.addEventListener('pointercancel', onWindowPointerUp, { capture: true });
    window.addEventListener('pointerdown', onWindowPointerDownOutside, { capture: true });
    window.addEventListener('keydown', onWindowKeyDown, { capture: true });
    syncSize();

    ro = new ResizeObserver(([entry]) => {
      syncSize(entry);
      onLayoutChange();
      requestPaint();
    });
    try {
      ro.observe(nextCanvas, { box: 'device-pixel-content-box' });
    } catch {
      ro.observe(nextCanvas);
    }

    schemeMo = new MutationObserver(onSchemeChange);
    schemeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme', 'data-boot-wait'] });
    if (typeof matchMedia === 'function') {
      schemeMql = matchMedia('(prefers-color-scheme: light)');
      schemeMql.addEventListener('change', onSchemeChange);
    }
    document.fonts?.addEventListener('loadingdone', onFontsLoaded);

    syncEnv();
    syncDataset();
    onLayoutChange();
    requestAnimationFrame(requestPaint);
  };

  const unmount = (): void => {
    if (!active || !canvas) return;
    if (stageRetryRaf) { cancelAnimationFrame(stageRetryRaf); stageRetryRaf = 0; }
    stageRetryCount = 0;
    destroyHtmlSticker();
    canvas.removeEventListener('paint', onPaint);
    canvas.removeEventListener('pointermove', onCanvasPointerMove, { capture: true });
    canvas.removeEventListener('pointerdown', onCanvasPointerDown, { capture: true });
    canvas.removeEventListener('pointerleave', onWindowPointerLeave);
    canvas.removeEventListener('wheel', onCanvasWheel, { capture: true });
    window.removeEventListener('pointerup', onWindowPointerUp, { capture: true });
    window.removeEventListener('pointercancel', onWindowPointerUp, { capture: true });
    window.removeEventListener('pointerdown', onWindowPointerDownOutside, { capture: true });
    window.removeEventListener('keydown', onWindowKeyDown, { capture: true });
    ro?.disconnect();
    ro = null;
    schemeMo?.disconnect();
    schemeMo = null;
    if (schemeMql) {
      schemeMql.removeEventListener('change', onSchemeChange);
      schemeMql = null;
    }
    document.fonts?.removeEventListener('loadingdone', onFontsLoaded);
    shader?.dispose();
    shader = null;
    canvas.before(svg);
    canvas.remove();
    canvas = null;
    ctx = null;
    stage = null;
    active = false;
    syncEnv();
    syncDataset();
    onLayoutChange();
  };

  const reconcile = (): void => {
    const want = supported && (mode === 'always' || (mode === 'metallic' && metallic));
    if (want) mount();
    else unmount();
  };

  syncDataset();

  return {
    status: getStatus,
    setMode(next: HtmlInCanvasMode): HtmlInCanvasStatus {
      mode = next;
      reconcile();
      return getStatus();
    },
    setShader(enabled: boolean): HtmlInCanvasStatus {
      shaderEnabled = enabled;
      if (!enabled && shader) {
        shader.dispose();
        shader = null;
      }
      syncEnv();
      requestPaint();
      return getStatus();
    },
    setRoundedBevels(enabled: boolean): HtmlInCanvasStatus {
      roundedBevels = enabled;
      onRoundedBevelsChange?.(enabled);
      requestPaint();
      return getStatus();
    },
    syncMetallic(nextMetallic: boolean): void {
      metallic = nextMetallic;
      reconcile();
      syncEnv();
      if (active) requestPaint();
    },
    allowHtmlScripts(html: string): void {
      const trimmed = html.trim();
      if (!trimmed) return;
      const wasTrusted = trustedScriptHtml.has(trimmed);
      trustedScriptHtml.add(trimmed);
      // If this exact HTML is already mounted in static/untrusted mode (e.g. from a
      // shared link), trigger an immediate repaint so it remounts with scripts active.
      if (!wasTrusted && mountedHtml && mountedHtml.trim() === trimmed && !mountedAllowScripts) {
        requestPaint();
      }
    },
    isHtmlScriptsAllowed(html: string): boolean {
      const trimmed = html.trim();
      return Boolean(trimmed && trustedScriptHtml.has(trimmed));
    },
    inheritScriptTrust(prevHtml: string, nextHtml: string): void {
      const prev = prevHtml.trim();
      const next = nextHtml.trim();
      if (prev && next && trustedScriptHtml.has(prev)) {
        trustedScriptHtml.add(next);
      }
    },
    getHtmlStickerSnapshot(): HTMLCanvasElement | null {
      if (htmlCacheReady && htmlCacheCanvas && htmlHost) return htmlCacheCanvas;
      if (active && htmlHost) requestPaint();
      return null;
    },
    onHtmlSnapshot(listener: () => void): () => void {
      snapshotListeners.add(listener);
      return () => { snapshotListeners.delete(listener); };
    },
    preloadHtmlRuntime(): Promise<void> {
      return ensureHtmlRuntime().then(() => undefined);
    },
    requestPaint,
  };
}
