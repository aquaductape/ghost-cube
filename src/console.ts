// DevTools console inspector, modelled on Cuber (https://iamthecu.be/).
// Because the Ghost Cube has no face colours — every piece is solved by shape
// alone — `cube.inspect()`, `cube.front.inspect()`, and
// `cube.front.northEast.inspect()` show the actual piece shapes.
//
// By default they print text: tables, and pictures of the shapes made of
// characters, shaded in the greys of the finish that is showing. The one
// exception is the overview, `cube.inspect()`, which shows each face too
// small for characters to make shapes of: there the stickers are drawn behind
// the text, and the text is the piece IDs. Pass 'svg' — `cube.front.inspect('svg')` —
// for the drawn cards instead, which Chrome DevTools shows via inline SVG
// data URLs.

import { AXES, DEG, add, sub, scale, dot, cross, length, normalize, clamp, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';
import type { Face } from './geometry';
import type { Piece, Puzzle } from './puzzle';
import type { ThemeName } from './renderer';
import { approach, centred, indented, pathOf, plain, pointed, print, rasterise, roomFor, ruled, stamp } from './ascii';
import type { Glyph, Hit, Line, Note, Pointer } from './ascii';

// How an inspect() call reports: as text, or as drawn cards.
export type InspectMode = 'ascii' | 'svg';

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

const LIGHT: Vec3 = normalize([-0.45, 0.8, 0.55]);
const CAMERA = 14;
const EYE: Vec3 = [0, 0, CAMERA];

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
  // A bundler may inline or rename the picture, so prefer the mark's own name.
  if (face.decal.name) return face.decal.name;
  if ('image' in face.decal) {
    if (face.decal.image.includes('mefferts')) return 'Meffert’s';
    if (face.decal.image.includes('adam')) return 'Adam';
    return 'Logo';
  }
  return face.decal.text;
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

// ───── Theme shading for console SVGs ─────

function shadeBody(theme: ThemeName, lit: number, outer: boolean): { fill: string; stroke: string } {
  if (theme === 'silver') {
    if (!outer) {
      const l = (20 + 16 * lit).toFixed(1);
      return { fill: `hsl(216 8% ${l}%)`, stroke: `hsl(216 8% ${(12 + 10 * lit).toFixed(1)}%)` };
    }
    const l = (62 + 30 * lit).toFixed(1);
    return { fill: `hsl(36 16% ${l}%)`, stroke: `hsl(30 12% ${(34 + 18 * lit).toFixed(1)}%)` };
  }
  if (theme === 'black') {
    const l = outer ? 86 + 10 * lit : 74 + 12 * lit;
    return { fill: `hsl(40 8% ${l.toFixed(1)}%)`, stroke: `hsl(40 6% ${(l - 12).toFixed(1)}%)` };
  }
  const l = outer ? 10 + 12 * lit : 16 + 12 * lit;
  return { fill: `hsl(220 9% ${l.toFixed(1)}%)`, stroke: `hsl(220 9% ${(l + 9).toFixed(1)}%)` };
}

function shadeSticker(theme: ThemeName, lit: number): string {
  const glow = 0.22 + 0.78 * lit;
  if (theme === 'black') return `hsl(220 8% ${(10 + 12 * lit).toFixed(1)}%)`;
  if (theme === 'silver') return `hsl(36 14% ${(70 + 26 * glow).toFixed(1)}%)`;
  return `hsl(40 12% ${(68 + 28 * glow).toFixed(1)}%)`;
}

// ───── 3D → SVG polyhedron projection ─────

interface RenderBox {
  cx: number;
  cy: number;
  size: number;
  fitScale?: number;   // fixed pixels per cubie; if omitted, auto-fits the box
  showIds?: boolean;
  labelPieces?: boolean;
}

function svgPoints(pts: readonly Vec2[]): string {
  return pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Project one or more pieces into SVG polygons using `toView` (mechanism → view space).
function projectPiecesSvg(
  puzzle: Puzzle,
  pieces: readonly Piece[],
  toView: Mat3,
  theme: ThemeName,
  box: RenderBox,
): string {
  if (!pieces.length) return '';

  // Transform all vertices to view space first so we can centre & depth-sort.
  const placed = pieces.map((piece) => {
    const world = mat3.mul(toView, pieceMechRot(puzzle, piece));
    const allVerts = piece.faces.flatMap((f) => f.verts.map((v) => mat3.apply(world, v)));
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, sumZ = 0;
    for (const [x, y, z] of allVerts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      sumZ += z;
    }
    return {
      piece,
      world,
      center: [(minX + maxX) / 2, (minY + maxY) / 2, sumZ / allVerts.length] as Vec3,
      bounds: { minX, maxX, minY, maxY },
    };
  });

  // Shared centre & scale across all pieces in this render box.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const item of placed) {
    if (item.bounds.minX < minX) minX = item.bounds.minX;
    if (item.bounds.maxX > maxX) maxX = item.bounds.maxX;
    if (item.bounds.minY < minY) minY = item.bounds.minY;
    if (item.bounds.maxY > maxY) maxY = item.bounds.maxY;
  }
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  const span = Math.max(maxX - minX, maxY - minY, 0.25);
  const pxPerUnit = box.fitScale ?? (box.size * 0.82) / span;

  const project = ([x, y, z]: Vec3): Vec2 => {
    const persp = CAMERA / (CAMERA - z);
    return [
      box.cx + (x - midX) * pxPerUnit * persp,
      box.cy - (y - midY) * pxPerUnit * persp,
    ];
  };

  // Back-to-front painter sort by view-space Z.
  placed.sort((a, b) => a.center[2] - b.center[2]);

  const out: string[] = [];
  const labels: string[] = [];
  for (const { piece, world, center } of placed) {
    const bodyPolys: string[] = [];
    const stickerPolys: string[] = [];
    const marks: string[] = [];
    let bestAnchor: Vec2 | null = null;
    let bestArea = -1;

    for (const face of piece.faces) {
      const normal = mat3.apply(world, face.normal);
      const v0 = mat3.apply(world, face.verts[0]);
      const facing = dot(normal, normalize(sub(EYE, v0)));
      if (facing <= 1e-4) continue;
      const lit = Math.max(0, dot(normal, LIGHT));
      const outer = face.shell >= 0;
      const { fill, stroke } = shadeBody(theme, lit, outer);
      const pts = face.verts.map((v) => project(mat3.apply(world, v)));
      bodyPolys.push(`<polygon points="${svgPoints(pts)}" fill="${fill}" stroke="${stroke}" stroke-width="0.7" stroke-linejoin="round"/>`);

      if (box.labelPieces) {
        // Place the piece's ID badge on its largest visible face (preferring outer faces).
        const screenArea = Math.abs(pts.reduce((sum, a, i) => {
          const b = pts[(i + 1) % pts.length];
          return sum + a[0] * b[1] - b[0] * a[1];
        }, 0)) * (outer ? 2 : 0.5);
        if (screenArea > bestArea) {
          bestArea = screenArea;
          bestAnchor = [
            pts.reduce((s, p) => s + p[0], 0) / pts.length,
            pts.reduce((s, p) => s + p[1], 0) / pts.length,
          ];
        }
      }

      if (outer && theme !== 'silver' && face.sticker) {
        const sPts = face.sticker.top.map((v) => project(mat3.apply(world, v)));
        stickerPolys.push(`<polygon points="${svgPoints(sPts)}" fill="${shadeSticker(theme, lit)}"/>`);
      }

      const tag = decalTag(face);
      if (tag && face.decal && pxPerUnit >= 24) {
        const p = project(mat3.apply(world, face.decal.origin));
        const ink = theme === 'black' ? '#ecebe6' : '#181a20';
        const short = tag.startsWith('Meffert') ? 'M' : 'A';
        const fontSize = clamp(pxPerUnit * 0.2, 6.5, 11);
        marks.push(`<text x="${p[0].toFixed(1)}" y="${(p[1] + fontSize * 0.34).toFixed(1)}" fill="${ink}" font-family="ui-monospace,Menlo,monospace" font-size="${fontSize.toFixed(1)}" font-weight="700" text-anchor="middle">${short}</text>`);
      }
    }

    out.push(...bodyPolys, ...stickerPolys, ...marks);

    if (box.labelPieces) {
      const [lx, ly] = bestAnchor ?? project(center);
      const idText = pad2(cellId(piece.home));
      labels.push(
        `<rect x="${(lx - 8).toFixed(1)}" y="${(ly - 5.8).toFixed(1)}" width="16" height="11.6" rx="2.8" fill="#111318" fill-opacity="0.78"/>`,
        `<text x="${lx.toFixed(1)}" y="${(ly + 2.8).toFixed(1)}" fill="#eef1f6" font-family="ui-monospace,Menlo,monospace" font-size="8" font-weight="600" text-anchor="middle">${idText}</text>`,
      );
    }
  }
  return out.join('') + labels.join('');
}

// True-shape 2D polygon silhouette for an individual outer face of a piece.
function projectFlatFaceSvg(
  face: Face,
  theme: ThemeName,
  cx: number,
  cy: number,
  maxW: number,
  maxH: number,
  fixedScale?: number,
): string {
  const n = face.normal;
  // Align horizontal axis to decal reading direction if present, else longest edge.
  let u: Vec3;
  if (face.decal) {
    u = normalize(face.decal.across);
  } else {
    let bestEdge = sub(face.verts[1], face.verts[0]);
    let bestLen = length(bestEdge);
    for (let i = 1; i < face.verts.length; i++) {
      const e = sub(face.verts[(i + 1) % face.verts.length], face.verts[i]);
      const l = length(e);
      if (l > bestLen) { bestLen = l; bestEdge = e; }
    }
    u = normalize(bestEdge);
  }
  const v = cross(n, u);

  const proj = (p: Vec3): Vec2 => [dot(p, u), -dot(p, v)];
  const raw = face.verts.map(proj);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of raw) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const mx = (minX + maxX) / 2, my = (minY + maxY) / 2;
  const w = Math.max(maxX - minX, 0.05), h = Math.max(maxY - minY, 0.05);
  const s = fixedScale ?? Math.min((maxW * 0.84) / w, (maxH * 0.84) / h);
  const toPx = ([x, y]: Vec2): Vec2 => [cx + (x - mx) * s, cy + (y - my) * s];

  const bodyPts = raw.map(toPx);
  const bodyColor = theme === 'black' ? '#e6e4de' : theme === 'silver' ? '#d8cfc2' : '#181a20';
  const strokeColor = theme === 'black' ? '#b8b6b0' : theme === 'silver' ? '#8c8376' : '#3d424e';
  const parts = [`<polygon points="${svgPoints(bodyPts)}" fill="${bodyColor}" stroke="${strokeColor}" stroke-width="0.9" stroke-linejoin="round"/>`];

  if (theme !== 'silver' && face.sticker) {
    const sPts = face.sticker.base.map((p) => toPx(proj(p)));
    const stFill = theme === 'black' ? '#20232a' : '#f1efe9';
    parts.push(`<polygon points="${svgPoints(sPts)}" fill="${stFill}"/>`);
  }
  const tag = decalTag(face);
  if (tag) {
    const ink = theme === 'black' ? '#ecebe6' : '#181a20';
    const label = tag.startsWith('Meffert') ? 'M' : 'Adam';
    parts.push(`<text x="${cx.toFixed(1)}" y="${(cy + 3).toFixed(1)}" fill="${ink}" font-family="ui-monospace,Menlo,monospace" font-size="8" font-weight="700" text-anchor="middle">${label}</text>`);
  }
  return parts.join('');
}

// ───── Console SVG logging ─────

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function logSvg(svg: string, width: number, height: number): void {
  const url = `data:image/svg+xml;base64,${toBase64Utf8(svg)}`;
  const padY = (height / 2).toFixed(1);
  const padX = (width / 2).toFixed(1);
  console.log(
    '%c ',
    `font-size:1px;line-height:${height}px;padding:${padY}px ${padX}px;background:url("${url}") no-repeat center/${width}px ${height}px;`,
  );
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

// ───── SVG card builders (exported for testing / previews) ─────

export function buildPieceInspectSvg(cube: InspectableCube, piece: Piece): { svg: string; width: number; height: number } {
  const width = 468, height = 224;
  const theme = cube.renderer.theme;
  // Three-quarter view of the marks-in-front shell frame so the 3D piece
  // matches the 0 Front / 1 Up / 2 Right side table and reads right-way-up.
  const viewMat = mat3.mul(
    mat3.mul(mat3.rotation(AXES[0], 24 * DEG), mat3.rotation(AXES[1], -28 * DEG)),
    shellFrontMat(cube.puzzle),
  );
  const sides = pieceSideFaces(cube, piece);
  const outer = sides
    .map((face, i) => (face ? { face, side: SIDE_NAMES[i], index: i } : null))
    .filter((entry): entry is { face: Face; side: (typeof SIDE_NAMES)[number]; index: number } => entry !== null);

  // Left panel: 3D shaded piece in its live orientation, with Cuber-style directional labels.
  const poly3d = projectPiecesSvg(cube.puzzle, [piece], viewMat, theme, { cx: 112, cy: 124, size: 122 });

  // Directional callouts placed around the 3D piece, matching Cuber's cube diagram layout.
  const sideLabelPositions: readonly [number, number, string][] = [
    [112, 208, 'down'],
    [112, 41, 'up'],
    [24, 126, 'left'],
    [198, 126, 'right'],
  ];
  const activeSides = new Set(outer.map((o) => o.side.toLowerCase()));
  const callouts = sideLabelPositions.map(([x, y, name]) => {
    const has = activeSides.has(name);
    const col = has ? '#e2e6ee' : '#585f6e';
    return `<text x="${x}" y="${y}" fill="${col}" font-family="ui-monospace,Menlo,monospace" font-size="9.5" font-weight="${has ? '600' : '400'}" text-anchor="middle">${name}</text>`;
  }).join('');

  // Right panel: true-shape 2D silhouettes of each outer face on this piece.
  const rightX = 236;
  const rows = Math.max(outer.length, 1);
  const rowH = Math.floor(176 / rows);
  // Use one shared true scale across this piece's faces so relative sizes stay honest.
  const sharedScale = Math.min(34, (rowH - 14) / 2.2);
  const flatCards = outer.length
    ? outer.map(({ face, side, index }, idx) => {
      const y = 34 + idx * rowH;
      const midY = y + rowH / 2;
      const area = faceArea(face.verts).toFixed(2);
      const shape = projectFlatFaceSvg(face, theme, rightX + 44, midY, 70, rowH - 12, sharedScale);
      return [
        `<rect x="${rightX}" y="${y}" width="218" height="${rowH - 6}" rx="6" fill="#252832" stroke="#343946" stroke-width="1"/>`,
        shape,
        `<text x="${rightX + 86}" y="${(midY - 6).toFixed(1)}" fill="#9ba3b4" font-family="ui-monospace,Menlo,monospace" font-size="9.5">${index} ${side}</text>`,
        `<text x="${rightX + 86}" y="${(midY + 7).toFixed(1)}" fill="#eef1f6" font-family="ui-monospace,Menlo,monospace" font-size="10.5" font-weight="600">${escapeXml(polygonLabel(face))}</text>`,
        `<text x="${rightX + 86}" y="${(midY + 19).toFixed(1)}" fill="#767f91" font-family="ui-monospace,Menlo,monospace" font-size="8.5">${face.verts.length} edges · area ${area}</text>`,
      ].join('');
    }).join('')
    : `<text x="${rightX + 108}" y="120" fill="#767f91" font-family="ui-monospace,Menlo,monospace" font-size="10" text-anchor="middle">No outer faces</text>`;

  const id = pad2(cellId(piece.home));
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="#1a1c23" stroke="#2f3440"/>`,
    `<text x="16" y="19" fill="#9ba3b4" font-family="ui-monospace,Menlo,monospace" font-size="9.5" font-weight="600">3D SHAPE · #${id} ${piece.type.toUpperCase()}</text>`,
    `<line x1="224" y1="12" x2="224" y2="${height - 12}" stroke="#2b303c"/>`,
    `<text x="${rightX}" y="19" fill="#9ba3b4" font-family="ui-monospace,Menlo,monospace" font-size="9.5" font-weight="600">OUTER FACES (${outer.length})</text>`,
    poly3d,
    callouts,
    flatCards,
    `</svg>`,
  ].join('');
  return { svg, width, height };
}

export function buildSliceInspectSvg(
  cube: InspectableCube,
  basis: SliceBasis,
  slots: readonly (Piece | null)[],
): { svg: string; width: number; height: number } {
  const width = 568, height = 318;
  const theme = cube.renderer.theme;
  // View onto this slice's mechanism plane, tilted slightly for crisp 3D depth.
  const sliceView = mat3.mul(
    mat3.mul(mat3.rotation(AXES[0], 16 * DEG), mat3.rotation(AXES[1], -16 * DEG)),
    basisToMat3(basis.right, basis.up, basis.out),
  );
  const assembledView = basisToMat3(basis.right, basis.up, basis.out);
  const present = slots.filter((p): p is Piece => p !== null);

  // Left label column
  const stateLabel = cube.puzzle.aligned ? 'aligned' : 'offset';
  const header = [
    `<text x="14" y="34" fill="#eef1f6" font-family="ui-monospace,Menlo,monospace" font-size="13" font-weight="700">${basis.title}</text>`,
    `<text x="14" y="51" fill="#8b93a5" font-family="ui-monospace,Menlo,monospace" font-size="9.5">${basis.notation} slice</text>`,
    `<rect x="14" y="62" width="54" height="17" rx="4" fill="#262a34" stroke="#363c4b"/>`,
    `<text x="41" y="73.5" fill="${cube.puzzle.aligned ? '#8fb0ff' : '#a9b1c2'}" font-family="ui-monospace,Menlo,monospace" font-size="9" text-anchor="middle">${stateLabel}</text>`,
  ].join('');

  // 3×3 grid of piece shape cards (matching Cuber's northWest..southEast grid)
  const gridX = 82, gridY = 14, cardW = 86, cardH = 92, gap = 7;
  const cells = COMPASS_SLOTS.map(({ name }, i) => {
    const col = i % 3, row = Math.floor(i / 3);
    const x = gridX + col * (cardW + gap);
    const y = gridY + row * (cardH + gap);
    const piece = slots[i];
    if (!piece) {
      return [
        `<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="6" fill="#21242d" stroke="#2f3442" stroke-dasharray="3 3"/>`,
        `<text x="${x + cardW / 2}" y="${y + 15}" fill="#767f91" font-family="ui-monospace,Menlo,monospace" font-size="9" text-anchor="middle">${name}</text>`,
        `<text x="${x + cardW / 2}" y="${y + 27}" fill="#646d7e" font-family="ui-monospace,Menlo,monospace" font-size="9" text-anchor="middle">13</text>`,
        `<text x="${x + cardW / 2}" y="${y + 58}" fill="#586070" font-family="ui-monospace,Menlo,monospace" font-size="9.5" text-anchor="middle">CORE</text>`,
      ].join('');
    }
    const id = pad2(cellId(piece.home));
    const shapeSvg = projectPiecesSvg(cube.puzzle, [piece], sliceView, theme, {
      cx: x + cardW / 2,
      cy: y + 60,
      size: 50,
      fitScale: 22,
    });
    return [
      `<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="6" fill="#252832" stroke="#343946"/>`,
      `<text x="${x + cardW / 2}" y="${y + 13}" fill="#9ba3b4" font-family="ui-monospace,Menlo,monospace" font-size="8.8" text-anchor="middle">${name}</text>`,
      `<text x="${x + cardW / 2}" y="${y + 24}" fill="#eef1f6" font-family="ui-monospace,Menlo,monospace" font-size="9.5" font-weight="700" text-anchor="middle">${id}</text>`,
      shapeSvg,
    ].join('');
  }).join('');

  // Right panel: assembled 9-piece Ghost Cube shape of this layer
  const panelX = 368;
  const assembled = projectPiecesSvg(cube.puzzle, present, assembledView, theme, {
    cx: panelX + 94,
    cy: 168,
    size: 176,
    labelPieces: true,
  });

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="#1a1c23" stroke="#2f3440"/>`,
    header,
    cells,
    `<line x1="${panelX - 6}" y1="14" x2="${panelX - 6}" y2="${height - 14}" stroke="#2b303c"/>`,
    `<text x="${panelX + 94}" y="27" fill="#9ba3b4" font-family="ui-monospace,Menlo,monospace" font-size="9.5" font-weight="600" text-anchor="middle">ASSEMBLED SHAPE</text>`,
    assembled,
    `</svg>`,
  ].join('');
  return { svg, width, height };
}

export function buildCompactFaceSvg(
  cube: InspectableCube,
  basis: SliceBasis,
  slots: readonly (Piece | null)[],
): { svg: string; width: number; height: number } {
  const width = 376, height = 132;
  const theme = cube.renderer.theme;
  const view = basisToMat3(basis.right, basis.up, basis.out);
  const present = slots.filter((p): p is Piece => p !== null);

  const gridX = 68, gridY = 8, cellW = 46, cellH = 36, gap = 4;
  const cells = slots.map((piece, i) => {
    const col = i % 3, row = Math.floor(i / 3);
    const x = gridX + col * (cellW + gap);
    const y = gridY + row * (cellH + gap);
    if (!piece) return '';
    const id = pad2(cellId(piece.home));
    const thumb = projectPiecesSvg(cube.puzzle, [piece], view, theme, {
      cx: x + 15,
      cy: y + cellH / 2,
      size: 26,
      fitScale: 10.5,
    });
    return [
      `<rect x="${x}" y="${y}" width="${cellW}" height="${cellH}" rx="4" fill="#252832" stroke="#333846"/>`,
      thumb,
      `<text x="${x + cellW - 4}" y="${y + cellH / 2 + 3.2}" fill="#e2e6ee" font-family="ui-monospace,Menlo,monospace" font-size="9.5" font-weight="600" text-anchor="end">${id}</text>`,
    ].join('');
  }).join('');

  const assembled = projectPiecesSvg(cube.puzzle, present, view, theme, {
    cx: 300,
    cy: height / 2,
    size: 112,
  });

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="8" fill="#1a1c23" stroke="#2c313d"/>`,
    `<text x="12" y="26" fill="#eef1f6" font-family="ui-monospace,Menlo,monospace" font-size="11.5" font-weight="700">${basis.title}</text>`,
    `<text x="12" y="42" fill="#7c8598" font-family="ui-monospace,Menlo,monospace" font-size="9">${basis.notation}</text>`,
    cells,
    `<line x1="224" y1="10" x2="224" y2="${height - 10}" stroke="#2a2f3b"/>`,
    assembled,
    `</svg>`,
  ].join('');
  return { svg, width, height };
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
// so that it reads as texture. `lettered` is for writing over the piece,
// which has to stand out from that. It does so by contrast alone: bold
// characters are not reliably as wide as regular ones in a console's font,
// and a label that is a hair wide pushes the rest of its row out of line.
// Given the way its face points, a part is also darkened as it turns from
// the lamp.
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

// The lightness a character is printed in on a grey of a given lightness, to
// read as texture: a little darker than a light grey, lighter than a dark one.
const inkOn = (light: number): number => light + (light > 0.55 ? -0.2 : 0.17);

// The CSS for a character on a grey of a given lightness.
//
// A console lays these runs out in one of two ways: as plain inline text,
// where padding only stretches the background, or as boxes in the line,
// where padding makes the line taller. Either way a run ends exactly where
// the next begins, beside it or below it, and where that falls part-way
// through a pixel a hair of the console shows between them. So each run
// reaches a pixel further right and a pixel further down than its place,
// under whatever comes next, which is drawn over it. The negative margins
// take that pixel back out of the layout, so nothing moves.
function toned(light: number, lettered: boolean): string {
  const pen = lettered ? (light > 0.55 ? 0.15 : 0.97) : inkOn(light);
  return `background:oklch(${light.toFixed(2)} 0 0);color:oklch(${pen.toFixed(2)} 0 0);padding:1px 1px 2px 0;margin:0 -1px -1px 0;`;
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
// there, which are in the puzzle's units with y up. The pieces are where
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

// What to print once, when the page loads: the front face, and things to try.
export function welcome(cube: InspectableCube): void {
  print([
    '',
    ...indented(new SliceView(cube, 'front').picture(4)),
    '',
    '  Ghost Cube. Solved by shape alone, and scriptable from here:',
    '',
    "    cube.twist( 'rdRD'.multiply( 6 ))",
    '    cube.inspect()',
    '    cube.front.inspect()',
    '    cube.front.northEast.inspect()',
    '    cube.shuffle()   cube.shift()   cube.rewind()',
    '    cube.playOpening()',
    '',
    "  Every inspect() prints in ASCII. Pass 'svg' for drawings instead:",
    '',
    "    cube.front.inspect( 'svg' )",
    '',
  ]);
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

  inspect(mode: InspectMode = 'ascii'): void {
    if (mode === 'svg') this.#inspectSvg();
    else this.#inspectAscii();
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
  // As on Cuber's cubelet diagram every sticker is named: on the sticker if
  // there is room, and otherwise beside the piece with a pointer to it, which
  // bends when the clear way in is from above or below. The piece is shaded
  // as the finish has it, and the table shows each side's ink on that side's shade.
  #inspectAscii(): void {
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

    // A side with no sticker is named as well, as on Cuber's diagram: beside
    // the piece, on the side of the picture that it faces. One that is seen
    // end-on faces no side of the page, so if it points away it goes above,
    // where the back of a drawn cube is, and if it points at you, below.
    const onPage = mat3.mul(view, mat3.transpose(shellFrontMat(this.#cube.puzzle)));   // the six sides, as the picture has them
    const tall = cells.length, wide = Math.max(0, ...cells.map((row) => row.length));
    const notes = sides.flatMap((face, i): Note[] => {
      if (face) return [];
      const [x, y, z] = mat3.apply(onPage, VIEW_SIDE_DIRS[i]);
      const flat = Math.hypot(x, y) < 0.35;
      const side = flat ? (z < 0 ? 'above' : 'below') : Math.abs(x) >= Math.abs(y) ? (x < 0 ? 'left' : 'right') : y > 0 ? 'above' : 'below';
      // In line with the middle of the piece, moved a little the way the side leans.
      const at = side === 'left' || side === 'right' ? tall / 2 - (y * tall) / 3 : wide / 2 + (x * wide) / 3;
      return [{ text: `${SIDE_NAMES[i].toLowerCase()} ${i} NA`, side, at }];
    });

    // Shade what lies on the piece, and leave everything else plain. That
    // includes a pointer's line where it crosses the piece on its way to a
    // sticker: it stays one colour from its label to its tip, whatever shade
    // of plastic it passes over.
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

  #inspectSvg(): void {
    const { piece } = this;
    const sides = pieceSideFaces(this.#cube, piece);
    const parts: string[] = [`%c${this.#facts()}\n`];
    const styles: string[] = ['font-family:ui-monospace,Menlo,monospace;line-height:1.45;'];
    SIDE_NAMES.forEach((name, i) => {
      const face = sides[i];
      const row = ` ${i}  ${name.padEnd(7)} `;
      if (face) {
        const desc = `${polygonLabel(face)} (${faceArea(face.verts).toFixed(2)})`.padEnd(24);
        parts.push(`\n%c${row}${desc}%c`);
        styles.push(
          'font-family:ui-monospace,Menlo,monospace;background:#2b2f3a;color:#eef1f6;border-radius:2px;padding:1px 4px;',
          '',
        );
      } else {
        parts.push(`\n%c${row}${'NA (cut)'.padEnd(24)}%c`);
        styles.push('font-family:ui-monospace,Menlo,monospace;color:#788092;padding:1px 4px;', '');
      }
    });
    console.log(parts.join(''), ...styles);

    const { svg, width, height } = buildPieceInspectSvg(this.#cube, piece);
    logSvg(svg, width, height);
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

  inspect(mode: InspectMode = 'ascii'): void {
    if (mode === 'svg') {
      const { svg, width, height } = buildSliceInspectSvg(this.#cube, this.#basis(), this.#slots());
      logSvg(svg, width, height);
      return;
    }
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

  inspectCompact(): void {
    const basis = this.#basis();
    const { svg, width, height } = buildCompactFaceSvg(this.#cube, basis, this.#slots());
    logSvg(svg, width, height);
  }
}

export function inspectCube(cube: InspectableCube, mode: InspectMode = 'ascii'): void {
  const faces: SliceName[] = ['front', 'up', 'right', 'down', 'left', 'back'];
  if (mode === 'svg') {
    for (const name of faces) new SliceView(cube, name).inspectCompact();
    return;
  }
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
    "  each piece as it looks from that side, numbered by its ID",
    "  cube.front.inspect() draws a face   cube.inspect( 'svg' ) for drawings",
  ]);
}
