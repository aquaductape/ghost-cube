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

import { AXES, DEG, add, sub, scale, dot, cross, length, normalize, clamp, mat3 } from '../math';
import type { Mat3, Vec2, Vec3 } from '../math';
import meffertsSvg from '../../assets/mefferts.svg?raw';
import adamSvg from '../../assets/adam.svg?raw';

// A clear die-cut vinyl sticker outline around a mark, in cubies relative to
// the mark's centre (+x across, +y down).
export interface DecalCutout {
  points: readonly Vec2[];
  radius: number;
}

// A mark printed on a sticker: either inline SVG markup or a line of text.
export type DecalArt =
  | { svg: string; width: number; height: number }
  | { text: string; style: string; size: number };

export type DecalSpec = DecalArt & {
  at: Vec2;       // the spot on the shell face: [x, -z] on +Y (default), or [u, v] in face UV for other shell faces
  turn: number;   // the direction the mark reads, in degrees anticlockwise (or CW from UV +u on non-+Y faces)
  shell?: number; // shell face index (+x=0, -x=1, +y=2, -y=3, +z=4, -z=5); defaults to 2 (+Y)
  name?: string;  // what to call it when describing the piece it is on
  cutout?: DecalCutout;
};

// A decal pinned to a sticker, in its piece's own coordinates.
export type Decal = DecalArt & {
  origin: Vec3;
  platedOrigin: Vec3;
  across: Vec3;
  down: Vec3;
  name?: string;
  cutout?: DecalCutout;
};

export interface GhostConfig {
  size?: number;                      // grid order N >= 1 (default 3)
  dims?: readonly [number, number, number]; // optional cuboid grid [x, y, z] (defaults to [size, size, size])
  half: number;                       // scalar shell half-extent (default [-half, half]³)
  shellHalf?: readonly [number, number, number]; // optional rectangular cuboid half-extents [hx, hy, hz]
  cut: number;                        // cutting planes sit ±cut from the centre (3×3 shorthand)
  cuts?: readonly number[];           // sorted cutting planes per axis (length = size - 1; defaults to [-cut, cut])
  axisCuts?: readonly [readonly number[], readonly number[], readonly number[]]; // optional per-axis cuts for cuboids
  axisStep?: readonly [number, number, number]; // quarter-turn step per axis (1 = 90°, 2 = 180°; defaults to [1, 1, 1])
  sizeKey?: string;                   // optional canonical size label (e.g. '2x2x3')
  tilt: number;
  lean: number;
  spin: number;                       // a small turn of the whole mechanism about its own Y axis
  offset: number;                     // default outer-Y ghost offset when solved
  layerOffsets?: readonly number[];   // optional explicit per-Y-layer offsets (length = size, bottom to top)
  frame?: Mat3;                       // optional explicit mechanism->shell frame (overrides tilt/lean/spin)
  shellRot?: Mat3;                    // optional pure rotation aligning a chosen shell corner to the default front view
  shellOffset?: Vec3;                 // optional translation of shell centre in mechanism space
  raise: number;                      // how far each sticker stands proud of the plastic
  // The plastic itself: each outer face is a plate standing `raise` proud of
  // the grooves that run between pieces. `groove` is half a groove's width.
  plate: { raise: number; groove: number; radius: number };
  // Plated all over instead: each face stands `raise` proud with rounded
  // corners (`radius`) and curved edges sloping down into a narrow `groove`
  // along cuts (and meeting the neighbouring face smoothly on shell edges).
  chrome: { raise: number; groove: number; radius: number };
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
  chrome: { raise: 0.048, groove: 0.005, radius: 0.028 },
  // The marks on two stickers of the +Y face, which the default view shows
  // as the front. Sizes are in cubies; SVGs are inlined so they render on the
  // very first frame with the cube.
  decals: [
    {
      svg: meffertsSvg,
      name: 'Meffert’s',
      at: [-0.40, 0.43],
      turn: 25,
      width: 0.58,
      height: 0.644,
      cutout: {
        radius: 0.034,
        points: [
          [0, -0.392], [0.100, -0.236], [0.290, -0.266], [0.220, -0.055],
          [0.298, 0.318], [-0.298, 0.318], [-0.220, -0.055], [-0.290, -0.266], [-0.100, -0.236],
        ],
      },
    },
    {
      svg: adamSvg,
      name: 'Adam',
      at: [-0.12, -0.62],
      turn: 25,
      width: 0.88,
      height: 0.335,
      cutout: {
        radius: 0.045,
        points: [
          [-0.15, -0.237], [0.059, -0.155], [0.185, -0.035], [0.501, 0.009],
          [0.513, 0.193], [-0.478, 0.205], [-0.497, 0.092],
        ],
      },
    },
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
  sharp?: Vec3[];        // unrounded sharp convex outline at `top` height (for exact per-sticker inset contours)
  cornerRadius?: number; // outer corner rounding radius in cubies
}

// One curved fillet strip around a plated face (straight edge or corner arc).
export interface Bevel {
  quad: Vec3[];      // foot edge, then back along the crown's edge
  brow: Vec3;        // midpoint on the crown edge (normal = face normal)
  foot: Vec3;        // midpoint on the outer edge (normal turned outward)
  normal: Vec3;      // 45° geometric slope normal, for visibility culling
  outward: Vec3;     // unit outward direction in the face's plane
  cut: number;       // 0 on a shell edge (meets neighbour at 45°), 1 along a cut groove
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
export function mechanismFrame(config: GhostConfig = GHOST): Mat3 {
  if (config.frame) return config.shellRot ? mat3.mul(config.shellRot, config.frame) : config.frame;
  const { tilt, lean, spin, offset, shellRot } = config;
  const outer = mat3.mul(mat3.rotation([1, 1, 0], lean), mat3.rotation([0, 0, 1], tilt));
  const base = mat3.mul(outer, mat3.rotation([0, 1, 0], spin - offset));
  return shellRot ? mat3.mul(shellRot, base) : base;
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
function shellFacets(half: Vec3): Facet[] {
  const facets: Facet[] = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [1, -1]) {
      const a = (axis + 1) % 3, b = (axis + 2) % 3;
      const normal = scale(AXES[axis], sign);
      const verts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]): Vec3 => {
        const p: [number, number, number] = [0, 0, 0];
        p[axis] = sign * half[axis];
        p[a] = i * half[a];
        p[b] = j * half[b];
        return p;
      });
      if (sign < 0) verts.reverse();
      facets.push({ verts, normal, shell: facets.length });
    }
  }
  return facets;
}

// For each edge of a face, return the neighbouring shell face index (0..5) it
// lies on, or -1 if the edge lies along an internal cut.
function edgeNeighborShells(facet: Facet, shellNormals: readonly Vec3[], shellHalf: Vec3, origin: Vec3): number[] {
  const { verts } = facet;
  return verts.map((a, i) => {
    const b = verts[(i + 1) % verts.length];
    const ao = sub(a, origin), bo = sub(b, origin);
    for (let s = 0; s < shellNormals.length; s++) {
      if (s === facet.shell) continue;
      const h = shellHalf[s >> 1];
      if (Math.abs(dot(shellNormals[s], ao) - h) < 1e-6 && Math.abs(dot(shellNormals[s], bo) - h) < 1e-6) {
        return s;
      }
    }
    return -1;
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

interface TileOutlineResult {
  outline: Vec3[];
  sharp: Vec3[];
  cornerRadius: number;
}

// The outline left when every edge of a convex face is moved inward by its
// own margin (outward, if negative), with the corners rounded. Null if what
// is left has an area under `smallest` (checked both before and after corner
// rounding so acute slivers cannot collapse into microscopic dots).
function tileOutline(facet: Facet, margins: readonly number[], radius: number, smallest: number): TileOutlineResult | null {
  const lines = edgeLines(facet, margins);
  const sharp = within(facet, lines, 0);
  if (!sharp.length || length(newell(sharp)) / 2 < smallest) return null;
  // Round the corners: pull the outline in by the corner radius, then grow
  // it back out with arcs. Halve the radius until the outline survives.
  const minR = Math.min(0.004, radius * 0.25);
  for (let r = radius; r > minR; r /= 2) {
    const core = within(facet, lines, r);
    if (core.length) {
      const outline = roundCorners(core, facet.normal, r);
      if (length(newell(outline)) / 2 < smallest) return null;
      return { outline, sharp, cornerRadius: r };
    }
  }
  return { outline: sharp, sharp, cornerRadius: 0 };
}

// A face for a plated finish. An outer face gets a flat top standing proud
// with rounded corners and curved chrome fillets down to each edge: along a
// shell edge two faces meet seamlessly at 45° (forming a 90° rounded cube
// edge), while along a cut each piece rounds down into a tight dark groove.
// A cut face, or one too small to bevel, stays flat.
function bevelledFace(facet: Facet, onShellEdge: readonly boolean[], { chrome }: GhostConfig): Bevelled {
  const { verts, normal } = facet;
  if (facet.shell < 0) return { top: verts, bevels: [] };

  const feet = edgeLines(facet, onShellEdge.map((edge) => (edge ? 0 : chrome.groove)));
  const lift = scale(normal, chrome.raise);

  // Try concentric corner rounding from `chrome.radius` down until a core survives.
  let core: Vec3[] = [];
  let r = 0;
  const minR = Math.min(0.004, chrome.radius * 0.25);
  for (let tryR = chrome.radius; tryR > minR; tryR /= 2) {
    const candidate = within(facet, feet, chrome.raise + tryR);
    if (candidate.length >= 3) { core = candidate; r = tryR; break; }
  }

  if (core.length >= 3) {
    const count = core.length;
    const outward = core.map((a, i) => cross(normalize(sub(core[(i + 1) % count], a)), normal));
    const shell = outward.map((u) => feet.some((line, j) => onShellEdge[j] && dot(u, line.inward) < -1 + 1e-5));
    const top: Vec3[] = [];
    const bevels: Bevel[] = [];

    // Precompute each corner's outer fillet circle (centre + radius), tangent
    // to both adjacent foot edges so acute corners never pull back into gaps.
    const corners = core.map((corner, i) => {
      const prev = (i + count - 1) % count;
      const from = outward[prev], to = outward[i];
      const side = cross(normal, from);
      const sweep = Math.atan2(dot(to, side), dot(to, from));
      const prevShell = shell[prev], nextShell = shell[i];
      const rOut = prevShell && nextShell ? 0
        : prevShell || nextShell ? Math.min(0.012, r + chrome.raise)
        : Math.min(0.022, r + chrome.raise);
      const bisector = normalize(add(from, to));
      const cosHalf = Math.max(0.15, Math.cos(sweep / 2));
      // Keep the outer fillet circle inside every foot half-plane so acute
      // corners (where a short edge clipped away in `core`) never spike out.
      let dist = (r + chrome.raise - rOut) / cosHalf;
      for (const line of feet) {
        const s = dot(line.inward, bisector);
        if (s < -1e-6) dist = Math.min(dist, (dot(line.inward, corner) - line.k - rOut) / -s);
      }
      const outCenter = add(corner, scale(bisector, Math.max(0, dist)));
      return { corner, prev, from, to, side, sweep, prevShell, nextShell, rOut, outCenter };
    });

    corners.forEach((c, i) => {
      const { corner, from, side, sweep, prevShell, nextShell, rOut, outCenter } = c;
      const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (22 * DEG)));
      const spokeAt = (t: number): Vec3 => {
        const a = sweep * t;
        return add(scale(from, Math.cos(a)), scale(side, Math.sin(a)));
      };
      const footAt = (u: Vec3): Vec3 => (rOut ? add(outCenter, scale(u, rOut)) : outCenter);

      const prevCut = prevShell ? 0 : 1, nextCut = nextShell ? 0 : 1;
      for (let step = 0; step <= steps; step++) {
        const u = spokeAt(step / steps);
        top.push(add(add(corner, scale(u, r)), lift));
        if (step < steps) {
          const uNext = spokeAt((step + 1) / steps);
          const uMid = normalize(add(u, uNext));
          const b0 = add(add(corner, scale(u, r)), lift);
          const b1 = add(add(corner, scale(uNext, r)), lift);
          const f0 = footAt(u), f1 = footAt(uNext);
          const brow = scale(add(b0, b1), 0.5);
          const footMid = scale(add(f0, f1), 0.5);
          const span = Math.max(1e-4, dot(sub(footMid, brow), uMid));
          const tMid = (step + 0.5) / steps;
          bevels.push({
            quad: rOut ? [f0, f1, b1, b0] : [f0, b1, b0],
            brow,
            foot: add(sub(brow, lift), scale(uMid, span)),
            normal: normalize(add(normal, uMid)),
            outward: uMid,
            cut: prevCut * (1 - tMid) + nextCut * tMid,
          });
        }
      }

      // Straight fillet strip along edge `i`, joining corner `i` to corner `i+1`.
      const next = corners[(i + 1) % count];
      const u = outward[i];
      const b0 = add(add(corner, scale(u, r)), lift);
      const b1 = add(add(next.corner, scale(u, r)), lift);
      const f0 = footAt(u);
      const f1 = next.rOut ? add(next.outCenter, scale(u, next.rOut)) : next.outCenter;
      const brow = scale(add(b0, b1), 0.5);
      bevels.push({
        quad: [f0, f1, b1, b0],
        brow,
        foot: add(sub(brow, lift), scale(u, chrome.raise)),
        normal: normalize(add(normal, u)),
        outward: u,
        cut: nextCut,
      });
    });

    return { top, bevels };
  }

  // Fallback for very tiny faces that cannot hold rounded corners.
  const base = within(facet, feet, 0);
  const crown = within(facet, feet, chrome.raise);
  if (!base.length || !crown.length) return { top: verts, bevels: [] };

  const stretch = (outline: readonly Vec3[], line: EdgeLine, extra: number, along: Vec3): [Vec3, Vec3] | null => {
    const on = outline.filter((p) => Math.abs(dot(line.inward, p) - line.k - extra) < 1e-6)
      .sort((p, q) => dot(p, along) - dot(q, along));
    return on.length >= 2 ? [on[0], on[on.length - 1]] : null;
  };
  const bevels: Bevel[] = [];
  verts.forEach((a, i) => {
    const along = normalize(sub(verts[(i + 1) % verts.length], a));
    const footSeg = stretch(base, feet[i], 0, along);
    if (!footSeg) return;
    const browSeg = stretch(crown, feet[i], chrome.raise, along);
    const peak = crown.reduce((p, q) => (dot(feet[i].inward, q) < dot(feet[i].inward, p) ? q : p));
    const b0 = add(browSeg ? browSeg[0] : peak, lift);
    const b1 = add(browSeg ? browSeg[1] : peak, lift);
    const quad = browSeg ? [footSeg[0], footSeg[1], b1, b0] : [footSeg[0], footSeg[1], b0];
    const u = scale(feet[i].inward, -1);
    const brow = scale(add(b0, b1), 0.5);
    bevels.push({
      quad,
      brow,
      foot: add(sub(brow, lift), scale(u, chrome.raise)),
      normal: normalize(add(normal, u)),
      outward: u,
      cut: onShellEdge[i] ? 0 : 1,
    });
  });
  return { top: crown.map((v) => add(v, lift)), bevels };
}

// The plastic plate on a face. Along cuts it stops short, leaving a groove
// between pieces. Along shell edges shared with another plated face of the
// same piece it runs past the edge by its own thickness so the two plates meet
// in a solid corner; along a dropped unplated sliver it stops flush at 0.
function plateOutline(
  facet: Facet,
  neighborShells: readonly number[],
  platedShells: ReadonlySet<number>,
  { plate }: GhostConfig,
): TileOutlineResult | null {
  const outer = facet.shell >= 0;
  const margins = neighborShells.map((s) => (
    !outer || s < 0 ? plate.groove : platedShells.has(s) ? -plate.raise : 0
  ));
  return tileOutline(facet, margins, plate.radius, 1e-4);
}

// The sticker on a face. Edges that lie on the shell's own edges get a
// smaller margin than edges along a cut, as on the real puzzle. Small faces
// get proportionally tighter margins so the little corner triangles keep a
// sticker you can see; slivers too thin to hold one get none.
function stickerOutline(facet: Facet, onShellEdge: readonly boolean[], { inset }: GhostConfig): TileOutlineResult | null {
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

// Shell face orthonormal bases (+x, -x, +y, -y, +z, -z), right-handed with
// `across` pointing right and `down` pointing down in the default marks-in-front view.
const SHELL_DECALS_BASIS: readonly { normal: Vec3; across: Vec3; down: Vec3 }[] = [
  { normal: [1, 0, 0], across: [0, -1, 0], down: [0, 0, 1] },
  { normal: [-1, 0, 0], across: [0, 1, 0], down: [0, 0, 1] },
  { normal: [0, 1, 0], across: [1, 0, 0], down: [0, 0, 1] },
  { normal: [0, -1, 0], across: [-1, 0, 0], down: [0, 0, 1] },
  { normal: [0, 0, 1], across: [1, 0, 0], down: [0, -1, 0] },
  { normal: [0, 0, -1], across: [1, 0, 0], down: [0, 1, 0] },
];

// Build all surface pieces (26 for 3×3, 12 for 2×2×3, 56 for 4×4, 98 for 5×5).
// Each piece's vertices are in the mechanism's own coordinates at home and aligned.
export function buildPieces(frame: Mat3, config: GhostConfig = GHOST): PieceShape[] {
  const { half, cut, offset, raise, plate } = config;
  const size = config.size ?? 3;
  const dims: Vec3 = config.dims ? [config.dims[0], config.dims[1], config.dims[2]] : [size, size, size];
  const shellHalf: Vec3 = config.shellHalf ? [config.shellHalf[0], config.shellHalf[1], config.shellHalf[2]] : [half, half, half];
  const radii: Vec3 = [(dims[0] - 1) / 2, (dims[1] - 1) / 2, (dims[2] - 1) / 2];
  const defaultCuts = config.cuts ?? [-cut, cut];
  const axisCuts = config.axisCuts ?? [defaultCuts, defaultCuts, defaultCuts];
  const ys = Array.from({ length: dims[1] }, (_, i) => radii[1] - i);
  const zs = Array.from({ length: dims[2] }, (_, i) => i - radii[2]);
  const xs = Array.from({ length: dims[0] }, (_, i) => i - radii[0]);
  const is1x1 = dims[0] === 1 && dims[1] === 1 && dims[2] === 1;
  const pieces: PieceShape[] = [];
  for (const y of ys) for (const z of zs) for (const x of xs) {
    const home: Vec3 = [x, y, z];
    const order = home.filter((c, i) => Math.abs(c) === radii[i]).length;
    if (!order) continue;   // hidden interior core

    // Solved, this piece sits at  shell = frame · (Ry(θ) · local - shellOffset),
    // so bring the shell into the piece's coordinates with the inverse.
    const theta = config.layerOffsets
      ? config.layerOffsets[y + radii[1]]
      : (Math.abs(y) === radii[1] ? offset : 0);
    const invY = mat3.rotation([0, 1, 0], -theta);
    const toLocal = mat3.mul(invY, mat3.transpose(frame));
    const localOrigin: Vec3 = config.shellOffset ? mat3.apply(invY, config.shellOffset) : [0, 0, 0];
    let facets = shellFacets(shellHalf).map((f): Facet => ({
      verts: f.verts.map((v) => add(mat3.apply(toLocal, v), localOrigin)),
      normal: mat3.apply(toLocal, f.normal),
      shell: f.shell,
    }));
    const shellNormals = facets.map((f) => f.normal);

    // Slice out this piece's cell of the grid.
    for (let axis = 0; axis < 3; axis++) {
      const n = AXES[axis];
      const idx = home[axis] + radii[axis];
      const cuts = axisCuts[axis];
      if (idx > 0) facets = clipSolid(facets, scale(n, -1), -cuts[idx - 1]);
      if (idx < dims[axis] - 1) facets = clipSolid(facets, n, cuts[idx]);
    }

    // Pre-pass: find each face's neighbouring shell edges and which outer faces
    // have room for a sticker. Tiny grazing outer slivers that cannot hold a
    // sticker skip raised plates and bevels so they stay flush in the groove
    // instead of floating out as naked unstickered nubs.
    const facetMeta = facets.map((facet) => {
      const outer = facet.shell >= 0;
      const neighborShells = edgeNeighborShells(facet, shellNormals, shellHalf, localOrigin);
      const onShellEdge = neighborShells.map((s) => s >= 0);
      const stickerRes = outer ? stickerOutline(facet, onShellEdge, config) : null;
      return { facet, outer, neighborShells, onShellEdge, stickerRes };
    });
    const platedShells = new Set<number>();
    for (const meta of facetMeta) {
      if (meta.outer && meta.stickerRes) platedShells.add(meta.facet.shell);
    }

    // Plate every cut face and every stickered outer face. Cut faces get a flat
    // plate: raised, it would poke into the piece next door.
    const faces = facetMeta.map(({ facet, outer, neighborShells, onShellEdge, stickerRes }): Face => {
      if (outer && !stickerRes) {
        return { ...facet, plate: null, sticker: null, bevelled: { top: facet.verts, bevels: [] }, decal: null };
      }
      const tile = (res: TileOutlineResult | null, from: number, to: number): Tile | null => res && {
        base: res.outline.map((v) => add(v, scale(facet.normal, from))),
        top: res.outline.map((v) => add(v, scale(facet.normal, to))),
        sharp: res.sharp.map((v) => add(v, scale(facet.normal, to))),
        cornerRadius: res.cornerRadius,
      };
      const height = outer ? plate.raise : 0;
      const plastic = tile(plateOutline(facet, neighborShells, platedShells, config), 0, height);
      const sticker = outer && plastic ? tile(stickerRes, height, height + raise) : null;
      return { ...facet, plate: plastic, sticker, bevelled: bevelledFace(facet, onShellEdge, config), decal: null };
    });

    // Pin each printed mark to whichever of this piece's stickers it lands
    // on, so that it travels with the piece.
    for (const { at, turn, shell = 2, ...art } of config.decals) {
      const angle = turn * DEG;
      let spotShell: Vec3;
      let acrossShell: Vec3;
      let downShell: Vec3;
      if (shell === 2) {
        spotShell = [at[0], shellHalf[1], -at[1]];
        acrossShell = [Math.cos(angle), 0, -Math.sin(angle)];
        downShell = [Math.sin(angle), 0, Math.cos(angle)];
      } else {
        const basis = SHELL_DECALS_BASIS[shell];
        const c = Math.cos(angle), s = Math.sin(angle);
        spotShell = add(scale(basis.normal, shellHalf[shell >> 1]), add(scale(basis.across, at[0]), scale(basis.down, at[1])));
        acrossShell = add(scale(basis.across, c), scale(basis.down, s));
        downShell = add(scale(basis.across, -s), scale(basis.down, c));
      }
      const spot = add(mat3.apply(toLocal, spotShell), localOrigin);
      const face = faces.find((f) => f.shell === shell && f.sticker && contains(f.sticker.base, f.normal, spot));
      if (!face) continue;
      face.decal = {
        ...art,
        origin: add(spot, scale(face.normal, plate.raise + raise + 0.002)),
        platedOrigin: add(spot, scale(face.normal, config.chrome.raise + 0.002)),
        across: mat3.apply(toLocal, acrossShell),
        down: mat3.apply(toLocal, downShell),
      };
    }
    pieces.push({ home, type: is1x1 ? 'center' : TYPES[order - 1], faces });
  }
  return pieces;
}
