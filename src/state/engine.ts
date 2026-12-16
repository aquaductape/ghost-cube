// Single-instance bridge to the imperative 60fps 3D Ghost Cube engine.
// Created once on first access and attached to `#cube` and `#story` in index.html
// so Solid HMR reloads of UI components never duplicate or reset the 3D puzzle.

import { CSS_COLOR_SUPPORT } from '../textures/color';
import { loadConsoleBundle, watchDevToolsOpen, welcome } from '../console/console-loader';
import type { ColorCommand, ColorConsoleApi } from '../console/color-console';
import { ORBIT_MODES, PICK_MODES, attachControls } from '../controls';
import type { ControlSettings, OrbitMode, PickMode } from '../controls';
import {
  GhostCube,
  RESET_FLOOR_RATIO_MAX,
  RESET_FLOOR_RATIO_MIN,
  RESET_RAMP_MAX,
  RESET_RAMP_MIN,
  RESET_STEADY_MAX,
  RESET_STEADY_MIN,
  TURN_SPEED_MAX,
  TURN_SPEED_MIN,
  parseCubeSize,
} from '../cube';
import type { CubeSize } from '../cube';
import { createLazyHtmlInCanvas, isHtmlInCanvasSupported } from '../textures/html-in-canvas-loader';
import type { HtmlInCanvasController, HtmlInCanvasMode, HtmlInCanvasStatus } from '../textures/html-in-canvas-loader';
import { createLazyShaderStickerHost } from '../textures/shader-sticker-loader';
import type { ShaderStickerHost } from '../textures/shader-sticker-loader';
import { createLazyLiveTabStickerHost, parseCastUrlHash } from '../live-tab/live-tab-loader';
import type { LiveTabStickerHost } from '../live-tab/live-tab-loader';
import type { StickerCubeBridge } from '../textures/sticker-cube-api';
import { Story } from '../sequences/story';
import {
  htmlInCanvasEnabled,
  roundedBevels as roundedBevelsPref,
  setHtmlInCanvasPref,
  setRoundedBevelsPref,
} from './app-settings';

const SIZE_BOOT_CAP_MS = 1500;
const HIC_BOOT_CAP_MS = 1200;

export function requestedUrlSize(): CubeSize | null {
  return parseCubeSize(new URLSearchParams(location.search).get('size'));
}

export type ConsoleCube = GhostCube & {
  color: ColorCommand;
  colors: ColorConsoleApi;
  readonly htmlInCanvas: HtmlInCanvasStatus;
  setHtmlInCanvas(mode: HtmlInCanvasMode): HtmlInCanvasStatus;
  setShader(enabled: boolean): HtmlInCanvasStatus;
  setMetallicShader(enabled: boolean): HtmlInCanvasStatus;
  setRoundedBevels(enabled: boolean): HtmlInCanvasStatus;
};

declare global {
  interface Window {
    cube: ConsoleCube;
    __ghostEngine?: GhostEngine;
  }
}

export interface GhostEngine {
  readonly svg: SVGSVGElement;
  readonly cube: GhostCube;
  readonly consoleCube: ConsoleCube;
  readonly htmlInCanvas: HtmlInCanvasController;
  readonly shaderHost: ShaderStickerHost;
  readonly liveTabHost: LiveTabStickerHost;
  readonly cubeBridge: StickerCubeBridge | null;
  readonly loadCubeBridge: () => Promise<StickerCubeBridge>;
  readonly input: ControlSettings;
  readonly story: Story;
}

function requireEl<T extends Element = HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing element: ${selector}`);
  return node;
}

export function getOrCreateEngine(): GhostEngine {
  if (window.__ghostEngine) return window.__ghostEngine;

  // Check browser CSS colour support on load so cube shading, swatches, and
  // UI tokens generate automatic fallbacks when oklch() or light-dark() are absent.
  document.documentElement.dataset.colorMode = CSS_COLOR_SUPPORT.cubeMode;
  if (!CSS_COLOR_SUPPORT.lightDark) {
    document.documentElement.dataset.noLightDark = 'true';
  }

  const svg = requireEl<SVGSVGElement>('#cube');
  const sharedSize = requestedUrlSize();
  const sharedCustomSize = sharedSize !== null && sharedSize !== '3x3';
  const hasCastHash = parseCastUrlHash(location.hash) !== null;
  const cube = new GhostCube(svg, (sharedCustomSize || hasCastHash) ? { opening: false } : undefined);
  let cubeBridge: StickerCubeBridge | null = null;
  let cubeBridgePromise: Promise<StickerCubeBridge> | null = null;
  const loadCubeBridge = (): Promise<StickerCubeBridge> => {
    if (cubeBridge) return Promise.resolve(cubeBridge);
    if (!cubeBridgePromise) {
      cubeBridgePromise = import('../textures/sticker-cube-api')
        .then((mod) => {
          if (!cubeBridge) {
            cubeBridge = mod.createStickerCubeBridge(cube);
            cubeBridge.sample();
          }
          return cubeBridge;
        })
        .catch((err) => {
          cubeBridgePromise = null;
          throw err;
        });
    }
    return cubeBridgePromise;
  };
  let shaderHostRef: ShaderStickerHost | null = null;
  let liveTabHostRef: LiveTabStickerHost | null = null;
  const initialHicMode: HtmlInCanvasMode = htmlInCanvasEnabled() ? 'always' : 'off';
  const initialRoundedBevels = roundedBevelsPref();
  let hicCapTimer: number | undefined;
  const holdHicBoot = isHtmlInCanvasSupported() && initialHicMode !== 'off';
  const releaseHicBoot = (): void => {
    if (hicCapTimer !== undefined) {
      clearTimeout(hicCapTimer);
      hicCapTimer = undefined;
    }
    if (holdHicBoot) cube.setBootHold(false, 'hic');
    shaderHostRef?.syncScene();
    liveTabHostRef?.syncScene();
  };
  if (holdHicBoot) {
    cube.setBootHold(true, 'hic');
    hicCapTimer = window.setTimeout(releaseHicBoot, HIC_BOOT_CAP_MS);
  }
  const htmlInCanvas = createLazyHtmlInCanvas(
    svg,
    () => cube.renderer.resize(),
    () => cube.view,
    (env) => {
      cube.renderer.setMetallicEnv(env);
      cube.redraw();
    },
    (enabled) => {
      cube.renderer.setRoundedBevels(enabled);
      cube.redraw();
    },
    () => cube.renderer.shadowScene,
    () => cube.renderer.htmlStickerScene,
    () => shaderHostRef?.getOverlaySource() ?? null,
    loadCubeBridge,
    () => liveTabHostRef?.getOverlaySource() ?? null,
    releaseHicBoot,
    initialHicMode,
    initialRoundedBevels,
  );
  const shaderHost = createLazyShaderStickerHost(
    svg,
    () => cube.renderer.htmlStickerScene,
    () => htmlInCanvas.requestPaint(),
    () => htmlInCanvas.status().active,
    loadCubeBridge,
  );
  shaderHostRef = shaderHost;
  const liveTabHost = createLazyLiveTabStickerHost(
    svg,
    () => cube.renderer.htmlStickerScene,
    () => htmlInCanvas.requestPaint(),
    () => htmlInCanvas.status().active,
    (active, fit) => {
      cube.renderer.setLiveTabOverlay(active, fit);
      cube.redraw();
    },
    loadCubeBridge,
  );
  liveTabHostRef = liveTabHost;
  cube.renderer.onSurfaceChange = (metallic) => htmlInCanvas.syncMetallic(metallic);
  cube.renderer.onRender = () => {
    cubeBridge?.sample();
    shaderHost.syncScene();
    liveTabHost.syncScene();
    htmlInCanvas.requestPaint();
  };
  htmlInCanvas.syncMetallic(cube.renderer.isPlated);
  if (sharedCustomSize) {
    cube.setBootHold(true, 'size');
    let capTimer: number | undefined;
    const cap = new Promise<void>((resolve) => {
      capTimer = window.setTimeout(resolve, SIZE_BOOT_CAP_MS);
    });
    void Promise.race([cube.setSize(sharedSize), cap]).finally(() => {
      clearTimeout(capTimer);
      cube.setBootHold(false, 'size');
    });
  }
  const initialControls: Partial<ControlSettings> = {};
  if (import.meta.env.DEV) {
    try {
      const savedOrbit = localStorage.getItem('ghost-cube-dev-orbit');
      if (savedOrbit && savedOrbit in ORBIT_MODES) initialControls.orbitMode = savedOrbit as OrbitMode;
      const savedPick = localStorage.getItem('ghost-cube-dev-pick');
      if (savedPick && savedPick in PICK_MODES) initialControls.pickMode = savedPick as PickMode;
      const readDevNum = (key: string, min: number, max: number, step: number): number | null => {
        const raw = localStorage.getItem(key);
        if (raw === null || raw === '') return null;
        const n = Number(raw);
        if (!Number.isFinite(n)) return null;
        const clamped = Math.min(max, Math.max(min, n));
        return Math.round(clamped / step) * step;
      };
      const savedShuffleSpeed = readDevNum('ghost-cube-dev-shuffle-speed', TURN_SPEED_MIN, TURN_SPEED_MAX, 1);
      if (savedShuffleSpeed !== null) cube.shuffleSpeed = savedShuffleSpeed;
      const savedResetSpeed = readDevNum('ghost-cube-dev-reset-start-speed', TURN_SPEED_MIN, TURN_SPEED_MAX, 1);
      if (savedResetSpeed !== null) cube.resetStartSpeed = savedResetSpeed;
      const savedResetSteady = readDevNum('ghost-cube-dev-reset-steady', RESET_STEADY_MIN, RESET_STEADY_MAX, 1);
      if (savedResetSteady !== null) cube.resetSteady = savedResetSteady;
      const savedResetRamp = readDevNum('ghost-cube-dev-reset-ramp', RESET_RAMP_MIN, RESET_RAMP_MAX, 0.01);
      if (savedResetRamp !== null) cube.resetRamp = Math.round(savedResetRamp * 100) / 100;
      const savedResetFloor = readDevNum('ghost-cube-dev-reset-floor', RESET_FLOOR_RATIO_MIN, RESET_FLOOR_RATIO_MAX, 0.01);
      if (savedResetFloor !== null) cube.resetFloorRatio = Math.round(savedResetFloor * 100) / 100;
    } catch { /* storage unavailable */ }
  }
  const input = attachControls(cube, svg, initialControls);
  const story = new Story(cube, {
    root: requireEl<HTMLElement>('#story'),
    left: requireEl<HTMLElement>('#story .left'),
    right: requireEl<HTMLElement>('#story .right'),
  });

  const consoleCube = cube as ConsoleCube;
  Object.defineProperty(consoleCube, 'htmlInCanvas', {
    get: () => htmlInCanvas.status(),
    enumerable: true,
    configurable: true,
  });
  consoleCube.setHtmlInCanvas = (mode: HtmlInCanvasMode) => {
    setHtmlInCanvasPref(mode !== 'off');
    const res = htmlInCanvas.setMode(mode);
    shaderHost.syncScene();
    liveTabHost.syncScene();
    return res;
  };
  consoleCube.setShader = (enabled: boolean) => htmlInCanvas.setShader(enabled);
  consoleCube.setMetallicShader = (enabled: boolean) => htmlInCanvas.setShader(enabled);
  consoleCube.setRoundedBevels = (enabled: boolean) => {
    setRoundedBevelsPref(enabled);
    return htmlInCanvas.setRoundedBevels(enabled);
  };

  // Plain value assignment keeps Chrome DevTools `throwOnSideEffect` autocomplete
  // working immediately for `cube.`, `cube.front.`, and `cube.colors.` even before
  // the lazy console bundle has loaded.
  window.cube = consoleCube;
  watchDevToolsOpen(() => {
    void loadConsoleBundle();
  });
  welcome();

  const engine: GhostEngine = {
    svg,
    cube,
    consoleCube,
    htmlInCanvas,
    shaderHost,
    liveTabHost,
    get cubeBridge() { return cubeBridge; },
    loadCubeBridge,
    input,
    story,
  };
  window.__ghostEngine = engine;
  return engine;
}
