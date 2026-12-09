// Lazy-loaded odd-order Ghost Cube engine (5×5 ShengShou STL baseline from
// Ghost-5x5-SS1..SS5.stl plus auto-generated [odd]×[odd] derivatives for
// 7×7, 9×9, 11×11, ...), odd-order scramble generator, and bare-minimum
// analytic break/repair export.

import { DEG, QUARTER, clamp } from '../math';
import type { Mat3 } from '../math';
import type { GhostConfig } from './geometry';
import type { Puzzle } from './puzzle';
import type { Twist } from '../cube';

export { createBareMinimumBreak } from '../physics/bare-break';

// Orthonormal mechanism → shell rotation extracted directly from the 5-layer
// Ghost 5×5 STL meshes (Ghost-5x5-SS1..SS5.stl, det = +1). Places the iconic
// five-layer staggered brickwork corner squarely in the default view.
const STL_5X5_FRAME: Mat3 = [
  -0.2813279923,  0.7414184472, -0.6092234786,
  -0.0329159991,  0.6270352355,  0.7782951564,
   0.9590469737,  0.2390094132, -0.1519980349,
];

// Proven stagger cycles radiating outward from the fixed 0° centre layer of
// the 5×5 STL (reproduces [-15°, +39°, 0°, -40°, +33°] at N = 5 and keeps
// every adjacent pair cleanly separated and clear of ±45° for all odd N ≥ 5).
const ODD_NEG_CYCLE = [39, -15, 33, -40] as const;
const ODD_POS_CYCLE = [-40, 33, -15, 39] as const;

// Safe asymptotic outer-cut bound strictly inside STL_5X5_FRAME's corner
// clip limit (~0.8175) so no outer corner piece can ever become empty at any N.
const ODD_MAX_OUTER_CUT = 0.78;
const ODD_BASE_OUTER_CUT = 0.6353;
const ODD_CAP_RATIO = ((ODD_MAX_OUTER_CUT * 3) / ODD_BASE_OUTER_CUT - 3) / 2;

// Exact 5×5 Ghost Cube geometry from Ghost-5x5-SS1..SS5.stl (85 mm shell cube,
// 12 mm inner slices at ±6 mm / ±18 mm, core offset +4 mm along mechanism Y):
//   - Cuts normalized to half = 1.5: ±6/42.5 × 1.5 = ±0.2118, ±18/42.5 × 1.5 = ±0.6353
//   - Per-layer Y offsets (bottom → top, SS5 → SS1): -15°, +39°, 0°, -40°, +33°
//   - Shell centre shift in mechanism space: [0, +4/42.5 × 1.5, 0] = [0, 0.1412, 0]
//   - No logos / decals
export const GHOST_5X5: GhostConfig = {
  size: 5,
  half: 1.5,
  cut: 0.2118,
  cuts: [-0.6353, -0.2118, 0.2118, 0.6353],
  tilt: 0,
  lean: 0,
  spin: 0,
  offset: 33 * DEG,
  frame: STL_5X5_FRAME,
  layerOffsets: [-15 * DEG, 39 * DEG, 0, -40 * DEG, 33 * DEG],
  shellOffset: [0, 0.1412, 0],
  raise: 0.014,
  plate: { raise: 0.015, groove: 0.016, radius: 0.008 },
  chrome: { raise: 0.032, groove: 0.004, radius: 0.018 },
  decals: [],
  inset: { cut: 0.068, edge: 0.052, radius: 0.020, roomy: 0.14, smallest: 0.0012 },
};

// Auto-generate an [odd]×[odd] Ghost Cube configuration as a derivative of
// the 5×5 engine (1×1 joke cube, exact `GHOST_5X5` for size === 5, and 7×7,
// 9×9, 11×11, ... sharing its frame, fixed 0° centre layer, stagger cycles,
// and safe cut spacing).
export function ghostOddConfig(size: number): GhostConfig {
  if (!Number.isInteger(size) || size < 1 || size % 2 === 0) {
    throw new RangeError(`Expected an odd Ghost Cube size >= 1, got ${size}.`);
  }
  if (size === 1) {
    // 1×1 joke Ghost Cube: one uncut cube, bold 3×3-grade stickers & chrome bevels.
    return {
      size: 1,
      half: 1.5,
      cut: 0,
      cuts: [],
      tilt: 0,
      lean: 0,
      spin: 0,
      offset: 0,
      layerOffsets: [0],
      shellOffset: [0, 0, 0],
      raise: 0.02,
      plate: { raise: 0.022, groove: 0.024, radius: 0.012 },
      chrome: { raise: 0.048, groove: 0.005, radius: 0.028 },
      decals: [],
      inset: { cut: 0.12, edge: 0.095, radius: 0.055, roomy: 0.22, smallest: 0.004 },
    };
  }
  if (size === 5) return GHOST_5X5;

  const inner = size - 2;
  const outer = (ODD_MAX_OUTER_CUT * inner) / (inner + 2 * ODD_CAP_RATIO);
  const step = (2 * outer) / inner;
  const cuts = Array.from({ length: size - 1 }, (_, i) => Number((-outer + i * step).toFixed(6)));
  const half = (size - 1) / 2;

  const layerOffsets = Array.from({ length: size }, (_, i) => {
    const d = i - half;
    if (d === 0) return 0;
    const deg = d < 0 ? ODD_NEG_CYCLE[(-d - 1) % 4] : ODD_POS_CYCLE[(d - 1) % 4];
    return deg * DEG;
  });

  const k = clamp(5 / size, 0.25, 1.25);

  return {
    ...GHOST_5X5,
    size,
    cut: cuts[half],
    cuts,
    offset: layerOffsets[size - 1],
    layerOffsets,
    raise: Number((0.014 * k).toFixed(5)),
    plate: {
      raise: Number((0.015 * k).toFixed(5)),
      groove: Number((0.016 * k).toFixed(5)),
      radius: Number((0.008 * k).toFixed(5)),
    },
    chrome: {
      raise: Number((0.032 * k).toFixed(5)),
      groove: Number((0.004 * k).toFixed(5)),
      radius: Number((0.018 * k).toFixed(5)),
    },
    inset: {
      cut: Number((0.068 * k).toFixed(5)),
      edge: Number((0.052 * k).toFixed(5)),
      radius: Number((0.020 * k).toFixed(5)),
      roomy: Number((0.14 * k).toFixed(5)),
      smallest: Number((0.0012 * k * k).toFixed(6)),
    },
  };
}

// WCA-style random move scramble across all 3 axes and outer/inner/wide slices
// for any odd-order N×N Ghost Cube (1×1 tumbles in place, 5×5, 7×7, 9×9, ...).
export function scrambleOdd(puzzle: Puzzle, count?: number): Twist[] {
  const n = puzzle.size;
  if (n === 1) {
    // You can't mix a 1×1 — give it an enthusiastic tumble anyway!
    const total = count ?? 8;
    const moves: Twist[] = [];
    let prevAxis = -1;
    const turnsPool = [1, -1, 2];
    while (moves.length < total) {
      const axis = Math.floor(Math.random() * 3);
      if (axis === prevAxis) continue;
      const turns = turnsPool[Math.floor(Math.random() * turnsPool.length)];
      moves.push({ axis, signs: [], viewSign: 1, angle: turns * QUARTER });
      prevAxis = axis;
    }
    return moves;
  }
  const slots = n - 1; // non-center layers
  const half = slots / 2;
  const total = count ?? Math.min(100, 13 + n * 5);

  const masks: number[][] = [];
  // Every individual non-center slice
  for (let i = 0; i < slots; i++) {
    const m = new Array(slots).fill(0);
    m[i] = 1;
    masks.push(m);
  }
  // Wide multi-layer turns from bottom & top up to (but not crossing) centre
  for (let w = 2; w <= half; w++) {
    const bot = new Array(slots).fill(0);
    const top = new Array(slots).fill(0);
    for (let i = 0; i < w; i++) {
      bot[i] = 1;
      top[slots - 1 - i] = 1;
    }
    masks.push(bot, top);
  }

  const moves: Twist[] = [];
  let prevAxis = -1;
  let prevKey = '';
  const turnsPool = [1, -1, 2];

  while (moves.length < total) {
    const axis = Math.floor(Math.random() * 3);
    const maskIdx = Math.floor(Math.random() * masks.length);
    const key = `${axis}:${maskIdx}`;
    // Avoid immediate same-axis duplicate or cancelling slice choices.
    if (axis === prevAxis && (key === prevKey || Math.random() < 0.72)) continue;
    const turns = turnsPool[Math.floor(Math.random() * turnsPool.length)];
    moves.push({
      axis,
      signs: [...masks[maskIdx]],
      viewSign: 0,
      angle: turns * QUARTER,
    });
    prevAxis = axis;
    prevKey = key;
  }
  return moves;
}

export function scramble5x5(puzzle: Puzzle, count = 38): Twist[] {
  return scrambleOdd(puzzle, count);
}
