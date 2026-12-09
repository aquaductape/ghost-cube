// Which of the pieces' inner faces are out of sight.
//
// A piece's inner faces are where it was cut from its neighbours. While the
// pieces sit together most of them are pressed against a neighbour and cannot
// be seen, and they are well over a third of what there is to draw when the
// whole puzzle turns. This works out which they are, so that the renderer can
// leave them out.
//
// An inner face lies on one of the six cutting planes, and is covered when
// what lies against it on the far side of that plane takes in all of it. A
// piece is convex, so a piece that has all of a face against it hides that
// face from wherever it is looked at; and the renderer paints the far side of
// every cut before the near side, so whatever hides a face is painted after
// it. What does the hiding may itself have faces left out, but only ones
// hidden in turn by something painted later still.
//
// This holds for the pieces as they sit in the mechanism: not spread apart,
// and all of them drawn. The renderer asks only then.

import { mat3 } from '../math';
import type { Mat3, Vec3 } from '../math';
import type { Puzzle } from './puzzle';

const TOLERANCE = 1e-7;   // how much of a face, in square cubies, may go uncovered and it still count as covered

// A convex outline in a cutting plane: its corners anticlockwise as
// [u, v, u, v, ...], u and v being the two axes after the plane's own, and
// its middle and how far from there its corners reach.
interface Shape {
  outline: readonly number[];
  u: number;
  v: number;
  reach: number;
}

// An inner face as it lies now: on cutting plane `planeIdx` (0 .. size - 2)
// square to `axis`, at coordinate `planeCoord`, facing `out` (1 or -1) along
// that axis.
interface Cut extends Shape {
  piece: number;
  face: number;
  axis: number;
  planeIdx: number;
  planeCoord: number;
  out: number;
  area: number;
  layer: number;      // which layer of its own axis its piece is in
  core: boolean;      // whether what it faces is the hollow core, which is not a piece
  // Covered by the piece in the next cell, which is beside it for good so
  // long as the layers that turn are not those of its own axis...
  flush: boolean;
  // ...and when they are, every face that can come against it: those of the
  // next layer on its plane.
  over: Cut[];
  // Whether those took it all in when last asked, and what was asked: how
  // far that layer was turned against its own, and whether the core counted.
  fits: boolean;
  turn: number;
  cored: boolean;
}

function shape(outline: readonly number[]): Shape {
  let u = 0, v = 0, reach = 0;
  for (let i = 0; i < outline.length; i += 2) {
    u += outline[i] * 2 / outline.length;
    v += outline[i + 1] * 2 / outline.length;
  }
  for (let i = 0; i < outline.length; i += 2) reach = Math.max(reach, Math.hypot(outline[i] - u, outline[i + 1] - v));
  return { outline, u, v, reach };
}

// The area of the first `size` numbers of an outline, positive if anticlockwise.
function areaOf(outline: readonly number[], size = outline.length): number {
  let twice = 0;
  for (let i = 0; i < size; i += 2) {
    const j = i + 2 < size ? i + 2 : 0;
    twice += outline[i] * outline[j + 1] - outline[j] * outline[i + 1];
  }
  return twice / 2;
}

// Room to cut outlines down in.
const SPARE: [number[], number[]] = [[], []];

// The area of the part of one shape that lies within another, the second
// turned about the middle by the angle whose cosine and sine are given.
function shared(subject: Shape, cover: Shape, cos: number, sin: number): number {
  // Too far apart to touch?
  const du = cover.u * cos - cover.v * sin - subject.u, dv = cover.u * sin + cover.v * cos - subject.v;
  const reach = subject.reach + cover.reach;
  if (du * du + dv * dv >= reach * reach) return 0;

  // Cut the first down to what is to the left of each edge of the second.
  const edges = cover.outline;
  let part = subject.outline, size = part.length, spare = 0;
  for (let i = 0, n = edges.length; i < n && size; i += 2) {
    const j = i + 2 < n ? i + 2 : 0;
    const ax = edges[i] * cos - edges[i + 1] * sin, ay = edges[i] * sin + edges[i + 1] * cos;
    const ex = edges[j] * cos - edges[j + 1] * sin - ax, ey = edges[j] * sin + edges[j + 1] * cos - ay;
    const kept = SPARE[spare];
    let count = 0;
    let px = part[size - 2], py = part[size - 1];
    let p = ex * (py - ay) - ey * (px - ax);
    for (let k = 0; k < size; k += 2) {
      const qx = part[k], qy = part[k + 1];
      const q = ex * (qy - ay) - ey * (qx - ax);
      if ((p > 0 && q < 0) || (p < 0 && q > 0)) {
        const t = p / (p - q);
        kept[count++] = px + (qx - px) * t;
        kept[count++] = py + (qy - py) * t;
      }
      if (q >= 0) {
        kept[count++] = qx;
        kept[count++] = qy;
      }
      px = qx; py = qy; p = q;
    }
    part = kept;
    size = count;
    spare = 1 - spare;
  }
  return areaOf(part, size);
}

export class Covered {
  readonly #puzzle: Puzzle;
  readonly #hasCore: boolean;
  // The inner faces of each piece, by their place in its list of faces.
  readonly #inner: number[][];
  // How the pieces were turned when the cuts were last worked out.
  readonly #turned: (Mat3 | null)[];
  #cuts: Cut[] = [];
  // Per-axis rectangular end of the hollow core, and its area...
  readonly #ends: readonly Shape[];
  readonly #endAreas: readonly number[];
  // ...the faces that can lie over each end of it: by axis, then below and above...
  #caps: Cut[][][] = [];
  // ...and whether the pieces round its four sides, about each axis, wall it in.
  #walled = [false, false, false];
  // The answer last given, and what it was the answer to.
  readonly #hidden: Int32Array;
  #axis = -1;
  #angles: number[];
  #level = -1;

  constructor(puzzle: Puzzle) {
    const hasCore = puzzle.dims[0] > 2 && puzzle.dims[1] > 2 && puzzle.dims[2] > 2;
    this.#puzzle = puzzle;
    this.#hasCore = hasCore;
    this.#inner = puzzle.pieces.map((piece) => piece.faces.flatMap((face, f) => (face.shell < 0 ? [f] : [])));
    this.#turned = puzzle.pieces.map(() => null);
    const bounds = [0, 1, 2].map((a): [number, number] => {
      if (!hasCore) return [0, 0];
      const cuts = puzzle.axisCuts[a];
      return [cuts[0] ?? 0, cuts[cuts.length - 1] ?? 0];
    });
    this.#ends = [0, 1, 2].map((axis) => {
      const [u0, u1] = bounds[(axis + 1) % 3];
      const [v0, v1] = bounds[(axis + 2) % 3];
      return shape([u0, v0, u1, v0, u1, v1, u0, v1]);
    });
    this.#endAreas = [0, 1, 2].map((axis) => {
      const [u0, u1] = bounds[(axis + 1) % 3];
      const [v0, v1] = bounds[(axis + 2) % 3];
      return (u1 - u0) * (v1 - v0);
    });
    this.#hidden = new Int32Array(puzzle.pieces.length);
    this.#angles = [];
  }

  // For each piece, which of its faces are covered: bit f is set for face f.
  // The layers of `axis` are turned by `angles` (length = puzzle.dims[axis]), and
  // `eye` is where it is all seen from, in the mechanism's own coordinates.
  find(axis: number, angles: readonly number[], eye: Vec3): Int32Array {
    const { pieces, axisCuts, radii, dims } = this.#puzzle;
    const cuts = axisCuts[axis];
    const radius = radii[axis];
    const size = dims[axis];
    if (pieces.some((piece, p) => piece.rot !== this.#turned[p])) this.#survey();
    // Which slab of `cuts` `eye[axis]` sits in (0 .. size - 1), which decides
    // which faces on those cuts can be seen at all.
    let level = 0;
    while (level < cuts.length && eye[axis] > cuts[level]) level++;
    if (axis === this.#axis && level === this.#level && angles.length === this.#angles.length && angles.every((angle, i) => angle === this.#angles[i])) {
      return this.#hidden;
    }
    this.#axis = axis;
    this.#level = level;
    this.#angles = [...angles];

    // The hollow core is not drawn, but it hides what lies behind it whenever
    // its four side walls are intact (every inner slice of `axis` turns
    // together) and any end facing the eye is covered by that outer layer.
    const axisEnd = this.#ends[axis];
    const axisEndArea = this.#endAreas[axis];
    const innerAngle = angles[1] ?? 0;
    let sealed = this.#hasCore && this.#walled[axis];
    if (sealed && size > 3) {
      for (let i = 2; i < size - 1; i++) {
        if (Math.abs(angles[i] - innerAngle) > 1e-7) { sealed = false; break; }
      }
    }
    const endSide = level === 0 ? -1 : level === size - 1 ? 1 : 0;
    if (sealed && endSide) {
      const outerIdx = endSide < 0 ? 0 : size - 1;
      const turn = angles[outerIdx] - innerAngle, cos = Math.cos(turn), sin = Math.sin(turn);
      let found = 0;
      for (const cover of this.#caps[axis][endSide < 0 ? 0 : 1]) found += shared(axisEnd, cover, cos, sin);
      sealed = found >= axisEndArea - TOLERANCE;
    }

    const lastPlane = size - 2;
    this.#hidden.fill(0);
    for (const face of this.#cuts) {
      let covered: boolean;
      if (face.axis !== axis) {
        covered = face.core ? sealed : face.flush;
      } else {
        // It can only be seen from beyond its plane. If it is, it is covered
        // by the layer on that side: by the pieces of it, and where that
        // boundary borders the hollow core, by the core itself if sealed.
        if ((eye[axis] - face.planeCoord) * face.out <= 0) continue;
        const to = face.layer + face.out;
        const turn = angles[to + radius] - angles[face.layer + radius];
        const cored = (face.planeIdx === 0 || face.planeIdx === lastPlane) && Math.abs(to) < radius && sealed;
        if (turn !== face.turn || cored !== face.cored) {
          const cos = Math.cos(turn), sin = Math.sin(turn);
          let found = cored ? shared(face, axisEnd, cos, sin) : 0;
          for (const cover of face.over) found += shared(face, cover, cos, sin);
          face.fits = found >= face.area - TOLERANCE;
          face.turn = turn;
          face.cored = cored;
        }
        covered = face.fits;
      }
      if (covered) this.#hidden[face.piece] |= 1 << face.face;
    }
    return this.#hidden;
  }

  // Work out where every inner face lies, the pieces having moved.
  #survey(): void {
    const { pieces, axisCuts, radii, dims } = this.#puzzle;
    const at = new Map<string, Cut>();
    this.#cuts = pieces.flatMap((piece, p) => {
      this.#turned[p] = piece.rot;
      return this.#inner[p].map((f): Cut => {
        const face = piece.faces[f];
        const normal = mat3.apply(piece.rot, face.normal);
        const axis = normal.findIndex((n) => Math.abs(n) > 0.5), out = Math.sign(normal[axis]);
        const corners = face.verts.map((v) => mat3.apply(piece.rot, v));
        const outline = corners.flatMap((v) => [v[(axis + 1) % 3], v[(axis + 2) % 3]]);
        // Anticlockwise, whichever way it faces.
        if (areaOf(outline) < 0) {
          for (let i = 0, j = outline.length - 2; i < j; i += 2, j -= 2) {
            [outline[i], outline[i + 1], outline[j], outline[j + 1]] = [outline[j], outline[j + 1], outline[i], outline[i + 1]];
          }
        }
        const layer = piece.pos[axis];
        const planeIdx = Math.min(layer, layer + out) + radii[axis];
        const planeCoord = axisCuts[axis][planeIdx];
        const made: Cut = {
          ...shape(outline), piece: p, face: f, axis, planeIdx, planeCoord, out, area: areaOf(outline),
          layer, core: false, flush: false, over: [], fits: false, turn: NaN, cored: false,
        };
        at.set(`${piece.pos} ${axis} ${out}`, made);
        return made;
      });
    });
    for (const face of this.#cuts) {
      const cell = pieces[face.piece].pos.map((c, i) => (i === face.axis ? c + face.out : c));
      const beside = at.get(`${cell} ${face.axis} ${-face.out}`);
      face.core = this.#hasCore && cell.every((c, i) => Math.abs(c) < radii[i]);
      face.flush = !!beside && shared(face, beside, 1, 0) >= face.area - TOLERANCE;
      face.over = this.#cuts.filter((other) =>
        other.axis === face.axis && other.planeIdx === face.planeIdx && other.out === -face.out);
    }
    this.#caps = [0, 1, 2].map((axis) => {
      const lastPlane = dims[axis] - 2;
      return [0, lastPlane].map((planeIdx, sideIdx) => {
        const end = sideIdx === 0 ? -1 : 1;
        return this.#cuts.filter((face) => face.axis === axis && face.planeIdx === planeIdx && face.out === -end);
      });
    });
    // Each of the 4 side walls around `axis` must be fully covered by the faces
    // looking inward onto that wall (1 center on 3×3, 9 inner centers on 5×5).
    this.#walled = [0, 1, 2].map((axis) => {
      if (!this.#hasCore) return false;
      for (const wallAxis of [0, 1, 2]) {
        if (wallAxis === axis) continue;
        const lastPlane = dims[wallAxis] - 2;
        const wallEnd = this.#ends[wallAxis];
        const wallArea = this.#endAreas[wallAxis];
        for (const planeIdx of [0, lastPlane]) {
          let covered = 0;
          for (const face of this.#cuts) {
            if (face.core && face.axis === wallAxis && face.planeIdx === planeIdx) {
              covered += shared(wallEnd, face, 1, 0);
            }
          }
          if (covered < wallArea - TOLERANCE) return false;
        }
      }
      return true;
    });
    this.#axis = -1;
  }
}
