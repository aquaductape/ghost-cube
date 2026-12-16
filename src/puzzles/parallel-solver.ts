// Purdubik-style Parallel Axial Two-Phase solver for the 3×3×3 Ghost Cube
// (corners, edges, and all 6 center orientations) plus general same-axis
// parallel twist compression for arbitrary N×N×N cubes and A×B×C cuboids.
//
// Like high-speed axial cube-solving machines (e.g. Purdubik's Cube /
// rob-twophase), opposite faces on the same mechanism axis (R+L, U+D, F+B)
// share zero pieces and execute simultaneously in a single parallel step
// with a stationary core (`viewSign = 0`).
//
// Algorithmic design:
//   - 45 axial moves in Phase 1 (15 non-identity (pos, neg) combos per axis),
//     21 axial moves in Phase 2 (G1 = <U, D, R2, L2, F2, B2>).
//   - 6-probe search across all 3 axis orientations (UD, RL, FB) × forward &
//     inverse using one shared set of lazily initialized pruning tables.
//   - Direct Super-Cube Phase 2 solving all 6 centers to 0 without any
//     trailing center-fix moves whenever side-center parities are even, backed
//     by an enhanced 186-generator parallel axial CenterTable (8-step 1/2/4-
//     center and 12-step arbitrary 4-center pure outer-face commutators).
//   - Weighted execution-time scoring (90° step = 1.0, 180° step ≈ 1.62) so
//     the solver picks the fastest-to-execute parallel sequence.

import { QUARTER, mat3 } from '../math';
import type { Mat3, Vec3 } from '../math';
import type { LayerSigns, Pair, Puzzle } from './puzzle';
import type { SolverPuzzle, SolverTwist } from './solver';

const TWO_PI = Math.PI * 2;
const TOL = 1e-4;

// Scaled execution weights matching `Math.max(0.5, quarters) ** 0.7` (×10).
const QUARTER_COST = 10;
const HALF_COST = 16;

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

// Axis -> [positive-layer face, negative-layer face].
const AXIS_FACES: readonly (readonly [number, number])[] = [
  [1, 4],   // 0 (X): R, L
  [0, 3],   // 1 (Y): U, D
  [2, 5],   // 2 (Z): F, B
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

// 3 cyclic axis-conjugation rotations (det = +1):
//   0: identity (UD-axis in Phase 2)
//   1: X→Y, Y→Z, Z→X (RL-axis in Phase 2)
//   2: X→Z, Y→X, Z→Y (FB-axis in Phase 2)
const ROT_C: readonly Mat3[] = [
  mat3.identity(),
  [0, 0, 1, 1, 0, 0, 0, 1, 0],
  [0, 1, 0, 0, 0, 1, 1, 0, 0],
];

// Standard 10 Phase 2 single-face move ids (out of 18): U(0..2), R2(4), F2(7), D(9..11), L2(13), B2(16).
const P2_10 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16] as const;

interface Cubie {
  cp: Uint8Array;
  co: Uint8Array;
  ep: Uint8Array;
  eo: Uint8Array;
  cent: Uint8Array;
}

interface AxialMove {
  readonly id: number;
  readonly axis: number;
  readonly fPos: number;
  readonly pPos: number;
  readonly fNeg: number;
  readonly pNeg: number;
  readonly cubie: Cubie;
  readonly quarters: number;
  readonly cost: number;
  readonly isP2: boolean;
  readonly sideOddMask: number;
  readonly sideHalfMask: number;
  inv: number;
}

interface ParallelCenterGen {
  readonly moveIds: readonly number[];
  readonly delta: readonly number[];
  readonly cost: number;
  readonly steps: number;
}

interface ParallelCenterTable {
  readonly distCost: Uint16Array;
  readonly distSteps: Uint8Array;
  readonly prev: Int16Array;
  readonly gen: Int16Array;
  readonly gens: readonly ParallelCenterGen[];
}

export interface ParallelTwist {
  axis: number;
  signs: LayerSigns;
  viewSign: number;
  angle: number;
}

const sameVec = (a: Vec3, b: Vec3): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

function cornerOri(home: Vec3, pos: Vec3, rot: Mat3): number {
  const v = mat3.apply(rot, [0, home[1], 0]).map(Math.round);
  if (Math.abs(v[1]) === 1) return 0;
  const parity = pos[0] * pos[1] * pos[2];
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

function invCubie(a: Cubie): Cubie {
  const cp = new Uint8Array(8), co = new Uint8Array(8);
  const ep = new Uint8Array(12), eo = new Uint8Array(12);
  const cent = new Uint8Array(6);
  for (let i = 0; i < 8; i++) {
    cp[a.cp[i]] = i;
    co[a.cp[i]] = (3 - a.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[a.ep[i]] = i;
    eo[a.ep[i]] = a.eo[i];
  }
  for (let i = 0; i < 6; i++) cent[i] = (4 - a.cent[i]) & 3;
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
    const pos = (hit ? mat3.apply(q, home).map(Math.round) : home) as Vec3;
    const rot = hit ? q : mat3.identity();
    const slot = CORNER_POS.findIndex((v) => sameVec(v, pos));
    cp[slot] = id;
    co[slot] = cornerOri(home, pos, rot);
  }
  for (let id = 0; id < 12; id++) {
    const home = EDGE_POS[id];
    const hit = home[axis] === layer;
    const pos = (hit ? mat3.apply(q, home).map(Math.round) : home) as Vec3;
    const rot = hit ? q : mat3.identity();
    const slot = EDGE_POS.findIndex((v) => sameVec(v, pos));
    ep[slot] = id;
    eo[slot] = edgeOri(home, pos, rot);
  }
  cent[face] = 1;
  return { cp, co, ep, eo, cent };
}

// ───── Coordinate encoders & decoders ─────

const C = Array.from({ length: 13 }, (_, n) =>
  Array.from({ length: 5 }, (_, k) => {
    if (k > n) return 0;
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (n - i + 1)) / i;
    return Math.round(r);
  }),
);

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
    const r = len - i;
    digits[i] = code % r;
    code = (code - digits[i]) / r;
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

// Combinatorial index in [0, 70) of which 4 slots out of 8 hold U-layer items {0..3}.
// Solved ({0, 1, 2, 3} in slots 0..3) maps to 0.
function encodeU4(arr: Uint8Array): number {
  let idx = 0, k = 4;
  for (let i = 7; i >= 0 && k > 0; i--) {
    if (arr[i] < 4) {
      idx += C[i][k];
      k--;
    }
  }
  return idx;
}

function decodeU4(idx: number, out: Uint8Array): void {
  let k = 4, u = 0, d = 4;
  for (let i = 7; i >= 0; i--) {
    const c = k > 0 ? C[i][k] : 0;
    if (k > 0 && idx >= c) { out[i] = u++; idx -= c; k--; }
    else { out[i] = d++; }
  }
}

function encodeCent(cent: Uint8Array): number {
  return cent[0] | (cent[1] << 2) | (cent[2] << 4) | (cent[3] << 6) | (cent[4] << 8) | (cent[5] << 10);
}

// ───── Cube rotations & axis conjugation maps ─────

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

type ConjFn = (c: Cubie) => Cubie;

function buildConjMap(R: Mat3, allRots: readonly Mat3[]): ConjFn {
  const Rt = mat3.transpose(R);
  const cornerRot = (home: Vec3, pos: Vec3, ori: number): Mat3 => {
    for (const q of allRots) {
      const p = mat3.apply(q, home).map(Math.round) as unknown as Vec3;
      if (sameVec(p, pos) && cornerOri(home, pos, q) === ori) return q;
    }
    return mat3.identity();
  };
  const edgeRot = (home: Vec3, pos: Vec3, ori: number): Mat3 => {
    for (const q of allRots) {
      const p = mat3.apply(q, home).map(Math.round) as unknown as Vec3;
      if (sameVec(p, pos) && edgeOri(home, pos, q) === ori) return q;
    }
    return mat3.identity();
  };

  const cSlot = new Uint8Array(8), cId = new Uint8Array(8);
  const cOri = Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => new Uint8Array(3)));
  for (let slot = 0; slot < 8; slot++) {
    const newPos = mat3.apply(R, CORNER_POS[slot]).map(Math.round) as unknown as Vec3;
    cSlot[slot] = CORNER_POS.findIndex((v) => sameVec(v, newPos));
    cId[slot] = cSlot[slot];
  }
  for (let slot = 0; slot < 8; slot++) {
    const newPos = CORNER_POS[cSlot[slot]];
    for (let id = 0; id < 8; id++) {
      const newHome = CORNER_POS[cId[id]];
      for (let ori = 0; ori < 3; ori++) {
        const q = cornerRot(CORNER_POS[id], CORNER_POS[slot], ori);
        const nq = mat3.mul(mat3.mul(R, q), Rt).map(Math.round);
        cOri[slot][id][ori] = cornerOri(newHome, newPos, nq);
      }
    }
  }

  const eSlot = new Uint8Array(12), eId = new Uint8Array(12);
  const eOri = Array.from({ length: 12 }, () => Array.from({ length: 12 }, () => new Uint8Array(2)));
  for (let slot = 0; slot < 12; slot++) {
    const newPos = mat3.apply(R, EDGE_POS[slot]).map(Math.round) as unknown as Vec3;
    eSlot[slot] = EDGE_POS.findIndex((v) => sameVec(v, newPos));
    eId[slot] = eSlot[slot];
  }
  for (let slot = 0; slot < 12; slot++) {
    const newPos = EDGE_POS[eSlot[slot]];
    for (let id = 0; id < 12; id++) {
      const newHome = EDGE_POS[eId[id]];
      for (let ori = 0; ori < 2; ori++) {
        const q = edgeRot(EDGE_POS[id], EDGE_POS[slot], ori);
        const nq = mat3.mul(mat3.mul(R, q), Rt).map(Math.round);
        eOri[slot][id][ori] = edgeOri(newHome, newPos, nq);
      }
    }
  }

  const fMap = new Uint8Array(6);
  for (let f = 0; f < 6; f++) {
    const np = mat3.apply(R, CENTER_POS[f]).map(Math.round) as unknown as Vec3;
    fMap[f] = CENTER_POS.findIndex((v) => sameVec(v, np));
  }

  return (c: Cubie): Cubie => {
    const cp = new Uint8Array(8), co = new Uint8Array(8);
    const ep = new Uint8Array(12), eo = new Uint8Array(12);
    const cent = new Uint8Array(6);
    for (let slot = 0; slot < 8; slot++) {
      const ns = cSlot[slot], id = c.cp[slot];
      cp[ns] = cId[id];
      co[ns] = cOri[slot][id][c.co[slot]];
    }
    for (let slot = 0; slot < 12; slot++) {
      const ns = eSlot[slot], id = c.ep[slot];
      ep[ns] = eId[id];
      eo[ns] = eOri[slot][id][c.eo[slot]];
    }
    for (let f = 0; f < 6; f++) cent[fMap[f]] = c.cent[f];
    return { cp, co, ep, eo, cent };
  };
}

// ───── 45 Axial Moves & Fast Prune Builder ─────

function buildAxialCatalog(): {
  faceMoves: Cubie[];
  axMoves: AxialMove[];
  p2ToAx: Uint8Array;
  mergeAx: Int8Array;
} {
  const facePow: Cubie[][] = [];
  const faceMoves: Cubie[] = [];
  for (let f = 0; f < 6; f++) {
    const m0 = identityCubie();
    const m1 = buildFaceMove(f);
    const m2 = mulCubie(m1, m1);
    const m3 = mulCubie(m2, m1);
    facePow.push([m0, m1, m2, m3]);
    faceMoves.push(m1, m2, m3);
  }

  const axMoves: AxialMove[] = [];
  const p2List: number[] = [];
  const mag = (p: number) => (p === 0 ? 0 : p === 2 ? 2 : 1);

  for (let axis = 0; axis < 3; axis++) {
    const [fPos, fNeg] = AXIS_FACES[axis];
    for (let pPos = 0; pPos < 4; pPos++) {
      for (let pNeg = 0; pNeg < 4; pNeg++) {
        if (pPos === 0 && pNeg === 0) continue;
        const id = axMoves.length;
        const cubie = mulCubie(facePow[fPos][pPos], facePow[fNeg][pNeg]);
        const quarters = Math.max(mag(pPos), mag(pNeg));
        const cost = quarters === 1 ? QUARTER_COST : HALF_COST;
        const isP2 = axis === 1 || ((pPos === 0 || pPos === 2) && (pNeg === 0 || pNeg === 2));
        let sideOddMask = 0;
        if (axis === 0) sideOddMask = (pPos & 1) | ((pNeg & 1) << 1);
        else if (axis === 2) sideOddMask = ((pPos & 1) << 2) | ((pNeg & 1) << 3);
        let sideHalfMask = 0;
        if (isP2) {
          if (axis === 0) sideHalfMask = ((pPos >> 1) & 1) | (((pNeg >> 1) & 1) << 1);
          else if (axis === 2) sideHalfMask = (((pPos >> 1) & 1) << 2) | (((pNeg >> 1) & 1) << 3);
          p2List.push(id);
        }
        axMoves.push({
          id, axis, fPos, pPos, fNeg, pNeg, cubie, quarters, cost, isP2, sideOddMask, sideHalfMask, inv: -1,
        });
      }
    }
  }

  for (const m of axMoves) {
    const ipPos = (4 - m.pPos) & 3;
    const ipNeg = (4 - m.pNeg) & 3;
    m.inv = axMoves.findIndex((o) => o.axis === m.axis && o.pPos === ipPos && o.pNeg === ipNeg);
  }

  // Merge lookup: mergeAx[a * 45 + b] = merged id (0..44), -1 (cancels), or -2 (different axes).
  const mergeAx = new Int8Array(45 * 45).fill(-2);
  for (let a = 0; a < 45; a++) {
    for (let b = 0; b < 45; b++) {
      const ma = axMoves[a], mb = axMoves[b];
      if (ma.axis !== mb.axis) continue;
      const pPos = (ma.pPos + mb.pPos) & 3;
      const pNeg = (ma.pNeg + mb.pNeg) & 3;
      mergeAx[a * 45 + b] = (pPos === 0 && pNeg === 0)
        ? -1
        : axMoves.findIndex((o) => o.axis === ma.axis && o.pPos === pPos && o.pNeg === pNeg);
    }
  }

  return { faceMoves, axMoves, p2ToAx: Uint8Array.from(p2List), mergeAx };
}

// Frontier + backward depth-sweep BFS for fast, allocation-light pruning tables.
function buildPruneFast(
  nA: number,
  nB: number,
  nMoves: number,
  moveA: Uint16Array | Uint8Array,
  moveB: Uint16Array | Uint8Array,
): Uint8Array {
  const total = nA * nB;
  const table = new Uint8Array(total).fill(255);
  table[0] = 0;
  let visited = 1, depth = 0;
  let frontier: number[] | null = [0];
  const frontierCap = Math.min(Math.floor(total * 0.12), 200000);
  const backThreshold = total * (nMoves >= 30 ? 0.16 : 0.25);

  while (visited < total) {
    const nextDepth = depth + 1;
    let added = 0;
    if (frontier && frontier.length <= frontierCap) {
      const curFrontier: number[] = frontier;
      const nextFrontier: number[] = [];
      for (let fi = 0; fi < curFrontier.length; fi++) {
        const idx = curFrontier[fi];
        const a = Math.floor(idx / nB);
        const b = idx - a * nB;
        const aOff = a * nMoves, bOff = b * nMoves;
        for (let m = 0; m < nMoves; m++) {
          const next = moveA[aOff + m] * nB + moveB[bOff + m];
          if (table[next] === 255) {
            table[next] = nextDepth;
            added++;
            if (nextFrontier.length <= frontierCap) nextFrontier.push(next);
          }
        }
      }
      frontier = nextFrontier.length <= frontierCap ? nextFrontier : null;
    } else if (visited < backThreshold) {
      frontier = null;
      for (let a = 0; a < nA; a++) {
        const aBase = a * nB, aOff = a * nMoves;
        for (let b = 0; b < nB; b++) {
          if (table[aBase + b] !== depth) continue;
          const bOff = b * nMoves;
          for (let m = 0; m < nMoves; m++) {
            const next = moveA[aOff + m] * nB + moveB[bOff + m];
            if (table[next] === 255) { table[next] = nextDepth; added++; }
          }
        }
      }
    } else {
      frontier = null;
      for (let a = 0; a < nA; a++) {
        const aBase = a * nB, aOff = a * nMoves;
        for (let b = 0; b < nB; b++) {
          const idx = aBase + b;
          if (table[idx] !== 255) continue;
          const bOff = b * nMoves;
          for (let m = 0; m < nMoves; m++) {
            const next = moveA[aOff + m] * nB + moveB[bOff + m];
            if (table[next] === depth) { table[idx] = nextDepth; added++; break; }
          }
        }
      }
    }
    if (added === 0) break;
    visited += added;
    depth = nextDepth;
  }
  return table;
}

function compressAxMoves(moves: readonly number[], mergeAx: Int8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < moves.length; i++) {
    const id = moves[i];
    if (out.length) {
      const m = mergeAx[out[out.length - 1] * 45 + id];
      if (m >= -1) {
        out.pop();
        if (m >= 0) out.push(m);
        continue;
      }
    }
    out.push(id);
  }
  return out;
}

// ───── Enhanced Parallel Axial Center Table (8-step & 12-step pure outer-face algs) ─────

const ALG_DIRS: Record<string, Vec3> = {
  R: [1, 0, 0], L: [-1, 0, 0], U: [0, 1, 0], D: [0, -1, 0], F: [0, 0, 1], B: [0, 0, -1],
  M: [1, 0, 0], E: [0, 1, 0], S: [0, 0, 1],
};
const SLICE_DIR: Record<string, number> = { M: 1, E: 1, S: -1 };

function compileParallelCenterAlg(
  steps: readonly string[],
  rot0: Mat3,
  axMoves: readonly AxialMove[],
  mergeAx: Int8Array,
): ParallelCenterGen | null {
  let frame = rot0;
  const rawIds: number[] = [];
  const faceOf = (dir: Vec3) => {
    const v = mat3.apply(mat3.transpose(frame), dir).map(Math.round);
    const axis = v.findIndex((n) => n !== 0);
    return { axis, sign: Math.sign(v[axis]) };
  };

  let state = identityCubie();
  for (const step of steps) {
    const toks = step.trim().split(/\s+/);
    let stepAxis = -1, deltaPos = 0, deltaNeg = 0, frameTurns = 0;
    for (const tok of toks) {
      const ch = tok[0];
      const mult = tok.endsWith('2') ? 2 : tok.endsWith("'") ? -1 : 1;
      const { axis, sign } = faceOf(ALG_DIRS[ch]);
      if (stepAxis < 0) stepAxis = axis;
      if (ch in SLICE_DIR) {
        const turns = SLICE_DIR[ch] * sign * mult;
        deltaNeg += -turns;
        deltaPos += -turns;
        frameTurns += turns;
      } else {
        const turns = -sign * mult;
        if (sign > 0) deltaPos += turns;
        else deltaNeg += turns;
      }
    }
    if (frameTurns) frame = mat3.mul(frame, mat3.quarter(stepAxis, frameTurns)).map(Math.round);
    const [fPos, fNeg] = AXIS_FACES[stepAxis];
    const pPos = (((deltaPos * FACE_SPEC[fPos].dir) % 4) + 4) % 4;
    const pNeg = (((deltaNeg * FACE_SPEC[fNeg].dir) % 4) + 4) % 4;
    if (pPos === 0 && pNeg === 0) continue;
    const m = axMoves.find((o) => o.axis === stepAxis && o.pPos === pPos && o.pNeg === pNeg)!;
    rawIds.push(m.id);
    state = mulCubie(state, m.cubie);
  }

  const leavesPiecesIntact = state.cp.every((v, i) => v === i)
    && state.co.every((v) => v === 0)
    && state.ep.every((v, i) => v === i)
    && state.eo.every((v) => v === 0)
    && frame.every((v, i) => v === rot0[i]);
  if (!leavesPiecesIntact) return null;

  const moveIds = compressAxMoves(rawIds, mergeAx);
  let cost = 0;
  for (const id of moveIds) cost += axMoves[id].cost;
  return { moveIds, delta: [...state.cent], cost, steps: moveIds.length };
}

function buildParallelCenterTable(
  axMoves: readonly AxialMove[],
  mergeAx: Int8Array,
  allRots: readonly Mat3[],
): ParallelCenterTable {
  const powStr = (f: string, p: number) => (p === 0 ? '' : p === 1 ? f : p === 2 ? `${f}2` : `${f}'`);
  const pairStr = (f1: string, p1: number, f2: string, p2: number) =>
    [powStr(f1, p1), powStr(f2, p2)].filter(Boolean).join(' ');

  const bases8: string[][] = [
    // 8-step single 180° & opposite 180°+180° pure parallel outer-face turns.
    ['R L', 'U2', "R' L'", 'U', 'R L', 'U2', "R' L'", 'U'],
    ['R L', 'U2 D2', "R' L'", 'U D', 'R L', 'U2 D2', "R' L'", 'U D'],
    ['R L', 'U2 D2', "R' L'", "U D'", 'R L', 'U2 D2', "R' L'", "U D'"],
  ];

  // 8-step 2-center & 4-center parallel commutators [M' E^k M, U^a D^b] & [M' (U^a D^b) M, E^k].
  for (const ePow of [1, 2]) {
    const e1 = powStr('E', ePow), eInv = powStr('E', (4 - ePow) & 3);
    for (let a = 0; a < 4; a++) {
      for (let b = 0; b < 4; b++) {
        if (a === 0 && b === 0) continue;
        const fwd = pairStr('U', a, 'D', b);
        const rev = pairStr('U', (4 - a) & 3, 'D', (4 - b) & 3);
        bases8.push(["M'", e1, 'M', fwd, "M'", eInv, 'M', rev]);
        bases8.push(["M'", fwd, 'M', e1, "M'", rev, 'M', eInv]);
      }
    }
  }

  // 12-step arbitrary 4-center parallel twists (U+D+R+L ≡ 0 mod 4).
  const bases12: string[][] = [];
  for (let a = 0; a < 4; a++) {
    for (let b = 0; b < 4; b++) {
      if (a === 0 && b === 0) continue;
      for (let c = 0; c < 4; c++) {
        for (let d = 0; d < 4; d++) {
          if (c === 0 && d === 0) continue;
          const e = (8 - a - c) & 3, f = (8 - b - d) & 3;
          if (e === 0 && f === 0) continue;
          bases12.push([
            "M'", 'E', 'M', pairStr('U', a, 'D', b),
            "M'", 'E', 'M', pairStr('U', c, 'D', d),
            "M'", 'E2', 'M', pairStr('U', e, 'D', f),
          ]);
        }
      }
    }
  }

  const byDelta = new Map<string, ParallelCenterGen>();
  const addCompiled = (alg: readonly string[], rot: Mat3) => {
    const compiled = compileParallelCenterAlg(alg, rot, axMoves, mergeAx);
    if (!compiled) return;
    const key = compiled.delta.join(',');
    if (key === '0,0,0,0,0,0') return;
    const existing = byDelta.get(key);
    if (!existing || compiled.cost < existing.cost || (compiled.cost === existing.cost && compiled.steps < existing.steps)) {
      byDelta.set(key, compiled);
    }
  };

  for (const alg of bases8) for (const rot of allRots) addCompiled(alg, rot);
  for (const alg of bases12) for (const rot of ROT_C) addCompiled(alg, rot);

  const gens = [...byDelta.values()];
  const distCost = new Uint16Array(4096).fill(65535);
  const distSteps = new Uint8Array(4096).fill(255);
  const prev = new Int16Array(4096).fill(-1);
  const gen = new Int16Array(4096).fill(-1);
  distCost[0] = 0;
  distSteps[0] = 0;

  const buckets: number[][] = Array.from({ length: 512 }, () => []);
  buckets[0].push(0);
  for (let c = 0; c < buckets.length; c++) {
    const list = buckets[c];
    for (let idx = 0; idx < list.length; idx++) {
      const s = list[idx];
      if (distCost[s] !== c) continue;
      const c0 = s & 3, c1 = (s >> 2) & 3, c2 = (s >> 4) & 3;
      const c3 = (s >> 6) & 3, c4 = (s >> 8) & 3, c5 = (s >> 10) & 3;
      for (let g = 0; g < gens.length; g++) {
        const { delta, cost, steps } = gens[g];
        const nc = c + cost;
        const ns = distSteps[s] + steps;
        const next = ((c0 - delta[0]) & 3)
          | (((c1 - delta[1]) & 3) << 2)
          | (((c2 - delta[2]) & 3) << 4)
          | (((c3 - delta[3]) & 3) << 6)
          | (((c4 - delta[4]) & 3) << 8)
          | (((c5 - delta[5]) & 3) << 10);
        if (nc < distCost[next] || (nc === distCost[next] && ns < distSteps[next])) {
          distCost[next] = nc;
          distSteps[next] = ns;
          prev[next] = s;
          gen[next] = g;
          if (nc < buckets.length) buckets[nc].push(next);
        }
      }
    }
  }

  return { distCost, distSteps, prev, gen, gens };
}

function centerFixMoveIds(centers: ParallelCenterTable, code: number): number[] {
  const out: number[] = [];
  let s = code;
  while (s !== 0) {
    const g = centers.gen[s];
    if (g < 0) break;
    out.push(...centers.gens[g].moveIds);
    s = centers.prev[s];
  }
  return out;
}

// ───── Lazy-initialized Parallel Axial Tables ─────

interface ParallelTables {
  readonly axMoves: readonly AxialMove[];
  readonly p2ToAx: Uint8Array;
  readonly mergeAx: Int8Array;
  readonly conj: readonly ConjFn[];
  readonly unconjMove: readonly Uint8Array[];
  readonly p1Order: Uint8Array;
  readonly p2Order: Uint8Array;
  readonly permToU4: Uint8Array;
  readonly axAxis: Uint8Array;
  readonly axCost: Uint8Array;
  readonly axIsP2: Uint8Array;
  readonly axSideOdd: Uint8Array;
  readonly p2Axis: Uint8Array;
  readonly p2Cost: Uint8Array;
  readonly p2PPos: Uint8Array;
  readonly p2PNeg: Uint8Array;
  readonly twistMove: Uint16Array;
  readonly flipMove: Uint16Array;
  readonly sliceMove: Uint16Array;
  readonly pruneTwistSlice: Uint8Array;
  readonly pruneFlipSlice: Uint8Array;
  readonly pruneTwistFlip: Uint8Array;
  readonly pruneSliceOdd: Uint8Array;
  readonly pruneTwistOdd: Uint8Array;
  readonly pruneFlipOdd: Uint8Array;
  readonly cpMove: Uint16Array;
  readonly udEpMove: Uint16Array;
  readonly slicePMove: Uint8Array;
  readonly sideHalfMove: Uint8Array;
  readonly udCentMove: Uint8Array;
  readonly pruneCpSlice: Uint8Array;
  readonly pruneEpSlice: Uint8Array;
  readonly pruneCpU4: Uint8Array;
  readonly pruneEpU4: Uint8Array;
  readonly pruneSlCent: Uint8Array;
  readonly centers: ParallelCenterTable;
}

let cachedParallel: ParallelTables | null = null;

function getParallelTables(): ParallelTables {
  if (cachedParallel) return cachedParallel;

  const allRots = allCubeRotations();
  const conj = ROT_C.map((R) => buildConjMap(R, allRots));
  const unconj = ROT_C.map((R) => buildConjMap(mat3.transpose(R), allRots));

  const { faceMoves, axMoves, p2ToAx, mergeAx } = buildAxialCatalog();

  const unconjMove = ROT_C.map((_, o) => {
    const map = new Uint8Array(45);
    for (let m = 0; m < 45; m++) {
      const c = unconj[o](axMoves[m].cubie);
      map[m] = axMoves.findIndex((x) =>
        x.cubie.cp.every((v, i) => v === c.cp[i])
        && x.cubie.co.every((v, i) => v === c.co[i])
        && x.cubie.ep.every((v, i) => v === c.ep[i])
        && x.cubie.eo.every((v, i) => v === c.eo[i])
        && x.cubie.cent.every((v, i) => v === c.cent[i]),
      );
    }
    return map;
  });

  // Build 18 single-face move tables first, then compose into 45 axial P1 tables.
  const tw18 = new Uint16Array(2187 * 18);
  const fl18 = new Uint16Array(2048 * 18);
  const sl18 = new Uint16Array(495 * 18);
  const tmp = identityCubie();
  const epOut = new Uint8Array(12);

  for (let i = 0; i < 2187; i++) {
    decodeTwist(i, tmp.co);
    for (let m = 0; m < 18; m++) {
      const mv = faceMoves[m];
      let v = 0;
      for (let c = 0; c < 7; c++) v = v * 3 + ((tmp.co[mv.cp[c]] + mv.co[c]) % 3);
      tw18[i * 18 + m] = v;
    }
  }
  for (let i = 0; i < 2048; i++) {
    decodeFlip(i, tmp.eo);
    for (let m = 0; m < 18; m++) {
      const mv = faceMoves[m];
      let v = 0;
      for (let e = 0; e < 11; e++) v = (v << 1) | ((tmp.eo[mv.ep[e]] + mv.eo[e]) & 1);
      fl18[i * 18 + m] = v;
    }
  }
  for (let i = 0; i < 495; i++) {
    decodeSlice(i, tmp.ep);
    for (let m = 0; m < 18; m++) {
      const mv = faceMoves[m];
      for (let e = 0; e < 12; e++) epOut[e] = tmp.ep[mv.ep[e]];
      sl18[i * 18 + m] = encodeSlice(epOut);
    }
  }

  const axM1 = new Int8Array(45), axM2 = new Int8Array(45);
  for (let m = 0; m < 45; m++) {
    const am = axMoves[m];
    axM1[m] = am.pPos ? (am.fPos * 3 + (am.pPos - 1)) : -1;
    axM2[m] = am.pNeg ? (am.fNeg * 3 + (am.pNeg - 1)) : -1;
  }

  const twistMove = new Uint16Array(2187 * 45);
  const flipMove = new Uint16Array(2048 * 45);
  const sliceMove = new Uint16Array(495 * 45);
  const sideOddMove = new Uint8Array(16 * 45);

  for (let i = 0; i < 2187; i++) {
    for (let m = 0; m < 45; m++) {
      let v = i;
      if (axM1[m] >= 0) v = tw18[v * 18 + axM1[m]];
      if (axM2[m] >= 0) v = tw18[v * 18 + axM2[m]];
      twistMove[i * 45 + m] = v;
    }
  }
  for (let i = 0; i < 2048; i++) {
    for (let m = 0; m < 45; m++) {
      let v = i;
      if (axM1[m] >= 0) v = fl18[v * 18 + axM1[m]];
      if (axM2[m] >= 0) v = fl18[v * 18 + axM2[m]];
      flipMove[i * 45 + m] = v;
    }
  }
  for (let i = 0; i < 495; i++) {
    for (let m = 0; m < 45; m++) {
      let v = i;
      if (axM1[m] >= 0) v = sl18[v * 18 + axM1[m]];
      if (axM2[m] >= 0) v = sl18[v * 18 + axM2[m]];
      sliceMove[i * 45 + m] = v;
    }
  }
  for (let i = 0; i < 16; i++) {
    for (let m = 0; m < 45; m++) sideOddMove[i * 45 + m] = i ^ axMoves[m].sideOddMask;
  }

  // Phase 2: build 10-move tables then compose into 21 axial P2 moves.
  const cp10 = new Uint16Array(40320 * 10);
  const ep10 = new Uint16Array(40320 * 10);
  const sl10 = new Uint8Array(24 * 10);
  const cpOut = new Uint8Array(8), udOut = new Uint8Array(8), slOut = new Uint8Array(4);

  for (let i = 0; i < 40320; i++) {
    decodePerm(i, tmp.cp, 0, 8, 0);
    for (let k = 0; k < 10; k++) {
      const mv = faceMoves[P2_10[k]];
      for (let c = 0; c < 8; c++) cpOut[c] = tmp.cp[mv.cp[c]];
      cp10[i * 10 + k] = encodePerm(cpOut, 0, 8);
    }
  }
  for (let i = 0; i < 40320; i++) {
    decodePerm(i, tmp.ep, 0, 8, 0);
    for (let k = 0; k < 10; k++) {
      const mv = faceMoves[P2_10[k]];
      for (let e = 0; e < 8; e++) udOut[e] = tmp.ep[mv.ep[e]];
      ep10[i * 10 + k] = encodePerm(udOut, 0, 8);
    }
  }
  for (let i = 0; i < 24; i++) {
    decodePerm(i, tmp.ep, 8, 4, 8);
    for (let k = 0; k < 10; k++) {
      const mv = faceMoves[P2_10[k]];
      for (let e = 0; e < 4; e++) slOut[e] = tmp.ep[mv.ep[8 + e]];
      sl10[i * 10 + k] = encodePerm(slOut, 0, 4);
    }
  }

  const nP2 = p2ToAx.length; // 21
  const htmToP2 = new Int8Array(18).fill(-1);
  for (let k = 0; k < 10; k++) htmToP2[P2_10[k]] = k;
  const p2K1 = new Int8Array(nP2), p2K2 = new Int8Array(nP2);
  for (let k = 0; k < nP2; k++) {
    const m = p2ToAx[k];
    p2K1[k] = axM1[m] >= 0 ? htmToP2[axM1[m]] : -1;
    p2K2[k] = axM2[m] >= 0 ? htmToP2[axM2[m]] : -1;
  }

  const cpMove = new Uint16Array(40320 * nP2);
  const udEpMove = new Uint16Array(40320 * nP2);
  const slicePMove = new Uint8Array(24 * nP2);
  const sideHalfMove = new Uint8Array(16 * nP2);
  const udCentMove = new Uint8Array(16 * nP2);
  const centP2Move = new Uint8Array(256 * nP2);
  const uEdgeCombMove = new Uint8Array(70 * nP2);
  const uCornCombMove = new Uint8Array(70 * nP2);
  const permToU4 = new Uint8Array(40320);

  for (let i = 0; i < 40320; i++) {
    decodePerm(i, tmp.cp, 0, 8, 0);
    permToU4[i] = encodeU4(tmp.cp);
  }
  for (let i = 0; i < 40320; i++) {
    for (let k = 0; k < nP2; k++) {
      let v = i;
      if (p2K1[k] >= 0) v = cp10[v * 10 + p2K1[k]];
      if (p2K2[k] >= 0) v = cp10[v * 10 + p2K2[k]];
      cpMove[i * nP2 + k] = v;
    }
  }
  for (let i = 0; i < 40320; i++) {
    for (let k = 0; k < nP2; k++) {
      let v = i;
      if (p2K1[k] >= 0) v = ep10[v * 10 + p2K1[k]];
      if (p2K2[k] >= 0) v = ep10[v * 10 + p2K2[k]];
      udEpMove[i * nP2 + k] = v;
    }
  }
  for (let i = 0; i < 24; i++) {
    for (let k = 0; k < nP2; k++) {
      let v = i;
      if (p2K1[k] >= 0) v = sl10[v * 10 + p2K1[k]];
      if (p2K2[k] >= 0) v = sl10[v * 10 + p2K2[k]];
      slicePMove[i * nP2 + k] = v;
    }
  }
  for (let s = 0; s < 16; s++) {
    for (let k = 0; k < nP2; k++) sideHalfMove[s * nP2 + k] = s ^ axMoves[p2ToAx[k]].sideHalfMask;
  }
  for (let ud = 0; ud < 16; ud++) {
    const cu = ud & 3, cd = (ud >> 2) & 3;
    for (let k = 0; k < nP2; k++) {
      const m = axMoves[p2ToAx[k]];
      const ncu = m.axis === 1 ? (cu + m.pPos) & 3 : cu;
      const ncd = m.axis === 1 ? (cd + m.pNeg) & 3 : cd;
      udCentMove[ud * nP2 + k] = ncu | (ncd << 2);
    }
  }
  for (let c = 0; c < 256; c++) {
    const sh = c & 15, ud = c >> 4;
    for (let k = 0; k < nP2; k++) {
      centP2Move[c * nP2 + k] = sideHalfMove[sh * nP2 + k] | (udCentMove[ud * nP2 + k] << 4);
    }
  }

  const uTmp = new Uint8Array(8);
  for (let i = 0; i < 70; i++) {
    decodeU4(i, uTmp);
    for (let k = 0; k < nP2; k++) {
      const mv = axMoves[p2ToAx[k]].cubie;
      for (let j = 0; j < 8; j++) cpOut[j] = uTmp[mv.cp[j]];
      uCornCombMove[i * nP2 + k] = encodeU4(cpOut);
      for (let j = 0; j < 8; j++) udOut[j] = uTmp[mv.ep[j]];
      uEdgeCombMove[i * nP2 + k] = encodeU4(udOut);
    }
  }

  // Exact admissible axial-metric pruning tables.
  const pruneTwistSlice = buildPruneFast(2187, 495, 45, twistMove, sliceMove);
  const pruneFlipSlice = buildPruneFast(2048, 495, 45, flipMove, sliceMove);
  const pruneTwistFlip = buildPruneFast(2187, 2048, 45, twistMove, flipMove);
  const pruneSliceOdd = buildPruneFast(495, 16, 45, sliceMove, sideOddMove);
  const pruneTwistOdd = buildPruneFast(2187, 16, 45, twistMove, sideOddMove);
  const pruneFlipOdd = buildPruneFast(2048, 16, 45, flipMove, sideOddMove);

  const pruneCpSlice = buildPruneFast(40320, 24, nP2, cpMove, slicePMove);
  const pruneEpSlice = buildPruneFast(40320, 24, nP2, udEpMove, slicePMove);
  const pruneCpU4 = buildPruneFast(40320, 70, nP2, cpMove, uEdgeCombMove);
  const pruneEpU4 = buildPruneFast(40320, 70, nP2, udEpMove, uCornCombMove);
  const pruneSlCent = buildPruneFast(24, 256, nP2, slicePMove, centP2Move);
  const centers = buildParallelCenterTable(axMoves, mergeAx, allRots);

  // Order 90° axial moves ahead of 180° moves so faster trajectories surface first.
  const p1Order = Uint8Array.from(
    Array.from({ length: 45 }, (_, i) => i).sort((a, b) => axMoves[a].cost - axMoves[b].cost || a - b),
  );
  const p2Order = Uint8Array.from(
    Array.from({ length: nP2 }, (_, i) => i).sort((a, b) => axMoves[p2ToAx[a]].cost - axMoves[p2ToAx[b]].cost || a - b),
  );

  const axAxis = new Uint8Array(45);
  const axCost = new Uint8Array(45);
  const axIsP2 = new Uint8Array(45);
  const axSideOdd = new Uint8Array(45);
  for (let m = 0; m < 45; m++) {
    axAxis[m] = axMoves[m].axis;
    axCost[m] = axMoves[m].cost;
    axIsP2[m] = axMoves[m].isP2 ? 1 : 0;
    axSideOdd[m] = axMoves[m].sideOddMask;
  }

  const p2Axis = new Uint8Array(nP2);
  const p2Cost = new Uint8Array(nP2);
  const p2PPos = new Uint8Array(nP2);
  const p2PNeg = new Uint8Array(nP2);
  for (let k = 0; k < nP2; k++) {
    const m = axMoves[p2ToAx[k]];
    p2Axis[k] = m.axis;
    p2Cost[k] = m.cost;
    p2PPos[k] = m.pPos;
    p2PNeg[k] = m.pNeg;
  }

  cachedParallel = {
    axMoves, p2ToAx, mergeAx, conj, unconjMove, p1Order, p2Order, permToU4,
    axAxis, axCost, axIsP2, axSideOdd,
    p2Axis, p2Cost, p2PPos, p2PNeg,
    twistMove, flipMove, sliceMove,
    pruneTwistSlice, pruneFlipSlice, pruneTwistFlip, pruneSliceOdd, pruneTwistOdd, pruneFlipOdd,
    cpMove, udEpMove, slicePMove, sideHalfMove, udCentMove,
    pruneCpSlice, pruneEpSlice, pruneCpU4, pruneEpU4, pruneSlCent,
    centers,
  };
  return cachedParallel;
}

// Convert an axial move id (0..44) into a simultaneous-layer mechanism-space SolverTwist.
// Both opposite faces (when active) rotate in parallel around `axis` with `viewSign = 0`.
function axialMoveToTwist(m: AxialMove): SolverTwist {
  const signedTurns = (p: number, dir: number): number =>
    p === 0 ? 0 : p === 3 ? -dir : dir * p;
  const deltaNeg = signedTurns(m.pNeg, FACE_SPEC[m.fNeg].dir) * QUARTER;
  const deltaPos = signedTurns(m.pPos, FACE_SPEC[m.fPos].dir) * QUARTER;
  const maxAbs = Math.max(Math.abs(deltaNeg), Math.abs(deltaPos));
  const signs: Pair = [
    Math.abs(deltaNeg) > TOL ? deltaNeg / maxAbs : 0,
    Math.abs(deltaPos) > TOL ? deltaPos / maxAbs : 0,
  ];
  return { axis: m.axis, signs, viewSign: 0, angle: maxAbs };
}

// Zero-allocation Phase 1 -> Phase 2 cubie evaluator.
const scCpA = new Uint8Array(8), scCpB = new Uint8Array(8);
const scEpA = new Uint8Array(12), scEpB = new Uint8Array(12);
const scCent = new Uint8Array(6);

function evalPhase1End(
  startCubie: Cubie,
  axMoves: readonly AxialMove[],
  p1Path: Int8Array,
  d1: number,
): { cp: number; udEp: number; slP: number; cent: Uint8Array } {
  let cpSrc = startCubie.cp, cpDst = scCpA;
  let epSrc = startCubie.ep, epDst = scEpA;
  for (let i = 0; i < 6; i++) scCent[i] = startCubie.cent[i];
  for (let step = 0; step < d1; step++) {
    const mv = axMoves[p1Path[step]].cubie;
    const mcp = mv.cp, mep = mv.ep, mc = mv.cent;
    for (let i = 0; i < 8; i++) cpDst[i] = cpSrc[mcp[i]];
    for (let i = 0; i < 12; i++) epDst[i] = epSrc[mep[i]];
    for (let i = 0; i < 6; i++) scCent[i] = (scCent[i] + mc[i]) & 3;
    cpSrc = cpDst;
    cpDst = cpDst === scCpA ? scCpB : scCpA;
    epSrc = epDst;
    epDst = epDst === scEpA ? scEpB : scEpA;
  }
  return {
    cp: encodePerm(cpSrc, 0, 8),
    udEp: encodePerm(epSrc, 0, 8),
    slP: encodePerm(epSrc, 8, 4),
    cent: scCent,
  };
}

export function prepareParallelSolverTables(): void {
  getParallelTables();
}

// Solve a 3×3 Ghost Cube state (excluding ghost offset) into a fast sequence
// of Purdubik-style parallel axial twists (simultaneous opposite-face turns)
// putting every corner, edge, and all 6 centers home with identity rotation.
export function solveGhostCubeParallel(puzzle: SolverPuzzle, timeBudgetMs = 70): SolverTwist[] {
  const T = getParallelTables();
  const start = readPuzzle(puzzle);
  const {
    axMoves, p2ToAx, mergeAx, conj, unconjMove, p1Order, p2Order, permToU4,
    axAxis, axCost, axIsP2, axSideOdd,
    p2Axis, p2Cost, p2PPos, p2PNeg,
    twistMove, flipMove, sliceMove,
    pruneTwistSlice, pruneFlipSlice, pruneTwistFlip, pruneSliceOdd, pruneTwistOdd, pruneFlipOdd,
    cpMove, udEpMove, slicePMove, sideHalfMove, udCentMove,
    pruneCpSlice, pruneEpSlice, pruneCpU4, pruneEpU4, pruneSlCent,
    centers,
  } = T;
  const nP2 = p2ToAx.length;

  // Already solved in aligned space?
  if (
    encodeTwist(start.co) === 0
    && encodeFlip(start.eo) === 0
    && encodeSlice(start.ep) === 0
    && encodePerm(start.cp, 0, 8) === 0
    && encodePerm(start.ep, 0, 8) === 0
    && encodePerm(start.ep, 8, 4) === 0
  ) {
    const c0 = encodeCent(start.cent);
    if (c0 === 0) return [];
    return compressAxMoves(centerFixMoveIds(centers, c0), mergeAx).map((id) => axialMoveToTwist(axMoves[id]));
  }

  interface Probe {
    o: number;
    invert: boolean;
    cubie: Cubie;
    tw: number;
    fl: number;
    sl: number;
    so: number;
    minD1: number;
    minD1Even: number;
  }

  const probes: Probe[] = [];
  const startInv = invCubie(start);
  for (let o = 0; o < 3; o++) {
    for (const invert of [false, true]) {
      const base = invert ? startInv : start;
      const cubie = o === 0 ? base : conj[o](base);
      const tw = encodeTwist(cubie.co);
      const fl = encodeFlip(cubie.eo);
      const sl = encodeSlice(cubie.ep);
      const so = (cubie.cent[1] & 1)
        | ((cubie.cent[4] & 1) << 1)
        | ((cubie.cent[2] & 1) << 2)
        | ((cubie.cent[5] & 1) << 3);
      const minD1 = Math.max(
        pruneTwistSlice[tw * 495 + sl],
        pruneFlipSlice[fl * 495 + sl],
        pruneTwistFlip[(tw << 11) | fl],
      );
      const minD1Even = Math.max(
        minD1,
        pruneSliceOdd[(sl << 4) | so],
        pruneTwistOdd[(tw << 4) | so],
        pruneFlipOdd[(fl << 4) | so],
      );
      probes.push({ o, invert, cubie, tw, fl, sl, so, minD1, minD1Even });
    }
  }

  let bestMoves: number[] | null = null;
  let bestCost = Infinity;
  let bestSteps = Infinity;
  const deadline = performance.now() + timeBudgetMs;
  let nodes = 0;
  let timedOut = false;

  const p1Path = new Int8Array(16);
  const p2Path = new Int8Array(16);

  const recordCandidate = (probe: Probe, d1: number, d2: number, centCode: number): void => {
    const raw: number[] = [];
    for (let i = 0; i < d1; i++) raw.push(p1Path[i]);
    for (let i = 0; i < d2; i++) raw.push(p2Path[i]);
    if (centCode !== 0) raw.push(...centerFixMoveIds(centers, centCode));
    const compressed = compressAxMoves(raw, mergeAx);
    let cost = 0;
    for (let i = 0; i < compressed.length; i++) cost += axCost[compressed[i]];
    if (cost < bestCost || (cost === bestCost && compressed.length < bestSteps)) {
      bestCost = cost;
      bestSteps = compressed.length;
      const unmap = unconjMove[probe.o];
      const mapped = compressed.map((id) => unmap[id]);
      bestMoves = probe.invert ? mapped.reverse().map((id) => axMoves[id].inv) : mapped;
    }
  };

  let curProbe: Probe = probes[0];
  let curD1 = 0;
  let p2Done = false;
  let p2Nodes = 0;
  let p2NodeLimit = 0;

  // Standard Axial Phase 2: solves corners + edges, tracks 6 centers, scores with CenterTable.
  const searchP2Std = (
    cp: number, udEp: number, slP: number,
    c0: number, c1: number, c2: number, c3: number, c4: number, c5: number,
    depth: number, maxDepth: number, lastAxis: number, accCost: number,
  ): void => {
    if (p2Done || timedOut || ++p2Nodes > p2NodeLimit) return;
    if ((++nodes & 4095) === 0 && bestMoves && performance.now() >= deadline) { timedOut = true; return; }
    const rem = maxDepth - depth;
    if (pruneCpSlice[cp * 24 + slP] > rem || pruneEpSlice[udEp * 24 + slP] > rem) return;
    if (pruneCpU4[cp * 70 + permToU4[udEp]] > rem || pruneEpU4[udEp * 70 + permToU4[cp]] > rem) return;
    if (accCost + rem * QUARTER_COST >= bestCost) return;
    if (rem === 0) {
      if (cp === 0 && udEp === 0 && slP === 0) {
        const centCode = (c0 & 3)
          | ((c1 & 3) << 2)
          | ((c2 & 3) << 4)
          | ((c3 & 3) << 6)
          | ((c4 & 3) << 8)
          | ((c5 & 3) << 10);
        recordCandidate(curProbe, curD1, maxDepth, centCode);
        p2Done = true;
      }
      return;
    }
    const cpOff = cp * nP2, epOff = udEp * nP2, slOff = slP * nP2;
    for (let idx = 0; idx < nP2; idx++) {
      const k = p2Order[idx];
      const axis = p2Axis[k];
      if (axis === lastAxis) continue;
      const nextCost = accCost + p2Cost[k];
      if (nextCost + (rem - 1) * QUARTER_COST >= bestCost) continue;
      p2Path[depth] = p2ToAx[k];
      let nc0 = c0, nc1 = c1, nc2 = c2, nc3 = c3, nc4 = c4, nc5 = c5;
      if (axis === 1) { nc0 += p2PPos[k]; nc3 += p2PNeg[k]; }
      else if (axis === 0) { nc1 += p2PPos[k]; nc4 += p2PNeg[k]; }
      else { nc2 += p2PPos[k]; nc5 += p2PNeg[k]; }
      searchP2Std(
        cpMove[cpOff + k], udEpMove[epOff + k], slicePMove[slOff + k],
        nc0, nc1, nc2, nc3, nc4, nc5,
        depth + 1, maxDepth, axis, nextCost,
      );
      if (p2Done || timedOut || p2Nodes > p2NodeLimit) return;
    }
  };

  // Direct Super-Cube Axial Phase 2: solves corners, edges, AND all 6 centers to 0 directly!
  const searchP2Super = (
    cp: number, udEp: number, slP: number, sh: number, ud: number,
    depth: number, maxDepth: number, lastAxis: number, accCost: number,
  ): void => {
    if (p2Done || timedOut || ++p2Nodes > p2NodeLimit) return;
    if ((++nodes & 4095) === 0 && bestMoves && performance.now() >= deadline) { timedOut = true; return; }
    const rem = maxDepth - depth;
    if (pruneSlCent[(slP << 8) | (ud << 4) | sh] > rem) return;
    if (pruneCpSlice[cp * 24 + slP] > rem || pruneEpSlice[udEp * 24 + slP] > rem) return;
    if (pruneCpU4[cp * 70 + permToU4[udEp]] > rem || pruneEpU4[udEp * 70 + permToU4[cp]] > rem) return;
    if (accCost + rem * QUARTER_COST >= bestCost) return;
    if (rem === 0) {
      if (cp === 0 && udEp === 0 && slP === 0 && sh === 0 && ud === 0) {
        recordCandidate(curProbe, curD1, maxDepth, 0);
        p2Done = true;
      }
      return;
    }
    const cpOff = cp * nP2, epOff = udEp * nP2, slOff = slP * nP2;
    const shOff = sh * nP2, udOff = ud * nP2;
    for (let idx = 0; idx < nP2; idx++) {
      const k = p2Order[idx];
      const axis = p2Axis[k];
      if (axis === lastAxis) continue;
      const nextCost = accCost + p2Cost[k];
      if (nextCost + (rem - 1) * QUARTER_COST >= bestCost) continue;
      p2Path[depth] = p2ToAx[k];
      searchP2Super(
        cpMove[cpOff + k], udEpMove[epOff + k], slicePMove[slOff + k],
        sideHalfMove[shOff + k], udCentMove[udOff + k],
        depth + 1, maxDepth, axis, nextCost,
      );
      if (p2Done || timedOut || p2Nodes > p2NodeLimit) return;
    }
  };

  let probeNodes = 0;
  let sliceLimit = 0;
  let sliceHit = false;
  let evenOnly = false;
  const earlyStopCost = 235;

  const tryPhase2 = (probe: Probe, d1: number, so: number, cost1: number, p2Cap: number): void => {
    const { cp, udEp, slP, cent } = evalPhase1End(probe.cubie, axMoves, p1Path, d1);
    const h2Base = Math.max(
      pruneCpSlice[cp * 24 + slP],
      pruneEpSlice[udEp * 24 + slP],
      pruneCpU4[cp * 70 + permToU4[udEp]],
      pruneEpU4[udEp * 70 + permToU4[cp]],
    );
    const lastP1Axis = d1 > 0 ? axAxis[p1Path[d1 - 1]] : -1;
    curProbe = probe;
    curD1 = d1;

    // 1. When all 4 side centers are even (so === 0), hunt directly for a zero-center-fix solve!
    if (so === 0) {
      const sh = ((cent[1] >> 1) & 1)
        | (((cent[4] >> 1) & 1) << 1)
        | (((cent[2] >> 1) & 1) << 2)
        | (((cent[5] >> 1) & 1) << 3);
      const ud = (cent[0] & 3) | ((cent[3] & 3) << 2);
      const hSlC = pruneSlCent[(slP << 8) | (ud << 4) | sh];
      const h2Super = hSlC > h2Base ? hSlC : h2Base;
      const maxD2Sup = Math.min(12, Math.floor((bestCost - cost1 - 1) / QUARTER_COST));
      if (h2Super <= maxD2Sup && h2Super <= 11) {
        p2Done = false;
        p2Nodes = 0;
        p2NodeLimit = h2Super <= 9 ? 14000 : 8000;
        for (let d2 = h2Super; d2 <= maxD2Sup; d2++) {
          searchP2Super(cp, udEp, slP, sh, ud, 0, d2, lastP1Axis, cost1);
          if (p2Done || timedOut || p2Nodes > p2NodeLimit) break;
        }
        if (p2Done || timedOut) return;
      }
    }

    // 2. Standard Axial Phase 2 + parallel CenterTable.
    if (evenOnly && bestSteps <= 24) return;
    const oddCnt = (so & 1) + ((so >> 1) & 1) + ((so >> 2) & 1) + ((so >> 3) & 1);
    const minCent = oddCnt === 0 ? 0 : oddCnt === 3 ? 104 : 64;
    const maxD2 = Math.min(p2Cap, Math.floor((bestCost - cost1 - minCent - 1) / QUARTER_COST));
    if (h2Base > maxD2) return;
    p2Done = false;
    p2Nodes = 0;
    p2NodeLimit = bestMoves ? 900 : 4000;
    for (let d2 = h2Base; d2 <= maxD2; d2++) {
      searchP2Std(
        cp, udEp, slP,
        cent[0], cent[1], cent[2], cent[3], cent[4], cent[5],
        0, d2, lastP1Axis, cost1,
      );
      if (p2Done || timedOut || p2Nodes > p2NodeLimit) return;
    }
  };

  const searchP1 = (
    probe: Probe, tw: number, fl: number, sl: number, so: number,
    depth: number, maxDepth: number, lastAxis: number, cost1: number, p2Cap: number,
  ): void => {
    if (timedOut || sliceHit) return;
    if (++probeNodes > sliceLimit) { sliceHit = true; return; }
    if ((++nodes & 4095) === 0 && bestMoves && performance.now() >= deadline) { timedOut = true; return; }
    const rem = maxDepth - depth;
    if (pruneTwistSlice[tw * 495 + sl] > rem || pruneFlipSlice[fl * 495 + sl] > rem || pruneTwistFlip[(tw << 11) | fl] > rem) return;
    if (evenOnly && (pruneSliceOdd[(sl << 4) | so] > rem || pruneTwistOdd[(tw << 4) | so] > rem || pruneFlipOdd[(fl << 4) | so] > rem)) return;
    if (cost1 + rem * QUARTER_COST >= bestCost) return;
    if (rem === 0) {
      if (!evenOnly || so === 0) tryPhase2(probe, depth, so, cost1, p2Cap);
      return;
    }
    const twOff = tw * 45, flOff = fl * 45, slOff = sl * 45;
    for (let idx = 0; idx < 45; idx++) {
      const m = p1Order[idx];
      const ax = axAxis[m];
      if (ax === lastAxis) continue;
      if (rem === 1 && axIsP2[m]) continue;
      const nextCost = cost1 + axCost[m];
      if (nextCost + (rem - 1) * QUARTER_COST >= bestCost) continue;
      p1Path[depth] = m;
      searchP1(
        probe,
        twistMove[twOff + m], flipMove[flOff + m], sliceMove[slOff + m], so ^ axSideOdd[m],
        depth + 1, maxDepth, ax, nextCost, p2Cap,
      );
      if (timedOut || sliceHit || bestCost <= earlyStopCost) return;
    }
  };

  // Stage 1: Even-side-center sweep across all 6 probes (hunts for 17–21 step zero-center-fix solves).
  probes.sort((a, b) => a.minD1Even - b.minD1Even);
  evenOnly = true;
  for (let d1 = 0; d1 <= 9 && !timedOut && bestCost > earlyStopCost; d1++) {
    for (const probe of probes) {
      if (d1 < probe.minD1Even) continue;
      probeNodes = 0;
      sliceHit = false;
      sliceLimit = d1 <= 7 ? 200000 : d1 === 8 ? 100000 : 120000;
      searchP1(probe, probe.tw, probe.fl, probe.sl, probe.so, 0, d1, -1, 0, 10);
      if (timedOut || bestCost <= earlyStopCost) break;
    }
  }

  // Stage 2: General axial sweep if budget remains and no fast zero-center solution was found.
  if (!bestMoves || (!timedOut && bestCost > 225)) {
    probes.sort((a, b) => a.minD1 - b.minD1);
    evenOnly = false;
    for (let d1 = 0; d1 <= 9 && !timedOut && bestCost > earlyStopCost; d1++) {
      for (const probe of probes) {
        if (d1 < probe.minD1) continue;
        probeNodes = 0;
        sliceHit = false;
        sliceLimit = bestMoves ? 90000 : 250000;
        searchP1(probe, probe.tw, probe.fl, probe.sl, probe.so, 0, d1, -1, 0, 10);
        if (timedOut || bestCost <= earlyStopCost) break;
      }
    }
  }

  // Guaranteed fallback if the time budget expired before finding any solution.
  if (!bestMoves) {
    evenOnly = false;
    timedOut = false;
    for (let d1 = 0; d1 <= 10 && !bestMoves; d1++) {
      for (const probe of probes) {
        if (d1 < probe.minD1) continue;
        probeNodes = 0;
        sliceHit = false;
        sliceLimit = 500000;
        searchP1(probe, probe.tw, probe.fl, probe.sl, probe.so, 0, d1, -1, 0, 14);
        if (bestMoves) break;
      }
    }
  }

  const chosen: number[] = bestMoves ?? [];
  return chosen.map((id) => axialMoveToTwist(axMoves[id]));
}

// Draw a uniformly random reachable 3×3×3 corner+edge state (all 43.25 quintillion
// legal states equally likely, matching WCA Regulation 4b3). Centers stay identity.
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

// Corner+edge state equality (ignoring center orientations, per WCA 3×3×3 rules).
function sameCubieCE(a: Cubie, b: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (a.cp[i] !== b.cp[i] || a.co[i] !== b.co[i]) return false;
  for (let i = 0; i < 12; i++) if (a.ep[i] !== b.ep[i] || a.eo[i] !== b.eo[i]) return false;
  return true;
}

// Fast 6-probe 45-move axial Kociemba solver for corners+edges only (no center fixing).
// Returns axial move IDs (0..44) that solve `start` to identity on corners & edges.
function solveCubieParallelNoCenters(start: Cubie, timeBudgetMs: number): number[] {
  const T = getParallelTables();
  const {
    axMoves, p2ToAx, mergeAx, conj, unconjMove, p1Order, p2Order, permToU4,
    axAxis, axCost, axIsP2, p2Axis, p2Cost,
    twistMove, flipMove, sliceMove,
    pruneTwistSlice, pruneFlipSlice, pruneTwistFlip,
    cpMove, udEpMove, slicePMove,
    pruneCpSlice, pruneEpSlice, pruneCpU4, pruneEpU4,
  } = T;
  const nP2 = p2ToAx.length;

  if (
    encodeTwist(start.co) === 0
    && encodeFlip(start.eo) === 0
    && encodeSlice(start.ep) === 0
    && encodePerm(start.cp, 0, 8) === 0
    && encodePerm(start.ep, 0, 8) === 0
    && encodePerm(start.ep, 8, 4) === 0
  ) {
    return [];
  }

  interface Probe {
    o: number;
    invert: boolean;
    cubie: Cubie;
    tw: number;
    fl: number;
    sl: number;
    minD1: number;
  }

  const probes: Probe[] = [];
  const startInv = invCubie(start);
  for (let o = 0; o < 3; o++) {
    for (const invert of [false, true]) {
      const base = invert ? startInv : start;
      const cubie = o === 0 ? base : conj[o](base);
      const tw = encodeTwist(cubie.co);
      const fl = encodeFlip(cubie.eo);
      const sl = encodeSlice(cubie.ep);
      const minD1 = Math.max(
        pruneTwistSlice[tw * 495 + sl],
        pruneFlipSlice[fl * 495 + sl],
        pruneTwistFlip[(tw << 11) | fl],
      );
      probes.push({ o, invert, cubie, tw, fl, sl, minD1 });
    }
  }
  probes.sort((a, b) => a.minD1 - b.minD1);

  let bestMoves: number[] | null = null;
  let bestCost = Infinity;
  let bestSteps = Infinity;
  const deadline = performance.now() + timeBudgetMs;
  let nodes = 0;
  let timedOut = false;
  const earlyStopCost = 155;

  const p1Path = new Int8Array(16);
  const p2Path = new Int8Array(16);
  let curProbe: Probe = probes[0];
  let curD1 = 0;
  let p2Done = false;
  let p2Nodes = 0;
  let p2NodeLimit = 0;
  let probeNodes = 0;
  let sliceLimit = 0;
  let sliceHit = false;

  const searchP2 = (
    cp: number, udEp: number, slP: number,
    depth: number, maxDepth: number, lastAxis: number, accCost: number,
  ): void => {
    if (p2Done || timedOut || ++p2Nodes > p2NodeLimit) return;
    if ((++nodes & 4095) === 0 && bestMoves && performance.now() >= deadline) { timedOut = true; return; }
    const rem = maxDepth - depth;
    if (pruneCpSlice[cp * 24 + slP] > rem || pruneEpSlice[udEp * 24 + slP] > rem) return;
    if (pruneCpU4[cp * 70 + permToU4[udEp]] > rem || pruneEpU4[udEp * 70 + permToU4[cp]] > rem) return;
    if (accCost + rem * QUARTER_COST >= bestCost) return;
    if (rem === 0) {
      if (cp === 0 && udEp === 0 && slP === 0) {
        const raw: number[] = [];
        for (let i = 0; i < curD1; i++) raw.push(p1Path[i]);
        for (let i = 0; i < maxDepth; i++) raw.push(p2Path[i]);
        const compressed = compressAxMoves(raw, mergeAx);
        let cost = 0;
        for (let i = 0; i < compressed.length; i++) cost += axCost[compressed[i]];
        if (cost < bestCost || (cost === bestCost && compressed.length < bestSteps)) {
          bestCost = cost;
          bestSteps = compressed.length;
          const unmap = unconjMove[curProbe.o];
          const mapped = compressed.map((id) => unmap[id]);
          bestMoves = curProbe.invert ? mapped.reverse().map((id) => axMoves[id].inv) : mapped;
        }
        p2Done = true;
      }
      return;
    }
    const cpOff = cp * nP2, epOff = udEp * nP2, slOff = slP * nP2;
    for (let idx = 0; idx < nP2; idx++) {
      const k = p2Order[idx];
      const axis = p2Axis[k];
      if (axis === lastAxis) continue;
      const nextCost = accCost + p2Cost[k];
      if (nextCost + (rem - 1) * QUARTER_COST >= bestCost) continue;
      p2Path[depth] = p2ToAx[k];
      searchP2(cpMove[cpOff + k], udEpMove[epOff + k], slicePMove[slOff + k], depth + 1, maxDepth, axis, nextCost);
      if (p2Done || timedOut || p2Nodes > p2NodeLimit) return;
    }
  };

  const tryPhase2 = (probe: Probe, d1: number, cost1: number, p2Cap: number): void => {
    const { cp, udEp, slP } = evalPhase1End(probe.cubie, axMoves, p1Path, d1);
    const h2 = Math.max(
      pruneCpSlice[cp * 24 + slP],
      pruneEpSlice[udEp * 24 + slP],
      pruneCpU4[cp * 70 + permToU4[udEp]],
      pruneEpU4[udEp * 70 + permToU4[cp]],
    );
    const maxD2 = Math.min(p2Cap, Math.floor((bestCost - cost1 - 1) / QUARTER_COST));
    if (h2 > maxD2) return;
    curProbe = probe;
    curD1 = d1;
    p2Done = false;
    p2Nodes = 0;
    p2NodeLimit = bestMoves ? 1200 : 8000;
    const lastP1Axis = d1 > 0 ? axAxis[p1Path[d1 - 1]] : -1;
    for (let d2 = h2; d2 <= maxD2; d2++) {
      searchP2(cp, udEp, slP, 0, d2, lastP1Axis, cost1);
      if (p2Done || timedOut || p2Nodes > p2NodeLimit) break;
    }
  };

  const searchP1 = (
    probe: Probe, tw: number, fl: number, sl: number,
    depth: number, maxDepth: number, lastAxis: number, cost1: number, p2Cap: number,
  ): void => {
    if (timedOut || sliceHit) return;
    if (++probeNodes > sliceLimit) { sliceHit = true; return; }
    if ((++nodes & 4095) === 0 && bestMoves && performance.now() >= deadline) { timedOut = true; return; }
    const rem = maxDepth - depth;
    if (pruneTwistSlice[tw * 495 + sl] > rem || pruneFlipSlice[fl * 495 + sl] > rem || pruneTwistFlip[(tw << 11) | fl] > rem) return;
    if (cost1 + rem * QUARTER_COST >= bestCost) return;
    if (rem === 0) {
      tryPhase2(probe, depth, cost1, p2Cap);
      return;
    }
    const twOff = tw * 45, flOff = fl * 45, slOff = sl * 45;
    for (let idx = 0; idx < 45; idx++) {
      const m = p1Order[idx];
      const ax = axAxis[m];
      if (ax === lastAxis) continue;
      if (rem === 1 && axIsP2[m]) continue;
      const nextCost = cost1 + axCost[m];
      if (nextCost + (rem - 1) * QUARTER_COST >= bestCost) continue;
      p1Path[depth] = m;
      searchP1(probe, twistMove[twOff + m], flipMove[flOff + m], sliceMove[slOff + m], depth + 1, maxDepth, ax, nextCost, p2Cap);
      if (timedOut || sliceHit || bestCost <= earlyStopCost) return;
    }
  };

  for (let d1 = 0; d1 <= 9 && !timedOut && bestCost > earlyStopCost; d1++) {
    for (const probe of probes) {
      if (d1 < probe.minD1) continue;
      probeNodes = 0;
      sliceHit = false;
      sliceLimit = bestMoves ? 60000 : 250000;
      searchP1(probe, probe.tw, probe.fl, probe.sl, 0, d1, -1, 0, 11);
      if (timedOut || bestCost <= earlyStopCost) break;
    }
  }

  // Guaranteed fallback if the time budget expired before finding any solution.
  if (!bestMoves) {
    timedOut = false;
    for (let d1 = 0; d1 <= 10 && !bestMoves; d1++) {
      for (const probe of probes) {
        if (d1 < probe.minD1) continue;
        probeNodes = 0;
        sliceHit = false;
        sliceLimit = 500000;
        searchP1(probe, probe.tw, probe.fl, probe.sl, 0, d1, -1, 0, 14);
        if (bestMoves) break;
      }
    }
  }

  return bestMoves ?? [];
}

// WCA-compliant random-state scramble (Regulation 4b3 / 4b3a) executed with
// Purdubik-style Parallel Axial moves: draws a uniformly random legal 3×3×3
// corner+edge end state (excluding solved and any 1-move state), solves the
// transition in the 45-move axial metric, and returns the exact inverted
// parallel-axial move sequence.
export function randomStateScrambleParallel(puzzle: SolverPuzzle, timeBudgetMs = 25): SolverTwist[] {
  const T = getParallelTables();
  const now = readPuzzle(puzzle);
  const id = identityCubie();
  for (;;) {
    // Draw the transition uniformly from G so `end = now · turn` is exact uniform on G.
    const turn = randomCubie();
    const end = mulCubie(now, turn);
    // WCA 4b3a: end state must be >= 2 moves from solved (reject solved & all 1-move states).
    if (sameCubieCE(end, id) || T.axMoves.some((m) => sameCubieCE(end, m.cubie))) continue;
    const solutionIds = solveCubieParallelNoCenters(turn, timeBudgetMs);
    return solutionIds.reverse().map((moveId) => axialMoveToTwist(T.axMoves[T.axMoves[moveId].inv]));
  }
}

// ───── General Parallel Same-Axis Twist Compression (all N×N×N & A×B×C puzzles) ─────

// Wrap an angle in radians into (-π, π], preserving exact mod-2π layer position
// and ghost-offset parity for every cube & cuboid order.
function wrapAngle(rad: number): number {
  let w = rad - TWO_PI * Math.round(rad / TWO_PI);
  if (w <= -Math.PI + TOL) w += TWO_PI;
  return Math.abs(w) < TOL ? 0 : w;
}

function isQuarterMultiple(rad: number): boolean {
  const nearest = Math.round(rad / QUARTER) * QUARTER;
  return Math.abs(rad - nearest) < TOL;
}

// Compress a reset twist sequence by merging consecutive turns on the same axis
// into simultaneous parallel multi-layer twists, canceling inverse turns (which
// cascades across newly adjacent turns), and taking shortest rotations ≤ 180°.
//
// Preserves `viewSign !== 0` ghost-offset shifts (such as 3×3's outer-layer
// unlock/lock-in) untouched unless two consecutive shifts are exact inverses.
export function compressParallelTwists<T extends ParallelTwist>(
  puzzle: Pick<Puzzle, 'axisNonCenter'>,
  moves: readonly T[],
): ParallelTwist[] {
  interface Entry {
    axis: number;
    deltas: number[];
    viewAngle: number;
    preserveView: boolean;
  }

  const stack: Entry[] = [];

  for (const tw of moves) {
    const nSlots = puzzle.axisNonCenter[tw.axis].length;
    const deltas = new Array<number>(nSlots);
    let anyLayer = false;
    for (let s = 0; s < nSlots; s++) {
      const d = (tw.signs[s] ?? 0) * tw.angle;
      deltas[s] = d;
      if (Math.abs(d) > TOL) anyLayer = true;
    }
    const viewAngle = tw.viewSign * tw.angle;
    if (!anyLayer && Math.abs(viewAngle) < TOL) continue;

    // Preserve standalone non-quarter ghost shifts (both 3×3 `viewSign = 1` and
    // N×N / cuboid `viewSign = 0` multi-layer stagger shifts) unless cancelled
    // by an exact inverse; merge adjacent quarter/half-turn moves on the same axis.
    const isGhostShift = !deltas.every(isQuarterMultiple);
    const cur: Entry = {
      axis: tw.axis,
      deltas,
      viewAngle,
      preserveView: Math.abs(viewAngle) > TOL,
    };

    const top = stack[stack.length - 1];
    if (top && top.axis === cur.axis) {
      const topIsGhostShift = !top.deltas.every(isQuarterMultiple);
      const merged = top.deltas.map((d, s) => wrapAngle(d + cur.deltas[s]));
      const mergedView = wrapAngle(top.viewAngle + cur.viewAngle);
      const zeroLayers = merged.every((d) => Math.abs(d) < TOL);

      // Exact inverse cancellation (works for both normal twists and ghost shifts).
      if (zeroLayers && Math.abs(mergedView) < TOL) {
        stack.pop();
        continue;
      }

      // Merge any two same-axis moves unless one is a view-coupled ghost shift.
      if (!isGhostShift && !topIsGhostShift) {
        stack.pop();
        if (!zeroLayers) {
          // If both had viewSign === 0, keep viewSign = 0. If a quarter-turn slice merged
          // with a layer move on the same axis, execute as a stationary-core parallel turn
          // (`viewSign = 0`) so opposite/disjoint layers turn simultaneously without wobble.
          stack.push({
            axis: cur.axis,
            deltas: merged,
            viewAngle: 0,
            preserveView: false,
          });
        }
        continue;
      }
    }

    // Wrap standalone non-ghost turns to shortest angle ≤ 180°.
    if (!isGhostShift) {
      for (let s = 0; s < nSlots; s++) cur.deltas[s] = wrapAngle(cur.deltas[s]);
      cur.viewAngle = wrapAngle(cur.viewAngle);
      if (cur.deltas.every((d) => Math.abs(d) < TOL) && Math.abs(cur.viewAngle) < TOL) continue;
    }
    stack.push(cur);
  }

  const out: ParallelTwist[] = [];
  for (const entry of stack) {
    let maxAbs = 0;
    for (const d of entry.deltas) {
      const a = Math.abs(d);
      if (a > maxAbs) maxAbs = a;
    }
    if (entry.preserveView && Math.abs(entry.viewAngle) > TOL) {
      // Preserve exact viewSign = 1 convention when possible.
      const angle = entry.viewAngle;
      out.push({
        axis: entry.axis,
        signs: entry.deltas.map((d) => (Math.abs(d) > TOL ? d / angle : 0)),
        viewSign: 1,
        angle,
      });
    } else if (maxAbs > TOL) {
      out.push({
        axis: entry.axis,
        signs: entry.deltas.map((d) => (Math.abs(d) > TOL ? d / maxAbs : 0)),
        viewSign: 0,
        angle: maxAbs,
      });
    }
  }
  return out;
}

// Total animated execution weight of a twist sequence (in quarter-turn units),
// matching GhostCube's per-turn timing curve `quarters ** 0.7`.
export function twistExecutionCost(moves: readonly ParallelTwist[]): number {
  let total = 0;
  for (const tw of moves) {
    const quarters = Math.max(0.5, Math.abs(tw.angle) / QUARTER);
    total += quarters ** 0.7;
  }
  return total;
}
