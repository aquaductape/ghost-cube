// Minimal Chrome HTML-in-Canvas (WICG html-in-canvas / #canvas-draw-element)
// wrapper that renders the live `#cube` SVG inside a `<canvas>` via
// `ctx.drawElementImage(...)`, supports true single-DOM cloned interactive HTML
// stickers via `preserveElementGeometry` + `updateElementGeometry`, and layers
// WebGL2 metallic chrome or glossy ABS/vinyl + 3D self-shadow post-processing.

import type { Mat3 } from './math';
import type { Decal } from './puzzles/geometry';
import { STICKER_TEX_SIZE } from './renderer';
import type { HtmlStickerDecalDraw, HtmlStickerDraw, HtmlStickerScene, MetallicEnv, ShadowScene } from './renderer';
import { prepareCanvasImages } from './textures/canvas-image-cors';
import { createMetallicShader } from './metallic-shader';
import type { MetallicShaderPass } from './metallic-shader';
import {
  DEFAULT_HTML_STICKER_SETTINGS,
  mountHtmlStickerIntoShadow,
  parseHtmlStickerSettings,
  runHtmlStickerScripts,
  upsertHtmlStickerMeta,
} from './textures/html-sticker-compat';
import type { HtmlStickerSettings } from './textures/html-sticker-compat';

export type HtmlInCanvasMode = 'always' | 'metallic' | 'off';
export type HtmlInCanvasShaderKind = 'metallic' | 'plastic' | 'off';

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

export interface HtmlInCanvasStatus {
  readonly supported: boolean;
  readonly active: boolean;
  readonly mode: HtmlInCanvasMode;
  readonly shader: boolean;
  readonly shaderKind: HtmlInCanvasShaderKind;
  readonly roundedBevels: boolean;
  readonly paints: number;
  readonly canvas: HTMLCanvasElement | null;
  readonly htmlStickerElement: HTMLDivElement | null;
}

export interface HtmlInCanvasController {
  status(): HtmlInCanvasStatus;
  setMode(mode: HtmlInCanvasMode): HtmlInCanvasStatus;
  setShader(enabled: boolean): HtmlInCanvasStatus;
  setRoundedBevels(enabled: boolean): HtmlInCanvasStatus;
  syncMetallic(metallic: boolean): void;
  allowHtmlScripts(html: string): void;
  isHtmlScriptsAllowed(html: string): boolean;
  inheritScriptTrust(prevHtml: string, nextHtml: string): void;
  getHtmlStickerSnapshot(): HTMLCanvasElement | null;
  onHtmlSnapshot(listener: () => void): () => void;
  requestPaint(): void;
}

const LIVE_EVENTS = [
  'input', 'change', 'click', 'pointerdown', 'pointerup',
  'pointerover', 'pointerout', 'focusin', 'focusout', 'keyup', 'scroll', 'toggle', 'load',
  'loadeddata', 'playing', 'seeked',
] as const;

const DECAL_SCALE = 1000;

interface CompiledDecalShape {
  readonly path: Path2D;
  readonly fill: string | null;
  readonly fillRule: CanvasFillRule;
  readonly stroke: string | null;
  readonly lineWidth: number;
  readonly lineCap: CanvasLineCap;
  readonly lineJoin: CanvasLineJoin;
}

interface CompiledDecalArt {
  readonly cutout: Path2D | null;
  readonly cutoutPathStr: string | null;
  readonly svg: {
    readonly tx: number;
    readonly ty: number;
    readonly sx: number;
    readonly sy: number;
    readonly shapes: readonly CompiledDecalShape[];
  } | null;
}

const compiledDecalCache = new WeakMap<Decal, CompiledDecalArt>();

function collectSvgDecalShapes(
  node: Element,
  inherited: {
    fill: string | null;
    fillRule: CanvasFillRule;
    stroke: string | null;
    lineWidth: number;
    lineCap: CanvasLineCap;
    lineJoin: CanvasLineJoin;
  },
  out: CompiledDecalShape[],
): void {
  const rawFill = node.getAttribute('fill');
  const fill = rawFill === null ? inherited.fill : rawFill === 'none' ? null : rawFill;
  const rawFillRule = node.getAttribute('fill-rule');
  const fillRule: CanvasFillRule = rawFillRule === 'evenodd'
    ? 'evenodd'
    : rawFillRule === 'nonzero'
      ? 'nonzero'
      : inherited.fillRule;
  const rawStroke = node.getAttribute('stroke');
  const stroke = rawStroke === null ? inherited.stroke : rawStroke === 'none' ? null : rawStroke;
  const rawWidth = node.getAttribute('stroke-width');
  const parsedWidth = rawWidth !== null ? Number(rawWidth) : NaN;
  const lineWidth = Number.isFinite(parsedWidth) ? parsedWidth : inherited.lineWidth;
  const rawCap = node.getAttribute('stroke-linecap');
  const lineCap: CanvasLineCap = rawCap === 'round' || rawCap === 'square' || rawCap === 'butt'
    ? rawCap
    : inherited.lineCap;
  const rawJoin = node.getAttribute('stroke-linejoin');
  const lineJoin: CanvasLineJoin = rawJoin === 'round' || rawJoin === 'bevel' || rawJoin === 'miter'
    ? rawJoin
    : inherited.lineJoin;
  const style = { fill, fillRule, stroke, lineWidth, lineCap, lineJoin };

  const tag = node.tagName.toLowerCase();
  if (tag === 'g' || tag === 'svg') {
    for (const child of node.children) collectSvgDecalShapes(child, style, out);
    return;
  }

  let path: Path2D | null = null;
  if (tag === 'path') {
    const d = node.getAttribute('d');
    if (d) path = new Path2D(d);
  } else if (tag === 'circle') {
    const cx = Number(node.getAttribute('cx') ?? 0);
    const cy = Number(node.getAttribute('cy') ?? 0);
    const r = Number(node.getAttribute('r') ?? 0);
    if (r > 0) {
      path = new Path2D();
      path.arc(cx, cy, r, 0, Math.PI * 2);
    }
  } else if (tag === 'ellipse') {
    const cx = Number(node.getAttribute('cx') ?? 0);
    const cy = Number(node.getAttribute('cy') ?? 0);
    const rx = Number(node.getAttribute('rx') ?? 0);
    const ry = Number(node.getAttribute('ry') ?? 0);
    if (rx > 0 && ry > 0) {
      path = new Path2D();
      path.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    }
  } else if (tag === 'rect') {
    const x = Number(node.getAttribute('x') ?? 0);
    const y = Number(node.getAttribute('y') ?? 0);
    const w = Number(node.getAttribute('width') ?? 0);
    const h = Number(node.getAttribute('height') ?? 0);
    if (w > 0 && h > 0) {
      path = new Path2D();
      path.rect(x, y, w, h);
    }
  } else if (tag === 'polygon' || tag === 'polyline') {
    const nums = (node.getAttribute('points') ?? '').trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    if (nums.length >= 4) {
      path = new Path2D();
      path.moveTo(nums[0], nums[1]);
      for (let i = 2; i + 1 < nums.length; i += 2) path.lineTo(nums[i], nums[i + 1]);
      if (tag === 'polygon') path.closePath();
    }
  } else if (tag === 'line') {
    const x1 = Number(node.getAttribute('x1') ?? 0);
    const y1 = Number(node.getAttribute('y1') ?? 0);
    const x2 = Number(node.getAttribute('x2') ?? 0);
    const y2 = Number(node.getAttribute('y2') ?? 0);
    path = new Path2D();
    path.moveTo(x1, y1);
    path.lineTo(x2, y2);
  }

  if (path && (style.fill || style.stroke)) {
    out.push({ path, ...style });
  }
}

function getCompiledDecal(decal: Decal, cutoutPathStr: string | null): CompiledDecalArt {
  const cached = compiledDecalCache.get(decal);
  if (cached && cached.cutoutPathStr === cutoutPathStr) return cached;

  const cutout = cutoutPathStr ? new Path2D(cutoutPathStr) : null;
  let svg: CompiledDecalArt['svg'] = null;
  if ('svg' in decal) {
    const w = decal.width * DECAL_SCALE;
    const h = decal.height * DECAL_SCALE;
    const doc = new DOMParser().parseFromString(
      decal.svg.replaceAll('#14161b', 'currentColor'),
      'image/svg+xml',
    );
    const root = doc.documentElement;
    const [vx = 0, vy = 0, vw = w, vh = h] = (root.getAttribute('viewBox') ?? '')
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    const sx = w / (vw || 1);
    const sy = h / (vh || 1);
    const shapes: CompiledDecalShape[] = [];
    collectSvgDecalShapes(
      root,
      { fill: 'currentColor', fillRule: 'nonzero', stroke: null, lineWidth: 1, lineCap: 'butt', lineJoin: 'miter' },
      shapes,
    );
    svg = { tx: -w / 2 - vx * sx, ty: -h / 2 - vy * sy, sx, sy, shapes };
  }

  const compiled: CompiledDecalArt = { cutout, cutoutPathStr, svg };
  compiledDecalCache.set(decal, compiled);
  return compiled;
}

function pointInPoly(x: number, y: number, poly: Float32Array): boolean {
  let inside = false;
  const len = poly.length;
  for (let i = 0, j = len - 2; i < len; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1];
    const xj = poly[j], yj = poly[j + 1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

export function isHtmlInCanvasSupported(): boolean {
  return typeof CanvasRenderingContext2D !== 'undefined'
    && 'drawElementImage' in CanvasRenderingContext2D.prototype;
}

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
): HtmlInCanvasController {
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
  let lastHtmlScene: HtmlStickerScene | null = null;
  let activeStickerKey: string | null = null;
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
    lastHtmlScene = null;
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

    let created = false;
    if (!htmlHost || !htmlShadow) {
      const host = document.createElement('div');
      host.id = 'cube-html-sticker';
      host.setAttribute('drawable', '');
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

    const shadow = htmlShadow;
    const mounted = mountHtmlStickerIntoShadow(shadow, html, {
      allowScripts,
      mirrorRegisteredProperties: allowScripts,
      onAsyncUpdate: markHtmlDirty,
    });
    disposeHtmlProperties = mounted.disposeProperties;
    mountedHtmlSettings = mounted.settings;
    mountedHtmlViewportEl = mounted.viewportEl;
    mountedHtmlScrollEl = mounted.htmlEl;
    mountedHtmlRootEl = mounted.rootEl;
    disposeHtmlImages = prepareCanvasImages(shadow);

    htmlMo = new MutationObserver(() => markHtmlDirty());
    htmlMo.observe(shadow, { subtree: true, childList: true, attributes: true, characterData: true });

    if (mounted.scripts.length > 0 || mounted.externalScripts.length > 0) {
      disposeHtmlScripts = runHtmlStickerScripts(shadow, mounted, mounted.scripts, {
        onRequestPaint: markHtmlDirty,
        measureFlat: measureFlatHtml,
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
    if (!canvas || !lastHtmlScene || !lastHtmlScene.html) return null;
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
      if (!pointInPoly(vx, vy, d.poly)) continue;
      let occluded = false;
      for (let k = occluders.length - 1; k >= 0; k--) {
        const occ = occluders[k];
        if (occ.orderIndex <= d.orderIndex) break;
        if (vx < occ.minX || vx > occ.maxX || vy < occ.minY || vy > occ.maxY) continue;
        if (pointInPoly(vx, vy, occ.poly)) {
          occluded = true;
          break;
        }
      }
      if (!occluded) return d;
    }
    return null;
  };

  const onCanvasPointerMove = (event: PointerEvent): void => {
    if (!htmlHost || !lastHtmlScene || !lastHtmlScene.html) return;
    if (event.buttons !== 0) return;
    const hit = hitTestHtmlSticker(event.clientX, event.clientY);
    const nextKey = hit ? `${hit.pieceIndex}:${hit.faceIndex}` : null;
    if (!nextKey && htmlShadow?.activeElement) return;
    if (nextKey === activeStickerKey) return;
    activeStickerKey = nextKey;
    applyHtmlStickerGeometry(hit, lastHtmlScene);
  };

  const onCanvasPointerDown = (event: PointerEvent): void => {
    if (!htmlHost || !lastHtmlScene || !lastHtmlScene.html) return;
    const hit = hitTestHtmlSticker(event.clientX, event.clientY);
    const nextKey = hit ? `${hit.pieceIndex}:${hit.faceIndex}` : null;
    if (nextKey !== activeStickerKey) {
      activeStickerKey = nextKey;
      applyHtmlStickerGeometry(hit, lastHtmlScene);
    }
  };

  const isOverCubeBody = (clientX: number, clientY: number): boolean => {
    if (!canvas || !lastHtmlScene || !lastHtmlScene.html) return false;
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
      if (pointInPoly(vx, vy, occ.poly)) return true;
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

  const ensureHtmlSnapshot = (host: HTMLDivElement): HTMLCanvasElement | null => {
    if (!canvas || !ctx) return null;
    const defSize = canvas.getElementImageDefaultSize?.(host);
    const w = Math.round(defSize && defSize.width > 0 ? defSize.width : STICKER_TEX_SIZE * (window.devicePixelRatio || 1));
    const h = Math.round(defSize && defSize.height > 0 ? defSize.height : STICKER_TEX_SIZE * (window.devicePixelRatio || 1));
    if (w <= 0 || h <= 0 || canvas.width < w || canvas.height < h) return null;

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
      ctx.reset();
      ctx.drawElementImage(host, 0, 0, { preserveElementGeometry: true });
      htmlCacheCtx.clearRect(0, 0, w, h);
      htmlCacheCtx.drawImage(canvas, 0, 0, w, h, 0, 0, w, h);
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
    // `drawElementImage` renders the element at its physical device-pixel bitmap size
    // (`getElementImageDefaultSize`, e.g. 480×480 on 2× Retina), so divide the 2×2 linear
    // transform by the element's device-pixel ratio to map 240×240 CSS px 1:1 onto the face.
    const defSize = cv.getElementImageDefaultSize?.(host);
    const elemScaleX = defSize && defSize.width > 0 ? defSize.width / STICKER_TEX_SIZE : scaleX;
    const elemScaleY = defSize && defSize.height > 0 ? defSize.height / STICKER_TEX_SIZE : scaleY;
    const uxScale = scaleX / elemScaleX;
    const uyScale = scaleY / elemScaleX;
    const vxScale = scaleX / elemScaleY;
    const vyScale = scaleY / elemScaleY;
    const ox = scene.originX;
    const oy = scene.originY;
    const { draws, decals, occluders } = scene;
    let activeDraw: HtmlStickerDraw | null = null;

    const clipOutPoly = (op: Float32Array): void => {
      c2d.beginPath();
      c2d.rect(0, 0, cv.width, cv.height);
      c2d.moveTo((op[0] + ox) * scaleX, (op[1] + oy) * scaleY);
      for (let m = 2; m < op.length; m += 2) {
        c2d.lineTo((op[m] + ox) * scaleX, (op[m + 1] + oy) * scaleY);
      }
      c2d.closePath();
      c2d.clip('evenodd');
    };

    const blitSticker = (a: number, b: number, c: number, dMat: number, e: number, f: number): void => {
      c2d.setTransform(
        a * uxScale, b * uyScale,
        c * vxScale, dMat * vyScale,
        (e + ox) * scaleX, (f + oy) * scaleY,
      );
      if (snapshot) {
        c2d.drawImage(snapshot, 0, 0);
      } else {
        c2d.drawElementImage(host, 0, 0, { preserveElementGeometry: true });
      }
    };

    for (let i = 0; i < draws.length; i++) {
      const d = draws[i];
      if (!d.isBack && activeStickerKey && `${d.pieceIndex}:${d.faceIndex}` === activeStickerKey) {
        activeDraw = d;
      }

      // Draw folded 3D sidewalls first so the top polygon cleanly seals the crease tuck.
      const walls = d.walls;
      if (walls && walls.length > 0) {
        for (let wi = 0; wi < walls.length; wi++) {
          const w = walls[wi];
          const wp = w.poly;
          if (wp.length < 6) continue;
          ctx.save();
          if (d.opacity < 0.999) ctx.globalAlpha = d.opacity;

          ctx.beginPath();
          ctx.moveTo((wp[0] + ox) * scaleX, (wp[1] + oy) * scaleY);
          for (let j = 2; j < wp.length; j += 2) {
            ctx.lineTo((wp[j] + ox) * scaleX, (wp[j + 1] + oy) * scaleY);
          }
          ctx.closePath();
          ctx.clip();

          // Mask out closer pieces (and for back-peeking rims, own piece's plastic body hull).
          for (let k = occluders.length - 1; k >= 0; k--) {
            const occ = occluders[k];
            if (occ.orderIndex < d.orderIndex) break;
            if (occ.orderIndex === d.orderIndex) {
              if (d.isBack && occ.bodyPoly && occ.bodyPoly.length >= 6) {
                clipOutPoly(occ.bodyPoly);
              }
              break;
            }
            if (occ.maxX < w.minX || occ.minX > w.maxX || occ.maxY < w.minY || occ.minY > w.maxY) continue;
            if (occ.poly.length >= 6) clipOutPoly(occ.poly);
          }

          blitSticker(w.a, w.b, w.c, w.d, w.e, w.f);

          if (w.shadeAlpha > 0.005) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.fillStyle = w.shadeFill === '#fff'
              ? `rgba(255,255,255,${w.shadeAlpha.toFixed(3)})`
              : `rgba(0,0,0,${w.shadeAlpha.toFixed(3)})`;
            ctx.fillRect(
              (w.minX + ox) * scaleX - 1,
              (w.minY + oy) * scaleY - 1,
              (w.maxX - w.minX) * scaleX + 2,
              (w.maxY - w.minY) * scaleY + 2,
            );
          }
          ctx.restore();
        }
      }

      const poly = d.poly;
      if (d.isBack || poly.length < 6) continue;

      ctx.save();
      if (d.opacity < 0.999) ctx.globalAlpha = d.opacity;

      // Clip to the rounded sticker polygon.
      ctx.beginPath();
      ctx.moveTo((poly[0] + ox) * scaleX, (poly[1] + oy) * scaleY);
      for (let j = 2; j < poly.length; j += 2) {
        ctx.lineTo((poly[j] + ox) * scaleX, (poly[j + 1] + oy) * scaleY);
      }
      ctx.closePath();
      ctx.clip();

      // Mask out each closer piece silhouette individually: combining multiple overlapping
      // occluders in one `evenodd` path flips parity back to visible wherever two foreground
      // pieces overlap each other on screen.
      for (let k = occluders.length - 1; k >= 0; k--) {
        const occ = occluders[k];
        if (occ.orderIndex <= d.orderIndex) break;
        if (occ.maxX < d.minX || occ.minX > d.maxX || occ.maxY < d.minY || occ.minY > d.maxY) continue;
        if (occ.poly.length >= 6) clipOutPoly(occ.poly);
      }

      // Clone the single live HTML element onto this sticker using its exact 2D affine UV matrix.
      blitSticker(d.a, d.b, d.c, d.d, d.e, d.f);

      // Apply subtle directional 3D face shading matching the rest of the cube.
      if (d.lit < 0.72 || d.lit > 0.78) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (d.lit < 0.72) {
          const alpha = ((0.72 - d.lit) / 0.72) * 0.30;
          ctx.fillStyle = `rgba(0,0,0,${alpha.toFixed(3)})`;
        } else {
          const alpha = ((d.lit - 0.78) / 0.22) * 0.065;
          ctx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
        }
        ctx.fillRect(
          (d.minX + ox) * scaleX - 1,
          (d.minY + oy) * scaleY - 1,
          (d.maxX - d.minX) * scaleX + 2,
          (d.maxY - d.minY) * scaleY + 2,
        );
      }
      ctx.restore();
    }

    // Draw logo decals on top of the HTML stickers with matching piece occlusion and vinyl film.
    for (let i = 0; i < decals.length; i++) {
      const item: HtmlStickerDecalDraw = decals[i];
      const art = getCompiledDecal(item.decal, item.cutoutPath);
      c2d.save();
      c2d.setTransform(1, 0, 0, 1, 0, 0);
      if (item.opacity < 0.999) c2d.globalAlpha = item.opacity;

      for (let k = occluders.length - 1; k >= 0; k--) {
        const occ = occluders[k];
        if (occ.orderIndex <= item.orderIndex) break;
        if (occ.maxX < item.minX || occ.minX > item.maxX || occ.maxY < item.minY || occ.minY > item.maxY) continue;
        if (occ.poly.length >= 6) clipOutPoly(occ.poly);
      }

      c2d.setTransform(
        item.a * scaleX,
        item.b * scaleY,
        item.c * scaleX,
        item.d * scaleY,
        (item.e + ox) * scaleX,
        (item.f + oy) * scaleY,
      );

      if (art.cutout) {
        if (item.filmColor) {
          c2d.fillStyle = item.filmColor;
          c2d.fill(art.cutout);
        }
        if (item.sheenStop0 > 0.0005 || item.sheenStop1 > 0.0005 || item.sheenStop2 > 0.0005) {
          const r = item.cutoutRadius;
          const grad = c2d.createLinearGradient(item.dx * r, item.dy * r, -item.dx * r, -item.dy * r);
          grad.addColorStop(0, `rgba(255,255,255,${item.sheenStop0.toFixed(3)})`);
          grad.addColorStop(0.52, `rgba(255,255,255,${item.sheenStop1.toFixed(3)})`);
          grad.addColorStop(1, `rgba(235,230,220,${item.sheenStop2.toFixed(3)})`);
          c2d.fillStyle = grad;
          c2d.fill(art.cutout);
        }
        if (item.shadowStroke || item.highlightStroke) {
          c2d.save();
          c2d.clip(art.cutout);
          c2d.lineWidth = 5.5;
          c2d.lineJoin = 'round';
          const bevel = 3.0;
          if (item.shadowStroke) {
            c2d.save();
            c2d.translate(item.dx * bevel, item.dy * bevel);
            c2d.strokeStyle = item.shadowStroke;
            c2d.stroke(art.cutout);
            c2d.restore();
          }
          if (item.highlightStroke) {
            c2d.save();
            c2d.translate(-item.dx * bevel, -item.dy * bevel);
            c2d.strokeStyle = item.highlightStroke;
            c2d.stroke(art.cutout);
            c2d.restore();
          }
          c2d.restore();
        }
        if (item.edgeStroke) {
          c2d.lineWidth = 2.2;
          c2d.lineJoin = 'round';
          c2d.strokeStyle = item.edgeStroke;
          c2d.stroke(art.cutout);
        }
      }

      if (art.svg) {
        c2d.save();
        c2d.transform(art.svg.sx, 0, 0, art.svg.sy, art.svg.tx, art.svg.ty);
        for (let s = 0; s < art.svg.shapes.length; s++) {
          const shape = art.svg.shapes[s];
          if (shape.fill) {
            c2d.fillStyle = shape.fill === 'currentColor' ? item.color : shape.fill;
            c2d.fill(shape.path, shape.fillRule);
          }
          if (shape.stroke) {
            c2d.strokeStyle = shape.stroke === 'currentColor' ? item.color : shape.stroke;
            c2d.lineWidth = shape.lineWidth;
            c2d.lineCap = shape.lineCap;
            c2d.lineJoin = shape.lineJoin;
            c2d.stroke(shape.path);
          }
        }
        c2d.restore();
      } else if ('text' in item.decal) {
        c2d.fillStyle = item.color;
        c2d.textAlign = 'center';
        c2d.textBaseline = 'middle';
        const fontSize = item.decal.size * DECAL_SCALE;
        c2d.font = item.decal.style === 'wordmark'
          ? `900 ${fontSize}px "Arial Black", "Helvetica Neue", Arial, sans-serif`
          : `700 ${fontSize}px "Snell Roundhand", "Segoe Script", "Brush Script MT", cursive`;
        c2d.fillText(item.decal.text, 0, 0);
      }

      c2d.restore();
    }

    // Keep the native interaction target locked to the hovered/focused sticker (or front-most default).
    applyHtmlStickerGeometry(activeDraw, scene);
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
          htmlSnapshot = ensureHtmlSnapshot(htmlHost);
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

      if (htmlScene?.html && htmlHost) {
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
    nextCanvas.addEventListener('wheel', onCanvasWheel, { capture: true, passive: false });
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
    canvas.removeEventListener('wheel', onCanvasWheel, { capture: true });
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
    requestPaint,
  };
}
