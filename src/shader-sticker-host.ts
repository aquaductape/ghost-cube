// Live WebGL2 shader sticker controller for the 3D Ghost Cube.
// - Lazy-loads `./textures/shader-runner` only when a shader sticker is active (0 bytes on startup).
// - Composites into `#cube-canvas` when Chrome HTML-in-Canvas is active, OR onto a lightweight
//   transparent `<canvas id="cube-shader-overlay">` above `#cube` SVG in Safari / Firefox / Chrome
//   without the `#canvas-draw-element` flag (zero cube-engine rewrite).
// - Click/focus interaction: unfocused by default so orbiting/twisting/cube keys work normally;
//   tapping a sticker on an interactive shader (`iMouse` / `keyboard`) focuses that face quad,
//   mapping pointer coords through the inverse affine matrix and forwarding keyboard events to the
//   Shadertoy `256x3` keyboard texture; clicking outside the face unfocuses immediately.

import { STICKER_TEX_SIZE } from './renderer';
import type { HtmlStickerDraw, HtmlStickerScene } from './renderer';
import {
  DEFAULT_SHADER_STICKER_SETTINGS,
  computeShaderBlitRect,
  parseShaderSticker,
  parseShaderStickerSettings,
  upsertShaderStickerSettings,
} from './textures/shader-sticker';
import type { ParsedShaderSticker, ShaderStickerAspect, ShaderStickerMapping, ShaderStickerSettings } from './textures/shader-sticker';
import {
  WHOLE_CUBE_WRAP_TILE,
  drawStickerSceneOverlays,
  hitTestStickerScene,
  isSameStickerFace,
  makeShaderBitmapBlit,
} from './textures/sticker-overlay-blit';
import type { ShaderAtlasSlot, ShaderRunnerStatus, ShaderStickerRunner } from './textures/shader-runner';
import { computePieceGravityFrame } from './textures/sticker-cube-api';
import type { StickerCubeBridge } from './textures/sticker-cube-api';

const TAP_SLOP_PX = 6;
const UI_IGNORE_SELECTOR = 'nav, .tools, .color-popover, dialog, #shared-html-prompt, #shader-focus-pill, #dev-panel, [role="dialog"]';
const TEXT_INPUT_SELECTOR = 'input, textarea, select, [contenteditable]';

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

type ShaderRunnerMod = typeof import('./textures/shader-runner');
let runnerModPromise: Promise<ShaderRunnerMod> | null = null;
function loadShaderRunner(): Promise<ShaderRunnerMod> {
  if (!runnerModPromise) {
    runnerModPromise = import('./textures/shader-runner');
  }
  return runnerModPromise;
}

export function attachShaderStickerHost(
  svg: SVGSVGElement,
  getScene: () => HtmlStickerScene,
  requestHostPaint: () => void,
  isHostCanvasActive: () => boolean,
  cubeBridge?: StickerCubeBridge,
): ShaderStickerHost {
  let runner: ShaderStickerRunner | null = null;
  let activeSource: string | null = null;
  let activeCompileKey: string | null = null;
  let activeParsed: ParsedShaderSticker | null = null;
  let activeSettings: ShaderStickerSettings = DEFAULT_SHADER_STICKER_SETTINGS;
  let loadSeq = 0;
  let lastScene: HtmlStickerScene | null = null;
  let activeSlotByDraw: Map<string, number> | null = null;

  // Fallback transparent 2D overlay canvas used when Chrome HTML-in-Canvas is inactive (Safari/Firefox).
  let overlayCanvas: HTMLCanvasElement | null = null;
  let overlayCtx: CanvasRenderingContext2D | null = null;
  let overlayRo: ResizeObserver | null = null;

  // Click-to-focus interaction state
  let focusedKey: string | null = null;
  let activeDragPointerId: number | null = null;
  let pendingTap: { pointerId: number; x: number; y: number; key: string } | null = null;

  const focusListeners = new Set<(focused: boolean) => void>();
  const snapshotListeners = new Set<() => void>();
  const statusListeners = new Set<(status: ShaderRunnerStatus | null) => void>();
  let lastSnapshotNotify = 0;

  const notifyStatus = (): void => {
    const st = activeSource && runner ? runner.status : null;
    for (const fn of statusListeners) fn(st);
  };

  const notifyFocus = (): void => {
    const isFoc = focusedKey !== null;
    if (isFoc) document.documentElement.dataset.shaderFocused = 'true';
    else delete document.documentElement.dataset.shaderFocused;
    cubeBridge?.setFocused(isFoc);
    for (const fn of focusListeners) fn(isFoc);
    paintOverlayOrHost();
  };

  const notifySnapshot = (): void => {
    if (!snapshotListeners.size) return;
    const now = performance.now();
    // Throttle FaceAlignPopover live snapshot updates to ~20fps so popover doesn't fight main RAF.
    if (now - lastSnapshotNotify < 50) return;
    lastSnapshotNotify = now;
    for (const fn of snapshotListeners) fn();
  };

  const clearFocus = (): void => {
    if (focusedKey === null && activeDragPointerId === null) return;
    focusedKey = null;
    activeDragPointerId = null;
    runner?.releaseAllKeys();
    notifyFocus();
  };

  const getStageElement = (): Element => {
    const hostCanvas = document.getElementById('cube-canvas');
    return isHostCanvasActive() && hostCanvas ? hostCanvas : svg;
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
      cv.id = 'cube-shader-overlay';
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

  const paintFallbackOverlay = (): void => {
    if (isHostCanvasActive()) {
      destroyFallbackOverlay();
      return;
    }
    const scene = lastScene ?? getScene();
    if (!scene.shader || !runner || !runner.status.ok) {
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

    const st = runner.status;
    const blit = makeShaderBitmapBlit(
      runner.canvas,
      activeSettings.aspect,
      st.faceAtlas,
      st.atlasTileW,
      st.atlasTileH,
      activeSettings.mapping,
      st.atlasCols,
      activeSlotByDraw,
    );
    drawStickerSceneOverlays(overlayCtx, overlayCanvas, scene, blit, { focusedKey });
  };

  const paintOverlayOrHost = (): void => {
    if (isHostCanvasActive()) {
      destroyFallbackOverlay();
      requestHostPaint();
    } else {
      paintFallbackOverlay();
    }
  };

  const teardownRunner = (): void => {
    loadSeq++;
    clearFocus();
    pendingTap = null;
    activeSource = null;
    activeCompileKey = null;
    activeParsed = null;
    activeSlotByDraw = null;
    runner?.dispose();
    runner = null;
    destroyFallbackOverlay();
    notifyStatus();
  };

  const syncRunnerFaceConfig = (scene: HtmlStickerScene): void => {
    if (!runner) return;
    let mask = 0;
    if (snapshotListeners.size > 0) {
      mask = 0b111111;
    } else {
      for (let i = 0; i < scene.draws.length; i++) {
        const s = scene.draws[i].shell;
        if (s >= 0 && s < 6) mask |= (1 << s);
      }
      if (!mask) mask = 0b111111;
    }
    runner.setFaceConfig(mask, scene.align, scene.faceRot);

    // Build deduplicated per-piece atlas slots when Gravity + Mixed pieces (Adjust) are both active.
    const wantMixed = Boolean(
      activeSettings.gravity
      && activeSettings.gravityMixed
      && activeSettings.mapping === 'cube'
      && cubeBridge
      && runner.status.faceAtlas,
    );
    if (!wantMixed || !cubeBridge) {
      if (activeSlotByDraw) {
        activeSlotByDraw = null;
        runner.setAtlasSlots(null);
      }
      return;
    }

    const state = cubeBridge.state;
    const cubeV = state.view;
    let anyMixed = false;
    for (let i = 0; i < scene.draws.length; i++) {
      const pv = scene.draws[i].pieceView;
      if (!pv) continue;
      for (let k = 0; k < 9; k++) {
        if (Math.abs(pv[k] - cubeV[k]) > 1e-3) {
          anyMixed = true;
          break;
        }
      }
      if (anyMixed) break;
    }

    if (!anyMixed) {
      if (activeSlotByDraw) {
        activeSlotByDraw = null;
        runner.setAtlasSlots(null);
      }
      return;
    }

    const slots: ShaderAtlasSlot[] = [];
    const slotByKey = new Map<string, number>();
    const drawMap = new Map<string, number>();
    const qMat = (m: readonly number[]): string =>
      `${Math.round(m[0] * 500)},${Math.round(m[1] * 500)},${Math.round(m[2] * 500)},`
      + `${Math.round(m[3] * 500)},${Math.round(m[4] * 500)},${Math.round(m[5] * 500)},`
      + `${Math.round(m[6] * 500)},${Math.round(m[7] * 500)},${Math.round(m[8] * 500)}`;

    // Reserve slots 0..5 for the 6 standard solved cube faces whenever the Align Faces popover is open.
    if (snapshotListeners.size > 0) {
      const baseKey = qMat(cubeV as unknown as readonly number[]);
      for (let s = 0; s < 6; s++) {
        const key = `${s}|${baseKey}`;
        slotByKey.set(key, slots.length);
        slots.push({
          shell: s,
          viewColMajor: state.viewColMajor,
          gravityFrameColMajor: state.gravityFrameColMajor,
          gravity: state.gravity,
        });
      }
    }

    for (let i = 0; i < scene.draws.length; i++) {
      const d = scene.draws[i];
      if (d.shell < 0 || d.shell >= 6) continue;
      const pv = d.pieceView;
      if (!pv) continue;
      const key = `${d.shell}|${qMat(pv)}`;
      let idx = slotByKey.get(key);
      if (idx === undefined) {
        idx = slots.length;
        slotByKey.set(key, idx);
        const viewColMajor = new Float32Array([
          pv[0], pv[3], pv[6],
          pv[1], pv[4], pv[7],
          pv[2], pv[5], pv[8],
        ]);
        const gravityFrameColMajor = new Float32Array(9);
        const gravity = new Float32Array(3);
        computePieceGravityFrame(state.gravityFrame, cubeV, pv, gravityFrameColMajor, gravity);
        slots.push({ shell: d.shell, viewColMajor, gravityFrameColMajor, gravity });
      }
      drawMap.set(`${d.pieceIndex}:${d.faceIndex}`, idx);
    }

    activeSlotByDraw = drawMap;
    runner.setAtlasSlots(slots);
  };

  const syncScene = (): void => {
    const scene = getScene();
    lastScene = scene;
    const shader = scene.shader;

    if (!shader) {
      if (runner || activeSource || overlayCanvas) {
        cubeBridge?.setGravityTilt(DEFAULT_SHADER_STICKER_SETTINGS.gravityTilt);
        teardownRunner();
      }
      return;
    }

    if (shader === activeSource) {
      syncRunnerFaceConfig(scene);
      // Re-render shader synchronously on the same frame when cube view or mixed pieces moved
      // so world-gravity water stays locked to the cube with zero 1-frame lag.
      if (runner && runner.status.ok && runner.status.faceAtlas) {
        runner.renderFrame(0, false);
      }
      // Auto-unfocus if the focused face rotated out of view (e.g. cube flipped or reset).
      if (focusedKey !== null && !findFocusedDraw(scene)) clearFocus();
      // Geometry or rotation changed — repaint overlay immediately.
      if (!isHostCanvasActive()) paintFallbackOverlay();
      return;
    }

    const nextSettings = parseShaderStickerSettings(shader);
    // Changing only `fit`, `aspect`, `mapping`, `gravity`, `gravityMixed`, or `gravityTilt` does NOT require recompiling GLSL!
    const nextCompileKey = upsertShaderStickerSettings(shader, {
      fit: DEFAULT_SHADER_STICKER_SETTINGS.fit,
      aspect: DEFAULT_SHADER_STICKER_SETTINGS.aspect,
      mapping: DEFAULT_SHADER_STICKER_SETTINGS.mapping,
      gravity: DEFAULT_SHADER_STICKER_SETTINGS.gravity,
      gravityMixed: DEFAULT_SHADER_STICKER_SETTINGS.gravityMixed,
      gravityTilt: DEFAULT_SHADER_STICKER_SETTINGS.gravityTilt,
    });

    if (nextCompileKey === activeCompileKey && runner && activeParsed) {
      activeSource = shader;
      activeSettings = nextSettings;
      cubeBridge?.setGravityTilt(nextSettings.gravityTilt);
      runner.setMapping(nextSettings.mapping);
      runner.setGravity(nextSettings.gravity, nextSettings.gravityMixed);
      syncRunnerFaceConfig(scene);
      if (runner.status.ok) runner.renderFrame(0, false);
      notifyStatus();
      notifySnapshot();
      paintOverlayOrHost();
      return;
    }

    activeSource = shader;
    activeCompileKey = nextCompileKey;
    activeSettings = nextSettings;
    cubeBridge?.setGravityTilt(nextSettings.gravityTilt);
    const parsed = parseShaderSticker(shader);
    activeParsed = parsed;
    if (!parsed.usesInteraction && focusedKey !== null) clearFocus();

    const seq = ++loadSeq;
    void loadShaderRunner().then(({ ShaderStickerRunner: RunnerCtor }) => {
      if (seq !== loadSeq || activeSource !== shader) return;
      if (!runner) {
        runner = new RunnerCtor({
          enableFaceAtlas: true,
          onFrame: () => {
            notifySnapshot();
            paintOverlayOrHost();
          },
          getCubeState: cubeBridge
            ? () => {
              cubeBridge.decayVelocity();
              return cubeBridge.state;
            }
            : undefined,
        });
      }
      runner.loadParsed(parsed);
      syncRunnerFaceConfig(lastScene ?? getScene());
      if (runner.status.ok) runner.renderFrame(0, false);
      runner.start();
      notifyStatus();
      paintOverlayOrHost();
    });
  };

  // ---- Coordinate mapping for click-to-focus shader interaction ----

  const findFocusedDraw = (scene: HtmlStickerScene): HtmlStickerDraw | null => {
    if (!focusedKey) return null;
    for (let i = 0; i < scene.draws.length; i++) {
      const d = scene.draws[i];
      if (!d.isBack && `${d.pieceIndex}:${d.faceIndex}` === focusedKey) return d;
    }
    return null;
  };

  const mapClientToShaderCoords = (
    draw: HtmlStickerDraw,
    scene: HtmlStickerScene,
    rect: DOMRect,
    clientX: number,
    clientY: number,
  ): { x: number; y: number; inFace: boolean; inShader: boolean } | null => {
    if (!runner || !rect.width || !rect.height) return null;
    const cssX = (clientX - rect.left) * (scene.viewW / rect.width);
    const cssY = (clientY - rect.top) * (scene.viewH / rect.height);
    const det = draw.a * draw.d - draw.b * draw.c;
    if (Math.abs(det) < 1e-6) return null;
    const rx = cssX - scene.originX - draw.e;
    const ry = cssY - scene.originY - draw.f;
    const u240 = (draw.d * rx - draw.c * ry) / det;
    const v240 = (-draw.b * rx + draw.a * ry) / det;
    const inFace = u240 >= 0 && u240 <= STICKER_TEX_SIZE && v240 >= 0 && v240 <= STICKER_TEX_SIZE;

    const st = runner.status;
    const tileW = st.width;
    const tileH = st.height;
    let normX: number;
    let normY: number;
    if (!st.faceAtlas && activeSettings.mapping === 'cube') {
      const s = draw.shell >= 0 && draw.shell < 6 ? draw.shell : 2;
      const [col, row] = WHOLE_CUBE_WRAP_TILE[s];
      normX = (col + u240 / STICKER_TEX_SIZE) / 3;
      normY = (row + v240 / STICKER_TEX_SIZE) / 2;
    } else {
      const blitRect = computeShaderBlitRect(tileW, tileH, activeSettings.aspect, STICKER_TEX_SIZE);
      normX = (u240 - blitRect.x) / blitRect.w;
      normY = (v240 - blitRect.y) / blitRect.h;
    }
    const inShader = inFace && normX >= 0 && normX <= 1 && normY >= 0 && normY <= 1;

    // Shadertoy origin is bottom-left (`y` flipped).
    const sx = normX * tileW;
    const sy = (1 - normY) * tileH;
    return { x: sx, y: sy, inFace, inShader };
  };

  const isUiTarget = (target: EventTarget | null): boolean =>
    target instanceof Element && Boolean(target.closest(UI_IGNORE_SELECTOR));

  const findClosestFocusedDraw = (
    scene: HtmlStickerScene,
    fDraw: HtmlStickerDraw,
    rect: DOMRect,
    clientX: number,
    clientY: number,
  ): HtmlStickerDraw => {
    // Prefer the exact sticker directly under the cursor on the focused face so
    // its local affine projection has zero perspective drift; otherwise use the
    // nearest sticker on that face (e.g. when crossing a black seam gap).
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

  const onWindowPointerDown = (event: PointerEvent): void => {
    if (!activeSource || !activeParsed?.usesInteraction || !runner) return;
    if (event.button !== 0) return;

    const targetEl = event.target instanceof Element ? event.target : null;
    if (isUiTarget(targetEl)) return;

    const scene = lastScene ?? getScene();
    if (!scene.shader) return;
    const stageEl = getStageElement();
    const rect = stageEl.getBoundingClientRect();

    if (focusedKey !== null) {
      const fDraw = findFocusedDraw(scene);
      if (fDraw) {
        const hit = hitTestStickerScene(scene, rect, event.clientX, event.clientY);
        const onFocusedFace = hit ? isSameStickerFace(hit, fDraw) : false;
        const refDraw = onFocusedFace && hit ? hit : findClosestFocusedDraw(scene, fDraw, rect, event.clientX, event.clientY);
        const mapped = mapClientToShaderCoords(refDraw, scene, rect, event.clientX, event.clientY);
        // Only stay inside the focused face if the user clicked on it (or on a seam inside its UV bounds,
        // NOT on a different cube face).
        if (mapped && (onFocusedFace || (!hit && mapped.inFace))) {
          event.preventDefault();
          event.stopImmediatePropagation();
          activeDragPointerId = event.pointerId;
          runner.setPointerDown(mapped.x, mapped.y);
          return;
        }
      }
      // Clicked outside the focused face -> unfocus immediately and let cube handle the drag/click.
      clearFocus();
      return;
    }

    // Unfocused: record candidate tap on a visible sticker (never blocking drags/twists).
    const hit = hitTestStickerScene(scene, rect, event.clientX, event.clientY);
    if (hit) {
      pendingTap = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        key: `${hit.pieceIndex}:${hit.faceIndex}`,
      };
    } else {
      pendingTap = null;
    }
  };

  const onWindowPointerMove = (event: PointerEvent): void => {
    if (activeDragPointerId === event.pointerId && focusedKey !== null && runner) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const scene = lastScene ?? getScene();
      const fDraw = findFocusedDraw(scene);
      if (fDraw) {
        const rect = getStageElement().getBoundingClientRect();
        const refDraw = findClosestFocusedDraw(scene, fDraw, rect, event.clientX, event.clientY);
        const mapped = mapClientToShaderCoords(refDraw, scene, rect, event.clientX, event.clientY);
        if (mapped) runner.setPointerMove(mapped.x, mapped.y);
      }
      return;
    }
    if (pendingTap && pendingTap.pointerId === event.pointerId) {
      if (Math.hypot(event.clientX - pendingTap.x, event.clientY - pendingTap.y) > TAP_SLOP_PX) {
        pendingTap = null;
      }
    }
  };

  const onWindowPointerUp = (event: PointerEvent): void => {
    if (activeDragPointerId === event.pointerId && runner) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const scene = lastScene ?? getScene();
      const fDraw = findFocusedDraw(scene);
      if (fDraw) {
        const rect = getStageElement().getBoundingClientRect();
        const refDraw = findClosestFocusedDraw(scene, fDraw, rect, event.clientX, event.clientY);
        const mapped = mapClientToShaderCoords(refDraw, scene, rect, event.clientX, event.clientY);
        if (mapped) runner.setPointerUp(mapped.x, mapped.y);
        else runner.setPointerUp();
      } else {
        runner.setPointerUp();
      }
      activeDragPointerId = null;
      return;
    }

    if (pendingTap && pendingTap.pointerId === event.pointerId) {
      const tap = pendingTap;
      pendingTap = null;
      if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) <= TAP_SLOP_PX && activeParsed?.usesInteraction) {
        // Focus this shader face on clean tap (without stealing drags/twists).
        focusedKey = tap.key;
        notifyFocus();
      }
    }
  };

  const onWindowPointerCancel = (event: PointerEvent): void => {
    if (activeDragPointerId === event.pointerId) {
      activeDragPointerId = null;
      runner?.setPointerUp();
    }
    if (pendingTap?.pointerId === event.pointerId) pendingTap = null;
  };

  const shouldForwardKey = (event: KeyboardEvent): boolean => {
    if (focusedKey === null || !runner || !activeParsed?.usesInteraction) return false;
    // Let browser Cmd/Meta shortcuts (Cmd+R, Cmd+L, Cmd+W, DevTools) work normally.
    if (event.metaKey) return false;
    const active = document.activeElement;
    if (active instanceof Element && active.closest(TEXT_INPUT_SELECTOR)) return false;
    return true;
  };

  const onWindowKeyDown = (event: KeyboardEvent): void => {
    if (!shouldForwardKey(event) || !runner) return;
    runner.onKeyDown(event.keyCode, event.repeat);
    event.stopImmediatePropagation();
    // Prevent browser/cube defaults for shader editor keys (Space, Tab, Backspace, Delete, Arrows, Ctrl+Z, Alt+*, etc.).
    if (
      event.ctrlKey
      || event.altKey
      || event.key === ' '
      || event.key === 'Tab'
      || event.key === 'Backspace'
      || event.key === 'Delete'
      || event.key === 'Home'
      || event.key.startsWith('Arrow')
    ) {
      event.preventDefault();
    }
  };

  const onWindowKeyUp = (event: KeyboardEvent): void => {
    if (!shouldForwardKey(event) || !runner) return;
    runner.onKeyUp(event.keyCode);
    event.stopImmediatePropagation();
  };

  const onWindowBlur = (): void => {
    runner?.releaseAllKeys();
    activeDragPointerId = null;
    pendingTap = null;
  };

  window.addEventListener('pointerdown', onWindowPointerDown, { capture: true });
  window.addEventListener('pointermove', onWindowPointerMove, { capture: true });
  window.addEventListener('pointerup', onWindowPointerUp, { capture: true });
  window.addEventListener('pointercancel', onWindowPointerCancel, { capture: true });
  window.addEventListener('keydown', onWindowKeyDown, { capture: true });
  window.addEventListener('keyup', onWindowKeyUp, { capture: true });
  window.addEventListener('blur', onWindowBlur);

  return {
    syncScene,
    getOverlaySource(): ShaderOverlaySource | null {
      if (!activeSource || !runner || !runner.status.ok) return null;
      const st = runner.status;
      return {
        canvas: runner.canvas,
        aspect: activeSettings.aspect,
        focusedKey,
        faceAtlas: st.faceAtlas,
        mapping: activeSettings.mapping,
        tileW: st.atlasTileW,
        tileH: st.atlasTileH,
        atlasCols: st.atlasCols,
        slotByDraw: activeSlotByDraw,
      };
    },
    getSnapshotCanvas(): HTMLCanvasElement | null {
      return activeSource && runner && runner.status.ok ? runner.canvas : null;
    },
    getSnapshotInfo(): ShaderSnapshotInfo | null {
      if (!activeSource || !runner || !runner.status.ok) return null;
      const st = runner.status;
      return {
        canvas: runner.canvas,
        faceAtlas: st.faceAtlas,
        mapping: activeSettings.mapping,
        tileW: st.atlasTileW,
        tileH: st.atlasTileH,
        atlasCols: st.atlasCols,
      };
    },
    onSnapshot(listener: () => void): () => void {
      snapshotListeners.add(listener);
      if (lastScene) syncRunnerFaceConfig(lastScene);
      return () => {
        snapshotListeners.delete(listener);
        if (lastScene) syncRunnerFaceConfig(lastScene);
      };
    },
    isFocused(): boolean {
      return focusedKey !== null;
    },
    isInteractiveActive(): boolean {
      return Boolean(activeSource && activeParsed?.usesInteraction);
    },
    clearFocus,
    onFocusChange(listener: (focused: boolean) => void): () => void {
      focusListeners.add(listener);
      return () => { focusListeners.delete(listener); };
    },
    getStatus(): ShaderRunnerStatus | null {
      return runner?.status ?? null;
    },
    onStatusChange(listener: (status: ShaderRunnerStatus | null) => void): () => void {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    dispose(): void {
      window.removeEventListener('pointerdown', onWindowPointerDown, { capture: true });
      window.removeEventListener('pointermove', onWindowPointerMove, { capture: true });
      window.removeEventListener('pointerup', onWindowPointerUp, { capture: true });
      window.removeEventListener('pointercancel', onWindowPointerCancel, { capture: true });
      window.removeEventListener('keydown', onWindowKeyDown, { capture: true });
      window.removeEventListener('keyup', onWindowKeyUp, { capture: true });
      window.removeEventListener('blur', onWindowBlur);
      teardownRunner();
    },
  };
}
