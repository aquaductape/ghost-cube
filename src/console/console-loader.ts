// Tiny always-loaded DevTools console bootstrap.
// Keeps the styled welcome banner, Cuber's `'rdRD'.multiply(6)` helper, and
// side-effect-free plain-object shims (so Chrome DevTools `throwOnSideEffect`
// autocomplete works at every level: `cube.`, `cube.front.`, `cube.front.northEast.`,
// `cube.colors.`) in the main bundle, while deferring the full ASCII inspector
// (`./console`, `./ascii`) and colour console API (`./color-console`) into one
// lazy chunk loaded when DevTools opens or any console API method is invoked.

import type { InspectableCube, SliceName, SliceView, CubeletView } from './console';
import type { ColorCommand, ColorConsoleApi, ColorConsoleBridge } from './color-console';
import { BUILTIN_CUSTOM_BASES, THEMES, encodeCustomTheme } from '../renderer';
import type { Piece } from '../puzzles/puzzle';

declare global {
  interface String {
    multiply(count: number): string;
  }
}

// Non-enumerable Cuber convenience so `'rdRD'.multiply(6)` always works synchronously.
if (!('multiply' in String.prototype)) {
  Object.defineProperty(String.prototype, 'multiply', {
    value(this: string, count: number): string {
      return this.repeat(Math.max(0, Math.floor(count)));
    },
    configurable: true,
    writable: true,
  });
}

export type ConsoleBundle = typeof import('./console-bundle');

let cached: ConsoleBundle | null = null;
let loading: Promise<ConsoleBundle> | null = null;
const loadedCallbacks: ((bundle: ConsoleBundle) => void)[] = [];

export function getConsoleBundle(): ConsoleBundle | null {
  return cached;
}

export function onConsoleBundleLoaded(cb: (bundle: ConsoleBundle) => void): () => void {
  if (cached) {
    cb(cached);
    return () => {};
  }
  loadedCallbacks.push(cb);
  return () => {
    const idx = loadedCallbacks.indexOf(cb);
    if (idx >= 0) loadedCallbacks.splice(idx, 1);
  };
}

export function loadConsoleBundle(): Promise<ConsoleBundle> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./console-bundle')
      .then((mod) => {
        cached = mod;
        const cbs = loadedCallbacks.splice(0, loadedCallbacks.length);
        for (const cb of cbs) cb(mod);
        return mod;
      })
      .catch((err) => {
        loading = null;
        throw err;
      });
  }
  return loading;
}

// Styled DevTools welcome banner kept in the main bundle (zero dependency on `./ascii`).
export function welcome(): void {
  console.log(
    [
      '',
      '  %cGHOST CUBE',
      '  %cSolved by shape alone — scriptable here:',
      '%c',
      "    cube.twist( 'rdRD'.multiply( 6 ))",
      '    cube.inspect()  cube.front.inspect()',
      '    cube.front.northEast.inspect()',
      '    cube.shuffle()  cube.shift()',
      '    cube.rewind()   cube.toggleLogo()',
      '    cube.color(...) cube.colors.inspect()',
      '    cube.celebrate()  cube.playOpening()',
      "    cube.setSize('2x2x3' | '3x3x2' | '4x4' | '5x5' | ...)  cube.share()",
      '',
      '  %c────────────────────────────────────────',
      '  %cInspired by Cuber · https://iamthecu.be/',
      '  %cby Stewart Smith and Mark Lundin',
      '',
    ].join('\n'),
    'font-weight:700;letter-spacing:0.14em;',
    'opacity:0.75;',
    '',
    'opacity:0.35;',
    'opacity:0.8;',
    'opacity:0.8;',
  );
}

// Detect DevTools being open (docked at load or resized open) or opened via keyboard
// shortcut (docked or undocked), and kick off the lazy console bundle once with zero
// polling timers or console noise. Tears down all listeners the moment it fires.
export function watchDevToolsOpen(onDetect: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  let fired = false;

  const trigger = (): void => {
    if (fired) return;
    fired = true;
    cleanup();
    onDetect();
  };

  const isDockedOpen = (): boolean => {
    const dw = Math.abs(window.outerWidth - window.innerWidth);
    const dh = Math.abs(window.outerHeight - window.innerHeight);
    return dw > 160 || dh > 200;
  };

  const onResize = (): void => {
    if (isDockedOpen()) trigger();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    const key = e.key.toLowerCase();
    const isDevShortcut = e.key === 'F12'
      || ((e.metaKey && e.altKey) && (key === 'i' || key === 'j' || key === 'c'))
      || ((e.ctrlKey && e.shiftKey) && (key === 'i' || key === 'j' || key === 'c'));
    if (isDevShortcut) trigger();
  };

  const cleanup = (): void => {
    window.removeEventListener('resize', onResize);
    window.removeEventListener('keydown', onKeyDown, true);
  };

  if (isDockedOpen()) {
    trigger();
    return () => {};
  }

  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
  const unsub = onConsoleBundleLoaded(() => {
    fired = true;
    cleanup();
  });
  return () => {
    cleanup();
    unsub();
  };
}

// Canonical slice definitions matching `SliceView.twist()` so tiny slice twists
// work synchronously even before `console-bundle` finishes loading.
const SLICE_TWIST: Record<SliceName, { axis: number; layer: -1 | 0 | 1; sign: 1 | -1; notation: string }> = {
  front: { axis: 1, layer: 1, sign: 1, notation: 'F' },
  back: { axis: 1, layer: 1, sign: -1, notation: 'B' },
  right: { axis: 0, layer: 1, sign: 1, notation: 'R' },
  left: { axis: 0, layer: 1, sign: -1, notation: 'L' },
  up: { axis: 2, layer: 1, sign: -1, notation: 'U' },
  down: { axis: 2, layer: 1, sign: 1, notation: 'D' },
  standing: { axis: 1, layer: 0, sign: 1, notation: 'S' },
  middle: { axis: 0, layer: 0, sign: -1, notation: 'M' },
  equator: { axis: 2, layer: 0, sign: 1, notation: 'E' },
};

const SLICE_NAMES: readonly SliceName[] = [
  'front', 'up', 'right', 'down', 'left', 'back',
  'standing', 'middle', 'equator',
];

const COMPASS_SLOTS = [
  'northWest', 'north', 'northEast',
  'west', 'origin', 'center', 'east',
  'southWest', 'south', 'southEast',
] as const;

type CompassSlot = (typeof COMPASS_SLOTS)[number];

class LazyCubeletSlot {
  readonly #cube: InspectableCube;
  readonly #slice: SliceName;
  readonly #slot: CompassSlot;

  constructor(cube: InspectableCube, slice: SliceName, slot: CompassSlot) {
    this.#cube = cube;
    this.#slice = slice;
    this.#slot = slot;
  }

  inspect(): void | Promise<void> {
    if (cached) {
      new cached.SliceView(this.#cube, this.#slice)[this.#slot]?.inspect();
      return;
    }
    return loadConsoleBundle().then((b) => new b.SliceView(this.#cube, this.#slice)[this.#slot]?.inspect());
  }
}

class LazySliceView {
  readonly #cube: InspectableCube;
  readonly name: SliceName;
  readonly northWest: LazyCubeletSlot;
  readonly north: LazyCubeletSlot;
  readonly northEast: LazyCubeletSlot;
  readonly west: LazyCubeletSlot;
  readonly origin: LazyCubeletSlot;
  readonly center: LazyCubeletSlot;
  readonly east: LazyCubeletSlot;
  readonly southWest: LazyCubeletSlot;
  readonly south: LazyCubeletSlot;
  readonly southEast: LazyCubeletSlot;

  constructor(cube: InspectableCube, name: SliceName) {
    this.#cube = cube;
    this.name = name;
    this.northWest = new LazyCubeletSlot(cube, name, 'northWest');
    this.north = new LazyCubeletSlot(cube, name, 'north');
    this.northEast = new LazyCubeletSlot(cube, name, 'northEast');
    this.west = new LazyCubeletSlot(cube, name, 'west');
    this.origin = new LazyCubeletSlot(cube, name, 'origin');
    this.center = new LazyCubeletSlot(cube, name, 'center');
    this.east = new LazyCubeletSlot(cube, name, 'east');
    this.southWest = new LazyCubeletSlot(cube, name, 'southWest');
    this.south = new LazyCubeletSlot(cube, name, 'south');
    this.southEast = new LazyCubeletSlot(cube, name, 'southEast');
  }

  twist(suffix = ''): this {
    const s = SLICE_TWIST[this.name];
    const turns = suffix === '2' ? 2 : suffix === "'" || suffix === '’' ? -1 : 1;
    if (this.#cube.twistSlice) {
      const layer = s.layer * s.sign * this.#cube.puzzle.radii[s.axis];
      const dir = s.layer ? -s.sign : this.name === 'standing' ? -s.sign : s.sign;
      this.#cube.twistSlice(s.axis, layer, dir * turns);
    } else {
      this.#cube.twist(s.notation + suffix);
    }
    return this;
  }

  inspect(): void | Promise<void> {
    if (cached) {
      new cached.SliceView(this.#cube, this.name).inspect();
      return;
    }
    return loadConsoleBundle().then((b) => new b.SliceView(this.#cube, this.name).inspect());
  }

  showing(): ReturnType<SliceView['showing']> | Promise<ReturnType<SliceView['showing']>> {
    if (cached) return new cached.SliceView(this.#cube, this.name).showing();
    return loadConsoleBundle().then((b) => new b.SliceView(this.#cube, this.name).showing());
  }

  picture(scale: number, labelled = false): ReturnType<SliceView['picture']> | Promise<ReturnType<SliceView['picture']>> {
    if (cached) return new cached.SliceView(this.#cube, this.name).picture(scale, labelled);
    return loadConsoleBundle().then((b) => new b.SliceView(this.#cube, this.name).picture(scale, labelled));
  }

  get cubelets(): CubeletView[] {
    if (cached) return new cached.SliceView(this.#cube, this.name).cubelets;
    void loadConsoleBundle();
    return [];
  }
  get corners(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'corner'); }
  get edges(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'edge'); }
  get centers(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'center'); }
}

// Plain side-effect-free slice shim (allows Chrome DevTools `throwOnSideEffect`
// autocomplete on `cube.front.` and `cube.front.northEast.` before load), then
// automatically upgrades all 9 slice properties to real `SliceView`s once loaded.
export function createSliceShim(cube: InspectableCube, name: SliceName): SliceView {
  if (cached) return new cached.SliceView(cube, name);
  return new LazySliceView(cube, name) as unknown as SliceView;
}

export function upgradeCubeSlices(cube: InspectableCube & Record<SliceName, SliceView>): () => void {
  return onConsoleBundleLoaded((bundle) => {
    for (const name of SLICE_NAMES) {
      cube[name] = new bundle.SliceView(cube, name);
    }
  });
}

export function getCubeletViews(cube: InspectableCube): CubeletView[] {
  const mod = cached;
  if (mod) {
    return cube.puzzle.pieces.map((p) => new mod.CubeletView(cube, p)).sort((a, b) => a.id - b.id);
  }
  void loadConsoleBundle();
  return cube.puzzle.pieces.map((piece: Piece) => ({
    piece,
    type: piece.type,
    inspect() {
      return loadConsoleBundle().then((b) => new b.CubeletView(cube, piece).inspect());
    },
  })) as unknown as CubeletView[];
}

export function runInspectCube(cube: InspectableCube): void | Promise<void> {
  if (cached) {
    cached.inspectCube(cube);
    return;
  }
  return loadConsoleBundle().then((b) => b.inspectCube(cube));
}

const COLOR_CONSOLE_METHODS = [
  'inspect', 'set', 'stickers', 'css', 'svg', 'align', 'inset',
  'body', 'plastic', 'bodyAlign', 'metallic', 'logo', 'logoColor',
  'random', 'import', 'share', 'save', 'remove', 'delete',
  'use', 'pin', 'reorder', 'resetPins', 'open', 'close',
] as const;

// Plain-object lazy colour console installer: exposes every `cube.colors.*` method
// and property directly on a plain object (so DevTools autocomplete works cleanly
// before load), handles built-in theme switches & share-code reads synchronously,
// and swaps in the real synchronous `createColorConsole` API once loaded.
export function installLazyColorConsole(
  target: { color?: ColorCommand; colors?: ColorConsoleApi },
  bridge: ColorConsoleBridge,
): () => void {
  let realApi: { color: ColorCommand; colors: ColorConsoleApi } | null = null;

  const activate = (bundle: ConsoleBundle): { color: ColorCommand; colors: ColorConsoleApi } => {
    if (!realApi) {
      realApi = bundle.createColorConsole(bridge);
      target.color = realApi.color;
      target.colors = realApi.colors;
    }
    return realApi;
  };

  if (cached) {
    activate(cached);
    return () => {};
  }

  const currentCode = (): string => {
    const theme = bridge.getTheme();
    const eff = theme === 'custom' ? bridge.getCustom() : BUILTIN_CUSTOM_BASES[theme];
    return encodeCustomTheme(eff);
  };

  target.color = ((input?: Parameters<ColorCommand>[0], body?: Parameters<ColorCommand>[1]) => {
    if (realApi) return realApi.color(input, body);
    if (cached) return activate(cached).color(input, body);
    if (typeof input === 'string' && body === undefined && input in THEMES) {
      bridge.applyTheme(input as keyof typeof THEMES, true);
    }
    return loadConsoleBundle().then((b) => activate(b).color(input, body));
  }) as unknown as ColorCommand;

  const colorsStub: Record<string, unknown> = {};
  Object.defineProperties(colorsStub, {
    code: {
      get: () => (realApi ? realApi.colors.code : currentCode()),
      enumerable: true,
    },
    url: {
      get: () => {
        if (realApi) return realApi.colors.url;
        const url = new URL(location.href);
        url.search = '';
        url.hash = '';
        const size = bridge.getSize();
        if (size !== '3x3') url.searchParams.set('size', size);
        url.searchParams.set('color', currentCode());
        return url.toString();
      },
      enumerable: true,
    },
    pinned: {
      get: () => (realApi ? realApi.colors.pinned : bridge.getMainSlots()),
      enumerable: true,
    },
  });

  for (const method of COLOR_CONSOLE_METHODS) {
    colorsStub[method] = (...args: unknown[]) => {
      if (realApi) {
        const fn = realApi.colors[method] as (...a: unknown[]) => unknown;
        return fn.apply(realApi.colors, args);
      }
      if (cached) {
        const api = activate(cached).colors;
        const fn = api[method] as (...a: unknown[]) => unknown;
        return fn.apply(api, args);
      }
      return loadConsoleBundle().then((b) => {
        const api = activate(b).colors;
        const fn = api[method] as (...a: unknown[]) => unknown;
        return fn.apply(api, args);
      });
    };
  }

  target.colors = colorsStub as unknown as ColorConsoleApi;

  return onConsoleBundleLoaded((b) => {
    activate(b);
  });
}
