// Ghost Cube geometry.
//
// The Ghost Cube is an ordinary, centred 3×3×3 mechanism inside a cube-shaped
// shell, but the mechanism is not square to the shell and the shell was carved
// while the outer layers of one axis were part-way through a turn:
//
//   1. rotate the mechanism about 45° about one shell axis (that alone is a
//      Fisher cube),
//   2. lean it about 30° over the face diagonal that step 1 produced,
//   3. turn the two outer layers of the mechanism's Y axis by about 28°,
//   4. cut the cube.
//
// No specification is published, so the numbers below were fitted to the real
// thing: sticker outlines traced from a photograph of a solved Meffert's
// Ghost Cube were mapped back onto its faces and the mechanism solved for by
// least squares. The fit reproduces every measured cut to within about 2% of
// the cube's width and a degree and a half of angle.
//
// Each of the 26 pieces is therefore a convex polyhedron: its cell of the
// 3×3×3 grid intersected with the shell as that piece sees it when solved.

import { AXES, DEG, add, sub, scale, dot, cross, length, normalize, clamp, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';

// A mark printed on a sticker: either a picture or a line of text.
export type DecalArt =
  | { image: string; width: number; height: number }
  | { text: string; style: string; size: number };

export type DecalSpec = DecalArt & {
  at: Vec2;       // the spot on the shell's +Y face, looking straight at it: [x, -z]
  turn: number;   // the direction the mark reads, in degrees anticlockwise
};

// A decal pinned to a sticker, in its piece's own coordinates.
export type Decal = DecalArt & { origin: Vec3; across: Vec3; down: Vec3 };

export interface GhostConfig {
  half: number;     // the shell spans [-half, half]³, one unit per cubie
  cut: number;      // cutting planes sit ±cut from the centre
  tilt: number;
  lean: number;
  spin: number;     // a small turn of the whole mechanism about its own Y axis
  offset: number;   // how far the outer Y layers sit from aligned when solved
  raise: number;    // how far each sticker stands proud of the plastic
  // The plastic itself: each outer face is a plate standing `raise` proud of
  // the grooves that run between pieces. `groove` is half a groove's width.
  plate: { raise: number; groove: number; radius: number };
  // Plated all over instead: each face stands `raise` proud and slopes away
  // at 45° to the piece's edges, where it meets its neighbour's bevel.
  chrome: { raise: number };
  decals: DecalSpec[];
  // Sticker margins: from a cut, from a shell edge, and corner rounding.
  // Faces with an inradius under `roomy` get tighter margins; stickers that
  // would still be smaller than `smallest` (an area) are left off.
  inset: { cut: number; edge: number; radius: number; roomy: number; smallest: number };
}

export const GHOST: GhostConfig = {
  half: 1.5,
  cut: 0.5,
  tilt: 46 * DEG,
  lean: 31 * DEG,
  spin: 3 * DEG,
  offset: 28 * DEG,
  raise: 0.02,
  plate: { raise: 0.022, groove: 0.024, radius: 0.012 },
  chrome: { raise: 0.05 },
  // The marks on two stickers of the +Y face, which the default view shows
  // as the front. Sizes are in cubies; use
  // `text`, `style` and `size` instead of `image` for a plain-text mark.
  decals: [
    { image: new URL('../assets/mefferts.svg', import.meta.url).href, at: [-0.40, 0.43], turn: 25, width: 0.58, height: 0.644 },
    { image: new URL('../assets/adam.svg', import.meta.url).href, at: [-0.12, -0.62], turn: 25, width: 0.88, height: 0.335 },
  ],
  inset: { cut: 0.12, edge: 0.085, radius: 0.035, roomy: 0.22, smallest: 0.004 },
};

// One flat face of a solid while it is being cut. `shell` is the index of the
// shell face it came from (+x, -x, +y, -y, +z, -z), or -1 for a cut.
interface Facet {
  verts: Vec3[];
  normal: Vec3;
  shell: number;
}

// A thin raised slab: its outline where it sits, and the same outline lifted
// to its top surface. Plastic plates and the stickers on them are both tiles.
export interface Tile {
  base: Vec3[];
  top: Vec3[];
}

// One sloping side of a bevelled face.
export interface Bevel {
  quad: Vec3[];   // along the piece's edge, then back along the top's edge
  normal: Vec3;
}

// A face as a plated piece wears it: a flat top standing proud of the piece,
// with a bevel sloping away from each of its edges.
export interface Bevelled {
  top: Vec3[];
  bevels: Bevel[];
}

export interface Face extends Facet {
  plate: Tile | null;          // the plastic surface, set in from the grooves around it
  sticker: Tile | null;        // sits on the plate
  bevelled: Bevelled;          // the same face for a finish that is plated, not stickered
  decal: Decal | null;
}

export type PieceType = 'center' | 'edge' | 'corner';

export interface PieceShape {
  home: Vec3;   // its cell of the grid when solved, each coordinate -1, 0 or 1
  type: PieceType;
  faces: Face[];
}

const EPS = 1e-7;
const TYPES: readonly PieceType[] = ['center', 'edge', 'corner'];

// Orientation of the mechanism's core (its middle layers) in shell space.
// Columns are the mechanism's X, Y and Z axes.
export function mechanismFrame({ tilt, lean, spin, offset }: GhostConfig = GHOST): Mat3 {
  const outer = mat3.mul(mat3.rotation([1, 1, 0], lean), mat3.rotation([0, 0, 1], tilt));
  return mat3.mul(outer, mat3.rotation([0, 1, 0], spin - offset));
}

// Newell's method: a normal whose length is twice the polygon's area.
function newell(verts: readonly Vec3[]): Vec3 {
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i], b = verts[(i + 1) % verts.length];
    x += (a[1] - b[1]) * (a[2] + b[2]);
    y += (a[2] - b[2]) * (a[0] + b[0]);
    z += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return [x, y, z];
}

const near = (a: Vec3, b: Vec3): boolean => length(sub(a, b)) < 1e-6;

// Keep the part of a convex polygon where n·p ≤ k (Sutherland–Hodgman).
export function clipPolygon(verts: readonly Vec3[], n: Vec3, k: number): Vec3[] {
  const out: Vec3[] = [];
  const push = (p: Vec3) => { if (!out.length || !near(out[out.length - 1], p)) out.push(p); };
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i], b = verts[(i + 1) % verts.length];
    const da = dot(n, a) - k, db = dot(n, b) - k;
    if (da <= EPS) push(a);
    if ((da < -EPS && db > EPS) || (da > EPS && db < -EPS)) {
      push(add(a, scale(sub(b, a), da / (da - db))));
    }
  }
  if (out.length > 1 && near(out[0], out[out.length - 1])) out.pop();
  return out.length >= 3 && length(newell(out)) > 1e-9 ? out : [];
}

// Keep the part of a convex solid where n·p ≤ k and cap the opening.
function clipSolid(facets: readonly Facet[], n: Vec3, k: number): Facet[] {
  const out: Facet[] = [], rim: Vec3[] = [];
  let coplanar = false;
  for (const facet of facets) {
    if (facet.verts.every((v) => Math.abs(dot(n, v) - k) <= EPS)) {
      if (dot(facet.normal, n) > 0) { out.push(facet); coplanar = true; }
      continue;
    }
    const verts = clipPolygon(facet.verts, n, k);
    if (!verts.length) continue;
    out.push({ ...facet, verts });
    for (const v of verts) {
      if (Math.abs(dot(n, v) - k) <= 1e-6 && !rim.some((r) => near(r, v))) rim.push(v);
    }
  }
  if (!coplanar && out.length && rim.length >= 3) {
    // Order the rim counter-clockwise about n so the cap faces outward.
    const centre = scale(rim.reduce(add), 1 / rim.length);
    const u = normalize(cross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
    const v = cross(n, u);
    const angle = (p: Vec3) => Math.atan2(dot(sub(p, centre), v), dot(sub(p, centre), u));
    rim.sort((p, q) => angle(p) - angle(q));
    if (length(newell(rim)) > 1e-9) out.push({ verts: rim, normal: n, shell: -1 });
  }
  return out;
}

// The six faces of the shell, wound counter-clockwise seen from outside.
// Index order: +x, -x, +y, -y, +z, -z.
function shellFacets(h: number): Facet[] {
  const facets: Facet[] = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [1, -1]) {
      const a = AXES[(axis + 1) % 3], b = AXES[(axis + 2) % 3];
      const normal = scale(AXES[axis], sign);
      const verts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) =>
        scale(add(normal, add(scale(a, i), scale(b, j))), h));
      if (sign < 0) verts.reverse();
      facets.push({ verts, normal, shell: facets.length });
    }
  }
  return facets;
}

// Which edges of a face run along an edge of the shell, rather than a cut?
function shellEdges(facet: Facet, shellNormals: readonly Vec3[], half: number): boolean[] {
  const { verts } = facet;
  return verts.map((a, i) => {
    const b = verts[(i + 1) % verts.length];
    return shellNormals.some((n, s) => s !== facet.shell
      && Math.abs(dot(n, a) - half) < 1e-6 && Math.abs(dot(n, b) - half) < 1e-6);
  });
}

// A straight edge of a face moved inward by a margin (outward, if negative):
// the direction across it into the face, and how far along that it sits.
interface EdgeLine {
  inward: Vec3;
  k: number;
}

function edgeLines({ verts, normal }: Facet, margins: readonly number[]): EdgeLine[] {
  return verts.map((a, i) => {
    const inward = cross(normal, normalize(sub(verts[(i + 1) % verts.length], a)));
    return { inward, k: dot(inward, a) + margins[i] };
  });
}

// The part of a face's plane inside every edge line, each moved in by `extra`.
function within({ verts, normal }: Facet, lines: readonly EdgeLine[], extra: number): Vec3[] {
  // Start from a square of the plane big enough to contain any outline, and
  // cut it down to the half-plane inside each line.
  const u = normalize(sub(verts[1], verts[0])), v = cross(normal, u);
  const corner = (i: number, j: number) => add(verts[0], add(scale(u, 10 * i), scale(v, 10 * j)));
  const plane = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
  return lines.reduce<Vec3[]>((poly, { inward, k }) =>
    (poly.length ? clipPolygon(poly, scale(inward, -1), -(k + extra)) : poly), plane);
}

// The outline left when every edge of a convex face is moved inward by its
// own margin (outward, if negative), with the corners rounded. Null if what
// is left has an area under `smallest`.
function tileOutline(facet: Facet, margins: readonly number[], radius: number, smallest: number): Vec3[] | null {
  const lines = edgeLines(facet, margins);
  const outline = within(facet, lines, 0);
  if (!outline.length || length(newell(outline)) / 2 < smallest) return null;
  // Round the corners: pull the outline in by the corner radius, then grow
  // it back out with arcs. Halve the radius until the outline survives.
  for (let r = radius; r > 0.004; r /= 2) {
    const core = within(facet, lines, r);
    if (core.length) return roundCorners(core, facet.normal, r);
  }
  return outline;
}

// A face for a plated finish. An outer face gets a flat top standing proud
// and a 45° bevel down to each of its edges: where two faces of the shell
// meet, their bevels join into one, and along a cut, two pieces' bevels meet
// in a V. A cut face, or one too small to bevel, stays flat.
function bevelledFace(facet: Facet, { chrome }: GhostConfig): Bevelled {
  const { verts, normal } = facet;
  const feet = edgeLines(facet, verts.map(() => 0));
  const base = verts;
  const crown = facet.shell >= 0 ? within(facet, feet, chrome.raise) : [];   // as far in as it is high: 45°
  if (!crown.length) return { top: base, bevels: [] };

  const lift = scale(normal, chrome.raise);
  // The two ends of what is left of one edge in an outline, in order along it.
  const stretch = (outline: readonly Vec3[], line: EdgeLine, extra: number, along: Vec3): [Vec3, Vec3] | null => {
    const on = outline.filter((p) => Math.abs(dot(line.inward, p) - line.k - extra) < 1e-6)
      .sort((p, q) => dot(p, along) - dot(q, along));
    return on.length >= 2 ? [on[0], on[on.length - 1]] : null;
  };
  const bevels: Bevel[] = [];
  verts.forEach((a, i) => {
    const along = normalize(sub(verts[(i + 1) % verts.length], a));
    const foot = stretch(base, feet[i], 0, along);
    if (!foot) return;
    const brow = stretch(crown, feet[i], chrome.raise, along);
    // Where the top has no edge left on this side, the bevel comes to a point.
    const peak = crown.reduce((p, q) => (dot(feet[i].inward, q) < dot(feet[i].inward, p) ? q : p));
    const quad = brow ? [foot[0], foot[1], add(brow[1], lift), add(brow[0], lift)] : [foot[0], foot[1], add(peak, lift)];
    bevels.push({ quad, normal: normalize(sub(normal, feet[i].inward)) });
  });
  return { top: crown.map((v) => add(v, lift)), bevels };
}

// The plastic plate on a face. Along cuts it stops short, leaving a groove
// between pieces. Along the shell's own edges it runs on past the edge by its
// own thickness, so that the plates of two faces meet in a solid corner.
function plateOutline(facet: Facet, onShellEdge: readonly boolean[], { plate }: GhostConfig): Vec3[] | null {
  const outer = facet.shell >= 0;
  return tileOutline(facet, onShellEdge.map((edge) => (outer && edge ? -plate.raise : plate.groove)), plate.radius, 1e-4);
}

// The sticker on a face. Edges that lie on the shell's own edges get a
// smaller margin than edges along a cut, as on the real puzzle. Small faces
// get proportionally tighter margins so the little corner triangles keep a
// sticker you can see; slivers too thin to hold one get none.
function stickerOutline(facet: Facet, onShellEdge: readonly boolean[], { inset }: GhostConfig): Vec3[] | null {
  const count = facet.verts.length;
  const perimeter = facet.verts.reduce((sum, a, i) => sum + length(sub(facet.verts[(i + 1) % count], a)), 0);
  const inradius = length(newell(facet.verts)) / perimeter;   // 2 · area / perimeter
  const tight = clamp(inradius / inset.roomy, 0.4, 1);
  const margins = onShellEdge.map((edge) => tight * (edge ? inset.edge : inset.cut));
  return tileOutline(facet, margins, inset.radius * tight, inset.smallest);
}

// Grow a convex polygon outward by `radius` within its own plane, turning
// each corner into an arc. Done here in 3D, rather than with an SVG stroke,
// so that a sticker foreshortens exactly like the face it sits on.
function roundCorners(verts: readonly Vec3[], normal: Vec3, radius: number): Vec3[] {
  const count = verts.length;
  const outward = verts.map((a, i) => cross(normalize(sub(verts[(i + 1) % count], a)), normal));
  const outline: Vec3[] = [];
  verts.forEach((corner, i) => {
    const from = outward[(i + count - 1) % count], to = outward[i];
    const side = cross(normal, from);
    const sweep = Math.atan2(dot(to, side), dot(to, from));
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / (30 * DEG)));
    for (let step = 0; step <= steps; step++) {
      const angle = (sweep * step) / steps;
      const spoke = add(scale(from, Math.cos(angle)), scale(side, Math.sin(angle)));
      outline.push(add(corner, scale(spoke, radius)));
    }
  });
  return outline;
}

// Is a point of a convex polygon's plane inside the polygon?
function contains(verts: readonly Vec3[], normal: Vec3, point: Vec3): boolean {
  return verts.every((a, i) => {
    const b = verts[(i + 1) % verts.length];
    return dot(cross(sub(b, a), sub(point, a)), normal) >= -1e-9;
  });
}

// Build all 26 pieces. Each piece's vertices are in the mechanism's own
// coordinates with the piece at home and every layer aligned.
export function buildPieces(frame: Mat3, config: GhostConfig = GHOST): PieceShape[] {
  const { half, cut, offset, raise, plate } = config;
  const pieces: PieceShape[] = [];
  for (const y of [1, 0, -1]) for (const z of [-1, 0, 1]) for (const x of [-1, 0, 1]) {
    const home: Vec3 = [x, y, z];
    const order = home.filter(Boolean).length;
    if (!order) continue;   // the hidden core

    // Solved, this piece sits at  shell = frame · Ry(θ) · local,  so bring
    // the shell into the piece's coordinates with the inverse.
    const theta = y ? offset : 0;
    const toLocal = mat3.mul(mat3.rotation([0, 1, 0], -theta), mat3.transpose(frame));
    let facets = shellFacets(half).map((f): Facet => ({
      verts: f.verts.map((v) => mat3.apply(toLocal, v)),
      normal: mat3.apply(toLocal, f.normal),
      shell: f.shell,
    }));
    const shellNormals = facets.map((f) => f.normal);

    // Slice out this piece's cell of the grid.
    for (let axis = 0; axis < 3; axis++) {
      const n = AXES[axis];
      const i = home[axis];
      if (i <= 0) facets = clipSolid(facets, n, i === 0 ? cut : -cut);
      if (i >= 0) facets = clipSolid(facets, scale(n, -1), i === 0 ? cut : -cut);
    }

    // Plate every face, and put a sticker on those that came from the shell
    // and have room. Cut faces get a flat plate: raised, it would poke into
    // the piece next door.
    const faces = facets.map((facet): Face => {
      const outer = facet.shell >= 0;
      const onShellEdge = shellEdges(facet, shellNormals, half);
      const tile = (outline: Vec3[] | null, from: number, to: number): Tile | null => outline && {
        base: outline.map((v) => add(v, scale(facet.normal, from))),
        top: outline.map((v) => add(v, scale(facet.normal, to))),
      };
      const height = outer ? plate.raise : 0;
      const plastic = tile(plateOutline(facet, onShellEdge, config), 0, height);
      const sticker = outer && plastic ? tile(stickerOutline(facet, onShellEdge, config), height, height + raise) : null;
      return { ...facet, plate: plastic, sticker, bevelled: bevelledFace(facet, config), decal: null };
    });

    // Pin each printed mark to whichever of this piece's stickers it lands
    // on, so that it travels with the piece.
    for (const { at, turn, ...art } of config.decals) {
      const angle = turn * DEG;
      const spot = mat3.apply(toLocal, [at[0], half, -at[1]]);
      const face = faces.find((f) => f.shell === 2 && f.sticker && contains(f.sticker.base, f.normal, spot));
      if (!face) continue;
      face.decal = {
        ...art,
        origin: add(spot, scale(face.normal, plate.raise + raise + 0.002)),
        across: mat3.apply(toLocal, [Math.cos(angle), 0, -Math.sin(angle)]),
        down: mat3.apply(toLocal, [Math.sin(angle), 0, Math.cos(angle)]),
      };
    }
    pieces.push({ home, type: TYPES[order - 1], faces });
  }
  return pieces;
}
