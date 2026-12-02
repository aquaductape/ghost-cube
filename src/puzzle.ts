// Puzzle state: where every piece is, how it is turned, and whether the two
// outer Y layers are sitting at the "ghost" offset.
//
// The core never moves. A middle-slice turn is stored as the two outer layers
// turning the other way (the view makes up the difference), so the six centre
// pieces stay put and "solved" has exactly one representation.

import { QUARTER, mat3 } from './math';
import type { Mat3, Vec3 } from './math';
import { GHOST, mechanismFrame, buildPieces } from './geometry';
import type { GhostConfig, PieceShape } from './geometry';

export interface Piece extends PieceShape {
  pos: Vec3;   // the cell it occupies now
  rot: Mat3;   // how it has been turned from home, in quarter turns
}

// A value for each outer layer of an axis: [bottom, top].
export type Pair = readonly [number, number];

const TOL = 1e-4;
const mod = (x: number, m: number): number => ((x % m) + m) % m;
const slot = (layer: number): 0 | 1 => (layer < 0 ? 0 : 1);

export class Puzzle {
  readonly ghost: number;
  readonly frame: Mat3;
  readonly pieces: Piece[];
  // Per outer Y layer: 1 = at the ghost offset, 0 = aligned.
  offset: [number, number] = [1, 1];

  constructor(config: GhostConfig = GHOST) {
    this.ghost = config.offset;
    this.frame = mechanismFrame(config);
    this.pieces = buildPieces(this.frame, config).map((shape) => ({ ...shape, pos: shape.home, rot: mat3.identity() }));
  }

  reset(): void {
    for (const piece of this.pieces) {
      piece.pos = piece.home;
      piece.rot = mat3.identity();
    }
    this.offset = [1, 1];
  }

  get aligned(): boolean { return !this.offset[0] && !this.offset[1]; }

  // Layers of the X and Z axes can only turn while everything is aligned.
  canTurn(axis: number): boolean { return axis === 1 || this.aligned; }

  // Resting angle of a layer about its axis, before any twist in progress.
  baseAngle(axis: number, layer: number): number {
    return axis === 1 && layer ? this.offset[slot(layer)] * this.ghost : 0;
  }

  // A layer can rest on a quarter turn, or (Y only) a quarter turn plus the offset.
  isRest(axis: number, angle: number): boolean {
    const m = mod(angle, QUARTER);
    if (m < TOL || QUARTER - m < TOL) return true;
    return axis === 1 && Math.abs(m - this.ghost) < TOL;
  }

  // Given a twist that moves the [bottom, top] layers by signs[i] · u, find
  // the u nearest to `raw` that leaves every moved layer at rest.
  nearestRest(axis: number, signs: Pair, raw: number): number {
    const moved = [-1, 1].filter((layer) => signs[slot(layer)]);
    if (!moved.length) return Math.round(raw / QUARTER) * QUARTER;
    const shifts = axis === 1 ? [0, this.ghost] : [0];
    let best = 0, bestDistance = Infinity;
    const lead = moved[0], s = signs[slot(lead)];
    for (let k = -12; k <= 12; k++) for (const shift of shifts) {
      const u = (k * QUARTER + shift - this.baseAngle(axis, lead)) / s;
      const ok = moved.every((layer) =>
        this.isRest(axis, this.baseAngle(axis, layer) + signs[slot(layer)] * u));
      if (ok && Math.abs(u - raw) < bestDistance) { best = u; bestDistance = Math.abs(u - raw); }
    }
    return best;
  }

  // Apply finished turns of the [bottom, top] layers, in radians.
  commit(axis: number, deltas: Pair): void {
    for (const layer of [-1, 1]) {
      const delta = deltas[slot(layer)];
      if (!delta) continue;
      const angle = this.baseAngle(axis, layer) + delta;
      const ghosted = axis === 1 && Math.abs(mod(angle, QUARTER) - this.ghost) < TOL;
      const turns = Math.round((angle - (ghosted ? this.ghost : 0)) / QUARTER);
      if (axis === 1) this.offset[slot(layer)] = ghosted ? 1 : 0;
      if (mod(turns, 4)) this.#quarterTurn(axis, layer, turns);
    }
  }

  #quarterTurn(axis: number, layer: number, turns: number): void {
    const q = mat3.quarter(axis, turns);
    for (const piece of this.pieces) {
      if (piece.pos[axis] !== layer) continue;
      const [x, y, z] = mat3.apply(q, piece.pos);
      piece.pos = [Math.round(x), Math.round(y), Math.round(z)];
      piece.rot = mat3.mul(q, piece.rot).map(Math.round);
    }
  }

  // Solved means a cube: every piece home and untwisted, outer layers offset.
  isSolved(): boolean {
    return this.offset[0] === 1 && this.offset[1] === 1 && this.pieces.every((p) =>
      p.pos.every((v, i) => v === p.home[i]) && p.rot.every((v, i) => v === (i % 4 ? 0 : 1)));
  }
}
