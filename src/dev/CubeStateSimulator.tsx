// Dev-only interactive Ghost Cube State API Simulator panel shared by
// Shader Sticker Lab (GLSL `iCube*` uniforms) and HTML Sticker Lab
// (`data-cube-*`, `--cube-*`, and JS `ghostCube` API).

import { For, Show, createEffect, createSignal } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import {
  setStateEulerDeg,
} from '../textures/sticker-cube-api';
import type {
  CubeStickerEventName,
  MockStickerCubeController,
  StickerCubeState,
} from '../textures/sticker-cube-api';
import { ariaBool } from '../ui/styles';

export interface CubeStateSimulatorProps {
  readonly mode: 'glsl' | 'html';
  readonly controller: MockStickerCubeController;
  readonly onChange: () => void;
  readonly statusNote?: string;
  /** Spin about the cube's vertical axis (degrees), set by the host page's Rotate view control. */
  readonly spinDeg?: number;
}

const BOOL_FLAGS: readonly {
  readonly key: 'solved' | 'aligned' | 'broken' | 'repairing' | 'straining' | 'celebrating' | 'shuffled' | 'focused';
  readonly label: string;
  readonly event?: CubeStickerEventName;
}[] = [
  { key: 'solved', label: 'Solved', event: 'solved' },
  { key: 'aligned', label: 'Aligned', event: 'change' },
  { key: 'broken', label: 'Broken', event: 'broken' },
  { key: 'repairing', label: 'Repairing', event: 'repairing' },
  { key: 'straining', label: 'Straining', event: 'strain' },
  { key: 'celebrating', label: 'Celebrating' },
  { key: 'shuffled', label: 'Shuffled', event: 'change' },
  { key: 'focused', label: 'Focused', event: 'focus' },
];

const PILL_CLS =
  'px-[9px] py-[3px] border border-line rounded-full bg-surface text-ink text-[0.74rem] font-[550] cursor-pointer transition-colors hover:border-line-strong aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse aria-[pressed=true]:border-transparent';

const BTN_CLS =
  'px-[9px] py-[3px] border border-line rounded-[7px] bg-surface text-ink text-[0.74rem] font-[550] cursor-pointer transition-colors hover:border-line-strong hover:bg-well';

export const CubeStateSimulator: VoidComponent<CubeStateSimulatorProps> = (props) => {
  const [open, setOpen] = createSignal(false);
  const [docsOpen, setDocsOpen] = createSignal(false);
  const [rev, setRev] = createSignal(0);

  const [tiltX, setTiltX] = createSignal(0);
  const [tiltY, setTiltY] = createSignal(0);
  const [tiltZ, setTiltZ] = createSignal(0);

  const st = (): StickerCubeState => {
    void rev();
    return props.controller.state;
  };

  const bump = (ev?: CubeStickerEventName, detail?: unknown): void => {
    setRev((n) => n + 1);
    props.onChange();
    if (ev) props.controller.emit(ev, detail);
  };

  const toggleFlag = (
    key: 'solved' | 'aligned' | 'broken' | 'repairing' | 'straining' | 'celebrating' | 'shuffled' | 'focused',
    ev?: CubeStickerEventName,
  ): void => {
    const s = props.controller.state;
    const next = !s[key];
    s[key] = next;
    if (key === 'solved') {
      s.solvedRatio = next ? 1 : Math.min(0.65, s.solvedRatio);
      if (next) s.shuffled = false;
    } else if (key === 'broken' && next) {
      s.repairing = false;
      s.straining = false;
      s.strain = 0;
    } else if (key === 'repairing' && next) {
      s.broken = true;
    } else if (key === 'straining') {
      s.strain = next ? Math.max(0.6, s.strain) : 0;
    }
    bump(ev, key === 'straining' ? { active: next } : key === 'focused' ? { focused: next } : { solved: s.solved });
  };

  const applyTilt = (rx: number, ry: number, rz: number): void => {
    setTiltX(rx);
    setTiltY(ry);
    setTiltZ(rz);
    setStateEulerDeg(props.controller.state, rx, ry, rz);
    bump();
  };

  createEffect(
    () => props.spinDeg,
    (spin) => {
      if (spin !== undefined && spin !== tiltY()) applyTilt(tiltX(), spin, tiltZ());
    },
  );

  const triggerTurn = (): void => {
    const s = props.controller.state;
    s.moveCount += 1;
    s.solved = false;
    s.shuffled = true;
    if (s.solvedRatio >= 1) s.solvedRatio = 0.72;
    s.turnAxis = (s.moveCount - 1) % 3;
    s.turnAngle = Math.PI * 0.5;
    s.turnSpeed = 6.5;
    s.turning = true;
    bump('turn', { axis: s.turnAxis, angle: s.turnAngle, active: true });
    props.controller.emit('change', { solved: false });
    window.setTimeout(() => {
      s.turning = false;
      s.turnAxis = -1;
      s.turnAngle = 0;
      s.turnSpeed = 0;
      bump('turn', { axis: -1, angle: 0, active: false });
    }, 280);
  };

  const resetAll = (): void => {
    const s = props.controller.state;
    s.solved = true;
    s.aligned = false;
    s.shuffled = false;
    s.broken = false;
    s.repairing = false;
    s.straining = false;
    s.celebrating = false;
    s.resetting = false;
    s.opening = false;
    s.focused = false;
    s.strain = 0;
    s.speed = 0;
    s.angularVelocity[0] = 0;
    s.angularVelocity[1] = 0;
    s.angularVelocity[2] = 0;
    s.turnAxis = -1;
    s.turnAngle = 0;
    s.turnSpeed = 0;
    s.turning = false;
    s.explode = 0;
    s.zoom = 1;
    s.solvedRatio = 1;
    s.moveCount = 0;
    applyTilt(0, props.spinDeg ?? 0, 0);
    props.controller.emit('change', { solved: true });
  };

  return (
    <div id="cube-api-simulator" class="rounded-[10px] border border-line bg-well px-[12px] py-[9px] grid gap-[8px]">
      <div class="flex flex-wrap items-center justify-between gap-[8px]">
        <button
          type="button"
          id="cube-sim-toggle"
          aria-expanded={ariaBool(open())}
          class="inline-flex items-center gap-[6px] p-0 border-0 bg-transparent text-ink text-[0.78rem] font-[650] cursor-pointer"
          onClick={() => setOpen((v) => !v)}
        >
          <span class="text-muted text-[0.7rem]">{open() ? '▾' : '▸'}</span>
          <span>Cube State Simulator</span>
          <Show when={props.statusNote}>
            <span class="px-[6px] py-[1px] rounded-full border border-line bg-surface text-muted font-mono text-[0.68rem] font-normal">
              {props.statusNote}
            </span>
          </Show>
        </button>

        <div class="flex items-center gap-[6px]">
          <button
            type="button"
            id="cube-sim-docs-btn"
            aria-expanded={ariaBool(docsOpen())}
            class={BTN_CLS}
            onClick={() => setDocsOpen((v) => !v)}
          >
            {docsOpen() ? 'Hide API' : 'API Reference'}
          </button>
          <Show when={open()}>
            <button type="button" id="cube-sim-turn" class={BTN_CLS} onClick={triggerTurn}>
              +1 Turn ({st().moveCount})
            </button>
            <button type="button" id="cube-sim-reset" class={BTN_CLS} onClick={resetAll}>
              Reset
            </button>
          </Show>
        </div>
      </div>

      <Show when={open()}>
        <div class="grid gap-[8px] pt-[6px] border-t border-line">
          <div class="flex flex-wrap items-center gap-[5px]">
            <For each={BOOL_FLAGS}>
              {(flag) => (
                <button
                  type="button"
                  id={`cube-sim-flag-${flag.key}`}
                  aria-pressed={ariaBool(st()[flag.key])}
                  class={PILL_CLS}
                  onClick={() => toggleFlag(flag.key, flag.event)}
                >
                  {flag.label}
                </button>
              )}
            </For>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-[14px] gap-y-[6px] text-[0.74rem]">
            <label class="grid gap-[2px]">
              <div class="flex justify-between text-muted">
                <span>Tilt X (pitch)</span>
                <span class="font-mono">{tiltX()}°</span>
              </div>
              <input
                id="cube-sim-tilt-x"
                type="range"
                min="-180"
                max="180"
                step="1"
                value={tiltX()}
                onInput={(e) => applyTilt(Number(e.currentTarget.value), tiltY(), tiltZ())}
              />
            </label>

            <label class="grid gap-[2px]">
              <div class="flex justify-between text-muted">
                <span>Tilt Z (roll)</span>
                <span class="font-mono">{tiltZ()}°</span>
              </div>
              <input
                id="cube-sim-tilt-z"
                type="range"
                min="-180"
                max="180"
                step="1"
                value={tiltZ()}
                onInput={(e) => applyTilt(tiltX(), tiltY(), Number(e.currentTarget.value))}
              />
            </label>

            <label class="grid gap-[2px]">
              <div class="flex justify-between text-muted">
                <span>Spin Speed</span>
                <span class="font-mono">{st().speed.toFixed(2)} rad/s</span>
              </div>
              <input
                id="cube-sim-speed"
                type="range"
                min="0"
                max="12"
                step="0.1"
                value={st().speed}
                onInput={(e) => {
                  const v = Number(e.currentTarget.value);
                  props.controller.state.speed = v;
                  props.controller.state.angularVelocity[1] = v;
                  bump();
                }}
              />
            </label>

            <label class="grid gap-[2px]">
              <div class="flex justify-between text-muted">
                <span>Strain</span>
                <span class="font-mono">{Math.round(st().strain * 100)}%</span>
              </div>
              <input
                id="cube-sim-strain"
                type="range"
                min="0"
                max="1"
                step="0.01"
                value={st().strain}
                onInput={(e) => {
                  const v = Number(e.currentTarget.value);
                  props.controller.state.strain = v;
                  props.controller.state.straining = v > 0.01;
                  bump('strain', { active: v > 0.01 });
                }}
              />
            </label>

            <label class="grid gap-[2px]">
              <div class="flex justify-between text-muted">
                <span>Solved Ratio</span>
                <span class="font-mono">{Math.round(st().solvedRatio * 100)}%</span>
              </div>
              <input
                id="cube-sim-progress"
                type="range"
                min="0"
                max="1"
                step="0.01"
                value={st().solvedRatio}
                onInput={(e) => {
                  const v = Number(e.currentTarget.value);
                  props.controller.state.solvedRatio = v;
                  props.controller.state.solved = v >= 0.999;
                  bump('change', { solved: props.controller.state.solved });
                }}
              />
            </label>

            <label class="grid gap-[2px]">
              <div class="flex justify-between text-muted">
                <span>Explode</span>
                <span class="font-mono">{st().explode.toFixed(2)}</span>
              </div>
              <input
                id="cube-sim-explode"
                type="range"
                min="0"
                max="1.5"
                step="0.02"
                value={st().explode}
                onInput={(e) => {
                  props.controller.state.explode = Number(e.currentTarget.value);
                  bump();
                }}
              />
            </label>
          </div>
        </div>
      </Show>

      <Show when={docsOpen()}>
        <div class="pt-[6px] border-t border-line text-[0.72rem] font-mono text-muted grid gap-[4px] leading-[1.45]">
          <Show
            when={props.mode === 'glsl'}
            fallback={
              <>
                <div><strong class="text-ink">Attributes (zero idle cost):</strong> [data-cube-solved], [data-cube-aligned], [data-cube-broken], [data-cube-repairing], [data-cube-straining], [data-cube-celebrating], [data-cube-shuffled], [data-cube-focused], [data-cube-scheme="dark|light"]</div>
                <div><strong class="text-ink">Discrete CSS vars:</strong> --cube-solved, --cube-aligned, --cube-broken, --cube-repairing, --cube-straining, --cube-progress (0..1), --cube-moves, --cube-size-x/y/z</div>
                <div><strong class="text-ink">Opt-in 60fps CSS vars:</strong> --cube-grav-x/y/z, --cube-rot-x/y/z (deg), --cube-vel-x/y/z, --cube-speed, --cube-strain (0..1), --cube-turn-angle, --cube-turn-speed, --cube-explode, --cube-zoom</div>
                <div><strong class="text-ink">JS API:</strong> ghostCube.solved / aligned / broken / repairing / straining / strain / speed / gravity / rotDeg / view / solvedRatio / moveCount / cubelets + ghostCube.on('change'|'turn'|'solved'|'broken'|'repairing'|'repaired'|'strain'|'blocked', fn)</div>
              </>
            }
          >
            <div><strong class="text-ink">Pre-declared GLSL uniforms &amp; whole-cube helpers (0 cost if unused):</strong></div>
            <div><span class="text-ink">ghostCubePos(fragCoord)</span> (vec3 in [-1,1]³) · <span class="text-ink">ghostCubeViewPos(fragCoord)</span> (view-space pos) · <span class="text-ink">ghostCubeRayDir(fragCoord)</span> (camera ray into cube)</div>
            <div><span class="text-ink">iCubeFace</span> (int 0..5) · <span class="text-ink">iCubeFaceNormal / Right / Up</span> (vec3) · <span class="text-ink">iCubeMapping</span> (vec4: x wholeCube, y 3dAtlas, z faceIdx, w liveCube)</div>
            <div><span class="text-ink">iCubeView</span> (mat3 upright→view) · <span class="text-ink">iCubeGravityFrame</span> (mat3 cube→gravity-upright) · <span class="text-ink">iCubeGravity</span> (vec3 down in cube space) · <span class="text-ink">iCubeVel</span> (vec4: xyz vel, w speed)</div>
            <div><span class="text-ink">iCubeTurn</span> (vec4: x axis, y angle, z speed, w turning) · <span class="text-ink">iCubeStrain</span> (float 0..1)</div>
            <div><span class="text-ink">iCubeState</span> (vec4: x solved, y aligned, z broken, w repairing) · <span class="text-ink">iCubeFlags</span> (vec4: x straining, y celebrating, z resetting, w opening)</div>
            <div><span class="text-ink">iCubeProgress</span> (vec4: x solvedRatio, y moveCount, z shuffled, w scheme 0/1) · <span class="text-ink">iCubeCamera</span> (vec4: x zoom, y explode, z focused, w aspect) · <span class="text-ink">iCubeSize</span> (vec3)</div>
          </Show>
        </div>
      </Show>
    </div>
  );
};
