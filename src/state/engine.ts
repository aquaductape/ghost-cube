// Single-instance bridge to the imperative 60fps 3D Ghost Cube engine.
// Created once on first access and attached to `#cube` and `#story` in index.html
// so Solid HMR reloads of UI components never duplicate or reset the 3D puzzle.

import { CSS_COLOR_SUPPORT } from '../color';
import { welcome } from '../console';
import type { ColorCommand, ColorConsoleApi } from '../color-console';
import { ORBIT_MODES, PICK_MODES, attachControls } from '../controls';
import type { ControlSettings, OrbitMode, PickMode } from '../controls';
import { GhostCube } from '../cube';
import { Story } from '../story';

export type ConsoleCube = GhostCube & {
  color: ColorCommand;
  colors: ColorConsoleApi;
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
  const cube = new GhostCube(svg);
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

  window.cube = cube as ConsoleCube;
  welcome();

  const engine: GhostEngine = { svg, cube, input, story };
  window.__ghostEngine = engine;
  return engine;
}
