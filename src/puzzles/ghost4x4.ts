// Lazy-loaded even-order Ghost Cube engine (4×4 JoachimSolborg baseline from
// Thingiverse 2969615 / Ghost_4x4x4-1..4.stl plus auto-generated [even]×[even]
// derivatives for 2×2, 6×6, 8×8, ...), even-order scramble generator, and
// bare-minimum analytic break/repair export.

import { DEG, QUARTER, clamp } from '../math';
import type { Mat3 } from '../math';
import type { GhostConfig } from './geometry';
import type { Puzzle } from './puzzle';
import type { Twist } from '../cube';

export { createBareMinimumBreak } from '../physics/bare-break';

// Orthonormal mechanism → shell rotation derived from Ghost_4x4x4-1..4.stl
// (~6° adjustment, det = +1) preserving all six of JoachimSolborg's iconic
// face layouts while eliminating the 85 mm / 4 mm-fillet edge slivers.
const GHOST_4X4_FRAME: Mat3 = [
   0.1958725403,  0.7045133299,  0.6821252934,
   0.4223488438,  0.5671707527, -0.7070634988,
  -0.8850171762,  0.4265891527, -0.1864572142,
];

// Proven 4-layer cyclic stagger palette from JoachimSolborg's 4×4 (every
// adjacent pair in the cycle differs by 21°–48° and never hits ±45°).
const EVEN_OFFSET_CYCLE = [21, -12, 36, 0] as const;

// Safe asymptotic outer-cut bound strictly inside GHOST_4X4_FRAME's corner
// clip limit (~0.798) so no outer corner piece can ever become empty at any N.
const EVEN_MAX_OUTER_CUT = 0.76;
const EVEN_BASE_CUT = 0.59118;
const EVEN_CAP_RATIO = ((EVEN_MAX_OUTER_CUT * 2) / EVEN_BASE_CUT - 2) / 2;

// Adjusted JoachimSolborg 4×4 Ghost Cube geometry (scaled to the ~78.5 mm flat
// face instead of the 85 mm filleted outer shell, with a gentle ~6° / ±2°
// refinement):
//   - Cuts at [-0.59118, 0, +0.59118] (half = 1.5)
//   - Per-layer Y offsets (bottom → top): +21°, -12°, +36°, 0°
//     (matching STL's +23°, -10°, +36°, 0° 4-layer stagger)
//   - 101/101 outer faces cleanly stickered (100% coverage, zero unstickered
//     edge slivers, zero pinprick dots, min sticker area 0.0098, min inradius
//     0.0462, min edge 0.136 — exceeding 3×3's minimum sticker size)
//   - No logos / decals
export const GHOST_4X4: GhostConfig = {
  size: 4,
  half: 1.5,
  cut: EVEN_BASE_CUT,
  cuts: [-EVEN_BASE_CUT, 0, EVEN_BASE_CUT],
  tilt: 0,
  lean: 0,
  spin: 0,
  offset: 36 * DEG,
  frame: GHOST_4X4_FRAME,
  layerOffsets: [21 * DEG, -12 * DEG, 36 * DEG, 0],
  shellOffset: [0.17129, 0.01070, -0.03674],
  raise: 0.016,
  plate: { raise: 0.018, groove: 0.019, radius: 0.010 },
  chrome: { raise: 0.038, groove: 0.0045, radius: 0.022 },
  decals: [],
  inset: { cut: 0.088, edge: 0.064, radius: 0.024, roomy: 0.17, smallest: 0.004 },
};

// Auto-generate an [even]×[even] Ghost Cube configuration as a derivative of
// the 4×4 engine (exact `GHOST_4X4` for size === 4; 2×2, 6×6, 8×8, ... share
// its frame, cyclic stagger palette, and safe asymptotic cut spacing).
export function ghostEvenConfig(size: number): GhostConfig {
  if (!Number.isInteger(size) || size < 2 || size % 2 !== 0) {
    throw new RangeError(`Expected an even Ghost Cube size >= 2, got ${size}.`);
  }
  if (size === 4) return GHOST_4X4;

  const cuts: number[] = size === 2
    ? [0]
    : (() => {
        const inner = size - 2;
        const outer = (EVEN_MAX_OUTER_CUT * inner) / (inner + 2 * EVEN_CAP_RATIO);
        const step = (2 * outer) / inner;
        return Array.from({ length: size - 1 }, (_, i) => {
          const v = -outer + i * step;
          return Math.abs(v) < 1e-9 ? 0 : Number(v.toFixed(6));
        });
      })();

  // Anchor top layer (size - 1) to 0° and cycle backwards through the 4×4 stagger palette.
  const shift = (4 - (size % 4)) % 4;
  const layerOffsets = Array.from({ length: size }, (_, i) => EVEN_OFFSET_CYCLE[(i + shift) % 4] * DEG);
  const k = clamp(4 / size, 0.25, 1.35);
  const kTrim = Math.min(k, 1.25);

  return {
    ...GHOST_4X4,
    size,
    cut: size === 2 ? 0 : cuts[cuts.length - 1],
    cuts,
    offset: layerOffsets.find((a) => Math.abs(a) > 1e-4) ?? 36 * DEG,
    layerOffsets,
    shellOffset: size === 2 ? [0, 0, 0] : GHOST_4X4.shellOffset,
    raise: Number((0.016 * kTrim).toFixed(5)),
    plate: {
      raise: Number((0.018 * Math.min(k, 1.22)).toFixed(5)),
      groove: Number((0.019 * Math.min(k, 1.26)).toFixed(5)),
      radius: Number((0.010 * Math.min(k, 1.20)).toFixed(5)),
    },
    chrome: {
      raise: Number((0.038 * Math.min(k, 1.26)).toFixed(5)),
      groove: Number((0.0045 * Math.min(k, 1.15)).toFixed(5)),
      radius: Number((0.022 * Math.min(k, 1.27)).toFixed(5)),
    },
    inset: {
      cut: Number((0.088 * k).toFixed(5)),
      edge: Number((0.064 * k).toFixed(5)),
      radius: Number((0.024 * k).toFixed(5)),
      roomy: Number((0.17 * k).toFixed(5)),
      smallest: Number((0.002 * k * k).toFixed(6)),
    },
  };
}

// WCA-style random move scramble across all 3 axes and outer/inner/wide slices
// for any even-order N×N Ghost Cube (2×2, 4×4, 6×6, ...).
export function scrambleEven(puzzle: Puzzle, count?: number): Twist[] {
  const n = puzzle.size;
  const total = count ?? (n === 2 ? 14 : Math.min(90, 10 + n * 5));
  const masks: number[][] = [];
  if (n === 2) {
    masks.push([1, 0], [0, 1]);
  } else {
    // Every individual slice
    for (let i = 0; i < n; i++) {
      const m = new Array(n).fill(0);
      m[i] = 1;
      masks.push(m);
    }
    // Wide multi-layer turns from bottom & top (depths 2 .. n/2)
    const maxWide = Math.floor(n / 2);
    for (let w = 2; w <= maxWide; w++) {
      const bot = new Array(n).fill(0);
      const top = new Array(n).fill(0);
      for (let i = 0; i < w; i++) {
        bot[i] = 1;
        top[n - 1 - i] = 1;
      }
      masks.push(bot, top);
    }
  }

  const moves: Twist[] = [];
  let prevAxis = -1;
  let prevKey = '';
  const turnsPool = [1, -1, 2];

  while (moves.length < total) {
    const axis = Math.floor(Math.random() * 3);
    const maskIdx = Math.floor(Math.random() * masks.length);
    const key = `${axis}:${maskIdx}`;
    if (axis === prevAxis && (key === prevKey || Math.random() < (n === 2 ? 1 : 0.72))) continue;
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

export function scramble4x4(puzzle: Puzzle, count = 30): Twist[] {
  return scrambleEven(puzzle, count);
}
