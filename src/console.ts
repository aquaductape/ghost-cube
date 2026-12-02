// DevTools console inspector, modelled on Cuber (https://iamthecu.be/).
// Because the Ghost Cube has no face colours — every piece is solved by shape
// alone — `cube.inspect()`, `cube.front.inspect()`, and
// `cube.front.northEast.inspect()` render the actual 3D & 2D piece shapes
// directly inside Chrome DevTools via inline SVG data URLs.

import { AXES, DEG, sub, scale, dot, cross, length, normalize, clamp, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';
import type { Face } from './geometry';
import type { Piece, Puzzle } from './puzzle';
import type { ThemeName } from './renderer';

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

  inspect(): void {
    const { piece } = this;
    const { puzzle } = this.#cube;
    const yLayer = piece.pos[1];
    const angleDeg = Math.round(puzzle.baseAngle(1, yLayer) / DEG);
    const sides = pieceSideFaces(this.#cube, piece);

    const meta = [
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

    const parts: string[] = [`%c${meta}\n`];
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

  inspect(): void {
    const basis = this.#basis();
    const { svg, width, height } = buildSliceInspectSvg(this.#cube, basis, this.#slots());
    logSvg(svg, width, height);
  }

  inspectCompact(): void {
    const basis = this.#basis();
    const { svg, width, height } = buildCompactFaceSvg(this.#cube, basis, this.#slots());
    logSvg(svg, width, height);
  }
}

export function inspectCube(cube: InspectableCube): void {
  const faces: SliceName[] = ['front', 'up', 'right', 'down', 'left', 'back'];
  for (const name of faces) new SliceView(cube, name).inspectCompact();
}
