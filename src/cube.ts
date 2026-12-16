// The cube you play with: puzzle state + renderer + a queue of animated
// twists. Structured after Cuber (the engine behind iamthecu.be): moves are
// queued in notation, played one at a time, and kept in a history for undo.
//
// Every twist is described the same way, whether typed or dragged: the outer
// layers turn by signs[i] · angle about the mechanism axis and the whole
// puzzle turns by viewSign · angle. A face turn moves one outer layer; a
// middle-slice turn moves both outer layers backwards and the view forwards.

import { AXES, DEG, QUARTER, add, cross, dot, ease, clamp, mat3, normalize, scale, sub } from './math';
import type { Easing, Mat3, Vec2, Vec3 } from './math';
import { GHOST } from './puzzles/geometry';
import { Puzzle } from './puzzles/puzzle';
import type { LayerSigns, Piece } from './puzzles/puzzle';
import { BUILTIN_CUSTOM_BASES, CAMERA, Renderer } from './renderer';
import type { CustomTheme, Staged, ThemeName } from './renderer';
import { buildThemeShareUrl, buildThemeShareUrlSync } from './textures/theme-share';
import { BURST, BURST_SECONDS, KICK, KICK_AXIS, OPENING_SECONDS, SNAP, burstAt, kickAt, openingAt } from './sequences/opening';
import { CELEBRATE_ECHOES, CELEBRATE_SECONDS, celebrateAt } from './sequences/celebration';
import type { CubeletView, Facing, FacingFrame, SliceView } from './console/console';
import { createSliceShim, getCubeletViews, runInspectCube, upgradeCubeSlices } from './console/console-loader';
import { compressParallelTwists, randomStateScrambleParallel, solveGhostCubeParallel, twistExecutionCost } from './puzzles/parallel-solver';
import { prepareResetSolver, requestParallelScramble, requestResetSolution } from './puzzles/reset-solver-client';
import type { BreakController, BreakInit, BreakSimulation } from './physics/break-loader';
import { getBreakPhysics, loadBreakPhysics } from './physics/break-loader';
import { getGhost2x2x3, loadGhost2x2x3 } from './puzzles/ghost2x2x3-loader';
import { getGhost4x4, loadGhost4x4 } from './puzzles/ghost4x4-loader';
import { getGhost5x5, loadGhost5x5 } from './puzzles/ghost5x5-loader';

export type CubeSize = `${number}x${number}` | `${number}x${number}x${number}`;

export function formatCubeSize(n: number): CubeSize {
  return `${n}x${n}`;
}

export function parseCubeSize(target: unknown): CubeSize | null {
  if (typeof target === 'number') {
    return Number.isInteger(target) && target >= 1 ? formatCubeSize(target) : null;
  }
  if (typeof target === 'string') {
    const raw = target.trim().toLowerCase();
    const tri = raw.match(/^(\d+)[x×](\d+)[x×](\d+)$/);
    if (tri) {
      const a = Number(tri[1]), b = Number(tri[2]), c = Number(tri[3]);
      if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c) || a < 1 || b < 1 || c < 1) {
        return null;
      }
      if (a === b && b === c) return formatCubeSize(a);
      // Canonical cuber order: equal cross-section pair first (e.g. 2x2x3, 3x3x2, 3x3x1);
      // all-distinct cuboids ascending (e.g. 1x2x3, 2x3x4, 3x4x5).
      if (a === b) return `${a}x${b}x${c}`;
      if (a === c) return `${a}x${c}x${b}`;
      if (b === c) return `${b}x${c}x${a}`;
      const [lo, mid, hi] = [a, b, c].sort((x, y) => x - y);
      return `${lo}x${mid}x${hi}`;
    }
    const m = raw.match(/^(\d+)(?:[x×](\d+))?$/);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : a;
    return Number.isInteger(a) && a === b && a >= 1 ? formatCubeSize(a) : null;
  }
  return null;
}

export interface Twist {
  axis: number;        // the mechanism axis the layers turn about: 0, 1 or 2
  signs: LayerSigns;   // how the non-center layers turn, as multiples of `angle`
  viewSign: number;    // how the whole puzzle turns, as a multiple of `angle`
  angle: number;       // radians
}

// Something waiting its turn to be played. A `scramble` move is part of a
// shuffle rather than one of the player's own.
type Queued =
  | { kind: 'move'; letter: string; turns: number; depth: number; wide: boolean; fast: boolean; scramble: boolean }   // notation, read against the view when played
  | { kind: 'twist'; twist: Twist; fast: boolean; scramble: boolean }
  | { kind: 'shift' }
  | { kind: 'shuffle'; moves?: Twist[]; solving?: boolean }
  | { kind: 'undo' }
  | { kind: 'rewind'; resetView: boolean; solution?: Twist[]; solving?: boolean }
  | { kind: 'back'; twist: Twist; pace: number }   // a turn of a reset, played as a shuffle's, in `pace` of its time
  | { kind: 'home' };                 // the end of a reset: the view and size back home

// A multi-move rewind driven by one continuous easeInOutCubic curve.
interface Batch {
  moves: Twist[];
  cuts: number[];            // cumulative normalized weights [0, ..., 1]
  index: number;
  start: number;
  duration: number;
  record: Twist[] | null;    // list receiving committed twists (null for rewind)
  source: MoveSource;
  resetView: boolean;
}

export const DEFAULT_SHUFFLE_SPEED = 114;       // ms per 90° shuffle turn (0.44 × 260ms)
export const DEFAULT_RESET_START_SPEED = 114;   // ms per 90° starting reset turn (matches shuffle speed)
export const TURN_SPEED_MIN = 10;               // ms per 90° turn
export const TURN_SPEED_MAX = 300;              // ms per 90° turn

export const DEFAULT_RESET_STEADY = 6;          // opening parallel steps held at resetStartSpeed
export const RESET_STEADY_MIN = 1;
export const RESET_STEADY_MAX = 20;

export const DEFAULT_RESET_RAMP = 0.90;         // per-step multiplier after steady steps (lower = faster ramp)
export const RESET_RAMP_MIN = 0.50;
export const RESET_RAMP_MAX = 1.00;

export const DEFAULT_RESET_FLOOR_RATIO = 0.68;  // minimum fraction of resetStartSpeed reached by the ramp
export const RESET_FLOOR_RATIO_MIN = 0.10;
export const RESET_FLOOR_RATIO_MAX = 1.00;
export const RESET_SPEED_FLOOR_RATIO = DEFAULT_RESET_FLOOR_RATIO;
export const RESET_LOCK_PACE = 1.25;            // pace multiplier for the final ghost lock-in shift

const REWIND_CAP_MOVES = 24;
const REWIND_SOLVE_AFTER = 24;   // batch-rewind turns: past it, solve rather than play back
const RESET_SOLVE_AFTER = 6;     // reset parallel steps: past it, invoke the parallel axial solver
// Expected weight sum of 24 random moves (avg quarters^0.7 ≈ 1.21) + 1 align shift.
const REWIND_MAX_WEIGHT = REWIND_CAP_MOVES * 1.21 + 0.62;
const moveWeight = (twist: Twist): number => Math.max(0.5, Math.abs(twist.angle) / QUARTER) ** 0.7;
const isLayerTurn = (twist: Twist): boolean => twist.signs.some(Boolean) && Math.abs(twist.angle) >= QUARTER - 0.1;
// Purdubik-style high-speed reset ramp, relative to `resetStartSpeed`.
// Holds `resetStartSpeed` for the first `resetSteady` parallel steps, then
// accelerates by `resetRamp` per step down to `resetFloorRatio` of the
// starting time, with zero dead frames between turns.
export const resetShape = (turn: number, steady: number, ramp: number, floor: number): number =>
  turn < steady ? 1 : Math.max(floor, ramp ** (turn - steady + 1));

// 3D rotation-plane dial state for face-on / oblique layer drags: tracks the
// pointer ray's exact unwrapped angle in the turning layer's plane so curving
// around a face center smoothly reaches 180°, 270°, 360° without unwinding.
interface DragDial {
  readonly cView: Vec3;
  readonly nView: Vec3;
  readonly r0: Vec3;
  readonly t0: Vec3;
  readonly r0Sq: number;
  readonly startScreen: Vec2;
  readonly weight: number;
  prevPhi: number;
  angle: number;
}

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};

// The twist being dragged or animated; `perPixel` maps a straight drag to an
// angle, and `dial` tracks circular 3D-plane motion when the face turns toward you.
interface Active extends Twist {
  perPixel?: Vec2;
  dial?: DragDial;
}

type MoveSource = 'player' | 'scramble' | 'undo' | 'reset';

interface Motion {
  from: number;
  to: number;
  start: number;
  duration: number;
  easing: Easing;
  record: Twist[] | null;   // the list to add the finished twist to, if any
  flair: boolean;           // the pieces part as it turns, and clack shut as it lands
  source: MoveSource;
}

interface ViewMotion {
  from: Mat3;
  axis: Vec3;
  angle: number;
  start: number;
  duration: number;
  easing: Easing;
  // Where the way up a turntable spins about (`spinUp`) is to stay pointing
  // on the screen throughout, if it is not to turn with the puzzle.
  spinOnScreen?: Vec3;
  // When broken, horizontal turntable spins (`ArrowLeft`/`ArrowRight`) also
  // animate the floor turntable yaw in lockstep with `this.view`.
  yaw?: { from: number; delta: number };
}

// Tension when dragging a misaligned (blocked) layer: pieces in the pushed
// slice and jammed boundary yield a few degrees with nonlinear resistance and
// spring back once released. Sustained, slow deliberate force builds `stress`
// (0..1) until the cube breaks; fast accidental swipes never accumulate stress.
interface Strain {
  axis: number;
  perPixel: Vec2;
  weights: number[];
  dirs: Vec3[];
  angle: number;
  raw: number;
  lastDrag: Vec2;
  lastMoveAt: number;
  speedPx: number;
  stress: number;
  preloadRequested: boolean;
  dragging: boolean;
  releaseAt: number;
  releaseAngle: number;
}

const MAX_PHYSICS_CUBE_SIZE = 7;
const STRAIN_MAX = 5.5 * DEG;
const STRAIN_SHIFT = 0.055;
const BREAK_MIN_RAW = 0.24;        // rad along blocked axis (~50-75px) before breaking stress starts
const BREAK_HOLD_MIN_RAW = 0.42;   // rad required for steady heavy-hold breaking stress
const BREAK_SLOW_SPEED = 190;      // px/s: full deliberate-force accumulation below this
const BREAK_FAST_SPEED = 420;      // px/s: quick swipes above this accumulate zero stress
const BREAK_DRAG_RATE = 0.85;      // /s when slowly creeping further into resistance
const BREAK_HOLD_RATE = 0.52;      // /s when leaning heavily into resistance without moving
const BREAK_DECAY_RATE = 1.6;      // /s decay when force relaxes

// How a drag on a piece chooses the layer it turns (see turnFor).
export type DragRule = 'match' | 'far';
// The far side's turn is taken only if it follows the drag at least this
// nearly as the puzzle is seen (1 is exactly along it).
const FAR_MATCH = 0.3;

// A number on its way from one value to another.
interface Tween {
  from: number;
  to: number;
  start: number;
  duration: number;
}

const tweened = ({ from, to, start, duration }: Tween, now: number): number =>
  from + (to - from) * ease.smooth(clamp(duration ? (now - start) / duration : 1, 0, 1));

// How one piece is shown: how far out from the middle it stands, and how solid it is.
export interface Look {
  spread?: number;
  opacity?: number;
}

export type ViewName = 'cube' | 'mechanism';

// A shuffled puzzle as it stands, to pick up again when the page is loaded
// afresh (see main.ts): where each piece is (by the cell it belongs in) and
// how it is turned, how the outer layers sit, the moves that led there, for
// Undo and Reset, the view it is at home in, and how it was being looked at:
// the view, the size, and the way up it spins about.
export interface Saved {
  version: 1;
  pieces: { home: Vec3; pos: Vec3; rot: number[] }[];
  offset: [number, number];
  history: Twist[];
  earlier: Twist[];
  home: number[];
  view?: number[];
  zoom?: number;
  spinUp?: number[];
}

const rotX = (a: number): Mat3 => mat3.rotation(AXES[0], a);
const rotY = (a: number): Mat3 => mat3.rotation(AXES[1], a);
const THREE_QUARTER = mat3.mul(rotX(31 * DEG), rotY(-34 * DEG));
// The shell's +Y face carries the printed marks. Tip it forward a quarter
// turn so that it is the front face, with the marks reading the right way up.
const MARKS_IN_FRONT = mat3.mul(THREE_QUARTER, rotX(90 * DEG));
// Of the puzzle's own axes, the one a view shows pointing most nearly up the screen.
function upright(view: Mat3): Vec3 {
  let j = 0;
  for (let i = 1; i < 3; i++) if (Math.abs(view[3 + i]) > Math.abs(view[3 + j])) j = i;
  return scale(AXES[j], view[3 + j] < 0 ? -1 : 1);
}
const PERMUTATIONS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const MOVE = /(\d+)?([RLUDFBMESrludfbmesXYZxyz])(w)?(2|'|’)?/g;

// Events: 'change' (detail: { solved }), 'solved' and 'blocked'; 'home' when
// the view comes to or leaves where realigning takes it (detail: { home },
// see `atHome`); 'sizechange' when switching between 3×3 and lazy-loaded 5×5;
// and around the opening, 'opening' as it begins and 'opened' when it is over
// (detail: { finished }, false if it was cut short).
export class GhostCube extends EventTarget {
  readonly #svg: SVGSVGElement;
  #puzzle = new Puzzle();
  #renderer: Renderer;
  views: Record<ViewName, Mat3>;
  // The puzzle's way up as it first stands (as Blender's world Z).
  readonly homeUp: Vec3;
  // The way up a turntable spins the puzzle about, in its own terms: its top
  // as it first stood, tipped along with it, but left pointing where it did
  // on the screen when the puzzle is twisted about the line of sight, a
  // layer moves, or a key turns the whole puzzle. Back to `homeUp` when the
  // view is set.
  spinUp: Vec3;
  // The view realigning goes back to: the one it starts in, turned along with
  // every middle layer's turn (which turns the whole view, to leave the outer
  // layers still), so that realigning moves the puzzle, never a layer.
  #homeView: Mat3;
  view: Mat3;
  explode = 0;
  speed = 260;                                    // milliseconds per quarter turn
  shuffleSpeed = DEFAULT_SHUFFLE_SPEED;           // ms per 90° shuffle turn
  resetStartSpeed = DEFAULT_RESET_START_SPEED;    // ms per 90° starting reset turn
  resetSteady = DEFAULT_RESET_STEADY;             // parallel steps held at resetStartSpeed before ramping
  resetRamp = DEFAULT_RESET_RAMP;                 // per-step multiplier after resetSteady
  resetFloorRatio = DEFAULT_RESET_FLOOR_RATIO;    // minimum fraction of resetStartSpeed reached by the ramp
  // For showing off, as the story does. With `flair`, a turn is a whip: drawn
  // back before it goes and carried past before it settles, the pieces
  // parting to let it through and clacking shut after. With `lively`, the
  // puzzle is never quite still: it sways a little, and breathes.
  flair = false;
  lively = false;
  // The player's own moves since the last shuffle. Undo works through these.
  readonly history: Twist[] = [];

  // Cuber-style slice accessors for console inspection and scripting.
  // Plain object shims keep DevTools autocomplete working before the lazy console
  // bundle loads, then upgrade in-place to full `SliceView` instances once loaded.
  front: SliceView = createSliceShim(this, 'front');
  up: SliceView = createSliceShim(this, 'up');
  right: SliceView = createSliceShim(this, 'right');
  down: SliceView = createSliceShim(this, 'down');
  left: SliceView = createSliceShim(this, 'left');
  back: SliceView = createSliceShim(this, 'back');
  standing: SliceView = createSliceShim(this, 'standing');
  middle: SliceView = createSliceShim(this, 'middle');
  equator: SliceView = createSliceShim(this, 'equator');

  // Everything played before that, shuffles included. Only rewinding goes back this far.
  readonly #earlier: Twist[] = [];
  #queue: Queued[] = [];
  #batch: Batch | null = null;
  // A reset under way, from the moves played back to the view gliding home
  // and the size easing back to the first.
  // Nothing interrupts it, as nothing interrupts the celebration.
  #resetting = false;
  #wasHome = true;   // `atHome` as last said, by the 'home' event
  #active: Active | null = null;
  #motion: Motion | null = null;
  #viewMotion: ViewMotion | null = null;
  #dragging = false;
  // What the drag going on grabbed: the piece, the axis of the layer it
  // turns (or strains), and the row it was dragged along (Far side only).
  #grab: { piece: number; axis: number; row: number | null; blocked: boolean } | null = null;
  #dirty = true;
  #wasSolved = true;
  // Armed after a shuffle action (or enough manual multi-axis scrambling)
  // leaves the puzzle unsolved; cleared on reset, rewind, opening, or solve.
  #shuffled = false;
  #manualTurns = 0;
  readonly #manualAxes = new Set<number>();
  // The opening, while it plays: when it began, which is not known until
  // there is a frame to draw it in.
  #opening: { start: number | null } | null = null;
  // Solved celebration animation while playing.
  #celebrating: { start: number; view: Mat3; echoes: number } | null = null;
  // Pieces shown other than as they are, one entry a piece, while any are; and a pulse in progress.
  #looks: { spread: Tween; opacity: Tween }[] | null = null;
  #bursting: { start: number; strength: number; ghosted: boolean } | null = null;
  #strain: Strain | null = null;
  #broken: BreakController | null = null;
  #breakLoading = false;
  #zooming: Tween | null = null;
  #sizeToken = 0;
  // Smooth envelope and oscillator phase for `lively`, so swaying and breathing
  // wake up and settle to rest with zero frame-to-frame jump.
  #liveRaw = 0;
  #livePhase = 0;
  #lastTick = 0;
  readonly #bootHolds = new Set<string>();
  #safeArea: { top: number; bottom: number } | null = null;
  #frameTargetY = 0;
  #frameTargetScale = 1;
  readonly #reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  declare readonly devReplayRepair?: (simulation: BreakSimulation, view: Mat3) => boolean;

  // `opening` plays the puzzle's entrance before anything else. It is left
  // out for anyone who has asked their system for less motion.
  constructor(svg: SVGSVGElement, { opening = !window.matchMedia('(prefers-reduced-motion: reduce)').matches } = {}) {
    super();
    upgradeCubeSlices(this);
    this.#svg = svg;
    if (opening) this.#opening = { start: null };
    this.#renderer = new Renderer(svg, this.#puzzle);
    this.#renderer.onPatternUpdate = (refreshUi = true) => {
      this.#dirty = true;
      if (refreshUi) this.dispatchEvent(new Event('pattern'));
    };
    this.views = {
      cube: MARKS_IN_FRONT,                                                                      // shell square to you
      mechanism: mat3.mul(THREE_QUARTER, mat3.mul(rotX(90 * DEG), mat3.transpose(this.#puzzle.frame))),  // canonical Front (+Y) square to you
    };
    this.view = this.#homeView = this.views.cube;
    this.homeUp = upright(this.view);
    this.spinUp = this.homeUp;

    if (import.meta.env.DEV) {
      this.devReplayRepair = (simulation, view) => {
        if (this.busy || this.#dragging || this.#bootHolds.size > 0 || !this.puzzle.isSolved()) return false;
        this.#strain = null;
        this.#looks = null;
        this.#bursting = null;
        this.view = view;
        this.setExplode(0);
        this.#broken = simulation;
        this.#emit('broken');
        this.repair();
        return true;
      };
    }

    new ResizeObserver(() => {
      this.#renderer.resize();
      this.#updateFramingTarget();
      this.#dirty = true;
    }).observe(svg);
    const frame = (now: number) => { this.#tick(now); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    // Pre-warm the parallel axial solver worker shortly after boot so both
    // WCA parallel shuffles and parallel resets start without table-build lag.
    if (this.puzzle.is3x3) {
      window.setTimeout(() => { if (this.puzzle.is3x3) prepareResetSolver(); }, 300);
    }
  }

  get puzzle(): Puzzle { return this.#puzzle; }
  get renderer(): Renderer { return this.#renderer; }
  get size(): CubeSize { return this.#puzzle.sizeKey as CubeSize; }
  get hasLogos(): boolean { return this.#puzzle.pieces.some((p) => p.faces.some((f) => f.decal !== null)); }

  // Switch between the default 3×3 Ghost Cube and any lazy-loaded NxN or
  // AxBxC cuboid Ghost puzzle.
  // DevTools console API: `await cube.setSize('2x2x3')`, `'3x3x2'`, `'2x3x4'`, `'4x4'`, `'5x5'`, `'3x3'`.
  async setSize(target: CubeSize | number | string): Promise<CubeSize> {
    const want = parseCubeSize(target);
    if (want === null) {
      throw new RangeError(`Unsupported Ghost Cube size "${String(target)}". Use an integer >= 1, "NxN", or "AxBxC".`);
    }
    if (this.size === want) return this.size;

    const token = ++this.#sizeToken;
    let config = GHOST;
    const parts = want.split('x').map(Number);
    if (parts.length === 3) {
      config = (await loadGhost2x2x3()).ghostCuboidConfig(parts[0], parts[1], parts[2]);
    } else if (want !== '3x3') {
      const n = parts[0];
      config = n % 2 === 0
        ? (await loadGhost4x4()).ghostEvenConfig(n)
        : (await loadGhost5x5()).ghostOddConfig(n);
    }
    if (token !== this.#sizeToken) return this.size;

    if (this.#broken) {
      this.#broken.dispose();
      this.#broken = null;
      this.#emit('repaired');
    }
    this.#opening = null;
    this.#celebrating = null;
    this.#resetting = false;
    this.#batch = null;
    this.#queue = [];
    this.history.length = 0;
    this.#earlier.length = 0;
    this.#active = this.#motion = null;
    this.#viewMotion = null;
    this.#dragging = false;
    this.#grab = null;
    this.#looks = null;
    this.#bursting = null;
    this.#strain = null;
    this.#zooming = null;
    this.#liveRaw = 0;
    this.#livePhase = 0;
    this.#clearShuffle();

    const prev = this.#renderer;
    const prevTheme = prev.theme;
    const prevCustom = prev.customTheme;
    const prevShowLogos = prev.showLogos;
    const prevZoom = prev.zoom;
    const prevOffsetY = prev.offsetY;
    const prevFitScale = prev.fitScale;
    const prevOnPatternUpdate = prev.onPatternUpdate;
    const prevOnSurfaceChange = prev.onSurfaceChange;
    const prevOnRender = prev.onRender;
    const prevRoundedBevels = prev.roundedBevels;

    prev.dispose();

    this.#puzzle = new Puzzle(config);
    const next = new Renderer(this.#svg, this.#puzzle);
    next.showLogos = prevShowLogos;
    next.onPatternUpdate = prevOnPatternUpdate;
    next.onSurfaceChange = prevOnSurfaceChange;
    next.onRender = prevOnRender;
    next.setRoundedBevels(prevRoundedBevels);
    next.setCustomTheme(prevCustom);
    next.setTheme(prevTheme);
    next.setZoom(prevZoom);
    next.setFraming(prevOffsetY, prevFitScale);
    this.#renderer = next;

    this.views = {
      cube: MARKS_IN_FRONT,
      mechanism: mat3.mul(THREE_QUARTER, mat3.mul(rotX(90 * DEG), mat3.transpose(this.#puzzle.frame))),
    };
    this.view = this.#homeView = this.views.cube;
    this.spinUp = this.homeUp;
    this.#wasHome = this.atHome;
    this.#wasSolved = true;
    this.#updateFramingTarget();
    this.#dirty = true;

    try {
      const nextUrl = new URL(location.href);
      if (want !== '3x3') nextUrl.searchParams.set('size', this.size);
      else nextUrl.searchParams.delete('size');
      if (nextUrl.toString() !== location.href) {
        history.replaceState(null, '', nextUrl.toString());
      }
    } catch { /* ignore history restrictions */ }

    this.#emit('sizechange', { size: this.size });
    this.#emit('home', { home: this.#wasHome });
    this.#emit('change', { solved: true });

    if (want !== '3x3') {
      console.info(`Ghost Cube: switched to ${want.replaceAll('x', '×')} (${this.#puzzle.pieces.length} pieces). Use cube.share() for a shareable link or cube.setSize("3x3") to switch back.`);
    } else {
      console.info('Ghost Cube: switched back to 3×3 (26 pieces).');
    }
    return this.size;
  }

  // Build a shareable URL for the current puzzle size (and active custom color, if any).
  shareUrl({ color = this.#renderer.theme === 'custom' } = {}): string {
    if (color) {
      const spec = this.#renderer.theme === 'custom'
        ? this.#renderer.customTheme
        : BUILTIN_CUSTOM_BASES[this.#renderer.theme];
      return buildThemeShareUrlSync(spec, this.size);
    }
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    if (this.size !== '3x3') url.searchParams.set('size', this.size);
    return url.toString();
  }

  // Build a compressed shareable URL asynchronously (shortest link for HTML/CSS stickers).
  async shareUrlAsync({ color = this.#renderer.theme === 'custom' } = {}): Promise<string> {
    if (color) {
      const spec = this.#renderer.theme === 'custom'
        ? this.#renderer.customTheme
        : BUILTIN_CUSTOM_BASES[this.#renderer.theme];
      const { url } = await buildThemeShareUrl(spec, this.size);
      return url;
    }
    return this.shareUrl({ color: false });
  }

  // Copy a shareable URL for the current puzzle (includes ?size=5x5 when on 5×5).
  share(options?: { color?: boolean }): string {
    const syncUrl = this.shareUrl(options);
    void this.shareUrlAsync(options).then((url) => {
      try {
        void navigator.clipboard?.writeText(url).catch(() => { /* clipboard unavailable */ });
      } catch { /* clipboard unavailable */ }
    });
    return syncUrl;
  }

  // The drag going on, if a piece is being dragged: see #grab.
  get grab(): { readonly piece: number; readonly axis: number; readonly row: number | null; readonly blocked: boolean } | null {
    return this.#dragging ? this.#grab : null;
  }
  get busy(): boolean { return !!(this.#opening || this.#celebrating || this.#resetting || this.#broken || this.#batch || this.#active || this.#queue.length); }
  get opening(): boolean { return !!this.#opening; }
  get celebrating(): boolean { return !!this.#celebrating; }
  get resetting(): boolean { return this.#resetting; }
  get broken(): boolean { return !!this.#broken; }
  get repairing(): boolean { return !!this.#broken?.repairing; }
  // Whether the view is where realigning would take it, at the size it starts at.
  get atHome(): boolean {
    return Math.abs(this.renderer.zoom - 1) < 1e-6 && this.view.every((v, i) => Math.abs(v - this.#homeView[i]) < 1e-6);
  }
  get straining(): boolean { return !!this.#strain?.dragging; }
  get strain(): number { return this.#strain ? clamp(this.#strain.stress, 0, 1) : 0; }
  get activeTurn(): { readonly axis: number; readonly angle: number } | null {
    return this.#active ? { axis: this.#active.axis, angle: this.#active.angle } : null;
  }
  // Outer-shell view matrix with middle-slice core-frame turns (`#homeView`)
  // cancelled out so turning a middle layer never jumps sticker/shader orientation
  // when the layer snaps and commits, while still tracking orbits and whole-cube turns.
  get shellView(): Mat3 {
    const tw = this.#active;
    let live = tw && tw.viewSign && !tw.signs.some(Boolean)
      ? this.#turned(this.view, tw.axis, tw.viewSign * tw.angle)
      : this.view;
    if (this.#strain && Math.abs(this.#strain.angle) > 1e-5) {
      live = this.#turned(live, this.#strain.axis, this.#strain.angle * 0.18);
    }
    if (this.#homeView === this.views.cube) return live;
    return mat3.mul(mat3.mul(live, mat3.transpose(this.#homeView)), this.views.cube);
  }
  redraw(): void { this.#dirty = true; }

  // Briefly pause first-frame rendering while an initial ?size=5x5 or ?color=
  // pattern chunk finishes loading (capped so slow networks never stall).
  setBootHold(held: boolean, key = 'default'): void {
    const had = this.#bootHolds.size > 0;
    if (held) this.#bootHolds.add(key);
    else this.#bootHolds.delete(key);
    const has = this.#bootHolds.size > 0;
    if (has === had) return;
    const page = document.documentElement;
    if (has) page.dataset.bootWait = '';
    else {
      delete page.dataset.bootWait;
      this.#dirty = true;
    }
  }

  // Keep the puzzle unobstructed above bottom menus and popovers.
  setSafeArea(top: number, bottom: number): void {
    this.#safeArea = { top, bottom };
    this.#updateFramingTarget();
  }

  clearSafeArea(): void {
    if (!this.#safeArea) return;
    this.#safeArea = null;
    this.#frameTargetY = 0;
    this.#frameTargetScale = 1;
  }

  #updateFramingTarget(): void {
    const area = this.#safeArea;
    const vh = this.renderer.viewHeight;
    if (!area || !vh) {
      this.#frameTargetY = 0;
      this.#frameTargetScale = 1;
      return;
    }
    const reach = this.renderer.baseReachPx(this.explode);
    if (!reach) return;
    const safeTop = clamp(area.top, 8, vh * 0.45);
    const safeBottom = clamp(area.bottom, safeTop + 80, vh);
    const availH = safeBottom - safeTop;
    const fitScale = clamp(availH / (2 * reach), 0.25, 1);
    const scaledReach = reach * fitScale;
    const cy = vh / 2;
    const minCy = safeTop + scaledReach;
    const maxCy = safeBottom - scaledReach;
    const targetCy = minCy >= maxCy ? (safeTop + safeBottom) / 2 : clamp(cy, minCy, maxCy);
    this.#frameTargetY = targetCy - cy;
    this.#frameTargetScale = fitScale;
  }
  get moveCount(): number { return this.history.filter((twist) => twist.signs.some(Boolean)).length; }
  get canRewind(): boolean { return this.history.length + this.#earlier.length > 0; }
  // Whether the puzzle has been shuffled, by Shuffle or thoroughly by hand,
  // and not yet solved or reset.
  get shuffled(): boolean { return this.#shuffled; }

  save(): Saved {
    const twists = (list: readonly Twist[]): Twist[] => list.map(({ axis, signs, viewSign, angle }) => ({ axis, signs: [...signs], viewSign, angle }));
    // A glide or a zoom under way is kept as it will end.
    const motion = this.#viewMotion;
    const view = motion ? mat3.orthonormalize(this.#viewAt(motion, 1)) : this.view;
    const spinUp = motion?.spinOnScreen ? normalize(mat3.apply(mat3.transpose(view), motion.spinOnScreen)) : this.spinUp;
    return {
      version: 1,
      pieces: this.puzzle.pieces.map(({ home, pos, rot }) => ({ home, pos, rot: [...rot] })),
      offset: [this.puzzle.offset[0] ?? 0, this.puzzle.offset[1] ?? 0],
      history: twists(this.history),
      earlier: twists(this.#earlier),
      home: [...this.#homeView],
      view: [...view],
      zoom: this.#zooming?.to ?? this.renderer.zoom,
      spinUp: [...spinUp],
    };
  }

  // Pick up a shuffle saved earlier, before the page's first frame: the
  // puzzle is there at once as it was left, looked at as it was, with no
  // entrance. Says whether it could; anything that does not fit this puzzle,
  // or is already solved, is left be.
  restore(saved: unknown): boolean {
    if (this.#celebrating || this.#resetting || this.#queue.length || this.#active) return false;
    const unit = (v: unknown) => v === -1 || v === 0 || v === 1;
    const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    const twist = (t: unknown): t is Twist => {
      const { axis, signs, viewSign, angle } = (t ?? {}) as Partial<Twist>;
      return (axis === 0 || axis === 1 || axis === 2) && Array.isArray(signs) && signs.length === 2
        && signs.every(unit) && finite(viewSign) && finite(angle);
    };
    const data = saved as Partial<Saved> | null;
    const { pieces } = this.puzzle;
    if (data?.version !== 1 || !Array.isArray(data.pieces) || data.pieces.length !== pieces.length) return false;
    const fits = data.pieces.every((kept, i) =>
      Array.isArray(kept?.home) && kept.home.every((v, j) => v === pieces[i].home[j])
      && Array.isArray(kept.pos) && kept.pos.length === 3 && kept.pos.every(unit)
      && Array.isArray(kept.rot) && kept.rot.length === 9 && kept.rot.every(unit));
    if (!fits) return false;
    // Every cell filled, once.
    const cells = new Set(data.pieces.map((kept) => kept.pos.join()));
    if (cells.size !== pieces.length || !pieces.every((piece) => cells.has(piece.home.join()))) return false;
    if (!Array.isArray(data.offset) || data.offset.length !== 2 || !data.offset.every((v) => v === 0 || v === 1)) return false;
    if (!Array.isArray(data.history) || !data.history.every(twist) || !Array.isArray(data.earlier) || !data.earlier.every(twist)) return false;
    if (!Array.isArray(data.home) || data.home.length !== 9 || !data.home.every(finite)) return false;

    data.pieces.forEach((kept, i) => {
      pieces[i].pos = [kept.pos[0], kept.pos[1], kept.pos[2]];
      pieces[i].rot = [...kept.rot];
    });
    this.puzzle.offset = [data.offset[0], data.offset[1]];
    if (this.puzzle.isSolved()) {
      this.puzzle.reset();
      return false;
    }
    this.history.splice(0, this.history.length, ...data.history);
    this.#earlier.splice(0, this.#earlier.length, ...data.earlier);
    this.#homeView = mat3.orthonormalize(data.home);
    // The view and size it was left at, if they were kept (and make sense);
    // otherwise home.
    const view = Array.isArray(data.view) && data.view.length === 9 && data.view.every(finite) ? mat3.orthonormalize(data.view) : null;
    this.view = view && view.every(Number.isFinite) ? view : this.#homeView;
    this.renderer.setZoom(finite(data.zoom) ? data.zoom as number : 1);
    // The way up it spins about: as it was, or else pointing on the screen as
    // it does at the start.
    const kept = Array.isArray(data.spinUp) && data.spinUp.length === 3 && data.spinUp.every(finite) && Math.hypot(...data.spinUp) > 1e-6
      ? normalize([data.spinUp[0], data.spinUp[1], data.spinUp[2]]) : null;
    this.spinUp = kept ?? normalize(mat3.apply(mat3.transpose(this.view), mat3.apply(this.views.cube, this.homeUp)));
    // No entrance: it was already in when it was left. Nothing is told the
    // opening is over, as nothing has yet been told it began.
    this.#opening = null;
    this.#shuffled = true;
    this.#wasSolved = false;
    this.#dirty = true;
    this.#emit('change', { solved: false });
    if (this.puzzle.is3x3) prepareResetSolver();
    return true;
  }
  get cubelets(): CubeletView[] { return getCubeletViews(this); }
  get corners(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'corner'); }
  get edges(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'edge'); }
  get centers(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'center'); }
  #emit(type: string, detail?: unknown): void { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // ───── Public API ─────

  // Print the puzzle's state to the console (lazy-loads the ASCII inspector on first use).
  inspect(): void | Promise<void> { return runInspectCube(this); }

  // cube.twist("R U R' U'") or Cuber lowercase anticlockwise: cube.twist('rdRD'.multiply(6))
  // Letters are relative to how the puzzle is facing you when each move starts;
  // x y z turn the whole thing.
  twist(notation: string, { fast = false } = {}): this {
    if (this.#celebrating || this.#resetting || this.#broken) return this;
    return this.#enqueue(notation, fast, false);
  }

  twistSlice(axis: number, layer: number, turns = 1, { fast = false } = {}): this {
    if (this.#celebrating || this.#resetting || this.#broken) return this;
    const layers = this.puzzle.axisLayers[axis];
    const clamped = layers.reduce((best, l) => (Math.abs(l - layer) < Math.abs(best - layer) ? l : best));
    const step = this.puzzle.axisStep[axis];
    const effectiveTurns = step === 2 && Math.abs(turns) === 1 ? Math.sign(turns) * 2 : turns;
    const twist: Twist = {
      axis,
      signs: this.puzzle.sliceSigns(clamped, axis),
      viewSign: clamped ? 0 : 1,
      angle: effectiveTurns * QUARTER,
    };
    this.#queue.push({ kind: 'twist', twist, fast, scramble: false });
    return this;
  }

  #enqueue(notation: string, fast: boolean, scramble: boolean): this {
    for (const [, prefix, raw, wideRaw, suffix] of notation.matchAll(MOVE)) {
      const whole = /^[xyz]$/i.test(raw);
      const letter = whole ? raw.toLowerCase() : raw.toUpperCase();
      const wide = Boolean(wideRaw);
      const depth = prefix ? Number(prefix) : 1;
      const reverse = !whole && !prefix && !wide && raw !== letter;
      const base = suffix === '2' ? 2 : suffix ? -1 : 1;
      const turns = base === 2 ? 2 : reverse ? -base : base;
      this.#queue.push({ kind: 'move', letter, turns, depth, wide, fast, scramble });
    }
    return this;
  }

  // Slide the outer layers between aligned (everything turns) and the ghost
  // offset (the only position in which the puzzle can be a cube).
  shift(): this {
    if (this.#celebrating || this.#resetting || this.#broken || !this.puzzle.ghosts.some((g) => Math.abs(g) > 1e-4)) return this;
    this.#queue.push({ kind: 'shift' });
    return this;
  }

  // Scramble to a random state, as a WCA competition's scrambles do. This
  // starts a fresh attempt: the move count restarts at zero and undo cannot
  // reach back into the shuffle.
  shuffle(): this {
    if (this.#celebrating || this.#resetting || this.#broken) return this;
    this.#queue.push({ kind: 'shuffle' });
    return this;
  }

  // Undo waits its turn in the queue like any other move, so it reverses
  // whichever of your moves was played last by the time it runs.
  undo(): this {
    if (this.#celebrating || this.#resetting || this.#broken) return this;
    this.#queue.push({ kind: 'undo' });
    return this;
  }

  // Play everything backwards to solved using easeInOutCubic, quickened to
  // take no longer than 24 moves would; over 24 moves it solves via the
  // parallel axial Ghost Cube solver instead. With `resetView` it is a
  // Purdubik-style parallel reset: opposite/disjoint layers on the same axis
  // turn simultaneously (via the 3×3 parallel axial solver or same-axis
  // history compression for any puzzle size) with zero dead frames between
  // turns, then the view and size glide home, and nothing interrupts it.
  // With `interrupt`, cancels queued/in-flight moves first.
  rewind({ resetView = false, interrupt = false } = {}): this {
    if (this.#celebrating || this.#resetting || this.#broken) return this;
    // Back to the view as well: that is a reset, and plays through.
    if (resetView) this.#resetting = true;
    if (interrupt) {
      this.skipOpening();
      this.#bursting = null;
      this.#strain = null;
      this.renderer.clearGhosts();
      // Already rewinding: just keep going and apply resetView on finish.
      if (this.#batch?.source === 'undo') {
        if (resetView) this.#batch.resetView = true;
        this.#queue = [];
        return this;
      }
      this.#queue = [];
      if (this.#batch) {
        // Cancel the in-flight shuffle cleanly: smoothly settle the partial
        // active turn back to 0° before starting the rewind.
        this.#batch = null;
        if (this.#active && Math.abs(this.#active.angle) > 1e-4) {
          const from = this.#active.angle;
          this.#motion = {
            from, to: 0, start: performance.now(),
            duration: clamp(Math.abs(from) / QUARTER * 140, 40, 120),
            easing: ease.out, record: null, flair: false, source: 'undo',
          };
        } else {
          this.#active = this.#motion = null;
        }
      } else if (this.#active && this.#motion && Math.abs(this.#active.angle) > 1e-4) {
        // An ordinary move is mid-turn: let it settle smoothly back to 0° first.
        const from = this.#active.angle;
        this.#motion = {
          from, to: 0, start: performance.now(),
          duration: clamp(Math.abs(from) / QUARTER * 140, 40, 120),
          easing: ease.out, record: null, flair: false, source: 'undo',
        };
      }
    }
    this.#queue.push({ kind: 'rewind', resetView });
    return this;
  }

  // Play the opening again, whatever is going on now (except an active celebration).
  playOpening(): this {
    if (this.#celebrating || this.#resetting) return this;
    if (this.#broken) {
      this.#broken.dispose();
      this.#broken = null;
      this.#emit('repaired');
    }
    // An opening already under way is simply replaced: it does not end, so
    // nothing is told that it has.
    this.#opening = null;
    // Said before anything is touched, so that whoever is staging the puzzle
    // (the story, say) can let go of it while there is still no opening for
    // their tidying up to cut short.
    this.#emit('opening');
    this.reset();
    this.#looks = null;
    this.#bursting = null;
    this.#strain = null;
    this.#celebrating = null;
    this.#clearShuffle();
    this.#viewMotion = null;
    this.#liveRaw = 0;
    this.#livePhase = 0;
    this.renderer.clearGhosts();
    this.view = this.views.cube;
    this.#opening = { start: null };
    return this;
  }

  // Cut the opening short, straight to the puzzle at rest. Says whether there was one to cut.
  skipOpening(): boolean {
    return this.#endOpening(false);
  }

  #endOpening(finished: boolean): boolean {
    if (!this.#opening) return false;
    this.#opening = null;
    if (!finished) {
      this.#bursting = null;
      this.renderer.clearGhosts();
    }
    this.#dirty = true;
    this.#emit('opened', { finished });
    return true;
  }

  // ───── Staging, for telling the puzzle's story ─────

  // Show pieces other than as they are: each as `look` has it, anything left
  // out going back to normal (as far apart as the explode setting, and
  // solid). They ease there over `duration` milliseconds.
  stage(look: (piece: Piece) => Look, duration = 600): void {
    const now = performance.now();
    const current = this.#looksAt(now);
    this.#looks = this.puzzle.pieces.map((piece, p) => {
      const { spread = this.explode, opacity = 1 } = look(piece);
      return {
        spread: { from: current?.[p].spread ?? this.explode, to: spread, start: now, duration },
        opacity: { from: current?.[p].opacity ?? 1, to: opacity, start: now, duration },
      };
    });
    this.#dirty = true;
  }

  // Turn the whole view about one of the screen's axes, by any angle,
  // starting smoothly from wherever the puzzle currently sits.
  spin(axis: Vec3, angle: number, duration: number, easing: Easing = ease.smooth): void {
    if (this.#celebrating || this.#resetting || this.repairing) return;
    this.#viewMotion = { from: this.view, axis, angle, start: performance.now(), duration, easing };
  }

  // A pulse: the puzzle briefly winds up, every piece breathes out from the
  // middle and draws smoothly back in, and a subtle silhouette echo radiates
  // behind it. See `burstAt`.
  burst(strength = BURST): void {
    if (this.#celebrating || this.#resetting) return;
    this.#bursting = { start: performance.now(), strength, ghosted: false };
    this.#dirty = true;
  }

  // Play the solved celebration animation: counter-rotating layers, whole-cube
  // 3D rotation & oscillation, and rhythmic piece pulses. Cannot be interrupted
  // once started.
  celebrate(): this {
    if (this.#celebrating || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return this;
    this.#viewMotion = null;
    this.#bursting = null;
    this.#strain = null;
    this.#celebrating = { start: performance.now(), view: this.view, echoes: 0 };
    this.#dirty = true;
    return this;
  }

  #looksAt(now: number): { spread: number; tumble: null; opacity: number }[] | null {
    return this.#looks && this.#looks.map(({ spread, opacity }) =>
      ({ spread: tweened(spread, now), tumble: null, opacity: tweened(opacity, now) }));
  }

  reset(): void {
    if (this.#celebrating || this.#resetting) return;
    this.skipOpening();
    this.#queue = [];
    this.#batch = null;
    this.history.length = 0;
    this.#earlier.length = 0;
    this.#active = this.#motion = null;
    this.#bursting = null;
    this.#strain = null;
    this.#clearShuffle();
    this.renderer.clearGhosts();
    this.puzzle.reset();
    this.#wasSolved = true;
    this.#homeView = this.views.cube;
    this.#glideTo(this.#homeView);
    this.#changed('reset');
  }

  setView(name: ViewName, duration = 700): void {
    if (this.#celebrating || this.#resetting || this.repairing) return;
    this.#glideTo(this.views[name], duration);
  }

  // Reassemble a broken cube smoothly back into its pre-break state.
  repair(): void {
    if (!this.#broken || this.#broken.repairing) return;
    // Stop any in-flight roll/pitch motion so repair starts from the exact current pose.
    this.#viewMotion = null;
    this.#broken.startRepair(
      performance.now(),
      this.#reducedMotion.matches,
    );
    this.#emit('repairing');
    this.#dirty = true;
  }

  // Back to the view it starts in, as far as the layers turned since allow
  // (see #homeView): the angle, the size, and the way up it spins about.
  realign(): void {
    if (this.#celebrating || this.#resetting || this.#broken) return;
    this.#glideTo(this.#homeView);
    this.zoomTo(1);
  }
  // The end of a reset: solved, so all the way back to the view it starts in.
  #home(): void {
    this.#homeView = this.views.cube;
    this.#glideTo(this.#homeView, 450);
    this.zoomTo(1, 450);
  }

  // Glide to `target`, the way up it spins about pointing on the screen as it
  // did in the view it starts in.
  #glideTo(target: Mat3, duration = 700): void {
    this.spinUp = normalize(mat3.apply(mat3.transpose(target), mat3.apply(this.views.cube, this.homeUp)));
    const { axis, angle } = mat3.axisAngle(mat3.mul(target, mat3.transpose(this.view)));
    if (angle < 1e-4) {
      this.#viewMotion = null;
      this.view = target;
      this.#dirty = true;
      return;
    }
    this.#viewMotion = { from: this.view, axis, angle, start: performance.now(), duration, easing: ease.inOut };
  }

  orbit(dx: number, dy: number): void {
    if (this.#celebrating || this.#resetting) return;
    if (this.repairing) {
      if (dx) this.spinTurntable(dx);
      return;
    }
    this.#viewMotion = null;
    this.view = mat3.orthonormalize(mat3.mul(mat3.mul(rotX(dy), rotY(dx)), this.view));
    this.#dirty = true;
  }

  // Horizontal turntable spin while broken or repairing: rotates both the main
  // cube view and the floor turntable about the studio vertical axis so fallen
  // and climbing cubies spin cleanly with the scene without tilting or rolling.
  spinTurntable(deltaYaw: number): void {
    if (this.#celebrating || this.#resetting) return;
    this.#viewMotion = null;
    if (this.#broken) {
      this.view = mat3.orthonormalize(mat3.mul(mat3.rotation(this.#broken.studioUpView, deltaYaw), this.view));
      this.#broken.addTurntableYaw(deltaYaw);
      this.#dirty = true;
      return;
    }
    this.view = mat3.orthonormalize(mat3.mul(rotY(deltaYaw), this.view));
    this.#dirty = true;
  }

  // Turn the whole puzzle about `axis`, one of its own, wherever that points
  // on the screen now.
  turnAbout(axis: Vec3, angle: number): void {
    if (this.#celebrating || this.#resetting || this.repairing) return;
    this.#viewMotion = null;
    this.view = mat3.orthonormalize(mat3.mul(this.view, mat3.rotation(axis, angle)));
    this.#dirty = true;
  }

  // Reset the turntable spin axis to straight up on the screen without moving
  // the puzzle itself (used by the resetting Steady turntable orbit mode).
  resetSpinUp(): void {
    this.spinUp = normalize(mat3.apply(mat3.transpose(this.view), AXES[1]));
  }

  // Turn the whole puzzle about the line of sight, by `angle` clockwise on the screen.
  turnView(angle: number): void {
    if (this.#celebrating || this.#resetting || this.repairing) return;
    this.#viewMotion = null;
    const onScreen = mat3.apply(this.view, this.spinUp);
    this.view = mat3.orthonormalize(mat3.mul(mat3.rotation(AXES[2], -angle), this.view));
    this.spinUp = normalize(mat3.apply(mat3.transpose(this.view), onScreen));
    this.#dirty = true;
  }
  // Quarter turn of the whole view about a screen axis (arrow keys), the way
  // up it spins about staying where it points.
  roll(axis: number, quarters: number): void {
    if (this.#celebrating || this.#resetting) return;
    if (this.repairing && axis !== 1) return;
    const from = this.#viewMotion ? this.#viewAt(this.#viewMotion, 1) : this.view;
    const spinOnScreen = this.#viewMotion?.spinOnScreen ?? mat3.apply(from, this.spinUp);
    if (this.#broken && axis === 1) {
      const yawFrom = this.#viewMotion?.yaw
        ? this.#viewMotion.yaw.from + this.#viewMotion.yaw.delta
        : this.#broken.turntableYaw;
      const delta = quarters * QUARTER;
      this.#viewMotion = {
        from,
        axis: this.#broken.studioUpView,
        angle: delta,
        start: performance.now(),
        duration: 350,
        easing: ease.inOut,
        spinOnScreen,
        yaw: { from: yawFrom, delta },
      };
      return;
    }
    this.#viewMotion = { from, axis: AXES[axis], angle: quarters * QUARTER, start: performance.now(), duration: 350, easing: ease.inOut, spinOnScreen };
  }

  setTheme(name: ThemeName): void { this.renderer.setTheme(name); this.#dirty = true; }
  setCustomTheme(custom: Partial<CustomTheme>): void {
    this.renderer.setCustomTheme(custom);
    this.#dirty = true;
  }
  toggleLogo(show?: boolean): boolean {
    this.renderer.showLogos = show ?? !this.renderer.showLogos;
    this.#dirty = true;
    return this.renderer.showLogos;
  }
  setExplode(amount: number): void {
    this.explode = clamp(amount, 0, 1.5);
    this.#updateFramingTarget();
    if (this.#looks) {
      const now = performance.now();
      for (const look of this.#looks) {
        look.spread = { from: this.explode, to: this.explode, start: now, duration: 0 };
      }
    }
    this.#dirty = true;
  }
  zoomBy(factor: number): void {
    if (this.#resetting) return;   // a reset eases the size back itself
    this.#zooming = null;
    this.renderer.setZoom(this.renderer.zoom * factor);
    this.#dirty = true;
  }
  // Ease to a zoom, rather than jump to it.
  zoomTo(zoom: number, duration = 600): void {
    // Already there: nothing to ease, and nothing (a reset) to wait on it.
    if (Math.abs(this.renderer.zoom - zoom) < 1e-4) {
      this.#zooming = null;
      return;
    }
    this.#zooming = { from: this.renderer.zoom, to: zoom, start: performance.now(), duration };
  }

  // ───── Dragging a layer ─────

  // `piece`, `face` and `point` come from the renderer's hit test; `drag` is the
  // pointer's travel so far in pixels; `rule` is how the layer to turn is
  // chosen (see turnFor). Returns false if nothing can respond.
  beginDrag(piece: number, point: Vec3, drag: Vec2, rule: DragRule = 'far', face?: number): boolean {
    if (this.busy) return false;
    this.#strain = null;
    const turn = this.turnFor(piece, point, drag, rule, face);
    if (!turn) return false;

    const { axis, speed, size } = turn;
    this.#grab = { piece, axis, row: turn.row, blocked: turn.blocked };
    if (turn.blocked) {
      this.#beginStrain(piece, axis, speed, size, drag);
      return true;
    }
    const layer = this.puzzle.pieces[piece].pos[axis];
    let dial: DragDial | undefined;
    if (this.renderer.focal > 0) {
      const toView = mat3.mul(this.view, this.puzzle.frame);
      const cMech = scale(AXES[axis], dot(point, AXES[axis]));
      const cView = mat3.apply(toView, cMech);
      const pView = mat3.apply(toView, point);
      const nView = normalize(mat3.apply(toView, AXES[axis]));
      const r0 = sub(pView, cView);
      const r0Sq = dot(r0, r0);
      const eyeDir = normalize(sub([0, 0, CAMERA], cView));
      const weight = smoothstep(0.24, 0.48, Math.abs(dot(nView, eyeDir)));
      if (weight > 0 && r0Sq > 1e-4) {
        dial = {
          cView,
          nView,
          r0,
          t0: cross(nView, r0),
          r0Sq,
          startScreen: this.renderer.project(pView),
          weight,
          prevPhi: 0,
          angle: 0,
        };
      }
    }
    this.#active = {
      axis,
      signs: this.puzzle.sliceSigns(layer, axis),
      viewSign: layer ? 0 : 1,
      angle: 0,
      perPixel: [speed[0] / (size * size), speed[1] / (size * size)],
      dial,
    };
    this.#dragging = true;
    this.moveDrag(drag);
    return true;
  }

  // The turn a drag on a piece asks for: the axis of the layer the piece is
  // in, how the grabbed point crosses the screen as it turns (`speed`, pixels
  // per radian, and its `size`), and whether the layers being out of
  // alignment blocks it. Nothing is changed. The rules it can go by:
  //
  //   match  The turn that would carry the point most nearly along the drag.
  //
  //   far    First the row the drag runs along, of the three through the
  //          piece (one along each axis, as the piece's layer sits). That row
  //          is in two layers, and it is the one further from the spot pressed
  //          (`cell`) that turns: pressing the near half to one center turns
  //          the other shared center (the halves meet along |p[a]|/dims[a] ==
  //          |p[b]|/dims[b], so diagonal Ghost Cube stickers naturally turn
  //          whichever center lies on the far side of the spot you pressed).
  //          Should the turn chosen hardly follow the drag as the puzzle is
  //          seen now, the other one of the two is taken, and failing that the
  //          closest match. A face the offset layers block strains against
  //          them, rather than giving way to the other.
  // `row` is the axis of the row the drag ran along, for the far side.
  turnFor(piece: number, point: Vec3, drag: Vec2, rule: DragRule = 'far', _face?: number): { axis: number; speed: Vec2; size: number; blocked: boolean; row: number | null } | null {
    const travel = Math.hypot(...drag);
    // How nearly a movement across the screen lies along the drag, either way: 1 is along it.
    const along = (v: Vec2): number => {
      const size = Math.hypot(...v);
      return size && travel ? Math.abs(drag[0] * v[0] + drag[1] * v[1]) / (size * travel) : 0;
    };
    const options = [0, 1, 2].map((axis) => {
      const speed = this.renderer.screenVelocity(point, axis);
      return { axis, speed, size: Math.hypot(...speed), match: along(speed) };
    });
    const hasSliceable = this.puzzle.dims.some((d) => d > 1);
    const eligible = (axis: number): boolean => !hasSliceable || this.puzzle.dims[axis] > 1;
    const eligibleOptions = options.filter((o) => eligible(o.axis));
    const reach = Math.max(...eligibleOptions.map((o) => o.size)) * 0.2;
    const usable = eligibleOptions.filter((o) => o.size > reach).sort((a, b) => b.match - a.match);
    let pick = usable.at(0);
    let rowAxis: number | null = null;
    let chosen = false;   // whether Far side chose between the row's two faces
    if (rule === 'far') {
      const { pos } = this.puzzle.pieces[piece];
      // An outer Y layer at the ghost offset sits turned, its rows with it.
      const sits = mat3.rotation(AXES[1], this.puzzle.baseAngle(1, pos[1]));
      const cell = mat3.apply(mat3.transpose(sits), point);
      const rows = [0, 1, 2].map((axis) => {
        const run = this.renderer.screenTravel(point, mat3.apply(sits, AXES[axis]));
        return { axis, size: Math.hypot(...run), match: along(run) };
      });
      const seen = Math.max(...rows.map((r) => r.size)) * 0.2;   // a row pointing at the eye has no direction to drag along
      const row = rows.filter((r) => r.size > seen).sort((a, b) => b.match - a.match)[0];
      rowAxis = row.axis;
      const [a, b] = [0, 1, 2].filter((axis) => axis !== row.axis);
      const { dims } = this.puzzle;
      // Turning about one of the two carries the spot along the row as fast as
      // the spot sits far along the other: so the further face from the spot
      // pressed goes first (normalized by axis span for non-cubic cuboids).
      const order = Math.abs(cell[b]) / dims[b] >= Math.abs(cell[a]) / dims[a] ? [a, b] : [b, a];
      const facePick = order.filter(eligible).map((axis) => options[axis]).find((o) => o.size > reach && o.match > FAR_MATCH);
      chosen = !!facePick;
      pick = facePick ?? pick;
    }
    if (pick && !this.puzzle.canTurn(pick.axis)) {
      // The layers are offset, so only the Y axis is free. Take it if the
      // drag plausibly meant that; otherwise engage blocked-layer tension so
      // the pushed cubies visibly stress and shift against the jammed cut.
      // Not once Far side has chosen its face: the other face of the row is
      // the one the press was nearer, and turning it instead would hide that
      // the layers are what is stopping the face asked for.
      const free = chosen ? undefined : usable.find((o) => o.axis === 1 && o.match > 0.5);
      if (!free) return { axis: pick.axis, speed: pick.speed, size: pick.size, blocked: true, row: rowAxis };
      pick = free;
    }
    return pick ? { axis: pick.axis, speed: pick.speed, size: pick.size, blocked: false, row: rowAxis } : null;
  }

  #beginStrain(grabbed: number, axis: number, speed: Vec2, size: number, drag: Vec2): void {
    // Compute each piece's actual placed centre (accounting for the Y offset)
    // so tension falls on the cubies physically being pushed and those jammed
    // across the misaligned cut boundary.
    const { radii } = this.puzzle;
    const placed = this.puzzle.pieces.map((p) => {
      const yAngle = this.puzzle.baseAngle(1, p.pos[1]);
      const pNorm: Vec3 = [
        radii[0] ? p.pos[0] / radii[0] : 0,
        radii[1] ? p.pos[1] / radii[1] : 0,
        radii[2] ? p.pos[2] / radii[2] : 0,
      ];
      return yAngle ? mat3.apply(mat3.rotation(AXES[1], yAngle), pNorm) : pNorm;
    });
    const grabSlice = placed[grabbed][axis];
    const axialSign = grabSlice > 0.35 ? 1 : grabSlice < -0.35 ? -1 : 0;
    const maxDim = Math.max(...this.puzzle.dims);
    const band = this.puzzle.is3x3 ? 0.6 : Math.min(0.6, 1.65 / maxDim);
    const weights = placed.map((pos, i) => {
      if (i === grabbed) return 1;
      const c = pos[axis];
      if (!this.puzzle.is3x3) {
        const dist = Math.abs(c - grabSlice);
        return dist <= band ? 1 : dist <= band * 2.1 ? 0.35 : 0;
      }
      if (axialSign > 0) return c > 0.35 ? 1 : c > -0.25 ? 0.35 : 0;
      if (axialSign < 0) return c < -0.35 ? 1 : c < 0.25 ? 0.35 : 0;
      return Math.abs(c) <= 0.35 ? 1 : Math.abs(c) <= 0.85 ? 0.35 : 0;
    });
    const axial = scale(AXES[axis], axialSign * 0.45);
    const dirs = placed.map((pos) => normalize(add(scale(normalize(pos), 0.7), axial)));
    this.#strain = {
      axis,
      perPixel: [speed[0] / (size * size), speed[1] / (size * size)],
      weights,
      dirs,
      angle: 0,
      raw: 0,
      lastDrag: [drag[0], drag[1]],
      lastMoveAt: performance.now(),
      speedPx: 0,
      stress: 0,
      preloadRequested: false,
      dragging: true,
      releaseAt: 0,
      releaseAngle: 0,
    };
    this.#dragging = true;
    this.#emit('blocked');
    this.#emit('strain', { active: true });
    this.moveDrag(drag);
  }

  get #usesBreakPhysics(): boolean {
    const { isCuboid, size } = this.puzzle;
    return !isCuboid && size >= 2 && size <= MAX_PHYSICS_CUBE_SIZE;
  }

  #triggerBreak(): void {
    const strain = this.#strain;
    if (!strain || this.#broken) return;
    let createSimulation: ((init: BreakInit) => BreakController) | undefined;
    if (this.#usesBreakPhysics) {
      createSimulation = getBreakPhysics()?.createBreakSimulation;
    } else {
      const { isCuboid, size } = this.puzzle;
      const bare = isCuboid ? getGhost2x2x3() : size % 2 === 0 ? getGhost4x4() : getGhost5x5();
      createSimulation = bare?.createBareMinimumBreak;
    }
    if (!createSimulation) return;
    const snapView = Math.abs(strain.angle) > 1e-5
      ? this.#turned(this.view, strain.axis, strain.angle * 0.18)
      : this.view;
    this.view = snapView;
    this.#strain = null;
    this.#dragging = false;
    this.#looks = null;
    this.#bursting = null;
    this.#active = null;
    this.#motion = null;
    this.#batch = null;
    this.#queue = [];
    const init = {
      puzzle: this.puzzle,
      view: snapView,
      explode: this.explode,
      strainAxis: strain.axis,
      strainAngle: strain.angle,
      strainWeights: strain.weights,
      strainDirs: strain.dirs,
      middles: this.renderer.middles,
      corners: this.renderer.corners,
    };
    this.#broken = createSimulation(init);
    this.#emit('strain', { active: false });
    this.#emit('broken');
    this.#dirty = true;
  }

  moveDrag(drag: Vec2): void {
    if (this.#strain?.dragging) {
      const strain = this.#strain;
      const now = performance.now();
      const dtMs = Math.max(8, now - strain.lastMoveAt);
      const stepPx = Math.hypot(drag[0] - strain.lastDrag[0], drag[1] - strain.lastDrag[1]);
      const instSpeed = (stepPx / dtMs) * 1000;
      strain.speedPx = strain.speedPx * 0.55 + instSpeed * 0.45;
      strain.lastDrag = [drag[0], drag[1]];
      strain.lastMoveAt = now;
      const { perPixel } = strain;
      const raw = drag[0] * perPixel[0] + drag[1] * perPixel[1];
      strain.raw = raw;
      // Rubbery physical resistance: yields smoothly at first, then hits a firm stop;
      // extra yield builds as deliberate breaking stress rises.
      const yieldCap = STRAIN_MAX * (1 + 0.45 * strain.stress * strain.stress);
      strain.angle = yieldCap * Math.tanh(raw / (STRAIN_MAX * 2.2));
      this.#dirty = true;
      return;
    }
    const perPixel = this.#active?.perPixel;
    if (!this.#active || !perPixel) return;
    const linAngle = drag[0] * perPixel[0] + drag[1] * perPixel[1];
    const dial = this.#active.dial;
    if (dial && this.renderer.focal > 0) {
      const rx = (dial.startScreen[0] + drag[0]) / this.renderer.focal;
      const ry = -(dial.startScreen[1] + drag[1]) / this.renderer.focal;
      const { cView, nView, r0, t0, r0Sq } = dial;
      const denom = nView[0] * rx + nView[1] * ry - nView[2];
      let u = 0;
      if (Math.abs(denom) > 1e-4) {
        const t = (nView[0] * cView[0] + nView[1] * cView[1] + nView[2] * (cView[2] - CAMERA)) / denom;
        if (t > 0) {
          const wx = rx * t - cView[0];
          const wy = ry * t - cView[1];
          const wz = (CAMERA - t) - cView[2];
          u = (wx * r0[0] + wy * r0[1] + wz * r0[2]) / r0Sq;
          const v = (wx * t0[0] + wy * t0[1] + wz * t0[2]) / r0Sq;
          if (Math.hypot(u, v) > 0.08) {
            const phi = Math.atan2(v, u);
            const delta = phi - dial.prevPhi;
            dial.angle += Math.atan2(Math.sin(delta), Math.cos(delta));
            dial.prevPhi = phi;
          }
        }
      }
      let chosenDial = dial.angle;
      // Preserve straight-line tangent swipes (including 180° swipes) when the
      // cursor stays on the start side instead of curving around the face center.
      if (
        Math.abs(dial.angle) < Math.PI * 0.52
        && u > 0
        && dial.angle * linAngle > 0
        && Math.abs(linAngle) > Math.abs(dial.angle)
      ) {
        const straight = smoothstep(0.15, 0.75, u) * smoothstep(0.5, 1.35, Math.abs(linAngle));
        chosenDial = dial.angle + (linAngle - dial.angle) * straight;
      }
      this.#active.angle = linAngle + (chosenDial - linAngle) * dial.weight;
    } else {
      this.#active.angle = linAngle;
    }
    this.#dirty = true;
  }

  endDrag(): void {
    if (!this.#dragging) return;
    this.#dragging = false;
    if (this.#strain?.dragging) {
      this.#strain.dragging = false;
      this.#strain.releaseAt = performance.now();
      this.#strain.releaseAngle = this.#strain.angle;
      this.#emit('strain', { active: false });
      this.#dirty = true;
      return;
    }
    if (!this.#active) return;
    const { axis, signs, angle } = this.#active;
    let to = this.puzzle.nearestRest(axis, signs, angle);
    if (to === 0 && this.puzzle.axisStep[axis] === 2 && Math.abs(angle) > QUARTER * 0.5) {
      to = Math.sign(angle) * this.puzzle.stepAngle(axis);
    }
    const maxDuration = this.puzzle.axisStep[axis] > 1 ? 380 : 300;
    const duration = clamp(Math.abs(to - angle) / QUARTER * 300, 80, maxDuration);
    const record = Math.abs(to) > 1e-6 ? this.history : null;
    this.#motion = { from: angle, to, start: performance.now(), duration, easing: ease.out, record, flair: false, source: 'player' };
  }

  // Grab and physically move any cubie during the broken phase (disabled during repair).
  beginBrokenGrab(piece: number, screenXY: Vec2): boolean {
    if (!this.#broken || this.#broken.repairing || !this.renderer.focal) return false;
    return this.#broken.beginGrab(piece, screenXY, this.renderer.focal);
  }

  moveBrokenGrab(screenXY: Vec2): void {
    if (!this.#broken || this.#broken.repairing || !this.renderer.focal) return;
    this.#broken.moveGrab(screenXY, this.renderer.focal);
    this.#dirty = true;
  }

  endBrokenGrab(): void {
    if (!this.#broken) return;
    this.#broken.endGrab();
  }

  // ───── Internals ─────

  // Which mechanism axes currently read as right, up and front on screen.
  // While the view is gliding somewhere, that is how they will read when it
  // gets there: a letter pressed part-way is not read against a view that is
  // only passing through.
  facing(): FacingFrame {
    const view = this.#viewMotion ? this.#viewAt(this.#viewMotion, 1) : this.view;
    const m = mat3.mul(view, this.puzzle.frame);   // columns: mechanism axes in view space
    const score = (p: number[]) => Math.abs(m[p[0]]) + Math.abs(m[3 + p[1]]) + Math.abs(m[6 + p[2]]);
    const best = PERMUTATIONS.reduce((a, b) => (score(b) > score(a) ? b : a));
    const face = (row: number): Facing => ({ axis: best[row], sign: Math.sign(m[row * 3 + best[row]]) || 1 });
    return { R: face(0), U: face(1), F: face(2) };
  }

  // Turn a notation letter into a twist, using the current view.
  #resolve(letter: string, turns: number, depth = 1, wide = false): Twist {
    const facing = this.facing();
    const stepAngle = (axis: number): number => {
      const step = this.puzzle.axisStep[axis];
      const effectiveTurns = step === 2 && Math.abs(turns) === 1 ? Math.sign(turns) * 2 : turns;
      return effectiveTurns * QUARTER;
    };
    const outer = (face: Facing, side: number): Twist => {   // side: +1 for the named face, -1 for its opposite
      const sign = face.sign * side;
      const n = this.puzzle.dims[face.axis];
      const radius = this.puzzle.radii[face.axis];
      const angle = stepAngle(face.axis);
      if (n === 1) {
        return { axis: face.axis, signs: [], viewSign: 1, angle: -sign * angle };
      }
      if (n > 3) {
        if (wide) {
          const w = clamp(depth === 1 ? 2 : depth, 2, n - 1);
          const turned = new Set<number>();
          for (let k = 0; k < w; k++) turned.add(sign * (radius - k));
          if (turned.has(0)) {
            // Turning layers that include the fixed centre slice 0 = rotate whole puzzle + counter-rotate the rest.
            const signs = this.puzzle.zeroSigns(face.axis);
            for (const layer of this.puzzle.axisNonCenter[face.axis]) {
              if (!turned.has(layer)) signs[this.puzzle.signSlot(layer, face.axis)] = -1;
            }
            return { axis: face.axis, signs, viewSign: 1, angle: -sign * angle };
          }
          const signs = this.puzzle.zeroSigns(face.axis);
          for (const layer of turned) signs[this.puzzle.signSlot(layer, face.axis)] = 1;
          return { axis: face.axis, signs, viewSign: 0, angle: -sign * angle };
        }
        const d = clamp(depth, 1, n);
        const layer = sign * (radius - (d - 1));
        if (layer === 0) {
          return { axis: face.axis, signs: this.puzzle.sliceSigns(0, face.axis), viewSign: 1, angle: sign * angle };
        }
        return { axis: face.axis, signs: this.puzzle.sliceSigns(layer, face.axis), viewSign: 0, angle: -sign * angle };
      }
      return { axis: face.axis, signs: this.puzzle.sliceSigns(sign * radius, face.axis), viewSign: 0, angle: -sign * angle };
    };
    const slice = (face: Facing, direction: number): Twist => {
      const n = this.puzzle.dims[face.axis];
      const angle = stepAngle(face.axis);
      if (n <= 2) {
        return { axis: face.axis, signs: this.puzzle.zeroSigns(face.axis), viewSign: 1, angle: direction * face.sign * angle };
      }
      if (n % 2 === 0) {
        const signs = this.puzzle.zeroSigns(face.axis);
        signs[this.puzzle.signSlot(-0.5, face.axis)] = 1;
        signs[this.puzzle.signSlot(0.5, face.axis)] = 1;
        return { axis: face.axis, signs, viewSign: 0, angle: direction * face.sign * angle };
      }
      return { axis: face.axis, signs: this.puzzle.sliceSigns(0, face.axis), viewSign: 1, angle: direction * face.sign * angle };
    };
    const whole = (face: Facing): Twist =>
      ({ axis: face.axis, signs: this.puzzle.zeroSigns(face.axis), viewSign: 1, angle: -face.sign * turns * QUARTER });
    switch (letter) {
      case 'R': return outer(facing.R, 1);
      case 'L': return outer(facing.R, -1);
      case 'U': return outer(facing.U, 1);
      case 'D': return outer(facing.U, -1);
      case 'F': return outer(facing.F, 1);
      case 'B': return outer(facing.F, -1);
      case 'M': return slice(facing.R, 1);    // follows L
      case 'E': return slice(facing.U, 1);    // follows D
      case 'S': return slice(facing.F, -1);   // follows F
      case 'x': return whole(facing.R);
      case 'y': return whole(facing.U);
      default: return whole(facing.F);
    }
  }

  // The twist that brings offset layers back into line (or, from aligned,
  // puts every ghosted layer back at its solved offset). On 3×3, where both
  // outer layers share one angle, the outer layers stay visually steady while
  // the middle turns; on 5×5, all four staggered Y layers glide simultaneously.
  #shiftTwist(): Twist {
    const { offset, ghosts, aligned } = this.puzzle;
    if (this.puzzle.is3x3) {
      const [bottom, top] = offset;
      const g = this.puzzle.ghost;
      if (bottom === top) return { axis: 1, signs: this.puzzle.outerSigns(-1, -1), viewSign: 1, angle: bottom ? g : -g };
      return { axis: 1, signs: this.puzzle.outerSigns(-bottom, -top), viewSign: 0, angle: g };
    }
    const deltas = ghosts.map((g, s) => {
      if (Math.abs(g) < 1e-4) return 0;
      return aligned ? g : (offset[s] ? -g : 0);
    });
    const maxAbs = Math.max(0, ...deltas.map(Math.abs));
    if (maxAbs < 1e-4) {
      return { axis: 1, signs: this.puzzle.zeroSigns(), viewSign: 0, angle: 0 };
    }
    return {
      axis: 1,
      signs: deltas.map((d) => d / maxAbs),
      viewSign: 0,
      angle: maxAbs,
    };
  }

  #startBatch(
    now: number,
    moves: Twist[],
    record: Twist[] | null,
    source: MoveSource,
    resetView: boolean,
    capAt24: boolean,
  ): void {
    if (!moves.length) {
      if (resetView) this.#home();
      this.#changed(source);
      return;
    }
    const weights = moves.map(moveWeight);
    const totalW = weights.reduce((a, b) => a + b, 0);
    const cuts = [0];
    let acc = 0;
    for (const w of weights) { acc += w; cuts.push(acc / totalW); }
    cuts[cuts.length - 1] = 1;

    let effW = totalW;
    if (capAt24) {
      const turns = moves.filter(isLayerTurn).length;
      if (turns > REWIND_CAP_MOVES) effW = Math.min(totalW * (REWIND_CAP_MOVES / turns), REWIND_MAX_WEIGHT);
    }
    const duration = this.speed * (0.56 + 0.44 * effW);
    this.#batch = { moves, cuts, index: 0, start: now, duration, record, source, resetView };
    this.#active = { ...moves[0], angle: 0 };
    this.#dirty = true;
    this.#changed(source);
  }

  // Prepare a 3×3 Parallel Axial WCA random-state scramble off the main thread
  // via the shared solver worker before starting the shuffle queue.
  #prepareShuffle(item: Extract<Queued, { kind: 'shuffle' }>): boolean {
    if (item.solving) return false;
    if (item.moves || !this.puzzle.is3x3) return true;
    const pending = requestParallelScramble(this.puzzle);
    if (!pending) {
      item.moves = randomStateScrambleParallel(this.puzzle);
      return true;
    }
    item.solving = true;
    void pending.then((moves) => {
      if (this.#queue[0] !== item) return;
      item.moves = moves;
      item.solving = false;
    }, () => {
      // The worker client disables a failed worker. The next tick uses the local solver.
      if (this.#queue[0] === item) item.solving = false;
    });
    return false;
  }

  // Each turn of a shuffle plays quickly, eased in and out with zero dead frames.
  // For 3×3, a shuffle plays a WCA Regulation 4b3 random-state scramble using
  // Purdubik-style parallel axial turns: corners and edges end in an exact
  // uniformly random reachable state (>= 2 moves from solved) in ~17 parallel steps.
  #startShuffle(now: number, precomputed?: Twist[]): void {
    this.#clearShuffle();
    this.#earlier.push(...this.history.splice(0));
    const moves: Twist[] = [];
    if (!this.puzzle.aligned) moves.push(this.#shiftTwist());
    if (this.puzzle.is3x3) {
      moves.push(...(precomputed ?? randomStateScrambleParallel(this.puzzle)));
    } else if (this.puzzle.isCuboid) {
      const modCuboid = getGhost2x2x3();
      if (modCuboid) moves.push(...modCuboid.scrambleCuboid(this.puzzle));
    } else if (this.puzzle.size % 2 === 0) {
      const modEven = getGhost4x4();
      if (modEven) moves.push(...modEven.scrambleEven(this.puzzle));
    } else {
      const modOdd = getGhost5x5();
      if (modOdd) moves.push(...modOdd.scrambleOdd(this.puzzle));
    }
    this.#queue.unshift(...moves.map((twist): Queued => ({ kind: 'twist', twist, fast: true, scramble: true })));
    this.#changed('scramble');
    this.#next(now);
  }

  // Reverse a recorded twist history for reset and compress consecutive moves
  // on the same axis into simultaneous parallel multi-layer turns (works on
  // 3×3 as well as 2×2, 4×4, 5×5, and arbitrary cuboids).
  #reversedResetMoves(all: readonly Twist[]): Twist[] {
    const reversed = all
      .filter((tw) => tw.signs.some(Boolean))
      .reverse()
      .map((tw) => ({ ...tw, angle: -tw.angle }));
    return compressParallelTwists(this.puzzle, reversed);
  }

  #prepareRewind(item: Extract<Queued, { kind: 'rewind' }>): boolean {
    if (item.solving) return false;
    if (item.solution || !this.puzzle.is3x3 || this.puzzle.isSolved()) return true;
    const all = [...this.#earlier, ...this.history];
    if (item.resetView) {
      if (all.length && this.#reversedResetMoves(all).filter(isLayerTurn).length <= RESET_SOLVE_AFTER) return true;
    } else if (all.length && all.filter(isLayerTurn).length <= REWIND_SOLVE_AFTER) {
      return true;
    }

    // Keep this item at the head of the queue until the parallel axial solution is ready.
    // Reset, size changes, and interrupting rewinds can discard the item.
    const pending = requestResetSolution(this.puzzle);
    if (!pending) {
      item.solution = solveGhostCubeParallel(this.puzzle);
      return true;
    }
    item.solving = true;
    void pending.then((solution) => {
      if (this.#queue[0] !== item) return;
      item.solution = solution;
      item.solving = false;
    }, () => {
      // The worker client disables a failed worker. The next tick uses the local solver.
      if (this.#queue[0] === item) item.solving = false;
    });
    return false;
  }

  #startRewind(now: number, resetView: boolean, solution?: Twist[]): void {
    this.#clearShuffle();
    const all = [...this.#earlier, ...this.history];
    this.history.length = 0;
    this.#earlier.length = 0;
    if (this.puzzle.isSolved()) {
      this.#wasSolved = true;
      if (resetView) this.#home();
      this.#changed('reset');
      return;
    }
    let moves: Twist[];
    if (resetView) {
      const historyMoves = all.length ? this.#reversedResetMoves(all) : null;
      if (solution) {
        const solvedMoves: Twist[] = [];
        if (!this.puzzle.aligned) solvedMoves.push(this.#shiftTwist());
        solvedMoves.push(...solution);
        solvedMoves.push({ axis: 1, signs: this.puzzle.outerSigns(-1, -1), viewSign: 1, angle: -this.puzzle.ghost });
        const solvedCost = twistExecutionCost(solvedMoves);
        const historyCost = historyMoves ? twistExecutionCost(historyMoves) : Infinity;
        // Prefer the parallel axial solution whenever it is faster or within 5% of
        // parallel-compressed history (maximizing simultaneous opposite-face turns).
        moves = solvedCost <= historyCost * 1.05 ? solvedMoves : historyMoves!;
      } else {
        moves = historyMoves ?? [];
      }
      // Play each parallel turn starting from `resetStartSpeed`, accelerating
      // after `resetSteady` steps by `resetRamp` down to `resetFloorRatio` with
      // zero dead frames between steps, and a crisp mechanical beat for the final ghost lock-in.
      const steady = Math.round(clamp(this.resetSteady, RESET_STEADY_MIN, RESET_STEADY_MAX));
      const ramp = clamp(this.resetRamp, RESET_RAMP_MIN, RESET_RAMP_MAX);
      const floor = clamp(this.resetFloorRatio, RESET_FLOOR_RATIO_MIN, RESET_FLOOR_RATIO_MAX);
      const pace = (tw: Twist, i: number) =>
        i === moves.length - 1 && !isLayerTurn(tw) ? RESET_LOCK_PACE : resetShape(i, steady, ramp, floor);
      this.#queue.unshift(...moves.map((twist, i): Queued => ({ kind: 'back', twist, pace: pace(twist, i) })), { kind: 'home' });
      this.#changed('reset');
      this.#next(now);
      return;
    }
    if (solution) {
      moves = [];
      if (!this.puzzle.aligned) moves.push(this.#shiftTwist());
      moves.push(...solution);
      moves.push({ axis: 1, signs: this.puzzle.outerSigns(-1, -1), viewSign: 1, angle: -this.puzzle.ghost });
    } else {
      moves = all.reverse().map((tw) => ({ ...tw, angle: -tw.angle }));
    }
    this.#startBatch(now, moves, null, 'undo', false, true);
  }

  // Start playing the next thing in the queue.
  #next(now: number): void {
    const item = this.#queue[0];
    if (
      !item
      || (item.kind === 'shuffle' && !this.#prepareShuffle(item))
      || (item.kind === 'rewind' && !this.#prepareRewind(item))
    ) return;
    this.#queue.shift();
    let twist: Twist, fast = false, scramble = false, undo = false, isReset = false, pace = 1;
    switch (item.kind) {
      case 'shuffle':
        this.#startShuffle(now, item.moves);
        return;
      case 'rewind':
        this.#startRewind(now, item.resetView, item.solution);
        return;
      case 'back':
        twist = item.twist;
        fast = undo = isReset = true;
        pace = item.pace;
        break;
      case 'home':
        this.#home();
        this.#changed('reset');
        return;
      case 'undo': {
        const last = this.history.pop();
        if (!last) { this.#changed('undo'); return; }
        twist = { ...last, angle: -last.angle };
        undo = true;
        break;
      }
      case 'move':
        twist = this.#resolve(item.letter, item.turns, item.depth, item.wide);
        ({ fast, scramble } = item);
        break;
      case 'twist':
        ({ twist, fast, scramble } = item);
        break;
      case 'shift':
        twist = this.#shiftTwist();
        break;
    }
    if (!undo && twist.signs.some(Boolean) && !this.puzzle.canTurn(twist.axis)) {
      // Asked for a turn the offset layers block: line them up first. Lining
      // up turns the view, and with it which face reads as which, so a move
      // given as a letter waits as the letter, to be read against the puzzle
      // as it faces you once it is lined up. Otherwise the same letter twice
      // would turn one face before lining up and another after.
      this.#queue.unshift(item.kind === 'move' ? item : { kind: 'twist', twist, fast, scramble });
      twist = this.#shiftTwist();
    }
    const quarters = Math.max(0.5, Math.abs(twist.angle) / QUARTER);
    const express = this.flair && !fast;
    const baseMs = isReset
      ? clamp(this.resetStartSpeed, TURN_SPEED_MIN, TURN_SPEED_MAX) * pace
      : scramble
        ? clamp(this.shuffleSpeed, TURN_SPEED_MIN, TURN_SPEED_MAX)
        : (fast ? 0.44 : 1) * pace * this.speed;
    this.#active = { ...twist, angle: 0 };
    this.#motion = {
      from: 0, to: twist.angle, start: now, easing: express ? ease.whip : ease.inOut,
      record: undo ? null : scramble ? this.#earlier : this.history,
      duration: baseMs * quarters ** 0.7,
      flair: express,
      source: isReset ? 'reset' : undo ? 'undo' : scramble ? 'scramble' : 'player',
    };
  }

  #clearShuffle(): void {
    this.#shuffled = false;
    this.#manualTurns = 0;
    this.#manualAxes.clear();
  }

  #commitTwist(tw: Twist, record: Twist[] | null): void {
    const { axis, signs, viewSign, angle } = tw;
    this.puzzle.commit(axis, signs.map((s) => s * angle));
    if (viewSign) {
      this.view = this.#turned(this.view, axis, viewSign * angle);
      if (signs.some(Boolean)) this.#homeView = this.#turned(this.#homeView, axis, viewSign * angle);
      // A middle layer turns as the outer two turning back and the whole
      // puzzle forward, and x, y and z turn only the whole puzzle. Either
      // way the way up it spins about stays pointing where it did.
      this.spinUp = normalize(mat3.apply(mat3.transpose(this.#turn(axis, viewSign * angle)), this.spinUp));
      // A glide of the view that is under way carries the turn along with it.
      if (this.#viewMotion) this.#viewMotion.from = this.#turned(this.#viewMotion.from, axis, viewSign * angle);
    }
    record?.push({ axis, signs, viewSign, angle });
  }

  #finish(active: Active, record: Twist[] | null, source: MoveSource): void {
    const { signs, angle } = active;
    this.#commitTwist(active, record);
    // Start the cold solver off-thread while the player is building a history.
    if (record && this.puzzle.is3x3 && isLayerTurn(active)) prepareResetSolver();
    // Count deliberate manual layer turns (excluding pure whole-cube rotations
    // and layer-offset shifts) toward detecting a genuine hand scramble.
    if (source === 'player' && !this.flair && signs.some(Boolean) && Math.abs(angle) >= QUARTER - 0.1) {
      this.#manualTurns++;
      this.#manualAxes.add(active.axis);
    }
    this.#active = this.#motion = null;
    this.#changed(source);
  }

  #changed(source: MoveSource): void {
    this.#dirty = true;
    const solved = this.puzzle.isSolved();
    const turnableAxes = Math.max(1, this.puzzle.dims.filter((d) => d > 1).length);
    if (source === 'scramble' && !solved) {
      this.#shuffled = true;
    } else if (source === 'player' && !solved && !this.#shuffled && this.#manualTurns >= 8 && this.#manualAxes.size >= turnableAxes) {
      // Treat a sufficiently thorough manual scramble as shuffled.
      const moved = this.puzzle.pieces.filter((p) => !p.pos.every((v, i) => v === p.home[i])).length;
      const threshold = this.puzzle.is3x3 ? 16 : Math.max(5, Math.round(this.puzzle.pieces.length * 0.38));
      if (moved >= threshold) this.#shuffled = true;
    }
    if (!this.#queue.length) {
      // Only declare solved when a shuffled puzzle was completed by the
      // player's own moves (not rewind, undo, reset, or unshuffled tinkering).
      if (solved && !this.#wasSolved && this.#shuffled && source === 'player') {
        this.#clearShuffle();
        this.celebrate();
        this.#emit('solved');
      } else if (solved) {
        this.#clearShuffle();
      }
      this.#wasSolved = solved;
    }
    this.#emit('change', { solved });
  }

  // The whole puzzle's turn about one of its own axes, and `view` after it.
  #turn(axis: number, angle: number): Mat3 {
    const { frame } = this.puzzle;
    return mat3.mul(mat3.mul(frame, mat3.rotation(AXES[axis], angle)), mat3.transpose(frame));
  }
  #turned(view: Mat3, axis: number, angle: number): Mat3 {
    return mat3.orthonormalize(mat3.mul(view, this.#turn(axis, angle)));
  }

  #viewAt({ from, axis, angle, easing }: ViewMotion, t: number): Mat3 {
    return mat3.mul(mat3.rotation(axis, angle * easing(t)), from);
  }

  // Draw the opening as it stands at `now`, and end it when its time is up.
  // Returns false once there is no opening left to draw.
  #playOpening(now: number): boolean {
    const opening = this.#opening;
    if (!opening) return false;
    if (!this.renderer.focal) return true;   // nothing to draw in yet, so the clock has not started
    opening.start ??= now;
    const seconds = (now - opening.start) / 1000;
    if (seconds >= OPENING_SECONDS) {
      this.#endOpening(true);
      return false;
    }
    const { view, angles, staged, offset, shadow } = openingAt(seconds, this.puzzle, this.#homeView);
    this.renderer.render({ view, axis: 1, angles, explode: 0, staged, offset, shadow });
    return true;
  }

  #tick(now: number): void {
    if (this.#bootHolds.size > 0) return;
    const dt = this.#lastTick ? clamp((now - this.#lastTick) / 1000, 0, 0.05) : 0;
    this.#lastTick = now;

    // The zoom eases whatever else is going on, the opening included: a
    // story cut short by a new opening hands the zoom back while that plays.
    if (this.#zooming) {
      this.renderer.setZoom(tweened(this.#zooming, now));
      if (now >= this.#zooming.start + this.#zooming.duration) this.#zooming = null;
      this.#dirty = true;
    }
    // Smoothly glide the cube into the unobstructed viewport band when menus or popovers cover it.
    const curY = this.renderer.offsetY;
    const curS = this.renderer.fitScale;
    if (Math.abs(curY - this.#frameTargetY) > 0.1 || Math.abs(curS - this.#frameTargetScale) > 0.0008) {
      const instant = dt <= 0 || this.#reducedMotion.matches;
      const k = instant ? 1 : 1 - Math.exp(-dt * 14);
      const nextY = instant || Math.abs(curY - this.#frameTargetY) < 0.25
        ? this.#frameTargetY
        : curY + (this.#frameTargetY - curY) * k;
      const nextS = instant || Math.abs(curS - this.#frameTargetScale) < 0.0015
        ? this.#frameTargetScale
        : curS + (this.#frameTargetScale - curS) * k;
      if (this.renderer.setFraming(nextY, nextS)) this.#dirty = true;
    }
    // As of the last frame, whether the view is home, said when that changes.
    const home = this.atHome;
    if (home !== this.#wasHome) {
      this.#wasHome = home;
      this.#emit('home', { home });
    }
    // Until the opening is over nothing else moves: what is queued waits.
    if (this.#playOpening(now)) return;
    // Celebration plays uninterrupted to completion before anything else runs.
    if (this.#celebrating) {
      const cel = this.#celebrating;
      const seconds = (now - cel.start) / 1000;
      if (seconds >= CELEBRATE_SECONDS) {
        this.#celebrating = null;
        this.view = cel.view;
        this.#dirty = true;
      } else {
        const looks = this.#looksAt(now);
        const opacities = looks ? looks.map((l) => l.opacity) : null;
        const { view, angles, staged, offset } = celebrateAt(seconds, this.puzzle, cel.view, this.explode, opacities);
        this.renderer.render({ view, axis: 1, angles, explode: this.explode, staged, offset });
        while (cel.echoes < CELEBRATE_ECHOES.length && seconds >= CELEBRATE_ECHOES[cel.echoes]) {
          cel.echoes++;
          this.renderer.ghosts();
        }
        return;
      }
    }
    if (this.#viewMotion) {
      const t = clamp((now - this.#viewMotion.start) / this.#viewMotion.duration, 0, 1);
      this.view = mat3.orthonormalize(this.#viewAt(this.#viewMotion, t));
      const { spinOnScreen, yaw } = this.#viewMotion;
      if (spinOnScreen) this.spinUp = normalize(mat3.apply(mat3.transpose(this.view), spinOnScreen));
      if (yaw && this.#broken) {
        this.#broken.setTurntableYaw(yaw.from + yaw.delta * this.#viewMotion.easing(t));
      }
      if (t >= 1) this.#viewMotion = null;
      this.#dirty = true;
    }
    if (this.#broken) {
      if (!this.renderer.focal) return;
      this.renderer.tickAnimated(now);
      const angles = this.puzzle.layers.map((layer) => this.puzzle.baseAngle(1, layer));
      if (this.#broken.repairing) {
        const { staged: repStaged, done } = this.#broken.stepRepair(now, this.view);
        const floor = done ? undefined : this.#broken.floor;
        this.renderer.render({ axis: 1, angles, view: this.view, explode: this.explode, staged: repStaged, floor });
        if (done) {
          this.#broken = null;
          this.#dirty = true;
          this.#emit('repaired');
        }
        return;
      }
      const { staged: brokenStaged } = this.#broken.step(dt, this.view);
      this.renderer.render({ axis: 1, angles, view: this.view, explode: this.explode, staged: brokenStaged, floor: this.#broken.floor });
      return;
    }
    if (!this.#active && !this.#batch && this.#queue.length) {
      this.#strain = null;
      this.#next(now);
    }
    // Subtle clearance as a deliberate turn passes through mid-stroke.
    let parted = 0;
    if (this.#batch) {
      const batch = this.#batch;
      const t = clamp((now - batch.start) / batch.duration, 0, 1);
      const p = ease.inOut(t);
      const wasAligned = this.puzzle.aligned;
      while (batch.index < batch.moves.length && (t >= 1 || p >= batch.cuts[batch.index + 1])) {
        this.#commitTwist(batch.moves[batch.index], batch.record);
        batch.index++;
      }
      if (batch.index >= batch.moves.length) {
        this.#batch = null;
        this.#active = null;
        if (batch.resetView) this.#home();
        this.#changed(batch.source);
      } else {
        const lo = batch.cuts[batch.index], hi = batch.cuts[batch.index + 1];
        const tw = batch.moves[batch.index];
        this.#active = { ...tw, angle: tw.angle * clamp((p - lo) / (hi - lo), 0, 1) };
        if (this.puzzle.aligned !== wasAligned) this.#changed(batch.source);
      }
      this.#dirty = true;
    } else while (this.#motion && this.#active) {
      const { from, to, start, duration, easing, record, flair, source } = this.#motion;
      const t = duration > 0 ? clamp((now - start) / duration, 0, 1) : 1;
      this.#active.angle = t >= 1 ? to : from + (to - from) * easing(t);
      this.#dirty = true;
      if (flair) parted = 0.045 * Math.sin(Math.PI * t) ** 2;
      if (t < 1) break;
      const endedAt = Math.min(now, start + duration);
      const wasReset = source === 'reset';
      const wasScramble = source === 'scramble';
      this.#finish(this.#active, record, source);
      // Chain consecutive reset or scramble turns with zero dead frames
      // (sub-frame carryover) like a synchronized axial motion controller.
      const next = this.#queue[0];
      if (
        (wasReset && next && (next.kind === 'back' || next.kind === 'home'))
        || (wasScramble && next && next.kind === 'twist' && next.scramble)
      ) {
        this.#next(endedAt);
        continue;
      }
      break;
    }
    // A reset is over once its moves are played and the view is home, at its first size.
    if (this.#resetting && !this.#batch && !this.#active && !this.#queue.length && !this.#viewMotion && !this.#zooming) this.#resetting = false;
    // Pieces being staged, a pulse, blocked-layer strain, and liveness all move frame by frame.
    let staged: Staged[] | null = this.#looksAt(now);
    if (staged && this.#looks) {
      this.#dirty = true;
      const settled = this.#looks.every(({ spread, opacity }) =>
        now >= spread.start + spread.duration && now >= opacity.start + opacity.duration);
      // Once everything is back to normal there is nothing left to stage.
      if (settled && this.#looks.every(({ spread, opacity }) => spread.to === this.explode && opacity.to === 1)) this.#looks = null;
    }
    let strain = this.#strain;
    if (strain && strain.dragging) {
      // Decay smoothed drag speed once pointer pauses between events.
      const sinceMove = now - strain.lastMoveAt;
      if (sinceMove > 50) strain.speedPx *= Math.exp(-dt * 12);
      const load = Math.abs(strain.raw);
      const creeping = sinceMove <= 140 && strain.speedPx >= 5;
      if (creeping && load >= BREAK_MIN_RAW && strain.speedPx < BREAK_FAST_SPEED) {
        const slowFactor = clamp((BREAK_FAST_SPEED - strain.speedPx) / (BREAK_FAST_SPEED - BREAK_SLOW_SPEED), 0, 1);
        const loadFactor = clamp((load - BREAK_MIN_RAW) / 0.35 + 0.55, 0.55, 1.35);
        strain.stress = Math.min(1, strain.stress + dt * BREAK_DRAG_RATE * slowFactor * loadFactor);
      } else if (!creeping && load >= BREAK_HOLD_MIN_RAW) {
        strain.stress = Math.min(1, strain.stress + dt * BREAK_HOLD_RATE);
      } else if (load < BREAK_MIN_RAW * 0.8) {
        strain.stress = Math.max(0, strain.stress - dt * BREAK_DECAY_RATE);
      }
      const usesBreakPhysics = this.#usesBreakPhysics;
      if (usesBreakPhysics && strain.stress >= 0.15 && !strain.preloadRequested) {
        strain.preloadRequested = true;
        // Retry on break if preloading fails.
        void loadBreakPhysics().catch(() => {});
      }
      if (strain.stress >= 1) {
        if (!usesBreakPhysics || getBreakPhysics()) {
          this.#triggerBreak();
          return;
        }
        if (!this.#breakLoading) {
          this.#breakLoading = true;
          const pendingStrain = strain;
          void loadBreakPhysics().then(() => {
            this.#breakLoading = false;
            if (this.#strain === pendingStrain && pendingStrain.dragging && pendingStrain.stress >= 1) this.#triggerBreak();
          }, (error: unknown) => {
            this.#breakLoading = false;
            if (this.#strain !== pendingStrain) return;
            this.endDrag();
            console.warn('Could not load cube break physics.', error);
          });
        }
      }
      if (strain.stress > 0.15) {
        const yieldCap = STRAIN_MAX * (1 + 0.45 * strain.stress * strain.stress);
        const shudder = Math.sin(now * 0.085) * 0.022 * strain.stress * strain.stress;
        strain.angle = yieldCap * Math.tanh(strain.raw / (STRAIN_MAX * 2.2)) + shudder;
        this.#dirty = true;
      }
    } else if (strain && !strain.dragging) {
      const s = (now - strain.releaseAt) / 1000;
      if (s >= 0.32 || Math.abs(strain.releaseAngle) < 1e-4) {
        this.#strain = strain = null;
      } else {
        strain.angle = strain.releaseAngle * Math.exp(-16 * s) * Math.cos(22 * s);
      }
      this.#dirty = true;
    }
    let turned: Mat3 | null = null;   // a turn of the whole picture, on top of the view
    let ghosts = false;
    const burst = this.#bursting;
    const seconds = burst ? (now - burst.start) / 1000 : 0;
    if (burst && seconds >= BURST_SECONDS) {
      this.#bursting = null;
      this.#dirty = true;
    }
    // Smoothly ramp liveness in and out so swaying and breathing wake up and
    // settle back to exact rest without a single-frame jump.
    const prevLive = this.#liveRaw;
    if (this.lively) this.#liveRaw = Math.min(1, this.#liveRaw + dt / 0.95);
    else if (this.#liveRaw > 0) this.#liveRaw = Math.max(0, this.#liveRaw - dt / 0.85);
    const live = ease.smooth(this.#liveRaw);
    if (live > 0) {
      this.#livePhase += dt;
      this.#dirty = true;
    } else {
      this.#livePhase = 0;
      if (prevLive > 0) this.#dirty = true;
    }
    // Breathing: pieces part by a hair and close again, starting smoothly from zero.
    const breath = live * 0.009 * (1 - Math.cos(this.#livePhase * 1.65)) / 2;
    if (burst || parted || breath || strain) {
      // All of these are added to wherever the pieces are, staged or not.
      const from = staged;
      const strainLevel = strain ? clamp(Math.abs(strain.angle) / STRAIN_MAX, 0, 1.45) : 0;
      const crackBoost = strain?.dragging ? 1 + 0.9 * strain.stress * strain.stress : 1;
      staged = this.puzzle.pieces.map((piece, p): Staged => {
        const w = strain ? strain.weights[p] : 0;
        return {
          spread: (from?.[p].spread ?? this.explode) + parted + breath + (burst ? burst.strength * burstAt(seconds, piece) : 0),
          tumble: null,
          opacity: from?.[p].opacity ?? 1,
          turn: strain && w > 0 ? mat3.rotation(AXES[strain.axis], strain.angle * w) : null,
          nudge: strain && w > 0 ? scale(strain.dirs[p], STRAIN_SHIFT * strainLevel * crackBoost * w) : null,
        };
      });
      this.#dirty = true;
    }
    if (burst) {
      // The whole puzzle gently recoils with a pulse, proportional to its strength.
      turned = mat3.rotation(KICK_AXIS, KICK * kickAt(seconds) * (burst.strength / BURST));
      if (seconds >= SNAP && !burst.ghosted) {
        burst.ghosted = true;
        ghosts = true;
      }
    }
    if (live > 0) {
      // Swaying: a subtle degree or two about the screen's axes, starting from zero.
      const sway = mat3.mul(
        mat3.rotation(AXES[1], live * 1.75 * DEG * Math.sin(this.#livePhase * 1.1)),
        mat3.rotation(AXES[0], live * 0.95 * DEG * Math.sin(this.#livePhase * 0.74)),
      );
      turned = turned ? mat3.mul(turned, sway) : sway;
    }

    // Nothing to draw yet if the page is hidden or not laid out (no size).
    if (!this.renderer.focal) return;
    if (!this.#dirty) {
      this.renderer.tickAnimated(now);
      return;
    }
    this.#dirty = false;
    this.renderer.tickAnimated(now);

    const tw = this.#active;
    // The layers are drawn split along the axis of whatever is turning them.
    // A turn of the whole puzzle turns none: the layers stay as they rest,
    // split along Y, which is where an offset shows, and only the view moves.
    const turning = tw?.signs.some(Boolean) ? tw : null;
    const axis = turning ? turning.axis : 1;
    let view = tw?.viewSign ? this.#turned(this.view, tw.axis, tw.viewSign * tw.angle) : this.view;
    if (strain && Math.abs(strain.angle) > 1e-5) {
      view = this.#turned(view, strain.axis, strain.angle * 0.18);
    }
    this.renderer.render({
      axis,
      angles: this.puzzle.axisLayers[axis].map((layer) =>
        this.puzzle.baseAngle(axis, layer)
        + (turning && layer ? turning.signs[this.puzzle.signSlot(layer, axis)] * turning.angle : 0)),
      view: turned ? mat3.mul(turned, view) : view,
      explode: this.explode,
      staged: staged ?? undefined,
    });
    // Ghosts of the pieces go out as a burst throws them, drawn from where they have just been put.
    if (ghosts) this.renderer.ghosts();
  }
}
