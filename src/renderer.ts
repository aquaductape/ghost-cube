// SVG renderer. Every visible face of every piece is one <polygon>; the 3D
// maths happens here in TypeScript and the browser only fills flat shapes.
//
// Depth order is exact, not approximate. Each piece lives inside its own cell
// of the 3×3×3 grid, and the three layers of the twisting axis are separated
// by flat planes however far they are turned, so walking the grid away-from-
// the-eye first (a tiny BSP traversal) always paints pieces back to front.

import { AXES, DEG, add, sub, scale, dot, cross, normalize, clamp, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';
import { GHOST } from './geometry';
import type { Decal, Face, Tile } from './geometry';
import type { Piece, Puzzle } from './puzzle';

const SVG = 'http://www.w3.org/2000/svg';
const CAMERA = 13;                          // eye distance from the centre, in cubies
const EYE: Vec3 = [0, 0, CAMERA];
const LIGHT = normalize([-0.45, 0.8, 0.55]);
const NONE: Vec3 = [0, 0, 0];

// A finish. Colours are functions of how brightly a face is lit, from 0 to 1.
type Shade = (lit: number) => string;
type Colour = readonly [number, number, number];
// What a mirror finish sees in a given direction: x right, y up, z towards you.
type Surroundings = (direction: Vec3) => Colour;

// Plastic pieces with stickers on them...
interface Painted {
  stickers: { top: Shade; edge: Shade };
  plastic: { top: Shade; edge: Shade };   // each face's raised plate
  groove: Shade;                          // down between the plates
}
// ...or pieces plated all over, mirroring whatever is around them.
interface Plated {
  mirror: Surroundings;
}
type Theme = Painted | Plated;

const shade = (hue: number, saturation: number, lightness: number): string =>
  `hsl(${hue} ${saturation}% ${clamp(lightness, 0, 100).toFixed(1)}%)`;
const mix = (a: Colour, b: Colour, t: number): Colour =>
  [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const smooth = (from: number, to: number, x: number): number => {
  const t = clamp((x - from) / (to - from), 0, 1);
  return t * t * (3 - 2 * t);
};
const reflect = (ray: Vec3, normal: Vec3): Vec3 => sub(ray, scale(normal, 2 * dot(ray, normal)));
const rgb = ([r, g, b]: Colour): string => `rgb(${r.toFixed(0)} ${g.toFixed(0)} ${b.toFixed(0)})`;

// A pale sticker: brightest facing the light, with a darker raised edge.
function paleStickers(hue: number, saturation: number, darkest: number, range: number): Painted['stickers'] {
  const glow = (lit: number) => 0.18 + 0.82 * lit;
  return {
    top: (lit) => shade(hue, saturation, darkest + range * glow(lit)),
    edge: (lit) => shade(hue, saturation, darkest + range * glow(lit) * 0.62),
  };
}

// Black plastic: its edges catch the light and its grooves fall into shadow.
function blackPlastic(darkest: number): Pick<Painted, 'plastic' | 'groove'> {
  return {
    plastic: {
      top: (lit) => shade(220, 9, darkest + 11 * lit),
      edge: (lit) => shade(220, 9, darkest + 11 * lit + 13),
    },
    groove: (lit) => shade(220, 9, (darkest + 11 * lit) * 0.35),
  };
}

// A colour that changes with x through a list of [x, colour] stops.
function ramp(stops: readonly (readonly [number, Colour])[], x: number): Colour {
  const next = stops.findIndex(([at]) => at >= x);
  if (next <= 0) return stops[next < 0 ? stops.length - 1 : 0][1];
  const [from, a] = stops[next - 1], [to, b] = stops[next];
  return mix(a, b, (x - from) / (to - from));
}

// A photographer's light tent as chrome would see it, by angle above the
// horizon: a pale table underneath, the dark line where it ends, a bright
// wall, and a warm ceiling. It is lit from the left, and the room behind the
// camera is dimmer.
const TENT: readonly (readonly [number, Colour])[] = [
  [-90, [188, 189, 195]],
  [-52, [248, 248, 250]],
  [-30, [226, 227, 231]],
  [-13, [244, 244, 246]],
  [-4, [104, 106, 113]],
  [3, [254, 254, 253]],
  [24, [236, 229, 219]],
  [40, [205, 186, 165]],
  [52, [226, 211, 193]],
  [64, [186, 164, 141]],
  [78, [208, 190, 170]],
  [90, [160, 140, 120]],
];
const studio: Surroundings = ([right, up, back]) => {
  const tone = ramp(TENT, Math.asin(clamp(up, -1, 1)) / DEG);
  return scale(tone, (1 - 0.17 * smooth(-0.2, 0.9, right)) * (1 - 0.3 * smooth(0.3, 1, back)));
};

export const THEMES = {
  // Black stickers on white plastic. The stylesheet turns the printed marks
  // white to match.
  black: {
    stickers: { top: (lit) => shade(220, 8, 8 + 11 * lit), edge: (lit) => shade(220, 8, 20 + 11 * lit) },
    // Bright white even in shade, with only soft seams between the pieces.
    plastic: { top: (lit) => shade(40, 8, 91 + 8 * lit), edge: (lit) => shade(40, 6, 86 + 8 * lit) },
    groove: (lit) => shade(40, 5, 80 + 8 * lit),
  },
  white: { stickers: paleStickers(40, 12, 66, 32), ...blackPlastic(6) },
  // Chrome plated all over, with no stickers. Every face and every bevel is
  // a mirror; nothing is outlined, so pieces are told apart by their bevels.
  silver: { mirror: studio },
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
  rim: string;
  gradient: SVGLinearGradientElement | null;   // made the first time it is a mirror
  // No plated piece is perfectly flat or perfectly seated, so as a mirror each
  // one leans a little its own way, and reflects a slightly different view.
  lean: Vec3;
}

interface FaceNode {
  body: SVGPolygonElement;    // the face itself: the floor of the grooves
  shown: boolean;
  fill: string;
  plate: TileNode | null;
  sticker: TileNode | null;
  bevels: SVGPolygonElement[];   // the sloping sides of a plated face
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
const MIRROR_LEAN = 0.07;   // how far a mirror-finished face leans off true, in radians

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

function show(node: SVGElement, visible: boolean): void {
  const display = visible ? '' : 'none';
  if (node.style.display !== display) node.style.display = display;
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
  zoom = 1;
  focal = 0;   // pixels per unit of slope from the eye; 0 until the page has a size

  readonly #svg: SVGSVGElement;
  readonly #puzzle: Puzzle;
  readonly #shadow = el('ellipse', { class: 'shadow' });
  readonly #gradients = el('defs');
  readonly #root = el('g', { class: 'pieces' });
  readonly #nodes: PieceNode[];
  #theme: ThemeName = 'white';
  #order: number[] = [];
  #size = 0;
  // The transforms of the scene drawn last, for hit testing.
  #last: { toView: Mat3; layerView: Mat3[]; axis: number; explode: number };

  constructor(svg: SVGSVGElement, puzzle: Puzzle) {
    this.#svg = svg;
    this.#puzzle = puzzle;
    const identity = mat3.identity();
    this.#last = { toView: identity, layerView: [identity, identity, identity], axis: 1, explode: 0 };
    svg.append(this.#gradients, this.#shadow, this.#root);

    // Paint order inside a piece: tile edges seen from behind, then the faces
    // themselves, then the plastic plates (every edge before any top, so
    // that plates meeting at a corner of the shell hide each other's ends),
    // then the stickers and what is printed on them. A piece is convex, so
    // nothing of it can hide a tile on a face that is turned towards you.
    this.#nodes = puzzle.pieces.map((piece, p) => {
      const group = el('g', { class: `piece ${piece.type}` });
      const part = (name: string, f: number) => el('polygon', { class: name, 'data-p': p, 'data-f': f });
      const tile = (name: string, f: number): TileNode => {
        const { verts, normal } = piece.faces[f];
        const along = normalize(sub(verts[1], verts[0])), across = cross(normal, along);
        const turn = ((p * 7 + f * 13) % 17) / 17 * Math.PI * 2;
        const lean = scale(add(scale(along, Math.cos(turn)), scale(across, Math.sin(turn))), MIRROR_LEAN);
        return { under: part('rim', f), side: part('rim', f), top: part(name, f), mode: '', fill: '', rim: '', gradient: null, lean };
      };
      const faces = piece.faces.map((face, f): FaceNode => ({
        body: part('body', f),
        shown: true,
        fill: '',
        plate: face.plate && tile('plate', f),
        sticker: face.sticker && tile('sticker', f),
        bevels: (face.bevelled?.bevels ?? []).map(() => part('bevel', f)),
        decal: face.decal && decalNode(face.decal),
        decalShown: null,
      }));
      const plates = faces.flatMap((node) => (node.plate ? [node.plate] : []));
      const stickers = faces.flatMap((node) => (node.sticker ? [node.sticker] : []));
      group.append(
        ...[...plates, ...stickers].map((node) => node.under),
        ...faces.map((node) => node.body),
        ...plates.map((node) => node.side),
        ...faces.flatMap((node) => node.bevels),
        ...plates.map((node) => node.top),
        ...stickers.flatMap((node) => [node.side, node.top]),
        ...faces.flatMap((node) => (node.decal ? [node.decal] : [])),
      );
      this.#root.append(group);
      return { group, faces };
    });
    this.setTheme(this.#theme);
    this.resize();
  }

  get theme(): ThemeName { return this.#theme; }

  // The finish is also written on the <svg>, for the stylesheet to key off.
  setTheme(name: ThemeName): void {
    this.#theme = name;
    this.#svg.dataset.theme = name;
    // Bevels belong to plated finishes, which show the ones they need.
    for (const { faces } of this.#nodes) for (const node of faces) for (const bevel of node.bevels) show(bevel, false);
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

    const theme: Theme = THEMES[this.#theme];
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
        if (shown) node.body.setAttribute('points', path(face.verts.map(screen)));

        // Is the surface that carries any printed mark in view?
        let marked = false;
        if ('mirror' in theme) {
          this.#drawPlated(node, face, world, shift, normal, shown, theme.mirror);
          if (node.sticker) this.#hideTile(node.sticker);
          marked = shown;
        } else {
          // The face itself only shows down in the grooves around its plate.
          const groove = theme.groove(lit);
          if (shown && groove !== node.fill) this.#paintBody(node, groove);
          if (node.plate && face.plate) {
            this.#drawTile(node.plate, face.plate, face.shell < 0, facing, theme.plastic.top(lit), theme.plastic.edge(lit), screen);
          }
          if (node.sticker && face.sticker) {
            marked = this.#drawTile(node.sticker, face.sticker, false, facing,
              theme.stickers.top(lit), theme.stickers.edge(lit), screen) === 'front';
          }
        }
        if (node.decal && face.decal) {
          if (marked !== node.decalShown) {
            node.decalShown = marked;
            node.decal.style.display = marked ? '' : 'none';
          }
          if (marked) this.#layDecal(node.decal, face.decal, screen);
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

    if (mode === 'front' && fill !== node.fill) {
      node.fill = fill;
      node.top.setAttribute('fill', fill);
    }
    if (rim !== node.rim) {
      node.rim = rim;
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

  #paintBody(node: FaceNode, fill: string): void {
    node.fill = fill;
    node.body.setAttribute('fill', fill);
    node.body.setAttribute('stroke', fill);
  }

  // A plated face: its flat top as a mirror, and each bevel that slopes
  // towards you as a mirror of its own, tilted to catch a different view.
  // Nothing is drawn dark: the face underneath takes the mirror's own tone,
  // so no outline shows where the shapes meet.
  #drawPlated(
    node: FaceNode, face: Face, world: Mat3, shift: Vec3, normal: Vec3, shown: boolean, look: Surroundings,
  ): void {
    const place = (v: Vec3) => add(mat3.apply(world, v), shift);
    const sees = (corners: readonly Vec3[], facing: Vec3) =>
      rgb(look(reflect(normalize(sub(scale(corners.reduce(add), 1 / corners.length), EYE)), facing)));
    const plate = node.plate;
    const lean = plate ? mat3.apply(world, plate.lean) : NONE;
    const tilted = normalize(add(normal, lean));
    if (shown) {
      const tone = sees(face.verts.map(place), tilted);
      if (tone !== node.fill) this.#paintBody(node, tone);
    }
    const shape = face.bevelled;
    if (!shape) return;
    if (plate) {
      plate.mode = '';   // these three are set here, not by #drawTile
      show(plate.side, false);
      show(plate.under, false);
      show(plate.top, shown);
      if (shown) {
        const corners = shape.top.map(place);
        const fill = this.#mirror(plate, corners, tilted, look);
        if (fill !== plate.fill) {
          plate.fill = fill;
          plate.top.setAttribute('fill', fill);
        }
        plate.top.setAttribute('points', path(corners.map((p) => this.project(p))));
      }
    }
    shape.bevels.forEach((bevel, k) => {
      const polygon = node.bevels[k];
      const corners = bevel.quad.map(place);
      const slope = normalize(add(mat3.apply(world, bevel.normal), lean));
      const visible = dot(slope, sub(EYE, corners[0])) > 1e-6;
      show(polygon, visible);
      if (!visible) return;
      const fill = sees(corners, slope);
      polygon.setAttribute('fill', fill);
      polygon.setAttribute('stroke', fill);
      polygon.setAttribute('points', path(corners.map((p) => this.project(p))));
    });
  }

  #hideTile(node: TileNode): TileMode {
    if (node.mode !== 'hidden') {
      node.mode = 'hidden';
      node.top.style.display = node.side.style.display = node.under.style.display = 'none';
    }
    return 'hidden';
  }

  // The fill for a mirror-finished face, given its corners and normal in view
  // space. A flat mirror shows a slightly different direction at each point,
  // so find the corners that see highest and lowest and run a gradient between
  // them, through what the middle sees.
  #mirror(node: TileNode, corners: readonly Vec3[], normal: Vec3, look: Surroundings): string {
    if (!node.gradient) {
      node.gradient = el('linearGradient', { id: `mirror-${this.#gradients.childElementCount}`, gradientUnits: 'userSpaceOnUse' });
      node.gradient.append(el('stop', { offset: 0 }), el('stop', { offset: 0.5 }), el('stop', { offset: 1 }));
      this.#gradients.append(node.gradient);
    }
    const sees = (point: Vec3) => reflect(normalize(sub(point, EYE)), normal);
    const seen = corners.map(sees);
    let low = 0, high = 0;
    seen.forEach((direction, i) => {
      if (direction[1] < seen[low][1]) low = i;
      if (direction[1] > seen[high][1]) high = i;
    });
    const middle = scale(add(corners[low], corners[high]), 0.5);
    const [x1, y1] = this.project(corners[low]), [x2, y2] = this.project(corners[high]);
    for (const [key, value] of Object.entries({ x1, y1, x2, y2 })) node.gradient.setAttribute(key, value.toFixed(1));
    [seen[low], sees(middle), seen[high]].forEach((direction, i) => {
      node.gradient?.children[i].setAttribute('stop-color', rgb(look(direction)));
    });
    return `url(#${node.gradient.id})`;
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
