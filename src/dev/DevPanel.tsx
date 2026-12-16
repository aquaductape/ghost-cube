// Dev-only settings overlay shown in the top-left while running `npm run dev`.
// Lazy-imported strictly behind `import.meta.env.DEV` so production builds exclude it.

import { For, Show, createEffect, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { Portal } from '@solidjs/web';
import { ORBIT_MODES, PICK_MODES } from '../controls';
import type { ControlSettings } from '../controls';
import {
  DEFAULT_RESET_FLOOR_RATIO,
  DEFAULT_RESET_RAMP,
  DEFAULT_RESET_START_SPEED,
  DEFAULT_RESET_STEADY,
  DEFAULT_SHUFFLE_SPEED,
  RESET_FLOOR_RATIO_MAX,
  RESET_FLOOR_RATIO_MIN,
  RESET_LOCK_PACE,
  RESET_RAMP_MAX,
  RESET_RAMP_MIN,
  RESET_STEADY_MAX,
  RESET_STEADY_MIN,
  TURN_SPEED_MAX,
  TURN_SPEED_MIN,
  resetShape,
} from '../cube';
import type { GhostCube } from '../cube';
import { add, mat3, scale, sub } from '../math';
import type { Vec2, Vec3 } from '../math';
import { AppContext } from '../state/app-context';
import type { PieceKind } from '../state/cube-store';
import { ariaBool } from '../ui/styles';
import { replayRepairJam } from './repair-repro';

const ORBIT_KEY = 'ghost-cube-dev-orbit';
const PICK_KEY = 'ghost-cube-dev-pick';
const AXES_KEY = 'ghost-cube-dev-axes';
const PAINT_KEY = 'ghost-cube-dev-paint';
const CUBIE_IDS_KEY = 'ghost-cube-dev-cubie-ids';
const SHUFFLE_SPEED_KEY = 'ghost-cube-dev-shuffle-speed';
const RESET_START_SPEED_KEY = 'ghost-cube-dev-reset-start-speed';
const RESET_STEADY_KEY = 'ghost-cube-dev-reset-steady';
const RESET_RAMP_KEY = 'ghost-cube-dev-reset-ramp';
const RESET_FLOOR_KEY = 'ghost-cube-dev-reset-floor';
const INPUT_LOG_MAX = 200;
const AXIS_REACH = 2.7;
const NS = 'http://www.w3.org/2000/svg';

// Empirical 3×3 averages for live turn-duration estimates in the Dev panel.
const SHUFFLE_EST_STEPS = 17.0;       // avg parallel axial steps for WCA random-state scramble
const SHUFFLE_EST_WEIGHT = 1.28;      // avg quarters^0.7 across parallel axial scramble steps
const SHUFFLE_EST_SOLVE_MS = 25;      // avg off-thread worker scramble solve time
const RESET_EST_SINGLE_STEPS = 17.0;  // avg parallel steps after 1 parallel shuffle
const RESET_EST_FULL_STEPS = 24.5;    // avg parallel steps from a full multi-shuffle scramble
const RESET_EST_WEIGHT = 1.28;        // avg quarters^0.7 across parallel axial steps
const GHOST_SHIFT_WEIGHT = 0.5 ** 0.7;
const RESET_EST_SOLVE_MS = 66;

function formatEstMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

const CUBIE_FILTER_OPTIONS: readonly {
  readonly value: PieceKind | null;
  readonly label: string;
  readonly dot?: string;
}[] = [
  { value: null, label: 'All' },
  { value: 'edge', label: 'Edges', dot: '#38bdf8' },
  { value: 'corner', label: 'Corners', dot: '#fbbf24' },
  { value: 'center', label: 'Center', dot: '#f87171' },
];

const PIECE_BADGE_FILL: Record<PieceKind, string> = {
  center: '#dc2626',
  edge: '#0284c7',
  corner: '#d97706',
};

function polyArea2D(pts: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function polyCentroid2D(pts: readonly Vec2[]): Vec2 {
  const area2 = polyArea2D(pts) * 2;
  if (Math.abs(area2) < 1e-4) {
    let x = 0, y = 0;
    for (let i = 0; i < pts.length; i++) { x += pts[i][0]; y += pts[i][1]; }
    return [x / pts.length, y / pts.length];
  }
  let cx = 0, cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const f = a[0] * b[1] - b[0] * a[1];
    cx += (a[0] + b[0]) * f;
    cy += (a[1] + b[1]) * f;
  }
  return [cx / (3 * area2), cy / (3 * area2)];
}

function pointInPoly2D(x: number, y: number, pts: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1];
    const xj = pts[j][0], yj = pts[j][1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function describeTarget(target: EventTarget | null): string {
  if (!(target instanceof Element)) return target === window ? 'window' : target === document ? 'document' : String(target);
  const tag = target.tagName.toLowerCase();
  const id = target.id ? `#${target.id}` : '';
  const piece = target.closest<SVGElement>('[data-p]')?.dataset.p;
  if (piece !== undefined) return `${tag}${id}[p=${piece}]`;
  const cls = typeof target.className === 'string' && target.className.trim()
    ? `.${target.className.trim().split(/\s+/)[0]}`
    : '';
  return `${tag}${id}${cls}`;
}

function readMode<K extends string>(key: string, modes: Readonly<Record<K, unknown>>, fallback: K): K {
  try {
    const kept = localStorage.getItem(key);
    if (kept && kept in modes) return kept as K;
  } catch { /* ignore */ }
  return fallback;
}

function readFlag(key: string): boolean {
  try { return localStorage.getItem(key) === 'on'; } catch { return false; }
}

function clampStep(value: number, min: number, max: number, decimals: number): number {
  const clamped = Math.min(max, Math.max(min, value));
  const scale = 10 ** decimals;
  return Math.round(clamped * scale) / scale;
}

function readClampedNum(key: string, min: number, max: number, decimals: number, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw !== null && raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n)) return clampStep(n, min, max, decimals);
    }
  } catch { /* ignore */ }
  return fallback;
}

function writeStore(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

function removeStore(key: string): void {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

interface ModePickerProps<K extends string> {
  id: string;
  modes: Readonly<Record<K, { name: string; about: string }>>;
  value: K;
  onChange: (mode: K) => void;
}

function ModePicker<K extends string>(props: ModePickerProps<K>) {
  const keys = () => Object.keys(props.modes) as K[];
  return (
    <>
      <div class="flex flex-wrap gap-[4px]" role="radiogroup" aria-labelledby={`${props.id}-label`}>
        <For each={keys()}>
          {(mode) => (
            <button
              type="button"
              role="radio"
              aria-checked={ariaBool(props.value === mode)}
              title={props.modes[mode].about}
              class="px-[9px] py-[4px] border border-line rounded-full bg-transparent text-inherit text-[inherit] cursor-pointer transition-colors duration-150 hover:border-line-strong aria-[checked=true]:border-transparent aria-[checked=true]:bg-ink aria-[checked=true]:text-ink-inverse"
              onClick={() => props.onChange(mode)}
            >
              {props.modes[mode].name}
            </button>
          )}
        </For>
      </div>
      <p class="mt-[6px] mb-0 text-muted leading-[1.35]">{props.modes[props.value].about}</p>
    </>
  );
}

export interface DevPanelProps {
  settings: ControlSettings;
  cube: GhostCube;
}

export const DevPanel: VoidComponent<DevPanelProps> = (props) => {
  const app = useContext(AppContext);
  const initOrbit = readMode(ORBIT_KEY, ORBIT_MODES, props.settings.orbitMode);
  const initPick = readMode(PICK_KEY, PICK_MODES, props.settings.pickMode);
  const initShuffleSpeed = readClampedNum(SHUFFLE_SPEED_KEY, TURN_SPEED_MIN, TURN_SPEED_MAX, 0, props.cube.shuffleSpeed);
  const initResetStartSpeed = readClampedNum(RESET_START_SPEED_KEY, TURN_SPEED_MIN, TURN_SPEED_MAX, 0, props.cube.resetStartSpeed);
  const initResetSteady = readClampedNum(RESET_STEADY_KEY, RESET_STEADY_MIN, RESET_STEADY_MAX, 0, props.cube.resetSteady);
  const initResetRamp = readClampedNum(RESET_RAMP_KEY, RESET_RAMP_MIN, RESET_RAMP_MAX, 2, props.cube.resetRamp);
  const initResetFloor = readClampedNum(RESET_FLOOR_KEY, RESET_FLOOR_RATIO_MIN, RESET_FLOOR_RATIO_MAX, 2, props.cube.resetFloorRatio);

  // Sync persisted dev modes synchronously before first user interaction.
  props.settings.orbitMode = initOrbit;
  if (initOrbit === 'reset') props.cube.resetSpinUp();
  props.settings.pickMode = initPick;
  props.cube.shuffleSpeed = initShuffleSpeed;
  props.cube.resetStartSpeed = initResetStartSpeed;
  props.cube.resetSteady = initResetSteady;
  props.cube.resetRamp = initResetRamp;
  props.cube.resetFloorRatio = initResetFloor;

  const [open, setOpen] = createSignal(false);
  const [orbitMode, setOrbitMode] = createSignal(initOrbit);
  const [pickMode, setPickMode] = createSignal(initPick);
  const [shuffleSpeed, setShuffleSpeed] = createSignal(initShuffleSpeed);
  const [resetStartSpeed, setResetStartSpeed] = createSignal(initResetStartSpeed);
  const [resetSteady, setResetSteady] = createSignal(initResetSteady);
  const [resetRamp, setResetRamp] = createSignal(initResetRamp);
  const [resetFloor, setResetFloor] = createSignal(initResetFloor);
  const [showAxes, setShowAxes] = createSignal(readFlag(AXES_KEY));
  const [showPaint, setShowPaint] = createSignal(readFlag(PAINT_KEY));
  const [showCubieIds, setShowCubieIds] = createSignal(readFlag(CUBIE_IDS_KEY));
  const [recordingInput, setRecordingInput] = createSignal(false);
  const [inputLogs, setInputLogs] = createSignal<string[]>([]);
  const [copiedLog, setCopiedLog] = createSignal(false);
  const [replayingRepair, setReplayingRepair] = createSignal(false);
  const [repairReplayStatus, setRepairReplayStatus] = createSignal('');

  const runRepairReplay = async (): Promise<void> => {
    if (replayingRepair()) return;
    setReplayingRepair(true);
    setRepairReplayStatus('');
    try {
      await replayRepairJam(props.cube, setRepairReplayStatus);
      setRepairReplayStatus('Repair completed.');
    } catch (error) {
      setRepairReplayStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setReplayingRepair(false);
    }
  };

  const applyOrbitMode = (mode: typeof initOrbit): void => {
    props.settings.orbitMode = mode;
    if (mode === 'reset') props.cube.resetSpinUp();
    writeStore(ORBIT_KEY, mode);
    setOrbitMode(mode);
  };
  const applyPickMode = (mode: typeof initPick): void => {
    props.settings.pickMode = mode;
    writeStore(PICK_KEY, mode);
    setPickMode(mode);
  };
  const applyShuffleSpeed = (ms: number): void => {
    const next = clampStep(ms, TURN_SPEED_MIN, TURN_SPEED_MAX, 0);
    props.cube.shuffleSpeed = next;
    if (next === DEFAULT_SHUFFLE_SPEED) removeStore(SHUFFLE_SPEED_KEY);
    else writeStore(SHUFFLE_SPEED_KEY, String(next));
    setShuffleSpeed(next);
  };
  const applyResetStartSpeed = (ms: number): void => {
    const next = clampStep(ms, TURN_SPEED_MIN, TURN_SPEED_MAX, 0);
    props.cube.resetStartSpeed = next;
    if (next === DEFAULT_RESET_START_SPEED) removeStore(RESET_START_SPEED_KEY);
    else writeStore(RESET_START_SPEED_KEY, String(next));
    setResetStartSpeed(next);
  };
  const applyResetSteady = (turns: number): void => {
    const next = clampStep(turns, RESET_STEADY_MIN, RESET_STEADY_MAX, 0);
    props.cube.resetSteady = next;
    if (next === DEFAULT_RESET_STEADY) removeStore(RESET_STEADY_KEY);
    else writeStore(RESET_STEADY_KEY, String(next));
    setResetSteady(next);
  };
  const applyResetRamp = (factor: number): void => {
    const next = clampStep(factor, RESET_RAMP_MIN, RESET_RAMP_MAX, 2);
    props.cube.resetRamp = next;
    if (next === DEFAULT_RESET_RAMP) removeStore(RESET_RAMP_KEY);
    else writeStore(RESET_RAMP_KEY, next.toFixed(2));
    setResetRamp(next);
  };
  const applyResetFloor = (ratio: number): void => {
    const next = clampStep(ratio, RESET_FLOOR_RATIO_MIN, RESET_FLOOR_RATIO_MAX, 2);
    props.cube.resetFloorRatio = next;
    if (next === DEFAULT_RESET_FLOOR_RATIO) removeStore(RESET_FLOOR_KEY);
    else writeStore(RESET_FLOOR_KEY, next.toFixed(2));
    setResetFloor(next);
  };
  const resetTurnSpeeds = (): void => {
    applyShuffleSpeed(DEFAULT_SHUFFLE_SPEED);
    applyResetStartSpeed(DEFAULT_RESET_START_SPEED);
    applyResetSteady(DEFAULT_RESET_STEADY);
    applyResetRamp(DEFAULT_RESET_RAMP);
    applyResetFloor(DEFAULT_RESET_FLOOR_RATIO);
  };
  const effectiveResetFloorMs = (): number =>
    Math.round(resetStartSpeed() * (resetRamp() >= 1 ? 1 : resetFloor()));
  const estShuffleMs = (): number =>
    Math.round(shuffleSpeed() * (SHUFFLE_EST_STEPS * SHUFFLE_EST_WEIGHT + GHOST_SHIFT_WEIGHT) + SHUFFLE_EST_SOLVE_MS);
  const estResetMs = (steps: number): number => {
    const start = resetStartSpeed();
    const steady = resetSteady();
    const ramp = resetRamp();
    const floor = resetFloor();
    const whole = Math.floor(steps);
    const frac = steps - whole;
    let mult = 0;
    for (let i = 0; i < whole; i++) {
      mult += resetShape(i, steady, ramp, floor) * RESET_EST_WEIGHT;
    }
    if (frac > 0) {
      mult += frac * resetShape(whole, steady, ramp, floor) * RESET_EST_WEIGHT;
    }
    mult += RESET_LOCK_PACE * GHOST_SHIFT_WEIGHT;
    return Math.round(start * mult + RESET_EST_SOLVE_MS);
  };
  const turnSpeedsAtDefaults = (): boolean =>
    shuffleSpeed() === DEFAULT_SHUFFLE_SPEED
    && resetStartSpeed() === DEFAULT_RESET_START_SPEED
    && resetSteady() === DEFAULT_RESET_STEADY
    && resetRamp() === DEFAULT_RESET_RAMP
    && resetFloor() === DEFAULT_RESET_FLOOR_RATIO;

  let axesSvgEl: SVGSVGElement | undefined;
  let idsSvgEl: SVGSVGElement | undefined;
  let spinGroupEl: SVGGElement | undefined;
  let tipGroupEl: SVGGElement | undefined;
  let logPreEl: HTMLPreElement | undefined;

  // Keep engine settings and UI state synchronized across browser tabs and tab switches.
  onSettled(() => {
    const syncFromStorage = (): void => {
      const nextOrbit = readMode(ORBIT_KEY, ORBIT_MODES, orbitMode());
      props.settings.orbitMode = nextOrbit;
      if (nextOrbit === 'reset') props.cube.resetSpinUp();
      setOrbitMode(nextOrbit);

      const nextPick = readMode(PICK_KEY, PICK_MODES, pickMode());
      props.settings.pickMode = nextPick;
      setPickMode(nextPick);

      const nextShuffleSpeed = readClampedNum(SHUFFLE_SPEED_KEY, TURN_SPEED_MIN, TURN_SPEED_MAX, 0, DEFAULT_SHUFFLE_SPEED);
      props.cube.shuffleSpeed = nextShuffleSpeed;
      setShuffleSpeed(nextShuffleSpeed);

      const nextResetStartSpeed = readClampedNum(RESET_START_SPEED_KEY, TURN_SPEED_MIN, TURN_SPEED_MAX, 0, DEFAULT_RESET_START_SPEED);
      props.cube.resetStartSpeed = nextResetStartSpeed;
      setResetStartSpeed(nextResetStartSpeed);

      const nextResetSteady = readClampedNum(RESET_STEADY_KEY, RESET_STEADY_MIN, RESET_STEADY_MAX, 0, DEFAULT_RESET_STEADY);
      props.cube.resetSteady = nextResetSteady;
      setResetSteady(nextResetSteady);

      const nextResetRamp = readClampedNum(RESET_RAMP_KEY, RESET_RAMP_MIN, RESET_RAMP_MAX, 2, DEFAULT_RESET_RAMP);
      props.cube.resetRamp = nextResetRamp;
      setResetRamp(nextResetRamp);

      const nextResetFloor = readClampedNum(RESET_FLOOR_KEY, RESET_FLOOR_RATIO_MIN, RESET_FLOOR_RATIO_MAX, 2, DEFAULT_RESET_FLOOR_RATIO);
      props.cube.resetFloorRatio = nextResetFloor;
      setResetFloor(nextResetFloor);

      setShowAxes(readFlag(AXES_KEY));
      setShowPaint(readFlag(PAINT_KEY));
      setShowCubieIds(readFlag(CUBIE_IDS_KEY));
    };
    const onStorage = (event: StorageEvent): void => {
      if (
        !event.key
        || [
          ORBIT_KEY,
          PICK_KEY,
          AXES_KEY,
          PAINT_KEY,
          CUBIE_IDS_KEY,
          SHUFFLE_SPEED_KEY,
          RESET_START_SPEED_KEY,
          RESET_STEADY_KEY,
          RESET_RAMP_KEY,
          RESET_FLOOR_KEY,
        ].includes(event.key)
      ) {
        syncFromStorage();
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') syncFromStorage();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', syncFromStorage);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', syncFromStorage);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });

  // Apply persisted modes to engine settings on change.
  createEffect(
    () => orbitMode(),
    (mode) => {
      props.settings.orbitMode = mode;
      if (mode === 'reset') props.cube.resetSpinUp();
      writeStore(ORBIT_KEY, mode);
    },
  );
  createEffect(
    () => pickMode(),
    (mode) => {
      props.settings.pickMode = mode;
      writeStore(PICK_KEY, mode);
    },
  );

  // 60fps orbit axes SVG overlay when "Show axes" is ticked.
  createEffect(
    () => showAxes(),
    (active) => {
      writeStore(AXES_KEY, active ? 'on' : 'off');
      if (!active) return;

      let frame = 0;
      const updateAxis = (g: SVGGElement | undefined, dir: Vec3): void => {
        if (!g) return;
        const [back, line] = g.querySelectorAll('line');
        const tip = g.querySelector('circle');
        const label = g.querySelector('text');
        if (!back || !line || !tip || !label) return;
        const [x0, y0] = props.cube.renderer.project([0, 0, 0]);
        const [x1, y1] = props.cube.renderer.project(scale(dir, -AXIS_REACH));
        const [x2, y2] = props.cube.renderer.project(scale(dir, AXIS_REACH));
        const plusNear = dir[2] >= 0;
        const setLine = (el: SVGLineElement, [ax, ay]: number[], [bx, by]: number[]) => {
          el.setAttribute('x1', String(ax)); el.setAttribute('y1', String(ay));
          el.setAttribute('x2', String(bx)); el.setAttribute('y2', String(by));
        };
        setLine(line, [x0, y0], plusNear ? [x2, y2] : [x1, y1]);
        setLine(back, [x0, y0], plusNear ? [x1, y1] : [x2, y2]);
        const behind = Math.abs(dir[2]) > 0.05;
        back.style.strokeDasharray = behind ? '5 5' : '';
        back.style.opacity = behind ? '0.6' : '1';
        tip.setAttribute('cx', String(x2)); tip.setAttribute('cy', String(y2));
        label.setAttribute('x', String(x2 + 8)); label.setAttribute('y', String(y2 - 8));
      };

      const loop = (): void => {
        const overlay = axesSvgEl;
        if (!overlay) return;
        const { width, height } = overlay.getBoundingClientRect();
        overlay.setAttribute(
          'viewBox',
          `${-width / 2} ${-height / 2 - props.cube.renderer.offsetY} ${width} ${height}`,
        );
        updateAxis(spinGroupEl, props.settings.orbitMode === 'screen' ? [0, 1, 0] : mat3.apply(props.cube.view, props.cube.spinUp));
        updateAxis(tipGroupEl, [1, 0, 0]);
        frame = requestAnimationFrame(loop);
      };
      loop();
      return () => cancelAnimationFrame(frame);
    },
  );

  // Painted cubie selection areas overlay when "Show painted areas" is ticked.
  createEffect(
    () => showPaint(),
    (active) => {
      writeStore(PAINT_KEY, active ? 'on' : 'off');
      if (!active) return;

      const svg = document.querySelector<SVGSVGElement>('svg#cube');
      const isCentre = (p: number) => {
        const piece = props.cube.puzzle.pieces[p];
        return piece?.type === 'center';
      };
      const centreUnder = (event: Event): number | null => {
        const target = event.target instanceof Element ? event.target.closest<SVGElement>('[data-p]') : null;
        const p = target ? Number(target.dataset.p) : -1;
        return p >= 0 && isCentre(p) ? p : null;
      };

      let pointed: number | null = null;
      let held: number | null = null;
      const onMove = (event: PointerEvent) => { if (event.pointerType !== 'touch' && !event.buttons) pointed = centreUnder(event); };
      const onLeave = () => { pointed = null; };
      const onDown = (event: PointerEvent) => { held = event.button === 0 ? centreUnder(event) : null; };
      const onUp = () => { held = null; };

      svg?.addEventListener('pointermove', onMove);
      svg?.addEventListener('pointerleave', onLeave);
      svg?.addEventListener('pointerdown', onDown);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);

      const clipPoly = (poly: readonly Vec3[], f: (v: Vec3) => number): Vec3[] => {
        const out: Vec3[] = [];
        poly.forEach((a, i) => {
          const b = poly[(i + 1) % poly.length];
          const fa = f(a), fb = f(b);
          if (fa >= 0) out.push(a);
          if ((fa >= 0) !== (fb >= 0)) out.push(add(a, scale(sub(b, a), fa / (fa - fb))));
        });
        return out.length >= 3 ? out : [];
      };

      const further = (p: number, poly: readonly Vec3[], o: number, t: number): Vec3[][] => {
        const pieces = props.cube.puzzle.pieces;
        const dims = props.cube.puzzle.dims;
        const { rot } = pieces[p];
        const at = (axis: number) => (v: Vec3) => mat3.apply(rot, v)[axis] / dims[axis];
        const along = at(o), across = at(t);
        const parts: Vec3[][] = [];
        for (const so of [1, -1]) for (const st of [1, -1]) {
          const part = clipPoly(
            clipPoly(clipPoly(poly, (v) => so * along(v)), (v) => st * across(v)),
            (v) => so * along(v) - st * across(v),
          );
          if (part.length) parts.push(part);
        }
        return parts;
      };

      const textPts = (points: readonly (readonly number[])[]) => points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const whole = (verts: readonly Vec3[]) => [[...verts]];
      const outAlong = (p: number) => {
        const pieces = props.cube.puzzle.pieces;
        const axis = pieces[p].pos.findIndex((v) => v !== 0);
        return { axis, side: pieces[p].pos[axis] };
      };

      const layers = new Map<number, { g: SVGGElement; written: string }>();
      let paintFrame = 0;

      const tickPaint = (): void => {
        const pieces = props.cube.puzzle.pieces;
        const marks = new Map<number, { owner: string[]; owned: string[] }>();
        const mark = (p: number, kind: 'owner' | 'owned', region: (verts: readonly Vec3[]) => Vec3[][]) => {
          const mine = marks.get(p) ?? { owner: [], owned: [] };
          marks.set(p, mine);
          pieces[p].faces.forEach((face, f) => {
            for (const part of region(face.verts)) {
              const points = props.cube.renderer.onFace(p, f, part);
              if (points) mine[kind].push(textPts(points));
            }
          });
        };

        const grab = props.cube.grab;
        if (grab && pieces[grab.piece]) {
          const { piece, axis, row } = grab;
          if (props.settings.pickMode === 'far' && row !== null && row !== axis) {
            mark(piece, 'owned', (verts) => further(piece, verts, 3 - row - axis, axis));
          }
          const layer = pieces[piece].pos[axis];
          pieces.forEach((other, p) => {
            if (isCentre(p) && other.pos[axis] === layer) mark(p, 'owner', whole);
          });
        } else {
          const centre = held ?? pointed;
          if (centre !== null && pieces[centre] && props.settings.pickMode === 'far') {
            const { axis, side } = outAlong(centre);
            if (axis >= 0) {
              mark(centre, 'owner', whole);
              pieces.forEach((other, p) => {
                if (p === centre || other.pos[axis] !== side) return;
                mark(p, 'owned', (verts) => [0, 1, 2].filter((o) => o !== axis).flatMap((o) => further(p, verts, o, axis)));
              });
            }
          }
        }

        let anyChanged = false;
        for (const p of new Set([...layers.keys(), ...marks.keys()])) {
          if (p >= pieces.length) {
            const old = layers.get(p);
            if (old) { old.g.remove(); layers.delete(p); anyChanged = true; }
            continue;
          }
          const mine = marks.get(p);
          const html = mine ? (['owned', 'owner'] as const).map((kind) => (
            mine[kind].length
              ? `<g opacity="${kind === 'owned' ? '0.45' : '0.8'}">${mine[kind].map((pts) => `<polygon points="${pts}" fill="#ff2bd6" stroke="none"/>`).join('')}</g>`
              : ''
          )).join('') : '';
          let layer = layers.get(p);
          if (!layer) {
            if (!html) continue;
            const g = document.createElementNS(NS, 'g');
            g.style.pointerEvents = 'none';
            layers.set(p, layer = { g, written: '' });
          }
          const group = props.cube.renderer.pieceGroup(p);
          if (group.lastChild !== layer.g) group.append(layer.g);
          if (layer.written !== html) {
            layer.g.innerHTML = layer.written = html;
            anyChanged = true;
          }
        }
        if (anyChanged) app?.engine.htmlInCanvas.requestPaint();

        paintFrame = requestAnimationFrame(tickPaint);
      };

      tickPaint();

      return () => {
        cancelAnimationFrame(paintFrame);
        for (const layer of layers.values()) layer.g.remove();
        layers.clear();
        app?.engine.htmlInCanvas.requestPaint();
        svg?.removeEventListener('pointermove', onMove);
        svg?.removeEventListener('pointerleave', onLeave);
        svg?.removeEventListener('pointerdown', onDown);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
    },
  );

  // Live cubie ID badges overlay (rendered on top of SVG + HTML-in-Canvas + shaders).
  createEffect(
    () => showCubieIds(),
    (active) => {
      writeStore(CUBIE_IDS_KEY, active ? 'on' : 'off');
      if (!active) {
        if (idsSvgEl) idsSvgEl.innerHTML = '';
        return;
      }

      let idFrame = 0;
      let lastHtml = '';

      const tickIds = (): void => {
        const overlay = idsSvgEl;
        if (!overlay) return;
        const { width, height } = overlay.getBoundingClientRect();
        if (width > 0 && height > 0) {
          const vb = `${-width / 2} ${-height / 2 - props.cube.renderer.offsetY} ${width} ${height}`;
          if (overlay.getAttribute('viewBox') !== vb) overlay.setAttribute('viewBox', vb);
        }

        const pieces = props.cube.puzzle.pieces;
        const activeFilter = app?.cube.activeCubelet() ?? null;
        const root = props.cube.renderer.pieceGroup(0)?.parentElement;
        const domOrder = new Map<Element, number>();
        if (root) {
          let idx = 0;
          for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
            domOrder.set(child, idx++);
          }
        }

        interface PieceVis {
          p: number;
          type: PieceKind;
          order: number;
          occluderPolys: Vec2[][];
          bestArea: number;
          bestCenter: Vec2 | null;
        }
        const entries: PieceVis[] = [];

        for (let p = 0; p < pieces.length; p++) {
          const piece = pieces[p];
          const group = props.cube.renderer.pieceGroup(p);
          if (!group || group.style.display === 'none') continue;
          const order = domOrder.get(group) ?? p;
          const occluderPolys: Vec2[][] = [];
          let bestOuterArea = 0;
          let bestOuterCenter: Vec2 | null = null;
          let bestAnyArea = 0;
          let bestAnyCenter: Vec2 | null = null;

          for (let f = 0; f < piece.faces.length; f++) {
            const face = piece.faces[f];
            const pts = props.cube.renderer.onFace(p, f, face.verts);
            if (!pts || pts.length < 3) continue;
            const area = Math.abs(polyArea2D(pts));
            if (area < 8) continue;
            occluderPolys.push(pts);
            if (face.shell >= 0 && area > bestOuterArea) {
              bestOuterArea = area;
              bestOuterCenter = polyCentroid2D(pts);
            }
            if (area > bestAnyArea) {
              bestAnyArea = area;
              bestAnyCenter = polyCentroid2D(pts);
            }
          }

          const bestArea = bestOuterCenter ? bestOuterArea : bestAnyArea;
          const bestCenter = bestOuterCenter ?? bestAnyCenter;
          if (occluderPolys.length) {
            entries.push({ p, type: piece.type, order, occluderPolys, bestArea, bestCenter });
          }
        }

        entries.sort((a, b) => a.order - b.order);

        const parts: string[] = [];
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          if (activeFilter && e.type !== activeFilter) continue;
          if (!e.bestCenter || e.bestArea < 160) continue;
          const [cx, cy] = e.bestCenter;

          // Skip IDs hidden behind closer opaque cubies (dimmed non-matching pieces stay see-through).
          let occluded = false;
          for (let j = i + 1; j < entries.length; j++) {
            const closer = entries[j];
            if (activeFilter && closer.type !== activeFilter) continue;
            for (let k = 0; k < closer.occluderPolys.length; k++) {
              if (pointInPoly2D(cx, cy, closer.occluderPolys[k])) {
                occluded = true;
                break;
              }
            }
            if (occluded) break;
          }
          if (occluded) continue;

          const label = String(e.p);
          const w = label.length > 1 ? 22 : 16;
          const fill = PIECE_BADGE_FILL[e.type];
          parts.push(
            `<g transform="translate(${cx.toFixed(1)},${cy.toFixed(1)})">`
            + `<rect x="${(-w / 2).toFixed(1)}" y="-9" width="${w}" height="18" rx="9" fill="${fill}" fill-opacity="0.92" stroke="rgba(0,0,0,0.65)" stroke-width="1.2"/>`
            + `<text y="0.5" fill="#fff" font-size="10.5" font-weight="700" text-anchor="middle" dominant-baseline="central">${label}</text>`
            + `</g>`,
          );
        }

        const html = parts.join('');
        if (html !== lastHtml) {
          lastHtml = html;
          overlay.innerHTML = html;
        }
        idFrame = requestAnimationFrame(tickIds);
      };

      tickIds();
      return () => {
        cancelAnimationFrame(idFrame);
        if (idsSvgEl) idsSvgEl.innerHTML = '';
      };
    },
  );

  // Live capture-phase trackpad / pointer / wheel / visualViewport event recorder.
  createEffect(
    () => recordingInput(),
    (active) => {
      if (!active) return;
      let lastAt = 0;
      const push = (entry: string): void => {
        const now = performance.now();
        const dt = lastAt ? `+${Math.round(now - lastAt)}ms` : '0ms';
        lastAt = now;
        const line = `${dt.padStart(7)} ${entry}`;
        console.log('[input]', line);
        setInputLogs((prev) => {
          const next = prev.length >= INPUT_LOG_MAX ? [...prev.slice(-(INPUT_LOG_MAX - 1)), line] : [...prev, line];
          return next;
        });
        queueMicrotask(() => {
          if (logPreEl) logPreEl.scrollTop = logPreEl.scrollHeight;
        });
      };

      const fromDevPanel = (target: EventTarget | null): boolean =>
        target instanceof Element && !!target.closest('.dev-panel');

      const mods = (e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): string => {
        const m = `${e.ctrlKey ? 'C' : ''}${e.metaKey ? 'M' : ''}${e.shiftKey ? 'S' : ''}${e.altKey ? 'A' : ''}`;
        return m ? ` mod=${m}` : '';
      };

      const onWheel = (e: WheelEvent): void => {
        if (fromDevPanel(e.target)) return;
        const legacy = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number; wheelDelta?: number };
        const wd = legacy.wheelDeltaY !== undefined || legacy.wheelDeltaX !== undefined
          ? ` wd=(${legacy.wheelDeltaX ?? 0},${legacy.wheelDeltaY ?? 0})`
          : '';
        const z = props.cube.renderer.zoom.toFixed(2);
        push(
          `wheel dx=${e.deltaX.toFixed(2)} dy=${e.deltaY.toFixed(2)} dz=${e.deltaZ} mode=${e.deltaMode}`
          + `${mods(e)} canc=${e.cancelable ? 1 : 0}${wd} @(${Math.round(e.clientX)},${Math.round(e.clientY)})`
          + ` z=${z} -> ${describeTarget(e.target)}`,
        );
      };

      const onPointer = (e: PointerEvent): void => {
        if (fromDevPanel(e.target)) return;
        push(
          `${e.type} pt=${e.pointerType} btn=${e.button} btns=${e.buttons} id=${e.pointerId}`
          + `${mods(e)} @(${Math.round(e.clientX)},${Math.round(e.clientY)}) -> ${describeTarget(e.target)}`,
        );
      };

      const onMouse = (e: MouseEvent): void => {
        if (fromDevPanel(e.target)) return;
        push(
          `${e.type} btn=${e.button} btns=${e.buttons} detail=${e.detail}`
          + `${mods(e)} canc=${e.cancelable ? 1 : 0} @(${Math.round(e.clientX)},${Math.round(e.clientY)})`
          + ` -> ${describeTarget(e.target)}`,
        );
      };

      const onTouch = (e: TouchEvent): void => {
        if (fromDevPanel(e.target)) return;
        push(`${e.type} touches=${e.touches.length} changed=${e.changedTouches.length} -> ${describeTarget(e.target)}`);
      };

      const onGesture = (e: Event): void => {
        if (fromDevPanel(e.target)) return;
        const g = e as Event & { scale?: number; rotation?: number };
        push(`${e.type} scale=${g.scale?.toFixed(3) ?? '?'} rot=${g.rotation?.toFixed(1) ?? '?'} -> ${describeTarget(e.target)}`);
      };

      const onKey = (e: KeyboardEvent): void => {
        if (fromDevPanel(e.target)) return;
        push(`${e.type} key=${JSON.stringify(e.key)} code=${e.code}${mods(e)} rep=${e.repeat ? 1 : 0}`);
      };

      const onVV = (e: Event): void => {
        const vv = window.visualViewport;
        if (!vv) return;
        push(`vv.${e.type} scale=${vv.scale.toFixed(3)} ${Math.round(vv.width)}x${Math.round(vv.height)} off=(${Math.round(vv.offsetLeft)},${Math.round(vv.offsetTop)})`);
      };

      const pointerTypes = ['pointerdown', 'pointerup', 'pointercancel'] as const;
      const mouseTypes = ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'] as const;
      const touchTypes = ['touchstart', 'touchend', 'touchcancel'] as const;
      const gestureTypes = ['gesturestart', 'gesturechange', 'gestureend'] as const;
      const keyTypes = ['keydown', 'keyup'] as const;
      const opts: AddEventListenerOptions = { capture: true, passive: true };

      window.addEventListener('wheel', onWheel, opts);
      for (const t of pointerTypes) window.addEventListener(t, onPointer, opts);
      for (const t of mouseTypes) window.addEventListener(t, onMouse, opts);
      for (const t of touchTypes) window.addEventListener(t, onTouch, opts);
      for (const t of gestureTypes) window.addEventListener(t, onGesture, opts);
      for (const t of keyTypes) window.addEventListener(t, onKey, opts);
      window.visualViewport?.addEventListener('resize', onVV);
      window.visualViewport?.addEventListener('scroll', onVV);

      return () => {
        window.removeEventListener('wheel', onWheel, { capture: true });
        for (const t of pointerTypes) window.removeEventListener(t, onPointer, { capture: true });
        for (const t of mouseTypes) window.removeEventListener(t, onMouse, { capture: true });
        for (const t of touchTypes) window.removeEventListener(t, onTouch, { capture: true });
        for (const t of gestureTypes) window.removeEventListener(t, onGesture, { capture: true });
        for (const t of keyTypes) window.removeEventListener(t, onKey, { capture: true });
        window.visualViewport?.removeEventListener('resize', onVV);
        window.visualViewport?.removeEventListener('scroll', onVV);
      };
    },
  );

  const copyInputLogs = async (): Promise<void> => {
    const vv = window.visualViewport;
    const header = [
      `# Ghost Cube input log`,
      `# ua: ${navigator.userAgent}`,
      `# dpr=${window.devicePixelRatio} viewport=${window.innerWidth}x${window.innerHeight} vv.scale=${vv?.scale.toFixed(3) ?? 'n/a'}`,
    ].join('\n');
    const text = `${header}\n${inputLogs().join('\n')}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLog(true);
      setTimeout(() => setCopiedLog(false), 1500);
    } catch {
      console.log(text);
    }
  };

  const summaryCls =
    'flex items-center gap-[7px] text-muted list-none cursor-pointer select-none [&::-webkit-details-marker]:hidden after:content-[""] after:flex-none after:w-[5px] after:h-[5px] after:ml-auto after:mr-[3px] after:border-r-[1.5px] after:border-b-[1.5px] after:border-current after:-rotate-45 group-open/sec:after:rotate-45 group-open/sec:after:mb-[2px] after:transition-transform after:duration-150 group-open/sec:mb-[6px]';

  return (
    <>
      <Show
        when={open()}
        fallback={
          <button
            type="button"
            aria-expanded="false"
            aria-label="Open developer settings"
            title="Developer settings"
            class="dev-panel fixed top-[20px] left-[24px] z-[20] px-[7px] py-[3px] border-0 rounded-[5px] bg-[#d9822b] text-white text-[0.68rem] font-bold tracking-[0.06em] uppercase leading-[1.35] shadow-[0_2px_8px_rgb(0_0_0/0.22)] cursor-pointer transition-[filter,transform] duration-150 hover:brightness-110 active:scale-95"
            onClick={() => setOpen(true)}
          >
            Dev
          </button>
        }
      >
        <div
          role="group"
          aria-label="Developer settings"
          class="dev-panel fixed top-[20px] left-[24px] z-[20] max-w-[min(330px,calc(100vw-150px))] px-[10px] pt-[8px] pb-[9px] border border-dashed border-line rounded-[12px] bg-panel backdrop-blur-[14px] text-ink text-[0.78rem]"
        >
          <div class="flex items-center justify-between gap-[8px] pb-[7px] mb-[7px] border-b border-dashed border-line">
            <button
              type="button"
              aria-expanded="true"
              aria-label="Collapse developer settings"
              title="Collapse developer settings"
              class="inline-flex items-center gap-[7px] p-0 border-0 bg-transparent text-muted cursor-pointer hover:text-ink"
              onClick={() => setOpen(false)}
            >
              <span class="px-[5px] py-[1px] rounded-[4px] bg-[#d9822b] text-white text-[0.66rem] font-bold tracking-[0.06em] uppercase">
                Dev
              </span>
              <span class="text-[0.75rem] font-medium">Settings</span>
            </button>
            <button
              type="button"
              aria-label="Close developer settings"
              title="Close"
              class="grid place-items-center w-[20px] h-[20px] p-0 border-0 rounded-full bg-transparent text-muted text-[0.95rem] leading-none cursor-pointer hover:bg-surface hover:text-ink"
              onClick={() => setOpen(false)}
            >
              ×
            </button>
          </div>

          <details class="group/sec">
            <summary class={summaryCls}>
              <span id={`${ORBIT_KEY}-label`} class="mr-[10px]">Trackpad orbit</span>
            </summary>
            <ModePicker id={ORBIT_KEY} modes={ORBIT_MODES} value={orbitMode()} onChange={applyOrbitMode} />
            <label
              class="flex items-center gap-[5px] mt-[6px] cursor-pointer"
              title="Lines through the puzzle for the two axes a trackpad drag turns it about"
            >
              <input
                type="checkbox"
                checked={showAxes()}
                class="m-0 accent-[#d9822b]"
                onChange={(e) => setShowAxes(e.currentTarget.checked)}
              />
              <span>Show axes</span>
            </label>
          </details>

          <details class="group/sec mt-[8px] pt-[7px] border-t border-dashed border-line">
            <summary class={summaryCls}>
              <span id={`${PICK_KEY}-label`} class="mr-[10px]">Selecting cubie</span>
            </summary>
            <ModePicker id={PICK_KEY} modes={PICK_MODES} value={pickMode()} onChange={applyPickMode} />
            <label
              class="flex items-center gap-[5px] mt-[6px] cursor-pointer"
              title="With Far side: point at or hold a centre to paint the parts of its layer that turn it"
            >
              <input
                type="checkbox"
                checked={showPaint()}
                class="m-0 accent-[#d9822b]"
                onChange={(e) => setShowPaint(e.currentTarget.checked)}
              />
              <span>Show painted areas</span>
            </label>
            <label
              class="flex items-center gap-[5px] mt-[5px] cursor-pointer"
              title="Display piece index IDs (color-coded by center, edge, corner) on visible cubies"
            >
              <input
                id="dev-show-cubie-ids"
                type="checkbox"
                checked={showCubieIds()}
                class="m-0 accent-[#d9822b]"
                onChange={(e) => setShowCubieIds(e.currentTarget.checked)}
              />
              <span>Show cubie IDs</span>
            </label>
            <Show when={app}>
              {(ctx) => (
                <div class="mt-[7px]">
                  <div class="text-[0.72rem] text-muted mb-[4px]">Filter cubies</div>
                  <div class="flex flex-wrap gap-[4px]" role="radiogroup" aria-label="Filter cubies">
                    <For each={CUBIE_FILTER_OPTIONS}>
                      {(opt) => (
                        <button
                          type="button"
                          id={`dev-cubie-filter-${opt.value ?? 'all'}`}
                          role="radio"
                          aria-checked={ariaBool(ctx().cube.activeCubelet() === opt.value)}
                          disabled={ctx().cube.broken()}
                          class="inline-flex items-center gap-[4px] px-[8px] py-[3px] border border-line rounded-full bg-transparent text-inherit text-[inherit] cursor-pointer transition-colors duration-150 hover:border-line-strong aria-[checked=true]:border-transparent aria-[checked=true]:bg-ink aria-[checked=true]:text-ink-inverse disabled:opacity-40"
                          onClick={() => ctx().cube.setCubeletFilter(opt.value)}
                        >
                          <Show when={opt.dot}>
                            {(color) => (
                              <span
                                aria-hidden="true"
                                class="w-[6px] h-[6px] rounded-full flex-none"
                                style={{ background: color() }}
                              />
                            )}
                          </Show>
                          <span>{opt.label}</span>
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              )}
            </Show>
          </details>

          <details class="group/sec mt-[8px] pt-[7px] border-t border-dashed border-line">
            <summary class={summaryCls}>Turn speeds</summary>
            <div class="grid gap-[8px]">
              <label class="grid gap-[3px]">
                <div class="flex items-center justify-between gap-[8px]">
                  <span class="text-muted">Shuffle turn</span>
                  <span class="font-mono tabular-nums">{shuffleSpeed()} ms</span>
                </div>
                <input
                  id="dev-shuffle-speed"
                  type="range"
                  min={TURN_SPEED_MIN}
                  max={TURN_SPEED_MAX}
                  step={1}
                  value={shuffleSpeed()}
                  class="w-full m-0 accent-[#d9822b] cursor-pointer"
                  onInput={(e) => applyShuffleSpeed(Number(e.currentTarget.value))}
                />
              </label>

              <label class="grid gap-[3px]">
                <div class="flex items-center justify-between gap-[8px]">
                  <span class="text-muted">Reset start turn</span>
                  <span class="font-mono tabular-nums">
                    {resetStartSpeed()} ms
                    <span class="text-muted">
                      {resetRamp() >= 1 || resetFloor() >= 1 ? ' (flat)' : ` → ${effectiveResetFloorMs()} ms`}
                    </span>
                  </span>
                </div>
                <input
                  id="dev-reset-start-speed"
                  type="range"
                  min={TURN_SPEED_MIN}
                  max={TURN_SPEED_MAX}
                  step={1}
                  value={resetStartSpeed()}
                  class="w-full m-0 accent-[#d9822b] cursor-pointer"
                  onInput={(e) => applyResetStartSpeed(Number(e.currentTarget.value))}
                />
              </label>

              <div class="grid gap-[8px] pt-[6px] border-t border-dashed border-line">
                <label
                  class="grid gap-[3px]"
                  title="Opening parallel turns held at reset start speed before accelerating"
                >
                  <div class="flex items-center justify-between gap-[8px]">
                    <span class="text-muted">Ramp delay</span>
                    <span class="font-mono tabular-nums">
                      {resetSteady()} {resetSteady() === 1 ? 'turn' : 'turns'}
                    </span>
                  </div>
                  <input
                    id="dev-reset-steady"
                    type="range"
                    min={RESET_STEADY_MIN}
                    max={RESET_STEADY_MAX}
                    step={1}
                    value={resetSteady()}
                    class="w-full m-0 accent-[#d9822b] cursor-pointer"
                    onInput={(e) => applyResetSteady(Number(e.currentTarget.value))}
                  />
                </label>

                <label
                  class="grid gap-[3px]"
                  title="Per-turn speed multiplier after ramp delay (lower ramps faster, 1.00 = flat)"
                >
                  <div class="flex items-center justify-between gap-[8px]">
                    <span class="text-muted">Ramp decay</span>
                    <span class="font-mono tabular-nums">
                      {resetRamp() >= 1 ? 'flat (×1.00)' : `×${resetRamp().toFixed(2)} / turn`}
                    </span>
                  </div>
                  <input
                    id="dev-reset-ramp"
                    type="range"
                    min={RESET_RAMP_MIN}
                    max={RESET_RAMP_MAX}
                    step={0.01}
                    value={resetRamp()}
                    class="w-full m-0 accent-[#d9822b] cursor-pointer"
                    onInput={(e) => applyResetRamp(Number(e.currentTarget.value))}
                  />
                </label>

                <label
                  class="grid gap-[3px]"
                  title="Minimum fraction of reset start speed reached by the ramp"
                >
                  <div class="flex items-center justify-between gap-[8px]">
                    <span class="text-muted">Ramp floor</span>
                    <span class="font-mono tabular-nums">
                      {Math.round(resetFloor() * 100)}%
                      <span class="text-muted"> ({Math.round(resetStartSpeed() * resetFloor())} ms)</span>
                    </span>
                  </div>
                  <input
                    id="dev-reset-floor"
                    type="range"
                    min={RESET_FLOOR_RATIO_MIN}
                    max={RESET_FLOOR_RATIO_MAX}
                    step={0.01}
                    value={resetFloor()}
                    class="w-full m-0 accent-[#d9822b] cursor-pointer"
                    onInput={(e) => applyResetFloor(Number(e.currentTarget.value))}
                  />
                </label>
              </div>

              <div class="grid gap-[3px] pt-[6px] border-t border-dashed border-line text-[0.72rem]">
                <div
                  class="flex items-center justify-between gap-[8px]"
                  title="Estimated 3×3 Parallel Axial WCA scramble (~17.0 steps + align shift + ~25 ms solve)"
                >
                  <span class="text-muted">Est. shuffle</span>
                  <span id="dev-est-shuffle" class="font-mono tabular-nums">{formatEstMs(estShuffleMs())}</span>
                </div>
                <div
                  class="flex items-center justify-between gap-[8px]"
                  title="Estimated parallel reset after 1 shuffle (~17.0 steps + lock-in + ~66 ms solve)"
                >
                  <span class="text-muted">Est. reset (1×)</span>
                  <span id="dev-est-reset-single" class="font-mono tabular-nums">
                    {formatEstMs(estResetMs(RESET_EST_SINGLE_STEPS))}
                  </span>
                </div>
                <div
                  class="flex items-center justify-between gap-[8px]"
                  title="Estimated parallel reset from a full scramble (~24.5 steps + lock-in + ~66 ms solve)"
                >
                  <span class="text-muted">Est. reset (full)</span>
                  <span id="dev-est-reset-full" class="font-mono tabular-nums">
                    {formatEstMs(estResetMs(RESET_EST_FULL_STEPS))}
                  </span>
                </div>
              </div>

              <div class="flex items-center justify-between gap-[8px]">
                <span class="text-[0.7rem] text-muted">Per 90° turn (lower = faster)</span>
                <button
                  type="button"
                  id="dev-reset-turn-speeds"
                  class="px-[8px] py-[3px] border border-line rounded-full bg-transparent text-inherit text-[inherit] cursor-pointer hover:border-line-strong disabled:opacity-40"
                  disabled={turnSpeedsAtDefaults()}
                  onClick={resetTurnSpeeds}
                >
                  Defaults
                </button>
              </div>
            </div>
          </details>

          <details class="group/sec mt-[8px] pt-[7px] border-t border-dashed border-line">
            <summary class={summaryCls}>Repair replay</summary>
            <p class="mt-[6px] mb-0 text-muted leading-[1.35]">
              Replays the repair that used to leave fallen cubies stuck.
            </p>
            <button
              type="button"
              class="mt-[6px] px-[8px] py-[3px] border border-line rounded-full bg-transparent text-inherit text-[inherit] cursor-pointer hover:border-line-strong disabled:opacity-40"
              disabled={replayingRepair()}
              onClick={() => void runRepairReplay()}
            >
              Replay repair jam
            </button>
            <p role="status" class="mt-[6px] mb-0 text-muted leading-[1.35]">{repairReplayStatus()}</p>
          </details>

          <details class="group/sec mt-[8px] pt-[7px] border-t border-dashed border-line">
            <summary class={summaryCls}>
              <span class="mr-[10px]">Input log</span>
              <Show when={recordingInput()}>
                <span class="px-[5px] py-[0.5px] rounded-full bg-[#e04848] text-white text-[0.64rem] font-semibold">REC</span>
              </Show>
            </summary>
            <div class="flex items-center gap-[5px] mb-[6px]">
              <button
                type="button"
                class={[
                  'px-[8px] py-[3px] border rounded-full text-[inherit] cursor-pointer transition-colors duration-150',
                  recordingInput()
                    ? 'border-transparent bg-[#e04848] text-white'
                    : 'border-line bg-transparent text-inherit hover:border-line-strong',
                ].join(' ')}
                onClick={() => setRecordingInput((v) => !v)}
              >
                {recordingInput() ? 'Stop' : 'Record'}
              </button>
              <button
                type="button"
                class="px-[8px] py-[3px] border border-line rounded-full bg-transparent text-inherit text-[inherit] cursor-pointer hover:border-line-strong disabled:opacity-40"
                disabled={inputLogs().length === 0}
                onClick={() => { setInputLogs([]); setCopiedLog(false); }}
              >
                Clear
              </button>
              <button
                type="button"
                class="px-[8px] py-[3px] border border-line rounded-full bg-transparent text-inherit text-[inherit] cursor-pointer hover:border-line-strong disabled:opacity-40"
                disabled={inputLogs().length === 0}
                onClick={() => void copyInputLogs()}
              >
                {copiedLog() ? 'Copied' : `Copy (${inputLogs().length})`}
              </button>
            </div>
            <pre
              ref={(el) => { logPreEl = el; }}
              class="m-0 p-[6px] max-h-[170px] overflow-auto rounded-[6px] bg-well text-[0.66rem] leading-[1.35] font-mono whitespace-pre select-text"
            >
              {inputLogs().length ? inputLogs().join('\n') : 'Click Record, then perform gestures on the cube…'}
            </pre>
          </details>

          <div class="mt-[8px] pt-[7px] border-t border-dashed border-line grid gap-[5px]">
            <a
              href="./dev-gradients.html"
              class="block text-muted no-underline font-[550] hover:text-ink"
            >
              CSS → SVG Gradient Lab →
            </a>
            <a
              href="./dev-html-stickers.html"
              class="block text-muted no-underline font-[550] hover:text-ink"
            >
              HTML Sticker Lab →
            </a>
            <a
              href="./dev-shader-stickers.html"
              class="block text-muted no-underline font-[550] hover:text-ink"
            >
              Shader Sticker Lab →
            </a>
          </div>
        </div>
      </Show>

      <Portal mount={document.body}>
        <svg
          ref={(el) => { axesSvgEl = el; }}
          aria-hidden="true"
          style={{ display: showAxes() ? undefined : 'none' }}
          class="fixed inset-0 w-full h-full pointer-events-none overflow-visible font-sans text-[12px] font-semibold"
        >
          <g ref={(el) => { spinGroupEl = el; }} class="text-[#d9822b]">
            <line stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
            <line stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
            <circle r="4" fill="currentColor" />
            <text fill="currentColor" stroke="rgb(0 0 0 / 0.55)" stroke-width="3" style={{ 'paint-order': 'stroke' }}>spin</text>
          </g>
          <g ref={(el) => { tipGroupEl = el; }} class="text-[#2f7fe0]">
            <line stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
            <line stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
            <circle r="4" fill="currentColor" />
            <text fill="currentColor" stroke="rgb(0 0 0 / 0.55)" stroke-width="3" style={{ 'paint-order': 'stroke' }}>tip</text>
          </g>
        </svg>
        <svg
          ref={(el) => { idsSvgEl = el; }}
          id="dev-cubie-ids-overlay"
          aria-hidden="true"
          style={{ display: showCubieIds() ? undefined : 'none' }}
          class="fixed inset-0 w-full h-full pointer-events-none overflow-visible font-mono z-[15]"
        />
      </Portal>
    </>
  );
};

export default DevPanel;
