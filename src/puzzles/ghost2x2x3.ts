// Lazy-loaded Ghost Cuboid engine (exact 2×2×3 baseline extracted from
// JoachimSolborg's Ghost_2x2x3_Qiyi-1..3.stl & Ghost_2x2x3_Lanlan-1..3.stl
// plus auto-generated [num]×[num]×[num] cuboid derivatives inspired by 2×2×3,
// 3×3, and 4×4), general cuboid scramble generator (90° square-section turns +
// 180° non-square half-turns), and bare-minimum analytic break/repair export
// (zero Rapier WASM).

import { AXES, DEG, QUARTER, clamp, length, mat3, sub } from '../math';
import type { Mat3, Vec3 } from '../math';
import { clipPolygon } from './geometry';
import type { GhostConfig } from './geometry';
import { composeParallelAxisTwist } from './parallel-scramble';
import type { Puzzle } from './puzzle';
import type { Twist } from '../cube';

export { createBareMinimumBreak } from '../physics/bare-break';

// Base upright frame mapping Mech X -> Shell +Y, Mech Y -> Shell -Z (UP),
// Mech Z -> Shell -X (det = +1).
const BASE_UPRIGHT: Mat3 = [
  0,  0, -1,
  1,  0,  0,
  0, -1,  0,
];

const rotX = (a: number): Mat3 => mat3.rotation(AXES[0], a);
const rotY = (a: number): Mat3 => mat3.rotation(AXES[1], a);

// Analytic cuboid mechanism → shell frame generalizing JoachimSolborg's 2×2×3:
//   F(alpha, beta, gamma) = Rx(beta) · Ry(-alpha) · BASE_UPRIGHT · Ry_mech(gamma)
// At (22.5°, 41°, 0°) this reproduces STL_2X2X3_FRAME to machine precision;
// adding in-plane Y twist `gamma` brings 3×3's bold diagonal Ghost cuts even
// on flat or tall cuboids where polar lean (alpha, beta) is gentler.
function cuboidFrame(alphaDeg: number, betaDeg: number, gammaDeg: number): Mat3 {
  return mat3.mul(
    rotX(betaDeg * DEG),
    mat3.mul(
      rotY(-alphaDeg * DEG),
      mat3.mul(BASE_UPRIGHT, rotY(gammaDeg * DEG)),
    ),
  );
}

// Exact analytic mechanism → shell rotation extracted from JoachimSolborg's
// Ghost 2×2×3 STL set (22.5° & 49° exact design angles, det = +1). Places the
// tall 3:3:4 tower upright with the signature top hexagon and corner triangles
// squarely in the default view.
const STL_2X2X3_FRAME: Mat3 = cuboidFrame(22.5, 41, 0);

// Exact 2×2×3 Ghost Cuboid geometry from Ghost_2x2x3_Qiyi-1..3.stl (69.47 ×
// 69.47 × 92.63 mm = exact 3:3:4 rectangular shell, centred with zero shell
// offset, middle layer 22.00 mm):
//   - Shell half-extents: [1.35, 1.35, 1.80] (bounding radius 2.624 ≈ 3×3's 2.598)
//   - Grid dims [X, Y, Z]: [2, 3, 2] → 12 surface pieces (8 corners + 4 middle edges)
//   - Cuts: X = [0], Y = [-0.427576, +0.427576] (±11.002/34.737 × 1.35), Z = [0]
//   - Axis rest steps: X = 180° (2), Y = 90° (1), Z = 180° (2)
//   - Per-layer Y offsets (bottom → top, Qiyi-1 → Qiyi-3): +40°, 0°, -22.5°
//   - All 35/35 outer faces cleanly stickered (zero slivers, zero logos)
export const GHOST_2X2X3: GhostConfig = {
  size: 3,
  sizeKey: '2x2x3',
  dims: [2, 3, 2],
  half: 1.5,
  shellHalf: [1.35, 1.35, 1.80],
  cut: 0.427576,
  cuts: [-0.427576, 0.427576],
  axisCuts: [[0], [-0.427576, 0.427576], [0]],
  axisStep: [2, 1, 2],
  tilt: 0,
  lean: 0,
  spin: 0,
  offset: 40 * DEG,
  frame: STL_2X2X3_FRAME,
  layerOffsets: [40 * DEG, 0, -22.5 * DEG],
  shellOffset: [0, 0, 0],
  raise: 0.02,
  plate: { raise: 0.022, groove: 0.024, radius: 0.012 },
  chrome: { raise: 0.046, groove: 0.005, radius: 0.026 },
  decals: [],
  inset: { cut: 0.11, edge: 0.08, radius: 0.032, roomy: 0.22, smallest: 0.003 },
};

// Proven multi-layer ghost stagger palettes drawing on 2×2×3, 3×3, and 4×4
// (every adjacent pair cleanly separated and clear of ±45°).
const CUBOID_EVEN_CYCLE = [21, -12, 36, 0] as const;
const CUBOID_ODD_NEG_CYCLE = [34, -16, 28, -32] as const;
const CUBOID_ODD_POS_CYCLE = [-26, 32, -16, 34] as const;

const MICRO_DELTAS: readonly (readonly [number, number, number])[] = [
  [0, 0, -4], [0, 0, 4], [0, 0, -2], [0, 0, 2],
  [-3, 2, -3], [3, -2, 3], [-3, -2, 2], [3, 2, -2],
  [-4, 3, 0], [4, -3, 0], [2, 3, 4], [-2, -3, -4],
  [0, -4, 3], [0, 4, -3], [-4, 0, 5], [4, 0, -5],
];

function layerOffsetsFor(dy: number, dx: number, dz: number): number[] {
  if (dy === 1) return [0];
  if (dy === 2) {
    // 3×3-inspired single ghost step (top anchored at 0°, bottom shifted ~28°)
    return [(dx === 1 && dz === 1 ? 32 : 28) * DEG, 0];
  }
  if (dy === 3) {
    // 2×2×3 asymmetric 3-layer stagger (middle anchored at 0°); gently moderated
    // when X/Z have 3+ layers so cuts stay well clear of 45° corner diagonals.
    return Math.max(dx, dz) <= 2
      ? [40 * DEG, 0, -22.5 * DEG]
      : [31 * DEG, 0, -22 * DEG];
  }
  if (dy % 2 === 0) {
    // 4×4 JoachimSolborg cyclic stagger palette, top layer anchored at 0°
    const shift = (4 - (dy % 4)) % 4;
    return Array.from({ length: dy }, (_, i) => CUBOID_EVEN_CYCLE[(i + shift) % 4] * DEG);
  }
  // Odd dy >= 5: fixed 0° center radiating outward cleanly
  const mid = (dy - 1) / 2;
  return Array.from({ length: dy }, (_, i) => {
    const d = i - mid;
    if (d === 0) return 0;
    const deg = d < 0 ? CUBOID_ODD_NEG_CYCLE[(-d - 1) % 4] : CUBOID_ODD_POS_CYCLE[(d - 1) % 4];
    return deg * DEG;
  });
}

function polyInradius(verts: readonly Vec3[]): number {
  let x = 0, y = 0, z = 0, perim = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i], b = verts[(i + 1) % verts.length];
    x += (a[1] - b[1]) * (a[2] + b[2]);
    y += (a[2] - b[2]) * (a[0] + b[0]);
    z += (a[0] - b[0]) * (a[1] + b[1]);
    perim += length(sub(b, a));
  }
  return perim > 0 ? Math.hypot(x, y, z) / perim : 0;
}

function shellQuads([hx, hy, hz]: readonly [number, number, number]): Vec3[][] {
  return [
    [[hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [hx, -hy, hz]],
    [[-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz], [-hx, -hy, -hz]],
    [[-hx, hy, -hz], [-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz]],
    [[-hx, -hy, hz], [-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz]],
    [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]],
    [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]],
  ];
}

// Compute guaranteed-safe per-axis cuts via the inscribed-box bound:
// every extreme cut intersection (±C0, ±C1, ±C2) stays strictly inside all 6
// shell half-spaces across every Y layer offset, guaranteeing zero empty pieces
// for arbitrary [dx, dy, dz] and aspect ratios.
function computeAxisCuts(
  frame: Mat3,
  shellHalf: readonly [number, number, number],
  dims: readonly [number, number, number],
  layerOffsets: readonly number[],
): { axisCuts: [number[], number[], number[]]; rawOuter: [number, number, number]; shrink: number } {
  // BASE_UPRIGHT aligns Mech X -> Shell Y, Mech Y -> Shell Z, Mech Z -> Shell X.
  const shellSpanMech: [number, number, number] = [shellHalf[1], shellHalf[2], shellHalf[0]];
  const rawOuter: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const d = dims[i];
    if (d <= 2) continue;
    const inner = d - 2;
    rawOuter[i] = shellSpanMech[i] * (inner / (inner + 2.15));
  }

  const uniqueThetas = [...new Set(layerOffsets)];
  let worstRatio = 0;
  for (const theta of uniqueThetas) {
    const toLocal = mat3.mul(rotY(-theta), mat3.transpose(frame));
    for (let k = 0; k < 3; k++) {
      const nx = Math.abs(toLocal[k]);
      const ny = Math.abs(toLocal[3 + k]);
      const nz = Math.abs(toLocal[6 + k]);
      const usage = (nx * rawOuter[0] + ny * rawOuter[1] + nz * rawOuter[2]) / shellHalf[k];
      if (usage > worstRatio) worstRatio = usage;
    }
  }

  const targetFill = 0.72;
  const shrink = worstRatio > targetFill ? targetFill / worstRatio : 1;
  const axisCuts = dims.map((d, i): number[] => {
    if (d <= 1) return [];
    if (d === 2) return [0];
    const outer = rawOuter[i] * shrink;
    const step = (2 * outer) / (d - 2);
    return Array.from({ length: d - 1 }, (_, j) => {
      const v = -outer + j * step;
      return Math.abs(v) < 1e-9 ? 0 : Number(v.toFixed(6));
    });
  }) as [number[], number[], number[]];

  return { axisCuts, rawOuter, shrink };
}

// Fast outer-face minimum inradius evaluator (clips only the 6 shell quads,
// skipping capping, plating, and bevels) used to steer cut planes clear of
// shell corners so every cuboid gets crisp, sliver-free stickers.
function outerMinInradius(
  frame: Mat3,
  shellHalf: readonly [number, number, number],
  dims: readonly [number, number, number],
  axisCuts: readonly [readonly number[], readonly number[], readonly number[]],
  layerOffsets: readonly number[],
): number {
  const dy = dims[1];
  const quads = shellQuads(shellHalf);
  let minInR = Infinity;
  for (let yi = 0; yi < dy; yi++) {
    const toLocal = mat3.mul(rotY(-layerOffsets[yi]), mat3.transpose(frame));
    const yLo = yi > 0 ? axisCuts[1][yi - 1] : -Infinity;
    const yHi = yi < dy - 1 ? axisCuts[1][yi] : Infinity;
    for (const quad of quads) {
      let polyY: Vec3[] = quad.map((v) => mat3.apply(toLocal, v));
      if (yi > 0) polyY = clipPolygon(polyY, [0, -1, 0], -yLo);
      if (polyY.length && yi < dy - 1) polyY = clipPolygon(polyY, [0, 1, 0], yHi);
      if (!polyY.length) continue;
      let xPolys: Vec3[][] = [polyY];
      for (const cx of axisCuts[0]) {
        const next: Vec3[][] = [];
        for (const p of xPolys) {
          const lo = clipPolygon(p, [1, 0, 0], cx);
          const hi = clipPolygon(p, [-1, 0, 0], -cx);
          if (lo.length) next.push(lo);
          if (hi.length) next.push(hi);
        }
        xPolys = next;
      }
      for (const px of xPolys) {
        let zPolys: Vec3[][] = [px];
        for (const cz of axisCuts[2]) {
          const next: Vec3[][] = [];
          for (const p of zPolys) {
            const lo = clipPolygon(p, [0, 0, 1], cz);
            const hi = clipPolygon(p, [0, 0, -1], -cz);
            if (lo.length) next.push(lo);
            if (hi.length) next.push(hi);
          }
          zPolys = next;
        }
        for (const p of zPolys) {
          const r = polyInradius(p);
          if (r < minInR) minInR = r;
        }
      }
    }
  }
  return minInR;
}

// Auto-generate any [a]×[b]×[c] Ghost Cuboid configuration as a derivative of
// the 2×2×3 engine (exact `GHOST_2X2X3` for 2×2×3; general cuboids combine its
// analytic frame with 3×3's in-plane Fisher-Ghost twist and 4×4's stagger
// palette, scaled cleanly across aspect ratios).
//
// Canonical inputs:
//   - Square cross-section (a === b !== c): e.g. 2×2×3, 3×3×2, 3×3×1, 2×2×4, 4×4×2
//     → unique dimension `c` on Mechanism Y (90° turns + ghost offsets), X/Z 180°
//   - All distinct (a < b < c): e.g. 1×2×3, 2×3×4, 3×4×5
//     → tallest `c` on Mechanism Y (ghost offsets), all three axes 180°-only
export function ghostCuboidConfig(a: number, b: number, c: number): GhostConfig {
  if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c) || a < 1 || b < 1 || c < 1) {
    throw new RangeError(`Expected positive integer cuboid dimensions, got ${a}x${b}x${c}.`);
  }
  if (a === 2 && b === 2 && c === 3) return GHOST_2X2X3;

  const isSquare = a === b;
  const dims: [number, number, number] = isSquare ? [a, c, a] : [b, c, a];
  const [dx, dy, dz] = dims;
  const sizeKey = `${a}x${b}x${c}`;

  // Normalize rectangular shell to bounding radius 2.60 (matching 3×3 & 2×2×3)
  // with Shell X <- dz, Shell Y <- dx (front-left), Shell Z <- dy (vertical).
  const rawShell: [number, number, number] = [dz, dx, dy];
  const norm = 2.60 / Math.hypot(...rawShell);
  const shellHalf: [number, number, number] = [
    Number((rawShell[0] * norm).toFixed(5)),
    Number((rawShell[1] * norm).toFixed(5)),
    Number((rawShell[2] * norm).toFixed(5)),
  ];

  // An axis allows 90° quarter-turns iff its perpendicular cross-section is square.
  const axisStep: [number, number, number] = [
    dy === dz ? 1 : 2,
    dx === dz ? 1 : 2,
    dx === dy ? 1 : 2,
  ];

  const minS = Math.min(dx, dy, dz);
  const maxS = Math.max(dx, dy, dz);
  const compactness = minS / maxS;
  const orderFactor = clamp(3 / Math.max(dx, dz), 0.65, 1.0);
  const leanScale = clamp(0.32 + 0.68 * Math.sqrt(compactness), 0.45, 1.0) * (0.72 + 0.28 * orderFactor);
  const baseAlpha = 20 * leanScale;
  const baseBeta = 33 * leanScale;

  let baseGamma = 0;
  if (dx === 1 && dz === 1) {
    baseGamma = 18;
  } else if (dx === dz) {
    baseGamma = dy === 1 ? 34 : (dx === 2 ? 12 : 24);
  } else {
    baseGamma = 18 * (dz / dx);
  }

  const layerOffsets = layerOffsetsFor(dy, dx, dz);
  let bestFrame = cuboidFrame(baseAlpha, baseBeta, baseGamma);
  let bestCuts = computeAxisCuts(bestFrame, shellHalf, dims, layerOffsets);

  // Local deterministic micro-refinement within ±5° to keep cuts off shell corners.
  if (dx + dy + dz <= 24) {
    let bestScore = outerMinInradius(bestFrame, shellHalf, dims, bestCuts.axisCuts, layerOffsets);
    for (const [da, db, dg] of MICRO_DELTAS) {
      const fTry = cuboidFrame(clamp(baseAlpha + da, 6, 38), clamp(baseBeta + db, 10, 44), baseGamma + dg);
      const cTry = computeAxisCuts(fTry, shellHalf, dims, layerOffsets);
      const score = outerMinInradius(fTry, shellHalf, dims, cTry.axisCuts, layerOffsets);
      if (score > bestScore) {
        bestScore = score;
        bestFrame = fTry;
        bestCuts = cTry;
      }
    }
  }

  const { axisCuts, rawOuter, shrink } = bestCuts;
  const shellSpanMech: [number, number, number] = [shellHalf[1], shellHalf[2], shellHalf[0]];
  const sliceThickness = Math.min(
    ...dims.map((d, i) => {
      if (d <= 1) return shellSpanMech[i] * 2;
      if (d === 2) return shellSpanMech[i];
      return (2 * rawOuter[i] * shrink) / (d - 2);
    }),
  );
  const k = clamp(sliceThickness / 0.85, 0.28, 1.15);
  const kTrim = Math.min(k, 1.08);

  return {
    size: dy,
    sizeKey,
    dims,
    half: 1.5,
    shellHalf,
    cut: axisCuts[1][axisCuts[1].length - 1] ?? 0,
    cuts: axisCuts[1],
    axisCuts,
    axisStep,
    tilt: 0,
    lean: 0,
    spin: 0,
    offset: layerOffsets.find((o) => Math.abs(o) > 1e-4) ?? 0,
    frame: bestFrame,
    layerOffsets,
    shellOffset: [0, 0, 0],
    raise: Number((0.019 * kTrim).toFixed(5)),
    plate: {
      raise: Number((0.021 * kTrim).toFixed(5)),
      groove: Number((0.022 * kTrim).toFixed(5)),
      radius: Number((0.011 * kTrim).toFixed(5)),
    },
    chrome: {
      raise: Number((0.044 * kTrim).toFixed(5)),
      groove: Number((0.0048 * Math.min(k, 1.05)).toFixed(5)),
      radius: Number((0.024 * kTrim).toFixed(5)),
    },
    decals: [],
    inset: {
      cut: Number((0.092 * k).toFixed(5)),
      edge: Number((0.068 * k).toFixed(5)),
      radius: Number((0.026 * k).toFixed(5)),
      roomy: Number((0.18 * k).toFixed(5)),
      smallest: Number((0.0012 * k * k).toFixed(6)),
    },
  };
}

// Build all valid non-center slice & wide-slice masks for one cuboid axis.
function masksForAxis(dim: number, slots: number): number[][] {
  if (dim <= 1 || slots === 0) return [];
  if (dim === 2) return [[1, 0], [0, 1]];
  const masks: number[][] = [];
  for (let i = 0; i < slots; i++) {
    const m = new Array(slots).fill(0);
    m[i] = 1;
    masks.push(m);
  }
  const maxWide = Math.floor(slots / 2);
  for (let w = 2; w <= maxWide; w++) {
    const bot = new Array(slots).fill(0);
    const top = new Array(slots).fill(0);
    for (let i = 0; i < w; i++) {
      bot[i] = 1;
      top[slots - 1 - i] = 1;
    }
    masks.push(bot, top);
  }
  return masks;
}

// Cuboid-legal Parallel Axial random scramble for any [a]×[b]×[c] cuboid:
// 90°/180° turns on square-section axes (`axisStep === 1`), 180° half-turns on
// non-square axes (`axisStep === 2`), skipping single-layer axes (`dims === 1`),
// and turning multiple disjoint layers simultaneously on any axis with ≥ 3 layers.
export function scrambleCuboid(puzzle: Puzzle, count?: number): Twist[] {
  const { dims, axisNonCenter, axisStep } = puzzle;
  const hasParallelAxis = dims.some((d) => d >= 3);
  const total = count ?? (
    hasParallelAxis
      ? clamp(Math.round((dims[0] + dims[1] + dims[2]) * 2.2), 10, 46)
      : clamp(Math.round((dims[0] + dims[1] + dims[2]) * 3) - 1, 10, 64)
  );
  const axisMasks = [0, 1, 2].map((a) => masksForAxis(dims[a], axisNonCenter[a].length));
  const turnable = [0, 1, 2].filter((a) => axisMasks[a].length > 0);
  if (!turnable.length) return [];

  const quarterPool = [1, -1, 2];
  const moves: Twist[] = [];

  // Single turnable axis (e.g. 1×1×2, 1×1×3, 1×1×4): turn distinct Y layers
  // (interleaving occasional 180° whole-tower flips on 1×1×2).
  if (turnable.length === 1) {
    const axis = turnable[0];
    const masks = axisMasks[axis];
    const turnsPool = axisStep[axis] === 1 ? quarterPool : [2];
    let prevMask = -1;
    for (let i = 0; i < total; i++) {
      if (dims[axis] === 2 && i % 3 === 1) {
        const flipAxis = Math.random() < 0.5 ? 0 : 2;
        moves.push({ axis: flipAxis, signs: [], viewSign: 1, angle: 2 * QUARTER });
        continue;
      }
      let idx = Math.floor(Math.random() * masks.length);
      if (masks.length > 1 && idx === prevMask) idx = (idx + 1) % masks.length;
      const turns = turnsPool[Math.floor(Math.random() * turnsPool.length)];
      moves.push({ axis, signs: [...masks[idx]], viewSign: 0, angle: turns * QUARTER });
      prevMask = idx;
    }
    return moves;
  }

  const hasSquareY = axisMasks[1].length > 0 && axisStep[1] === 1;
  const otherAxes = turnable.filter((a) => a !== 1);
  let prevAxis = -1;

  while (moves.length < total) {
    let axis: number;
    if (hasSquareY && otherAxes.length) {
      if (prevAxis === 1) {
        axis = otherAxes[Math.floor(Math.random() * otherAxes.length)];
      } else {
        const altOthers = otherAxes.filter((a) => a !== prevAxis);
        axis = !altOthers.length || Math.random() < 0.65
          ? 1
          : altOthers[Math.floor(Math.random() * altOthers.length)];
      }
    } else {
      const pool = turnable.filter((a) => a !== prevAxis);
      axis = pool[Math.floor(Math.random() * pool.length)];
    }

    moves.push(composeParallelAxisTwist(axis, dims[axis], axisNonCenter[axis].length, axisStep[axis], axisMasks[axis]));
    prevAxis = axis;
  }
  return moves;
}

export function scramble2x2x3(puzzle: Puzzle, count?: number): Twist[] {
  return scrambleCuboid(puzzle, count);
}
