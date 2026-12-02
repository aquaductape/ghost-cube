// SVG renderer. Every visible face of every piece is one <polygon>; the 3D
// maths happens here in TypeScript and the browser only fills flat shapes.
//
// Depth order is exact, not approximate. Each piece lives inside its own cell
// of the 3×3×3 grid, and the three layers of the twisting axis are separated
// by flat planes however far they are turned, so walking the grid away-from-
// the-eye first (a tiny BSP traversal) always paints pieces back to front.

import { AXES, add, sub, scale, dot, cross, normalize, clamp, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';
import { GHOST } from './geometry';
import type { Decal, Tile } from './geometry';
import type { Piece, Puzzle } from './puzzle';

const SVG = 'http://www.w3.org/2000/svg';
const CAMERA = 13;                          // eye distance from the centre, in cubies
const EYE: Vec3 = [0, 0, CAMERA];
const LIGHT = normalize([-0.45, 0.8, 0.55]);
const NONE: Vec3 = [0, 0, 0];

// A sticker finish: its colour as a function of how brightly the face is lit,
// and the lightness of the plastic it sits on.
interface Theme {
  sticker(light: number): string;
  body: number;
}

export const THEMES = {
  white: { sticker: (l) => `hsl(40 12% ${(66 + 32 * l).toFixed(1)}%)`, body: 6 },
  silver: { sticker: (l) => `hsl(214 10% ${(34 + 56 * l).toFixed(1)}%)`, body: 7 },
} satisfies Record<string, Theme>;

export type ThemeName = keyof typeof THEMES;

// What to draw: the view, the axis whose layers are (or may be) turned, how
// far each of its [bottom, middle, top] layers is turned, and how far apart
// the pieces are spread.
export interface Scene {
  view: Mat3;
  axis: number;
  angles: readonly number[];
  explode: number;
}

type Projector = (v: Vec3) => Vec2;

type TileMode = 'front' | 'back' | 'hidden';

// The SVG for one raised tile, be it a plastic plate or a sticker.
interface TileNode {
  under: SVGPolygonElement;   // its edge, seen from behind the face
  side: SVGPolygonElement;    // its edge, seen from in front
  top: SVGPolygonElement;
  mode: TileMode | '';
  fill: string;
}

interface FaceNode {
  body: SVGPolygonElement;    // the face itself: the floor of the grooves
  shown: boolean;
  fill: string;
  plate: TileNode | null;
  sticker: TileNode | null;
  decal: SVGGElement | null;
  decalShown: boolean | null;
}

interface PieceNode {
  group: SVGGElement;
  faces: FaceNode[];
}

// A tile's edge stays in view until its face has turned this far past
// edge-on (the cosine of the angle), after which the piece itself hides it.
const RIM_LIMIT = 0.45;
const RIM_SHADE = 0.62;      // the edge of a sticker is drawn this much darker
const PLATE_EDGE = 13;       // the edge of a plastic plate catches the light: points of lightness added
const GROOVE_SHADE = 0.35;   // the plastic down in a groove is this much darker

const path = (points: readonly Vec2[]): string =>
  points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

// Convex hull of 2D points (monotone chain).
function hull(points: readonly Vec2[]): Vec2[] {
  const sorted = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const turn = (o: Vec2, a: Vec2, b: Vec2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const chain = (list: readonly Vec2[]) => {
    const out: Vec2[] = [];
    for (const p of list) {
      while (out.length > 1 && turn(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...chain(sorted), ...chain(sorted.reverse())];
}

function el<K extends keyof SVGElementTagNameMap>(
  name: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

// A printed mark: text or a picture, drawn 1000 units to the cubie so that
// font sizes and SVG images rasterize crisply, and laid onto its sticker by a transform.
const DECAL_SCALE = 1000;
function decalNode(decal: Decal): SVGGElement {
  const group = el('g', { class: 'decal' });
  if ('image' in decal) {
    const w = decal.width * DECAL_SCALE, h = decal.height * DECAL_SCALE;
    group.append(el('image', { href: decal.image, x: -w / 2, y: -h / 2, width: w, height: h }));
  } else {
    const label = el('text', {
      class: decal.style, 'font-size': decal.size * DECAL_SCALE, 'text-anchor': 'middle', 'dominant-baseline': 'central',
    });
    label.textContent = decal.text;
    group.append(label);
  }
  return group;
}

export class Renderer {
  theme: ThemeName = 'white';
  zoom = 1;
  focal = 0;   // pixels per unit of slope from the eye; 0 until the page has a size

  readonly #svg: SVGSVGElement;
  readonly #puzzle: Puzzle;
  readonly #shadow = el('ellipse', { class: 'shadow' });
  readonly #root = el('g', { class: 'pieces' });
  readonly #nodes: PieceNode[];
  #order: number[] = [];
  #size = 0;
  // The transforms of the scene drawn last, for hit testing.
  #last: { toView: Mat3; layerView: Mat3[]; axis: number; explode: number };

  constructor(svg: SVGSVGElement, puzzle: Puzzle) {
    this.#svg = svg;
    this.#puzzle = puzzle;
    const identity = mat3.identity();
    this.#last = { toView: identity, layerView: [identity, identity, identity], axis: 1, explode: 0 };
    svg.append(this.#shadow, this.#root);

    // Paint order inside a piece: tile edges seen from behind, then the faces
    // themselves, then the plastic plates (every edge before any top, so
    // that plates meeting at a corner of the shell hide each other's ends),
    // then the stickers and what is printed on them. A piece is convex, so
    // nothing of it can hide a tile on a face that is turned towards you.
    this.#nodes = puzzle.pieces.map((piece, p) => {
      const group = el('g', { class: `piece ${piece.type}` });
      const part = (name: string, f: number) => el('polygon', { class: name, 'data-p': p, 'data-f': f });
      const tile = (name: string, f: number): TileNode =>
        ({ under: part('rim', f), side: part('rim', f), top: part(name, f), mode: '', fill: '' });
      const faces = piece.faces.map((face, f): FaceNode => ({
        body: part('body', f),
        shown: true,
        fill: '',
        plate: face.plate && tile('plate', f),
        sticker: face.sticker && tile('sticker', f),
        decal: face.decal && decalNode(face.decal),
        decalShown: null,
      }));
      const plates = faces.flatMap((node) => (node.plate ? [node.plate] : []));
      const stickers = faces.flatMap((node) => (node.sticker ? [node.sticker] : []));
      group.append(
        ...[...plates, ...stickers].map((node) => node.under),
        ...faces.map((node) => node.body),
        ...plates.map((node) => node.side),
        ...plates.map((node) => node.top),
        ...stickers.flatMap((node) => [node.side, node.top]),
        ...faces.flatMap((node) => (node.decal ? [node.decal] : [])),
      );
      this.#root.append(group);
      return { group, faces };
    });
    this.resize();
  }

  resize(): void {
    const { width, height } = this.#svg.getBoundingClientRect();
    if (!width || !height) return;
    this.#svg.setAttribute('viewBox', `${-width / 2} ${-height / 2} ${width} ${height}`);
    this.#size = Math.min(width * 1.25, height * 1.05);
    this.#setFocal();
  }

  setZoom(zoom: number): void {
    this.zoom = clamp(zoom, 0.5, 2.2);
    this.#setFocal();
  }

  #setFocal(): void {
    this.focal = this.#size * 1.52 * this.zoom;
    const unit = this.focal / CAMERA;   // pixels per cubie at the centre
    for (const [key, value] of Object.entries({ cx: 0, cy: unit * 2.75, rx: unit * 2.5, ry: unit * 0.42 })) {
      this.#shadow.setAttribute(key, value.toFixed(1));
    }
  }

  // View space (x right, y up, z towards the eye) → screen, relative to centre.
  project(p: Vec3): Vec2 {
    const s = this.focal / (CAMERA - p[2]);
    return [p[0] * s, -p[1] * s];
  }

  render({ view, axis, angles, explode }: Scene): void {
    const pieces = this.#puzzle.pieces;
    const toView = mat3.mul(view, this.#puzzle.frame);
    const layerRot = angles.map((a) => mat3.rotation(AXES[axis], a));
    const layerView = layerRot.map((r) => mat3.mul(toView, r));
    this.#last = { toView, layerView, axis, explode };

    this.#reorder(this.#paintOrder(axis, layerRot, mat3.apply(mat3.transpose(toView), EYE), explode));

    const theme = THEMES[this.theme];
    pieces.forEach((piece, p) => {
      const { world, shift } = this.#placement(piece);
      const screen: Projector = (v) => this.project(add(mat3.apply(world, v), shift));
      piece.faces.forEach((face, f) => {
        const node = this.#nodes[p].faces[f];
        const normal = mat3.apply(world, face.normal);
        const anchor = add(mat3.apply(world, face.verts[0]), shift);
        const facing = dot(normal, normalize(sub(EYE, anchor)));   // > 0: turned towards the eye
        const lit = Math.max(0, dot(normal, LIGHT));

        const shown = facing > 1e-6;
        if (shown !== node.shown) {
          node.shown = shown;
          node.body.style.display = shown ? '' : 'none';
        }
        // The face itself only shows down in the grooves around its plate.
        const lightness = theme.body + 11 * lit;
        if (shown) {
          const fill = `hsl(220 9% ${(lightness * GROOVE_SHADE).toFixed(1)}%)`;
          if (fill !== node.fill) {
            node.fill = fill;
            node.body.setAttribute('fill', fill);
            node.body.setAttribute('stroke', fill);
          }
          node.body.setAttribute('points', path(face.verts.map(screen)));
        }
        if (node.plate && face.plate) {
          const plastic = `hsl(220 9% ${lightness.toFixed(1)}%)`;
          const edge = `hsl(220 9% ${(lightness + PLATE_EDGE).toFixed(1)}%)`;
          this.#drawTile(node.plate, face.plate, face.shell < 0, facing, plastic, edge, screen);
        }
        let stickerMode: TileMode = 'hidden';
        if (node.sticker && face.sticker) {
          const light = 0.18 + 0.82 * lit;
          stickerMode = this.#drawTile(node.sticker, face.sticker, false, facing,
            theme.sticker(light), theme.sticker(light * RIM_SHADE), screen);
        }
        if (node.decal && face.decal) {
          const decalShown = stickerMode === 'front';
          if (decalShown !== node.decalShown) {
            node.decalShown = decalShown;
            node.decal.style.display = decalShown ? '' : 'none';
          }
          if (decalShown) this.#layDecal(node.decal, face.decal, screen);
        }
      });
    });
  }

  // A tile is a thin raised slab. Facing you, it is its top plus whatever
  // shows of its edge; just past edge-on, the edge still peeks over the
  // piece. A `flat` tile has no height, so it is only ever its top.
  #drawTile(
    node: TileNode, tile: Tile, flat: boolean, facing: number, fill: string, rim: string, screen: Projector,
  ): TileMode {
    const mode: TileMode = facing > 1e-6 ? 'front' : !flat && facing > -RIM_LIMIT ? 'back' : 'hidden';
    if (mode !== node.mode) {
      node.mode = mode;
      node.top.style.display = mode === 'front' ? '' : 'none';
      node.side.style.display = mode === 'front' && !flat ? '' : 'none';
      node.under.style.display = mode === 'back' ? '' : 'none';
    }
    if (mode === 'hidden') return mode;

    if (fill !== node.fill) {
      node.fill = fill;
      node.top.setAttribute('fill', fill);
      node.side.setAttribute('fill', rim);
      node.under.setAttribute('fill', rim);
    }
    const top = tile.top.map(screen);
    if (mode === 'front') node.top.setAttribute('points', path(top));
    if (flat) return mode;
    // The slab's silhouette is the hull of its top and bottom outlines.
    const outline = path(hull([...top, ...tile.base.map(screen)]));
    (mode === 'front' ? node.side : node.under).setAttribute('points', outline);
    return mode;
  }

  // SVG transforms are flat, so approximate the perspective at the mark's
  // own spot: where its centre lands, and how a small step along and down
  // the sticker moves on screen.
  #layDecal(node: SVGGElement, { origin, across, down }: Decal, screen: Projector): void {
    const step = 0.1, k = step * DECAL_SCALE;
    const o = screen(origin);
    const a = screen(add(origin, scale(across, step)));
    const d = screen(add(origin, scale(down, step)));
    const matrix = [(a[0] - o[0]) / k, (a[1] - o[1]) / k, (d[0] - o[0]) / k, (d[1] - o[1]) / k, o[0], o[1]];
    node.setAttribute('transform', `matrix(${matrix.map((n) => n.toFixed(4)).join(' ')})`);
  }

  // Rotation and translation taking a piece's own coordinates to view space.
  #placement(piece: Piece): { world: Mat3; shift: Vec3 } {
    const { layerView, axis, explode } = this.#last;
    const layer = layerView[piece.pos[axis] + 1];
    return {
      world: mat3.mul(layer, piece.rot),
      shift: explode ? mat3.apply(layer, scale(piece.pos, explode)) : NONE,
    };
  }

  // Back-to-front list of piece indices for an eye at `eye` (grid coordinates).
  #paintOrder(axis: number, layerRot: readonly Mat3[], eye: Vec3, explode: number): number[] {
    const b = (axis + 1) % 3, c = (axis + 2) % 3;
    const edge = GHOST.cut + explode / 2;
    // Far side first; if the eye is level with the middle slab, that goes last.
    const walk = (e: number) => (e > edge ? [-1, 0, 1] : e < -edge ? [1, 0, -1] : [-1, 1, 0]);
    const at = new Map(this.#puzzle.pieces.map((piece, p) => [piece.pos.join(), p]));
    const order: number[] = [];
    for (const i of walk(eye[axis])) {
      const local = mat3.apply(mat3.transpose(layerRot[i + 1]), eye);
      for (const j of walk(local[b])) for (const k of walk(local[c])) {
        const pos = [0, 0, 0];
        pos[axis] = i; pos[b] = j; pos[c] = k;
        const p = at.get(pos.join());
        if (p !== undefined) order.push(p);
      }
    }
    return order;
  }

  #reorder(order: number[]): void {
    if (order.every((p, i) => p === this.#order[i])) return;
    this.#order = order;
    this.#root.append(...order.map((p) => this.#nodes[p].group));
  }

  // Where a screen point lands on a given face, in grid coordinates as drawn.
  hitPoint(p: number, f: number, x: number, y: number): Vec3 {
    const piece = this.#puzzle.pieces[p], face = piece.faces[f];
    const { world, shift } = this.#placement(piece);
    const normal = mat3.apply(world, face.normal);
    const anchor = add(mat3.apply(world, face.verts[0]), shift);
    const ray: Vec3 = [x / this.focal, -y / this.focal, -1];
    const t = dot(normal, sub(anchor, EYE)) / dot(normal, ray);
    return mat3.apply(mat3.transpose(this.#last.toView), add(EYE, scale(ray, t)));
  }

  // Screen velocity (pixels per radian) of a grid point turning about an axis.
  screenVelocity(point: Vec3, axis: number): Vec2 {
    const { toView } = this.#last;
    const step = 1e-3;
    const a = this.project(mat3.apply(toView, point));
    const b = this.project(mat3.apply(toView, add(point, scale(cross(AXES[axis], point), step))));
    return [(b[0] - a[0]) / step, (b[1] - a[1]) / step];
  }
}
