// Lightweight feature-detection helper and lazy facade for the Chrome
// HTML-in-Canvas (`#canvas-draw-element`) runtime.
// - On browsers without `ctx.drawElementImage` (Safari, Firefox, stock Mobile Chrome),
//   this never loads `html-in-canvas.ts`, `metallic-shader.ts`, `html-sticker-compat.ts`,
//   `sticker-overlay-blit.ts`, or `sticker-cube-api.ts` (0 bytes downloaded).
// - On Chrome with `#canvas-draw-element`, it loads `html-in-canvas.ts` in the
//   background on startup and replays any early synchronous calls seamlessly.

import type { Mat3 } from '../math';
import type { HtmlStickerScene, MetallicEnv, ShadowScene } from '../renderer';
import type { LiveTabOverlaySource } from '../live-tab/live-tab-loader';
import type { ShaderOverlaySource } from './shader-sticker-loader';
import type { StickerCubeBridge } from './sticker-cube-api';

export type HtmlInCanvasMode = 'always' | 'metallic' | 'off';
export type HtmlInCanvasShaderKind = 'metallic' | 'plastic' | 'off';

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
  preloadHtmlRuntime(): Promise<void>;
  requestPaint(): void;
}

export function isHtmlInCanvasSupported(): boolean {
  return typeof CanvasRenderingContext2D !== 'undefined'
    && 'drawElementImage' in CanvasRenderingContext2D.prototype;
}

export function createLazyHtmlInCanvas(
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
  onBootReady?: () => void,
  initialMode: HtmlInCanvasMode = 'always',
  initialRoundedBevels = false,
): HtmlInCanvasController {
  const supported = isHtmlInCanvasSupported();
  let real: HtmlInCanvasController | null = null;
  let loadPromise: Promise<HtmlInCanvasController | null> | null = null;

  let mode: HtmlInCanvasMode = initialMode;
  let metallic = false;
  let shaderEnabled = true;
  let roundedBevels = initialRoundedBevels;
  let wantHtmlPreload = false;
  let pendingPaint = false;

  if (roundedBevels) {
    onRoundedBevelsChange?.(true);
  }

  const trustedScriptHtml = new Set<string>();
  const snapshotListeners = new Set<() => void>();

  const fallbackStatus = (): HtmlInCanvasStatus => ({
    supported,
    active: false,
    mode,
    shader: false,
    shaderKind: 'off',
    roundedBevels,
    paints: 0,
    canvas: null,
    htmlStickerElement: null,
  });

  if (!supported) {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.htmlInCanvas = 'unsupported';
    }
  }

  const ensureReal = (): Promise<HtmlInCanvasController | null> => {
    if (!supported) return Promise.resolve(null);
    if (real) return Promise.resolve(real);
    if (!loadPromise) {
      loadPromise = import('./html-in-canvas')
        .then((mod) => {
          const ctrl = mod.attachHtmlInCanvas(
            svg,
            onLayoutChange,
            getView,
            onEnvChange,
            onRoundedBevelsChange,
            getShadowScene,
            getHtmlStickerScene,
            getShaderOverlaySource,
            loadCubeBridge,
            getLiveTabOverlaySource,
          );
          real = ctrl;
          for (const html of trustedScriptHtml) ctrl.allowHtmlScripts(html);
          for (const fn of snapshotListeners) ctrl.onHtmlSnapshot(fn);
          if (!shaderEnabled) ctrl.setShader(false);
          if (roundedBevels) ctrl.setRoundedBevels(true);
          if (mode !== 'always') ctrl.setMode(mode);
          ctrl.syncMetallic(metallic);
          if (wantHtmlPreload) void ctrl.preloadHtmlRuntime();
          if (pendingPaint) ctrl.requestPaint();
          onBootReady?.();
          return ctrl;
        })
        .catch((err) => {
          loadPromise = null;
          onBootReady?.();
          console.warn('[html-in-canvas] failed to load runtime:', err);
          return null;
        });
    }
    return loadPromise;
  };

  // On Chrome with `#canvas-draw-element` (when enabled in settings), start loading
  // immediately so metallic/plastic shading mounts seamlessly on boot. On other browsers
  // or when disabled, this stays completely unloaded until turned back on.
  if (supported && mode !== 'off') {
    void ensureReal();
  }

  return {
    status: () => (real ? real.status() : fallbackStatus()),
    setMode(next: HtmlInCanvasMode): HtmlInCanvasStatus {
      mode = next;
      if (real) return real.setMode(next);
      if (supported && next !== 'off') void ensureReal();
      return fallbackStatus();
    },
    setShader(enabled: boolean): HtmlInCanvasStatus {
      shaderEnabled = enabled;
      if (real) return real.setShader(enabled);
      return fallbackStatus();
    },
    setRoundedBevels(enabled: boolean): HtmlInCanvasStatus {
      roundedBevels = enabled;
      onRoundedBevelsChange?.(enabled);
      if (real) return real.setRoundedBevels(enabled);
      return fallbackStatus();
    },
    syncMetallic(nextMetallic: boolean): void {
      metallic = nextMetallic;
      if (real) real.syncMetallic(nextMetallic);
    },
    allowHtmlScripts(html: string): void {
      const trimmed = html.trim();
      if (!trimmed) return;
      trustedScriptHtml.add(trimmed);
      real?.allowHtmlScripts(trimmed);
    },
    isHtmlScriptsAllowed(html: string): boolean {
      const trimmed = html.trim();
      if (!trimmed) return false;
      return real ? real.isHtmlScriptsAllowed(trimmed) : trustedScriptHtml.has(trimmed);
    },
    inheritScriptTrust(prevHtml: string, nextHtml: string): void {
      const prev = prevHtml.trim();
      const next = nextHtml.trim();
      if (prev && next && trustedScriptHtml.has(prev)) {
        trustedScriptHtml.add(next);
      }
      real?.inheritScriptTrust(prevHtml, nextHtml);
    },
    getHtmlStickerSnapshot(): HTMLCanvasElement | null {
      return real ? real.getHtmlStickerSnapshot() : null;
    },
    onHtmlSnapshot(listener: () => void): () => void {
      snapshotListeners.add(listener);
      const unsubReal = real ? real.onHtmlSnapshot(listener) : null;
      return () => {
        snapshotListeners.delete(listener);
        unsubReal?.();
      };
    },
    preloadHtmlRuntime(): Promise<void> {
      if (!supported) return Promise.resolve();
      wantHtmlPreload = true;
      return ensureReal().then((ctrl) => ctrl?.preloadHtmlRuntime());
    },
    requestPaint(): void {
      if (real) {
        real.requestPaint();
        return;
      }
      pendingPaint = true;
    },
  };
}
