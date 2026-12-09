// Shortest-path solver for the Ghost Cube (3×3×3 super-cube: corners, edges,
// and all 6 center orientations).
//
// Uses Kociemba's Two-Phase algorithm (Phase 1 -> G1 = <U,D,R2,L2,F2,B2>,
// Phase 2 -> solved corners & edges) combined with a precomputed shortest-path
// table over all 2,048 reachable center-orientation states using 8-move slice
// commutators and 12-move 180° single-center algorithms.
//
// All lookup tables are built lazily on the first call so page load pays zero
// startup cost.

import { QUARTER, mat3 } from '../math';
import type { Mat3, Vec3 } from '../math';
import type { Pair, Piece, Puzzle } from './puzzle';

export interface SolverPuzzle {
  readonly pieces: readonly Pick<Piece, 'type' | 'home' | 'pos' | 'rot'>[];
}

export interface SolverTwist {
  axis: number;
  signs: Pair;
  viewSign: number;
  angle: number;
}

// 6 faces in mechanism coordinates: U (+Y), R (+X), F (+Z), D (-Y), L (-X), B (-Z).
// `dir` gives a clockwise quarter turn when looking at the face from outside.
const FACE_SPEC: readonly { axis: number; layer: -1 | 1; dir: -1 | 1 }[] = [
  { axis: 1, layer: 1, dir: -1 },   // 0: U
  { axis: 0, layer: 1, dir: -1 },   // 1: R
  { axis: 2, layer: 1, dir: -1 },   // 2: F
  { axis: 1, layer: -1, dir: 1 },   // 3: D
  { axis: 0, layer: -1, dir: 1 },   // 4: L
  { axis: 2, layer: -1, dir: 1 },   // 5: B
];

const CORNER_POS: readonly Vec3[] = [
  [1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1],
  [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1],
];

// Edges 0..7 are UD edges; edges 8..11 are the 4 UD-slice (equatorial) edges.
const EDGE_POS: readonly Vec3[] = [
  [1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1],
  [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1],
  [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1],
];

const CENTER_POS: readonly Vec3[] = [
  [0, 1, 0], [1, 0, 0], [0, 0, 1],
  [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];

// Phase 2 allowed moves out of the 18 outer-face moves (face * 3 + (power - 1)).
// U(0,1,2), R2(4), F2(7), D(9,10,11), L2(13), B2(16).
const P2_MOVES = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16] as const;

interface Cubie {
  cp: Uint8Array;
  co: Uint8Array;
  ep: Uint8Array;
  eo: Uint8Array;
  cent: Uint8Array;
}

const sameVec = (a: Vec3, b: Vec3): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

function cornerOri(home: Vec3, pos: Vec3, rot: Mat3): number {
  const v = mat3.apply(rot, [0, home[1], 0]).map(Math.round);
  if (Math.abs(v[1]) === 1) return 0;
  const parity = pos[0] * pos[1] * pos[2];
  // Clockwise order looking from outside: Y -> X -> Z if parity > 0, else Y -> Z -> X.
  const isX = Math.abs(v[0]) === 1;
  return parity > 0 ? (isX ? 1 : 2) : (isX ? 2 : 1);
}

function edgeOri(home: Vec3, pos: Vec3, rot: Mat3): number {
  const primary: Vec3 = home[1] !== 0 ? [0, home[1], 0] : [0, 0, home[2]];
  const v = mat3.apply(rot, primary).map(Math.round);
  return pos[1] !== 0 ? (Math.abs(v[1]) === 1 ? 0 : 1) : (Math.abs(v[2]) === 1 ? 0 : 1);
}

function centerOri(face: number, rot: Mat3): number {
  const { axis, dir } = FACE_SPEC[face];
  for (let k = 0; k < 4; k++) {
    const q = mat3.quarter(axis, dir * k);
    if (q.every((v, i) => Math.round(v) === Math.round(rot[i]))) return k;
  }
  return 0;
}

function readPuzzle(puzzle: SolverPuzzle): Cubie {
  const cp = new Uint8Array(8), co = new Uint8Array(8);
  const ep = new Uint8Array(12), eo = new Uint8Array(12);
  const cent = new Uint8Array(6);
  for (const piece of puzzle.pieces) {
    if (piece.type === 'corner') {
      const slot = CORNER_POS.findIndex((v) => sameVec(v, piece.pos));
      const id = CORNER_POS.findIndex((v) => sameVec(v, piece.home));
      cp[slot] = id;
      co[slot] = cornerOri(piece.home, piece.pos, piece.rot);
    } else if (piece.type === 'edge') {
      const slot = EDGE_POS.findIndex((v) => sameVec(v, piece.pos));
      const id = EDGE_POS.findIndex((v) => sameVec(v, piece.home));
      ep[slot] = id;
      eo[slot] = edgeOri(piece.home, piece.pos, piece.rot);
    } else {
      const f = CENTER_POS.findIndex((v) => sameVec(v, piece.home));
      cent[f] = centerOri(f, piece.rot);
    }
  }
  return { cp, co, ep, eo, cent };
}

function identityCubie(): Cubie {
  const cp = new Uint8Array(8), ep = new Uint8Array(12);
  for (let i = 0; i < 8; i++) cp[i] = i;
  for (let i = 0; i < 12; i++) ep[i] = i;
  return { cp, co: new Uint8Array(8), ep, eo: new Uint8Array(12), cent: new Uint8Array(6) };
}

// Apply move `b` after state `a`.
function mulCubie(a: Cubie, b: Cubie): Cubie {
  const cp = new Uint8Array(8), co = new Uint8Array(8);
  const ep = new Uint8Array(12), eo = new Uint8Array(12);
  const cent = new Uint8Array(6);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) & 1;
  }
  for (let i = 0; i < 6; i++) cent[i] = (a.cent[i] + b.cent[i]) & 3;
  return { cp, co, ep, eo, cent };
}

function buildFaceMove(face: number): Cubie {
  const { axis, layer, dir } = FACE_SPEC[face];
  const q = mat3.quarter(axis, dir);
  const cp = new Uint8Array(8), co = new Uint8Array(8);
  const ep = new Uint8Array(12), eo = new Uint8Array(12);
  const cent = new Uint8Array(6);

  for (let id = 0; id < 8; id++) {
    const home = CORNER_POS[id];
    const hit = home[axis] === layer;
    const pos: Vec3 = hit ? mat3.apply(q, home).map(Math.round) as unknown as Vec3 : home;
    const rot = hit ? q : mat3.identity();
    const slot = CORNER_POS.findIndex((v) => sameVec(v, pos));
    cp[slot] = id;
    co[slot] = cornerOri(home, pos, rot);
  }
  for (let id = 0; id < 12; id++) {
    const home = EDGE_POS[id];
    const hit = home[axis] === layer;
    const pos: Vec3 = hit ? mat3.apply(q, home).map(Math.round) as unknown as Vec3 : home;
    const rot = hit ? q : mat3.identity();
    const slot = EDGE_POS.findIndex((v) => sameVec(v, pos));
    ep[slot] = id;
    eo[slot] = edgeOri(home, pos, rot);
  }
  cent[face] = 1;
  return { cp, co, ep, eo, cent };
}

// ───── Coordinate encoders & decoders ─────

function encodeTwist(co: Uint8Array): number {
  let v = 0;
  for (let i = 0; i < 7; i++) v = v * 3 + co[i];
  return v;
}

function decodeTwist(v: number, out: Uint8Array): void {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    out[i] = v % 3;
    sum += out[i];
    v = (v - out[i]) / 3;
  }
  out[7] = (3 - (sum % 3)) % 3;
}

function encodeFlip(eo: Uint8Array): number {
  let v = 0;
  for (let i = 0; i < 11; i++) v = (v << 1) | eo[i];
  return v;
}

function decodeFlip(v: number, out: Uint8Array): void {
  let parity = 0;
  for (let i = 10; i >= 0; i--) {
    out[i] = v & 1;
    parity ^= out[i];
    v >>= 1;
  }
  out[11] = parity;
}

const C = Array.from({ length: 13 }, (_, n) =>
  Array.from({ length: 5 }, (_, k) => {
    if (k > n) return 0;
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (n - i + 1)) / i;
    return Math.round(r);
  }),
);

// Combinatorial index in [0, 495) of which 4 slots hold UD-slice edges {8..11}.
// Solved ({8, 9, 10, 11}) maps to 0.
function encodeSlice(ep: Uint8Array): number {
  let idx = 0, k = 4;
  for (let i = 0; i < 12 && k > 0; i++) {
    if (ep[i] >= 8) {
      idx += C[11 - i][k];
      k--;
    }
  }
  return idx;
}

function decodeSlice(idx: number, out: Uint8Array): void {
  let k = 4, ud = 0, sl = 8;
  for (let i = 0; i < 12; i++) {
    const c = k > 0 ? C[11 - i][k] : 0;
    if (k > 0 && idx >= c) {
      out[i] = sl++;
      idx -= c;
      k--;
    } else {
      out[i] = ud++;
    }
  }
}

function encodePerm(arr: Uint8Array, offset: number, len: number): number {
  let code = 0;
  for (let i = 0; i < len; i++) {
    let smaller = 0;
    const cur = arr[offset + i];
    for (let j = i + 1; j < len; j++) if (arr[offset + j] < cur) smaller++;
    code = code * (len - i) + smaller;
  }
  return code;
}

function decodePerm(code: number, out: Uint8Array, offset: number, len: number, base: number): void {
  const digits = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    const radix = len - i;
    digits[i] = code % radix;
    code = (code - digits[i]) / radix;
  }
  const used = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    let want = digits[i];
    for (let j = 0; j < len; j++) {
      if (used[j]) continue;
      if (want === 0) { used[j] = 1; out[offset + i] = base + j; break; }
      want--;
    }
  }
}

function encodeCent(cent: Uint8Array): number {
  return cent[0] | (cent[1] << 2) | (cent[2] << 4) | (cent[3] << 6) | (cent[4] << 8) | (cent[5] << 10);
}

// ───── Center orientation solver (all 2,048 reachable states) ─────

interface CenterGen {
  delta: number[];        // per-face quarter-turn delta (mod 4)
  twists: SolverTwist[];  // mechanism-space moves leaving view & all corners/edges intact
}

// Generate all 24 proper cube rotations in SO(3, Z) to conjugate base center algs.
function allCubeRotations(): Mat3[] {
  const rots: Mat3[] = [];
  const seen = new Set<string>();
  const q: Mat3[] = [mat3.identity()];
  const gens = [mat3.quarter(0, 1), mat3.quarter(1, 1), mat3.quarter(2, 1)];
  while (q.length) {
    const cur = q.shift()!;
    const key = cur.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    rots.push(cur);
    for (const g of gens) {
      const next = mat3.mul(cur, g).map(Math.round);
      if (!seen.has(next.join(','))) q.push(next);
    }
  }
  return rots;
}

// Compile view-relative notation (with M, E, S slice turns) conjugated by cube
// orientation `rot0` into mechanism-space SolverTwists.
function compileCenterAlg(alg: string, rot0: Mat3): { twists: SolverTwist[]; delta: number[] } {
  let frame = rot0;
  const twists: SolverTwist[] = [];
  const faceOf = (dir: Vec3) => {
    const v = mat3.apply(mat3.transpose(frame), dir).map(Math.round);
    const axis = v.findIndex((n) => n !== 0);
    const sign = Math.sign(v[axis]);
    return { axis, sign };
  };
  const DIRS: Record<string, Vec3> = {
    R: [1, 0, 0], L: [-1, 0, 0], U: [0, 1, 0], D: [0, -1, 0], F: [0, 0, 1], B: [0, 0, -1],
    M: [1, 0, 0], E: [0, 1, 0], S: [0, 0, 1],
  };
  const SLICE_DIR: Record<string, number> = { M: 1, E: 1, S: -1 };

  // Also track center orientations by directly rotating 6 virtual centers.
  const cRots: Mat3[] = Array.from({ length: 6 }, () => mat3.identity());
  const applyCenters = (axis: number, signs: Pair, turns: number) => {
    for (const layer of [-1, 1]) {
      const s = signs[layer < 0 ? 0 : 1];
      if (!s) continue;
      const q = mat3.quarter(axis, s * turns);
      for (let f = 0; f < 6; f++) {
        if (CENTER_POS[f][axis] === layer) cRots[f] = mat3.mul(q, cRots[f]).map(Math.round);
      }
    }
  };

  for (const tok of alg.trim().split(/\s+/)) {
    const ch = tok[0];
    const mult = tok.endsWith('2') ? 2 : tok.endsWith("'") ? -1 : 1;
    const { axis, sign } = faceOf(DIRS[ch]);
    if (ch in SLICE_DIR) {
      const turns = SLICE_DIR[ch] * sign * mult;
      const signs: Pair = [-1, -1];
      twists.push({ axis, signs, viewSign: 1, angle: turns * QUARTER });
      applyCenters(axis, signs, turns);
      frame = mat3.mul(frame, mat3.quarter(axis, turns)).map(Math.round);
    } else {
      const turns = -sign * mult;
      const signs: Pair = [sign < 0 ? 1 : 0, sign > 0 ? 1 : 0];
      twists.push({ axis, signs, viewSign: 0, angle: turns * QUARTER });
      applyCenters(axis, signs, turns);
    }
  }
  const delta = cRots.map((rot, f) => centerOri(f, rot));
  return { twists, delta };
}

interface CenterTable {
  dist: Uint8Array;              // optimal move count to solve each center code (4096 entries)
  prev: Int16Array;              // predecessor center code (-1 for solved)
  gen: Int16Array;               // generator index applied from `prev` to reach state
  gens: CenterGen[];
}

function buildCenterTable(): CenterTable {
  // Base algorithms verified to leave all corners, edges, and camera view intact:
  //   8 moves: adjacent ±90°, opposite ±90°, adjacent 180°+180°, opposite 180°+180°
  //   12 moves: single 180°
  const bases = [
    "M' E M U' M' E' M U",           // 8 moves: adjacent ±90°
    "M' E2 M U M' E2 M U'",          // 8 moves: opposite ±90°
    "M' U2 M E M' U2 M E'",          // 8 moves: adjacent 180°+180°
    "M' U2 M E2 M' U2 M E2",         // 8 moves: opposite 180°+180°
    "R L U2 R' L' U R L U2 R' L' U", // 12 moves: single 180°
  ];
  const byDelta = new Map<string, CenterGen>();
  for (const rot of allCubeRotations()) {
    for (const alg of bases) {
      const { twists, delta } = compileCenterAlg(alg, rot);
      const key = delta.join(',');
      const existing = byDelta.get(key);
      if (!existing || twists.length < existing.twists.length) {
        byDelta.set(key, { delta, twists });
      }
    }
  }
  const gens = [...byDelta.values()];

  // Dijkstra over 4096 states from solved (0) using inverse deltas so each entry
  // stores the shortest move sequence to REDUCE a center state back to 0.
  const dist = new Uint8Array(4096).fill(255);
  const prev = new Int16Array(4096).fill(-1);
  const gen = new Int16Array(4096).fill(-1);
  dist[0] = 0;

  // Bucketed Dijkstra (weights are only 8 and 12; max dist <= 28).
  const buckets: number[][] = Array.from({ length: 64 }, () => []);
  buckets[0].push(0);
  for (let d = 0; d < buckets.length; d++) {
    const list = buckets[d];
    for (let idx = 0; idx < list.length; idx++) {
      const s = list[idx];
      if (dist[s] !== d) continue;
      const c0 = s & 3, c1 = (s >> 2) & 3, c2 = (s >> 4) & 3;
      const c3 = (s >> 6) & 3, c4 = (s >> 8) & 3, c5 = (s >> 10) & 3;
      for (let g = 0; g < gens.length; g++) {
        const { delta, twists } = gens[g];
        const nd = d + twists.length;
        // If applying `gens[g]` to state `next` gives `s`, then `next = s - delta (mod 4)`.
        const next = ((c0 - delta[0]) & 3)
          | (((c1 - delta[1]) & 3) << 2)
          | (((c2 - delta[2]) & 3) << 4)
          | (((c3 - delta[3]) & 3) << 6)
          | (((c4 - delta[4]) & 3) << 8)
          | (((c5 - delta[5]) & 3) << 10);
        if (nd < dist[next]) {
          dist[next] = nd;
          prev[next] = s;
          gen[next] = g;
          buckets[nd].push(next);
        }
      }
    }
  }
  return { dist, prev, gen, gens };
}

// ───── Lazy-initialized Kociemba tables ─────

interface Tables {
  moves: Cubie[];
  twistMove: Uint16Array;
  flipMove: Uint16Array;
  sliceMove: Uint16Array;
  pruneTwistSlice: Uint8Array;
  pruneFlipSlice: Uint8Array;
  cpMove: Uint16Array;
  udEpMove: Uint16Array;
  slicePMove: Uint8Array;
  pruneCpSlice: Uint8Array;
  pruneEpSlice: Uint8Array;
  centers: CenterTable;
}

let cached: Tables | null = null;

function buildPrune(
  nA: number,
  nB: number,
  nMoves: number,
  moveA: Uint16Array,
  moveB: Uint16Array | Uint8Array,
): Uint8Array {
  const total = nA * nB;
  const table = new Uint8Array(total).fill(255);
  const queue = new Int32Array(total);
  let head = 0, tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const idx = queue[head++];
    const d = table[idx] + 1;
    const a = Math.floor(idx / nB);
    const b = idx - a * nB;
    const aOff = a * nMoves, bOff = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const next = moveA[aOff + m] * nB + moveB[bOff + m];
      if (table[next] === 255) {
        table[next] = d;
        queue[tail++] = next;
      }
    }
  }
  return table;
}

function getTables(): Tables {
  if (cached) return cached;

  // Build all 18 outer-face cubie moves directly from mat3.quarter.
  const moves: Cubie[] = [];
  for (let f = 0; f < 6; f++) {
    const m1 = buildFaceMove(f);
    const m2 = mulCubie(m1, m1);
    const m3 = mulCubie(m2, m1);
    moves.push(m1, m2, m3);
  }

  // Phase 1 move tables (18 moves).
  const twistMove = new Uint16Array(2187 * 18);
  const flipMove = new Uint16Array(2048 * 18);
  const sliceMove = new Uint16Array(495 * 18);
  const tmp = identityCubie();

  for (let i = 0; i < 2187; i++) {
    decodeTwist(i, tmp.co);
    for (let m = 0; m < 18; m++) {
      const mv = moves[m];
      let v = 0;
      for (let c = 0; c < 7; c++) v = v * 3 + ((tmp.co[mv.cp[c]] + mv.co[c]) % 3);
      twistMove[i * 18 + m] = v;
    }
  }

  for (let i = 0; i < 2048; i++) {
    decodeFlip(i, tmp.eo);
    for (let m = 0; m < 18; m++) {
      const mv = moves[m];
      let v = 0;
      for (let e = 0; e < 11; e++) v = (v << 1) | ((tmp.eo[mv.ep[e]] + mv.eo[e]) & 1);
      flipMove[i * 18 + m] = v;
    }
  }

  const epOut = new Uint8Array(12);
  for (let i = 0; i < 495; i++) {
    decodeSlice(i, tmp.ep);
    for (let m = 0; m < 18; m++) {
      const mv = moves[m];
      for (let e = 0; e < 12; e++) epOut[e] = tmp.ep[mv.ep[e]];
      sliceMove[i * 18 + m] = encodeSlice(epOut);
    }
  }

  // Phase 2 move tables (10 moves).
  const cpMove = new Uint16Array(40320 * 10);
  const udEpMove = new Uint16Array(40320 * 10);
  const slicePMove = new Uint8Array(24 * 10);
  const cpOut = new Uint8Array(8);
  const udOut = new Uint8Array(8);
  const slOut = new Uint8Array(4);

  for (let i = 0; i < 40320; i++) {
    decodePerm(i, tmp.cp, 0, 8, 0);
    for (let k = 0; k < 10; k++) {
      const mv = moves[P2_MOVES[k]];
      for (let c = 0; c < 8; c++) cpOut[c] = tmp.cp[mv.cp[c]];
      cpMove[i * 10 + k] = encodePerm(cpOut, 0, 8);
    }
  }

  for (let i = 0; i < 40320; i++) {
    decodePerm(i, tmp.ep, 0, 8, 0);
    for (let k = 0; k < 10; k++) {
      const mv = moves[P2_MOVES[k]];
      for (let e = 0; e < 8; e++) udOut[e] = tmp.ep[mv.ep[e]];
      udEpMove[i * 10 + k] = encodePerm(udOut, 0, 8);
    }
  }

  for (let i = 0; i < 24; i++) {
    decodePerm(i, tmp.ep, 8, 4, 8);
    for (let k = 0; k < 10; k++) {
      const mv = moves[P2_MOVES[k]];
      for (let e = 0; e < 4; e++) slOut[e] = tmp.ep[mv.ep[8 + e]];
      slicePMove[i * 10 + k] = encodePerm(slOut, 0, 4);
    }
  }

  const pruneTwistSlice = buildPrune(2187, 495, 18, twistMove, sliceMove);
  const pruneFlipSlice = buildPrune(2048, 495, 18, flipMove, sliceMove);
  const pruneCpSlice = buildPrune(40320, 24, 10, cpMove, slicePMove);
  const pruneEpSlice = buildPrune(40320, 24, 10, udEpMove, slicePMove);
  const centers = buildCenterTable();

  cached = {
    moves,
    twistMove, flipMove, sliceMove, pruneTwistSlice, pruneFlipSlice,
    cpMove, udEpMove, slicePMove, pruneCpSlice, pruneEpSlice,
    centers,
  };
  return cached;
}

// Convert outer-face move id (0..17) into a mechanism-space SolverTwist.
function moveToTwist(m: number): SolverTwist {
  const face = Math.floor(m / 3);
  const power = (m % 3) + 1;   // 1 = +90°, 2 = 180°, 3 = -90°
  const { axis, layer, dir } = FACE_SPEC[face];
  const turns = power === 3 ? -dir : dir * power;
  return {
    axis,
    signs: [layer < 0 ? 1 : 0, layer > 0 ? 1 : 0],
    viewSign: 0,
    angle: turns * QUARTER,
  };
}

// Reconstruct center-fix twists for a given encoded center state `code`.
function centerFixTwists(table: CenterTable, code: number): SolverTwist[] {
  const out: SolverTwist[] = [];
  let s = code;
  while (s !== 0) {
    const g = table.gen[s];
    if (g < 0) break;
    out.push(...table.gens[g].twists);
    s = table.prev[s];
  }
  return out;
}

export function prepareSolverTables(): void {
  getTables();
}

// Solve the current puzzle state (excluding ghost offset) into a short sequence
// of mechanism-space twists that puts every piece home with identity rotation
// (all corners, edges, and all 6 Ghost Cube center orientations).
export function solveGhostCube(puzzle: SolverPuzzle, timeBudgetMs = 40): SolverTwist[] {
  return solveCubie(readPuzzle(puzzle), timeBudgetMs);
}

// A random-state scramble, as the WCA requires of its scrambles (Regulation
// 4b3): twists that take the puzzle, from wherever it is now, to a state
// drawn at random from every state, each as likely as any other, but never
// one a single turn would solve. Found as the official scrambler finds
// them: draw the state, solve it, and play the solution backwards. As for a
// 3x3x3, whose centres look alike however they turn, the state is where
// the corners and edges are and how they are turned; the centres end up
// however the moves leave them.
export function randomStateScramble(puzzle: Puzzle, timeBudgetMs = 40): SolverTwist[] {
  const T = getTables();
  const now = readPuzzle(puzzle);
  for (;;) {
    // Drawn as a turn of the puzzle from where it is, which leaves the
    // state it ends in just as evenly drawn.
    const turn = randomCubie();
    const end = mulCubie(now, turn);
    if (sameCubie(end, identityCubie()) || T.moves.some((move) => sameCubie(end, move))) continue;
    // `turn` solved, backwards, is `turn` itself.
    return solveCubie(turn, timeBudgetMs, false).reverse().map((t) => ({ ...t, angle: -t.angle }));
  }
}

// The corners and edges in a state drawn at random, every reachable one
// alike likely: anywhere, any way round, as far as the mechanism allows.
// The corners' twists add up to whole turns, the edges' flips pair up, and
// corners and edges are permuted with the same parity. Each fix-up maps the
// draws that break a rule one to one onto those that keep it, so what is
// left stays even. The centres are left as they are.
function randomCubie(random: () => number = Math.random): Cubie {
  const below = (n: number) => Math.floor(random() * n);
  const shuffled = (n: number) => {
    const a = Uint8Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = below(i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const parity = (a: Uint8Array) => {
    let odd = 0;
    for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) if (a[i] > a[j]) odd ^= 1;
    return odd;
  };
  const cp = shuffled(8), ep = shuffled(12);
  if (parity(ep) !== parity(cp)) [ep[0], ep[1]] = [ep[1], ep[0]];
  const co = new Uint8Array(8), eo = new Uint8Array(12);
  let twist = 0, flip = 0;
  for (let i = 0; i < 7; i++) twist += co[i] = below(3);
  co[7] = (3 - (twist % 3)) % 3;
  for (let i = 0; i < 11; i++) flip += eo[i] = below(2);
  eo[11] = flip & 1;
  return { cp, co, ep, eo, cent: new Uint8Array(6) };
}

// Whether two states put the corners and edges alike, whatever their centres.
const sameCubie = (a: Cubie, b: Cubie): boolean =>
  (['cp', 'co', 'ep', 'eo'] as const).every((key) => a[key].every((v, i) => v === b[key][i]));

// Moves that solve `start`: its centres turned home too, unless `centres` is
// false, as for a 3x3x3, when they are left however the moves leave them.
function solveCubie(start: Cubie, timeBudgetMs: number, centres = true): SolverTwist[] {
  const T = getTables();

  const twist0 = encodeTwist(start.co);
  const flip0 = encodeFlip(start.eo);
  const slice0 = encodeSlice(start.ep);
  const cp0 = encodePerm(start.cp, 0, 8);
  const cent0 = encodeCent(start.cent);

  // Already solved in aligned space?
  if (twist0 === 0 && flip0 === 0 && slice0 === 0 && cp0 === 0
    && encodePerm(start.ep, 0, 8) === 0 && encodePerm(start.ep, 8, 4) === 0) {
    return cent0 === 0 || !centres ? [] : centerFixTwists(T.centers, cent0);
  }

  let bestMoves: number[] | null = null;
  let bestCent = 0;
  let bestTotal = Infinity;
  const deadline = performance.now() + timeBudgetMs;
  let nodes = 0;
  let timedOut = false;

  const p1Path = new Int8Array(24);
  const p2Path = new Int8Array(24);

  // Skip redundant consecutive moves on the same face, and canonicalize
  // opposite faces (U before D, R before L, F before B).
  const skipFace = (face: number, lastFace: number): boolean =>
    face === lastFace || (lastFace >= 3 && face === lastFace - 3);

  const searchP2 = (
    cp: number,
    udEp: number,
    slP: number,
    depth: number,
    maxDepth: number,
    lastFace: number,
  ): boolean => {
    if (timedOut) return false;
    if ((++nodes & 4095) === 0 && bestMoves && performance.now() >= deadline) {
      timedOut = true;
      return false;
    }
    const h = Math.max(T.pruneCpSlice[cp * 24 + slP], T.pruneEpSlice[udEp * 24 + slP]);
    const rem = maxDepth - depth;
    if (h > rem) return false;
    if (rem === 0) return cp === 0 && udEp === 0 && slP === 0;
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const face = Math.floor(m / 3);
      if (skipFace(face, lastFace)) continue;
      p2Path[depth] = m;
      if (searchP2(
        T.cpMove[cp * 10 + k],
        T.udEpMove[udEp * 10 + k],
        T.slicePMove[slP * 10 + k],
        depth + 1,
        maxDepth,
        face,
      )) return true;
    }
    return false;
  };

  const tryPhase2 = (d1: number, p2Cap: number): void => {
    // Compute side-center parities cheaply before applying cubie multiplications:
    // Phase 2 only applies R2/L2/F2/B2 to side faces, so odd (±90°) side centers
    // cannot be fixed in Phase 2 and bound the remaining center-fix cost.
    let c1 = start.cent[1], c2 = start.cent[2], c4 = start.cent[4], c5 = start.cent[5];
    for (let i = 0; i < d1; i++) {
      const m = p1Path[i];
      const f = Math.floor(m / 3);
      const p = (m % 3) + 1;
      if (f === 1) c1 += p;
      else if (f === 2) c2 += p;
      else if (f === 4) c4 += p;
      else if (f === 5) c5 += p;
    }
    const oddSides = (c1 & 1) + (c2 & 1) + (c4 & 1) + (c5 & 1);
    const minCenterCost = !centres ? 0 : oddSides >= 3 ? 16 : oddSides >= 1 ? 8 : 0;
    const maxD2 = Math.min(p2Cap, bestTotal - d1 - minCenterCost - 1);
    if (maxD2 < 0) return;

    // Apply Phase 1 moves to start cubie to obtain exact Phase 2 coords & centers.
    let cur = start;
    for (let i = 0; i < d1; i++) cur = mulCubie(cur, T.moves[p1Path[i]]);
    const cp = encodePerm(cur.cp, 0, 8);
    const udEp = encodePerm(cur.ep, 0, 8);
    const slP = encodePerm(cur.ep, 8, 4);
    const h2 = Math.max(T.pruneCpSlice[cp * 24 + slP], T.pruneEpSlice[udEp * 24 + slP]);
    if (h2 > maxD2) return;

    const lastP1Face = d1 > 0 ? Math.floor(p1Path[d1 - 1] / 3) : -1;
    for (let d2 = h2; d2 <= maxD2; d2++) {
      if (searchP2(cp, udEp, slP, 0, d2, lastP1Face)) {
        const cent = cur.cent.slice();
        for (let i = 0; i < d2; i++) {
          const m = p2Path[i];
          const f = Math.floor(m / 3);
          cent[f] = (cent[f] + (m % 3) + 1) & 3;
        }
        const centCode = encodeCent(cent);
        const cCost = centres ? T.centers.dist[centCode] : 0;
        const total = d1 + d2 + cCost;
        if (total < bestTotal) {
          bestTotal = total;
          bestCent = centCode;
          bestMoves = [...p1Path.subarray(0, d1), ...p2Path.subarray(0, d2)];
        }
        return;
      }
      if (timedOut) return;
    }
  };

  const searchP1 = (
    tw: number,
    fl: number,
    sl: number,
    depth: number,
    maxDepth: number,
    lastFace: number,
    p2Cap: number,
  ): void => {
    if (timedOut) return;
    if ((++nodes & 4095) === 0 && bestMoves && performance.now() >= deadline) {
      timedOut = true;
      return;
    }
    const h = Math.max(T.pruneTwistSlice[tw * 495 + sl], T.pruneFlipSlice[fl * 495 + sl]);
    const rem = maxDepth - depth;
    if (h > rem) return;
    if (rem === 0) {
      tryPhase2(depth, p2Cap);
      return;
    }
    for (let m = 0; m < 18; m++) {
      const face = Math.floor(m / 3);
      if (skipFace(face, lastFace)) continue;
      // Avoid ending Phase 1 on a Phase 2 move (unless depth === 0), since that
      // splits an identical solution across Phase 1 / Phase 2 unnecessarily.
      if (rem === 1 && (face === 0 || face === 3 || m % 3 === 1)) continue;
      p1Path[depth] = m;
      searchP1(
        T.twistMove[tw * 18 + m],
        T.flipMove[fl * 18 + m],
        T.sliceMove[sl * 18 + m],
        depth + 1,
        maxDepth,
        face,
        p2Cap,
      );
      if (timedOut || bestTotal <= 22) return;
    }
  };

  const minD1 = Math.max(T.pruneTwistSlice[twist0 * 495 + slice0], T.pruneFlipSlice[flip0 * 495 + slice0]);
  // Fast pass capping Phase 2 at 11 moves explores many Phase 1 branches quickly,
  // frequently landing on a solution whose centers need 0 or 8 moves.
  for (let d1 = minD1; d1 <= 12 && d1 < bestTotal; d1++) {
    searchP1(twist0, flip0, slice0, 0, d1, -1, 11);
    if (timedOut || bestTotal <= 22) break;
  }
  // Fallback pass without Phase 2 cap if nothing was found within 11 Phase 2 moves.
  if (!bestMoves) {
    timedOut = false;
    for (let d1 = minD1; d1 <= 12 && !bestMoves; d1++) {
      searchP1(twist0, flip0, slice0, 0, d1, -1, 18);
    }
  }

  if (!bestMoves) return [];
  const chosen: number[] = bestMoves;
  return [
    ...chosen.map(moveToTwist),
    ...(centres ? centerFixTwists(T.centers, bestCent) : []),
  ];
}
