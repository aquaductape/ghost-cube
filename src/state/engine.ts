// Single-instance bridge to the imperative 60fps 3D Ghost Cube engine.
// Created once on first access and attached to `#cube` and `#story` in index.html
// so Solid HMR reloads of UI components never duplicate or reset the 3D puzzle.

import { CSS_COLOR_SUPPORT } from '../textures/color';
import { loadConsoleBundle, watchDevToolsOpen, welcome } from '../console/console-loader';
import type { ColorCommand, ColorConsoleApi } from '../console/color-console';
import { ORBIT_MODES, PICK_MODES, attachControls } from '../controls';
import type { ControlSettings, OrbitMode, PickMode } from '../controls';
import { GhostCube, parseCubeSize } from '../cube';
import type { CubeSize } from '../cube';
import { attachHtmlInCanvas } from '../html-in-canvas';
import type { HtmlInCanvasController, HtmlInCanvasMode, HtmlInCanvasStatus } from '../html-in-canvas';
import { attachShaderStickerHost } from '../shader-sticker-host';
import type { ShaderStickerHost } from '../shader-sticker-host';
import { createStickerCubeBridge } from '../textures/sticker-cube-api';
import type { StickerCubeBridge } from '../textures/sticker-cube-api';
import { Story } from '../sequences/story';

const SIZE_BOOT_CAP_MS = 1500;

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
  readonly cubeBridge: StickerCubeBridge;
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
  const cube = new GhostCube(svg, sharedCustomSize ? { opening: false } : undefined);
  const cubeBridge = createStickerCubeBridge(cube);
  let shaderHostRef: ShaderStickerHost | null = null;
  const htmlInCanvas = attachHtmlInCanvas(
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
    cubeBridge,
  );
  const shaderHost = attachShaderStickerHost(
    svg,
    () => cube.renderer.htmlStickerScene,
    () => htmlInCanvas.requestPaint(),
    () => htmlInCanvas.status().active,
    cubeBridge,
  );
  shaderHostRef = shaderHost;
  cube.renderer.onSurfaceChange = (metallic) => htmlInCanvas.syncMetallic(metallic);
  cube.renderer.onRender = () => {
    cubeBridge.sample();
    shaderHost.syncScene();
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
    const res = htmlInCanvas.setMode(mode);
    shaderHost.syncScene();
    return res;
  };
  consoleCube.setShader = (enabled: boolean) => htmlInCanvas.setShader(enabled);
  consoleCube.setMetallicShader = (enabled: boolean) => htmlInCanvas.setShader(enabled);
  consoleCube.setRoundedBevels = (enabled: boolean) => htmlInCanvas.setRoundedBevels(enabled);

  // Plain value assignment keeps Chrome DevTools `throwOnSideEffect` autocomplete
  // working immediately for `cube.`, `cube.front.`, and `cube.colors.` even before
  // the lazy console bundle has loaded.
  window.cube = consoleCube;
  watchDevToolsOpen(() => {
    void loadConsoleBundle();
  });
  welcome();

  const engine: GhostEngine = { svg, cube, consoleCube, htmlInCanvas, shaderHost, cubeBridge, input, story };
  window.__ghostEngine = engine;
  return engine;
}
