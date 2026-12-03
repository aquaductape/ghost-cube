// DevTools console inspector, modelled on Cuber (https://iamthecu.be/).
// Because the Ghost Cube has no face colours — every piece is solved by shape
// alone — `cube.inspect()` draws each face's actual sticker outlines behind
// piece IDs, while `cube.front.inspect()` and `cube.front.northEast.inspect()`
// print shaded ASCII diagrams in the greys of whichever finish is showing.

import { AXES, DEG, add, scale, dot, cross, normalize, clamp, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';
import type { Face } from './geometry';
import type { Piece, Puzzle } from './puzzle';
import type { ThemeName } from './renderer';
import { approach, centred, indented, pathOf, plain, pointed, print, rasterise, roomFor, ruled, stamp } from './ascii';
import type { Glyph, Hit, Line, Note, Pointer } from './ascii';

declare global {
  interface String {
    multiply(count: number): string;
  }
}

// Non-enumerable Cuber convenience so `'rdRD'.multiply(6)` works in DevTools.
if (!('multiply' in String.prototype)) {
  Object.defineProperty(String.prototype, 'multiply', {
    value(this: string, count: number): string {
      return this.repeat(Math.max(0, Math.floor(count)));
    },
    configurable: true,
    writable: true,
  });
}

// ───── Types & constants ─────

export interface Facing {
  axis: number;
  sign: number;
}

export interface FacingFrame {
  R: Facing;
  U: Facing;
  F: Facing;
}

export interface InspectableCube {
  readonly puzzle: Puzzle;
  readonly view: Mat3;
  readonly busy: boolean;
  readonly renderer: { readonly theme: ThemeName };
  facing(): FacingFrame;
  twist(notation: string, options?: { fast?: boolean }): unknown;
  twistSlice?(axis: number, layer: -1 | 0 | 1, turns?: number): unknown;
}

export type SliceName =
  | 'front' | 'up' | 'right' | 'down' | 'left' | 'back'
  | 'standing' | 'middle' | 'equator';

export type CompassName =
  | 'northWest' | 'north' | 'northEast'
  | 'west' | 'origin' | 'east'
  | 'southWest' | 'south' | 'southEast';

const COMPASS_SLOTS: readonly { name: CompassName; col: number; row: number }[] = [
  { name: 'northWest', col: -1, row: 1 },
  { name: 'north', col: 0, row: 1 },
  { name: 'northEast', col: 1, row: 1 },
  { name: 'west', col: -1, row: 0 },
  { name: 'origin', col: 0, row: 0 },
  { name: 'east', col: 1, row: 0 },
  { name: 'southWest', col: -1, row: -1 },
  { name: 'south', col: 0, row: -1 },
  { name: 'southEast', col: 1, row: -1 },
];

const SIDE_NAMES = ['Front', 'Up', 'Right', 'Down', 'Left', 'Back'] as const;
const POLYGON_NAMES: Record<number, string> = {
  3: 'TRIANGLE',
  4: 'QUAD',
  5: 'PENTAGON',
  6: 'HEXAGON',
  7: 'HEPTAGON',
};

const pad2 = (n: number): string => String(n).padStart(2, '0');
const signed = (n: number): string => (n > 0 ? `+${n}` : `${n}`);

// Canonical cube orientation:
//   Front (+F) = mechanism +Y (the offset layer carrying Meffert's & Adam)
//   Right (+R) = mechanism +X
//   Up    (+U) = mechanism -Z
// That puts Meffert's at front.northEast (02), Adam at front.east (05), and
// maps every solved front piece to Cuber's 00..08 addresses.
const CANONICAL_FRAME: FacingFrame = {
  R: { axis: 0, sign: 1 },
  U: { axis: 2, sign: -1 },
  F: { axis: 1, sign: 1 },
};

// Convert mechanism grid [x, y, z] to canonical [right, up, front] coordinates.
function canonicalCoords([x, y, z]: Vec3): Vec3 {
  return [x, -z, y];
}

// Cuber-style 00..26 addressing in canonical [right, up, front] space (13 = core):
// Front layer (y = +1) is 00..08, middle (y = 0) is 09..17, back (y = -1) is 18..26.
export function cellId(pos: Vec3): number {
  const [rx, ry, rz] = canonicalCoords(pos);
  return (1 - rz) * 9 + (1 - ry) * 3 + (rx + 1);
}

const axisVec = ({ axis, sign }: Facing): Vec3 => scale(AXES[axis], sign);
const negFacing = ({ axis, sign }: Facing): Facing => ({ axis, sign: -sign });

function faceArea(verts: readonly Vec3[]): number {
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i], b = verts[(i + 1) % verts.length];
    x += (a[1] - b[1]) * (a[2] + b[2]);
    y += (a[2] - b[2]) * (a[0] + b[0]);
    z += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return Math.hypot(x, y, z) / 2;
}

function decalTag(face: Face): string | null {
  if (!face.decal) return null;
  if (face.decal.name) return face.decal.name;
  return 'text' in face.decal ? face.decal.text : 'Logo';
}

function polygonLabel(face: Face): string {
  const n = face.verts.length;
  const base = POLYGON_NAMES[n] ?? `${n}-GON`;
  const tag = decalTag(face);
  return tag ? `${base} · ${tag}` : base;
}

function pieceMechRot(puzzle: Puzzle, piece: Piece): Mat3 {
  const angle = puzzle.baseAngle(1, piece.pos[1]);
  return angle ? mat3.mul(mat3.rotation(AXES[1], angle), piece.rot) : piece.rot;
}

// ───── Slice orientation math ─────

interface SliceBasis {
  name: SliceName;
  title: string;
  notation: string;
  right: Vec3;
  up: Vec3;
  out: Vec3;
  layer: -1 | 0 | 1;
  axis: number;
  sign: number;
}

function sliceBasis(facing: FacingFrame, name: SliceName): SliceBasis {
  const { R, U, F } = facing;
  const make = (
    title: string,
    notation: string,
    r: Facing,
    u: Facing,
    o: Facing,
    layer: -1 | 0 | 1,
  ): SliceBasis => ({
    name,
    title,
    notation,
    right: axisVec(r),
    up: axisVec(u),
    out: axisVec(o),
    layer,
    axis: o.axis,
    sign: o.sign,
  });

  switch (name) {
    case 'front': return make('Front', 'F', R, U, F, 1);
    case 'back': return make('Back', 'B', negFacing(R), U, negFacing(F), 1);
    case 'right': return make('Right', 'R', negFacing(F), U, R, 1);
    case 'left': return make('Left', 'L', F, U, negFacing(R), 1);
    case 'up': return make('Up', 'U', R, negFacing(F), U, 1);
    case 'down': return make('Down', 'D', R, F, negFacing(U), 1);
    case 'standing': return make('Standing', 'S', R, U, F, 0);
    case 'middle': return make('Middle', 'M', F, U, negFacing(R), 0);
    case 'equator': return make('Equator', 'E', R, F, negFacing(U), 0);
  }
}

function basisToMat3(right: Vec3, up: Vec3, out: Vec3): Mat3 {
  return [
    right[0], right[1], right[2],
    up[0], up[1], up[2],
    out[0], out[1], out[2],
  ];
}

// Side directions in view space: Front (+z), Up (+y), Right (+x), Down (-y), Left (-x), Back (-z).
const VIEW_SIDE_DIRS: readonly Vec3[] = [
  [0, 0, 1], [0, 1, 0], [1, 0, 0], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];

// Map each visible outer face of a piece to the closest of the 6 shell sides
// (in the default marks-in-front shell frame: +Y = Front, -Z = Up, +X = Right).
function shellFrontMat(puzzle: Puzzle): Mat3 {
  return mat3.mul(mat3.rotation(AXES[0], 90 * DEG), puzzle.frame);
}

function pieceSideFaces(cube: InspectableCube, piece: Piece): (Face | null)[] {
  const slots: (Face | null)[] = [null, null, null, null, null, null];
  const world = mat3.mul(shellFrontMat(cube.puzzle), pieceMechRot(cube.puzzle, piece));
  const outer = piece.faces.filter((f) => f.shell >= 0 && f.sticker !== null);
  const used = new Set<number>();
  // Assign strongest directional match first so orthogonal outer faces never collide.
  const pairs: { face: Face; side: number; score: number }[] = [];
  for (const face of outer) {
    const n = mat3.apply(world, face.normal);
    VIEW_SIDE_DIRS.forEach((dir, side) => pairs.push({ face, side, score: dot(n, dir) }));
  }
  pairs.sort((a, b) => b.score - a.score);
  const assigned = new Set<Face>();
  for (const { face, side, score } of pairs) {
    if (score <= 0 || assigned.has(face) || used.has(side)) continue;
    assigned.add(face);
    used.add(side);
    slots[side] = face;
  }
  return slots;
}

// ───── ASCII pictures ─────

// A sticker's character in a picture, by the side it faces: Front, Up, Right,
// Down, Left, Back. Different inks on different faces are what give a flat
// grid of characters its depth.
const SIDE_INKS = ['#', '=', '%', '~', '+', 'x'] as const;
const PLASTIC = '.', CUT = ':';
const LEGEND = `${SIDE_INKS.slice(0, 5).join(' ')} stickers, by the way they face   ${PLASTIC} plastic   ${CUT} cut face`;

// What reads as a face's sticker: the sticker, or its plated top where a finish has none.
function stickerOf(cube: InspectableCube): (face: Face) => readonly Vec3[] | null {
  const plated = cube.renderer.theme === 'silver';
  return (face) => (face.shell < 0 ? null : plated ? face.bevelled.top : face.sticker?.top ?? null);
}

// What each character cell sees of some pieces, looking straight down
// `toView`'s z axis.
function castPieces(cube: InspectableCube, pieces: readonly Piece[], toView: Mat3, scale: number): (Hit | null)[][] {
  const { puzzle } = cube;
  return rasterise(pieces, (piece) => mat3.mul(toView, pieceMechRot(puzzle, piece)), scale, stickerOf(cube));
}

// The stickers a piece shows when seen straight down `toView`'s z axis: the
// outline of each, flat, in the puzzle's own units with y up.
//
// The piece is taken as it sits in the mechanism, without the turn that an
// offset layer has. That turn changes nothing about which piece is where or
// which way round it is, so a face drawn from these is the same face whether
// the layers are offset or aligned.
function stickersShowing(cube: InspectableCube, piece: Piece, toView: Mat3): Vec2[][] {
  const world = mat3.mul(toView, piece.rot);
  const top = stickerOf(cube);
  return piece.faces.flatMap((face) => {
    const outline = top(face);
    if (!outline || mat3.apply(world, face.normal)[2] <= 1e-4) return [];   // no sticker, or facing away
    return [outline.map((v): Vec2 => { const [x, y] = mat3.apply(world, v); return [x, y]; })];
  });
}

// A view of one piece from outside the puzzle, turned so that every one of
// its stickered faces shows: looking back along the sum of their normals,
// nudged towards the usual front-up-right corner so that a piece with a
// single sticker is not seen dead flat.
function showingView(cube: InspectableCube, piece: Piece): Mat3 {
  const frame = shellFrontMat(cube.puzzle);
  const turned = mat3.mul(frame, pieceMechRot(cube.puzzle, piece));
  const usual = normalize([0.43, 0.41, 0.81]);
  const towards = normalize(piece.faces
    .filter((face) => face.shell >= 0 && face.sticker)
    .map((face) => mat3.apply(turned, face.normal))
    .reduce(add, scale(usual, 0.35)));
  // Keep the puzzle's up at the top of the page, unless looking along it.
  const hint: Vec3 = Math.abs(towards[1]) > 0.9 ? [0, 0, -Math.sign(towards[1])] : [0, 1, 0];
  const across = normalize(cross(hint, towards));
  return mat3.mul([...across, ...cross(towards, across), ...towards], frame);
}

// ───── Shade ─────

// Every piece is printed on a background, in the puzzle's own colours, which
// is to say none: greys, from the range that whichever finish is showing has
// for each part of a piece.

type Part = 'sticker' | 'plastic' | 'cut';
const partOf = ({ face, sticker }: Hit): Part => (sticker ? 'sticker' : face.shell >= 0 ? 'plastic' : 'cut');

// The greys of each finish, darkest to lightest, for each part of a piece.
const TONES: Record<ThemeName, Record<Part, readonly [dark: number, light: number]>> = {
  white: { sticker: [0.56, 0.96], plastic: [0.13, 0.33], cut: [0.07, 0.19] },
  black: { sticker: [0.12, 0.42], plastic: [0.72, 0.97], cut: [0.52, 0.72] },
  silver: { sticker: [0.56, 0.97], plastic: [0.3, 0.5], cut: [0.16, 0.28] },
};

// How far up those ranges a piece sits, 0 to 1: the shade it carries with it
// wherever it goes. Edges take the three lower shades, corners and centres
// the three upper ones. An edge only ever has corners and centres beside it,
// so however the puzzle is scrambled, two pieces that touch differ clearly.
function levelOf(piece: Piece): number {
  const [x, y, z] = piece.home;
  const variant = (((x + 2 * y + z) % 3) + 3) % 3;
  return piece.type === 'edge' ? variant * 0.2 : 0.7 + variant * 0.15;
}

// Where a piece drawn on its own is lit from: just over the viewer's left shoulder.
const LAMP: Vec3 = normalize([-0.3, 0.5, 0.81]);

// The CSS for one character of a part of a piece: a grey background, `level`
// of the way up that part's range, and the character itself in a nearby grey
// so that it reads as texture.
function shade(theme: ThemeName, level: number, part: Part, lettered: boolean, normal: Vec3 | null = null): string {
  const [dark, pale] = TONES[theme][part];
  const turned = normal ? (0.5 + 0.5 * dot(normal, LAMP) - 0.9) * 0.8 : 0;
  return toned(clamp(dark + (pale - dark) * (level + turned), 0.05, 0.98), lettered);
}

// In a picture of several pieces, each is in its own shade, to tell them apart.
const tint = (theme: ThemeName, piece: Piece, part: Part, lettered = false): string =>
  shade(theme, levelOf(piece), part, lettered);

// A piece drawn on its own has nothing to be told apart from, so every piece
// is drawn in the same greys, the lightest of each range, and what gives it
// depth is the lamp.
const alone = (theme: ThemeName, part: Part, normal: Vec3, lettered = false): string =>
  shade(theme, 1, part, lettered, normal);

const inkOn = (light: number): number => light + (light > 0.55 ? -0.2 : 0.17);

function toned(light: number, lettered: boolean): string {
  const pen = lettered ? (light > 0.55 ? 0.15 : 0.97) : inkOn(light);
  return `background:oklch(${light.toFixed(2)} 0 0);color:oklch(${pen.toFixed(2)} 0 0);padding:1px 1px 2px 0;margin:0 -1px -1px 0;`;
}

// Draw some pieces in characters, seen straight down `toView`'s z axis, each
// on its own background. `ink` picks the character for whatever each cell
// lands on; with `labelled`, each piece's ID is written over the middle of
// what shows of it.
function drawPieces(
  cube: InspectableCube,
  pieces: readonly Piece[],
  toView: Mat3,
  scale: number,
  ink: (hit: Hit) => string,
  labelled = false,
): Line[] {
  const cells = castPieces(cube, pieces, toView, scale);
  const text = cells.map((row) => row.map((hit) => (hit ? ink(hit) : ' ')));
  const named = cells.map((row) => row.map((): Piece | null => null));   // whose ID covers each cell
  if (labelled) {
    for (const piece of pieces) {
      // Prefer the middle of its stickers; failing that, of anything of it in view.
      for (const wanted of [true, false]) {
        let count = 0, column = 0, row = 0;
        cells.forEach((line, r) => line.forEach((hit, c) => {
          if (hit?.piece === piece && (hit.sticker || !wanted)) { count++; column += c; row += r; }
        }));
        if (!count) continue;
        const label = ` ${pad2(cellId(piece.home))} `;
        const start = Math.round(column / count - label.length / 2), at = Math.round(row / count);
        [...label].forEach((char, i) => {
          if (text[at]?.[start + i] === undefined) return;
          text[at][start + i] = char;
          named[at][start + i] = piece;
        });
        break;
      }
    }
  }
  const { theme } = cube.renderer;
  return cells.map((row, r) => row.map((hit, c): Glyph => {
    const owner = named[r][c];
    // An ID keeps the shade under it, unless it has strayed off its own piece.
    const style = owner && hit?.piece !== owner ? tint(theme, owner, 'sticker', true)
      : hit ? tint(theme, hit.piece, partOf(hit), !!owner) : '';
    return { char: text[r][c], style };
  }));
}

// Ink a sticker by whichever way its face mostly points in the picture.
function facingInk({ face, sticker, normal }: Hit): string {
  if (!sticker) return face.shell >= 0 ? PLASTIC : CUT;
  let side = 0;
  VIEW_SIDE_DIRS.forEach((direction, i) => { if (dot(normal, direction) > dot(normal, VIEW_SIDE_DIRS[side])) side = i; });
  return SIDE_INKS[side];
}

// ───── Faces drawn small ─────

// In the overview a face gets only a few lines, which is too few characters
// to make the shape of anything out of. So there the face is drawn: each
// line is a run of spaces that has, as its background, the strip that falls
// on it of a drawing of the stickers that show. The one thing written in
// characters is each piece's ID, in small characters over the drawing. Where
// a console will not show the drawing, the IDs are still there, three to a
// line.
//
// A console may lay styled runs out as plain inline text or as boxes in the
// line, and padding means different things to the two, so a strip uses
// none. Its spaces are instead large enough that their own background is a
// whole line tall, and the line height is set a touch under that: the strips
// then meet, or overlap by a hair, either way.

const ADVANCE = 0.6;                // how wide a character is, in its own ems
const FILLS = 1.13;                 // the line height, in a run's ems, that its background just covers
const LINE = 1.6;                   // the height of a line of the drawing, in the console's ems
const WIDE = LINE / FILLS;          // the size of a strip's spaces, in the console's ems
const SQUARE = FILLS / ADVANCE;     // how many of those spaces wide a line is tall
const SMALL = 0.8;                  // the size of an ID's characters, in the console's ems
const EDGE = 0.4;                   // the margin of an ID's label, in those characters
const STEP = 2;                     // lines from one row of IDs to the next
const APART = 0.2;                  // how far each piece is moved out from the next, in units
const SCALE = STEP / (1 + APART);   // lines to one unit of the puzzle, so that a place is STEP lines tall
// How far down a line the middle of an ID's characters comes: their baseline
// is the strip's, and they stand about three quarters of an em above it.
const LETTERS = ((FILLS - 1.164) / 2 + 0.928) / FILLS - (0.73 * SMALL) / 2 / LINE;

// The one grey of each finish's stickers, where they are not told apart by shade.
const FLAT: Record<ThemeName, number> = { white: 0.9, black: 0.16, silver: 0.78 };

// A grey of a given lightness as a hex colour, which a drawing can use anywhere.
function hexGrey(light: number): string {
  const linear = clamp(light, 0, 1) ** 3;
  const level = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
  return `#${Math.round(level * 255).toString(16).padStart(2, '0').repeat(3)}`;
}

// The CSS for one line of a drawing `width` spaces wide: the strip that falls
// on `row` of some outlines, which are in spaces across and lines down. The
// drawing is in hundredths of those and stretches to the line, whatever size
// that is on screen. Stickers are edged in the grey their ink would be, so
// that a finish whose stickers are near the colour of the console still shows.
function strip(theme: ThemeName, outlines: readonly (readonly Vec2[])[], row: number, width: number): string {
  const set = `font-size:${WIDE.toFixed(3)}em;line-height:${FILLS};`;
  if (!outlines.length) return set;
  const light = FLAT[theme];
  const path = outlines
    .map((outline) => `M${outline.map(([x, y]) => `${Math.round(x * 100)} ${Math.round(y * 100)}`).join('L')}Z`)
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 ${row * 100} ${width * 100} 100" preserveAspectRatio="none">`
    + `<path d="${path}" fill="${hexGrey(light)}" stroke="${hexGrey(inkOn(light))}" vector-effect="non-scaling-stroke"/></svg>`;
  return `${set}background:url("data:image/svg+xml;base64,${btoa(svg)}") 0 0/100% 100% no-repeat;`;
}

// The CSS that writes an ID as a label over the strip it follows: small, and
// pulled back from where the line has got to by `from` of its characters,
// then pushed on again, so that whatever comes next starts where it would
// have. The label is `width` characters wide, margins and all.
//
// The label is the opposite of the stickers, dark on light ones and light
// on dark, so that an ID reads the same on a sticker, across the edge of
// one, and off it against the console.
//
// A console may clip each run to its own box, so the run has to be a box
// that holds its characters: a line of its own height, short enough to sit
// inside the strip's line without stretching it.
function lettering(theme: ThemeName, from: number, width: number): string {
  const onLight = FLAT[theme] > 0.55;
  return `font-size:${SMALL}em;line-height:1.3;margin-left:${(-from).toFixed(2)}ch;margin-right:${(from - width).toFixed(2)}ch;`
    + `padding:0 ${EDGE}ch;border-radius:.3em;background:${hexGrey(onLight ? 0.2 : 0.93)};color:${hexGrey(onLight ? 0.98 : 0.13)};`;
}

// A face drawn small: the nine places of a slice, in reading order from the
// north-west, each with its ID and the outlines of the stickers that show
// there, which are in the puzzle's own units with y up. The pieces are where
// they are on the puzzle, moved a little apart so that each stands alone,
// and the IDs are in a square grid over the middles of the nine places.
function drawnFace(theme: ThemeName, places: readonly { id: string; stickers: readonly (readonly Vec2[])[] }[]): Line[] {
  // Into spaces across and lines down, about the middle of the face.
  const spread = places.map(({ id, stickers }, i) => {
    const column = (i % 3) - 1, row = 1 - Math.floor(i / 3);
    return {
      id,
      middle: [column * (1 + APART) * SCALE * SQUARE, -row * STEP] as Vec2,
      outlines: stickers.map((outline) =>
        outline.map(([x, y]): Vec2 => [(x + column * APART) * SCALE * SQUARE, -(y + row * APART) * SCALE])),
    };
  });
  // Everything that has to fit: the stickers, and the labels, which are this many spaces wide.
  const labelled = (id: string): number => ((id.length + 2 * EDGE) * SMALL) / WIDE;
  const xs = spread.flatMap(({ id, outlines, middle }) =>
    [...outlines.flat().map(([x]) => x), middle[0] - labelled(id) / 2, middle[0] + labelled(id) / 2]);
  const ys = spread.flatMap(({ outlines, middle }) => [...outlines.flat().map(([, y]) => y), middle[1] - 0.3, middle[1] + 0.3]);
  // Start far enough down that the rows of IDs fall where a line's characters are.
  const down = Math.ceil(0.1 - Math.min(...ys) - LETTERS) + LETTERS, across = 0.3 - Math.min(...xs);
  const width = Math.ceil(Math.max(...xs) + across + 0.3), height = Math.ceil(Math.max(...ys) + down + 0.1);

  const outlines = spread.flatMap((piece) => piece.outlines.map((outline) => outline.map(([x, y]): Vec2 => [x + across, y + down])));
  return Array.from({ length: height }, (_, row): Line => {
    // Only the outlines that reach this line, edge and all, go into its strip.
    const here = outlines.filter((outline) => outline.some(([, y]) => y > row - 0.1) && outline.some(([, y]) => y < row + 1.1));
    const ids = spread.filter(({ middle }) => Math.round(middle[1] + down - LETTERS) === row);
    return [
      ...plain(' '.repeat(width), strip(theme, here, row, width)),
      // Then the labels, each pulled back over the strip to its place. A plain
      // space goes between one and the next, so that as bare text they read apart.
      ...ids.flatMap(({ id, middle }, k) => {
        const wide = id.length + 2 * EDGE;
        // Counted in the label's own characters: where the line has got to, and where the label starts.
        const reached = (width * WIDE) / SMALL + k / SMALL;
        const start = ((middle[0] + across) * WIDE) / SMALL - wide / 2;
        return [...plain(k ? ' ' : ''), ...plain(id, lettering(theme, reached - start, wide))];
      }),
    ];
  });
}

// ───── Welcome 3D cube banner ─────

// Balanced isometric view with the marked face forward-left so all three visible
// sides of the Ghost Cube read equally clearly inside a compact console frame.
const WELCOME_VIEW: Mat3 = mat3.mul(
  mat3.mul(mat3.rotation(AXES[0], 35.264 * DEG), mat3.rotation(AXES[1], -45 * DEG)),
  mat3.rotation(AXES[0], 90 * DEG),
);

// 3D face lightnesses per finish: sunlit top, mid front-left, shadowed right,
// plus recessed diagonal seams and crisp outer cube ridges.
const WELCOME_TONES: Record<ThemeName, {
  top: number; left: number; right: number; seam: number; ridge: number; cut: number;
}> = {
  white: { top: 0.92, left: 0.75, right: 0.50, seam: 0.20, ridge: 0.14, cut: 0.12 },
  black: { top: 0.40, left: 0.28, right: 0.17, seam: 0.78, ridge: 0.88, cut: 0.58 },
  silver: { top: 0.94, left: 0.72, right: 0.44, seam: 0.24, ridge: 0.16, cut: 0.18 },
};

function inside2D(outline: readonly Vec2[], x: number, y: number): boolean {
  for (let i = 0; i < outline.length; i++) {
    const [ax, ay] = outline[i], [bx, by] = outline[(i + 1) % outline.length];
    if ((bx - ax) * (y - ay) - (by - ay) * (x - ax) < -1e-9) return false;
  }
  return true;
}

function distToSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 1e-12 ? clamp(((x - ax) * vx + (y - ay) * vy) / len2, 0, 1) : 0;
  return Math.hypot(x - (ax + t * vx), y - (ay + t * vy));
}

// Pick the ASCII stroke matching a cut edge's 2D slope in view space (y up).
function edgeStroke(dx: number, dy: number): string {
  const deg = (((Math.atan2(dy, dx) * 180) / Math.PI) % 180 + 180) % 180;
  if (deg < 18 || deg >= 162) return '-';
  if (deg < 72) return '/';
  if (deg < 108) return '|';
  return '\\';
}

// Render the entire 3D Ghost Cube from live geometry: a balanced hexagonal
// cube silhouette carved by the real diagonal cuts, lit across all three faces
// with a floating shadow beneath.
function welcomeCube(cube: InspectableCube): { lines: Line[]; width: number } {
  const { puzzle } = cube;
  const toView = mat3.mul(WELCOME_VIEW, puzzle.frame);
  const flats: { piece: Piece; face: Face; normal: Vec3; outline: Vec2[]; offset: number }[] = [];
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  for (const piece of puzzle.pieces) {
    const world = mat3.mul(toView, pieceMechRot(puzzle, piece));
    for (const face of piece.faces) {
      const normal = mat3.apply(world, face.normal);
      if (normal[2] <= 1e-4) continue;
      const verts = face.verts.map((v) => mat3.apply(world, v));
      for (const [x, y] of verts) {
        left = Math.min(left, x); right = Math.max(right, x);
        bottom = Math.min(bottom, y); top = Math.max(top, y);
      }
      flats.push({
        piece, face, normal,
        outline: verts.map(([x, y]): Vec2 => [x, y]),
        offset: dot(normal, verts[0]),
      });
    }
  }
  if (!flats.length) return { lines: [], width: 0 };

  const hitAt = (x: number, y: number) => {
    let nearest: (typeof flats)[number] | null = null, depth = -Infinity;
    for (const flat of flats) {
      if (!inside2D(flat.outline, x, y)) continue;
      const z = (flat.offset - flat.normal[0] * x - flat.normal[1] * y) / flat.normal[2];
      if (z > depth) { depth = z; nearest = flat; }
    }
    return nearest;
  };

  const cubeScale = 3.45;
  const stepX = 1 / (cubeScale * 2), stepY = 1 / cubeScale;
  const cols = Math.ceil((right - left) * cubeScale * 2) + 2;
  const rows = Math.ceil((top - bottom) * cubeScale) + 2;
  const tones = WELCOME_TONES[cube.renderer.theme];

  const grid = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c): Glyph | null => {
      const x = left + (c - 0.5) * stepX;
      const y = top - (r - 0.5) * stepY;
      const hit = hitAt(x, y);
      if (!hit) return null;

      // Measure distance to the nearest internal piece seam or 3D shell ridge.
      let minSeam = Infinity, minRidge = Infinity;
      let seamDx = 1, seamDy = 0, ridgeDx = 1, ridgeDy = 0;
      const o = hit.outline;
      for (let i = 0; i < o.length; i++) {
        const [ax, ay] = o[i], [bx, by] = o[(i + 1) % o.length];
        const d = distToSegment(x, y, ax, ay, bx, by);
        const dx = bx - ax, dy = by - ay;
        const len = Math.hypot(dx, dy) || 1;
        const other = hitAt((ax + bx) / 2 + (dy / len) * 0.03, (ay + by) / 2 - (dx / len) * 0.03);
        if (!other) continue;
        if (other.face.shell !== hit.face.shell) {
          if (d < minRidge) { minRidge = d; ridgeDx = dx; ridgeDy = dy; }
        } else if (other.piece !== hit.piece) {
          if (d < minSeam) { minSeam = d; seamDx = dx; seamDy = dy; }
        }
      }

      if (minRidge < 0.062) return { char: edgeStroke(ridgeDx, ridgeDy), style: toned(tones.ridge, false) };
      if (minSeam < 0.055) return { char: edgeStroke(seamDx, seamDy), style: toned(tones.seam, false) };
      if (hit.face.shell < 0) return { char: CUT, style: toned(tones.cut, false) };

      // Subtle per-piece tone variation so irregular tiles separate naturally.
      const shift = (levelOf(hit.piece) - 0.5) * 0.08;
      const isTop = hit.normal[1] > 0.45;
      const isLeft = !isTop && hit.normal[0] < 0;
      const char = isTop ? '=' : isLeft ? '#' : '%';
      const base = isTop ? tones.top : isLeft ? tones.left : tones.right;
      return { char, style: toned(clamp(base + shift, 0.08, 0.97), false) };
    }),
  );

  const usedRows = grid.flatMap((row, r) => (row.some(Boolean) ? [r] : []));
  const usedCols = grid.flatMap((row) => row.flatMap((cell, c) => (cell ? [c] : [])));
  const r0 = Math.min(...usedRows), r1 = Math.max(...usedRows);
  const c0 = Math.min(...usedCols), c1 = Math.max(...usedCols);
  const width = c1 - c0 + 1;

  const lines: Line[] = grid.slice(r0, r1 + 1).map((row) =>
    row.slice(c0, c1 + 1).map((cell): Glyph => cell ?? { char: ' ', style: '' }),
  );
  // Subtle floating shadow anchored below the bottom vertex of the cube.
  const shadow = '· . - ═══ - . ·';
  const leftPad = Math.max(0, Math.floor((width - shadow.length) / 2));
  lines.push([
    ...plain(' '.repeat(leftPad)),
    ...plain(shadow, 'opacity:0.45;'),
    ...plain(' '.repeat(Math.max(0, width - leftPad - shadow.length))),
  ]);
  return { lines, width };
}

// What to print once, when the page loads: the whole 3D Ghost Cube in ASCII
// beside the commands and credit.
export function welcome(cube: InspectableCube): void {
  const { lines: art, width } = welcomeCube(cube);
  const info: Line[] = [
    plain('GHOST CUBE', 'font-weight:700;letter-spacing:0.14em;'),
    plain('Solved by shape alone — scriptable here:', 'opacity:0.75;'),
    plain(''),
    plain("  cube.twist( 'rdRD'.multiply( 6 ))"),
    plain('  cube.inspect()  cube.front.inspect()'),
    plain('  cube.front.northEast.inspect()'),
    plain('  cube.shuffle()  cube.shift()'),
    plain('  cube.rewind()   cube.toggleLogo()'),
    plain('  cube.celebrate()  cube.playOpening()'),
    plain(''),
    plain('────────────────────────────────────────', 'opacity:0.35;'),
    plain('Inspired by Cuber · https://iamthecu.be/', 'opacity:0.8;'),
    plain('by Stewart Smith and Mark Lundin', 'opacity:0.8;'),
  ];

  const total = Math.max(art.length, info.length);
  const offset = Math.floor((total - info.length) / 2);
  const blankArt = plain(' '.repeat(width));
  const gap = plain('   ');
  const rows: Line[] = Array.from({ length: total }, (_, r) => [
    ...plain('  '),
    ...(art[r] ?? blankArt),
    ...(info[r - offset] ? [...gap, ...info[r - offset]] : []),
  ]);
  print(['', ...rows, '']);
}

// ───── Public inspector objects (CubeletView & SliceView) ─────

export class CubeletView {
  readonly #cube: InspectableCube;
  readonly piece: Piece;

  constructor(cube: InspectableCube, piece: Piece) {
    this.#cube = cube;
    this.piece = piece;
  }

  get id(): number { return cellId(this.piece.home); }
  get type(): string { return this.piece.type; }
  get address(): number { return cellId(this.piece.pos); }
  get addressX(): number { return canonicalCoords(this.piece.pos)[0]; }
  get addressY(): number { return canonicalCoords(this.piece.pos)[1]; }
  get addressZ(): number { return canonicalCoords(this.piece.pos)[2]; }
  get home(): Vec3 { return canonicalCoords(this.piece.home); }
  get pos(): Vec3 { return canonicalCoords(this.piece.pos); }
  get solved(): boolean {
    return this.piece.pos.every((v, i) => v === this.piece.home[i])
      && this.piece.rot.every((v, i) => v === (i % 4 ? 0 : 1));
  }

  #facts(): string {
    const { piece } = this;
    const angleDeg = Math.round(this.#cube.puzzle.baseAngle(1, piece.pos[1]) / DEG);
    return [
      `  ID          ${pad2(this.id)}`,
      `  Type        ${piece.type.toUpperCase()}`,
      '',
      `  Address     ${pad2(this.address)}`,
      `  Address X   ${signed(this.addressX)}`,
      `  Address Y   ${signed(this.addressY)}`,
      `  Address Z   ${signed(this.addressZ)}`,
      '',
      `  Home        ${this.home.map(signed).join(', ')}`,
      `  Solved      ${this.solved}`,
      `  Offset      ${angleDeg ? `${angleDeg}° (offset)` : '0° (aligned)'}`,
      `  Twisting    ${this.#cube.busy}`,
    ].join('\n');
  }

  // Facts, a table of the piece's sides, and the piece itself in characters,
  // turned so that all its stickers show and each inked by the side it faces.
  inspect(): void {
    const { piece } = this;
    const { theme } = this.#cube.renderer;
    const sides = pieceSideFaces(this.#cube, piece);
    const view = showingView(this.#cube, piece);
    const turned = mat3.mul(view, pieceMechRot(this.#cube.puzzle, piece));
    const table = SIDE_NAMES.map((name, i): Line => {
      const face = sides[i];
      const row = plain(`  ${i}  ${name.padEnd(7)}`);
      if (!face) return [...row, ...plain('    NA (cut)')];
      return [
        ...row,
        ...plain(` ${SIDE_INKS[i]} `, alone(theme, 'sticker', mat3.apply(turned, face.normal))),
        ...plain(` ${polygonLabel(face)} (${faceArea(face.verts).toFixed(2)})`),
      ];
    });

    // Small pieces are drawn larger, so that all come out a similar height.
    let cells = castPieces(this.#cube, [piece], view, 10);
    if (cells.length && cells.length < 18) cells = castPieces(this.#cube, [piece], view, Math.min(20, 180 / cells.length));
    const picture = cells.map((row) => row.map((hit) => {
      if (!hit) return ' ';
      const side = sides.indexOf(hit.face);
      return hit.sticker && side >= 0 ? SIDE_INKS[side] : hit.face.shell >= 0 ? PLASTIC : CUT;
    }));

    const written = cells.map((row) => row.map(() => false));    // cells a label or a pointer's line covers
    const lettered = cells.map((row) => row.map(() => false));   // ...and those a label does
    const pointers: Pointer[] = [];
    const unseen: string[] = [];
    // Largest stickers first, so their labels are down before pointers are routed.
    const order = sides.map((face, i) => ({ face, i })).filter(({ face }) => face)
      .sort((a, b) => faceArea(b.face!.verts) - faceArea(a.face!.verts));
    for (const { face, i } of order) {
      const name = SIDE_NAMES[i].toLowerCase();
      const shape = POLYGON_NAMES[face!.verts.length] ?? `${face!.verts.length}-GON`;
      const mark = decalTag(face!);
      const lines = [name, String(i), shape, ...(mark ? [mark] : [])];
      const onSticker = (hit: Hit) => hit.face === face && hit.sticker;
      const room = roomFor(cells, onSticker, lines);
      if (room) {
        for (const [row, column] of stamp(picture, lines, room.column, room.row)) {
          written[row][column] = lettered[row][column] = true;
        }
        continue;
      }
      // No room: point at the sticker, or at the face if its sticker is too small to show.
      const crossable = (hit: Hit | null, column: number, row: number) => !written[row][column] && (!hit || hit.face === face);
      const way = approach(cells, onSticker, crossable, pointers) ?? approach(cells, (hit) => hit.face === face, crossable, pointers);
      const text = `${name} ${i} ${shape}${mark ? ` · ${mark}` : ''}`;
      if (!way) { unseen.push(text); continue; }
      pointers.push({ ...way, text });
      // Later pointers and labels should keep off this one's line.
      for (const [row, column] of pathOf(way, cells.length, cells[0].length)) written[row][column] = true;
    }

    const onPage = mat3.mul(view, mat3.transpose(shellFrontMat(this.#cube.puzzle)));   // the six sides, as the picture has them
    const tall = cells.length, wide = Math.max(0, ...cells.map((row) => row.length));
    const notes = sides.flatMap((face, i): Note[] => {
      if (face) return [];
      const [x, y, z] = mat3.apply(onPage, VIEW_SIDE_DIRS[i]);
      const flat = Math.hypot(x, y) < 0.35;
      const side = flat ? (z < 0 ? 'above' : 'below') : Math.abs(x) >= Math.abs(y) ? (x < 0 ? 'left' : 'right') : y > 0 ? 'above' : 'below';
      const at = side === 'left' || side === 'right' ? tall / 2 - (y * tall) / 3 : wide / 2 + (x * wide) / 3;
      return [{ text: `${SIDE_NAMES[i].toLowerCase()} ${i} NA`, side, at }];
    });

    const { canvas, top, margin } = pointed(picture, pointers, notes);
    const diagram = canvas.map((chars, r) => chars.map((char, c): Glyph => {
      const row = r - top, column = c - margin;
      const hit = cells[row]?.[column];
      if (!hit || (written[row][column] && !lettered[row][column])) return { char, style: '' };
      return { char, style: alone(theme, partOf(hit), hit.normal, lettered[row][column]) };
    }));
    print([
      this.#facts(), '', ...table, '', ...indented(diagram), '',
      ...unseen.map((text) => `  ${text}: too small to show at this size`),
      `  stickers are inked by side, as in the table   ${PLASTIC} plastic   ${CUT} cut face`,
    ]);
  }
}

export class SliceView {
  readonly #cube: InspectableCube;
  readonly name: SliceName;

  constructor(cube: InspectableCube, name: SliceName) {
    this.#cube = cube;
    this.name = name;
  }

  #basis(): SliceBasis {
    return sliceBasis(CANONICAL_FRAME, this.name);
  }

  #slots(): (Piece | null)[] {
    const { right, up, out, layer } = this.#basis();
    const byPos = new Map(this.#cube.puzzle.pieces.map((p) => [p.pos.join(), p]));
    return COMPASS_SLOTS.map(({ col, row }) => {
      const pos: Vec3 = [
        Math.round(col * right[0] + row * up[0] + layer * out[0]),
        Math.round(col * right[1] + row * up[1] + layer * out[1]),
        Math.round(col * right[2] + row * up[2] + layer * out[2]),
      ];
      return byPos.get(pos.join()) ?? null;
    });
  }

  #at(index: number): CubeletView | null {
    const piece = this.#slots()[index];
    return piece ? new CubeletView(this.#cube, piece) : null;
  }

  get northWest(): CubeletView | null { return this.#at(0); }
  get north(): CubeletView | null { return this.#at(1); }
  get northEast(): CubeletView | null { return this.#at(2); }
  get west(): CubeletView | null { return this.#at(3); }
  get origin(): CubeletView | null { return this.#at(4); }
  get center(): CubeletView | null { return this.#at(4); }
  get east(): CubeletView | null { return this.#at(5); }
  get southWest(): CubeletView | null { return this.#at(6); }
  get south(): CubeletView | null { return this.#at(7); }
  get southEast(): CubeletView | null { return this.#at(8); }

  get cubelets(): CubeletView[] {
    return this.#slots().filter((p): p is Piece => p !== null).map((p) => new CubeletView(this.#cube, p));
  }
  get corners(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'corner'); }
  get edges(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'edge'); }
  get centers(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'center'); }

  twist(suffix = ''): this {
    const basis = this.#basis();
    const turns = suffix === '2' ? 2 : suffix === "'" || suffix === '’' ? -1 : 1;
    if (this.#cube.twistSlice) {
      const layer = (basis.layer * basis.sign) as -1 | 0 | 1;
      const dir = basis.layer ? -basis.sign : basis.name === 'standing' ? -basis.sign : basis.sign;
      this.#cube.twistSlice(basis.axis, layer, dir * turns);
    } else {
      this.#cube.twist(basis.notation + suffix);
    }
    return this;
  }

  // What shows of each of this slice's nine places from outside it: the piece
  // that sits there, and the outlines of its stickers, flat, in the puzzle's
  // own units with y up.
  showing(): { piece: Piece | null; stickers: Vec2[][] }[] {
    const { right, up, out } = this.#basis();
    const toView = basisToMat3(right, up, out);
    return this.#slots().map((piece) => ({ piece, stickers: piece ? stickersShowing(this.#cube, piece, toView) : [] }));
  }

  // The slice in characters, seen square-on from outside, at `scale` rows per cubie.
  picture(scale: number, labelled = false): Line[] {
    const { right, up, out } = this.#basis();
    const pieces = this.#slots().filter((p): p is Piece => p !== null);
    return drawPieces(this.#cube, pieces, basisToMat3(right, up, out), scale, facingInk, labelled);
  }

  inspect(): void {
    // A compass grid of what sits where, each place on its piece's shade,
    // then the slice itself.
    const { title, notation } = this.#basis();
    const slots = this.#slots();
    const grid = ruled([0, 3, 6].map((start) => COMPASS_SLOTS.slice(start, start + 3).map(({ name }, i) => {
      const piece = slots[start + i];
      if (!piece) return [name, '13', 'CORE'].map((text) => plain(text));
      const style = tint(this.#cube.renderer.theme, piece, 'sticker', true);
      return [name, pad2(cellId(piece.home)), piece.type.toUpperCase()].map((text) => plain(centred(text, 11), style));
    })), 11);
    print([
      `  ${title}   ${notation} slice, layers ${this.#cube.puzzle.aligned ? 'aligned' : 'offset'}`,
      '', ...indented(grid), '', ...indented(this.picture(7, true)), '',
      `  ${LEGEND}`,
      '  each piece keeps a grey of its own, edges darker than what they touch   numbers are piece IDs',
    ]);
  }
}

export function inspectCube(cube: InspectableCube): void {
  const faces: SliceName[] = ['front', 'up', 'right', 'down', 'left', 'back'];
  // The faces one under another, each drawn small with its pieces a little
  // apart, and every piece's ID over it. All are at the one scale, so sizes
  // compare from face to face.
  const { puzzle } = cube;
  const { theme } = cube.renderer;
  const blocks = faces.flatMap((name) => [
    `  ${name[0].toUpperCase()}${name.slice(1)}`,
    ...indented(drawnFace(theme, new SliceView(cube, name).showing().map(({ piece, stickers }) =>
      ({ id: piece ? pad2(cellId(piece.home)) : '13', stickers })))),
    '',
  ]);
  // Aligning the layers takes the puzzle out of its cube without moving a piece from its place.
  const home = puzzle.pieces.every((piece) => new CubeletView(cube, piece).solved);
  print([
    `  Ghost Cube   ${puzzle.isSolved() ? 'solved' : home ? 'every piece home' : 'scrambled'}, layers ${puzzle.aligned ? 'aligned' : 'offset'}`,
    '', ...blocks,
    '  each piece as it looks from that side, numbered by its ID',
    '  cube.front.inspect() draws a face in detail   cube.front.northEast.inspect() draws one piece',
  ]);
}
