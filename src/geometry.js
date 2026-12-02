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

import { DEG, add, sub, scale, dot, cross, length, normalize, clamp, mat3 } from './math.js';

export const GHOST = {
  half: 1.5,           // the shell spans [-1.5, 1.5]³, one unit per cubie
  cut: 0.5,            // cutting planes sit ±0.5 from the centre
  tilt: 46 * DEG,
  lean: 31 * DEG,
  spin: 3 * DEG,       // a small turn of the whole mechanism about its own Y axis
  offset: 28 * DEG,    // how far the outer Y layers sit from aligned when solved
  raise: 0.02,         // how far each sticker stands proud of the plastic
  // Marks printed on two stickers of the top face. `at` is the spot on the
  // solved cube seen from above ([x, -z], so right and up the page), `turn`
  // the direction the mark reads in degrees anticlockwise, and `width`/`height`
  // the image box in cubies (or `text` and `size` for plain-text marks).
  decals: [
    { image: 'assets/mefferts.svg', at: [-0.40, 0.43], turn: 25, width: 0.58, height: 0.644 },
    { image: 'assets/adam.svg', at: [-0.12, -0.62], turn: 25, width: 0.88, height: 0.335 },
  ],
  // Sticker margins: from a cut, from a shell edge, and corner rounding.
  // Faces with an inradius under `roomy` get tighter margins; stickers that
  // would still be smaller than `smallest` (an area) are left off.
  inset: { cut: 0.12, edge: 0.085, radius: 0.035, roomy: 0.22, smallest: 0.004 },
};

const EPS = 1e-7;

// Orientation of the mechanism's core (its middle layers) in shell space.
// Columns are the mechanism's X, Y and Z axes.
export function mechanismFrame({ tilt, lean, spin, offset } = GHOST) {
  const outer = mat3.mul(mat3.rotation([1, 1, 0], lean), mat3.rotation([0, 0, 1], tilt));
  return mat3.mul(outer, mat3.rotation([0, 1, 0], spin - offset));
}

// Newell's method: a normal whose length is twice the polygon's area.
function newell(verts) {
  const n = [0, 0, 0];
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i], b = verts[(i + 1) % verts.length];
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return n;
}

const near = (a, b) => length(sub(a, b)) < 1e-6;

// Keep the part of a convex polygon where n·p ≤ k (Sutherland–Hodgman).
export function clipPolygon(verts, n, k) {
  const out = [];
  const push = (p) => { if (!out.length || !near(out[out.length - 1], p)) out.push(p); };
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
function clipSolid(faces, n, k) {
  const out = [], rim = [];
  let coplanar = false;
  for (const face of faces) {
    if (face.verts.every((v) => Math.abs(dot(n, v) - k) <= EPS)) {
      if (dot(face.normal, n) > 0) { out.push(face); coplanar = true; }
      continue;
    }
    const verts = clipPolygon(face.verts, n, k);
    if (!verts.length) continue;
    out.push({ ...face, verts });
    for (const v of verts) {
      if (Math.abs(dot(n, v) - k) <= 1e-6 && !rim.some((r) => near(r, v))) rim.push(v);
    }
  }
  if (!coplanar && out.length && rim.length >= 3) {
    // Order the rim counter-clockwise about n so the cap faces outward.
    const centre = scale(rim.reduce(add), 1 / rim.length);
    const u = normalize(cross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
    const v = cross(n, u);
    const angle = (p) => Math.atan2(dot(sub(p, centre), v), dot(sub(p, centre), u));
    rim.sort((p, q) => angle(p) - angle(q));
    if (length(newell(rim)) > 1e-9) out.push({ verts: rim, normal: n, shell: -1 });
  }
  return out;
}

// The six faces of the shell, wound counter-clockwise seen from outside.
// Index order: +x, -x, +y, -y, +z, -z.
function shellFaces(h) {
  const faces = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [1, -1]) {
      const a = (axis + 1) % 3, b = (axis + 2) % 3;
      const normal = [0, 0, 0];
      normal[axis] = sign;
      const verts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => {
        const v = [0, 0, 0];
        v[axis] = sign * h; v[a] = i * h; v[b] = j * h;
        return v;
      });
      if (sign < 0) verts.reverse();
      faces.push({ verts, normal, shell: faces.length });
    }
  }
  return faces;
}

// Pull a face's outline in from each edge to get the sticker. Edges that lie
// on the shell's own edges get a smaller margin than edges along a cut, as on
// the real puzzle.
//
// Small faces get proportionally tighter margins so the little corner
// triangles keep a sticker you can see; slivers too thin to hold one get
// none. Returns the sticker's outline, corners rounded, or null.
function stickerOutline(face, shellNormals, { half, inset }) {
  const count = face.verts.length;
  const perimeter = face.verts.reduce((sum, a, i) => sum + length(sub(face.verts[(i + 1) % count], a)), 0);
  const inradius = length(newell(face.verts)) / perimeter;   // 2 · area / perimeter
  const tight = clamp(inradius / inset.roomy, 0.4, 1);
  const edges = face.verts.map((a, i) => {
    const b = face.verts[(i + 1) % count];
    const onShellEdge = shellNormals.some((n, s) => s !== face.shell
      && Math.abs(dot(n, a) - half) < 1e-6 && Math.abs(dot(n, b) - half) < 1e-6);
    const inward = cross(face.normal, normalize(sub(b, a)));
    return { inward, k: dot(inward, a) + tight * (onShellEdge ? inset.edge : inset.cut) };
  });
  const pulledIn = (extra) => edges.reduce((poly, { inward, k }) =>
    (poly.length ? clipPolygon(poly, scale(inward, -1), -(k + extra)) : poly), face.verts);

  const visible = pulledIn(0);
  if (!visible.length || length(newell(visible)) / 2 < inset.smallest) return null;
  // Round the corners: pull the outline in by the corner radius, then grow
  // it back out with arcs. Halve the radius until the outline survives.
  for (let radius = inset.radius * tight; radius > 0.004; radius /= 2) {
    const core = pulledIn(radius);
    if (core.length) return roundCorners(core, face.normal, radius);
  }
  return visible;
}

// Grow a convex polygon outward by `radius` within its own plane, turning
// each corner into an arc. Done here in 3D, rather than with an SVG stroke,
// so that a sticker foreshortens exactly like the face it sits on.
function roundCorners(verts, normal, radius) {
  const count = verts.length;
  const outward = verts.map((a, i) => cross(normalize(sub(verts[(i + 1) % count], a)), normal));
  const outline = [];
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
function contains(verts, normal, point) {
  return verts.every((a, i) => {
    const b = verts[(i + 1) % verts.length];
    return dot(cross(sub(b, a), sub(point, a)), normal) >= -1e-9;
  });
}

// Build all 26 pieces. Each piece's vertices are in the mechanism's own
// coordinates with the piece at home and every layer aligned.
export function buildPieces(frame, config = GHOST) {
  const { half, cut, offset } = config;
  const pieces = [];
  for (const y of [1, 0, -1]) for (const z of [-1, 0, 1]) for (const x of [-1, 0, 1]) {
    const home = [x, y, z];
    const order = home.filter(Boolean).length;
    if (!order) continue;   // the hidden core

    // Solved, this piece sits at  shell = frame · Ry(θ) · local,  so bring
    // the shell into the piece's coordinates with the inverse.
    const theta = y ? offset : 0;
    const toLocal = mat3.mul(mat3.rotation([0, 1, 0], -theta), mat3.transpose(frame));
    let faces = shellFaces(half).map((f) => ({
      verts: f.verts.map((v) => mat3.apply(toLocal, v)),
      normal: mat3.apply(toLocal, f.normal),
      shell: f.shell,
    }));
    const shellNormals = faces.map((f) => f.normal);

    // Slice out this piece's cell of the grid.
    for (let axis = 0; axis < 3; axis++) {
      const n = [0, 0, 0];
      n[axis] = 1;
      const i = home[axis];
      if (i <= 0) faces = clipSolid(faces, n, i === 0 ? cut : -cut);
      if (i >= 0) faces = clipSolid(faces, scale(n, -1), i === 0 ? cut : -cut);
    }

    // A sticker is a thin tile: its outline on the face, and the same
    // outline lifted off the face by `raise`.
    for (const face of faces) {
      const base = face.shell >= 0 ? stickerOutline(face, shellNormals, config) : null;
      const lift = scale(face.normal, config.raise);
      face.sticker = base && { base, top: base.map((v) => add(v, lift)) };
    }

    // Pin each printed mark to whichever of this piece's stickers it lands
    // on, so that it travels with the piece.
    for (const decal of config.decals) {
      const [u, v] = decal.at, turn = decal.turn * DEG;
      const spot = mat3.apply(toLocal, [u, half, -v]);
      const face = faces.find((f) => f.shell === 2 && f.sticker && contains(f.sticker.base, f.normal, spot));
      if (!face) continue;
      face.decal = {
        ...decal,
        origin: add(spot, scale(face.normal, config.raise + 0.002)),
        across: mat3.apply(toLocal, [Math.cos(turn), 0, -Math.sin(turn)]),
        down: mat3.apply(toLocal, [Math.sin(turn), 0, Math.cos(turn)]),
      };
    }
    pieces.push({ home, type: ['', 'center', 'edge', 'corner'][order], faces });
  }
  return pieces;
}
