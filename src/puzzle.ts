// Puzzle state: where every piece is, how it is turned, and whether the two
// outer Y layers are sitting at the "ghost" offset.
//
// The core never moves. A middle-slice turn is stored as the two outer layers
// turning the other way (the view makes up the difference), so the six centre
// pieces stay put and "solved" has exactly one representation.

import { QUARTER, mat3, sub } from './math';
import type { Mat3, Vec3 } from './math';
import { GHOST, mechanismFrame, buildPieces } from './geometry';
import type { GhostConfig, PieceShape } from './geometry';

export interface Piece extends PieceShape {
  pos: Vec3;   // the cell it occupies now
  rot: Mat3;   // how it has been turned from home, in quarter turns
}

// A value for each outer layer of a 3×3 axis: [bottom, top].
export type Pair = readonly [number, number];
// General per-layer signs for all non-center layers of an axis:
//   3×3: [-1, +1]  (length 2)
//   4×4: [-1.5, -0.5, +0.5, +1.5]  (length 4)
//   5×5: [-2, -1, +1, +2]  (length 4)
export type LayerSigns = readonly number[];

const TOL = 1e-4;
const mod = (x: number, m: number): number => ((x % m) + m) % m;
// Snap integer (3×3, 5×5) and half-integer (4×4) grid coordinates cleanly.
const snapCoord = (v: number): number => Math.round(v * 2) / 2;

export class Puzzle {
  readonly size: number;
  readonly radius: number;
  readonly layers: readonly number[];
  readonly nonCenter: readonly number[];
  readonly cuts: readonly number[];
  readonly half: number;
  readonly ghost: number;
  // Resting ghost offset angle (radians) for each non-center Y layer.
  readonly ghosts: readonly number[];
  readonly #ghostMods: readonly number[];
  // Optional shell centre shift in mechanism coordinates (0 for centred cubes).
  readonly shellOffset: Vec3;
  readonly frame: Mat3;
  readonly pieces: Piece[];
  // Per non-center Y layer: 1 = at its ghost offset, 0 = aligned (0 for layers with 0 ghost).
  offset: number[];

  constructor(config: GhostConfig = GHOST) {
    this.size = config.size ?? 3;
    this.radius = (this.size - 1) / 2;
    this.layers = Array.from({ length: this.size }, (_, i) => i - this.radius);
    this.nonCenter = this.layers.filter((layer) => layer !== 0);
    this.cuts = config.cuts ?? [-config.cut, config.cut];
    this.half = config.half;
    this.ghost = config.offset;
    this.ghosts = this.nonCenter.map((layer) => (
      config.layerOffsets
        ? config.layerOffsets[layer + this.radius]
        : (Math.abs(layer) === this.radius ? config.offset : 0)
    ));
    this.#ghostMods = this.ghosts.map((g) => mod(g, QUARTER));
    this.shellOffset = config.shellOffset ? [...config.shellOffset] : [0, 0, 0];
    this.offset = this.ghosts.map((g) => (Math.abs(g) > TOL ? 1 : 0));
    this.frame = mechanismFrame(config);
    this.pieces = buildPieces(this.frame, config).map((shape) => ({ ...shape, pos: shape.home, rot: mat3.identity() }));
  }

  reset(): void {
    for (const piece of this.pieces) {
      piece.pos = piece.home;
      piece.rot = mat3.identity();
    }
    this.offset = this.ghosts.map((g) => (Math.abs(g) > TOL ? 1 : 0));
  }

  isOuter(layer: number): boolean { return Math.abs(layer) === this.radius; }

  signSlot(layer: number): number {
    const idx = layer + this.radius;
    return this.size % 2 === 1 && layer > 0 ? idx - 1 : idx;
  }

  // Solved ghost offset (radians) for a given Y layer (`0` for middle or non-ghosted slices).
  ghostOf(layer: number): number {
    return layer === 0 ? 0 : this.ghosts[this.signSlot(layer)];
  }

  // Map a point in a piece's local aligned coordinates back into the solved shell [-half, half]³.
  toShellPoint(piece: Piece, localPoint: Vec3): Vec3 {
    const theta = this.ghostOf(piece.home[1]);
    const mech = mat3.apply(mat3.rotation([0, 1, 0], theta), localPoint);
    return mat3.apply(this.frame, sub(mech, this.shellOffset));
  }

  zeroSigns(): number[] {
    return new Array(this.nonCenter.length).fill(0);
  }

  // Signs for turning a single slice `layer` (middle slice 0 moves all non-center layers by -1).
  sliceSigns(layer: number): number[] {
    if (layer === 0) return new Array(this.nonCenter.length).fill(-1);
    const out = this.zeroSigns();
    out[this.signSlot(layer)] = 1;
    return out;
  }

  // Signs affecting only the outermost two layers [-radius, +radius].
  outerSigns(bottom: number, top: number): number[] {
    const out = this.zeroSigns();
    out[0] = bottom;
    out[out.length - 1] = top;
    return out;
  }

  get aligned(): boolean {
    return this.offset.every((o, i) => !o || Math.abs(this.ghosts[i]) < TOL);
  }

  // Layers of the X and Z axes can only turn while everything is aligned.
  canTurn(axis: number): boolean { return axis === 1 || this.aligned; }

  // Resting angle of a layer about its axis, before any twist in progress.
  baseAngle(axis: number, layer: number): number {
    if (axis !== 1 || layer === 0) return 0;
    const s = this.signSlot(layer);
    return this.offset[s] * this.ghosts[s];
  }

  // A layer can rest on a quarter turn, or (Y layers with a ghost offset) a quarter turn plus that layer's offset.
  isRest(axis: number, angle: number, layer?: number): boolean {
    const m = mod(angle, QUARTER);
    if (m < TOL || QUARTER - m < TOL) return true;
    if (axis !== 1) return false;
    if (layer === undefined) return Math.abs(m - this.#ghostMods[0]) < TOL;
    if (layer === 0) return false;
    const s = this.signSlot(layer);
    return Math.abs(this.ghosts[s]) > TOL && Math.abs(m - this.#ghostMods[s]) < TOL;
  }

  // Given a twist that moves the non-center layers by signs[slot] · u, find
  // the u nearest to `raw` that leaves every moved layer at rest.
  nearestRest(axis: number, signs: LayerSigns, raw: number): number {
    const moved = this.nonCenter.filter((layer) => signs[this.signSlot(layer)]);
    if (!moved.length) return Math.round(raw / QUARTER) * QUARTER;
    // Prefer a layer with no ghost offset if present (keeps middle-slice turns aligned).
    const lead = moved.find((layer) => Math.abs(this.ghostOf(layer)) < TOL) ?? moved[0];
    const leadSlot = this.signSlot(lead);
    const leadHasGhost = axis === 1 && Math.abs(this.ghosts[leadSlot]) > TOL;
    const shifts = leadHasGhost ? [0, this.#ghostMods[leadSlot]] : [0];
    let best = 0, bestDistance = Infinity;
    const s = signs[leadSlot];
    for (let k = -12; k <= 12; k++) for (const shift of shifts) {
      const u = (k * QUARTER + shift - this.baseAngle(axis, lead)) / s;
      const ok = moved.every((layer) =>
        this.isRest(axis, this.baseAngle(axis, layer) + signs[this.signSlot(layer)] * u, layer));
      if (ok && Math.abs(u - raw) < bestDistance) { best = u; bestDistance = Math.abs(u - raw); }
    }
    return best;
  }

  // Apply finished turns of all non-center layers, in radians.
  commit(axis: number, deltas: LayerSigns): void {
    for (const layer of this.nonCenter) {
      const s = this.signSlot(layer);
      const delta = deltas[s];
      if (!delta) continue;
      const g = this.ghosts[s];
      const hasGhost = axis === 1 && Math.abs(g) > TOL;
      const angle = this.baseAngle(axis, layer) + delta;
      const ghosted = hasGhost && Math.abs(mod(angle, QUARTER) - this.#ghostMods[s]) < TOL;
      const turns = Math.round((angle - (ghosted ? g : 0)) / QUARTER);
      if (hasGhost) this.offset[s] = ghosted ? 1 : 0;
      if (mod(turns, 4)) this.#quarterTurn(axis, layer, turns);
    }
  }

  #quarterTurn(axis: number, layer: number, turns: number): void {
    const q = mat3.quarter(axis, turns);
    for (const piece of this.pieces) {
      if (piece.pos[axis] !== layer) continue;
      const [x, y, z] = mat3.apply(q, piece.pos);
      piece.pos = [snapCoord(x), snapCoord(y), snapCoord(z)];
      piece.rot = mat3.mul(q, piece.rot).map(Math.round);
    }
  }

  // Solved means a cube: every piece home and untwisted, every ghosted layer at its solved offset.
  // On even-order puzzles (4×4, no fixed core centres), any pure quarter-turn rotation about the
  // ghost Y axis also preserves the exact solved cube shape.
  isSolved(): boolean {
    if (!this.offset.every((o, i) => o === 1 || Math.abs(this.ghosts[i]) < TOL)) return false;
    if (this.size % 2 === 0 && this.pieces.length) {
      const ref = this.pieces[0].rot;
      // Must be a pure rotation about the mechanism Y axis (column/row 1 = [0, 1, 0]).
      if (ref[4] !== 1) return false;
      return this.pieces.every((p) => {
        if (!p.rot.every((v, i) => v === ref[i])) return false;
        const [x, y, z] = mat3.apply(ref, p.home);
        return p.pos[0] === snapCoord(x) && p.pos[1] === snapCoord(y) && p.pos[2] === snapCoord(z);
      });
    }
    return this.pieces.every((p) =>
      p.pos.every((v, i) => v === p.home[i]) && p.rot.every((v, i) => v === (i % 4 ? 0 : 1)));
  }
}
