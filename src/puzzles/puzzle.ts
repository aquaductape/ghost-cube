// Puzzle state: where every piece is, how it is turned, and whether the
// ghosted Y layers are sitting at their solved offset.
//
// Supports arbitrary N×N×N cubes (1×1, 2×2, 3×3, 4×4, 5×5, …) as well as
// rectangular cuboids such as 2×2×3 (where non-square axes restrict rest
// angles to 180° half-turns via `axisStep`).

import { QUARTER, mat3, sub } from '../math';
import type { Mat3, Vec3 } from '../math';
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
//   2×2×3: X/Z [-0.5, +0.5] (length 2), Y [-1, +1] (length 2)
export type LayerSigns = readonly number[];

const TOL = 1e-4;
const mod = (x: number, m: number): number => ((x % m) + m) % m;
// Snap integer (odd) and half-integer (even) grid coordinates cleanly.
const snapCoord = (v: number): number => Math.round(v * 2) / 2;

export class Puzzle {
  readonly size: number;
  readonly dims: readonly [number, number, number];
  readonly radii: readonly [number, number, number];
  readonly radius: number;
  readonly isCuboid: boolean;
  readonly is3x3: boolean;
  readonly sizeKey: string;
  readonly axisLayers: readonly [readonly number[], readonly number[], readonly number[]];
  readonly axisNonCenter: readonly [readonly number[], readonly number[], readonly number[]];
  readonly axisCuts: readonly [readonly number[], readonly number[], readonly number[]];
  readonly axisStep: readonly [number, number, number];
  readonly layers: readonly number[];
  readonly nonCenter: readonly number[];
  readonly cuts: readonly number[];
  readonly half: number;
  readonly shellHalf: readonly [number, number, number];
  readonly ghost: number;
  // Resting ghost offset angle (radians) for each non-center Y layer.
  readonly ghosts: readonly number[];
  readonly #ghostMods: readonly number[];
  // Optional shell centre shift in mechanism coordinates (0 for centred cubes).
  readonly shellOffset: Vec3;
  readonly bevelLift: number;
  readonly frame: Mat3;
  readonly pieces: Piece[];
  // Per non-center Y layer: 1 = at its ghost offset, 0 = aligned (0 for layers with 0 ghost).
  offset: number[];

  constructor(config: GhostConfig = GHOST) {
    const baseSize = config.size ?? 3;
    const dims: [number, number, number] = config.dims
      ? [config.dims[0], config.dims[1], config.dims[2]]
      : [baseSize, baseSize, baseSize];
    this.dims = dims;
    this.size = dims[1];
    this.isCuboid = dims[0] !== dims[1] || dims[1] !== dims[2];
    this.is3x3 = !this.isCuboid && this.size === 3;
    this.sizeKey = config.sizeKey ?? (this.isCuboid ? `${dims[0]}x${dims[2]}x${dims[1]}` : `${this.size}x${this.size}`);
    this.radii = [(dims[0] - 1) / 2, (dims[1] - 1) / 2, (dims[2] - 1) / 2];
    this.radius = this.radii[1];
    this.axisLayers = [
      Array.from({ length: dims[0] }, (_, i) => i - this.radii[0]),
      Array.from({ length: dims[1] }, (_, i) => i - this.radii[1]),
      Array.from({ length: dims[2] }, (_, i) => i - this.radii[2]),
    ];
    this.axisNonCenter = [
      this.axisLayers[0].filter((l) => l !== 0),
      this.axisLayers[1].filter((l) => l !== 0),
      this.axisLayers[2].filter((l) => l !== 0),
    ];
    const defaultCuts = config.cuts ?? [-config.cut, config.cut];
    this.axisCuts = config.axisCuts ?? [defaultCuts, defaultCuts, defaultCuts];
    this.axisStep = config.axisStep ? [config.axisStep[0], config.axisStep[1], config.axisStep[2]] : [1, 1, 1];
    this.layers = this.axisLayers[1];
    this.nonCenter = this.axisNonCenter[1];
    this.cuts = this.axisCuts[1];
    this.half = config.half;
    this.shellHalf = config.shellHalf
      ? [config.shellHalf[0], config.shellHalf[1], config.shellHalf[2]]
      : [config.half, config.half, config.half];
    this.ghost = config.offset;
    this.ghosts = this.nonCenter.map((layer) => (
      config.layerOffsets
        ? config.layerOffsets[layer + this.radius]
        : (Math.abs(layer) === this.radius ? config.offset : 0)
    ));
    const yStep = this.stepAngle(1);
    this.#ghostMods = this.ghosts.map((g) => mod(g, yStep));
    this.shellOffset = config.shellOffset ? [...config.shellOffset] : [0, 0, 0];
    this.bevelLift = config.chrome.raise - config.plate.raise;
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

  stepAngle(axis: number): number {
    return this.axisStep[axis] * QUARTER;
  }

  // The outer layer travels the same distance at every puzzle size.
  spreadOffset(pos: Vec3, spread: number): Vec3 {
    const [radiusX, radiusY, radiusZ] = this.radii;
    return [
      radiusX ? (pos[0] * spread) / radiusX : 0,
      radiusY ? (pos[1] * spread) / radiusY : 0,
      radiusZ ? (pos[2] * spread) / radiusZ : 0,
    ];
  }

  isOuter(layer: number, axis = 1): boolean { return Math.abs(layer) === this.radii[axis]; }

  signSlot(layer: number, axis = 1): number {
    const dim = this.dims[axis];
    const idx = layer + this.radii[axis];
    return dim % 2 === 1 && layer > 0 ? idx - 1 : idx;
  }

  // Solved ghost offset (radians) for a given Y layer (`0` for middle or non-ghosted slices).
  ghostOf(layer: number): number {
    return layer === 0 ? 0 : this.ghosts[this.signSlot(layer, 1)];
  }

  // Map a point in a piece's local aligned coordinates back into the solved shell.
  toShellPoint(piece: Piece, localPoint: Vec3): Vec3 {
    const theta = this.ghostOf(piece.home[1]);
    const mech = mat3.apply(mat3.rotation([0, 1, 0], theta), localPoint);
    return mat3.apply(this.frame, sub(mech, this.shellOffset));
  }

  zeroSigns(axis = 1): number[] {
    return new Array(this.axisNonCenter[axis].length).fill(0);
  }

  // Signs for turning a single slice `layer` (middle slice 0 moves all non-center layers by -1).
  sliceSigns(layer: number, axis = 1): number[] {
    if (layer === 0) return new Array(this.axisNonCenter[axis].length).fill(-1);
    const out = this.zeroSigns(axis);
    out[this.signSlot(layer, axis)] = 1;
    return out;
  }

  // Signs affecting only the outermost two layers [-radius, +radius].
  outerSigns(bottom: number, top: number, axis = 1): number[] {
    const out = this.zeroSigns(axis);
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
    const s = this.signSlot(layer, 1);
    return this.offset[s] * this.ghosts[s];
  }

  // A layer can rest on a step turn (90° or 180° per `axisStep`), or (Y layers
  // with a ghost offset) a step turn plus that layer's offset.
  isRest(axis: number, angle: number, layer?: number): boolean {
    const step = this.stepAngle(axis);
    const m = mod(angle, step);
    if (m < TOL || step - m < TOL) return true;
    if (axis !== 1) return false;
    if (layer === undefined) return Math.abs(m - this.#ghostMods[0]) < TOL;
    if (layer === 0) return false;
    const s = this.signSlot(layer, 1);
    return Math.abs(this.ghosts[s]) > TOL && Math.abs(m - this.#ghostMods[s]) < TOL;
  }

  // Given a twist that moves the non-center layers by signs[slot] · u, find
  // the u nearest to `raw` that leaves every moved layer at rest.
  nearestRest(axis: number, signs: LayerSigns, raw: number): number {
    const step = this.stepAngle(axis);
    const nonCenter = this.axisNonCenter[axis];
    const moved = nonCenter.filter((layer) => signs[this.signSlot(layer, axis)]);
    if (!moved.length) return Math.round(raw / step) * step;
    // Prefer a layer with no ghost offset if present (keeps middle-slice turns aligned).
    const lead = moved.find((layer) => axis !== 1 || Math.abs(this.ghostOf(layer)) < TOL) ?? moved[0];
    const leadSlot = this.signSlot(lead, axis);
    const leadHasGhost = axis === 1 && Math.abs(this.ghosts[leadSlot]) > TOL;
    const shifts = leadHasGhost ? [0, this.#ghostMods[leadSlot]] : [0];
    let best = 0, bestDistance = Infinity;
    const s = signs[leadSlot];
    for (let k = -12; k <= 12; k++) for (const shift of shifts) {
      const u = (k * step + shift - this.baseAngle(axis, lead)) / s;
      const ok = moved.every((layer) =>
        this.isRest(axis, this.baseAngle(axis, layer) + signs[this.signSlot(layer, axis)] * u, layer));
      if (ok && Math.abs(u - raw) < bestDistance) { best = u; bestDistance = Math.abs(u - raw); }
    }
    return best;
  }

  // Apply finished turns of all non-center layers, in radians.
  commit(axis: number, deltas: LayerSigns): void {
    const step = this.stepAngle(axis);
    for (const layer of this.axisNonCenter[axis]) {
      const s = this.signSlot(layer, axis);
      const delta = deltas[s];
      if (!delta) continue;
      const g = axis === 1 ? this.ghosts[s] : 0;
      const hasGhost = axis === 1 && Math.abs(g) > TOL;
      const angle = this.baseAngle(axis, layer) + delta;
      const ghosted = hasGhost && Math.abs(mod(angle, step) - this.#ghostMods[s]) < TOL;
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

  // Solved means the target cube/cuboid: every piece home and untwisted, every
  // ghosted layer at its solved offset. When there is no fixed [0, 0, 0] core
  // centre (even cubes and even-axis cuboids), any rigid symmetry preserving
  // the ghosted Y axis (or any rigid 3D rotation when no layer is ghosted, as
  // on 2×2×1 / 4×4×1 flat cuboids) preserves the exact solved shape.
  isSolved(): boolean {
    if (!this.offset.every((o, i) => o === 1 || Math.abs(this.ghosts[i]) < TOL)) return false;
    const hasFixedCenter = this.dims[0] % 2 === 1 && this.dims[1] % 2 === 1 && this.dims[2] % 2 === 1;
    if (!hasFixedCenter && this.pieces.length) {
      const ref = this.pieces[0].rot;
      const anyGhost = this.ghosts.some((g) => Math.abs(g) > TOL);
      // When any layer carries a ghost offset, only pure Y rotations keep each
      // Y layer at its solved offset (column/row 1 = [0, 1, 0]).
      if (anyGhost && ref[4] !== 1) return false;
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
