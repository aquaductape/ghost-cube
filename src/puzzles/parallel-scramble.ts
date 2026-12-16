// Shared Purdubik-style parallel axial scramble step composer for N×N×N (N ≥ 4)
// and A×B×C cuboid Ghost puzzles. Combines disjoint slice / wide-slice turns on
// the same mechanism axis into a single simultaneous multi-layer Twist.

import { QUARTER } from '../math';
import type { Twist } from '../cube';

const QUARTER_TURNS = [1, -1, 2] as const;

export function composeParallelAxisTwist(
  axis: number,
  dim: number,
  slots: number,
  step: number,
  masks: readonly (readonly number[])[],
): Twist {
  const turnsPool = step === 1 ? QUARTER_TURNS : ([2] as const);
  const pickTurn = (): number => turnsPool[Math.floor(Math.random() * turnsPool.length)];

  if (dim <= 2 || slots < 2) {
    const mask = masks[Math.floor(Math.random() * masks.length)];
    return { axis, signs: [...mask], viewSign: 0, angle: pickTurn() * QUARTER };
  }

  const isEven = dim % 2 === 0;
  // On even axes there is no fixed center slice, so keep at least one layer
  // stationary to avoid unintended whole-cube rigid rotations.
  const maxActiveSlots = isEven ? slots - 1 : slots;
  const maxComponents = Math.min(slots >= 6 ? 4 : 3, maxActiveSlots);
  const r = Math.random();
  const targetComponents = r < 0.15
    ? 1
    : maxComponents >= 3 && r > 0.72
      ? Math.min(maxComponents, slots >= 6 && r > 0.90 ? 4 : 3)
      : 2;

  const deltas = new Array<number>(slots).fill(0);
  const used = new Array<boolean>(slots).fill(false);
  let usedCount = 0;

  for (let c = 0; c < targetComponents; c++) {
    const candidates: (readonly number[])[] = [];
    for (const m of masks) {
      let count = 0;
      let fits = true;
      for (let s = 0; s < slots; s++) {
        if (!m[s]) continue;
        if (used[s]) { fits = false; break; }
        count++;
      }
      if (fits && count > 0 && usedCount + count <= maxActiveSlots) {
        candidates.push(m);
      }
    }
    if (!candidates.length) break;
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    const turns = pickTurn();
    for (let s = 0; s < slots; s++) {
      if (!chosen[s]) continue;
      used[s] = true;
      usedCount++;
      deltas[s] = turns;
    }
  }

  let maxAbs = 0;
  for (let s = 0; s < slots; s++) {
    const a = Math.abs(deltas[s]);
    if (a > maxAbs) maxAbs = a;
  }
  return {
    axis,
    signs: deltas.map((d) => (d !== 0 ? d / maxAbs : 0)),
    viewSign: 0,
    angle: maxAbs * QUARTER,
  };
}
