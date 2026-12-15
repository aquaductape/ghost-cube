// Lightweight types and lazy facade for the WebGL2 shader sticker host.
// Keeps `shader-sticker-host.ts`, `sticker-overlay-blit.ts`, `sticker-cube-api.ts`,
// and `shader-runner.ts` completely out of the initial entry bundle until a shader
// sticker is actually active.

import type { HtmlStickerScene } from '../renderer';
import type { ShaderRunnerStatus } from './shader-runner';
import type { ShaderStickerAspect, ShaderStickerMapping } from './shader-sticker';
import type { StickerCubeBridge } from './sticker-cube-api';

export interface ShaderOverlaySource {
  readonly canvas: HTMLCanvasElement;
  readonly aspect: ShaderStickerAspect;
  readonly focusedKey: string | null;
  readonly faceAtlas: boolean;
  readonly mapping: ShaderStickerMapping;
  readonly tileW: number;
  readonly tileH: number;
  readonly atlasCols: number;
  readonly slotByDraw: ReadonlyMap<string, number> | null;
  draw(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, scene: HtmlStickerScene): void;
}

export interface ShaderSnapshotInfo {
  readonly canvas: HTMLCanvasElement;
  readonly faceAtlas: boolean;
  readonly mapping: ShaderStickerMapping;
  readonly tileW: number;
  readonly tileH: number;
  readonly atlasCols: number;
}

export interface ShaderStickerHost {
  preload(): Promise<void>;
  syncScene(): void;
  getOverlaySource(): ShaderOverlaySource | null;
  getSnapshotCanvas(): HTMLCanvasElement | null;
  getSnapshotInfo(): ShaderSnapshotInfo | null;
  onSnapshot(listener: () => void): () => void;
  isFocused(): boolean;
  isInteractiveActive(): boolean;
  clearFocus(): void;
  onFocusChange(listener: (focused: boolean) => void): () => void;
  getStatus(): ShaderRunnerStatus | null;
  onStatusChange(listener: (status: ShaderRunnerStatus | null) => void): () => void;
  dispose(): void;
}

export function createLazyShaderStickerHost(
  svg: SVGSVGElement,
  getScene: () => HtmlStickerScene,
  requestHostPaint: () => void,
  isHostCanvasActive: () => boolean,
  loadCubeBridge: () => Promise<StickerCubeBridge>,
): ShaderStickerHost {
  let real: ShaderStickerHost | null = null;
  let loadPromise: Promise<ShaderStickerHost> | null = null;
  let disposed = false;

  const focusListeners = new Set<(focused: boolean) => void>();
  const snapshotListeners = new Set<() => void>();
  const statusListeners = new Set<(status: ShaderRunnerStatus | null) => void>();
  let unsubRealFocus: (() => void) | null = null;
  let unsubRealSnapshot: (() => void) | null = null;
  let unsubRealStatus: (() => void) | null = null;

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

  const emitStatus = (status: ShaderRunnerStatus | null): void => {
    for (const fn of statusListeners) {
      try { fn(status); } catch { /* ignore */ }
    }
  };

  const ensureReal = (): Promise<ShaderStickerHost> => {
    if (real) return Promise.resolve(real);
    if (!loadPromise) {
      loadPromise = Promise.all([
        import('./shader-sticker-host'),
        loadCubeBridge(),
      ])
        .then(([hostMod, cubeBridge]) => {
          const host = hostMod.attachShaderStickerHost(
            svg,
            getScene,
            requestHostPaint,
            isHostCanvasActive,
            cubeBridge,
          );
          if (disposed) {
            host.dispose();
            return host;
          }
          real = host;
          unsubRealFocus = host.onFocusChange(emitFocus);
          unsubRealSnapshot = host.onSnapshot(emitSnapshot);
          unsubRealStatus = host.onStatusChange(emitStatus);
          host.syncScene();
          const st = host.getStatus();
          if (st) emitStatus(st);
          if (host.isFocused()) emitFocus(true);
          requestHostPaint();
          return host;
        })
        .catch((err) => {
          loadPromise = null;
          throw err;
        });
    }
    return loadPromise;
  };

  return {
    preload: () => ensureReal().then(() => undefined),
    syncScene(): void {
      if (real) {
        real.syncScene();
        return;
      }
      if (!getScene().shader) return;
      void ensureReal();
    },
    getOverlaySource: () => (real ? real.getOverlaySource() : null),
    getSnapshotCanvas: () => (real ? real.getSnapshotCanvas() : null),
    getSnapshotInfo: () => (real ? real.getSnapshotInfo() : null),
    onSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => { snapshotListeners.delete(listener); };
    },
    isFocused: () => (real ? real.isFocused() : false),
    isInteractiveActive: () => (real ? real.isInteractiveActive() : false),
    clearFocus() {
      real?.clearFocus();
    },
    onFocusChange(listener) {
      focusListeners.add(listener);
      return () => { focusListeners.delete(listener); };
    },
    getStatus: () => (real ? real.getStatus() : null),
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    dispose() {
      disposed = true;
      unsubRealFocus?.();
      unsubRealSnapshot?.();
      unsubRealStatus?.();
      unsubRealFocus = null;
      unsubRealSnapshot = null;
      unsubRealStatus = null;
      real?.dispose();
      real = null;
      focusListeners.clear();
      snapshotListeners.clear();
      statusListeners.clear();
    },
  };
}
