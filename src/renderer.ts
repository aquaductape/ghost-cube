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
import type { Bevel, Decal, Face, Tile } from './geometry';
import type { Piece, Puzzle } from './puzzle';

const SVG = 'http://www.w3.org/2000/svg';
const CAMERA = 13;                          // eye distance from the centre, in cubies
const EYE: Vec3 = [0, 0, CAMERA];
const LIGHT = normalize([-0.45, 0.8, 0.55]);
const FLOOR_Y = -2.85;                      // horizontal shadow plane under the puzzle, in cubies
const SHADOW_SLANT_X = (-LIGHT[0] / LIGHT[1]) * 0.05;
const SHADOW_SLANT_Z = (-LIGHT[2] / LIGHT[1]) * 0.05;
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
const rgb = ([r, g, b]: Colour): string => `rgb(${Math.round(r)} ${Math.round(g)} ${Math.round(b)})`;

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
  [-4, [68, 62, 58]],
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

// One piece's part in a choreographed scene: how far out it stands along its
// own direction from the middle of the puzzle, a turn about its own middle,
// how solid it is (0 to 1), and optional subtle tension rotation/shift about
// the puzzle centre (mechanism space) when a misaligned layer resists a drag.
export interface Staged {
  spread: number;
  tumble: Mat3 | null;
  opacity: number;
  turn?: Mat3 | null;
  nudge?: Vec3 | null;
}

// What to draw: the view, the axis whose layers are (or may be) turned, how
// far each of its [bottom, middle, top] layers is turned, and how far apart
// the pieces are spread.
//
// The rest is for choreography, and left out otherwise: a part for each piece,
// in the puzzle's own order of pieces, which takes the place of `explode`; a
// move of the whole puzzle in view space; and how strong its shadow is.
export interface Scene {
  view: Mat3;
  axis: number;
  angles: readonly number[];
  explode: number;
  staged?: readonly Staged[];
  offset?: Vec3;
  shadow?: number;
}

type Projector = (v: Vec3) => Vec2;

type TileMode = 'front' | 'back' | 'hidden';

// The SVG for one raised tile, be it a plastic plate or a sticker.
interface TileNode {
  under: SVGPolygonElement;   // its edge, seen from behind the face
  side: SVGPolygonElement;    // its edge, seen from in front
  top: SVGPolygonElement;
  mode: TileMode | 'mirror' | 'mirror-hidden' | '';   // the last two: drawn as a plated face's mirror
  fill: string;
  rim: string;
  gradient: SVGLinearGradientElement | null;   // made the first time it is a mirror
  colours: string[];                           // ...the colour last written to each of its stops
  ends: string[];                              // ...and where it was last written to run
  // No plated piece is perfectly flat or perfectly seated, so as a mirror each
  // one leans a little its own way, and reflects a slightly different view.
  lean: Vec3;
}

// Clear die-cut vinyl film behind a mark.
interface StickerFilm {
  sheen: SVGLinearGradientElement;
  highlight: SVGPathElement;
  shadow: SVGPathElement;
  radius: number;
}

interface DecalNode {
  group: SVGGElement;
  film: StickerFilm | null;
}

interface BevelNode {
  polygon: SVGPolygonElement;
  gradient: SVGLinearGradientElement | null;
  // What was last written, so as to write only what changes.
  shown: boolean;
  fill: string;
  colours: string[];
  ends: string[];
}

interface FaceNode {
  body: SVGPolygonElement;    // the face itself: the floor of the grooves
  shown: boolean;
  fill: string;
  plate: TileNode | null;
  sticker: TileNode | null;
  bevels: BevelNode[];           // the rounded fillets of a plated face
  decal: DecalNode | null;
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
const FILLET_STOPS = [0, 0.25, 0.5, 0.78, 1] as const;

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

const same = (a: readonly number[], b: readonly number[]): boolean => a.every((x, i) => x === b[i]);

// Where a gradient runs from and to, written only where it has changed since
// `written`, which keeps what was last written.
const ENDS = ['x1', 'y1', 'x2', 'y2'] as const;
function ends(gradient: SVGLinearGradientElement, written: string[], values: readonly number[]): void {
  values.forEach((value, i) => {
    const text = value.toFixed(1);
    if (text !== written[i]) {
      written[i] = text;
      gradient.setAttribute(ENDS[i], text);
    }
  });
}

// The indices of the longest run of `values` that only rises (not necessarily
// adjacent), ignoring negatives.
function steady(values: readonly number[]): number[] {
  const tails: number[] = [];                       // index ending the best run of each length
  const before = values.map(() => -1);
  values.forEach((value, i) => {
    if (value < 0) return;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (values[tails[mid]] < value) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) before[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const run: number[] = [];
  for (let i = tails[tails.length - 1] ?? -1; i >= 0; i = before[i]) run.push(i);
  return run.reverse();
}

function el<K extends keyof SVGElementTagNameMap>(
  name: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

// Smooth rounded closed SVG path through a polygon's vertices.
function roundedPath(points: readonly Vec2[], radius: number): string {
  const n = points.length;
  if (n < 3) return '';
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const [x0, y0] = points[(i + n - 1) % n];
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % n];
    const ax = x0 - x1, ay = y0 - y1, al = Math.hypot(ax, ay);
    const bx = x2 - x1, by = y2 - y1, bl = Math.hypot(bx, by);
    if (al < 1e-3 || bl < 1e-3) continue;
    const d = Math.min(radius, al * 0.42, bl * 0.42);
    const sx = x1 + (ax / al) * d, sy = y1 + (ay / al) * d;
    const ex = x1 + (bx / bl) * d, ey = y1 + (by / bl) * d;
    parts.push(`${parts.length ? 'L' : 'M'} ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${x1.toFixed(1)} ${y1.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`);
  }
  return parts.length >= 3 ? `${parts.join(' ')} Z` : '';
}

// A printed mark: text or a picture, drawn 1000 units to the cubie so that
// font sizes and SVG images rasterize crisply, and laid onto its sticker by a transform.
const DECAL_SCALE = 1000;
function decalNode(decal: Decal, defs: SVGDefsElement): DecalNode {
  const group = el('g', { class: 'decal' });
  let film: StickerFilm | null = null;
  if (decal.cutout) {
    const scaled: Vec2[] = decal.cutout.points.map(([x, y]) => [x * DECAL_SCALE, y * DECAL_SCALE]);
    const d = roundedPath(scaled, decal.cutout.radius * DECAL_SCALE);
    const radius = Math.max(...scaled.map(([x, y]) => Math.hypot(x, y)));
    const id = defs.childElementCount;
    const clipId = `sticker-clip-${id}`;
    const sheenId = `sticker-sheen-${id}`;
    const clip = el('clipPath', { id: clipId });
    clip.append(el('path', { d }));
    const sheen = el('linearGradient', { id: sheenId, gradientUnits: 'userSpaceOnUse' });
    sheen.append(
      el('stop', { offset: 0, 'stop-color': '#fff', 'stop-opacity': 0.06 }),
      el('stop', { offset: 0.52, 'stop-color': '#fff', 'stop-opacity': 0.015 }),
      el('stop', { offset: 1, 'stop-color': '#ebe6dc', 'stop-opacity': 0.025 }),
    );
    defs.append(clip, sheen);

    const filmGroup = el('g', { class: 'sticker-film' });
    const body = el('path', { class: 'film-body', d, fill: `url(#${sheenId})` });
    const bevel = el('g', { 'clip-path': `url(#${clipId})` });
    const shadow = el('path', { class: 'film-shadow', d, fill: 'none', 'stroke-width': 5.5, 'stroke-linejoin': 'round' });
    const highlight = el('path', { class: 'film-highlight', d, fill: 'none', 'stroke-width': 5.5, 'stroke-linejoin': 'round' });
    const edge = el('path', { class: 'film-edge', d, fill: 'none', 'stroke-width': 2.2, 'stroke-linejoin': 'round' });
    bevel.append(shadow, highlight);
    filmGroup.append(body, bevel, edge);
    group.append(filmGroup);
    film = { sheen, highlight, shadow, radius };
  }
  if ('svg' in decal) {
    const w = decal.width * DECAL_SCALE, h = decal.height * DECAL_SCALE;
    const doc = new DOMParser().parseFromString(decal.svg.replaceAll('#14161b', 'currentColor'), 'image/svg+xml');
    const root = doc.documentElement;
    const [vx = 0, vy = 0, vw = w, vh = h] = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
    const sx = w / (vw || 1), sy = h / (vh || 1);
    const art = el('g', {
      transform: `translate(${(-w / 2 - vx * sx).toFixed(2)} ${(-h / 2 - vy * sy).toFixed(2)}) scale(${sx.toFixed(4)} ${sy.toFixed(4)})`,
    });
    for (const child of [...root.children]) art.append(document.importNode(child, true));
    group.append(art);
  } else {
    const label = el('text', {
      class: decal.style, 'font-size': decal.size * DECAL_SCALE, 'text-anchor': 'middle', 'dominant-baseline': 'central',
    });
    label.textContent = decal.text;
    group.append(label);
  }
  return { group, film };
}

export class Renderer {
  zoom = 1;
  focal = 0;   // pixels per unit of slope from the eye; 0 until the page has a size
  showLogos = true;

  readonly #svg: SVGSVGElement;
  readonly #puzzle: Puzzle;
  readonly #shadow = el('g', { class: 'shadow' });
  readonly #ambient = el('ellipse', { class: 'ambient' });
  readonly #contact = el('ellipse', { class: 'contact' });
  readonly #gradients = el('defs');
  readonly #root = el('g', { class: 'pieces' });
  readonly #nodes: PieceNode[];
  #theme: ThemeName = 'white';
  #order: number[] = [];
  #size = 0;
  // Deduplicated vertices of each piece, for fast shadow and silhouette bounds.
  readonly #corners: Vec3[][];
  // The middle of each piece, in its own coordinates, to tumble it about.
  readonly #middles: Vec3[];
  // How solid each piece and the shadow were drawn last, so as to write only what changes.
  readonly #solid: number[];
  // Where each piece was when it was last drawn, and the finish, size and
  // marks it was drawn with. A piece that has not moved since is not drawn
  // again: while a layer turns, that is every piece outside it.
  readonly #drawn: ({ world: Mat3; shift: Vec3 } | null)[];
  #drawnWith = '';
  #shade = -1;
  #contactShade = -1;
  // The transforms of the scene drawn last, for hit testing.
  #last: {
    toView: Mat3; layerView: Mat3[]; axis: number; explode: number;
    staged: readonly Staged[] | null; offset: Vec3 | null;
  };

  constructor(svg: SVGSVGElement, puzzle: Puzzle) {
    this.#svg = svg;
    this.#puzzle = puzzle;
    const identity = mat3.identity();
    this.#last = { toView: identity, layerView: [identity, identity, identity], axis: 1, explode: 0, staged: null, offset: null };
    this.#corners = puzzle.pieces.map((piece) => {
      const unique: Vec3[] = [];
      for (const face of piece.faces) {
        for (const v of face.verts) {
          if (!unique.some((u) => Math.abs(u[0] - v[0]) < 1e-4 && Math.abs(u[1] - v[1]) < 1e-4 && Math.abs(u[2] - v[2]) < 1e-4)) {
            unique.push(v);
          }
        }
      }
      return unique;
    });
    this.#middles = this.#corners.map((corners) => scale(corners.reduce(add), 1 / corners.length));
    this.#solid = puzzle.pieces.map(() => 1);
    this.#drawn = puzzle.pieces.map(() => null);
    // Smooth Gaussian-like radial falloff shared by both shadow layers: zero blur filter cost.
    const shadowGrad = el('radialGradient', { id: 'shadow-fill' });
    for (const [offset, opacity] of [[0, 1], [0.25, 0.78], [0.5, 0.42], [0.75, 0.13], [1, 0]]) {
      shadowGrad.append(el('stop', { offset, 'stop-color': '#000', 'stop-opacity': opacity }));
    }
    this.#gradients.append(shadowGrad);
    this.#shadow.append(this.#ambient, this.#contact);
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
        return { under: part('rim', f), side: part('rim', f), top: part(name, f), mode: '', fill: '', rim: '', gradient: null, colours: [], ends: [], lean };
      };
      const faces = piece.faces.map((face, f): FaceNode => ({
        body: part('body', f),
        shown: true,
        fill: '',
        plate: face.plate && tile('plate', f),
        sticker: face.sticker && tile('sticker', f),
        bevels: (face.bevelled?.bevels ?? []).map((): BevelNode => ({ polygon: part('bevel', f), gradient: null, shown: true, fill: '', colours: [], ends: [] })),
        decal: face.decal && decalNode(face.decal, this.#gradients),
        decalShown: null,
      }));
      const plates = faces.flatMap((node) => (node.plate ? [node.plate] : []));
      const stickers = faces.flatMap((node) => (node.sticker ? [node.sticker] : []));
      group.append(
        ...[...plates, ...stickers].map((node) => node.under),
        ...faces.map((node) => node.body),
        ...plates.map((node) => node.side),
        ...faces.flatMap((node) => node.bevels.map((b) => b.polygon)),
        ...plates.map((node) => node.top),
        ...stickers.flatMap((node) => [node.side, node.top]),
        ...faces.flatMap((node) => (node.decal ? [node.decal.group] : [])),
      );
      this.#root.append(group);
      return { group, faces };
    });
    this.setTheme(this.#theme);
    this.resize();
  }

  get theme(): ThemeName { return this.#theme; }
  // How many pixels a cubie is across, at the middle of the picture.
  get unit(): number { return this.focal / CAMERA; }

  // The finish is also written on the <svg>, for the stylesheet to key off.
  setTheme(name: ThemeName): void {
    this.#theme = name;
    this.#svg.dataset.theme = name;
    // Bevels belong to plated finishes, which show the ones they need.
    for (const { faces } of this.#nodes) {
      for (const node of faces) {
        for (const bevel of node.bevels) {
          bevel.shown = false;
          show(bevel.polygon, false);
        }
      }
    }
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
  }

  // View space (x right, y up, z towards the eye) → screen, relative to centre.
  project(p: Vec3): Vec2 {
    const s = this.focal / (CAMERA - p[2]);
    return [p[0] * s, -p[1] * s];
  }

  render({ view, axis, angles, explode, staged = undefined, offset = undefined, shadow = 1 }: Scene): void {
    const pieces = this.#puzzle.pieces;
    const toView = mat3.mul(view, this.#puzzle.frame);
    const layerRot = angles.map((a) => mat3.rotation(AXES[axis], a));
    const layerView = layerRot.map((r) => mat3.mul(toView, r));
    this.#last = { toView, layerView, axis, explode, staged: staged ?? null, offset: offset ?? null };

    // Staged pieces are each spread their own distance; order them as for the average of it.
    const apart = staged ? staged.reduce((sum, part) => sum + part.spread, 0) / staged.length : explode;
    this.#reorder(this.#paintOrder(axis, layerRot, mat3.apply(mat3.transpose(toView), EYE), apart));

    // Project visible piece corners onto a horizontal floor plane so two clean
    // radial-gradient ellipses (wide ambient + proximity-weighted contact core)
    // track the puzzle's true footprint, tilt, and lowest mass with zero blur cost.
    const floorY = FLOOR_Y - apart * 0.7;
    const cx = offset?.[0] ?? 0, cz = offset?.[2] ?? 0;
    const shadowSamples: { x: number; y: number; h: number; w: number }[] = [];
    let solidSum = 0;
    let minH = Infinity;

    const theme: Theme = THEMES[this.#theme];
    const drawnWith = `${this.#theme} ${this.focal} ${this.showLogos}`;
    if (drawnWith !== this.#drawnWith) {
      this.#drawnWith = drawnWith;
      this.#drawn.fill(null);
    }
    pieces.forEach((piece, p) => {
      const { world, shift } = this.#placement(piece, p);
      // A piece is as solid as it is staged to be, and not drawn at all once
      // it comes so near the eye that it would be drawn inside out.
      const near = add(mat3.apply(world, this.#middles[p]), shift)[2] > CAMERA - 3;
      const solid = near ? 0 : staged?.[p]?.opacity ?? 1;
      if (solid !== this.#solid[p]) {
        this.#solid[p] = solid;
        this.#nodes[p].group.style.opacity = solid === 1 ? '' : solid.toFixed(3);
      }
      if (solid > 0 && shadow > 1e-3) {
        solidSum += solid;
        for (const v of this.#corners[p]) {
          const q = add(mat3.apply(world, v), shift);
          const h = Math.max(0, q[1] - floorY);
          if (h < minH) minH = h;
          const sx = cx + (q[0] + SHADOW_SLANT_X * h - cx) * solid;
          const sz = Math.min(cz + (q[2] + SHADOW_SLANT_Z * h - cz) * solid, CAMERA - 3);
          const [px, py] = this.project([sx, floorY, sz]);
          shadowSamples.push({ x: px, y: py, h, w: solid });
        }
      }
      const drawn = this.#drawn[p];
      if (drawn && same(drawn.world, world) && same(drawn.shift, shift)) return;
      this.#drawn[p] = { world, shift };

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
          const showDecal = marked && this.showLogos;
          if (showDecal !== node.decalShown) {
            node.decalShown = showDecal;
            node.decal.group.style.display = showDecal ? '' : 'none';
          }
          if (showDecal) this.#layDecal(node.decal, face.decal, 'mirror' in theme, world, lit, screen);
        }
      });
    });

    const meanSolid = solidSum / pieces.length;
    const shade = clamp(shadow * (0.45 + 0.55 * meanSolid) / (1 + apart * 0.65), 0, 1);
    const visible = shade > 1e-3 && shadowSamples.length >= 3;
    show(this.#shadow, visible);
    if (visible) {
      this.#updateShadow(shadowSamples, minH, apart, shade);
    }
  }

  #updateShadow(
    samples: readonly { x: number; y: number; h: number; w: number }[],
    minH: number,
    apart: number,
    shade: number,
  ): void {
    // 1. Ambient ellipse: oriented along the footprint's principal axes, sized
    //    to the true projected span so it stretches, shifts, and tilts cleanly.
    let wSum = 0, mx = 0, my = 0;
    for (const s of samples) { wSum += s.w; mx += s.w * s.x; my += s.w * s.y; }
    mx /= wSum; my /= wSum;

    let cxx = 0, cyy = 0, cxy = 0;
    for (const s of samples) {
      const dx = s.x - mx, dy = s.y - my;
      cxx += s.w * dx * dx;
      cyy += s.w * dy * dy;
      cxy += s.w * dx * dy;
    }
    const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const cos = Math.cos(angle), sin = Math.sin(angle);

    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    // 2. Contact core: weighted exponentially toward vertices nearest the floor,
    //    tracking whichever corner or wedge dips lowest beneath the puzzle.
    let nwSum = 0, nx = 0, ny = 0;
    for (const s of samples) {
      const dx = s.x - mx, dy = s.y - my;
      const u = dx * cos + dy * sin;
      const v = -dx * sin + dy * cos;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      const nw = s.w * Math.exp(-2.1 * (s.h - minH));
      nwSum += nw; nx += nw * s.x; ny += nw * s.y;
    }
    nx /= nwSum; ny /= nwSum;

    let nVarU = 0, nVarV = 0;
    for (const s of samples) {
      const nw = s.w * Math.exp(-2.1 * (s.h - minH));
      const dx = s.x - nx, dy = s.y - ny;
      const u = dx * cos + dy * sin;
      const v = -dx * sin + dy * cos;
      nVarU += nw * u * u;
      nVarV += nw * v * v;
    }

    const unit = this.unit;
    const midU = (minU + maxU) / 2, midV = (minV + maxV) / 2;
    const acx = mx + midU * cos - midV * sin;
    const acy = my + midU * sin + midV * cos;
    // The 5-stop Gaussian gradient reaches ~13% at 75% radius, so sizing just
    // outside the geometric footprint matches a soft overhead studio light tent.
    const arx = Math.max(unit * 0.7, (maxU - minU) * 0.62);
    const ary = Math.max(unit * 0.2, (maxV - minV) * 0.58);
    const deg = (angle / DEG).toFixed(2);

    this.#ambient.setAttribute('transform', `translate(${acx.toFixed(1)} ${acy.toFixed(1)}) rotate(${deg})`);
    this.#ambient.setAttribute('rx', arx.toFixed(1));
    this.#ambient.setAttribute('ry', ary.toFixed(1));

    const nrx = clamp(Math.sqrt(nVarU / nwSum) * 2.2, unit * 0.9, arx * 0.85);
    const nry = clamp(Math.sqrt(nVarV / nwSum) * 2.0, unit * 0.24, ary * 0.82);
    this.#contact.setAttribute('transform', `translate(${nx.toFixed(1)} ${ny.toFixed(1)}) rotate(${deg})`);
    this.#contact.setAttribute('rx', nrx.toFixed(1));
    this.#contact.setAttribute('ry', nry.toFixed(1));

    // Closer mass deepens the contact core subtly; exploding softens it away.
    const nearFactor = clamp(Math.exp(-0.45 * minH) / (1 + apart * 1.4), 0, 1);
    if (Math.abs(nearFactor - this.#contactShade) > 1e-3) {
      this.#contactShade = nearFactor;
      this.#contact.style.opacity = (0.22 * nearFactor).toFixed(3);
    }
    if (Math.abs(shade - this.#shade) > 1e-3) {
      this.#shade = shade;
      this.#shadow.style.opacity = shade >= 0.999 ? '' : shade.toFixed(3);
    }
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

  // Send a subtle silhouette echo outwards from behind the puzzle: two faint,
  // clean outer contours expanding and dissolving as the pieces pulse.
  ghosts(): void {
    const corners = this.#puzzle.pieces.flatMap((piece, p) => {
      if (this.#solid[p] === 0) return [];
      const { world, shift } = this.#placement(piece, p);
      return this.#corners[p].map((v) => this.project(add(mat3.apply(world, v), shift)));
    });
    if (corners.length < 3) return;
    const outline = roundedPath(hull(corners), 3.5);
    for (let wave = 0; wave < 2; wave++) {
      const ghost = el('path', { class: 'ghost', d: outline });
      ghost.style.setProperty('--wave', String(wave));
      ghost.addEventListener('animationend', () => ghost.remove(), { once: true });
      this.#root.before(ghost);
    }
  }

  clearGhosts(): void {
    for (const node of this.#svg.querySelectorAll('.ghost')) node.remove();
  }

  #paintBody(node: FaceNode, fill: string, stroke = fill): void {
    node.fill = fill;
    node.body.setAttribute('fill', fill);
    node.body.setAttribute('stroke', stroke);
  }

  // A plated face: its flat top as a mirror with rounded corners, and curved
  // chrome fillets wrapping every edge and corner. Along a cut, the recessed
  // face underneath shows darkly in the narrow seam and rounded corner crevices.
  #drawPlated(
    node: FaceNode, face: Face, world: Mat3, shift: Vec3, normal: Vec3, shown: boolean, look: Surroundings,
  ): void {
    const place = (v: Vec3) => add(mat3.apply(world, v), shift);
    const colourAt = (corners: readonly Vec3[], facing: Vec3) =>
      look(reflect(normalize(sub(scale(corners.reduce(add), 1 / corners.length), EYE)), facing));
    const plate = node.plate;
    const lean = plate ? mat3.apply(world, plate.lean) : NONE;
    const tilted = normalize(add(normal, lean));
    const shape = face.bevelled;
    const hasBevels = shape.bevels.length > 0;
    if (shown) {
      const raw = colourAt(face.verts.map(place), tilted);
      const tone = rgb(hasBevels ? scale(raw, 0.16) : raw);
      if (tone !== node.fill) this.#paintBody(node, tone, hasBevels ? 'none' : tone);
    }
    if (!shape) return;
    if (plate) {
      // Only its top, as a mirror. (These are set here, not by #drawTile.)
      const mode = shown ? 'mirror' : 'mirror-hidden';
      if (mode !== plate.mode) {
        plate.mode = mode;
        show(plate.side, false);
        show(plate.under, false);
        show(plate.top, shown);
      }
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
      const bnode = node.bevels[k];
      const slope = normalize(add(mat3.apply(world, bevel.normal), lean));
      const first = place(bevel.quad[0]);
      const visible = dot(slope, sub(EYE, first)) > 1e-6;
      if (visible !== bnode.shown) {
        bnode.shown = visible;
        show(bnode.polygon, visible);
      }
      if (!visible) return;
      const screenCorners = bevel.quad.map((v, i) => this.project(i ? place(v) : first));
      const mid = scale(add(place(bevel.brow), place(bevel.foot)), 0.5);
      const outward = mat3.apply(world, bevel.outward);
      const fill = this.#fillet(bnode, screenCorners, mid, tilted, outward, bevel, look);
      if (fill !== bnode.fill) {
        bnode.fill = fill;
        bnode.polygon.setAttribute('fill', fill);
        bnode.polygon.setAttribute('stroke', fill);
      }
      bnode.polygon.setAttribute('points', path(screenCorners));
    });
  }

  // Curved chrome gradient across a rounded edge or corner fillet. Sweeps the
  // reflected normal continuously from the flat face (0°) to 45° on a shell
  // edge (where the neighbouring face continues seamlessly to 90°) or 82° on
  // a cut edge plunging down into the narrow seam between pieces. The 2D
  // gradient vector is taken perpendicular to the projected crown edge so its
  // reflection bands run strictly parallel to the edge at any viewing angle.
  #fillet(
    node: BevelNode,
    screenCorners: readonly Vec2[],
    mid: Vec3,
    normal: Vec3,
    outward: Vec3,
    bevel: Bevel,
    look: Surroundings,
  ): string {
    // quad is [f0, f1, b1, b0] (4 verts) or [f0, b1, b0] (3 verts at sharp shell corners).
    const n = screenCorners.length;
    const b0 = screenCorners[n - 1], b1 = screenCorners[n - 2];
    const f0 = screenCorners[0], f1 = n === 4 ? screenCorners[1] : f0;
    const bMid: Vec2 = [(b0[0] + b1[0]) / 2, (b0[1] + b1[1]) / 2];
    const fMid: Vec2 = [(f0[0] + f1[0]) / 2, (f0[1] + f1[1]) / 2];
    const ex = b1[0] - b0[0], ey = b1[1] - b0[1], eLen = Math.hypot(ex, ey);
    let gx: number, gy: number;
    if (eLen > 0.2) {
      const nx = -ey / eLen, ny = ex / eLen;
      const span = (fMid[0] - bMid[0]) * nx + (fMid[1] - bMid[1]) * ny;
      gx = nx * span;
      gy = ny * span;
    } else {
      gx = fMid[0] - bMid[0];
      gy = fMid[1] - bMid[1];
    }
    const ray = normalize(sub(mid, EYE));
    if (Math.hypot(gx, gy) < 0.2) {
      const slope = normalize(add(normal, outward));
      return rgb(scale(look(reflect(ray, slope)), 1 - bevel.cut * 0.25));
    }
    if (!node.gradient) {
      node.gradient = el('linearGradient', {
        id: `fillet-${this.#gradients.childElementCount}`,
        gradientUnits: 'userSpaceOnUse',
      });
      for (const offset of FILLET_STOPS) node.gradient.append(el('stop', { offset }));
      this.#gradients.append(node.gradient);
    }
    ends(node.gradient, node.ends, [bMid[0], bMid[1], bMid[0] + gx, bMid[1] + gy]);

    const sweep = (45 + 37 * bevel.cut) * DEG;
    const stops = node.gradient.children;
    FILLET_STOPS.forEach((t, i) => {
      const angle = sweep * t;
      const facing = normalize(add(scale(normal, Math.cos(angle)), scale(outward, Math.sin(angle))));
      const ao = 1 - bevel.cut * 0.68 * smooth(0.50, 1, t);
      const colour = rgb(scale(look(reflect(ray, facing)), ao));
      if (colour !== node.colours[i]) {
        node.colours[i] = colour;
        stops[i].setAttribute('stop-color', colour);
      }
    });
    return `url(#${node.gradient.id})`;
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
    ends(node.gradient, node.ends, [x1, y1, x2, y2]);
    const stops = node.gradient.children;
    [seen[low], sees(middle), seen[high]].forEach((direction, i) => {
      const colour = rgb(look(direction));
      if (colour !== node.colours[i]) {
        node.colours[i] = colour;
        stops[i].setAttribute('stop-color', colour);
      }
    });
    return `url(#${node.gradient.id})`;
  }

  // SVG transforms are flat, so approximate the perspective at the mark's
  // own spot: where its centre lands, and how a small step along and down
  // the sticker moves on screen. Also orient the clear die-cut vinyl
  // sticker's sheen and edge catch-light to the light direction.
  #layDecal(node: DecalNode, decal: Decal, plated: boolean, world: Mat3, lit: number, screen: Projector): void {
    const origin = plated ? decal.platedOrigin : decal.origin;
    const step = 0.1, k = step * DECAL_SCALE;
    const o = screen(origin);
    const a = screen(add(origin, scale(decal.across, step)));
    const d = screen(add(origin, scale(decal.down, step)));
    const matrix = [(a[0] - o[0]) / k, (a[1] - o[1]) / k, (d[0] - o[0]) / k, (d[1] - o[1]) / k, o[0], o[1]];
    node.group.setAttribute('transform', `matrix(${matrix.map((n) => n.toFixed(4)).join(' ')})`);
    if (!node.film) return;
    const lx = dot(mat3.apply(world, decal.across), LIGHT);
    const ly = dot(mat3.apply(world, decal.down), LIGHT);
    const len = Math.hypot(lx, ly);
    const [dx, dy] = len > 1e-4 ? [lx / len, ly / len] : [-0.6, -0.8];
    const bevel = 3.0;
    node.film.highlight.setAttribute('transform', `translate(${(-dx * bevel).toFixed(2)} ${(-dy * bevel).toFixed(2)})`);
    node.film.shadow.setAttribute('transform', `translate(${(dx * bevel).toFixed(2)} ${(dy * bevel).toFixed(2)})`);
    const r = node.film.radius;
    node.film.sheen.setAttribute('x1', (dx * r).toFixed(1));
    node.film.sheen.setAttribute('y1', (dy * r).toFixed(1));
    node.film.sheen.setAttribute('x2', (-dx * r).toFixed(1));
    node.film.sheen.setAttribute('y2', (-dy * r).toFixed(1));
    const dark = this.#theme === 'black';
    node.film.sheen.children[0].setAttribute('stop-opacity', (dark ? 0.008 + 0.016 * lit : 0.03 + 0.05 * lit).toFixed(3));
    node.film.sheen.children[1].setAttribute('stop-opacity', dark ? '0.004' : '0.015');
    node.film.sheen.children[2].setAttribute('stop-opacity', dark ? '0.006' : '0.025');
  }

  // Rotation and translation taking a piece's own coordinates to view space.
  #placement(piece: Piece, p: number): { world: Mat3; shift: Vec3 } {
    const { toView, layerView, axis, explode, staged, offset } = this.#last;
    const layer = layerView[piece.pos[axis] + 1];
    const part = staged?.[p];
    const spread = part ? part.spread : explode;
    let world = mat3.mul(layer, piece.rot);
    let shift = spread ? mat3.apply(layer, scale(piece.pos, spread)) : NONE;
    if (part?.tumble) {
      // Turned about its own middle: turn it about the puzzle's, then carry
      // it back to where its middle was.
      const middle = mat3.apply(piece.rot, this.#middles[p]);
      world = mat3.mul(layer, mat3.mul(part.tumble, piece.rot));
      shift = add(shift, mat3.apply(layer, sub(middle, mat3.apply(part.tumble, middle))));
    }
    if (part?.turn) {
      // Small rotation about the puzzle's centre in mechanism space (e.g. blocked-layer tension).
      const turnView = mat3.mul(mat3.mul(toView, part.turn), mat3.transpose(toView));
      world = mat3.mul(turnView, world);
      shift = mat3.apply(turnView, shift);
    }
    if (part?.nudge) {
      shift = add(shift, mat3.apply(toView, part.nudge));
    }
    return { world, shift: offset ? add(shift, offset) : shift };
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

  // Put the pieces in a new order, moving as few as it takes. Moving a piece
  // takes all of its hundreds of elements out of the page and puts them back,
  // so the pieces already in the right order relative to one another (the
  // longest run of them) stay where they are, and only the rest are moved.
  #reorder(order: number[]): void {
    if (order.every((p, i) => p === this.#order[i])) return;
    const was = new Map(this.#order.map((p, i) => [p, i]));
    const staying = new Set(steady(order.map((p) => was.get(p) ?? -1)).map((i) => order[i]));
    this.#order = order;
    // Back to front: each piece that moves goes just before the one after it.
    let after: SVGGElement | null = null;
    for (let i = order.length - 1; i >= 0; i--) {
      const { group } = this.#nodes[order[i]];
      if (!staying.has(order[i])) this.#root.insertBefore(group, after);
      after = group;
    }
  }

  // Where a screen point lands on a given face, in grid coordinates as drawn.
  hitPoint(p: number, f: number, x: number, y: number): Vec3 {
    const piece = this.#puzzle.pieces[p], face = piece.faces[f];
    const { world, shift } = this.#placement(piece, p);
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
