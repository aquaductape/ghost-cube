// Shared near-zero-overhead Ghost Cube state bridge for GLSL shaders and
// HTML/CSS/JS stickers.
//
// Design goals:
// - Zero per-frame heap allocations (mutates a pre-allocated state struct in place).
// - GLSL uniforms are skipped entirely when a shader doesn't reference them.
// - HTML discrete states (`data-cube-*`, `--cube-solved`, `--cube-moves`, ...)
//   only touch the DOM when a state actually flips.
// - HTML continuous CSS variables (`--cube-grav-*`, `--cube-speed`, `--cube-strain`, ...)
//   are opt-in: scanned once from the sticker's CSS at mount time and epsilon-gated
//   so stickers that don't use them pay 0 DOM/repaint cost.
// - JS scripts get a read-only `ghostCube` object backed by live getters plus
//   auto-cleaned event subscriptions (`ghostCube.on(...)`).

import type { GhostCube } from '../cube';
import { mat3 } from '../math';
import type { Puzzle } from '../puzzles/puzzle';

type CubeletView = GhostCube['cubelets'][number];

export type CubeStickerEventName =
  | 'change'
  | 'turn'
  | 'solved'
  | 'broken'
  | 'repairing'
  | 'repaired'
  | 'strain'
  | 'blocked'
  | 'opening'
  | 'opened'
  | 'sizechange'
  | 'scheme'
  | 'focus';

export type CubeStickerEventListener = (detail?: unknown) => void;

export interface StickerCubeState {
  solved: boolean;
  aligned: boolean;
  shuffled: boolean;
  broken: boolean;
  repairing: boolean;
  straining: boolean;
  celebrating: boolean;
  resetting: boolean;
  opening: boolean;
  focused: boolean;
  scheme: 'light' | 'dark';

  /** Row-major 3x3 cube-to-view rotation matrix (same layout as `GhostCube.view`). */
  readonly view: Float32Array;
  /** Column-major 3x3 rotation matrix for WebGL2 `uniformMatrix3fv(loc, false, ...)`. */
  readonly viewColMajor: Float32Array;
  /** Row-major 3x3 default starting view (gravity reference source: at `view == homeView`, gravity is `(0, -1, 0)`). */
  readonly homeView: Float32Array;
  /** Row-major 3x3 cube-to-gravity-upright rotation matrix (row 1 = world up in cube space, identity at home & turntable spins). */
  readonly gravityFrame: Float32Array;
  /** Column-major 3x3 gravity frame matrix for WebGL2 `uniformMatrix3fv(loc, false, ...)`. */
  readonly gravityFrameColMajor: Float32Array;
  /** Euler angles `[rx, ry, rz]` in degrees. */
  readonly rotDeg: Float32Array;
  /** Unit world-down gravity vector `[gx, gy, gz]` in cube space (anchored to `homeView`). */
  readonly gravity: Float32Array;
  /** Gravity axis pitch tilt in degrees (`-90..90`; `31` = default starting view, `0` = screen vertical). */
  gravityTiltDeg: number;
  /** Smoothed angular velocity `[vx, vy, vz]` in rad/s. */
  readonly angularVelocity: Float32Array;
  /** Scalar spin speed in rad/s. */
  speed: number;
  /** Active layer twist axis (`0..2`, or `-1` when idle). */
  turnAxis: number;
  /** Active layer twist angle in radians. */
  turnAngle: number;
  /** Smoothed layer twist angular speed in rad/s. */
  turnSpeed: number;
  /** Whether a layer twist is active. */
  turning: boolean;
  /** Jammed-layer strain `0..1`. */
  strain: number;
  /** Cubie spread / explode `0..1.5`. */
  explode: number;
  /** Camera zoom `0.5..2.2`. */
  zoom: number;

  /** Fraction of cubies solved (`0..1`). */
  solvedRatio: number;
  /** Completed move count. */
  moveCount: number;
  /** Cube dimensions `[nx, ny, nz]`. */
  readonly size: Int32Array;
}

export interface GhostCubeStickerApi {
  readonly solved: boolean;
  readonly aligned: boolean;
  readonly shuffled: boolean;
  readonly broken: boolean;
  readonly repairing: boolean;
  readonly straining: boolean;
  readonly celebrating: boolean;
  readonly resetting: boolean;
  readonly opening: boolean;
  readonly focused: boolean;
  readonly scheme: 'light' | 'dark';
  readonly strain: number;
  readonly speed: number;
  readonly turnAxis: number;
  readonly turnAngle: number;
  readonly turnSpeed: number;
  readonly turning: boolean;
  readonly explode: number;
  readonly zoom: number;
  readonly solvedRatio: number;
  readonly moveCount: number;
  readonly size: readonly [number, number, number];
  readonly view: readonly number[];
  readonly rotDeg: readonly [number, number, number];
  readonly gravity: readonly [number, number, number];
  readonly angularVelocity: readonly [number, number, number];
  readonly cubelets: readonly CubeletView[];
  on(event: CubeStickerEventName, listener: CubeStickerEventListener): () => void;
}

export interface StickerCubeBridge {
  readonly state: Readonly<StickerCubeState>;
  /** Pull current state from the cube and update velocity (call on render). */
  sample(now?: number): Readonly<StickerCubeState>;
  /** Decay velocity smoothly toward 0 during idle shader frames (zero work once settled). */
  decayVelocity(now?: number): boolean;
  /** Update shader/HTML sticker focus state. */
  setFocused(focused: boolean): void;
  /** Update the world-gravity axis pitch tilt in degrees (`-90..90`; default `31`). */
  setGravityTilt(deg: number): void;
  /** Subscribe to state updates (discrete events + render ticks). */
  onUpdate(listener: () => void): () => void;
  /** Subscribe to a named Ghost Cube event. */
  onEvent(event: CubeStickerEventName, listener: CubeStickerEventListener): () => void;
  /** Create a read-only `ghostCube` handle whose `.on(...)` listeners dispose together. */
  createScopedApi(): { readonly api: GhostCubeStickerApi; dispose(): void };
  dispose(): void;
}

const RAD_TO_DEG = 180 / Math.PI;
const IDENTITY_MAT = [1, 0, 0, 0, 1, 0, 0, 0, 1] as const;

export interface CubeFaceBasis {
  readonly shell: number;
  readonly normal: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}

// Right-handed face bases in standard upright cube space (`+X right, +Y up, +Z front`)
// matching `SHELL_UV_UPRIGHT[0..5]` after the `+90deg` X transform (`MARKS_IN_FRONT`).
// `normal = right x up`, and `cubePos = normal + right * p.x + up * p.y` matches
// 1:1 across every shared cube edge!
export const UPRIGHT_CUBE_FACES: readonly CubeFaceBasis[] = [
  { shell: 0, normal: [1, 0, 0],  right: [0, 0, -1], up: [0, 1, 0] },  // 0: Right (+X)
  { shell: 1, normal: [-1, 0, 0], right: [0, 0, 1],  up: [0, 1, 0] },  // 1: Left (-X)
  { shell: 2, normal: [0, 0, 1],  right: [1, 0, 0],  up: [0, 1, 0] },  // 2: Front (+Z)
  { shell: 3, normal: [0, 0, -1], right: [-1, 0, 0], up: [0, 1, 0] },  // 3: Back (-Z)
  { shell: 4, normal: [0, -1, 0], right: [1, 0, 0],  up: [0, 0, 1] },  // 4: Down (-Y)
  { shell: 5, normal: [0, 1, 0],  right: [1, 0, 0],  up: [0, 0, -1] }, // 5: Up (+Y)
];

// Faces whose `across` (X) or `down` (Y) axis flips when `stickerAlign` is active
// (matches `SHELL_UV_ALIGNED` vs `SHELL_UV_UPRIGHT` in `src/renderer.ts`).
const ALIGN_MIRROR_X = [true, true, false, false, false, false] as const;
const ALIGN_MIRROR_Y = [false, false, false, false, true, true] as const;

/** Compute effective `(normal, right, up)` for shell face `0..5` honoring `align` and 90° `faceRot`. */
export function resolveCubeFaceBasis(
  shell: number,
  aligned = false,
  rotQuarter = 0,
): CubeFaceBasis {
  const base = UPRIGHT_CUBE_FACES[shell] ?? UPRIGHT_CUBE_FACES[2];
  // `stickerFaceRot` rotates `base.across` / `base.down` clockwise by `q * 90deg` in
  // the un-mirrored `(R, D)` plane (`#tileFrame` in `src/renderer.ts`), preserving
  // each axis's align-mirror sign (`mx` on `across`, `my` on `down`).
  let rx = base.right[0], ry = base.right[1], rz = base.right[2];
  let ux = base.up[0], uy = base.up[1], uz = base.up[2];

  const q = ((rotQuarter % 4) + 4) % 4;
  if (q === 1) {
    const nrx = -ux, nry = -uy, nrz = -uz;
    ux = rx; uy = ry; uz = rz;
    rx = nrx; ry = nry; rz = nrz;
  } else if (q === 2) {
    rx = -rx; ry = -ry; rz = -rz;
    ux = -ux; uy = -uy; uz = -uz;
  } else if (q === 3) {
    const nrx = ux, nry = uy, nrz = uz;
    ux = -rx; uy = -ry; uz = -rz;
    rx = nrx; ry = nry; rz = nrz;
  }

  const mx = aligned && ALIGN_MIRROR_X[shell] ? -1 : 1;
  const my = aligned && ALIGN_MIRROR_Y[shell] ? -1 : 1;
  return {
    shell: base.shell,
    normal: base.normal,
    right: [rx * mx, ry * mx, rz * mx],
    up: [ux * my, uy * my, uz * my],
  };
}

export function createDefaultStickerCubeState(): StickerCubeState {
  const view = new Float32Array(IDENTITY_MAT);
  const viewColMajor = new Float32Array(IDENTITY_MAT);
  const homeView = new Float32Array(IDENTITY_MAT);
  const gravityFrame = new Float32Array(IDENTITY_MAT);
  const gravityFrameColMajor = new Float32Array(IDENTITY_MAT);
  const rotDeg = new Float32Array([0, 0, 0]);
  const gravity = new Float32Array([0, -1, 0]);
  const angularVelocity = new Float32Array([0, 0, 0]);
  const size = new Int32Array([3, 3, 3]);
  return {
    solved: true,
    aligned: false,
    shuffled: false,
    broken: false,
    repairing: false,
    straining: false,
    celebrating: false,
    resetting: false,
    opening: false,
    focused: false,
    scheme: 'dark',
    view,
    viewColMajor,
    homeView,
    gravityFrame,
    gravityFrameColMajor,
    rotDeg,
    gravity,
    gravityTiltDeg: 31,
    angularVelocity,
    speed: 0,
    turnAxis: -1,
    turnAngle: 0,
    turnSpeed: 0,
    turning: false,
    strain: 0,
    explode: 0,
    zoom: 1,
    solvedRatio: 1,
    moveCount: 0,
    size,
  };
}

/**
 * Compute per-piece gravity frame `G_p = Q_cube * U_cube^T * U_p` (column-major)
 * and unit down vector `-row1(G_p)` in piece `p`'s home upright cube space.
 * Guarantees 100% seamless world-aligned gravity across mixed/rotated pieces.
 */
export function computePieceGravityFrame(
  cubeGravityFrame: Float32Array,
  cubeView: Float32Array,
  pieceView: readonly number[],
  outFrameColMajor: Float32Array,
  outGravity: Float32Array,
): void {
  // First compute M = Q_cube * U_cube^T (maps current view space -> gravity-upright space)
  const q = cubeGravityFrame;
  const u = cubeView;
  const m0 = q[0] * u[0] + q[1] * u[1] + q[2] * u[2];
  const m1 = q[0] * u[3] + q[1] * u[4] + q[2] * u[5];
  const m2 = q[0] * u[6] + q[1] * u[7] + q[2] * u[8];
  const m3 = q[3] * u[0] + q[4] * u[1] + q[5] * u[2];
  const m4 = q[3] * u[3] + q[4] * u[4] + q[5] * u[5];
  const m5 = q[3] * u[6] + q[4] * u[7] + q[5] * u[8];
  const m6 = q[6] * u[0] + q[7] * u[1] + q[8] * u[2];
  const m7 = q[6] * u[3] + q[7] * u[4] + q[8] * u[5];
  const m8 = q[6] * u[6] + q[7] * u[7] + q[8] * u[8];

  // Then G = M * U_p (row-major g0..g8), stored directly into column-major `outFrameColMajor`.
  const p = pieceView;
  const g0 = m0 * p[0] + m1 * p[3] + m2 * p[6];
  const g1 = m0 * p[1] + m1 * p[4] + m2 * p[7];
  const g2 = m0 * p[2] + m1 * p[5] + m2 * p[8];
  const g3 = m3 * p[0] + m4 * p[3] + m5 * p[6];
  const g4 = m3 * p[1] + m4 * p[4] + m5 * p[7];
  const g5 = m3 * p[2] + m4 * p[5] + m5 * p[8];
  const g6 = m6 * p[0] + m7 * p[3] + m8 * p[6];
  const g7 = m6 * p[1] + m7 * p[4] + m8 * p[7];
  const g8 = m6 * p[2] + m7 * p[5] + m8 * p[8];

  outFrameColMajor[0] = g0; outFrameColMajor[1] = g3; outFrameColMajor[2] = g6;
  outFrameColMajor[3] = g1; outFrameColMajor[4] = g4; outFrameColMajor[5] = g7;
  outFrameColMajor[6] = g2; outFrameColMajor[7] = g5; outFrameColMajor[8] = g8;

  const glen = Math.hypot(g3, g4, g5) || 1;
  outGravity[0] = -g3 / glen;
  outGravity[1] = -g4 / glen;
  outGravity[2] = -g5 / glen;
}

/** Update derived orientation fields (`viewColMajor`, `gravity`, `gravityFrame`, `rotDeg`) from `state.view`. */
export function syncDerivedOrientation(state: StickerCubeState): void {
  const v = state.view;
  const cm = state.viewColMajor;
  cm[0] = v[0]; cm[1] = v[3]; cm[2] = v[6];
  cm[3] = v[1]; cm[4] = v[4]; cm[5] = v[7];
  cm[6] = v[2]; cm[7] = v[5]; cm[8] = v[8];

  // Anchor default world-up to the starting view's +Y axis (`homeView * (0, 1, 0)`),
  // then pitch around screen X by `(gravityTiltDeg - 31)°` so `31°` matches the default
  // starting view (`(0, cos 31°, sin 31°)`) and `0°` aligns strictly to screen vertical `(0, 1, 0)`.
  const hv = state.homeView;
  const wux = hv[1];
  let wuy = hv[4];
  let wuz = hv[7];
  const deltaRad = (state.gravityTiltDeg - 31) * (Math.PI / 180);
  if (Math.abs(deltaRad) > 1e-6) {
    const ct = Math.cos(deltaRad);
    const st = Math.sin(deltaRad);
    const nwuy = ct * wuy - st * wuz;
    const nwuz = st * wuy + ct * wuz;
    wuy = nwuy;
    wuz = nwuz;
  }
  let ux = v[0] * wux + v[3] * wuy + v[6] * wuz;
  let uy = v[1] * wux + v[4] * wuy + v[7] * wuz;
  let uz = v[2] * wux + v[5] * wuy + v[8] * wuz;
  const ulen = Math.hypot(ux, uy, uz) || 1;
  ux /= ulen; uy /= ulen; uz /= ulen;

  state.gravity[0] = -ux;
  state.gravity[1] = -uy;
  state.gravity[2] = -uz;

  // Parallel-transport `state.gravityFrame` (Q) smoothly so its row 1 equals `uCube = (ux, uy, uz)`
  // with zero gimbal lock on 90°/180° flips and zero horizontal yaw spin on turntable orbits.
  const q = state.gravityFrame;
  let atHome = Math.abs(deltaRad) <= 1e-6;
  if (atHome) {
    for (let i = 0; i < 9; i++) {
      if (Math.abs(v[i] - hv[i]) > 1e-4) { atHome = false; break; }
    }
  }
  if (atHome) {
    q[0] = 1; q[1] = 0; q[2] = 0;
    q[3] = 0; q[4] = 1; q[5] = 0;
    q[6] = 0; q[7] = 0; q[8] = 1;
  } else {
    // Map current world-up into previous gravity frame: a = Q_prev * uCube
    const ax = q[0] * ux + q[1] * uy + q[2] * uz;
    const ay = q[3] * ux + q[4] * uy + q[5] * uz;
    const az = q[6] * ux + q[7] * uy + q[8] * uz;

    let n0: number, n1: number, n2: number;
    if (ay > -0.9999) {
      // Shortest-arc rotation R(a -> e_y) applied to row 0 of Q_prev:
      // R.row0 = [1 - ax^2*k, -ax, -ax*az*k] where k = 1 / (1 + ay).
      const k = 1 / (1 + ay);
      const r00 = 1 - ax * ax * k;
      const r01 = -ax;
      const r02 = -ax * az * k;
      n0 = r00 * q[0] + r01 * q[3] + r02 * q[6];
      n1 = r00 * q[1] + r01 * q[4] + r02 * q[7];
      n2 = r00 * q[2] + r01 * q[5] + r02 * q[8];
    } else {
      // Exact 180-degree instantaneous flip: keep row 0 as hinge axis.
      n0 = q[0]; n1 = q[1]; n2 = q[2];
    }

    // Re-orthonormalize via Gram-Schmidt with row 1 pinned to exact `uCube`.
    const d01 = n0 * ux + n1 * uy + n2 * uz;
    n0 -= d01 * ux; n1 -= d01 * uy; n2 -= d01 * uz;
    let n0len = Math.hypot(n0, n1, n2);
    if (n0len < 1e-5) {
      // Fallback perpendicular vector if degenerate
      if (Math.abs(ux) < 0.9) { n0 = 1 - ux * ux; n1 = -ux * uy; n2 = -ux * uz; }
      else { n0 = -uz * ux; n1 = -uz * uy; n2 = 1 - uz * uz; }
      n0len = Math.hypot(n0, n1, n2) || 1;
    }
    n0 /= n0len; n1 /= n0len; n2 /= n0len;

    // Row 2 = Row 0 x Row 1 (right-handed SO(3))
    const r20 = n1 * uz - n2 * uy;
    const r21 = n2 * ux - n0 * uz;
    const r22 = n0 * uy - n1 * ux;

    q[0] = n0;  q[1] = n1;  q[2] = n2;
    q[3] = ux;  q[4] = uy;  q[5] = uz;
    q[6] = r20; q[7] = r21; q[8] = r22;
  }

  const gcm = state.gravityFrameColMajor;
  gcm[0] = q[0]; gcm[1] = q[3]; gcm[2] = q[6];
  gcm[3] = q[1]; gcm[4] = q[4]; gcm[5] = q[7];
  gcm[6] = q[2]; gcm[7] = q[5]; gcm[8] = q[8];

  // XYZ Euler angles in degrees from row-major rotation matrix.
  const sy = Math.max(-1, Math.min(1, v[2]));
  const ry = Math.asin(sy);
  let rx = 0;
  let rz = 0;
  if (Math.abs(sy) < 0.9999) {
    rx = Math.atan2(-v[5], v[8]);
    rz = Math.atan2(-v[1], v[0]);
  } else {
    rx = Math.atan2(v[7], v[4]);
    rz = 0;
  }
  state.rotDeg[0] = rx * RAD_TO_DEG;
  state.rotDeg[1] = ry * RAD_TO_DEG;
  state.rotDeg[2] = rz * RAD_TO_DEG;
}

/** Build a row-major rotation matrix from Euler degrees `[rx, ry, rz]` into `state.view`. */
export function setStateEulerDeg(state: StickerCubeState, rxDeg: number, ryDeg: number, rzDeg: number): void {
  const rx = rxDeg * (Math.PI / 180);
  const ry = ryDeg * (Math.PI / 180);
  const rz = rzDeg * (Math.PI / 180);
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);

  const v = state.view;
  v[0] = cy * cz;
  v[1] = -cy * sz;
  v[2] = sy;
  v[3] = sx * sy * cz + cx * sz;
  v[4] = -sx * sy * sz + cx * cz;
  v[5] = -sx * cy;
  v[6] = -cx * sy * cz + sx * sz;
  v[7] = cx * sy * sz + sx * cz;
  v[8] = cx * cy;
  syncDerivedOrientation(state);
}

function readPageScheme(): 'light' | 'dark' {
  const s = document.documentElement.dataset.scheme;
  if (s === 'light' || s === 'dark') return s;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function computeSolvedRatio(puzzle: Puzzle): number {
  if (puzzle.isSolved()) return 1;
  const pieces = puzzle.pieces;
  if (!pieces.length) return 1;

  const hasFixedCenter = puzzle.dims[0] % 2 === 1 && puzzle.dims[1] % 2 === 1 && puzzle.dims[2] % 2 === 1;
  let matched = 0;

  if (!hasFixedCenter) {
    const ref = pieces[0].rot;
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i];
      let rotOk = true;
      for (let k = 0; k < 9; k++) {
        if (p.rot[k] !== ref[k]) { rotOk = false; break; }
      }
      if (!rotOk) continue;
      const [hx, hy, hz] = mat3.apply(ref, p.home);
      if (
        Math.abs(p.pos[0] - hx) < 1e-3
        && Math.abs(p.pos[1] - hy) < 1e-3
        && Math.abs(p.pos[2] - hz) < 1e-3
      ) {
        matched++;
      }
    }
  } else {
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i];
      if (
        p.pos[0] === p.home[0]
        && p.pos[1] === p.home[1]
        && p.pos[2] === p.home[2]
        && p.rot[0] === 1 && p.rot[4] === 1 && p.rot[8] === 1
      ) {
        matched++;
      }
    }
  }

  // Cap at 0.99 when `!puzzle.isSolved()` (e.g. ghost alignment shifted while pieces are home).
  return Math.min(0.99, matched / pieces.length);
}

function buildReadonlyApi(
  state: Readonly<StickerCubeState>,
  getCubelets: () => readonly CubeletView[],
  onEvent: (event: CubeStickerEventName, listener: CubeStickerEventListener) => () => void,
): { readonly api: GhostCubeStickerApi; dispose(): void } {
  const unsubs = new Set<() => void>();
  const api: GhostCubeStickerApi = Object.freeze({
    get solved() { return state.solved; },
    get aligned() { return state.aligned; },
    get shuffled() { return state.shuffled; },
    get broken() { return state.broken; },
    get repairing() { return state.repairing; },
    get straining() { return state.straining; },
    get celebrating() { return state.celebrating; },
    get resetting() { return state.resetting; },
    get opening() { return state.opening; },
    get focused() { return state.focused; },
    get scheme() { return state.scheme; },
    get strain() { return state.strain; },
    get speed() { return state.speed; },
    get turnAxis() { return state.turnAxis; },
    get turnAngle() { return state.turnAngle; },
    get turnSpeed() { return state.turnSpeed; },
    get turning() { return state.turning; },
    get explode() { return state.explode; },
    get zoom() { return state.zoom; },
    get solvedRatio() { return state.solvedRatio; },
    get moveCount() { return state.moveCount; },
    get size(): readonly [number, number, number] { return [state.size[0], state.size[1], state.size[2]]; },
    get view(): readonly number[] { return Array.from(state.view); },
    get rotDeg(): readonly [number, number, number] { return [state.rotDeg[0], state.rotDeg[1], state.rotDeg[2]]; },
    get gravity(): readonly [number, number, number] { return [state.gravity[0], state.gravity[1], state.gravity[2]]; },
    get angularVelocity(): readonly [number, number, number] {
      return [state.angularVelocity[0], state.angularVelocity[1], state.angularVelocity[2]];
    },
    get cubelets() { return getCubelets(); },
    on(event: CubeStickerEventName, listener: CubeStickerEventListener): () => void {
      if (typeof listener !== 'function') return () => {};
      const unsub = onEvent(event, listener);
      unsubs.add(unsub);
      return () => {
        if (unsubs.delete(unsub)) unsub();
      };
    },
  });
  return {
    api,
    dispose() {
      for (const unsub of unsubs) unsub();
      unsubs.clear();
    },
  };
}

const CUBE_FORWARDED_EVENTS: readonly CubeStickerEventName[] = [
  'change',
  'solved',
  'broken',
  'repairing',
  'repaired',
  'strain',
  'blocked',
  'opening',
  'opened',
  'sizechange',
];

/** Attach a zero-allocation sticker state bridge to a live `GhostCube` instance. */
export function createStickerCubeBridge(cube: GhostCube): StickerCubeBridge {
  const state = createDefaultStickerCubeState();
  // Anchor gravity to the default starting view (`cube.views.cube * rotX(-90deg)` in upright shell space).
  const hv = cube.views.cube;
  state.homeView[0] = hv[0]; state.homeView[1] = -hv[2]; state.homeView[2] = hv[1];
  state.homeView[3] = hv[3]; state.homeView[4] = -hv[5]; state.homeView[5] = hv[4];
  state.homeView[6] = hv[6]; state.homeView[7] = -hv[8]; state.homeView[8] = hv[7];
  const prevView = new Float32Array(9);
  let hasPrevView = false;
  let lastSampleMs = 0;
  let prevTurnAxis = -1;
  let prevTurnAngle = 0;
  let prevTurning = false;
  let lastMoveCount = -1;
  let solvedRatioDirty = true;

  const updateListeners = new Set<() => void>();
  const eventListeners = new Map<CubeStickerEventName, Set<CubeStickerEventListener>>();
  let decayRaf = 0;

  const emitEvent = (name: CubeStickerEventName, detail?: unknown): void => {
    const set = eventListeners.get(name);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try { fn(detail); } catch { /* isolate sticker listener errors */ }
    }
  };

  const notifyUpdate = (): void => {
    for (const fn of updateListeners) fn();
  };

  const scheduleDecayIfNeeded = (): void => {
    if (decayRaf || !updateListeners.size) return;
    if (state.speed <= 0.002 && state.turnSpeed <= 0.002) return;
    decayRaf = requestAnimationFrame((ts) => {
      decayRaf = 0;
      if (decayVelocity(ts)) {
        notifyUpdate();
        scheduleDecayIfNeeded();
      }
    });
  };

  const sample = (now = performance.now()): Readonly<StickerCubeState> => {
    const puz = cube.puzzle;
    state.solved = puz.isSolved();
    state.aligned = puz.aligned;
    state.shuffled = cube.shuffled;
    state.broken = cube.broken;
    state.repairing = cube.repairing;
    state.straining = cube.straining;
    state.celebrating = cube.celebrating;
    state.resetting = cube.resetting;
    state.opening = cube.opening;
    state.strain = cube.strain;
    state.explode = cube.explode;
    state.zoom = cube.renderer.zoom;
    state.moveCount = cube.moveCount;
    state.size[0] = puz.dims[0];
    state.size[1] = puz.dims[1];
    state.size[2] = puz.dims[2];
    state.scheme = readPageScheme();

    if (solvedRatioDirty || state.moveCount !== lastMoveCount) {
      solvedRatioDirty = false;
      lastMoveCount = state.moveCount;
      state.solvedRatio = computeSolvedRatio(puz);
    }

    // Convert Ghost Cube outer-shell view (`+Y = front, +Z = down`) into standard upright cube
    // space (`+X = right, +Y = up, +Z = front`) via `U = shellView * rotX(-90deg)`:
    // col0 = v.col0, col1 = -v.col2, col2 = v.col1.
    // Using `cube.shellView` cancels middle-slice core-frame rotations so shaders never jump on snap.
    const v = cube.shellView;
    state.view[0] = v[0]; state.view[1] = -v[2]; state.view[2] = v[1];
    state.view[3] = v[3]; state.view[4] = -v[5]; state.view[5] = v[4];
    state.view[6] = v[6]; state.view[7] = -v[8]; state.view[8] = v[7];
    syncDerivedOrientation(state);

    const dt = lastSampleMs > 0 ? Math.min(0.1, Math.max(0.001, (now - lastSampleMs) / 1000)) : 0;
    lastSampleMs = now;

    // Finite-difference angular velocity from `D = view * prevView^T`.
    if (hasPrevView && dt > 0) {
      const m = state.view;
      const p = prevView;
      // Only the 6 off-diagonal elements of `D = M * P^T` are needed for `(D - D^T) / 2`.
      const d1 = m[0] * p[3] + m[1] * p[4] + m[2] * p[5];
      const d2 = m[0] * p[6] + m[1] * p[7] + m[2] * p[8];
      const d3 = m[3] * p[0] + m[4] * p[1] + m[5] * p[2];
      const d5 = m[3] * p[6] + m[4] * p[7] + m[5] * p[8];
      const d6 = m[6] * p[0] + m[7] * p[1] + m[8] * p[2];
      const d7 = m[6] * p[3] + m[7] * p[4] + m[8] * p[5];

      const inv2dt = 0.5 / dt;
      const wx = (d7 - d5) * inv2dt;
      const wy = (d2 - d6) * inv2dt;
      const wz = (d3 - d1) * inv2dt;
      const alpha = 1 - Math.exp(-dt * 18);
      state.angularVelocity[0] += (wx - state.angularVelocity[0]) * alpha;
      state.angularVelocity[1] += (wy - state.angularVelocity[1]) * alpha;
      state.angularVelocity[2] += (wz - state.angularVelocity[2]) * alpha;
      const spd = Math.hypot(state.angularVelocity[0], state.angularVelocity[1], state.angularVelocity[2]);
      if (spd < 0.002) {
        state.angularVelocity[0] = 0;
        state.angularVelocity[1] = 0;
        state.angularVelocity[2] = 0;
        state.speed = 0;
      } else {
        state.speed = spd;
      }
    }
    for (let i = 0; i < 9; i++) prevView[i] = state.view[i];
    hasPrevView = true;

    const turn = cube.activeTurn;
    if (turn) {
      const rawTurnSpeed = prevTurnAxis === turn.axis && dt > 0
        ? Math.abs(turn.angle - prevTurnAngle) / dt
        : 0;
      const alpha = dt > 0 ? 1 - Math.exp(-dt * 20) : 1;
      state.turnAxis = turn.axis;
      state.turnAngle = turn.angle;
      state.turnSpeed += (rawTurnSpeed - state.turnSpeed) * alpha;
      state.turning = true;
      prevTurnAxis = turn.axis;
      prevTurnAngle = turn.angle;
      if (!prevTurning) {
        prevTurning = true;
        emitEvent('turn', { axis: turn.axis, angle: turn.angle, active: true });
      }
    } else {
      state.turnAxis = -1;
      state.turnAngle = 0;
      state.turning = false;
      if (dt > 0 && state.turnSpeed > 0.002) {
        state.turnSpeed *= Math.exp(-dt * 18);
        if (state.turnSpeed < 0.002) state.turnSpeed = 0;
      } else if (state.turnSpeed <= 0.002) {
        state.turnSpeed = 0;
      }
      prevTurnAxis = -1;
      prevTurnAngle = 0;
      if (prevTurning) {
        prevTurning = false;
        emitEvent('turn', { axis: -1, angle: 0, active: false });
      }
    }

    notifyUpdate();
    scheduleDecayIfNeeded();
    return state;
  };

  const decayVelocity = (now = performance.now()): boolean => {
    if (state.speed <= 0 && state.turnSpeed <= 0) return false;
    const elapsed = lastSampleMs > 0 ? (now - lastSampleMs) / 1000 : 0;
    // Wait briefly so we don't fight active 60fps `sample()` calls on the same frame.
    if (elapsed < 0.025) return false;
    const dt = Math.min(0.1, elapsed);
    lastSampleMs = now;
    const damp = Math.exp(-dt * 16);
    state.angularVelocity[0] *= damp;
    state.angularVelocity[1] *= damp;
    state.angularVelocity[2] *= damp;
    state.speed = Math.hypot(state.angularVelocity[0], state.angularVelocity[1], state.angularVelocity[2]);
    if (state.speed < 0.002) {
      state.angularVelocity[0] = 0;
      state.angularVelocity[1] = 0;
      state.angularVelocity[2] = 0;
      state.speed = 0;
    }
    if (!state.turning && state.turnSpeed > 0) {
      state.turnSpeed *= damp;
      if (state.turnSpeed < 0.002) state.turnSpeed = 0;
    }
    return true;
  };

  const cubeEventHandlers: Array<{ type: CubeStickerEventName; fn: EventListener }> = [];
  for (const evName of CUBE_FORWARDED_EVENTS) {
    const fn: EventListener = (ev) => {
      if (evName === 'change' || evName === 'sizechange' || evName === 'repaired' || evName === 'solved') {
        solvedRatioDirty = true;
      }
      sample();
      emitEvent(evName, (ev as CustomEvent).detail);
    };
    cube.addEventListener(evName, fn);
    cubeEventHandlers.push({ type: evName, fn });
  }

  const syncScheme = (): void => {
    const next = readPageScheme();
    if (next === state.scheme) return;
    state.scheme = next;
    notifyUpdate();
    emitEvent('scheme', { scheme: next });
  };
  const schemeMo = new MutationObserver(syncScheme);
  schemeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme'] });
  const schemeMedia = matchMedia('(prefers-color-scheme: dark)');
  schemeMedia.addEventListener('change', syncScheme);

  sample();

  const onEvent = (event: CubeStickerEventName, listener: CubeStickerEventListener): (() => void) => {
    let set = eventListeners.get(event);
    if (!set) {
      set = new Set();
      eventListeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  };

  return {
    state,
    sample,
    decayVelocity,
    setFocused(focused: boolean): void {
      if (state.focused === focused) return;
      state.focused = focused;
      notifyUpdate();
      emitEvent('focus', { focused });
    },
    setGravityTilt(deg: number): void {
      const clamped = Number.isFinite(deg) ? Math.max(-90, Math.min(90, deg)) : 31;
      if (Math.abs(state.gravityTiltDeg - clamped) < 1e-4) return;
      state.gravityTiltDeg = clamped;
      syncDerivedOrientation(state);
      notifyUpdate();
    },
    onUpdate(listener: () => void): () => void {
      updateListeners.add(listener);
      return () => { updateListeners.delete(listener); };
    },
    onEvent,
    createScopedApi() {
      return buildReadonlyApi(state, () => cube.cubelets, onEvent);
    },
    dispose(): void {
      if (decayRaf) { cancelAnimationFrame(decayRaf); decayRaf = 0; }
      for (const { type, fn } of cubeEventHandlers) cube.removeEventListener(type, fn);
      schemeMo.disconnect();
      schemeMedia.removeEventListener('change', syncScheme);
      updateListeners.clear();
      eventListeners.clear();
    },
  };
}

/**
 * Lightweight mockable cube state controller used by dev Labs so authors can test
 * `broken`, `strain`, `solved`, `gravity`, `speed`, and events interactively.
 */
export interface MockStickerCubeController {
  readonly state: StickerCubeState;
  setGravityTilt(deg: number): void;
  emit(event: CubeStickerEventName, detail?: unknown): void;
  createScopedApi(): { readonly api: GhostCubeStickerApi; dispose(): void };
}

export function createMockStickerCubeController(
  initial?: Partial<Pick<StickerCubeState, 'solved' | 'aligned' | 'shuffled' | 'broken' | 'repairing' | 'straining' | 'celebrating' | 'resetting' | 'opening' | 'focused' | 'scheme' | 'strain' | 'speed' | 'explode' | 'zoom' | 'solvedRatio' | 'moveCount'>>,
): MockStickerCubeController {
  const state = createDefaultStickerCubeState();
  if (initial) Object.assign(state, initial);
  const listeners = new Map<CubeStickerEventName, Set<CubeStickerEventListener>>();
  const onEvent = (event: CubeStickerEventName, listener: CubeStickerEventListener): (() => void) => {
    let set = listeners.get(event);
    if (!set) { set = new Set(); listeners.set(event, set); }
    set.add(listener);
    return () => { set?.delete(listener); };
  };
  return {
    state,
    setGravityTilt(deg: number): void {
      const clamped = Number.isFinite(deg) ? Math.max(-90, Math.min(90, deg)) : 31;
      if (Math.abs(state.gravityTiltDeg - clamped) < 1e-4) return;
      state.gravityTiltDeg = clamped;
      syncDerivedOrientation(state);
    },
    emit(event, detail) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of [...set]) {
        try { fn(detail); } catch { /* isolate */ }
      }
    },
    createScopedApi() {
      return buildReadonlyApi(state, () => [], onEvent);
    },
  };
}

// ---------------------------------------------------------------------------
// Opt-in HTML / CSS State Binder (Near-Zero Overhead)
// ---------------------------------------------------------------------------

export type ContinuousCubeCssVar =
  | 'rot-x' | 'rot-y' | 'rot-z'
  | 'grav-x' | 'grav-y' | 'grav-z'
  | 'vel-x' | 'vel-y' | 'vel-z'
  | 'speed' | 'strain' | 'turn-angle' | 'turn-speed' | 'explode' | 'zoom';

const CONTINUOUS_VAR_RE = /--cube-(rot-[xyz]|grav-[xyz]|vel-[xyz]|speed|strain|turn-angle|turn-speed|explode|zoom)\b/g;

/** Scan sticker HTML/CSS once at mount time to see which 60fps CSS vars are actually used. */
export function detectContinuousCubeCssVars(markup: string): ReadonlySet<ContinuousCubeCssVar> {
  const found = new Set<ContinuousCubeCssVar>();
  if (!markup.includes('--cube-')) return found;
  CONTINUOUS_VAR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CONTINUOUS_VAR_RE.exec(markup)) !== null) {
    found.add(m[1] as ContinuousCubeCssVar);
  }
  return found;
}

const DISCRETE_ATTRS = [
  ['solved', 'data-cube-solved'],
  ['aligned', 'data-cube-aligned'],
  ['shuffled', 'data-cube-shuffled'],
  ['broken', 'data-cube-broken'],
  ['repairing', 'data-cube-repairing'],
  ['straining', 'data-cube-straining'],
  ['celebrating', 'data-cube-celebrating'],
  ['resetting', 'data-cube-resetting'],
  ['opening', 'data-cube-opening'],
  ['focused', 'data-cube-focused'],
] as const;

export interface HtmlCubeStateBinder {
  /** Apply changed discrete attributes/vars and opted-in continuous vars. Returns true if anything changed. */
  sync(state: Readonly<StickerCubeState>): boolean;
  readonly usesContinuousCss: boolean;
}

/**
 * Bind `StickerCubeState` onto an HTML sticker's host/html/root elements with
 * strict diffing: untouched states do zero DOM mutations, and continuous CSS vars
 * are only written if referenced by the sticker's CSS.
 */
export function createHtmlCubeStateBinder(
  targets: readonly HTMLElement[],
  cssTarget: HTMLElement,
  usedContinuous: ReadonlySet<ContinuousCubeCssVar>,
): HtmlCubeStateBinder {
  const prevBool: Record<string, boolean | undefined> = {};
  let prevScheme: string | undefined;
  let prevProgress = '';
  let prevMoves = -1;
  let prevSizeX = -1;
  let prevSizeY = -1;
  let prevSizeZ = -1;
  const prevCont: Partial<Record<ContinuousCubeCssVar, number>> = {};

  const setBoolAttr = (attr: string, on: boolean): void => {
    for (let i = 0; i < targets.length; i++) {
      if (on) targets[i].setAttribute(attr, '');
      else targets[i].removeAttribute(attr);
    }
  };

  const writeCont = (
    key: ContinuousCubeCssVar,
    val: number,
    eps: number,
    format: (v: number) => string,
  ): boolean => {
    if (!usedContinuous.has(key)) return false;
    const prev = prevCont[key];
    if (prev !== undefined && Math.abs(val - prev) <= eps) return false;
    prevCont[key] = val;
    cssTarget.style.setProperty(`--cube-${key}`, format(val));
    return true;
  };

  return {
    usesContinuousCss: usedContinuous.size > 0,
    sync(state: Readonly<StickerCubeState>): boolean {
      let changed = false;

      for (let i = 0; i < DISCRETE_ATTRS.length; i++) {
        const [prop, attr] = DISCRETE_ATTRS[i];
        const val = state[prop];
        if (prevBool[prop] !== val) {
          prevBool[prop] = val;
          setBoolAttr(attr, val);
          cssTarget.style.setProperty(`--cube-${prop}`, val ? '1' : '0');
          changed = true;
        }
      }

      if (prevScheme !== state.scheme) {
        prevScheme = state.scheme;
        for (let i = 0; i < targets.length; i++) {
          targets[i].setAttribute('data-cube-scheme', state.scheme);
        }
        changed = true;
      }

      const progStr = state.solvedRatio.toFixed(3);
      if (progStr !== prevProgress) {
        prevProgress = progStr;
        cssTarget.style.setProperty('--cube-progress', progStr);
        changed = true;
      }

      if (state.moveCount !== prevMoves) {
        prevMoves = state.moveCount;
        cssTarget.style.setProperty('--cube-moves', String(state.moveCount));
        changed = true;
      }

      if (state.size[0] !== prevSizeX || state.size[1] !== prevSizeY || state.size[2] !== prevSizeZ) {
        prevSizeX = state.size[0];
        prevSizeY = state.size[1];
        prevSizeZ = state.size[2];
        cssTarget.style.setProperty('--cube-size-x', String(prevSizeX));
        cssTarget.style.setProperty('--cube-size-y', String(prevSizeY));
        cssTarget.style.setProperty('--cube-size-z', String(prevSizeZ));
        changed = true;
      }

      if (usedContinuous.size > 0) {
        if (writeCont('rot-x', state.rotDeg[0], 0.05, (v) => `${v.toFixed(2)}deg`)) changed = true;
        if (writeCont('rot-y', state.rotDeg[1], 0.05, (v) => `${v.toFixed(2)}deg`)) changed = true;
        if (writeCont('rot-z', state.rotDeg[2], 0.05, (v) => `${v.toFixed(2)}deg`)) changed = true;
        if (writeCont('grav-x', state.gravity[0], 0.002, (v) => v.toFixed(4))) changed = true;
        if (writeCont('grav-y', state.gravity[1], 0.002, (v) => v.toFixed(4))) changed = true;
        if (writeCont('grav-z', state.gravity[2], 0.002, (v) => v.toFixed(4))) changed = true;
        if (writeCont('vel-x', state.angularVelocity[0], 0.005, (v) => v.toFixed(3))) changed = true;
        if (writeCont('vel-y', state.angularVelocity[1], 0.005, (v) => v.toFixed(3))) changed = true;
        if (writeCont('vel-z', state.angularVelocity[2], 0.005, (v) => v.toFixed(3))) changed = true;
        if (writeCont('speed', state.speed, 0.005, (v) => v.toFixed(3))) changed = true;
        if (writeCont('strain', state.strain, 0.003, (v) => v.toFixed(3))) changed = true;
        if (writeCont('turn-angle', state.turnAngle, 0.004, (v) => `${(v * RAD_TO_DEG).toFixed(2)}deg`)) changed = true;
        if (writeCont('turn-speed', state.turnSpeed, 0.005, (v) => v.toFixed(3))) changed = true;
        if (writeCont('explode', state.explode, 0.002, (v) => v.toFixed(3))) changed = true;
        if (writeCont('zoom', state.zoom, 0.002, (v) => v.toFixed(3))) changed = true;
      }

      return changed;
    },
  };
}
