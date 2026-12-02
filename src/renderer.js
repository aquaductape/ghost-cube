// SVG renderer. Every visible face of every piece is one <polygon>; the 3D
// maths happens here in JavaScript and the browser only fills flat shapes.
//
// Depth order is exact, not approximate. Each piece lives inside its own cell
// of the 3×3×3 grid, and the three layers of the twisting axis are separated
// by flat planes however far they are turned, so walking the grid away-from-
// the-eye first (a tiny BSP traversal) always paints pieces back to front.

import { AXES, add, sub, scale, dot, cross, normalize, clamp, mat3 } from './math.js';
import { GHOST } from './geometry.js';

const SVG = 'http://www.w3.org/2000/svg';
const CAMERA = 13;                          // eye distance from the centre, in cubies
const EYE = [0, 0, CAMERA];
const LIGHT = normalize([-0.45, 0.8, 0.55]);
const NONE = [0, 0, 0];

// Shell faces in geometry order: +x, -x, +y, -y, +z, -z.
const FACE_COLORS = [[196, 30, 42], [240, 112, 24], [246, 246, 244], [250, 204, 21], [22, 138, 84], [44, 62, 160]];
const rgb = (c, k) => `rgb(${c.map((v) => Math.round(clamp(v * k, 0, 255))).join(' ')})`;

export const THEMES = {
  silver: { sticker: (face, l) => `hsl(214 10% ${(34 + 56 * l).toFixed(1)}%)`, body: 7 },
  white: { sticker: (face, l) => `hsl(40 12% ${(66 + 32 * l).toFixed(1)}%)`, body: 6 },
  colors: { sticker: (face, l) => rgb(FACE_COLORS[face], 0.58 + 0.5 * l), body: 6 },
};

// A sticker's edge stays in view until its face has turned this far past
// edge-on (the cosine of the angle), after which the piece itself hides it.
const RIM_LIMIT = 0.45;
const RIM_SHADE = 0.62;   // the edge of a sticker is drawn this much darker

const path = (points) => points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

// Convex hull of 2D points (monotone chain).
function hull(points) {
  const sorted = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const turn = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const chain = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length > 1 && turn(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...chain(sorted), ...chain(sorted.reverse())];
}

function el(name, attrs = {}) {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

// A printed mark: text or a picture, drawn 1000 units to the cubie so that
// font sizes and SVG images rasterize crisply, and laid onto its sticker by a transform.
const DECAL_SCALE = 1000;
function decalNode({ text, style, size, image, width, height }) {
  const group = el('g', { class: 'decal' });
  if (image) {
    const w = width * DECAL_SCALE, h = height * DECAL_SCALE;
    group.append(el('image', { href: image, x: -w / 2, y: -h / 2, width: w, height: h }));
  } else {
    const label = el('text', { class: style, 'font-size': size * DECAL_SCALE, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    label.textContent = text;
    group.append(label);
  }
  return group;
}

export class Renderer {
  constructor(svg, puzzle) {
    this.svg = svg;
    this.puzzle = puzzle;
    this.theme = 'silver';
    this.zoom = 1;
    this.order = [];

    this.shadow = el('ellipse', { class: 'shadow' });
    this.root = el('g', { class: 'pieces' });
    svg.append(this.shadow, this.root);

    // Paint order inside a piece: sticker edges seen from behind, then the
    // plastic, then each sticker's edge and top. A piece is convex, so its
    // plastic can never hide a sticker on a face that is turned towards you.
    this.nodes = puzzle.pieces.map((piece, p) => {
      const group = el('g', { class: `piece ${piece.type}` });
      const part = (name, f) => el('polygon', { class: name, 'data-p': p, 'data-f': f });
      const faces = piece.faces.map((face, f) => ({
        body: part('body', f),
        shown: true,
        fill: '',
        sticker: face.sticker && {
          under: part('rim', f), side: part('rim', f), top: part('sticker', f),
          decal: face.decal ? decalNode(face.decal) : null,
          mode: '', fill: '',
        },
      }));
      const stickers = faces.filter((node) => node.sticker).map((node) => node.sticker);
      group.append(
        ...stickers.map((st) => st.under),
        ...faces.map((node) => node.body),
        ...stickers.flatMap((st) => [st.side, st.top]),
        ...stickers.flatMap((st) => (st.decal ? [st.decal] : [])),
      );
      this.root.append(group);
      return { group, faces };
    });
    this.resize();
  }

  resize() {
    const { width, height } = this.svg.getBoundingClientRect();
    if (!width || !height) return;
    this.svg.setAttribute('viewBox', `${-width / 2} ${-height / 2} ${width} ${height}`);
    this.size = Math.min(width * 1.25, height * 1.05);
    this.#setFocal();
  }

  setZoom(zoom) {
    this.zoom = clamp(zoom, 0.5, 2.2);
    this.#setFocal();
  }

  #setFocal() {
    this.focal = this.size * 1.52 * this.zoom;
    const unit = this.focal / CAMERA;   // pixels per cubie at the centre
    for (const [key, value] of Object.entries({ cx: 0, cy: unit * 2.75, rx: unit * 2.5, ry: unit * 0.42 })) {
      this.shadow.setAttribute(key, value.toFixed(1));
    }
  }

  // View space (x right, y up, z towards the eye) → screen, relative to centre.
  project(p) {
    const s = this.focal / (CAMERA - p[2]);
    return [p[0] * s, -p[1] * s];
  }

  // scene: { view, axis, angles: [bottom, middle, top], explode }
  render(scene) {
    const { puzzle } = this;
    const { view, axis, angles, explode } = scene;
    const toView = mat3.mul(view, puzzle.frame);
    const layerRot = angles.map((a) => mat3.rotation(AXES[axis], a));
    const layerView = layerRot.map((r) => mat3.mul(toView, r));
    this.last = { toView, layerView, axis, explode };

    this.#reorder(this.#paintOrder(axis, layerRot, mat3.apply(mat3.transpose(toView), EYE), explode));

    const theme = THEMES[this.theme];
    puzzle.pieces.forEach((piece, p) => {
      const { world, shift } = this.#placement(piece);
      const screen = (v) => this.project(add(mat3.apply(world, v), shift));
      piece.faces.forEach((face, f) => {
        const node = this.nodes[p].faces[f];
        const normal = mat3.apply(world, face.normal);
        const anchor = add(mat3.apply(world, face.verts[0]), shift);
        const facing = dot(normal, normalize(sub(EYE, anchor)));   // > 0: turned towards the eye
        const lit = Math.max(0, dot(normal, LIGHT));

        const shown = facing > 1e-6;
        if (shown !== node.shown) {
          node.shown = shown;
          node.body.style.display = shown ? '' : 'none';
        }
        if (shown) {
          const fill = `hsl(220 9% ${(theme.body + 11 * lit).toFixed(1)}%)`;
          if (fill !== node.fill) {
            node.fill = fill;
            node.body.setAttribute('fill', fill);
            node.body.setAttribute('stroke', fill);
          }
          node.body.setAttribute('points', path(face.verts.map(screen)));
        }
        if (node.sticker) this.#drawSticker(node.sticker, face, facing, 0.18 + 0.82 * lit, theme, screen);
      });
    });
  }

  // A sticker is a thin raised tile. Facing you, it is its top plus whatever
  // shows of its edge; just past edge-on, the edge still peeks over the piece.
  #drawSticker(st, face, facing, light, theme, screen) {
    const mode = facing > 1e-6 ? 'front' : facing > -RIM_LIMIT ? 'back' : 'hidden';
    if (mode !== st.mode) {
      st.mode = mode;
      st.top.style.display = st.side.style.display = mode === 'front' ? '' : 'none';
      st.under.style.display = mode === 'back' ? '' : 'none';
      if (st.decal) st.decal.style.display = mode === 'front' ? '' : 'none';
    }
    if (mode === 'hidden') return;

    const fill = theme.sticker(face.shell, light);
    if (fill !== st.fill) {
      st.fill = fill;
      const rim = theme.sticker(face.shell, light * RIM_SHADE);
      st.top.setAttribute('fill', fill);
      st.side.setAttribute('fill', rim);
      st.under.setAttribute('fill', rim);
    }
    // The tile's silhouette is the hull of its top and bottom outlines.
    const top = face.sticker.top.map(screen);
    const outline = path(hull([...top, ...face.sticker.base.map(screen)]));
    if (mode === 'front') {
      st.top.setAttribute('points', path(top));
      st.side.setAttribute('points', outline);
    } else {
      st.under.setAttribute('points', outline);
    }
    if (st.decal && mode === 'front') this.#layDecal(st.decal, face.decal, screen);
  }

  // SVG transforms are flat, so approximate the perspective at the mark's
  // own spot: where its centre lands, and how a small step along and down
  // the sticker moves on screen.
  #layDecal(node, { origin, across, down }, screen) {
    const step = 0.1, k = step * DECAL_SCALE;
    const o = screen(origin);
    const a = screen(add(origin, scale(across, step)));
    const d = screen(add(origin, scale(down, step)));
    const matrix = [(a[0] - o[0]) / k, (a[1] - o[1]) / k, (d[0] - o[0]) / k, (d[1] - o[1]) / k, o[0], o[1]];
    node.setAttribute('transform', `matrix(${matrix.map((n) => n.toFixed(4)).join(' ')})`);
  }

  // Rotation and translation taking a piece's own coordinates to view space.
  #placement(piece) {
    const { layerView, axis, explode } = this.last;
    const layer = layerView[piece.pos[axis] + 1];
    return {
      world: mat3.mul(layer, piece.rot),
      shift: explode ? mat3.apply(layer, scale(piece.pos, explode)) : NONE,
    };
  }

  // Back-to-front list of piece indices for an eye at `eye` (grid coordinates).
  #paintOrder(axis, layerRot, eye, explode) {
    const b = (axis + 1) % 3, c = (axis + 2) % 3;
    const edge = GHOST.cut + explode / 2;
    // Far side first; if the eye is level with the middle slab, that goes last.
    const walk = (e) => (e > edge ? [-1, 0, 1] : e < -edge ? [1, 0, -1] : [-1, 1, 0]);
    const at = new Map(this.puzzle.pieces.map((piece, p) => [piece.pos.join(), p]));
    const order = [];
    for (const i of walk(eye[axis])) {
      const local = mat3.apply(mat3.transpose(layerRot[i + 1]), eye);
      for (const j of walk(local[b])) for (const k of walk(local[c])) {
        const pos = [];
        pos[axis] = i; pos[b] = j; pos[c] = k;
        const p = at.get(pos.join());
        if (p !== undefined) order.push(p);
      }
    }
    return order;
  }

  #reorder(order) {
    if (order.every((p, i) => p === this.order[i])) return;
    this.order = order;
    this.root.append(...order.map((p) => this.nodes[p].group));
  }

  // Where a screen point lands on a given face, in grid coordinates as drawn.
  hitPoint(p, f, x, y) {
    const piece = this.puzzle.pieces[p], face = piece.faces[f];
    const { world, shift } = this.#placement(piece);
    const normal = mat3.apply(world, face.normal);
    const anchor = add(mat3.apply(world, face.verts[0]), shift);
    const ray = [x / this.focal, -y / this.focal, -1];
    const t = dot(normal, sub(anchor, EYE)) / dot(normal, ray);
    return mat3.apply(mat3.transpose(this.last.toView), add(EYE, scale(ray, t)));
  }

  // Screen velocity (pixels per radian) of a grid point turning about an axis.
  screenVelocity(point, axis) {
    const { toView } = this.last;
    const step = 1e-3;
    const a = this.project(mat3.apply(toView, point));
    const b = this.project(mat3.apply(toView, add(point, scale(cross(AXES[axis], point), step))));
    return [(b[0] - a[0]) / step, (b[1] - a[1]) / step];
  }
}
