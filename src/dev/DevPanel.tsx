// Dev-only settings overlay shown in the top-left while running `npm run dev`.
// Lazy-imported strictly behind `import.meta.env.DEV` so production builds exclude it.

import { For, Show, createEffect, createSignal, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { Portal } from '@solidjs/web';
import { ORBIT_MODES, PICK_MODES } from '../controls';
import type { ControlSettings } from '../controls';
import type { GhostCube } from '../cube';
import { add, mat3, scale, sub } from '../math';
import type { Vec3 } from '../math';
import { TEX_INSTANCE_MODES } from '../renderer';
import { ariaBool } from '../ui/styles';

const ORBIT_KEY = 'ghost-cube-dev-orbit';
const PICK_KEY = 'ghost-cube-dev-pick';
const TEX_KEY = 'ghost-cube-dev-tex';
const AXES_KEY = 'ghost-cube-dev-axes';
const PAINT_KEY = 'ghost-cube-dev-paint';
const AXIS_REACH = 2.7;
const NS = 'http://www.w3.org/2000/svg';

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

function writeStore(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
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
  const initOrbit = readMode(ORBIT_KEY, ORBIT_MODES, props.settings.orbitMode);
  const initPick = readMode(PICK_KEY, PICK_MODES, props.settings.pickMode);
  const initTex = readMode(TEX_KEY, TEX_INSTANCE_MODES, props.cube.renderer.texInstanceMode);

  // Sync persisted dev modes synchronously before first user interaction.
  props.settings.orbitMode = initOrbit;
  if (initOrbit === 'reset') props.cube.resetSpinUp();
  props.settings.pickMode = initPick;
  props.cube.renderer.texInstanceMode = initTex;

  const [open, setOpen] = createSignal(false);
  const [orbitMode, setOrbitMode] = createSignal(initOrbit);
  const [pickMode, setPickMode] = createSignal(initPick);
  const [texMode, setTexMode] = createSignal(initTex);
  const [showAxes, setShowAxes] = createSignal(readFlag(AXES_KEY));
  const [showPaint, setShowPaint] = createSignal(readFlag(PAINT_KEY));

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
  const applyTexMode = (mode: typeof initTex): void => {
    props.cube.renderer.texInstanceMode = mode;
    writeStore(TEX_KEY, mode);
    setTexMode(mode);
  };

  let axesSvgEl: SVGSVGElement | undefined;
  let spinGroupEl: SVGGElement | undefined;
  let tipGroupEl: SVGGElement | undefined;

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

      const nextTex = readMode(TEX_KEY, TEX_INSTANCE_MODES, texMode());
      props.cube.renderer.texInstanceMode = nextTex;
      setTexMode(nextTex);

      setShowAxes(readFlag(AXES_KEY));
      setShowPaint(readFlag(PAINT_KEY));
    };
    const onStorage = (event: StorageEvent): void => {
      if (!event.key || [ORBIT_KEY, PICK_KEY, TEX_KEY, AXES_KEY, PAINT_KEY].includes(event.key)) {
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
  createEffect(
    () => texMode(),
    (mode) => {
      props.cube.renderer.texInstanceMode = mode;
      writeStore(TEX_KEY, mode);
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
      const pieces = props.cube.puzzle.pieces;
      const isCentre = (p: number) => pieces[p].type === 'center';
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
        const { rot } = pieces[p];
        const at = (axis: number) => (v: Vec3) => mat3.apply(rot, v)[axis];
        const along = at(o), across = at(t);
        const parts: Vec3[][] = [];
        for (const so of [1, -1]) for (const st of [1, -1]) {
          const part = clipPoly(clipPoly(clipPoly(poly, (v) => so * along(v)), (v) => st * across(v)), (v) => so * along(v) - st * across(v));
          if (part.length) parts.push(part);
        }
        return parts;
      };

      const textPts = (points: readonly (readonly number[])[]) => points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const whole = (verts: readonly Vec3[]) => [[...verts]];
      const outAlong = (p: number) => {
        const axis = pieces[p].pos.findIndex((v) => v !== 0);
        return { axis, side: pieces[p].pos[axis] };
      };

      const layers = new Map<number, { g: SVGGElement; written: string }>();
      let paintFrame = 0;

      const tickPaint = (): void => {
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
        if (grab) {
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
          if (centre !== null && props.settings.pickMode === 'far') {
            const { axis, side } = outAlong(centre);
            mark(centre, 'owner', whole);
            pieces.forEach((other, p) => {
              if (p === centre || other.pos[axis] !== side) return;
              mark(p, 'owned', (verts) => [0, 1, 2].filter((o) => o !== axis).flatMap((o) => further(p, verts, o, axis)));
            });
          }
        }

        for (const p of new Set([...layers.keys(), ...marks.keys()])) {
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
          if (layer.written !== html) layer.g.innerHTML = layer.written = html;
        }

        paintFrame = requestAnimationFrame(tickPaint);
      };

      tickPaint();

      return () => {
        cancelAnimationFrame(paintFrame);
        for (const layer of layers.values()) layer.g.remove();
        layers.clear();
        svg?.removeEventListener('pointermove', onMove);
        svg?.removeEventListener('pointerleave', onLeave);
        svg?.removeEventListener('pointerdown', onDown);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
    },
  );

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
          </details>

          <details class="group/sec mt-[8px] pt-[7px] border-t border-dashed border-line">
            <summary class={summaryCls}>
              <span id={`${TEX_KEY}-label`} class="mr-[10px]">SVG textures</span>
            </summary>
            <ModePicker id={TEX_KEY} modes={TEX_INSTANCE_MODES} value={texMode()} onChange={applyTexMode} />
          </details>

          <a
            href="./dev-gradients.html"
            class="block mt-[8px] pt-[7px] border-t border-dashed border-line text-muted no-underline font-[550] hover:text-ink"
          >
            CSS → SVG Gradient Lab →
          </a>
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
      </Portal>
    </>
  );
};

export default DevPanel;
