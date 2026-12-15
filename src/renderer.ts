// SVG renderer. Every visible face of every piece is one <polygon>; the 3D
// maths happens here in TypeScript and the browser only fills flat shapes.
//
// Depth order is exact, not approximate. Each piece lives inside its own cell
// of the 3×3×3 grid, and the three layers of the twisting axis are separated
// by flat planes however far they are turned, so walking the grid away-from-
// the-eye first (a tiny BSP traversal) always paints pieces back to front.

import { AXES, DEG, add, sub, scale, dot, cross, normalize, clamp, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';
import { chromaForLightness, compositeHex, hexAlpha, hexToOklch, isDarkHex, oklchCss, oklchToRgb, parseHex, stripHexAlpha } from './textures/color';
import type { Oklch } from './textures/color';
import { getCssToSvg, isHtmlMarkup, loadCssToSvg } from './textures/css-svg-loader';
import type { CssToSvgResult, ImageSize } from './textures/css-svg-loader';
import { DEFAULT_HTML_STICKER_SETTINGS, parseHtmlStickerSettings } from './textures/html-sticker-meta';
import type { HtmlStickerFit } from './textures/html-sticker-meta';
import { isShaderMarkup, parseShaderStickerSettings } from './textures/shader-sticker';
import {
  INSET_SVG_SCALE,
  getStickerInset,
  loadStickerInset,
} from './textures/sticker-inset-loader';
import type {
  LinearGradientSpec,
  StickerInsetArt,
  StickerInsetGeometry,
  StickerInsetModule,
} from './textures/sticker-inset-loader';
import type { Decal, Face, Tile } from './puzzles/geometry';
import type { Piece, Puzzle } from './puzzles/puzzle';
import { Covered } from './puzzles/covered';

export { hexToOklch, isDarkHex, oklchCss, parseHex };
export type { Oklch };

const SVG = 'http://www.w3.org/2000/svg';
export const CAMERA = 13;                   // eye distance from the centre, in cubies
const EYE: Vec3 = [0, 0, CAMERA];
export const LIGHT = normalize([-0.45, 0.8, 0.55]);
const RIM_LIGHT = normalize([0.72, 0.34, 0.60]);

export interface ShadowScene {
  readonly meshId: number;
  readonly puzzle: Puzzle;
  readonly focal: number;
  readonly viewW: number;
  readonly viewH: number;
  readonly offsetY: number;
  readonly transforms: Float32Array;
  readonly pieceCount: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly centerZ: number;
  readonly radius: number;
  readonly opacity: number;
}

export interface HtmlStickerWall {
  readonly poly: Float32Array;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
  readonly shadeFill: string;
  readonly shadeAlpha: number;
}

export interface HtmlStickerDraw {
  readonly pieceIndex: number;
  readonly faceIndex: number;
  readonly shell: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly orderIndex: number;
  readonly isBack?: boolean;
  readonly poly: Float32Array;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
  readonly lit: number;
  readonly opacity: number;
  readonly pieceView?: readonly number[];
  readonly walls?: readonly HtmlStickerWall[];
}

export interface HtmlStickerDecalDraw {
  readonly orderIndex: number;
  readonly opacity: number;
  readonly decal: Decal;
  readonly cutoutPath: string | null;
  readonly cutoutRadius: number;
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly dx: number;
  readonly dy: number;
  readonly sheenStop0: number;
  readonly sheenStop1: number;
  readonly sheenStop2: number;
  readonly color: string;
  readonly filmColor: string | null;
  readonly shadowStroke: string | null;
  readonly highlightStroke: string | null;
  readonly edgeStroke: string | null;
}

export interface HtmlOccluderHull {
  readonly orderIndex: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly poly: Float32Array;
  readonly bodyPoly?: Float32Array;
}

export interface HtmlStickerScene {
  readonly html: string | null;
  readonly shader: string | null;
  readonly liveTab: boolean;
  readonly inset: boolean;
  readonly align: boolean;
  readonly faceRot: readonly number[] | null;
  readonly originX: number;
  readonly originY: number;
  readonly viewW: number;
  readonly viewH: number;
  readonly draws: readonly HtmlStickerDraw[];
  readonly decals: readonly HtmlStickerDecalDraw[];
  readonly occluders: readonly HtmlOccluderHull[];
}

let nextShadowMeshId = 1;
export const FLOOR_Y = -2.85;               // horizontal shadow plane under the puzzle, in cubies
const SHADOW_SLANT_X = (-LIGHT[0] / LIGHT[1]) * 0.05;
const SHADOW_SLANT_Z = (-LIGHT[2] / LIGHT[1]) * 0.05;
const NONE: Vec3 = [0, 0, 0];
const EMPTY_POLY = new Float32Array(0);

// A finish. Colours are functions of how brightly a face is lit, from 0 to 1.
type Shade = (lit: number) => string;
type Colour = readonly [number, number, number];
// What a mirror finish sees in a given direction (x right, y up, z towards
// you): its red, green and blue, each from 0 to 255, left in `into`. It is
// asked some 3,000 times a frame, so it takes and gives plain numbers.
type Surroundings = (right: number, up: number, back: number, into: Float64Array) => void;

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

const smooth = (from: number, to: number, x: number): number => {
  const t = clamp((x - from) / (to - from), 0, 1);
  return t * t * (3 - 2 * t);
};
const rgb = (r: number, g: number, b: number): string => `rgb(${r}, ${g}, ${b})`;

// A pale sticker in OKLCH: brightest facing the light, with a darker raised edge.
function paleStickers(h: number, chroma: number, darkest: number, range: number): Painted['stickers'] {
  const glow = (lit: number) => 0.18 + 0.82 * lit;
  return {
    top: (lit) => {
      const g = glow(lit);
      return oklchCss(darkest + range * g, chroma * (1 - 0.72 * g), h);
    },
    edge: (lit) => oklchCss(darkest + range * glow(lit) * 0.62, chroma * 0.92, h),
  };
}

// Black plastic in OKLCH: its edges catch the light and its grooves fall into shadow.
function blackPlastic(darkest: number): Pick<Painted, 'plastic' | 'groove'> {
  return {
    plastic: {
      top: (lit) => oklchCss(darkest + 0.118 * lit, 0.004 + 0.006 * lit, 264.5),
      edge: (lit) => oklchCss(darkest + 0.128 + 0.118 * lit, 0.011, 264.5),
    },
    groove: (lit) => oklchCss((darkest + 0.118 * lit) * 0.62, 0.004, 264.5),
  };
}

// A photographer's light tent as chrome would see it, by angle above the
// horizon: a pale table underneath, the dark line where it ends, a bright
// wall, and a warm ceiling. It is lit from the left, and the room behind the
// camera is dimmer.
export type MetallicEnv = 'default' | 'dark' | 'light';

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
// The same, laid out flat to be read quickly: the angles, then the colours.
const TENT_AT = Float64Array.from(TENT, ([at]) => at);
const TENT_TONE = Float64Array.from(TENT.flatMap(([, tone]) => tone));

let activeMetallicEnv: MetallicEnv = 'default';

const studioTent: Surroundings = (right, up, back, into) => {
  const dim = (1 - 0.17 * smooth(-0.2, 0.9, right)) * (1 - 0.3 * smooth(0.3, 1, back));
  // The tone changes with the angle through the tent's stops: find the first
  // stop at or past it, and mix that with the one before.
  const angle = Math.asin(clamp(up, -1, 1)) / DEG;
  const last = TENT_AT.length - 1;
  let next = 0;
  while (next <= last && !(TENT_AT[next] >= angle)) next++;
  if (next === 0 || next > last) {
    // Below them all or above them all: the first stop's tone or the last's.
    const tone = (next ? last : 0) * 3;
    into[0] = TENT_TONE[tone] * dim;
    into[1] = TENT_TONE[tone + 1] * dim;
    into[2] = TENT_TONE[tone + 2] * dim;
    return;
  }
  const a = (next - 1) * 3, b = next * 3;
  const t = (angle - TENT_AT[next - 1]) / (TENT_AT[next] - TENT_AT[next - 1]);
  into[0] = (TENT_TONE[a] + (TENT_TONE[b] - TENT_TONE[a]) * t) * dim;
  into[1] = (TENT_TONE[a + 1] + (TENT_TONE[b + 1] - TENT_TONE[a + 1]) * t) * dim;
  into[2] = (TENT_TONE[a + 2] + (TENT_TONE[b + 2] - TENT_TONE[a + 2]) * t) * dim;
};

// High-contrast dark studio HDRI matching the dark page stage: deep glossy studio walls
// paired with crisp overhead-left key softbox & vertical rim strip lights so every 3D
// facet and curved bevel reflects geometrically coherent chrome highlights.
const studioDark: Surroundings = (right, up, back, into) => {
  // Deep dark studio ambient with subtle upward dome gradient and front-left fill bounce.
  const dome = 34 + 46 * smooth(-0.35, 0.85, up) * (1 - 0.28 * smooth(0.25, 1, back));
  const floorBounce = 58 * smooth(-0.85, -0.25, up) * (1 - smooth(-0.22, -0.02, up)) * (0.65 + 0.35 * smooth(-0.4, 0.8, -right));
  // Crisp dark studio horizon gap so curved bevels flash dramatic dark-to-bright transitions.
  const horizonDip = 1 - 0.65 * smooth(-0.14, -0.05, up) * (1 - smooth(-0.04, 0.05, up));
  // Primary front-left key softbox: sweeps smoothly across front-left facets (keeping
  // dark printed logos clearly legible) while angled shadows stay deep obsidian chrome.
  const keyBox = smooth(-0.98, -0.76, right) * (1 - smooth(0.06, 0.28, right))
    * smooth(-0.34, -0.06, up) * (1 - smooth(0.56, 0.78, up))
    * (0.50 + 0.50 * smooth(-0.2, 0.35, back));
  // Controlled overhead ceiling softbox (gives sleek metallic gradient on top facets without whiteout).
  const topStrip = smooth(0.58, 0.76, up) * (1 - smooth(0.92, 0.995, up))
    * smooth(-0.58, -0.24, right) * (1 - smooth(0.32, 0.66, right));
  // Right-side vertical studio fill strip for sleek rim separation on right-facing facets.
  const rimStrip = smooth(0.38, 0.58, right) * (1 - smooth(0.86, 0.98, right))
    * smooth(-0.42, -0.18, up) * (1 - smooth(0.45, 0.68, up))
    * (0.55 + 0.45 * smooth(-0.3, 0.4, back));
  // Lower-left subtle reflector bounce so downward facets stay legible glossy metal.
  const card = smooth(-0.92, -0.62, right) * (1 - smooth(0.04, 0.26, right))
    * smooth(-0.74, -0.46, up) * (1 - smooth(-0.22, -0.06, up));

  const base = (dome + floorBounce) * horizonDip;
  const lum = clamp(base + keyBox * 172 + topStrip * 108 + rimStrip * 165 + card * 105, 14, 248);
  // Subtle cool-slate room tone in shadows, pure crisp studio white in softboxes.
  const cool = (1 - clamp((lum - 85) / 160, 0, 1)) * 0.055;
  into[0] = clamp(lum * (1 - cool * 0.8), 0, 255);
  into[1] = clamp(lum * (1 - cool * 0.25), 0, 255);
  into[2] = clamp(lum * (1 + cool * 0.85), 0, 255);
};

// High-key bright studio light-tent matching the light page stage: realistic pewter-silver
// room ceiling & luminous white walls with crisp photographer's negative-fill horizon flags,
// keeping bright silver & colored chrome clearly separated from the white page background.
const studioLight: Surroundings = (right, up, back, into) => {
  // Bright neutral studio walls (~208-226) tapering smoothly to a darker overhead room
  // ceiling (~155-182, matching real chrome photographed on a white studio table).
  const ceiling = smooth(0.24, 0.88, up);
  let lum = (218 - 54 * ceiling) - 20 * smooth(0.28, 1, back) - 16 * smooth(-0.1, 0.85, right);
  // Focused overhead studio key softbox strip (creates crisp specular sweep without washing out top).
  const keyBox = smooth(-0.88, -0.62, right) * (1 - smooth(0.10, 0.36, right))
    * smooth(-0.12, 0.12, up) * (1 - smooth(0.56, 0.78, up));
  const ceilingLight = smooth(0.46, 0.62, up) * (1 - smooth(0.76, 0.90, up))
    * smooth(-0.65, -0.35, right) * (1 - smooth(0.18, 0.48, right));
  // Lower white table bounce underneath the cube.
  const table = smooth(-0.85, -0.28, up) * (1 - smooth(-0.20, -0.05, up));
  lum += keyBox * 36 + ceilingLight * 48 + table * 22;

  // Crisp negative-fill horizon stripe (gives curved chrome bevels their unmistakable dark/white flash).
  const horizonFlag = smooth(-0.15, -0.06, up) * (1 - smooth(-0.04, 0.05, up));
  // Secondary camera-side negative-fill card for clean mirror depth on angled right facets.
  const sideFlag = smooth(0.24, 0.44, right) * (1 - smooth(0.78, 0.92, right))
    * smooth(-0.34, -0.14, up) * (1 - smooth(0.26, 0.46, up))
    * (0.45 + 0.55 * smooth(-0.1, 0.45, back));
  // Subtle dark studio skylight frame line on the upper ceiling.
  const topFrame = smooth(0.66, 0.74, up) * (1 - smooth(0.77, 0.85, up));

  lum *= 1 - 0.76 * horizonFlag;
  lum *= 1 - 0.48 * sideFlag;
  lum *= 1 - 0.32 * topFrame;
  lum = clamp(lum, 34, 254);

  // Clean platinum-silver tone (faintest cool overhead light, faintest warm tabletop bounce).
  const warmHint = ceiling * 0.014;
  into[0] = clamp(lum * (0.996 + warmHint), 0, 255);
  into[1] = clamp(lum * 0.998, 0, 255);
  into[2] = clamp(lum * (1.004 - warmHint), 0, 255);
};

const studio: Surroundings = (right, up, back, into) => {
  if (activeMetallicEnv === 'dark') studioDark(right, up, back, into);
  else if (activeMetallicEnv === 'light') studioLight(right, up, back, into);
  else studioTent(right, up, back, into);
};

export const THEMES = {
  // Black stickers on white plastic (OKLCH). The stylesheet turns the printed
  // marks white to match.
  black: {
    stickers: {
      top: (lit) => oklchCss(0.19 + 0.115 * lit, 0.005 + 0.005 * lit, 264.5),
      edge: (lit) => oklchCss(0.315 + 0.105 * lit, 0.011 + 0.004 * lit, 264.5),
    },
    // Bright white even in shade, with only soft seams between the pieces.
    plastic: {
      top: (lit) => oklchCss(0.933 + 0.06 * lit, 0.0035 * (1 - 0.85 * lit), 84.6),
      edge: (lit) => oklchCss(0.895 + 0.06 * lit, 0.0042 * (1 - 0.6 * lit), 84.6),
    },
    groove: (lit) => oklchCss(0.848 + 0.06 * lit, 0.005, 84.6),
  },
  white: { stickers: paleStickers(84.6, 0.018, 0.748, 0.238), ...blackPlastic(0.167) },
  // Chrome plated all over, with no stickers. Every face and every bevel is
  // a mirror; nothing is outlined, so pieces are told apart by their bevels.
  silver: { mirror: studio },
} satisfies Record<string, Theme>;

// Heuristic for image URLs that may carry multi-frame animations (GIF, WebP,
// APNG, AVIF, or extensionless media CDN endpoints). Static SVGs/PNGs/JPEGs
// return false so they pay zero per-frame invalidation cost.
function isAnimatedImageUrl(url: string): boolean {
  if (/^data:image\/(?:gif|webp|apng|avif)\b/i.test(url)) return true;
  if (/^data:/i.test(url)) return false;
  const path = url.split(/[?#]/, 1)[0];
  if (/\.(?:gif|webp|apng|avif)$/i.test(path)) return true;
  if (/^https?:\/\//i.test(url) && !/\.(?:png|jpe?g|svgz?|bmp|ico)$/i.test(path)) return true;
  return false;
}

export const STICKER_TEX_SIZE = 240;

// 2D texture orientation for each of the 6 shell faces (+x, -x, +y, -y, +z, -z),
// right-handed and upright in the default marks-in-front cube view (+Y = front).
export const SHELL_UV_UPRIGHT: readonly { across: Vec3; down: Vec3 }[] = [
  { across: [0, -1, 0], down: [0, 0, 1] },  // 0: +X (Right)
  { across: [0, 1, 0], down: [0, 0, 1] },   // 1: -X (Left)
  { across: [1, 0, 0], down: [0, 0, 1] },   // 2: +Y (Front)
  { across: [-1, 0, 0], down: [0, 0, 1] },  // 3: -Y (Back)
  { across: [1, 0, 0], down: [0, -1, 0] },  // 4: +Z (Down)
  { across: [1, 0, 0], down: [0, 1, 0] },   // 5: -Z (Up)
];

// Seam-aligned (mirrored) UV orientation: lines up adjacent faces 1:1 across
// shared edges around Front (+Y) and the equator, placing Top, Left, and Front
// origins (0, 0) together at the Front-Top-Left corner (-1, +1, -1).
export const SHELL_UV_ALIGNED: readonly { across: Vec3; down: Vec3 }[] = [
  { across: [0, 1, 0], down: [0, 0, 1] },   // 0: +X (Right)
  { across: [0, -1, 0], down: [0, 0, 1] },  // 1: -X (Left)
  { across: [1, 0, 0], down: [0, 0, 1] },   // 2: +Y (Front)
  { across: [-1, 0, 0], down: [0, 0, 1] },  // 3: -Y (Back)
  { across: [1, 0, 0], down: [0, 1, 0] },   // 4: +Z (Down)
  { across: [1, 0, 0], down: [0, -1, 0] },  // 5: -Z (Up)
];

// Per-face clockwise quarter-turns (0..3) indexed by shell face [R, L, F, B, D, U].
export type FaceRotations = readonly [number, number, number, number, number, number];

export function normalizeFaceRot(rot: readonly number[] | null | undefined): FaceRotations | null {
  if (!Array.isArray(rot) || rot.length !== 6) return null;
  let any = false;
  const out: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 6; i++) {
    const v = ((Math.round(Number(rot[i]) || 0) % 4) + 4) % 4;
    out[i] = v;
    if (v !== 0) any = true;
  }
  return any ? out : null;
}

export function normalizeLogoOutline(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const clamped = clamp(Math.round(value * 100) / 100, 0, 2);
  return Math.abs(clamped - 1) < 0.005 ? null : clamped;
}

export type SurfaceEdge = 'folded' | string | null;

export function normalizeSurfaceEdge(value: unknown, allowFolded = true): SurfaceEdge {
  if (value === 'folded') return allowFolded ? 'folded' : null;
  if (typeof value === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value.trim())) {
    return value.trim().toLowerCase();
  }
  return null;
}

export interface CustomTheme {
  stickers: string;             // #rrggbb or #rrggbbaa (solid/translucent color, or backing under CSS pattern)
  plastic: string;              // #rrggbb or #rrggbbaa (solid/translucent color, or backing under CSS pattern)
  metallic: boolean;
  logo: boolean;
  logoColor: string | null;     // null = automatic contrast against stickers (#rrggbb or #rrggbbaa)
  logoFilmColor?: string | null; // null = clear vinyl sheen; #rrggbb/#rrggbbaa = tint on transparent cutout area
  logoOutline?: number | null;  // null/1 = default built-in outline strength; 0..2 = custom strength (0%..200%)
  stickerCss?: string | null;   // optional CSS background/gradient/image or <svg> for stickers
  stickerAlign?: boolean;       // line up sticker pattern seamlessly across adjacent cube faces
  stickerFaceRot?: FaceRotations | null; // per-face 90° CW rotations [R, L, F, B, D, U]
  stickerInset?: boolean;       // inset CSS/SVG pattern per individual sticker polygon
  stickerEdge?: SurfaceEdge;    // null = auto edge, 'folded' = wrap pattern onto edge, '#rrggbb[aa]' = custom edge color
  plasticCss?: string | null;   // optional CSS background/gradient/image or <svg> for body plastic
  plasticAlign?: boolean;       // line up body pattern seamlessly across adjacent cube faces
  plasticFaceRot?: FaceRotations | null; // per-face 90° CW rotations [R, L, F, B, D, U]
  plasticEdge?: SurfaceEdge;    // null = auto edge, 'folded' = wrap pattern onto edge, '#rrggbb[aa]' = custom edge color
}

export const DEFAULT_CUSTOM_THEME: CustomTheme = {
  stickers: '#e5be5c',
  plastic: '#16181f',
  metallic: false,
  logo: true,
  logoColor: null,
  logoFilmColor: null,
  logoOutline: null,
  stickerCss: null,
  stickerAlign: false,
  stickerFaceRot: null,
  stickerInset: false,
  stickerEdge: null,
  plasticCss: null,
  plasticAlign: false,
  plasticFaceRot: null,
  plasticEdge: null,
};

// Custom-theme equivalents of each built-in finish, used to seed the color
// editor from whichever built-in finish was active when entering Customize.
export const BUILTIN_CUSTOM_BASES: Record<keyof typeof THEMES, CustomTheme> = {
  black: { stickers: '#1a1c20', plastic: '#f7f6f3', metallic: false, logo: true, logoColor: null, logoFilmColor: null, logoOutline: null, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false, stickerEdge: null, plasticCss: null, plasticAlign: false, plasticFaceRot: null, plasticEdge: null },
  white: { stickers: '#e7e4dc', plastic: '#15171c', metallic: false, logo: true, logoColor: null, logoFilmColor: null, logoOutline: null, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false, stickerEdge: null, plasticCss: null, plasticAlign: false, plasticFaceRot: null, plasticEdge: null },
  silver: { stickers: '#f4f5f7', plastic: '#15171c', metallic: true, logo: true, logoColor: null, logoFilmColor: null, logoOutline: null, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false, stickerEdge: null, plasticCss: null, plasticAlign: false, plasticFaceRot: null, plasticEdge: null },
};

export function autoLogoColor(stickersHex: string): string {
  return isDarkHex(stickersHex) ? '#ebe9e4' : '#14161b';
}

export function autoLogoColorForCustom(custom: CustomTheme): string {
  let surfaceHex: string;
  if (!custom.metallic && custom.stickerInset && custom.stickerCss) {
    const insetMod = getStickerInset();
    const spec = insetMod ? insetMod.parseLinearGradientSpec(custom.stickerCss) : null;
    surfaceHex = spec && insetMod
      ? insetMod.insetCenterHex(spec, custom.plastic)
      : compositeHex(custom.stickers, custom.plastic);
  } else {
    surfaceHex = custom.metallic ? stripHexAlpha(custom.stickers) : compositeHex(custom.stickers, custom.plastic);
  }
  if (custom.logoFilmColor) {
    surfaceHex = compositeHex(custom.logoFilmColor, surfaceHex);
  }
  return autoLogoColor(surfaceHex);
}

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(encoded: string): string | null {
  try {
    const pad = encoded.length % 4 === 0 ? '' : '='.repeat(4 - (encoded.length % 4));
    const bin = atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

// Compact shareable code:
//   "<stickers>-<plastic>[-<logoColor>]-<m|p><1|0>[a|i][r<6×0-3>][b][q<6×0-3>][f<filmHex>][o<0-200>][~<b64(stickerCss)>][~<b64(plasticCss)>]"
// Omits <logoColor> when using automatic contrast, omits align/inset/rotation/film/outline flags when default,
// and omits ~<css> segments for solid colours (100% backward-compatible).
export function encodeCustomTheme(custom: CustomTheme): string {
  const s = custom.stickers.replace(/^#/, '').toLowerCase();
  const p = custom.plastic.replace(/^#/, '').toLowerCase();
  const sCss = custom.stickerCss?.trim() || '';
  const pCss = custom.plasticCss?.trim() || '';
  const sRot = sCss && !custom.stickerInset ? normalizeFaceRot(custom.stickerFaceRot) : null;
  const pRot = pCss ? normalizeFaceRot(custom.plasticFaceRot) : null;
  const stickerFlag = sCss
    ? (custom.stickerInset ? 'i' : `${custom.stickerAlign ? 'a' : ''}${sRot ? `r${sRot.join('')}` : ''}`)
    : '';
  const plasticFlag = pCss ? `${custom.plasticAlign ? 'b' : ''}${pRot ? `q${pRot.join('')}` : ''}` : '';
  const filmFlag = custom.logoFilmColor ? `f${custom.logoFilmColor.replace(/^#/, '').toLowerCase()}` : '';
  const outlineNorm = normalizeLogoOutline(custom.logoOutline);
  const outlineFlag = outlineNorm !== null ? `o${Math.round(outlineNorm * 100)}` : '';
  const sEdgeNorm = normalizeSurfaceEdge(custom.stickerEdge, Boolean(sCss));
  const pEdgeNorm = normalizeSurfaceEdge(custom.plasticEdge, Boolean(pCss));
  const sEdgeFlag = sEdgeNorm === 'folded' ? 'sw' : sEdgeNorm ? `s${sEdgeNorm.replace(/^#/, '')}` : '';
  const pEdgeFlag = pEdgeNorm === 'folded' ? 'kw' : pEdgeNorm ? `k${pEdgeNorm.replace(/^#/, '')}` : '';
  const mode = `${custom.metallic ? 'm' : 'p'}${custom.logo ? '1' : '0'}${stickerFlag}${plasticFlag}${filmFlag}${outlineFlag}${sEdgeFlag}${pEdgeFlag}`;
  const base = custom.logoColor
    ? `${s}-${p}-${custom.logoColor.replace(/^#/, '').toLowerCase()}-${mode}`
    : `${s}-${p}-${mode}`;
  if (pCss) {
    return `${base}~${sCss ? encodeBase64Url(sCss) : ''}~${encodeBase64Url(pCss)}`;
  }
  return sCss ? `${base}~${encodeBase64Url(sCss)}` : base;
}

export function decodeCustomThemeParts(
  basePart: string,
  stickerCss: string | null,
  plasticCss: string | null,
): CustomTheme | null {
  const m = /^([0-9a-f]{6}(?:[0-9a-f]{2})?)-([0-9a-f]{6}(?:[0-9a-f]{2})?)(?:-([0-9a-f]{6}(?:[0-9a-f]{2})?|auto))?(?:-([mp])([01])?([ai])?(?:r([0-3]{6}))?(b)?(?:q([0-3]{6}))?(?:f([0-9a-f]{6}(?:[0-9a-f]{2})?))?(?:o(\d{1,3}))?(?:s(w|[0-9a-f]{6}(?:[0-9a-f]{2})?))?(?:k(w|[0-9a-f]{6}(?:[0-9a-f]{2})?))?)?$/i.exec(basePart);
  if (!m) return null;

  const stickers = `#${m[1].toLowerCase()}`;
  const plastic = `#${m[2].toLowerCase()}`;
  const logoColor = m[3] && m[3].toLowerCase() !== 'auto' ? `#${m[3].toLowerCase()}` : null;
  const metallic = m[4]?.toLowerCase() === 'm';
  const logo = m[5] !== '0';
  const sFlag = m[6]?.toLowerCase() ?? '';
  const stickerAlign = Boolean(stickerCss && sFlag === 'a');
  const stickerInset = Boolean(stickerCss && sFlag === 'i');
  const stickerFaceRot = stickerCss && !stickerInset && m[7]
    ? normalizeFaceRot([...m[7]].map(Number))
    : null;
  const plasticAlign = Boolean(plasticCss && m[8]);
  const plasticFaceRot = plasticCss && m[9]
    ? normalizeFaceRot([...m[9]].map(Number))
    : null;
  const logoFilmColor = m[10] ? `#${m[10].toLowerCase()}` : null;
  const logoOutline = m[11] !== undefined ? normalizeLogoOutline(Number(m[11]) / 100) : null;
  const sEdgeRaw = m[12]?.toLowerCase();
  const stickerEdge = sEdgeRaw ? normalizeSurfaceEdge(sEdgeRaw === 'w' ? 'folded' : `#${sEdgeRaw}`, Boolean(stickerCss)) : null;
  const pEdgeRaw = m[13]?.toLowerCase();
  const plasticEdge = pEdgeRaw ? normalizeSurfaceEdge(pEdgeRaw === 'w' ? 'folded' : `#${pEdgeRaw}`, Boolean(plasticCss)) : null;
  return {
    stickers,
    plastic,
    metallic,
    logo,
    logoColor,
    logoFilmColor,
    logoOutline,
    stickerCss,
    stickerAlign,
    stickerFaceRot,
    stickerInset,
    stickerEdge,
    plasticCss,
    plasticAlign,
    plasticFaceRot,
    plasticEdge,
  };
}

export function decodeCustomTheme(code: string): CustomTheme | null {
  const trimmed = code.trim();
  const parts = trimmed.split('~');
  if (parts.length > 3) return null;
  const basePart = parts[0];

  let stickerCss: string | null = null;
  let plasticCss: string | null = null;
  if (parts.length === 2) {
    if (!parts[1] || parts[1].startsWith('!')) return null;
    const decoded = decodeBase64Url(parts[1]);
    if (!decoded) return null;
    stickerCss = decoded;
  } else if (parts.length === 3) {
    if (parts[1]) {
      if (parts[1].startsWith('!')) return null;
      const decoded = decodeBase64Url(parts[1]);
      if (!decoded) return null;
      stickerCss = decoded;
    }
    if (!parts[2] || parts[2].startsWith('!')) return null;
    const decodedPlastic = decodeBase64Url(parts[2]);
    if (!decodedPlastic) return null;
    plasticCss = decodedPlastic;
  }

  return decodeCustomThemeParts(basePart, stickerCss, plasticCss);
}

export type ThemeName = keyof typeof THEMES | 'custom';

function buildCustomTheme(custom: CustomTheme): Theme {
  if (custom.metallic) {
    // Pre-bake a 256-step OKLCH metallic reflection LUT so 60fps reflections
    // stay O(1) while preserving exact perceptual hue and chroma across glints.
    const base = hexToOklch(custom.stickers);
    const lut = new Uint8Array(256 * 3);
    const neutralBlend = 1 - clamp(base.c / 0.055, 0, 1);
    for (let i = 0; i < 256; i++) {
      const v = i / 255;
      const glint = Math.max(0, v - 0.88) * 1.4;
      const l = clamp(0.05 + v * (0.34 + 0.62 * base.l) + glint, 0, 1);
      const c = base.c * (0.45 + 0.55 * smooth(0, 0.35, v)) * (1 - 0.72 * smooth(0.82, 1, v));
      const [r, g, b] = oklchToRgb(l, c, base.h);
      lut[i * 3] = r;
      lut[i * 3 + 1] = g;
      lut[i * 3 + 2] = b;
    }
    const mirror: Surroundings = (right, up, back, into) => {
      studio(right, up, back, into);
      const r0 = into[0], g0 = into[1], b0 = into[2];
      const lum = clamp(Math.round(0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0), 0, 255);
      const idx = lum * 3;
      if (neutralBlend > 0.01) {
        // Low-chroma metals (silver, titanium, gunmetal) preserve the studio tent's
        // subtle warm-ceiling / cool-table reflection tints.
        const avg = (r0 + g0 + b0) / 3;
        const tintAmt = neutralBlend * 0.85;
        into[0] = clamp(lut[idx] + (r0 - avg) * tintAmt, 0, 255);
        into[1] = clamp(lut[idx + 1] + (g0 - avg) * tintAmt, 0, 255);
        into[2] = clamp(lut[idx + 2] + (b0 - avg) * tintAmt, 0, 255);
      } else {
        into[0] = lut[idx];
        into[1] = lut[idx + 1];
        into[2] = lut[idx + 2];
      }
    };
    return { mirror };
  }

  const s = hexToOklch(custom.stickers);
  const glow = (lit: number) => 0.18 + 0.82 * lit;
  let stickers: Painted['stickers'];
  if (s.l < 0.38) {
    const low = Math.max(0.08, s.l - 0.05), range = 0.115 + s.l * 0.16;
    stickers = {
      top: (lit) => {
        const l = low + range * lit;
        return oklchCss(l, chromaForLightness(s, l), s.h);
      },
      edge: (lit) => {
        const l = low + range * lit + 0.11;
        return oklchCss(l, chromaForLightness(s, l, 0.95), s.h);
      },
    };
  } else {
    const low = Math.max(0.18, s.l - 0.17), hi = Math.min(0.985, s.l + 0.11), range = hi - low;
    stickers = {
      top: (lit) => {
        const l = low + range * glow(lit);
        return oklchCss(l, chromaForLightness(s, l), s.h);
      },
      edge: (lit) => {
        const l = low + range * glow(lit) * 0.65;
        return oklchCss(l, chromaForLightness(s, l, 0.90), s.h);
      },
    };
  }

  const p = hexToOklch(custom.plastic);
  let plastic: Painted['plastic'];
  let groove: Shade;
  if (p.l < 0.42) {
    const low = Math.max(0.07, p.l - 0.04);
    plastic = {
      top: (lit) => {
        const l = low + 0.12 * lit;
        return oklchCss(l, chromaForLightness(p, l), p.h);
      },
      edge: (lit) => {
        const l = low + 0.12 * lit + 0.125;
        return oklchCss(l, chromaForLightness(p, l, 0.95), p.h);
      },
    };
    groove = (lit) => {
      const l = (low + 0.12 * lit) * 0.56;
      return oklchCss(l, chromaForLightness(p, l, 0.8), p.h);
    };
  } else if (p.l >= 0.82) {
    const low = Math.min(0.935, p.l - 0.05);
    plastic = {
      top: (lit) => {
        const l = low + 0.062 * lit;
        return oklchCss(l, chromaForLightness(p, l), p.h);
      },
      edge: (lit) => {
        const l = low - 0.04 + 0.062 * lit;
        return oklchCss(l, chromaForLightness(p, l, 0.88), p.h);
      },
    };
    groove = (lit) => {
      const l = low - 0.088 + 0.062 * lit;
      return oklchCss(l, chromaForLightness(p, l, 0.78), p.h);
    };
  } else {
    const low = Math.max(0.16, p.l - 0.12), hi = Math.min(0.92, p.l + 0.09), range = hi - low;
    plastic = {
      top: (lit) => {
        const l = low + range * lit;
        return oklchCss(l, chromaForLightness(p, l), p.h);
      },
      edge: (lit) => {
        const l = Math.min(0.95, low + range * lit + 0.065);
        return oklchCss(l, chromaForLightness(p, l, 0.95), p.h);
      },
    };
    groove = (lit) => {
      const l = Math.max(0.08, (low + range * lit) * 0.58);
      return oklchCss(l, chromaForLightness(p, l, 0.84), p.h);
    };
  }

  const customEdgeShade = (hex: string): Shade => {
    const c = hexToOklch(hex);
    const a = hexAlpha(hex);
    if (a <= 0.004) return () => 'none';
    const low = Math.max(0.04, c.l - 0.11);
    const hi = Math.min(0.985, c.l + 0.08);
    const range = hi - low;
    return (lit) => {
      const l = low + range * glow(lit);
      return oklchCss(l, chromaForLightness(c, l, 0.94), c.h, a);
    };
  };

  if (custom.stickerEdge && custom.stickerEdge !== 'folded') {
    stickers = { ...stickers, edge: customEdgeShade(custom.stickerEdge) };
  }
  if (custom.plasticEdge && custom.plasticEdge !== 'folded') {
    plastic = { ...plastic, edge: customEdgeShade(custom.plasticEdge) };
  }

  return { stickers, plastic, groove };
}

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
  // Optional explicit view-space override (used by lazy-loaded break physics
  // so held pieces ride the broken platform and fallen pieces tumble freely
  // in view space, decoupled from cube.view).
  world?: Mat3 | null;
  shift?: Vec3 | null;
  noninteractive?: boolean;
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
  // Optional pitched studio floor plane (used by lazy-loaded break physics so
  // landed cubies cast flush h = 0 shadows without importing break-physics.ts).
  // `morph` (0..1) blends smoothly between the unified circular cube shadow and
  // 26 independent per-cubie floor shadows during break and repair.
  floor?: { pitch: number; y: number; morph?: number };
}

type Projector = (v: Vec3) => Vec2;

type TileMode = 'front' | 'back' | 'hidden';

// Piece-local 3D basis mapping an outer tile onto a 2D SVG canvas.
interface StickerFrame {
  origin: Vec3;
  across: Vec3;
  down: Vec3;
  u0: number;
  v0: number;
  pxPerCubie: number;
}

type TileTexMode = 'slot' | 'inset';

// Precomputed piece-local perimeter edge basis for true 3D folded tile sidewalls.
// Built lazily on first folded/transparent-rim render so solid/built-in cubes pay zero cost.
interface TileEdgeGeom {
  readonly height: number;
  readonly count: number;
  readonly i0: Int32Array;
  readonly i1: Int32Array;
  readonly len: Float64Array;
  readonly sideOf: Int32Array;
  readonly ox: Float64Array;
  readonly oy: Float64Array;
  readonly oz: Float64Array;
  readonly mx: Float64Array;
  readonly my: Float64Array;
  readonly mz: Float64Array;
}

// One pooled sidewall quad for a true 3D folded textured edge.
interface FoldedWallNode {
  group: SVGGElement;
  content: SVGGElement;
  shade: SVGPolygonElement;
  clip: SVGClipPathElement;
  clipPoly: SVGPolygonElement;
  shown: boolean;
  shadeFill: string;
  shadeOp: string;
  filter: string;
}

// Raised 3D textured sidewalls lazily attached ONLY to folded or transparent
// CSS/SVG/inset tiles. Each visible perimeter segment unfolds 90° straight down
// from the top crease with its own exact UV affine transform and 3D lighting.
interface StickerTexRim {
  group: SVGGElement;
  walls: FoldedWallNode[];
  shown: boolean;
  layer: '' | 'front' | 'back';
}

// Clipped SVG texture + 3D lighting overlay lazily attached to an outer tile
// (sticker or plastic plate) when a CSS/SVG pattern or per-sticker inset is active.
interface StickerTex {
  mode: TileTexMode;
  group: SVGGElement;
  content: SVGGElement;
  shade: SVGElement;
  clip: SVGClipPathElement;
  clipPoly: SVGPolygonElement;
  shown: boolean;
  shadeFill: string;
  shadeOp: string;
  filter: string;
  insetVersion: number;
  rim: StickerTexRim | null;
}

type SurfaceSlot = 'sticker' | 'plastic';

interface CssTexSlot {
  readonly kind: SurfaceSlot;
  readonly artId: string;
  readonly idPrefix: string;
  readonly clipPrefix: string;
  nodes: Element[];
  animPatterns: SVGPatternElement[];
  animDrivers: HTMLImageElement[];
  hasAnimatedImage: boolean;
  canBleed: boolean;
  artNode: Element | null;
  bakeId: number;
  bakedUrls: string[];
  compiledCss: string | null;
  result: CssToSvgResult | null;
  active: boolean;
}

function makeCssTexSlot(kind: SurfaceSlot): CssTexSlot {
  return {
    kind,
    artId: kind === 'sticker' ? 'cube-css-art' : 'cube-body-css-art',
    idPrefix: kind === 'sticker' ? 'cube-css' : 'cube-body-css',
    clipPrefix: kind === 'sticker' ? 'st-clip' : 'pl-clip',
    nodes: [],
    animPatterns: [],
    animDrivers: [],
    hasAnimatedImage: false,
    canBleed: false,
    artNode: null,
    bakeId: 0,
    bakedUrls: [],
    compiledCss: null,
    result: null,
    active: false,
  };
}

// One precomputed straight side (+ half of its adjacent rounded corner arcs)
// around a regular plastic plate, used to render true 3D growing/stretching
// clearcoat specular bevel highlights compatible with both solid and custom body paint.
interface TileChamferSide {
  readonly verts: Int32Array;   // vertex indices into tile.top tracing this side
  readonly pts: Float64Array;   // 5 piece-local 3D sample points (t = 0, 0.25, 0.5, 0.75, 1)
  readonly outs: Float64Array;  // 5 piece-local unit outward normals matching pts
  readonly cut: number;         // 0 on a 90° shell edge, 1 along a cut groove
}

interface TileChamferGeom {
  readonly sides: readonly TileChamferSide[];
}

interface ChamferGrad {
  readonly fill: string;
  readonly stops: CSSStyleDeclaration[];
  readonly ends: SVGLength[];
  readonly at: Int32Array;
  readonly opacities: Int32Array; // quantized 0..255 per stop
  tone: number;                   // 0 = '#fff' highlight, 1 = '#06080d' shadow
}

interface PlateChamferSideNode {
  readonly grad: ChamferGrad;
  readonly soft: SVGPathElement;
  readonly core: SVGPathElement;
  shown: boolean;
}

interface PlateChamferNode {
  readonly group: SVGGElement;
  readonly softGroup: SVGGElement;
  readonly coreGroup: SVGGElement;
  readonly clip: SVGClipPathElement;
  readonly clipPoly: SVGPolygonElement;
  readonly sides: PlateChamferSideNode[];
  shown: boolean;
  unitKey: number;
}

// The SVG for one raised tile, be it a plastic plate or a sticker.
interface TileNode {
  under: SVGPolygonElement;   // its edge, seen from behind the face
  side: SVGPolygonElement;    // its edge, seen from in front
  top: SVGPolygonElement;
  mode: TileMode | 'mirror' | 'mirror-hidden' | '';   // the last two: drawn as a plated face's mirror
  fill: string;
  // The colour last given to each of its edges. Only the one in view is kept
  // up to date; the other is given its colour when it comes into view.
  sideRim: string;
  underRim: string;
  // The corners of its top and its base in order across the screen, as they
  // were when its edge was last drawn: they will be nearly so again.
  across: Int32Array | null;
  reflection: Reflection | null;     // made the first time it is a mirror or glossy plastic crown
  // No plated piece is perfectly flat or perfectly seated, so as a mirror each
  // one leans a little its own way, and reflects a slightly different view.
  lean: Vec3;
  pieceIndex: number;
  faceIndex: number;
  frames: readonly [StickerFrame, StickerFrame] | null; // [upright, aligned] for outer tiles
  rotFrames: (StickerFrame | null)[] | null;            // lazily cached rotated frames [aligned*4 + rot]
  stickerEdgeFrames: readonly [StickerFrame, StickerFrame] | null; // [upright, aligned] fitted to outer sticker edge
  stickerEdgeRotFrames: (StickerFrame | null)[] | null;            // lazily cached rotated sticker-edge frames
  insetGeom: StickerInsetGeometry | null;               // per-sticker inset contour geometry (outer stickers only)
  insetFrame: StickerFrame | null;                      // 2D local frame for concentric inset SVG (scale = INSET_SVG_SCALE)
  localFrame: StickerFrame | null;                      // 2D local bbox frame for non-linear CSS/SVG per-sticker inset
  insetArt: StickerInsetArt | null;                     // compiled per-sticker inset contours for current LinearGradientSpec
  edges: TileEdgeGeom | null;                           // lazily built piece-local perimeter edges for true 3D folded rims
  tex: StickerTex | null;                               // created lazily on first CSS/SVG pattern render
  chamferGeom: TileChamferGeom | null;                  // lazily built 3D perimeter chamfer sides for regular-body clearcoat
  chamfer: PlateChamferNode | null;                     // lazily built SVG clearcoat chamfer overlay for regular-body plates
}

// Clear die-cut vinyl film behind a mark.
interface StickerFilm {
  sheen: SVGLinearGradientElement;
  highlight: SVGPathElement;
  shadow: SVGPathElement;
  radius: number;
  cutoutPath: string;
}

interface DecalNode {
  group: SVGGElement;
  film: StickerFilm | null;
}

interface BevelNode {
  polygon: SVGPolygonElement;
  reflection: Reflection | null;   // made the first time it is wide enough on screen to need one
  // What was last written, so as to write only what changes.
  shown: boolean;
  fill: string;
  // For each of FILLET_STOPS across it: the cosine and the sine of how far
  // the surface has turned from the face by there, and how much of the light
  // still reaches it. They depend only on the kind of edge it is.
  turns: Float64Array;
}

// A gradient that stands for what a plated surface reflects, and is redrawn
// every frame the surface moves. With it is kept what was last written to it,
// so as to write only what changes, and the handles to write it by: a stop's
// colour goes in through its style and an end through its length, each of
// which costs the browser less to take in than the attribute would.
interface Reflection {
  fill: string;                    // what to fill a shape with to use it
  stops: CSSStyleDeclaration[];
  ends: SVGLength[];               // x1, y1, x2, y2
  colours: Int32Array;             // the colour of each stop, as 0xRRGGBB
  at: Int32Array;                  // ...and each end, in tenths of a pixel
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
  plasticAlpha: SVGGElement | null;
  stickerAlpha: SVGGElement | null;
}

// A tile's edge stays in view until its face has turned this far past
// edge-on (the cosine of the angle), after which the piece itself hides it.
const RIM_LIMIT = 0.45;
const MIRROR_LEAN = 0.07;   // how far a mirror-finished face leans off true, in radians
// Where the stops of a reflection are along it: across a fillet, and across a flat mirror.
const FILLET_STOPS = [0, 0.25, 0.5, 0.78, 1] as const;
const MIRROR_STOPS = [0, 0.5, 1] as const;

// How many tenths `x`, which is not negative, comes to: rounded as toFixed(1)
// rounds, to the nearest, and up from exactly half way.
function tenths(x: number): number {
  const scaled = x * 10;
  const n = Math.round(scaled);
  // Multiplying by ten rounds too, and can put a number that was just short
  // of half way exactly on it. Where it has landed there, find which side ten
  // times `x` really is: 8x and 2x are both exact, and the error made in
  // adding two numbers can be had exactly.
  if (n - scaled === 0.5) {
    const a = x * 8, b = x * 2, rest = scaled - a;
    if ((a - (scaled - rest)) + (b - rest) < 0) return n - 1;
  }
  return n;
}

// The same coordinate written as characters into `bytes` from `at` on. Returns
// where the next thing goes.
function put(bytes: Uint8Array, at: number, x: number): number {
  const below = x < 0;
  const n = tenths(below ? -x : x);
  if (!(n < 100000)) {
    // Further than any screen reaches, or not a number: as toFixed has it.
    const text = x.toFixed(1);
    for (let i = 0; i < text.length; i++) bytes[at++] = text.charCodeAt(i);
    return at;
  }
  if (below) bytes[at++] = 45;   // -
  // In whole numbers from here on, which divide far faster.
  const whole = ((n | 0) / 10) | 0;
  if (whole >= 1000) bytes[at++] = 48 + ((whole / 1000) | 0);
  if (whole >= 100) bytes[at++] = 48 + ((whole / 100) | 0) % 10;
  if (whole >= 10) bytes[at++] = 48 + ((whole / 10) | 0) % 10;
  bytes[at++] = 48 + whole % 10;
  bytes[at++] = 46;              // .
  bytes[at++] = 48 + (n | 0) - whole * 10;
  return at;
}
const ROOM = 52;   // more characters than a corner's two coordinates can come to, and what parts them
const TEXT = new TextDecoder();

// The two hexadecimal digits of each of a colour's three parts.
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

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

// Run a reflection from one point on the screen to another, to a tenth of a pixel.
function run(reflection: Reflection, x1: number, y1: number, x2: number, y2: number): void {
  end(reflection, 0, x1);
  end(reflection, 1, y1);
  end(reflection, 2, x2);
  end(reflection, 3, y2);
}

function end({ ends, at }: Reflection, i: number, value: number): void {
  const n = value < 0 ? -tenths(-value) : tenths(value);
  if (n !== at[i]) {
    at[i] = n;
    ends[i].value = n / 10;
  }
}

// Give one stop of a reflection its colour, each part of it a whole number from 0 to 255.
function tint({ stops, colours }: Reflection, i: number, r: number, g: number, b: number): void {
  r = r > 0 ? Math.min(r, 255) : 0;
  g = g > 0 ? Math.min(g, 255) : 0;
  b = b > 0 ? Math.min(b, 255) : 0;
  const colour = (r << 16) | (g << 8) | b;
  if (colour !== colours[i]) {
    colours[i] = colour;
    stops[i].stopColor = `#${HEX[r]}${HEX[g]}${HEX[b]}`;
  }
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
    const tint = el('path', { class: 'film-tint', d });
    const body = el('path', { class: 'film-body', d, fill: `url(#${sheenId})` });
    const bevel = el('g', { 'clip-path': `url(#${clipId})` });
    const shadow = el('path', { class: 'film-shadow', d, fill: 'none', 'stroke-width': 5.5, 'stroke-linejoin': 'round' });
    const highlight = el('path', { class: 'film-highlight', d, fill: 'none', 'stroke-width': 5.5, 'stroke-linejoin': 'round' });
    const edge = el('path', { class: 'film-edge', d, fill: 'none', 'stroke-width': 2.2, 'stroke-linejoin': 'round' });
    bevel.append(shadow, highlight);
    filmGroup.append(tint, body, bevel, edge);
    group.append(filmGroup);
    film = { sheen, highlight, shadow, radius, cutoutPath: d };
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
  onPatternUpdate: ((refreshUi?: boolean) => void) | null = null;
  onSurfaceChange: ((metallic: boolean) => void) | null = null;
  onRender: (() => void) | null = null;
  #roundedBevels = false;

  get roundedBevels(): boolean { return this.#roundedBevels; }

  setRoundedBevels(enabled: boolean): void {
    if (this.#roundedBevels === enabled) return;
    this.#roundedBevels = enabled;
    if (!enabled && !this.isPlated) this.#hideBevels();
    if (enabled) this.#hideChamfers();
    this.#drawn.fill(null);
  }

  setMetallicEnv(env: MetallicEnv): void {
    if (activeMetallicEnv === env) return;
    activeMetallicEnv = env;
    if (env === 'default') {
      if (!this.isPlated) this.#hideBevels();
      this.#hideChamfers();
    }
    this.#drawn.fill(null);
  }

  readonly #svg: SVGSVGElement;
  readonly #puzzle: Puzzle;
  readonly #shadow = el('g', { class: 'shadow' });
  readonly #ambient = el('ellipse', { class: 'ambient' });
  readonly #contact = el('ellipse', { class: 'contact' });
  #pieceShadowsGroup: SVGGElement | null = null;
  #pieceShadows: SVGEllipseElement[] | null = null;
  #pieceShadowsShown = false;
  #ambientOpacity = '';
  readonly #gradients = el('defs');
  readonly #root = el('g', { class: 'pieces' });
  readonly #nodes: PieceNode[];
  #theme: ThemeName = 'white';
  #custom: CustomTheme = { ...DEFAULT_CUSTOM_THEME };
  #customBuilt: Theme = buildCustomTheme(DEFAULT_CUSTOM_THEME);
  #customKey = `${encodeCustomTheme(DEFAULT_CUSTOM_THEME)}#|0|`;
  readonly #stickerSlot = makeCssTexSlot('sticker');
  readonly #plasticSlot = makeCssTexSlot('plastic');
  #stickerHtml: string | null = null;
  #stickerShader: string | null = null;
  #htmlStickerFit: HtmlStickerFit = DEFAULT_HTML_STICKER_SETTINGS.fit;
  #liveTabActive = false;
  #liveTabFit: HtmlStickerFit = 'sticker';
  readonly #htmlPieceDraws: Omit<HtmlStickerDraw, 'orderIndex' | 'opacity'>[][];
  readonly #htmlPieceDecals: Omit<HtmlStickerDecalDraw, 'orderIndex' | 'opacity'>[][];
  readonly #htmlPieceHulls: (Omit<HtmlOccluderHull, 'orderIndex'> | null)[];
  readonly #toUprightLocal: Mat3[];
  #decalStyle: {
    color: string;
    filmColor: string | null;
    shadowStroke: string | null;
    highlightStroke: string | null;
    edgeStroke: string | null;
  } = {
    color: '#14161b',
    filmColor: null,
    shadowStroke: 'rgb(28 24 20 / 0.13)',
    highlightStroke: 'rgb(255 255 255 / 0.52)',
    edgeStroke: 'rgb(64 58 52 / 0.08)',
  };
  #stickerInsetDefs: Element[] = [];
  #stickerInsetSpec: LinearGradientSpec | null = null;
  #stickerInsetCompiledCss: string | null = null;
  #stickerInsetVersion = 0;
  #cssLastAnimTick = 0;
  #cssAnimParity = false;
  #cssRevision = 0;
  #hasAlphaGroups = false;
  readonly #imageSizes: Record<string, ImageSize> = {};
  readonly #imageLoading = new Set<string>();
  readonly #imageFailed = new Set<string>();
  // Screen offset & automatic fit scale (used to glide the cube clear of bottom menus/tooltips).
  offsetY = 0;
  fitScale = 1;
  #order: number[] = [];
  #size = 0;
  #viewW = 0;
  #viewH = 0;
  readonly #maxRadius: number;
  // Deduplicated vertices of each piece, for fast shadow and silhouette bounds.
  readonly #corners: Vec3[][];
  // The middle of each piece, in its own coordinates, to tumble it about.
  readonly #middles: Vec3[];
  readonly #pieceRadii: Float64Array;
  readonly #shadowMeshId = nextShadowMeshId++;
  readonly #shadowTransforms: Float32Array;
  #shadowBounds = { cx: 0, cy: 0, cz: 0, r: 2.6, active: false };
  // How solid each piece and the shadow were drawn last, so as to write only what changes.
  readonly #solid: number[];
  readonly #noninteractive: boolean[];
  // Where each piece was when it was last drawn, and the finish, size and
  // marks it was drawn with. A piece that has not moved since is not drawn
  // again: while a layer turns, that is every piece outside it.
  readonly #drawn: ({ world: Mat3; shift: Vec3 } | null)[];
  #drawnWith = '';
  // Which inner faces are out of sight behind the pieces next to them, and
  // for each piece, which of its faces were left out when it was last drawn.
  readonly #covered: Covered;
  readonly #left: Int32Array;
  // Room to work in for a plated face: the corners of its mirror in view
  // space, what each of them reflects, the corners of a bevel on the screen,
  // and a colour.
  readonly #at: Float64Array;
  readonly #sees: Float64Array;
  readonly #spot = new Float64Array(8);
  readonly #tone = new Float64Array(3);
  // ...and for a tile: the corners of its top and of its base on the screen,
  // and the hull of them as it is built.
  readonly #spots: Float64Array;
  readonly #stack: Int32Array;
  readonly #wallVis: Uint8Array;
  readonly #grpStart = new Int32Array(32);
  readonly #grpCount = new Int32Array(32);
  readonly #grpAnchor = new Int32Array(32);
  // The outlines of a frame. Every polygon that moves is given its points as
  // text, hundreds of them a frame, and built up as strings that text cost
  // more than working the points out. So they are written as characters into
  // one stretch of memory, #ink, which is turned into text once, when the
  // frame is done; each polygon in #pens is then handed its own part of it,
  // which begins at its place in #marks.
  #ink = new Uint8Array(1 << 16);
  #inked = 0;
  readonly #pens: SVGPolygonElement[] = [];
  readonly #mirrors: (SVGPolygonElement | null)[] = [];
  #marks = new Int32Array(1 << 10);
  #penned = 0;
  #first = true;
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
    this.#last = {
      toView: identity,
      layerView: puzzle.layers.map(() => identity),
      axis: 1,
      explode: 0,
      staged: null,
      offset: null,
    };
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
    this.#pieceRadii = Float64Array.from(this.#corners, (corners, p) => {
      const m = this.#middles[p];
      let r = 0;
      for (const v of corners) {
        const d = Math.hypot(v[0] - m[0], v[1] - m[1], v[2] - m[2]);
        if (d > r) r = d;
      }
      return r;
    });
    this.#shadowTransforms = new Float32Array(puzzle.pieces.length * 16);
    this.#htmlPieceDraws = puzzle.pieces.map(() => []);
    this.#htmlPieceDecals = puzzle.pieces.map(() => []);
    this.#htmlPieceHulls = puzzle.pieces.map(() => null);
    // Maps upright shell coordinates (+X right, +Y up, +Z front) into each piece's local home frame:
    // toUprightLocal = toLocal * rotX(-90deg), so `world * toUprightLocal` is the piece's exact upright view matrix.
    const rotXNeg90: Mat3 = [1, 0, 0, 0, 0, 1, 0, -1, 0];
    this.#toUprightLocal = puzzle.pieces.map((piece) => {
      const theta = puzzle.ghostOf(piece.home[1]);
      const toShell = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], theta));
      return mat3.mul(mat3.transpose(toShell), rotXNeg90);
    });
    this.#maxRadius = Math.max(
      ...this.#corners.flatMap((cs) => cs.map((v) => Math.hypot(v[0], v[1], v[2]))),
    );
    this.#solid = puzzle.pieces.map(() => 1);
    this.#noninteractive = puzzle.pieces.map(() => false);
    this.#drawn = puzzle.pieces.map(() => null);
    this.#covered = new Covered(puzzle);
    this.#left = new Int32Array(puzzle.pieces.length);
    const most = Math.max(...puzzle.pieces.flatMap((piece) => piece.faces.map((face) => face.bevelled.top.length)));
    this.#at = new Float64Array(most * 3);
    this.#sees = new Float64Array(most * 3);
    const around = Math.max(...puzzle.pieces.flatMap((piece) => piece.faces.flatMap((face) =>
      [face.plate, face.sticker].map((tile) => (tile ? tile.top.length + tile.base.length : 0)))));
    this.#spots = new Float64Array(around * 2);
    this.#stack = new Int32Array(around);
    this.#wallVis = new Uint8Array(Math.max(1, around));
    // Smooth Gaussian-like radial falloff shared by both shadow layers: zero blur filter cost.
    const shadowGrad = el('radialGradient', { id: 'shadow-fill' });
    for (const [offset, opacity] of [[0, 1], [0.25, 0.78], [0.5, 0.42], [0.75, 0.13], [1, 0]]) {
      shadowGrad.append(el('stop', { offset, 'stop-color': '#000', 'stop-opacity': opacity }));
    }
    this.#gradients.append(shadowGrad);
    this.#shadow.append(this.#ambient, this.#contact);
    svg.append(this.#gradients, this.#shadow, this.#root);

    // Precompute each shell face's outer sticker bounding box (in both upright and aligned UV
    // bases) so HTML stickers can zoom cleanly to the outer sticker edge instead of the body edge.
    interface ShellStickerBounds {
      midU: number;
      midV: number;
      span: number;
    }
    const shellStickerBounds: [ShellStickerBounds | null, ShellStickerBounds | null][] = Array.from(
      { length: 6 },
      () => [null, null],
    );
    for (let s = 0; s < 6; s++) {
      const bases = [SHELL_UV_UPRIGHT[s], SHELL_UV_ALIGNED[s]] as const;
      for (let b = 0; b < 2; b++) {
        const uv = bases[b];
        let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
        for (const piece of puzzle.pieces) {
          for (const face of piece.faces) {
            if (face.shell !== s || !face.sticker) continue;
            for (const v of face.sticker.top) {
              const pShell = puzzle.toShellPoint(piece, v);
              const u = dot(pShell, uv.across);
              const w = dot(pShell, uv.down);
              if (u < minU) minU = u;
              if (u > maxU) maxU = u;
              if (w < minV) minV = w;
              if (w > maxV) maxV = w;
            }
          }
        }
        if (minU < maxU && minV < maxV) {
          shellStickerBounds[s][b] = {
            midU: (minU + maxU) * 0.5,
            midV: (minV + maxV) * 0.5,
            span: Math.max(maxU - minU, maxV - minV),
          };
        }
      }
    }

    // Paint order inside a piece: tile edges seen from behind, then the faces
    // themselves, then the plastic plates (every edge before any top, so
    // that plates meeting at a corner of the shell hide each other's ends),
    // then the stickers and what is printed on them. A piece is convex, so
    // nothing of it can hide a tile on a face that is turned towards you.
    this.#nodes = puzzle.pieces.map((piece, p) => {
      const group = el('g', { class: `piece ${piece.type}` });
      const part = (name: string, f: number) => el('polygon', { class: name, 'data-p': p, 'data-f': f });
      const theta = puzzle.ghostOf(piece.home[1]);
      const toShell = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], theta));
      const toLocal = mat3.transpose(toShell);
      const tile = (name: string, f: number, sourceTile: Tile | null): TileNode => {
        const face = piece.faces[f];
        const { verts, normal } = face;
        const along = normalize(sub(verts[1], verts[0])), across = cross(normal, along);
        const turn = ((p * 7 + f * 13) % 17) / 17 * Math.PI * 2;
        const lean = scale(add(scale(along, Math.cos(turn)), scale(across, Math.sin(turn))), MIRROR_LEAN);
        let frames: readonly [StickerFrame, StickerFrame] | null = null;
        let stickerEdgeFrames: readonly [StickerFrame, StickerFrame] | null = null;
        let insetGeom: StickerInsetGeometry | null = null;
        let insetFrame: StickerFrame | null = null;
        let localFrame: StickerFrame | null = null;
        if (sourceTile && face.shell >= 0) {
          const topVerts = sourceTile.top;
          const origin = scale(topVerts.reduce(add), 1 / topVerts.length);
          const originShell = puzzle.toShellPoint(piece, origin);
          const makeFrame = (uv: { across: Vec3; down: Vec3 }): StickerFrame => {
            const halfU = Math.abs(dot(uv.across, puzzle.shellHalf));
            const halfV = Math.abs(dot(uv.down, puzzle.shellHalf));
            const span = Math.max(halfU, halfV) * 2;
            const facePxPerCubie = STICKER_TEX_SIZE / span;
            return {
              origin,
              across: mat3.apply(toLocal, uv.across),
              down: mat3.apply(toLocal, uv.down),
              u0: (dot(originShell, uv.across) + span / 2) * facePxPerCubie,
              v0: (dot(originShell, uv.down) + span / 2) * facePxPerCubie,
              pxPerCubie: facePxPerCubie,
            };
          };
          frames = [makeFrame(SHELL_UV_UPRIGHT[face.shell]), makeFrame(SHELL_UV_ALIGNED[face.shell])];
          if (name === 'sticker') {
            const makeStickerEdgeFrame = (
              uv: { across: Vec3; down: Vec3 },
              bounds: ShellStickerBounds | null,
            ): StickerFrame => {
              if (!bounds || bounds.span <= 1e-6) return makeFrame(uv);
              const edgePxPerCubie = STICKER_TEX_SIZE / bounds.span;
              return {
                origin,
                across: mat3.apply(toLocal, uv.across),
                down: mat3.apply(toLocal, uv.down),
                u0: STICKER_TEX_SIZE * 0.5 + (dot(originShell, uv.across) - bounds.midU) * edgePxPerCubie,
                v0: STICKER_TEX_SIZE * 0.5 + (dot(originShell, uv.down) - bounds.midV) * edgePxPerCubie,
                pxPerCubie: edgePxPerCubie,
              };
            };
            stickerEdgeFrames = [
              makeStickerEdgeFrame(SHELL_UV_UPRIGHT[face.shell], shellStickerBounds[face.shell][0]),
              makeStickerEdgeFrame(SHELL_UV_ALIGNED[face.shell], shellStickerBounds[face.shell][1]),
            ];
            const uv = SHELL_UV_UPRIGHT[face.shell];
            const uAxis = mat3.apply(toLocal, uv.across);
            const vAxis = mat3.apply(toLocal, uv.down);
            let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
            for (const v of topVerts) {
              const rel = sub(v, origin);
              const u = dot(rel, uAxis);
              const w = dot(rel, vAxis);
              if (u < minU) minU = u;
              if (u > maxU) maxU = u;
              if (w < minV) minV = w;
              if (w > maxV) maxV = w;
            }
            const localSpan = Math.max(maxU - minU, maxV - minV, 1e-3);
            const localPxPerCubie = STICKER_TEX_SIZE / localSpan;
            const midU = (minU + maxU) * 0.5;
            const midV = (minV + maxV) * 0.5;
            localFrame = {
              origin,
              across: uAxis,
              down: vAxis,
              u0: STICKER_TEX_SIZE * 0.5 - midU * localPxPerCubie,
              v0: STICKER_TEX_SIZE * 0.5 - midV * localPxPerCubie,
              pxPerCubie: localPxPerCubie,
            };
          }
        }
        return {
          under: part('rim', f), side: part('rim', f), top: part(name, f),
          mode: '', fill: '', sideRim: '', underRim: '', across: null, reflection: null, lean,
          pieceIndex: p, faceIndex: f, frames, rotFrames: null, stickerEdgeFrames, stickerEdgeRotFrames: null, insetGeom, insetFrame, localFrame, insetArt: null, edges: null, tex: null,
          chamferGeom: null, chamfer: null,
        };
      };
      const faces = piece.faces.map((face, f): FaceNode => ({
        body: part('body', f),
        shown: true,
        fill: '',
        plate: face.plate && tile('plate', f, face.shell >= 0 ? face.plate : null),
        sticker: face.sticker && tile('sticker', f, face.shell >= 0 ? face.sticker : null),
        bevels: (face.bevelled?.bevels ?? []).map(({ cut }): BevelNode => {
          // Across a fillet the surface turns from the face's own way to 45° off
          // it on a shell edge, where the next face carries on to 90°, or to 82°
          // on a cut edge, plunging into the narrow seam between pieces, where
          // less and less of the light reaches it.
          const sweep = (45 + 37 * cut) * DEG;
          const turns = FILLET_STOPS.flatMap((t) =>
            [Math.cos(sweep * t), Math.sin(sweep * t), 1 - cut * 0.68 * smooth(0.50, 1, t)]);
          return { polygon: part('bevel', f), reflection: null, shown: true, fill: '', turns: Float64Array.from(turns) };
        }),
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
      return { group, faces, plasticAlpha: null, stickerAlpha: null };
    });
    this.setTheme(this.#theme);
    this.resize();
  }

  dispose(): void {
    this.clearGhosts();
    this.#clearCssSlot(this.#stickerSlot);
    this.#clearCssSlot(this.#plasticSlot);
    for (const node of this.#stickerInsetDefs) node.remove();
    this.#stickerInsetDefs = [];
    this.#gradients.remove();
    this.#shadow.remove();
    this.#root.remove();
  }

  get theme(): ThemeName { return this.#theme; }
  get customTheme(): CustomTheme { return { ...this.#custom }; }
  get customCssResult(): CssToSvgResult | null { return this.#hasActiveStickerCss ? this.#stickerSlot.result : null; }
  get customCssSvg(): string | null { return this.#hasActiveStickerCss ? (this.#stickerSlot.result?.svg ?? null) : null; }
  get customPlasticCssResult(): CssToSvgResult | null { return this.#hasActivePlasticCss ? this.#plasticSlot.result : null; }
  get customPlasticCssSvg(): string | null { return this.#hasActivePlasticCss ? (this.#plasticSlot.result?.svg ?? null) : null; }
  get customImageSizes(): Readonly<Record<string, ImageSize>> { return this.#imageSizes; }
  get hasAnimatedTexture(): boolean {
    return (this.#hasActiveStickerCss && this.#stickerSlot.hasAnimatedImage)
      || (this.#hasActivePlasticCss && this.#plasticSlot.hasAnimatedImage);
  }
  get isPlated(): boolean { return this.#theme === 'silver' || (this.#theme === 'custom' && this.#custom.metallic); }
  #surfaceHexForCustom(): string {
    if (!this.#custom.metallic && this.#custom.stickerInset && this.#stickerInsetSpec) {
      const insetMod = getStickerInset();
      if (insetMod) return insetMod.insetCenterHex(this.#stickerInsetSpec, this.#custom.plastic);
    }
    if (this.#hasActiveStickerCss && this.#stickerSlot.result && !this.#stickerSlot.result.opaque) {
      const rep = this.#stickerSlot.result.representativeColor;
      return compositeHex(rep ? `${stripHexAlpha(rep)}80` : '#00000000', this.#custom.plastic);
    }
    return this.#custom.metallic
      ? stripHexAlpha(this.#custom.stickers)
      : compositeHex(this.#custom.stickers, this.#custom.plastic);
  }
  get isDarkSurface(): boolean {
    if (this.#theme === 'black') return true;
    if (this.#theme !== 'custom') return false;
    return isDarkHex(this.#surfaceHexForCustom());
  }
  get #hasActiveStickerLiveTab(): boolean {
    return this.#liveTabActive && this.#theme === 'custom' && !this.#custom.metallic;
  }
  get #hasActiveStickerCss(): boolean {
    return !this.#hasActiveStickerLiveTab && this.#theme === 'custom' && !this.#custom.metallic && this.#stickerSlot.active;
  }
  get #hasActiveStickerHtml(): boolean {
    return !this.#hasActiveStickerLiveTab && this.#theme === 'custom' && !this.#custom.metallic && this.#stickerHtml !== null;
  }
  get #hasActiveStickerShader(): boolean {
    return !this.#hasActiveStickerLiveTab && this.#theme === 'custom' && !this.#custom.metallic && this.#stickerShader !== null;
  }
  get #hasActiveStickerOverlay(): boolean {
    return this.#hasActiveStickerLiveTab || this.#hasActiveStickerHtml || this.#hasActiveStickerShader;
  }
  get #hasActiveStickerInsetContour(): boolean {
    return !this.#hasActiveStickerLiveTab && this.#theme === 'custom' && !this.#custom.metallic && Boolean(this.#custom.stickerInset) && this.#stickerInsetSpec !== null;
  }
  get #hasActivePlasticCss(): boolean {
    return this.#theme === 'custom' && !this.#custom.metallic && this.#plasticSlot.active;
  }
  // How many pixels a cubie is across, at the middle of the picture.
  get unit(): number { return this.focal / CAMERA; }

  setLiveTabOverlay(active: boolean, fit?: HtmlStickerFit): void {
    const nextFit = fit ?? this.#liveTabFit;
    if (this.#liveTabActive === active && this.#liveTabFit === nextFit) return;
    this.#liveTabActive = active;
    this.#liveTabFit = nextFit;
    this.#cssRevision++;
    this.#drawn.fill(null);
    this.#syncSurface();
  }

  #syncSurface(): void {
    const dark = this.isDarkSurface;
    this.#svg.dataset.theme = this.#theme;
    this.#svg.dataset.surface = dark ? 'dark' : 'light';
    if (this.#hasActiveStickerHtml) this.#svg.dataset.htmlSticker = 'true';
    else delete this.#svg.dataset.htmlSticker;
    if (this.#hasActiveStickerShader) this.#svg.dataset.shaderSticker = 'true';
    else delete this.#svg.dataset.shaderSticker;
    if (this.#hasActiveStickerLiveTab) this.#svg.dataset.liveTabSticker = 'true';
    else delete this.#svg.dataset.liveTabSticker;

    let decalColor = dark ? '#ebe9e4' : '#14161b';
    if (this.#theme === 'custom' && this.#custom.logoColor) {
      decalColor = this.#custom.logoColor;
      this.#svg.dataset.logoCustom = 'true';
      this.#svg.style.setProperty('--custom-decal', decalColor);
    } else if (this.#theme === 'custom' && this.#custom.logoFilmColor) {
      // Auto contrast adapts to the logo's custom film tint composited over the sticker.
      decalColor = autoLogoColor(compositeHex(this.#custom.logoFilmColor, this.#surfaceHexForCustom()));
      this.#svg.dataset.logoCustom = 'true';
      this.#svg.style.setProperty('--custom-decal', decalColor);
    } else {
      delete this.#svg.dataset.logoCustom;
      this.#svg.style.removeProperty('--custom-decal');
    }

    const filmColor = this.#theme === 'custom' && this.#custom.logoFilmColor ? this.#custom.logoFilmColor : null;
    if (filmColor) {
      this.#svg.dataset.logoFilm = 'true';
      this.#svg.style.setProperty('--custom-decal-film', filmColor);
    } else {
      delete this.#svg.dataset.logoFilm;
      this.#svg.style.removeProperty('--custom-decal-film');
    }

    let shadowStroke: string | null = dark ? 'rgb(0 0 0 / 0.16)' : 'rgb(28 24 20 / 0.13)';
    let highlightStroke: string | null = dark ? 'rgb(255 255 255 / 0.055)' : 'rgb(255 255 255 / 0.52)';
    let edgeStroke: string | null = dark ? 'rgb(255 255 255 / 0.018)' : 'rgb(64 58 52 / 0.08)';
    const outline = this.#theme === 'custom' ? normalizeLogoOutline(this.#custom.logoOutline) : null;
    if (outline !== null) {
      this.#svg.dataset.logoOutline = 'custom';
      let shA: number, hiA: number, edA: number;
      if (outline <= 1) {
        shA = (dark ? 0.16 : 0.13) * outline;
        hiA = (dark ? 0.055 : 0.52) * outline;
        edA = (dark ? 0.018 : 0.08) * outline;
      } else {
        const t = outline - 1;
        shA = dark ? 0.16 + 0.36 * t : 0.13 + 0.35 * t;
        hiA = dark ? 0.055 + 0.485 * t : 0.52 + 0.43 * t;
        edA = dark ? 0.018 + 0.282 * t : 0.08 + 0.36 * t;
      }
      shadowStroke = shA < 0.002 ? null : dark ? `rgb(0 0 0 / ${shA.toFixed(3)})` : `rgb(28 24 20 / ${shA.toFixed(3)})`;
      highlightStroke = hiA < 0.002 ? null : `rgb(255 255 255 / ${hiA.toFixed(3)})`;
      edgeStroke = edA < 0.002 ? null : dark ? `rgb(255 255 255 / ${edA.toFixed(3)})` : `rgb(64 58 52 / ${edA.toFixed(3)})`;
      this.#svg.style.setProperty('--logo-film-shadow', shadowStroke ?? 'none');
      this.#svg.style.setProperty('--logo-film-highlight', highlightStroke ?? 'none');
      this.#svg.style.setProperty('--logo-film-edge', edgeStroke ?? 'none');
    } else {
      delete this.#svg.dataset.logoOutline;
      this.#svg.style.removeProperty('--logo-film-shadow');
      this.#svg.style.removeProperty('--logo-film-highlight');
      this.#svg.style.removeProperty('--logo-film-edge');
    }
    this.#decalStyle = { color: decalColor, filmColor, shadowStroke, highlightStroke, edgeStroke };
    this.onSurfaceChange?.(this.isPlated);
  }

  #hideBevels(): void {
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

  #hideTileChamfer(tile: TileNode | null | undefined): void {
    const ch = tile?.chamfer;
    if (!ch || !ch.shown) return;
    ch.shown = false;
    show(ch.group, false);
  }

  #hideChamfers(): void {
    for (const { faces } of this.#nodes) {
      for (const node of faces) {
        if (node.plate) this.#hideTileChamfer(node.plate);
        if (node.sticker) this.#hideTileChamfer(node.sticker);
      }
    }
  }

  #destroyTileTex(tile: TileNode): void {
    const tex = tile.tex;
    if (!tex) return;
    tex.group.remove();
    tex.clip.remove();
    if (tex.rim) {
      tex.rim.group.remove();
      for (const wall of tex.rim.walls) wall.clip.remove();
    }
    tile.tex = null;
  }

  #hideTileTexRim(rim: StickerTexRim | null | undefined): void {
    if (!rim || !rim.shown) return;
    rim.shown = false;
    show(rim.group, false);
  }

  #destroySlotTextures(kind: SurfaceSlot): void {
    for (const { faces } of this.#nodes) {
      for (const node of faces) {
        const tile = kind === 'sticker' ? node.sticker : node.plate;
        if (tile) this.#destroyTileTex(tile);
      }
    }
  }

  #clearAnimDrivers(slot: CssTexSlot): void {
    for (const img of slot.animDrivers) img.remove();
    slot.animDrivers = [];
  }

  #isSlotActive(slot: CssTexSlot): boolean {
    return slot.kind === 'sticker' ? this.#hasActiveStickerCss : this.#hasActivePlasticCss;
  }

  #syncAnimDrivers(slot: CssTexSlot): void {
    this.#clearAnimDrivers(slot);
    if (!this.#isSlotActive(slot) || !slot.hasAnimatedImage || !slot.result) return;
    if (typeof document === 'undefined' || !document.body) return;
    // Browsers pause animated GIF/WebP decoders when referenced only inside
    // SVG <defs>/<pattern>. Keeping a near-invisible 2×2 <img> in the viewport
    // drives the shared BitmapImage frame clock natively without visual impact.
    for (const url of slot.result.imageUrls) {
      if (!isAnimatedImageUrl(url)) continue;
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      img.setAttribute('aria-hidden', 'true');
      img.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.002;pointer-events:none;z-index:-1;';
      document.body.append(img);
      slot.animDrivers.push(img);
    }
  }

  #clearCssSlot(slot: CssTexSlot): void {
    slot.bakeId++;
    for (const url of slot.bakedUrls) URL.revokeObjectURL(url);
    slot.bakedUrls = [];
    for (const node of slot.nodes) node.remove();
    slot.nodes = [];
    slot.animPatterns = [];
    slot.hasAnimatedImage = false;
    slot.canBleed = false;
    slot.artNode = null;
    this.#clearAnimDrivers(slot);
    slot.compiledCss = null;
    slot.result = null;
    slot.active = false;
  }

  // Flush SVG <pattern> / <use> paint caches while an animated GIF/WebP texture
  // is active so frames advance continuously even when the cube is stationary.
  tickAnimated(now: number): void {
    if (!this.hasAnimatedTexture) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (now - this.#cssLastAnimTick < 32) return;
    this.#cssLastAnimTick = now;
    this.#cssAnimParity = !this.#cssAnimParity;
    const tx = this.#cssAnimParity ? 'translate(0 0.0001)' : 'translate(0 0)';
    const op = this.#cssAnimParity ? '0.9999' : '1';
    for (const slot of [this.#stickerSlot, this.#plasticSlot]) {
      if (!this.#isSlotActive(slot) || !slot.hasAnimatedImage) continue;
      for (const pat of slot.animPatterns) {
        pat.setAttribute('patternTransform', tx);
      }
      // Also nudge visible tile wrappers when untiled <image> (no <pattern>) is used.
      if (!slot.animPatterns.length) {
        for (const { faces } of this.#nodes) {
          for (const node of faces) {
            const tile = slot.kind === 'sticker' ? node.sticker : node.plate;
            if (tile?.tex?.shown) tile.tex.group.setAttribute('opacity', op);
            if (tile?.tex?.rim?.shown) tile.tex.rim.group.setAttribute('opacity', op);
          }
        }
      }
    }
  }

  // Mount parsed SVG nodes into `#gradients` under the slot's art ID.
  // When every layer is a true 2D infinitely-repeating pattern (or solid fill),
  // expand its <rect> canvas past [0..240] so true 3D folded edges seamlessly
  // continue the repeating pattern at 1:1 scale without enlarging the artwork.
  #mountSvgMarkup(
    slot: CssTexSlot,
    svgMarkup: string,
    result: CssToSvgResult | null = null,
  ): { imported: Element[]; animPatterns: SVGPatternElement[]; artNode: Element | null; canBleed: boolean } | null {
    const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
    const root = doc.documentElement;
    if (root.querySelector('parsererror')) return null;

    const imported: Element[] = [];
    const animPatterns: SVGPatternElement[] = [];
    const defsById = new Map<string, Element>();
    let artNode: Element | null = null;
    for (const child of [...root.children]) {
      if (child.localName === 'defs') {
        for (const defChild of [...child.children]) {
          const node = document.importNode(defChild, true);
          this.#gradients.append(node);
          imported.push(node);
          const id = node.getAttribute('id');
          if (id) defsById.set(id, node);
          if (node.localName === 'pattern' && node.querySelector('image')) {
            animPatterns.push(node as unknown as SVGPatternElement);
          }
        }
      } else {
        const art = document.importNode(child, true);
        art.setAttribute('id', slot.artId);
        this.#gradients.append(art);
        imported.push(art);
        artNode = art;
      }
    }

    let canBleed = false;
    const layersCanBleed = result !== null && result.layers.every((layer) => {
      if (layer.kind === 'svg') return false;
      if (layer.kind === 'image') {
        // Only genuinely tiled images repeat past the face; single cover/contain/full-face
        // photos must be enlarged to fold rather than wrapping the opposite side around.
        return layer.tiled
          && layer.repeat === 'repeat'
          && (layer.tileWidth < STICKER_TEX_SIZE - 0.5 || layer.tileHeight < STICKER_TEX_SIZE - 0.5);
      }
      if (layer.tiled) return layer.repeat === 'repeat';
      return layer.kind === 'linear'
        || layer.kind === 'repeating-linear'
        || layer.kind === 'radial'
        || layer.kind === 'repeating-radial';
    });
    if (layersCanBleed && artNode && artNode.children.length > 0) {
      const children = [...artNode.children];
      const allBleedableRects = children.every((ch) => {
        if (ch.localName !== 'rect') return false;
        const rx = parseFloat(ch.getAttribute('x') ?? '0');
        const ry = parseFloat(ch.getAttribute('y') ?? '0');
        const rw = parseFloat(ch.getAttribute('width') ?? '0');
        const rh = parseFloat(ch.getAttribute('height') ?? '0');
        if (Math.abs(rx) > 0.5 || Math.abs(ry) > 0.5 || rw < STICKER_TEX_SIZE - 0.5 || rh < STICKER_TEX_SIZE - 0.5) {
          return false;
        }
        const fill = (ch.getAttribute('fill') ?? '').trim();
        const urlMatch = /^url\(#([^)]+)\)$/.exec(fill);
        if (!urlMatch) return true; // solid color rect
        const def = defsById.get(urlMatch[1]);
        if (!def) return false;
        return def.localName === 'pattern'
          || def.localName === 'linearGradient'
          || def.localName === 'radialGradient';
      });
      if (allBleedableRects) {
        const bleed = 64;
        const size = String(STICKER_TEX_SIZE + bleed * 2);
        const neg = String(-bleed);
        for (const ch of children) {
          ch.setAttribute('x', neg);
          ch.setAttribute('y', neg);
          ch.setAttribute('width', size);
          ch.setAttribute('height', size);
        }
        canBleed = true;
      }
    }

    return { imported, animPatterns, artNode, canBleed };
  }

  // Target raster density for baked pure-vector patterns/SVGs (6 px per SVG unit:
  // 1440×1440 across the 240×240 face, 2016×2016 across the [-48, 288] bleed box)
  // so zoomed-in Retina views stay crisp without <pattern> tile downsampling.
  static readonly #BAKE_SCALE = 6;
  static readonly #BAKE_BLEED = 48;
  static readonly #MAX_BAKE_DIM = 2048;

  #loadSvgBlobImage(svgMarkup: string): Promise<HTMLImageElement | null> {
    return new Promise((resolve) => {
      const svgBlobUrl = URL.createObjectURL(new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' }));
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(svgBlobUrl);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(svgBlobUrl);
        resolve(null);
      };
      img.src = svgBlobUrl;
    });
  }

  #commitBakedArtImage(
    slot: CssTexSlot,
    bakeId: number,
    canvas: HTMLCanvasElement,
    origin: number,
    span: number,
    canBleed: boolean,
    preserveArtOpacity: boolean,
  ): void {
    canvas.toBlob((blob) => {
      if (!blob || bakeId !== slot.bakeId || !this.#isSlotActive(slot)) return;
      const pngUrl = URL.createObjectURL(blob);
      // Pre-decode the PNG into browser memory cache before swapping the live
      // art node so there is zero blank flash on swap.
      const pre = new Image();
      pre.onload = () => {
        if (bakeId !== slot.bakeId || !this.#isSlotActive(slot)) {
          URL.revokeObjectURL(pngUrl);
          return;
        }
        for (const old of slot.bakedUrls) URL.revokeObjectURL(old);
        slot.bakedUrls = [pngUrl];
        const bakedImg = el('image', {
          href: pngUrl,
          x: origin,
          y: origin,
          width: span,
          height: span,
          preserveAspectRatio: 'none',
        });
        const art = slot.artNode ?? el('g', { id: slot.artId });
        art.removeAttribute('style');
        if (!preserveArtOpacity) art.removeAttribute('opacity');
        art.replaceChildren(bakedImg);
        for (const node of slot.nodes) {
          if (node !== art) node.remove();
        }
        if (!art.parentNode) this.#gradients.append(art);
        slot.nodes = [art];
        slot.artNode = art;
        slot.animPatterns = [];
        slot.canBleed = canBleed;
        this.#cssRevision++;
        this.#drawn.fill(null);
        this.onPatternUpdate?.(false);
      };
      pre.onerror = () => { URL.revokeObjectURL(pngUrl); };
      pre.src = pngUrl;
    }, 'image/png');
  }

  // Bake heavy pure-vector SVG artwork (e.g. smooth conic gradients with hundreds
  // of wedges) once to a Hi-DPI 6x (1440×1440) PNG texture so all tiles share
  // a single GPU-accelerated <image> instead of cloning thousands of shadow DOM nodes.
  #bakeHeavySvg(slot: CssTexSlot, fullSvg: string, bakeId: number): void {
    if (typeof URL === 'undefined' || typeof Blob === 'undefined' || typeof document === 'undefined') return;
    const dim = Math.min(Renderer.#MAX_BAKE_DIM, STICKER_TEX_SIZE * Renderer.#BAKE_SCALE);
    // Explicitly stamp root SVG pixel dimensions so Safari/WebKit rasterizes at
    // full `dim × dim` instead of the logical `240 × 240` user-unit size.
    const doc = new DOMParser().parseFromString(fullSvg, 'image/svg+xml');
    const root = doc.documentElement;
    let sizedSvg = fullSvg;
    if (!root.querySelector('parsererror') && root.localName === 'svg') {
      if (!root.getAttribute('viewBox')) {
        root.setAttribute('viewBox', `0 0 ${STICKER_TEX_SIZE} ${STICKER_TEX_SIZE}`);
      }
      root.setAttribute('width', String(dim));
      root.setAttribute('height', String(dim));
      sizedSvg = new XMLSerializer().serializeToString(root);
    }
    void this.#loadSvgBlobImage(sizedSvg).then((img) => {
      if (!img || bakeId !== slot.bakeId || !this.#isSlotActive(slot)) return;
      const canvas = document.createElement('canvas');
      canvas.width = dim;
      canvas.height = dim;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, dim, dim);
      this.#commitBakedArtImage(slot, bakeId, canvas, 0, STICKER_TEX_SIZE, false, false);
    });
  }

  // Raster-bake complex pure-vector repeating <pattern> artwork (e.g. multi-layer
  // multi-stop radial gradients or dense conic tiles) at 6x density directly into
  // a single composite PNG <image> covering the full bleed box (`[-48, 288]`).
  // Compositing tiles on <canvas> eliminates live SVG <pattern> indirection so
  // Safari/WebKit never downsamples tiles to pattern-local coordinates while
  // preserving exact 1:1 `canBleed` folds and single-texture GPU speed.
  #bakeComplexPatterns(slot: CssTexSlot, fullSvg: string, bakeId: number): void {
    if (typeof URL === 'undefined' || typeof Blob === 'undefined' || typeof document === 'undefined') return;
    const doc = new DOMParser().parseFromString(fullSvg, 'image/svg+xml');
    const root = doc.documentElement;
    if (root.querySelector('parsererror')) return;

    const defsEl = [...root.children].find((c) => c.localName === 'defs');
    if (!defsEl) return;

    const serializer = new XMLSerializer();
    const sharedDefsParts: string[] = [];
    const sourcePatterns = new Map<string, Element>();
    for (const child of [...defsEl.children]) {
      if (child.localName === 'pattern') {
        const id = child.getAttribute('id');
        if (id && !child.querySelector('image, foreignObject')) {
          sourcePatterns.set(id, child);
        } else {
          sharedDefsParts.push(serializer.serializeToString(child));
        }
      } else {
        sharedDefsParts.push(serializer.serializeToString(child));
      }
    }
    if (!sourcePatterns.size) return;
    const sharedDefsXml = sharedDefsParts.join('\n');

    const artEl = [...root.children].find((c) => c.localName !== 'defs');
    const canComposite = Boolean(
      artEl
      && artEl.children.length > 0
      && !artEl.getAttribute('transform')
      && !artEl.getAttribute('clip-path')
      && !artEl.getAttribute('mask')
      && !artEl.getAttribute('filter')
      && [...sourcePatterns.values()].every((pat) => {
        const units = pat.getAttribute('patternUnits');
        const w = parseFloat(pat.getAttribute('width') ?? '0');
        const h = parseFloat(pat.getAttribute('height') ?? '0');
        return (!units || units === 'userSpaceOnUse')
          && !pat.getAttribute('patternTransform')
          && !pat.getAttribute('viewBox')
          && w > 0 && h > 0;
      })
      && [...artEl.children].every((ch) => {
        const fill = (ch.getAttribute('fill') ?? '').trim();
        const m = /^url\(#([^)]+)\)$/.exec(fill);
        if (ch.localName === 'rect' && m && sourcePatterns.has(m[1])) {
          return !ch.getAttribute('transform')
            && !ch.getAttribute('clip-path')
            && !ch.getAttribute('mask')
            && !ch.getAttribute('filter');
        }
        const xml = serializer.serializeToString(ch);
        for (const patId of sourcePatterns.keys()) {
          if (xml.includes(`#${patId}`)) return false;
        }
        return true;
      }),
    );

    if (canComposite && artEl) {
      void this.#bakeCompositePatternArt(slot, artEl, sourcePatterns, sharedDefsXml, serializer, bakeId);
      return;
    }

    // Fallback for raw <svg> with nested <pattern> references: bake each <pattern>
    // tile at 6x and scale back via patternTransform so browsers allocate a Hi-DPI tile.
    const liveById = new Map<string, Element>();
    for (const node of slot.nodes) {
      if (node.localName === 'pattern') {
        const id = node.getAttribute('id');
        if (id) liveById.set(id, node);
      }
    }

    for (const [id, pat] of sourcePatterns) {
      const livePat = liveById.get(id);
      if (!livePat) continue;
      const px = parseFloat(pat.getAttribute('x') ?? '0') || 0;
      const py = parseFloat(pat.getAttribute('y') ?? '0') || 0;
      const w = parseFloat(pat.getAttribute('width') ?? '0');
      const h = parseFloat(pat.getAttribute('height') ?? '0');
      if (!(w > 0 && h > 0)) continue;

      const maxDim = Math.max(w, h, 1);
      const targetMax = clamp(Math.round(maxDim * Renderer.#BAKE_SCALE), 512, 1536);
      const cw = Math.max(1, Math.round((w / maxDim) * targetMax));
      const ch = Math.max(1, Math.round((h / maxDim) * targetMax));
      const innerXml = [...pat.children].map((chNode) => serializer.serializeToString(chNode)).join('\n');
      const tileSvg = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}" viewBox="0 0 ${w} ${h}">`,
        sharedDefsXml ? `<defs>${sharedDefsXml}</defs>` : '',
        innerXml,
        '</svg>',
      ].join('\n');

      void this.#loadSvgBlobImage(tileSvg).then((img) => {
        if (!img || bakeId !== slot.bakeId || !this.#isSlotActive(slot)) return;
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, cw, ch);
        canvas.toBlob((blob) => {
          if (!blob || bakeId !== slot.bakeId || !this.#isSlotActive(slot)) return;
          const pngUrl = URL.createObjectURL(blob);
          const pre = new Image();
          pre.onload = () => {
            if (bakeId !== slot.bakeId || !this.#isSlotActive(slot)) {
              URL.revokeObjectURL(pngUrl);
              return;
            }
            slot.bakedUrls.push(pngUrl);
            const origTransform = pat.getAttribute('patternTransform');
            const scaleTransform = `translate(${px} ${py}) scale(${w / cw} ${h / ch})`;
            livePat.setAttribute('x', '0');
            livePat.setAttribute('y', '0');
            livePat.setAttribute('width', String(cw));
            livePat.setAttribute('height', String(ch));
            livePat.setAttribute('patternTransform', origTransform ? `${origTransform} ${scaleTransform}` : scaleTransform);
            livePat.replaceChildren(el('image', {
              href: pngUrl,
              width: cw,
              height: ch,
              preserveAspectRatio: 'none',
            }));
            this.#cssRevision++;
            this.#drawn.fill(null);
            this.onPatternUpdate?.(false);
          };
          pre.onerror = () => { URL.revokeObjectURL(pngUrl); };
          pre.src = pngUrl;
        }, 'image/png');
      });
    }
  }

  async #bakeCompositePatternArt(
    slot: CssTexSlot,
    artEl: Element,
    sourcePatterns: Map<string, Element>,
    sharedDefsXml: string,
    serializer: XMLSerializer,
    bakeId: number,
  ): Promise<void> {
    const canBleed = slot.canBleed;
    const bleed = canBleed ? Renderer.#BAKE_BLEED : 0;
    const origin = -bleed;
    const span = STICKER_TEX_SIZE + bleed * 2;
    const scale = Renderer.#BAKE_SCALE;
    const dim = span * scale;

    // 1. Rasterize each unique <pattern> tile from pure vectors (zero <pattern>
    //    wrapper) at exact `scale` px/unit so every browser renders full detail.
    interface BakedTile {
      canvas: HTMLCanvasElement;
      px: number;
      py: number;
      w: number;
      h: number;
      cw: number;
      ch: number;
    }
    const bakedTiles = new Map<string, BakedTile>();
    const tileTasks: Promise<void>[] = [];
    for (const [id, pat] of sourcePatterns) {
      const px = parseFloat(pat.getAttribute('x') ?? '0') || 0;
      const py = parseFloat(pat.getAttribute('y') ?? '0') || 0;
      const w = parseFloat(pat.getAttribute('width') ?? '0');
      const h = parseFloat(pat.getAttribute('height') ?? '0');
      const rawW = w * scale;
      const rawH = h * scale;
      const down = Math.max(1, rawW / Renderer.#MAX_BAKE_DIM, rawH / Renderer.#MAX_BAKE_DIM);
      const cw = Math.max(1, Math.round(rawW / down));
      const ch = Math.max(1, Math.round(rawH / down));
      const innerXml = [...pat.children].map((chNode) => serializer.serializeToString(chNode)).join('\n');
      const tileSvg = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}" viewBox="0 0 ${w} ${h}">`,
        sharedDefsXml ? `<defs>${sharedDefsXml}</defs>` : '',
        innerXml,
        '</svg>',
      ].join('\n');
      tileTasks.push(this.#loadSvgBlobImage(tileSvg).then((img) => {
        if (!img) return;
        const tileCanvas = document.createElement('canvas');
        tileCanvas.width = cw;
        tileCanvas.height = ch;
        const tctx = tileCanvas.getContext('2d');
        if (!tctx) return;
        tctx.drawImage(img, 0, 0, cw, ch);
        bakedTiles.set(id, { canvas: tileCanvas, px, py, w, h, cw, ch });
      }));
    }
    await Promise.all(tileTasks);
    if (bakeId !== slot.bakeId || !this.#isSlotActive(slot)) return;
    if (bakedTiles.size !== sourcePatterns.size) return;

    // 2. Composite every layer of `artEl` in painter order onto one `dim × dim` canvas.
    const canvas = document.createElement('canvas');
    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const blendFromStyle = (style: string | null): GlobalCompositeOperation => {
      if (!style) return 'source-over';
      const m = /mix-blend-mode\s*:\s*([a-z-]+)/i.exec(style);
      const mode = m?.[1]?.toLowerCase();
      if (!mode || mode === 'normal') return 'source-over';
      return mode as GlobalCompositeOperation;
    };

    const rectBounds = (rect: Element): [number, number, number, number] => {
      const rx = parseFloat(rect.getAttribute('x') ?? '0') || 0;
      const ry = parseFloat(rect.getAttribute('y') ?? '0') || 0;
      const rw = parseFloat(rect.getAttribute('width') ?? String(STICKER_TEX_SIZE)) || 0;
      const rh = parseFloat(rect.getAttribute('height') ?? String(STICKER_TEX_SIZE)) || 0;
      if (
        canBleed
        && Math.abs(rx) <= 0.5
        && Math.abs(ry) <= 0.5
        && rw >= STICKER_TEX_SIZE - 0.5
        && rh >= STICKER_TEX_SIZE - 0.5
      ) {
        return [origin, origin, span, span];
      }
      return [rx, ry, rw, rh];
    };

    for (const ch of [...artEl.children]) {
      const fill = (ch.getAttribute('fill') ?? '').trim();
      const patMatch = ch.localName === 'rect' ? /^url\(#([^)]+)\)$/.exec(fill) : null;
      const tile = patMatch ? bakedTiles.get(patMatch[1]) : undefined;
      const blend = blendFromStyle(ch.getAttribute('style'));
      const elemOp = parseFloat(ch.getAttribute('opacity') ?? '1');
      const fillOp = parseFloat(ch.getAttribute('fill-opacity') ?? '1');
      const alpha = (Number.isFinite(elemOp) ? elemOp : 1) * (Number.isFinite(fillOp) ? fillOp : 1);

      if (tile) {
        const [rx, ry, rw, rh] = rectBounds(ch);
        const cp = ctx.createPattern(tile.canvas, 'repeat');
        if (!cp) return;
        if (typeof DOMMatrix !== 'undefined' && typeof cp.setTransform === 'function') {
          cp.setTransform(
            new DOMMatrix()
              .translate((tile.px - origin) * scale, (tile.py - origin) * scale)
              .scale((tile.w * scale) / tile.cw, (tile.h * scale) / tile.ch),
          );
        }
        ctx.save();
        ctx.globalCompositeOperation = blend;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = cp;
        ctx.fillRect((rx - origin) * scale, (ry - origin) * scale, rw * scale, rh * scale);
        ctx.restore();
        continue;
      }

      if (
        ch.localName === 'rect'
        && fill
        && fill !== 'none'
        && !fill.includes('url(')
        && !ch.getAttribute('transform')
        && !ch.getAttribute('clip-path')
        && !ch.getAttribute('mask')
        && !ch.getAttribute('filter')
      ) {
        const [rx, ry, rw, rh] = rectBounds(ch);
        ctx.save();
        ctx.globalCompositeOperation = blend;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = fill;
        ctx.fillRect((rx - origin) * scale, (ry - origin) * scale, rw * scale, rh * scale);
        ctx.restore();
        continue;
      }

      // Non-pattern vector layer (e.g. untiled gradient or conic wedge group).
      const clone = ch.cloneNode(true) as Element;
      if (clone.localName === 'rect' && canBleed) {
        const [rx, ry, rw, rh] = rectBounds(clone);
        clone.setAttribute('x', String(rx));
        clone.setAttribute('y', String(ry));
        clone.setAttribute('width', String(rw));
        clone.setAttribute('height', String(rh));
      }
      if (blend !== 'source-over') {
        const cleaned = (clone.getAttribute('style') ?? '').replace(/mix-blend-mode\s*:\s*[^;]+;?/gi, '').trim();
        if (cleaned) clone.setAttribute('style', cleaned);
        else clone.removeAttribute('style');
      }
      const layerSvg = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="${origin} ${origin} ${span} ${span}">`,
        sharedDefsXml ? `<defs>${sharedDefsXml}</defs>` : '',
        serializer.serializeToString(clone),
        '</svg>',
      ].join('\n');
      const layerImg = await this.#loadSvgBlobImage(layerSvg);
      if (bakeId !== slot.bakeId || !this.#isSlotActive(slot)) return;
      if (!layerImg) return;
      ctx.save();
      ctx.globalCompositeOperation = blend;
      ctx.drawImage(layerImg, 0, 0, dim, dim);
      ctx.restore();
    }

    this.#commitBakedArtImage(slot, bakeId, canvas, origin, span, canBleed, true);
  }

  #compileCssSlot(slot: CssTexSlot, cssText: string, force = false): void {
    const trimmed = cssText.trim();
    if (!trimmed) {
      this.#clearCssSlot(slot);
      this.#destroySlotTextures(slot.kind);
      return;
    }
    if (!force && trimmed === slot.compiledCss && slot.active) return;

    const compile = getCssToSvg();
    if (!compile) {
      void loadCssToSvg().then(() => {
        if (this.#theme === 'custom' && !this.#custom.metallic) {
          this.#syncCssPattern();
          this.#syncSurface();
          this.onPatternUpdate?.(false);
        }
      });
      return;
    }

    const result = compile(trimmed, {
      width: STICKER_TEX_SIZE,
      height: STICKER_TEX_SIZE,
      idPrefix: slot.idPrefix,
      imageSizes: this.#imageSizes,
    });
    this.#clearCssSlot(slot);
    slot.compiledCss = trimmed;
    slot.result = result;

    if (result.layers.length === 0 && !result.backgroundColor) {
      this.#destroySlotTextures(slot.kind);
      return;
    }

    // Count vector primitives; heavy pure-vector SVGs (e.g. smooth conic gradients)
    // mount a lightweight preview immediately and swap to a baked 6x PNG texture.
    const shapeMatches = result.svg.match(/<(?:polygon|path|circle|ellipse|rect|polyline|line)\b/gi);
    const heavyVector = (shapeMatches?.length ?? 0) > 40 && result.imageUrls.length === 0;
    const immediateSvg = heavyVector
      ? compile(trimmed, {
        width: STICKER_TEX_SIZE,
        height: STICKER_TEX_SIZE,
        idPrefix: slot.idPrefix,
        imageSizes: this.#imageSizes,
        quality: 'preview',
      }).svg
      : result.svg;

    const mounted = this.#mountSvgMarkup(slot, immediateSvg, result);
    if (!mounted) {
      this.#destroySlotTextures(slot.kind);
      return;
    }
    slot.nodes = mounted.imported;
    slot.animPatterns = mounted.animPatterns;
    slot.canBleed = mounted.canBleed;
    slot.artNode = mounted.artNode;
    slot.hasAnimatedImage = result.imageUrls.some(isAnimatedImageUrl);
    slot.active = mounted.imported.length > 0 || mounted.artNode !== null;
    this.#syncAnimDrivers(slot);
    this.#cssRevision++;
    this.#drawn.fill(null);

    if (result.imageUrls.length === 0) {
      let vectorPatterns = 0;
      let patternShapes = 0;
      let radialCount = 0;
      let stopCount = 0;
      for (const node of slot.nodes) {
        if (node.localName === 'pattern' && !node.querySelector('image, foreignObject')) {
          vectorPatterns++;
          patternShapes += node.querySelectorAll('rect, polygon, path, circle, ellipse').length;
        } else if (node.localName === 'radialGradient') {
          radialCount++;
          stopCount += node.querySelectorAll('stop').length;
        } else if (node.localName === 'linearGradient') {
          stopCount += node.querySelectorAll('stop').length;
        }
      }
      const complexPattern = vectorPatterns > 0
        && (heavyVector || (radialCount >= 1 && stopCount >= 10) || stopCount >= 20 || patternShapes >= 5);
      if (complexPattern) {
        this.#bakeComplexPatterns(slot, result.svg, slot.bakeId);
      } else if (heavyVector) {
        this.#bakeHeavySvg(slot, result.svg, slot.bakeId);
      }
    }

    // Probe any referenced url(...) images for their intrinsic pixel dimensions.
    for (const url of result.imageUrls) {
      if (url in this.#imageSizes || this.#imageLoading.has(url) || this.#imageFailed.has(url)) continue;
      this.#imageLoading.add(url);
      const img = new Image();
      img.onload = () => {
        this.#imageLoading.delete(url);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          this.#imageSizes[url] = { width: img.naturalWidth, height: img.naturalHeight };
        }
        if (this.#theme === 'custom' && !this.#custom.metallic) {
          let updated = false;
          const sCss = this.#custom.stickerCss?.trim() ?? '';
          const pCss = this.#custom.plasticCss?.trim() ?? '';
          if (sCss && this.#stickerSlot.result?.imageUrls.includes(url)) {
            this.#compileCssSlot(this.#stickerSlot, sCss, true);
            updated = true;
          }
          if (pCss && this.#plasticSlot.result?.imageUrls.includes(url)) {
            this.#compileCssSlot(this.#plasticSlot, pCss, true);
            updated = true;
          }
          if (updated) this.onPatternUpdate?.(true);
        }
      };
      img.onerror = () => {
        this.#imageLoading.delete(url);
        this.#imageFailed.add(url);
        console.warn(`[Ghost Cube] Background image failed to load: ${url}`);
      };
      img.src = url;
    }
  }

  #clearStickerInsetDefs(): void {
    for (const node of this.#stickerInsetDefs) node.remove();
    this.#stickerInsetDefs = [];
    this.#stickerInsetSpec = null;
    this.#stickerInsetCompiledCss = null;
    for (const { faces } of this.#nodes) {
      for (const face of faces) {
        if (face.sticker) face.sticker.insetArt = null;
      }
    }
  }

  #compileStickerInset(cssText: string, spec: LinearGradientSpec, insetMod: StickerInsetModule): void {
    const trimmed = cssText.trim();
    if (trimmed === this.#stickerInsetCompiledCss && this.#stickerInsetSpec !== null) return;
    this.#clearCssSlot(this.#stickerSlot);
    for (const node of this.#stickerInsetDefs) node.remove();
    this.#stickerInsetDefs = [];
    this.#stickerInsetSpec = spec;
    this.#stickerInsetCompiledCss = trimmed;

    for (const { faces } of this.#nodes) {
      for (const face of faces) {
        const st = face.sticker;
        if (!st) continue;
        // Lazily compute each sticker's 2D inset polygon geometry on first Inset use.
        if (!st.insetGeom && st.localFrame) {
          const sourceTile = this.#puzzle.pieces[st.pieceIndex].faces[st.faceIndex].sticker;
          if (sourceTile) {
            st.insetGeom = insetMod.buildStickerInsetGeometry(
              sourceTile.sharp ?? sourceTile.top,
              sourceTile.top,
              st.localFrame.across,
              st.localFrame.down,
              sourceTile.cornerRadius ?? 0,
            );
            if (st.insetGeom) {
              st.insetFrame = {
                origin: st.insetGeom.origin,
                across: st.insetGeom.uAxis,
                down: st.insetGeom.vAxis,
                u0: 0,
                v0: 0,
                pxPerCubie: INSET_SVG_SCALE,
              };
            }
          }
        }
        if (!st.insetGeom) continue;
        const art = insetMod.buildStickerInsetArt(st.insetGeom, spec, `st-ig-${st.pieceIndex}-${st.faceIndex}`);
        st.insetArt = art;
        const g = el('g', { id: `st-inset-${st.pieceIndex}-${st.faceIndex}` });
        const defNodes = insetMod.appendInsetArtDom(this.#gradients, g, art);
        this.#gradients.append(g);
        this.#stickerInsetDefs.push(...defNodes, g);
      }
    }
    this.#stickerInsetVersion++;
    this.#cssRevision++;
    this.#drawn.fill(null);
  }

  #syncCssPattern(): void {
    const activeCustom = this.#theme === 'custom' && !this.#custom.metallic;
    const stickerCss = activeCustom ? (this.#custom.stickerCss?.trim() ?? '') : '';
    const plasticCss = activeCustom ? (this.#custom.plasticCss?.trim() ?? '') : '';

    if (stickerCss) {
      if (isHtmlMarkup(stickerCss)) {
        this.#destroySlotTextures('sticker');
        this.#clearStickerInsetDefs();
        this.#clearCssSlot(this.#stickerSlot);
        if (this.#stickerShader !== null) {
          this.#stickerShader = null;
          this.#cssRevision++;
          this.#drawn.fill(null);
        }
        if (this.#stickerHtml !== stickerCss) {
          this.#stickerHtml = stickerCss;
          this.#htmlStickerFit = parseHtmlStickerSettings(stickerCss).fit;
          this.#cssRevision++;
          this.#drawn.fill(null);
        }
      } else if (isShaderMarkup(stickerCss)) {
        this.#destroySlotTextures('sticker');
        this.#clearStickerInsetDefs();
        this.#clearCssSlot(this.#stickerSlot);
        if (this.#stickerHtml !== null) {
          this.#stickerHtml = null;
          this.#cssRevision++;
          this.#drawn.fill(null);
        }
        if (this.#stickerShader !== stickerCss) {
          this.#stickerShader = stickerCss;
          this.#htmlStickerFit = parseShaderStickerSettings(stickerCss).fit;
          this.#cssRevision++;
          this.#drawn.fill(null);
        }
      } else {
        if (this.#stickerHtml !== null || this.#stickerShader !== null) {
          this.#stickerHtml = null;
          this.#stickerShader = null;
          this.#cssRevision++;
          this.#drawn.fill(null);
        }
        if (this.#custom.stickerInset) {
          const insetMod = getStickerInset();
          if (!insetMod) {
            void loadStickerInset().then(() => {
              if (this.#theme === 'custom' && !this.#custom.metallic) {
                this.#syncCssPattern();
                this.#syncSurface();
                this.onPatternUpdate?.(false);
              }
            });
          } else {
            const insetSpec = insetMod.parseLinearGradientSpec(stickerCss);
            if (insetSpec) {
              this.#compileStickerInset(stickerCss, insetSpec, insetMod);
            } else {
              this.#clearStickerInsetDefs();
              this.#compileCssSlot(this.#stickerSlot, stickerCss);
              this.#syncAnimDrivers(this.#stickerSlot);
            }
          }
        } else {
          this.#clearStickerInsetDefs();
          this.#compileCssSlot(this.#stickerSlot, stickerCss);
          this.#syncAnimDrivers(this.#stickerSlot);
        }
      }
    } else {
      // Tear down texture <use>/<clipPath> and <defs> nodes completely so
      // built-in and solid finishes run with zero leftover SVG/Shadow DOM overhead.
      if (this.#stickerHtml !== null || this.#stickerShader !== null) {
        this.#stickerHtml = null;
        this.#stickerShader = null;
        this.#cssRevision++;
        this.#drawn.fill(null);
      }
      this.#destroySlotTextures('sticker');
      this.#clearStickerInsetDefs();
      this.#clearCssSlot(this.#stickerSlot);
    }

    if (plasticCss) {
      this.#compileCssSlot(this.#plasticSlot, plasticCss);
      this.#syncAnimDrivers(this.#plasticSlot);
    } else {
      this.#destroySlotTextures('plastic');
      this.#clearCssSlot(this.#plasticSlot);
    }

    this.#syncAlphaGroups();
  }

  // Translucent solid surfaces need their raised tiles (edge hull + top) to
  // composite atomically at the target alpha so the 3D rim stays crisp with
  // zero double-blending or anti-alias seam. Built-in and opaque finishes
  // skip this completely and keep the original flat minimal <polygon> DOM.
  #syncAlphaGroups(): void {
    const customPainted = this.#theme === 'custom' && !this.#custom.metallic;
    const pAlpha = customPainted && !this.#hasActivePlasticCss ? hexAlpha(this.#custom.plastic) : 1;
    const sAlpha = customPainted && !this.#hasActiveStickerCss && !this.#hasActiveStickerInsetContour
      ? hexAlpha(this.#custom.stickers)
      : 1;
    const wantPlastic = pAlpha < 0.996;
    const wantSticker = sAlpha < 0.996;
    if (!wantPlastic && !wantSticker && !this.#hasAlphaGroups) return;

    const pOp = wantPlastic ? (pAlpha <= 0.0005 ? '0' : pAlpha.toFixed(3)) : '';
    const sOp = wantSticker ? (sAlpha <= 0.0005 ? '0' : sAlpha.toFixed(3)) : '';

    for (const pieceNode of this.#nodes) {
      const { group, faces } = pieceNode;
      const plates = faces.flatMap((n) => (n.plate ? [n.plate] : []));
      const stickers = faces.flatMap((n) => (n.sticker ? [n.sticker] : []));

      if (wantPlastic) {
        if (!pieceNode.plasticAlpha) {
          const g = el('g', { class: 'alpha-plastic' });
          faces[0].body.before(g);
          g.append(
            ...plates.map((n) => n.under),
            ...faces.map((n) => n.body),
            ...plates.map((n) => n.side),
            ...plates.map((n) => n.top),
          );
          pieceNode.plasticAlpha = g;
        }
        pieceNode.plasticAlpha.setAttribute('opacity', pOp);
      } else if (pieceNode.plasticAlpha) {
        const g = pieceNode.plasticAlpha;
        const bevels = faces.flatMap((n) => n.bevels.map((b) => b.polygon));
        group.prepend(...plates.map((n) => n.under));
        g.before(...faces.map((n) => n.body), ...plates.map((n) => n.side));
        if (bevels.length > 0) bevels[bevels.length - 1].after(...plates.map((n) => n.top));
        else g.before(...plates.map((n) => n.top));
        g.remove();
        pieceNode.plasticAlpha = null;
      }

      if (wantSticker) {
        if (stickers.length > 0) {
          if (!pieceNode.stickerAlpha) {
            const g = el('g', { class: 'alpha-stickers' });
            stickers[0].side.before(g);
            g.append(...stickers.flatMap((n) => [n.side, n.top]));
            pieceNode.stickerAlpha = g;
          }
          pieceNode.stickerAlpha.setAttribute('opacity', sOp);
          for (const st of stickers) st.under.style.opacity = sOp;
        }
      } else if (pieceNode.stickerAlpha) {
        const g = pieceNode.stickerAlpha;
        g.before(...stickers.flatMap((n) => [n.side, n.top]));
        g.remove();
        pieceNode.stickerAlpha = null;
        for (const st of stickers) st.under.style.opacity = '';
      }
    }

    this.#hasAlphaGroups = wantPlastic || wantSticker;
  }

  #insetShadePathD(node: TileNode): string {
    const art = node.insetArt;
    if (art?.hasTransparency) return art.shadePath ?? '';
    const g = node.insetGeom;
    if (!g) return '';
    const pad = 40;
    const x0 = (g.minU * INSET_SVG_SCALE - pad).toFixed(1);
    const y0 = (g.minV * INSET_SVG_SCALE - pad).toFixed(1);
    const x1 = (g.maxU * INSET_SVG_SCALE + pad).toFixed(1);
    const y1 = (g.maxV * INSET_SVG_SCALE + pad).toFixed(1);
    return `M${x0} ${y0}H${x1}V${y1}H${x0}Z`;
  }

  #createTexArtEl(node: TileNode, slot: CssTexSlot | null, mode: TileTexMode): Element {
    const href = mode === 'inset' ? `#st-inset-${node.pieceIndex}-${node.faceIndex}` : `#${slot!.artId}`;
    return el('use', { href });
  }

  #createTileTex(node: TileNode, slot: CssTexSlot | null, mode: TileTexMode): StickerTex {
    const clipPrefix = mode === 'inset' ? 'st-clip' : slot!.clipPrefix;
    const clipId = `${clipPrefix}-${node.pieceIndex}-${node.faceIndex}`;
    const clip = el('clipPath', { id: clipId });
    const clipPoly = el('polygon');
    clip.append(clipPoly);
    this.#gradients.append(clip);

    const groupClass = mode === 'inset' || slot?.kind === 'sticker' ? 'sticker-tex' : 'plate-tex';
    const group = el('g', { class: groupClass, 'clip-path': `url(#${clipId})` });
    const content = el('g');
    const artEl = this.#createTexArtEl(node, slot, mode);
    let shade: SVGElement;
    if (mode === 'inset') {
      shade = el('path', {
        d: this.#insetShadePathD(node),
        fill: '#000',
        'fill-opacity': '0',
        'fill-rule': 'evenodd',
      });
    } else {
      shade = el('rect', {
        x: -64, y: -64,
        width: STICKER_TEX_SIZE + 128,
        height: STICKER_TEX_SIZE + 128,
        fill: '#000',
        'fill-opacity': '0',
      });
    }
    content.append(artEl, shade);
    group.append(content);
    node.top.after(group);
    return {
      mode,
      group,
      content,
      shade,
      clip,
      clipPoly,
      shown: true,
      shadeFill: '#000',
      shadeOp: '0',
      filter: '',
      insetVersion: this.#stickerInsetVersion,
      rim: null,
    };
  }

  #ensureTileEdges(node: TileNode, tile: Tile, normal: Vec3): TileEdgeGeom {
    if (node.edges) return node.edges;
    const { top, base, sharp } = tile;
    const n = Math.min(top.length, base.length);
    let height = 0;
    if (n > 0) {
      height = Math.hypot(top[0][0] - base[0][0], top[0][1] - base[0][1], top[0][2] - base[0][2]);
    }
    const nx = normal[0], ny = normal[1], nz = normal[2];

    // Precompute unit outward normals for each unrounded straight side so rounded
    // corner arc segments can be merged into their adjacent straight-side walls
    // (~4x fewer clipped SVG sidewalls per sticker while keeping exact curves).
    const sharpOx: number[] = [];
    const sharpOy: number[] = [];
    const sharpOz: number[] = [];
    if (sharp && sharp.length >= 3) {
      const sn = sharp.length;
      for (let s = 0; s < sn; s++) {
        const a = sharp[s], b = sharp[(s + 1) % sn];
        const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
        const sl = Math.hypot(dx, dy, dz);
        if (sl < 1e-6) continue;
        const tx = dx / sl, ty = dy / sl, tz = dz / sl;
        const cx = ty * nz - tz * ny;
        const cy = tz * nx - tx * nz;
        const cz = tx * ny - ty * nx;
        const cl = Math.hypot(cx, cy, cz);
        if (cl < 1e-6) continue;
        sharpOx.push(cx / cl);
        sharpOy.push(cy / cl);
        sharpOz.push(cz / cl);
      }
    }

    const idx0: number[] = [];
    const idx1: number[] = [];
    const lens: number[] = [];
    const sides: number[] = [];
    const oxs: number[] = [], oys: number[] = [], ozs: number[] = [];
    const mxs: number[] = [], mys: number[] = [], mzs: number[] = [];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = top[i], b = top[j], bb = base[j];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const l = Math.hypot(dx, dy, dz);
      if (l < 1e-6) continue;
      const tx = dx / l, ty = dy / l, tz = dz / l;
      // Outward in-plane normal: normalize(t × normal) for CCW perimeter wound around +normal.
      const cx = ty * nz - tz * ny;
      const cy = tz * nx - tx * nz;
      const cz = tx * ny - ty * nx;
      const cl = Math.hypot(cx, cy, cz);
      if (cl < 1e-6) continue;
      const ox = cx / cl, oy = cy / cl, oz = cz / cl;
      let bestSide = idx0.length;
      if (sharpOx.length > 0) {
        let bestDot = -2;
        for (let s = 0; s < sharpOx.length; s++) {
          const d = ox * sharpOx[s] + oy * sharpOy[s] + oz * sharpOz[s];
          if (d > bestDot) {
            bestDot = d;
            bestSide = s;
          }
        }
      }
      idx0.push(i);
      idx1.push(j);
      lens.push(l);
      sides.push(bestSide);
      oxs.push(ox); oys.push(oy); ozs.push(oz);
      mxs.push((a[0] + bb[0]) * 0.5);
      mys.push((a[1] + bb[1]) * 0.5);
      mzs.push((a[2] + bb[2]) * 0.5);
    }
    const edges: TileEdgeGeom = {
      height,
      count: idx0.length,
      i0: Int32Array.from(idx0),
      i1: Int32Array.from(idx1),
      len: Float64Array.from(lens),
      sideOf: Int32Array.from(sides),
      ox: Float64Array.from(oxs),
      oy: Float64Array.from(oys),
      oz: Float64Array.from(ozs),
      mx: Float64Array.from(mxs),
      my: Float64Array.from(mys),
      mz: Float64Array.from(mzs),
    };
    node.edges = edges;
    return edges;
  }

  #createTileTexRim(node: TileNode): StickerTexRim {
    const group = el('g', { class: 'sticker-tex-rim' });
    node.side.after(group);
    return { group, walls: [], shown: true, layer: 'front' };
  }

  #ensureFoldedWall(
    rim: StickerTexRim,
    index: number,
    node: TileNode,
    slot: CssTexSlot | null,
    mode: TileTexMode,
  ): FoldedWallNode {
    const existing = rim.walls[index];
    if (existing) return existing;
    const prefix = mode === 'inset' || slot?.kind === 'sticker' ? 'st' : 'pl';
    const clipId = `${prefix}-fw-${node.pieceIndex}-${node.faceIndex}-${index}`;
    const clip = el('clipPath', { id: clipId });
    const clipPoly = el('polygon');
    clip.append(clipPoly);
    this.#gradients.append(clip);

    const group = el('g', { 'clip-path': `url(#${clipId})` });
    const content = el('g');
    content.append(this.#createTexArtEl(node, slot, mode));
    const shade = el('polygon', { fill: '#000', 'fill-opacity': '0' });
    group.append(content, shade);
    rim.group.append(group);

    const wall: FoldedWallNode = {
      group,
      content,
      shade,
      clip,
      clipPoly,
      shown: true,
      shadeFill: '#000',
      shadeOp: '0',
      filter: '',
    };
    rim.walls[index] = wall;
    return wall;
  }

  // The finish is also written on the <svg>, for the stylesheet to key off.
  setTheme(name: ThemeName): void {
    this.#theme = name;
    this.#hideBevels();
    if (this.isPlated) this.#hideChamfers();
    this.#syncCssPattern();
    this.#syncSurface();
  }

  setCustomTheme(next: Partial<CustomTheme>): void {
    const merged: CustomTheme = { ...this.#custom, ...next };
    // Include runtime-only live-tab sticker flags (which encodeCustomTheme omits when stickerCss is empty)
    // so toggling Auto <-> Folded, Align faces, or face rotations updates immediately during live tab capture.
    const liveSurfaceKey = `${merged.stickerEdge ?? ''}|${merged.stickerAlign ? '1' : '0'}|${merged.stickerFaceRot ? merged.stickerFaceRot.join('') : ''}`;
    const key = `${encodeCustomTheme(merged)}#${liveSurfaceKey}`;
    if (key === this.#customKey) return;
    const metallicChanged = merged.metallic !== this.#custom.metallic;
    const paintChanged = merged.stickers !== this.#custom.stickers
      || merged.plastic !== this.#custom.plastic
      || merged.stickerEdge !== this.#custom.stickerEdge
      || merged.plasticEdge !== this.#custom.plasticEdge
      || metallicChanged;
    this.#custom = merged;
    this.#customKey = key;
    if (paintChanged) this.#customBuilt = buildCustomTheme(merged);
    if (this.#theme === 'custom') {
      if (metallicChanged) {
        this.#hideBevels();
        if (this.isPlated) this.#hideChamfers();
      }
      this.#syncCssPattern();
      this.#syncSurface();
    }
  }

  get htmlStickerScene(): HtmlStickerScene {
    const liveTab = this.#hasActiveStickerLiveTab;
    const html = this.#hasActiveStickerHtml ? this.#stickerHtml : null;
    const shader = this.#hasActiveStickerShader ? this.#stickerShader : null;
    if ((!liveTab && !html && !shader) || !this.#viewW || !this.#viewH) {
      return {
        html: null,
        shader: null,
        liveTab: false,
        inset: false,
        align: false,
        faceRot: null,
        originX: this.#viewW * 0.5,
        originY: this.#viewH * 0.5 + this.offsetY,
        viewW: this.#viewW,
        viewH: this.#viewH,
        draws: [],
        decals: [],
        occluders: [],
      };
    }
    const draws: HtmlStickerDraw[] = [];
    const decals: HtmlStickerDecalDraw[] = [];
    const occluders: HtmlOccluderHull[] = [];
    for (let oi = 0; oi < this.#order.length; oi++) {
      const p = this.#order[oi];
      const solid = this.#solid[p];
      if (solid <= 0.02) continue;
      const h = this.#htmlPieceHulls[p];
      if (h) occluders.push({ ...h, orderIndex: oi });
      const list = this.#htmlPieceDraws[p];
      for (let i = 0; i < list.length; i++) {
        draws.push({ ...list[i], orderIndex: oi, opacity: solid });
      }
      const dList = this.#htmlPieceDecals[p];
      for (let i = 0; i < dList.length; i++) {
        decals.push({ ...dList[i], orderIndex: oi, opacity: solid });
      }
    }
    return {
      html,
      shader,
      liveTab,
      inset: !liveTab && Boolean(this.#custom.stickerInset),
      align: Boolean(this.#custom.stickerAlign),
      faceRot: this.#custom.stickerFaceRot ?? null,
      originX: this.#viewW * 0.5,
      originY: this.#viewH * 0.5 + this.offsetY,
      viewW: this.#viewW,
      viewH: this.#viewH,
      draws,
      decals,
      occluders,
    };
  }

  get viewHeight(): number { return this.#viewH; }
  get middles(): readonly Vec3[] { return this.#middles; }
  get corners(): readonly (readonly Vec3[])[] { return this.#corners; }
  get shadowScene(): ShadowScene {
    const pieces = this.#puzzle.pieces.length;
    let opacity = pieces > 1 && this.#shadowBounds.active ? 1 : 0;
    if (opacity > 0 && !this.isPlated && this.#theme === 'custom' && !this.#hasActivePlasticCss) {
      const a = hexAlpha(this.#custom.plastic);
      opacity = a < 0.35 ? 0 : a;
    }
    return {
      meshId: this.#shadowMeshId,
      puzzle: this.#puzzle,
      focal: this.focal,
      viewW: this.#viewW,
      viewH: this.#viewH,
      offsetY: this.offsetY,
      transforms: this.#shadowTransforms,
      pieceCount: pieces,
      centerX: this.#shadowBounds.cx,
      centerY: this.#shadowBounds.cy,
      centerZ: this.#shadowBounds.cz,
      radius: this.#shadowBounds.r,
      opacity,
    };
  }

  resize(): void {
    const { width, height } = this.#svg.getBoundingClientRect();
    if (!width || !height) return;
    this.#viewW = width;
    this.#viewH = height;
    this.#size = Math.min(width * 1.25, height * 1.05);
    this.#applyViewBox();
    this.#setFocal();
  }

  // Exact perspective half-height (px) of the puzzle's bounding sphere at zoom=1, fitScale=1.
  baseReachPx(explode = 0): number {
    if (!this.#size) return 0;
    const r = Math.min(CAMERA - 2, this.#maxRadius + 0.14 + explode * 1.45);
    const baseFocal = this.#size * 1.52;
    return (r * baseFocal) / Math.sqrt(CAMERA * CAMERA - r * r);
  }

  // Shift SVG viewBox vertically and scale focal length to keep the cube unobstructed.
  // Returns true when either offset or focal length changed so canvas overlays
  // (HTML-in-Canvas, shaders, live tabs, metallic) stay pixel-locked during framing glides.
  setFraming(offsetY: number, fitScale: number): boolean {
    const nextY = Math.abs(offsetY) < 0.05 ? 0 : offsetY;
    const nextScale = clamp(Math.abs(fitScale - 1) < 0.0005 ? 1 : fitScale, 0.25, 1);
    const yChanged = Math.abs(nextY - this.offsetY) > 1e-4;
    const scaleChanged = Math.abs(nextScale - this.fitScale) > 1e-5;
    if (!yChanged && !scaleChanged) return false;
    this.offsetY = nextY;
    this.fitScale = nextScale;
    if (yChanged) this.#applyViewBox();
    if (scaleChanged) this.#setFocal();
    return true;
  }

  #applyViewBox(): void {
    if (!this.#viewW || !this.#viewH) return;
    this.#svg.setAttribute(
      'viewBox',
      `${-this.#viewW / 2} ${-this.#viewH / 2 - this.offsetY} ${this.#viewW} ${this.#viewH}`,
    );
  }

  setZoom(zoom: number): void {
    this.zoom = clamp(zoom, 0.5, 2.2);
    this.#setFocal();
  }

  #setFocal(): void {
    this.focal = this.#size * 1.52 * this.zoom * this.fitScale;
  }

  // View space (x right, y up, z towards the eye) → screen, relative to centre.
  project(p: Vec3): Vec2 {
    const s = this.focal / (CAMERA - p[2]);
    return [p[0] * s, -p[1] * s];
  }

  render({ view, axis, angles, explode, staged = undefined, offset = undefined, shadow = 1, floor = undefined }: Scene): void {
    const pieces = this.#puzzle.pieces;
    const toView = mat3.mul(view, this.#puzzle.frame);
    const layerRot = angles.map((a) => mat3.rotation(AXES[axis], a));
    const layerView = layerRot.map((r) => mat3.mul(toView, r));
    this.#last = { toView, layerView, axis, explode, staged: staged ?? null, offset: offset ?? null };

    // Staged pieces are each spread their own distance; order them as for the average of it.
    const apart = staged ? staged.reduce((sum, part) => sum + part.spread, 0) / staged.length : explode;
    const eye = mat3.apply(mat3.transpose(toView), EYE);
    const freeform = !!staged?.some((part) => part.world && part.shift);
    if (freeform) {
      this.#reorder(this.#freeformPaintOrder(pieces));
    } else {
      this.#reorder(this.#paintOrder(axis, layerRot, eye, apart));
    }

    // Project visible piece corners onto a horizontal floor plane so two clean
    // radial-gradient ellipses (wide ambient + proximity-weighted contact core)
    // track the puzzle's true footprint, tilt, and lowest mass with zero blur cost.
    const floorY = FLOOR_Y - apart * 0.7;
    const floorCos = floor ? Math.cos(floor.pitch) : 1;
    const floorSin = floor ? Math.sin(floor.pitch) : 0;
    const lightFloorY = floor ? (LIGHT[1] * floorCos + LIGHT[2] * floorSin) : LIGHT[1];
    const lightFloorZ = floor ? (-LIGHT[1] * floorSin + LIGHT[2] * floorCos) : LIGHT[2];
    const floorSlantX = (-LIGHT[0] / (lightFloorY || 1)) * 0.05;
    const floorSlantZ = (-lightFloorZ / (lightFloorY || 1)) * 0.05;
    const cx = offset?.[0] ?? 0, cz = offset?.[2] ?? 0;
    const shadowSamples: { x: number; y: number; h: number; w: number }[] = [];
    const shadowMorph = floor ? clamp(floor.morph ?? 0, 0, 1) : 0;
    const perPieceSamples: ({ pts: { x: number; y: number }[]; minH: number; solid: number } | null)[] | null =
      shadowMorph > 1e-3 ? new Array(pieces.length).fill(null) : null;
    let solidSum = 0;
    let minH = Infinity;

    const theme: Theme = this.#theme === 'custom' ? this.#customBuilt : THEMES[this.#theme];
    // Sitting together as they do in the mechanism, the pieces hide most of
    // each other's inner faces, and a painted finish leaves those out. A
    // plated one cannot: its pieces are not outlined, and it is the edges of
    // their inner faces that close the hairline seams between them.
    const beveledPlastic = !('mirror' in theme) && this.#usesBeveledPlastic();
    const covered = 'mirror' in theme || beveledPlastic || staged || offset || explode ? null : this.#covered.find(axis, angles, eye);
    this.#inked = this.#penned = 0;
    const drawnWith = `${this.#theme} ${this.#theme === 'custom' ? `${this.#customKey} ${this.#cssRevision}` : ''} ${this.focal} ${this.showLogos}`;
    if (drawnWith !== this.#drawnWith) {
      this.#drawnWith = drawnWith;
      this.#drawn.fill(null);
    }
    const shadowTransforms = this.#shadowTransforms;
    let sMinX = Infinity, sMaxX = -Infinity;
    let sMinY = Infinity, sMaxY = -Infinity;
    let sMinZ = Infinity, sMaxZ = -Infinity;
    pieces.forEach((piece, p) => {
      const { world, shift } = this.#placement(piece, p);
      // A piece is as solid as it is staged to be, and not drawn at all once
      // it comes so near the eye that it would be drawn inside out.
      const mid = add(mat3.apply(world, this.#middles[p]), shift);
      const near = mid[2] > CAMERA - 3;
      const solid = near ? 0 : staged?.[p]?.opacity ?? 1;
      const baseOff = p * 16;
      shadowTransforms[baseOff] = world[0];
      shadowTransforms[baseOff + 1] = world[1];
      shadowTransforms[baseOff + 2] = world[2];
      shadowTransforms[baseOff + 3] = shift[0];
      shadowTransforms[baseOff + 4] = world[3];
      shadowTransforms[baseOff + 5] = world[4];
      shadowTransforms[baseOff + 6] = world[5];
      shadowTransforms[baseOff + 7] = shift[1];
      shadowTransforms[baseOff + 8] = world[6];
      shadowTransforms[baseOff + 9] = world[7];
      shadowTransforms[baseOff + 10] = world[8];
      shadowTransforms[baseOff + 11] = shift[2];
      shadowTransforms[baseOff + 12] = solid;
      if (solid > 0.25) {
        const pr = this.#pieceRadii[p];
        if (mid[0] - pr < sMinX) sMinX = mid[0] - pr;
        if (mid[0] + pr > sMaxX) sMaxX = mid[0] + pr;
        if (mid[1] - pr < sMinY) sMinY = mid[1] - pr;
        if (mid[1] + pr > sMaxY) sMaxY = mid[1] + pr;
        if (mid[2] - pr < sMinZ) sMinZ = mid[2] - pr;
        if (mid[2] + pr > sMaxZ) sMaxZ = mid[2] + pr;
      }
      const noninteractive = Boolean(staged?.[p]?.noninteractive);
      if (noninteractive !== this.#noninteractive[p]) {
        this.#noninteractive[p] = noninteractive;
        this.#nodes[p].group.style.pointerEvents = noninteractive ? 'none' : '';
      }
      if (solid !== this.#solid[p]) {
        this.#solid[p] = solid;
        this.#nodes[p].group.style.opacity = solid === 1 ? '' : solid.toFixed(3);
        this.#nodes[p].group.style.display = solid === 0 ? 'none' : '';
      }
      if (solid === 0) {
        this.#drawn[p] = null;
        this.#htmlPieceDraws[p].length = 0;
        this.#htmlPieceDecals[p].length = 0;
        this.#htmlPieceHulls[p] = null;
        return;
      }
      if (solid > 0 && shadow > 1e-3) {
        solidSum += solid;
        const pPts = floor && perPieceSamples ? [] as { x: number; y: number }[] : null;
        const fy = floor ? floor.y : floorY;
        let pMinH = Infinity;
        for (const v of this.#corners[p]) {
          const q = add(mat3.apply(world, v), shift);
          // 1. Unified shadow always projects onto the default horizontal floor
          //    (`FLOOR_Y - apart * 0.7`, pitch = 0) so fading out on break and
          //    fading back in on repair has zero jump-cut when `floor` detaches.
          const h = Math.max(0, q[1] - floorY);
          if (h < minH) minH = h;
          const sx = cx + (q[0] + SHADOW_SLANT_X * h - cx) * solid;
          const sz = Math.min(cz + (q[2] + SHADOW_SLANT_Z * h - cz) * solid, CAMERA - 3);
          const [px, py] = this.project([sx, floorY, sz]);
          shadowSamples.push({ x: px, y: py, h, w: solid });

          // 2. Per-cubie shadows project onto the pitched studio floor so landed
          //    cubies cast flush h = 0 shadows right under their resting faces,
          //    then glide smoothly into the unified default shadow as `morph → 0`.
          if (pPts) {
            const qsy = q[1] * floorCos + q[2] * floorSin;
            const qsz = -q[1] * floorSin + q[2] * floorCos;
            const ph = Math.max(0, qsy - fy);
            if (ph < pMinH) pMinH = ph;
            const fsx = q[0] + floorSlantX * ph;
            const fsz = qsz + floorSlantZ * ph;
            const vy = fy * floorCos - fsz * floorSin;
            const vz = Math.min(fy * floorSin + fsz * floorCos, CAMERA - 3);
            const [ppx, ppy] = this.project([fsx, vy, vz]);
            pPts.push({ x: ppx, y: ppy });
          }
        }
        if (perPieceSamples && pPts && pPts.length >= 3) {
          perPieceSamples[p] = { pts: pPts, minH: pMinH, solid };
        }
      }
      // Nothing to draw if it is where it was, with the same faces out of sight.
      const left = covered ? covered[p] : 0;
      const drawn = this.#drawn[p];
      if (drawn && left === this.#left[p] && same(drawn.world, world) && same(drawn.shift, shift)) return;
      this.#drawn[p] = { world, shift };
      this.#left[p] = left;

      if (this.#hasActiveStickerOverlay) {
        this.#htmlPieceDraws[p].length = 0;
        this.#htmlPieceDecals[p].length = 0;
        const pts: Vec2[] = [];
        for (const v of this.#corners[p]) {
          pts.push(this.project(add(mat3.apply(world, v), shift)));
        }
        for (const face of piece.faces) {
          if (face.shell < 0) continue;
          if (beveledPlastic) {
            for (const v of face.bevelled.top) pts.push(this.project(add(mat3.apply(world, v), shift)));
          } else if (face.plate) {
            for (const v of face.plate.top) pts.push(this.project(add(mat3.apply(world, v), shift)));
          }
        }
        // For folded HTML stickers, capture the body-only hull (without raised stickers)
        // so back-peeking folded rims clip cleanly behind their own piece's plastic faces.
        let bodyPoly: Float32Array | undefined;
        if (this.#custom.stickerEdge === 'folded' && pts.length >= 3) {
          const bch = hull(pts);
          if (bch.length >= 3) {
            bodyPoly = new Float32Array(bch.length * 2);
            for (let i = 0; i < bch.length; i++) {
              bodyPoly[i * 2] = bch[i][0];
              bodyPoly[i * 2 + 1] = bch[i][1];
            }
          }
        }
        for (const face of piece.faces) {
          if (face.shell < 0 || !face.sticker) continue;
          const lift = beveledPlastic ? this.#puzzle.bevelLift : 0;
          for (const v of face.sticker.top) {
            const sv = lift ? add(v, scale(face.normal, lift)) : v;
            pts.push(this.project(add(mat3.apply(world, sv), shift)));
          }
        }
        const ch = pts.length >= 3 ? hull(pts) : [];
        if (ch.length >= 3) {
          const poly = new Float32Array(ch.length * 2);
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (let i = 0; i < ch.length; i++) {
            const hx = ch[i][0], hy = ch[i][1];
            poly[i * 2] = hx;
            poly[i * 2 + 1] = hy;
            if (hx < minX) minX = hx;
            if (hx > maxX) maxX = hx;
            if (hy < minY) minY = hy;
            if (hy > maxY) maxY = hy;
          }
          this.#htmlPieceHulls[p] = { minX, minY, maxX, maxY, poly, bodyPoly };
        } else {
          this.#htmlPieceHulls[p] = null;
        }
      } else if (this.#htmlPieceHulls[p] !== null || this.#htmlPieceDraws[p].length > 0 || this.#htmlPieceDecals[p].length > 0) {
        this.#htmlPieceDraws[p].length = 0;
        this.#htmlPieceDecals[p].length = 0;
        this.#htmlPieceHulls[p] = null;
      }

      piece.faces.forEach((face, f) => {
        const node = this.#nodes[p].faces[f];
        if (left >> f & 1) {
          this.#leaveOut(node);
          return;
        }
        // Is the surface that carries any printed mark in view?
        let marked: boolean;
        if ('mirror' in theme) {
          marked = this.#drawPlated(node, face, world, shift, theme.mirror);
          if (node.sticker) this.#hideTile(node.sticker);
        } else {
          marked = this.#drawPainted(node, face, world, shift, theme);
        }
        if (node.decal && face.decal) {
          const showDecal = marked && this.showLogos;
          if (showDecal !== node.decalShown) {
            node.decalShown = showDecal;
            node.decal.group.style.display = showDecal ? '' : 'none';
          }
          if (showDecal) {
            const lit = Math.max(0, dot(mat3.apply(world, face.normal), LIGHT));
            const decalLift = beveledPlastic && face.bevelled.bevels.length > 0 ? this.#puzzle.bevelLift : 0;
            const screen: Projector = decalLift !== 0
              ? (v) => this.project(add(mat3.apply(world, add(v, scale(face.normal, decalLift))), shift))
              : (v) => this.project(add(mat3.apply(world, v), shift));
            this.#layDecal(
              node.decal,
              face.decal,
              'mirror' in theme,
              world,
              lit,
              screen,
              this.#hasActiveStickerOverlay ? this.#htmlPieceDecals[p] : undefined,
            );
          }
        }
      });
    });

    this.#shadowBounds = sMinX <= sMaxX
      ? {
        cx: (sMinX + sMaxX) * 0.5,
        cy: (sMinY + sMaxY) * 0.5,
        cz: (sMinZ + sMaxZ) * 0.5,
        r: Math.max(0.5, Math.hypot(sMaxX - sMinX, sMaxY - sMinY, sMaxZ - sMinZ) * 0.5 + 0.08),
        active: true,
      }
      : { cx: 0, cy: 0, cz: 0, r: 2.6, active: false };

    this.#write();

    const meanSolid = solidSum / pieces.length;
    const shade = clamp(shadow * (0.45 + 0.55 * meanSolid) / (1 + apart * 0.65), 0, 1);
    const visible = shade > 1e-3 && shadowSamples.length >= 3;
    show(this.#shadow, visible);
    if (visible) {
      this.#updateShadow(shadowSamples, minH, apart, shade, shadowMorph, perPieceSamples);
    }
    this.onRender?.();
  }

  #ensurePieceShadows(): SVGEllipseElement[] {
    if (this.#pieceShadows) return this.#pieceShadows;
    const group = el('g', { class: 'piece-shadows' });
    const list = this.#puzzle.pieces.map(() => {
      const node = el('ellipse', { class: 'piece-shadow' });
      group.append(node);
      return node;
    });
    this.#shadow.append(group);
    this.#pieceShadowsGroup = group;
    this.#pieceShadows = list;
    return list;
  }

  #updateShadow(
    samples: readonly { x: number; y: number; h: number; w: number }[],
    minH: number,
    apart: number,
    shade: number,
    morph: number,
    perPiece: readonly ({ pts: readonly { x: number; y: number }[]; minH: number; solid: number } | null)[] | null,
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

    const unifiedWeight = 1 - morph;
    const showUnified = unifiedWeight > 1e-3;
    show(this.#ambient, showUnified);
    show(this.#contact, showUnified);
    if (showUnified) {
      this.#ambient.setAttribute('transform', `translate(${acx.toFixed(1)} ${acy.toFixed(1)}) rotate(${deg})`);
      this.#ambient.setAttribute('rx', arx.toFixed(1));
      this.#ambient.setAttribute('ry', ary.toFixed(1));
      const nextAmbientOp = morph <= 1e-3 ? '' : (0.24 * unifiedWeight).toFixed(3);
      if (nextAmbientOp !== this.#ambientOpacity) {
        this.#ambientOpacity = nextAmbientOp;
        this.#ambient.style.opacity = nextAmbientOp;
      }

      const nrx = clamp(Math.sqrt(nVarU / nwSum) * 2.2, unit * 0.9, arx * 0.85);
      const nry = clamp(Math.sqrt(nVarV / nwSum) * 2.0, unit * 0.24, ary * 0.82);
      this.#contact.setAttribute('transform', `translate(${nx.toFixed(1)} ${ny.toFixed(1)}) rotate(${deg})`);
      this.#contact.setAttribute('rx', nrx.toFixed(1));
      this.#contact.setAttribute('ry', nry.toFixed(1));

      // Closer mass deepens the contact core subtly; exploding softens it away.
      const nearFactor = clamp(Math.exp(-0.45 * minH) / (1 + apart * 1.4), 0, 1) * unifiedWeight;
      if (Math.abs(nearFactor - this.#contactShade) > 1e-3) {
        this.#contactShade = nearFactor;
        this.#contact.style.opacity = (0.22 * nearFactor).toFixed(3);
      }
    }

    // 3. Independent per-cubie shadows during break/repair: smoothly morph out
    //    of the unified circular cube shadow and back into it as pieces reassemble.
    const showPerPiece = morph > 1e-3 && perPiece !== null;
    if (showPerPiece) {
      const nodes = this.#ensurePieceShadows();
      if (!this.#pieceShadowsShown && this.#pieceShadowsGroup) {
        this.#pieceShadowsShown = true;
        show(this.#pieceShadowsGroup, true);
      }
      const posBlend = 1 - (1 - morph) ** 3;
      const seedRx = arx * 0.52;
      const seedRy = ary * 0.52;
      for (let p = 0; p < nodes.length; p++) {
        const node = nodes[p];
        const data = perPiece[p];
        if (!data) {
          show(node, false);
          continue;
        }
        show(node, true);
        const pts = data.pts;
        const count = pts.length;
        let pmx = 0, pmy = 0;
        for (let i = 0; i < count; i++) { pmx += pts[i].x; pmy += pts[i].y; }
        pmx /= count; pmy /= count;
        let pcxx = 0, pcyy = 0, pcxy = 0;
        for (let i = 0; i < count; i++) {
          const dx = pts[i].x - pmx, dy = pts[i].y - pmy;
          pcxx += dx * dx; pcyy += dy * dy; pcxy += dx * dy;
        }
        const pAng = 0.5 * Math.atan2(2 * pcxy, pcxx - pcyy);
        const pCos = Math.cos(pAng), pSin = Math.sin(pAng);
        let pMinU = Infinity, pMaxU = -Infinity, pMinV = Infinity, pMaxV = -Infinity;
        for (let i = 0; i < count; i++) {
          const dx = pts[i].x - pmx, dy = pts[i].y - pmy;
          const u = dx * pCos + dy * pSin;
          const v = -dx * pSin + dy * pCos;
          if (u < pMinU) pMinU = u;
          if (u > pMaxU) pMaxU = u;
          if (v < pMinV) pMinV = v;
          if (v > pMaxV) pMaxV = v;
        }
        const pMidU = (pMinU + pMaxU) * 0.5;
        const pMidV = (pMinV + pMaxV) * 0.5;
        const pcx = pmx + pMidU * pCos - pMidV * pSin;
        const pcy = pmy + pMidU * pSin + pMidV * pCos;
        // Closer to the floor = tighter, darker contact shadow; higher = softer penumbra.
        const h = data.minH;
        const penumbra = 1 + 0.16 * Math.min(h, 3.5);
        const prx = Math.max(unit * 0.24, (pMaxU - pMinU) * 0.62) * penumbra;
        const pry = Math.max(unit * 0.14, (pMaxV - pMinV) * 0.58) * penumbra;

        const cx = acx + (pcx - acx) * posBlend;
        const cy = acy + (pcy - acy) * posBlend;
        const rx = seedRx + (prx - seedRx) * posBlend;
        const ry = seedRy + (pry - seedRy) * posBlend;
        const pDeg = (pAng / DEG).toFixed(1);
        const pOp = (0.045 + 0.235 * Math.exp(-0.78 * h)) * morph * data.solid;

        node.setAttribute('transform', `translate(${cx.toFixed(1)} ${cy.toFixed(1)}) rotate(${pDeg})`);
        node.setAttribute('rx', rx.toFixed(1));
        node.setAttribute('ry', ry.toFixed(1));
        node.style.opacity = pOp.toFixed(3);
      }
    } else if (this.#pieceShadowsShown && this.#pieceShadowsGroup) {
      this.#pieceShadowsShown = false;
      show(this.#pieceShadowsGroup, false);
    }

    if (Math.abs(shade - this.#shade) > 1e-3) {
      this.#shade = shade;
      this.#shadow.style.opacity = shade >= 0.999 ? '' : shade.toFixed(3);
    }
  }

  #plasticBaseRgb(): readonly [number, number, number] {
    if (this.#theme === 'black') return [236, 235, 232];
    if (this.#theme === 'white') return [18, 20, 25];
    const p = hexToOklch(this.#custom.plastic);
    if (p.l < 0.36) {
      const [r, g, b] = oklchToRgb(Math.max(0.11, p.l * 0.72), p.c * 0.85, p.h);
      return [r, g, b];
    }
    return oklchToRgb(p.l, p.c, p.h);
  }

  // Physically-based dielectric glossy ABS plastic shading for a surface point with
  // 3D normal (nx, ny, nz), eye-to-point ray (rx, ry, rz), and groove occlusion `ao`.
  // Produces deep jet-black flat plastic with crisp pure-white specular ribbons that
  // physically grow, slide, and stretch across curved 3D bevels and rounded corners.
  #shadeGlossyPlastic(
    base: readonly [number, number, number],
    nx: number, ny: number, nz: number,
    rx: number, ry: number, rz: number,
    ao: number, isLight: boolean, into: Float64Array,
    flatCap = false,
  ): void {
    // View vector V = -r (pointing from surface toward camera).
    const vx = -rx, vy = -ry, vz = -rz;
    const rawNdv = nx * vx + ny * vy + nz * vz;
    const ndv = Math.max(0, rawNdv);
    const ndl = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
    const ndl2 = Math.max(0, nx * RIM_LIGHT[0] + ny * RIM_LIGHT[1] + nz * RIM_LIGHT[2]);

    // Back-face fade: normals turning edge-on or away from the camera (e.g. underside bevels
    // or steep 82° groove walls) drop smoothly to 0 specular instead of flaring to fresnel=1.
    const viewVis = flatCap ? 1 : smooth(0.05, 0.28, rawNdv);

    // Reflected ray R = r - 2*(r·N)*N for real 3D studio softbox reflections.
    const twice = 2 * (rx * nx + ry * ny + rz * nz);
    const rrx = rx - nx * twice;
    const rry = ry - ny * twice;
    const rrz = rz - nz * twice;

    // Single dominant overhead-left studio key softbox + overhead strip so rounded bevels
    // stay directionally lit (one side of each groove lit, opposite side deep dark — never
    // double-outlined on all 4 sides or glaring bright white along bottom underside edges).
    const keyBox = smooth(-0.88, -0.52, rrx) * (1 - smooth(0.10, 0.38, rrx))
      * smooth(0.16, 0.42, rry) * (1 - smooth(0.86, 0.98, rry))
      * (0.35 + 0.65 * smooth(-0.20, 0.30, rrz));
    const topStrip = smooth(0.60, 0.78, rry) * (1 - smooth(0.92, 0.995, rry))
      * smooth(-0.68, -0.32, rrx) * (1 - smooth(0.24, 0.56, rrx));

    // Tight GGX-like Blinn-Phong glossy lobes for crisp growing/stretching highlight cores.
    let hx1 = LIGHT[0] + vx, hy1 = LIGHT[1] + vy, hz1 = LIGHT[2] + vz;
    const inv1 = 1 / (Math.hypot(hx1, hy1, hz1) || 1);
    hx1 *= inv1; hy1 *= inv1; hz1 *= inv1;
    const ndh1 = Math.max(0, nx * hx1 + ny * hy1 + nz * hz1);

    let hx2 = RIM_LIGHT[0] + vx, hy2 = RIM_LIGHT[1] + vy, hz2 = RIM_LIGHT[2] + vz;
    const inv2 = 1 / (Math.hypot(hx2, hy2, hz2) || 1);
    hx2 *= inv2; hy2 *= inv2; hz2 *= inv2;
    const ndh2 = Math.max(0, nx * hx2 + ny * hy2 + nz * hz2);

    const omv = 1 - ndv;
    const omv2 = omv * omv;
    const fresnel = 0.045 + 0.955 * omv2 * omv2;
    const keyEnv = keyBox * 1.15 + topStrip * 0.68;

    const specAo = ao * ao;
    const envBoost = isLight ? 1.05 : 1.0;
    let spec: number;
    if (flatCap) {
      // Keep flat regular plate tops & recessed groove walls rich & velvety (zero gray washout).
      const flatFresnel = 0.014 + 0.22 * omv2 * omv2;
      const flatLobe = Math.pow(ndh1, 56) * 0.075 + Math.pow(ndh2, 48) * 0.035;
      spec = clamp(
        (flatFresnel * (0.06 + keyEnv * 0.25) + flatLobe) * specAo * (isLight ? 0.95 : 0.85),
        0,
        0.13,
      );
    } else {
      const keyMask = smooth(0.18, 0.56, ndl);
      const rimMask = smooth(0.60, 0.90, ndl2) * 0.45;
      const keySpec = (fresnel * (0.06 + keyEnv * 1.28)
        + Math.pow(ndh1, 72) * 1.20
        + Math.pow(ndh1, 20) * (0.28 + 0.35 * fresnel)) * keyMask;
      const rimSpec = Math.pow(ndh2, 68) * 0.72 * rimMask;
      spec = clamp(
        (keySpec + rimSpec) * specAo * viewVis * envBoost,
        0,
        0.92,
      );
    }

    // Diffuse ABS body lighting: pale/white plastics scatter high-albedo room bounce so
    // shaded white ABS stays crisp white, while dark/black ABS absorbs bounce and stays deep jet-black.
    const albedo = (base[0] * 0.2126 + base[1] * 0.7152 + base[2] * 0.0722) / 255;
    const amb = (isLight ? 0.34 : 0.16) + albedo * (isLight ? 0.38 : 0.44);
    const diff = (amb + (1 - amb) * (ndl * 0.88 + ndl2 * 0.16)) * (0.28 + 0.72 * ao);

    // Energy-conserving dielectric composite: diffuse body + pure neutral white clearcoat specular.
    const keepDiff = 1 - spec * (0.65 - 0.35 * albedo);
    const white = spec * 255;
    into[0] = clamp(base[0] * diff * keepDiff + white * (isLight ? 1.0 : 0.975), 0, 255);
    into[1] = clamp(base[1] * diff * keepDiff + white * (isLight ? 1.0 : 0.99), 0, 255);
    into[2] = clamp(base[2] * diff * keepDiff + white, 0, 255);
  }

  // Draw the molded rounded 3D ABS plastic body & curved bevel fillets for a painted face.
  // Uses the exact 3D curved normal sweep (`turns`) on every edge strip and corner arc so
  // specular highlights physically grow, slide, and stretch as the cube rotates.
  #drawBeveledPlastic(
    node: FaceNode, face: Face, world: Mat3, shift: Vec3,
    nx: number, ny: number, nz: number, shown: boolean, isLight: boolean,
  ): void {
    const m0 = world[0], m1 = world[1], m2 = world[2];
    const m3 = world[3], m4 = world[4], m5 = world[5];
    const m6 = world[6], m7 = world[7], m8 = world[8];
    const sx = shift[0], sy = shift[1], sz = shift[2];
    const focal = this.focal, at = this.#at, spot = this.#spot, tone = this.#tone;
    const base = this.#plasticBaseRgb();
    const { bevelled: { top, bevels } } = face;
    const plate = node.plate;

    // Flat plastic crown (`bevelled.top`) with subtle 3-stop perspective dielectric reflection
    // gradient so flat black plastic stays deep jet-black while corners connect seamlessly to bevels.
    if (plate) {
      this.#hideTileChamfer(plate);
      const mode = shown ? 'mirror' : 'mirror-hidden';
      if (mode !== plate.mode) {
        plate.mode = mode;
        show(plate.side, false);
        show(plate.under, false);
        show(plate.top, shown);
      }
      if (shown) {
        const reflection = plate.reflection ??= this.#reflection('mirror', MIRROR_STOPS);
        let low = 0, high = 0, lowVal = Infinity, highVal = -Infinity;
        this.#outline(plate.top, top.length);
        for (let i = 0, j = 0; i < top.length; i++, j += 3) {
          const v = top[i];
          const x = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
          const y = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
          const z = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
          at[j] = x; at[j + 1] = y; at[j + 2] = z;
          // Sort gradient axis along reflected key-light alignment so perspective specular sweeps cleanly.
          const depth = z - CAMERA;
          const far = 1 / (Math.hypot(x, y, depth) || 1);
          const dx = x * far, dy = y * far, dz = depth * far;
          const twice = 2 * (dx * nx + dy * ny + dz * nz);
          const rrx = dx - nx * twice, rry = dy - ny * twice, rrz = dz - nz * twice;
          const score = rrx * LIGHT[0] + rry * LIGHT[1] + rrz * LIGHT[2];
          if (score < lowVal) { lowVal = score; low = i; }
          if (score > highVal) { highVal = score; high = i; }
          const s = focal / (CAMERA - z);
          this.#point(x * s, -y * s);
        }
        const l = low * 3, h = high * 3;
        const sl = focal / (CAMERA - at[l + 2]), sh = focal / (CAMERA - at[h + 2]);
        run(reflection, at[l] * sl, -at[l + 1] * sl, at[h] * sh, -at[h + 1] * sh);

        const shadeAt = (stopIdx: number, px: number, py: number, pz: number): void => {
          const dz = pz - CAMERA;
          const inv = 1 / (Math.hypot(px, py, dz) || 1);
          this.#shadeGlossyPlastic(base, nx, ny, nz, px * inv, py * inv, dz * inv, 1, isLight, tone, true);
          tint(reflection, stopIdx, Math.round(tone[0]), Math.round(tone[1]), Math.round(tone[2]));
        };
        shadeAt(0, at[l], at[l + 1], at[l + 2]);
        shadeAt(1, (at[l] + at[h]) * 0.5, (at[l + 1] + at[h + 1]) * 0.5, (at[l + 2] + at[h + 2]) * 0.5);
        shadeAt(2, at[h], at[h + 1], at[h + 2]);
        if (reflection.fill !== plate.fill) {
          plate.fill = reflection.fill;
          plate.top.setAttribute('fill', reflection.fill);
        }
      }
    }

    // Rounded molded ABS plastic bevel strips & corner arcs: 5-stop curved 3D normal gradients.
    for (let k = 0; k < bevels.length; k++) {
      const bevel = bevels[k], bnode = node.bevels[k];
      const { quad, brow, foot, outward } = bevel;
      const slope = bevel.normal;
      const px = m0 * slope[0] + m1 * slope[1] + m2 * slope[2];
      const py = m3 * slope[0] + m4 * slope[1] + m5 * slope[2];
      const pz = m6 * slope[0] + m7 * slope[1] + m8 * slope[2];
      const q = quad[0];
      const fx = m0 * q[0] + m1 * q[1] + m2 * q[2] + sx;
      const fy = m3 * q[0] + m4 * q[1] + m5 * q[2] + sy;
      const fz = m6 * q[0] + m7 * q[1] + m8 * q[2] + sz;
      const visible = px * (0 - fx) + py * (0 - fy) + pz * (CAMERA - fz) > 1e-6;
      if (visible !== bnode.shown) {
        bnode.shown = visible;
        show(bnode.polygon, visible);
      }
      if (!visible) continue;

      const corners = quad.length;
      this.#outline(bnode.polygon, corners);
      for (let i = 0, j = 0; i < corners; i++, j += 2) {
        let x = fx, y = fy, z = fz;
        if (i) {
          const v = quad[i];
          x = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
          y = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
          z = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
        }
        const s = focal / (CAMERA - z);
        spot[j] = x * s;
        spot[j + 1] = -y * s;
        this.#point(spot[j], spot[j + 1]);
      }

      const b0 = (corners - 1) * 2, b1 = (corners - 2) * 2, f1 = corners === 4 ? 2 : 0;
      const bx = (spot[b0] + spot[b1]) / 2, by = (spot[b0 + 1] + spot[b1 + 1]) / 2;
      const hx = (spot[0] + spot[f1]) / 2, hy = (spot[1] + spot[f1 + 1]) / 2;
      const ax = spot[b1] - spot[b0], ay = spot[b1 + 1] - spot[b0 + 1], along = Math.hypot(ax, ay);
      let gx = hx - bx, gy = hy - by;
      if (along > 0.2) {
        const ux = -ay / along, uy = ax / along;
        const span = (hx - bx) * ux + (hy - by) * uy;
        gx = ux * span;
        gy = uy * span;
      }

      let rx = ((m0 * brow[0] + m1 * brow[1] + m2 * brow[2] + sx) + (m0 * foot[0] + m1 * foot[1] + m2 * foot[2] + sx)) * 0.5;
      let ry = ((m3 * brow[0] + m4 * brow[1] + m5 * brow[2] + sy) + (m3 * foot[0] + m4 * foot[1] + m5 * foot[2] + sy)) * 0.5;
      let rz = ((m6 * brow[0] + m7 * brow[1] + m8 * brow[2] + sz) + (m6 * foot[0] + m7 * foot[1] + m8 * foot[2] + sz)) * 0.5 - CAMERA;
      const far = 1 / (Math.hypot(rx, ry, rz) || 1);
      rx *= far; ry *= far; rz *= far;
      const ox = m0 * outward[0] + m1 * outward[1] + m2 * outward[2];
      const oy = m3 * outward[0] + m4 * outward[1] + m5 * outward[2];
      const oz = m6 * outward[0] + m7 * outward[1] + m8 * outward[2];
      const turns = bnode.turns;

      if (gx * gx + gy * gy < 4) {
        const c = turns[6], s = turns[7], ao = turns[8];
        this.#shadeGlossyPlastic(base, nx * c + ox * s, ny * c + oy * s, nz * c + oz * s, rx, ry, rz, ao, isLight, tone);
        const fill = rgb(Math.round(tone[0]), Math.round(tone[1]), Math.round(tone[2]));
        if (fill !== bnode.fill) {
          bnode.fill = fill;
          bnode.polygon.setAttribute('fill', fill);
        }
        continue;
      }

      const reflection = bnode.reflection ??= this.#reflection('bevel', FILLET_STOPS);
      run(reflection, bx, by, bx + gx, by + gy);
      for (let i = 0; i < FILLET_STOPS.length; i++) {
        const c = turns[i * 3], s = turns[i * 3 + 1], ao = turns[i * 3 + 2];
        this.#shadeGlossyPlastic(base, nx * c + ox * s, ny * c + oy * s, nz * c + oz * s, rx, ry, rz, ao, isLight, tone);
        tint(reflection, i, Math.round(tone[0]), Math.round(tone[1]), Math.round(tone[2]));
      }
      if (reflection.fill !== bnode.fill) {
        bnode.fill = reflection.fill;
        bnode.polygon.setAttribute('fill', reflection.fill);
      }
    }
  }

  #usesBeveledPlastic(): boolean {
    if (!this.#roundedBevels) return false;
    if (activeMetallicEnv === 'default') return false;
    if (this.#hasActivePlasticCss) return false;
    if (this.#theme === 'custom') {
      if (this.#custom.plasticEdge) return false;
      if (hexAlpha(this.#custom.plastic) < 0.995) return false;
    }
    return true;
  }

  #usesRegularPlateChamfer(): boolean {
    if (activeMetallicEnv === 'default') return false;
    if (this.#theme === 'custom' && !this.#hasActivePlasticCss && hexAlpha(this.#custom.plastic) < 0.45) {
      return false;
    }
    return true;
  }

  #usesStickerChamfer(): boolean {
    if (activeMetallicEnv === 'default') return false;
    if (this.#hasActiveStickerOverlay) return false;
    if (this.#theme === 'white') return false;
    if (this.#theme === 'black') return true;
    if (this.#hasActiveStickerCss || this.#hasActiveStickerInsetContour) return true;
    if (hexAlpha(this.#custom.stickers) < 0.45) return false;
    return hexToOklch(this.#custom.stickers).l < 0.72;
  }

  #usesStickerSheen(): boolean {
    if (activeMetallicEnv === 'default') return false;
    if (this.#hasActiveStickerOverlay) return false;
    if (this.#theme === 'white') return false;
    if (this.#hasActiveStickerCss || this.#hasActiveStickerInsetContour) return false;
    if (this.#theme === 'black') return true;
    if (hexAlpha(this.#custom.stickers) < 0.995) return false;
    return hexToOklch(this.#custom.stickers).l < 0.74;
  }

  // Paint a continuous, finite-distance 3D studio softbox clearcoat sheen across opaque dark
  // and colored vinyl stickers so specular reflections visibly glide, grow, and stretch across
  // adjacent stickers on the same cube face as the puzzle rotates (while unlit faces stay deep).
  #paintStickerSheen(
    node: TileNode, tile: Tile, world: Mat3, shift: Vec3,
    nx: number, ny: number, nz: number, lit: number, isLight: boolean,
  ): void {
    const top = tile.top;
    const len = top.length;
    if (len < 3) return;

    const m0 = world[0], m1 = world[1], m2 = world[2];
    const m3 = world[3], m4 = world[4], m5 = world[5];
    const m6 = world[6], m7 = world[7], m8 = world[8];
    const sx = shift[0], sy = shift[1], sz = shift[2];
    const spots = this.#spots;

    let baseR: number, baseG: number, baseB: number;
    let sheenGain: number, sheenCap: number, fresWeight: number;
    if (this.#theme === 'black') {
      const l = (isLight ? 0.18 : 0.165) + 0.075 * lit;
      [baseR, baseG, baseB] = oklchToRgb(l, 0.005 + 0.004 * lit, 264.5);
      sheenGain = isLight ? 0.90 : 1.0;
      sheenCap = 0.22;
      fresWeight = 0.75;
    } else {
      const s = hexToOklch(this.#custom.stickers);
      if (s.l < 0.38) {
        const low = Math.max(0.08, s.l - 0.055);
        const range = 0.085 + s.l * 0.13;
        const l = low + range * lit;
        [baseR, baseG, baseB] = oklchToRgb(l, chromaForLightness(s, l), s.h);
        sheenGain = isLight ? 0.85 : 0.95;
        sheenCap = 0.21;
        fresWeight = 0.70;
      } else {
        const low = Math.max(0.18, s.l - 0.17);
        const hi = Math.min(0.985, s.l + 0.11);
        const l = low + (hi - low) * (0.18 + 0.82 * lit);
        [baseR, baseG, baseB] = oklchToRgb(l, chromaForLightness(s, l), s.h);
        const darkT = smooth(0.74, 0.36, s.l);
        sheenGain = (0.30 + 0.35 * darkT) * (isLight ? 0.82 : 0.92);
        sheenCap = 0.13;
        fresWeight = 0.35;
      }
    }

    const evalSpec = (px: number, py: number, pz: number): number => {
      const vx = -px, vy = -py, vz = CAMERA - pz;
      const invV = 1 / (Math.hypot(vx, vy, vz) || 1);
      const ux = vx * invV, uy = vy * invV, uz = vz * invV;
      const ndv = Math.max(0, nx * ux + ny * uy + nz * uz);
      const omv = 1 - ndv;
      const omv2 = omv * omv;
      const fresnel = 0.03 + 0.97 * omv2 * omv2;

      // 1. Overhead ceiling softbox (-1.8, +5.8, -0.8): localized satin sweep on top faces.
      let l1x = -1.8 - px, l1y = 5.8 - py, l1z = -0.8 - pz;
      const inv1 = 1 / (Math.hypot(l1x, l1y, l1z) || 1);
      l1x *= inv1; l1y *= inv1; l1z *= inv1;
      const ndl1 = Math.max(0, nx * l1x + ny * l1y + nz * l1z);
      let h1x = l1x + ux, h1y = l1y + uy, h1z = l1z + uz;
      const ih1 = 1 / (Math.hypot(h1x, h1y, h1z) || 1);
      const ndh1 = Math.max(0, (nx * h1x + ny * h1y + nz * h1z) * ih1);

      // 2. Front-left key softbox (-3.8, +2.4, +4.4): tight moving glare on front-left faces.
      let l2x = -3.8 - px, l2y = 2.4 - py, l2z = 4.4 - pz;
      const inv2 = 1 / (Math.hypot(l2x, l2y, l2z) || 1);
      l2x *= inv2; l2y *= inv2; l2z *= inv2;
      const ndl2 = Math.max(0, nx * l2x + ny * l2y + nz * l2z);
      let h2x = l2x + ux, h2y = l2y + uy, h2z = l2z + uz;
      const ih2 = 1 / (Math.hypot(h2x, h2y, h2z) || 1);
      const ndh2 = Math.max(0, (nx * h2x + ny * h2y + nz * h2z) * ih2);

      // 3. Subtle right studio fill card (+5.2, +1.2, +3.6): quiet secondary sheen on right faces.
      let l3x = 5.2 - px, l3y = 1.2 - py, l3z = 3.6 - pz;
      const inv3 = 1 / (Math.hypot(l3x, l3y, l3z) || 1);
      l3x *= inv3; l3y *= inv3; l3z *= inv3;
      const ndl3 = Math.max(0, nx * l3x + ny * l3y + nz * l3z);
      let h3x = l3x + ux, h3y = l3y + uy, h3z = l3z + uz;
      const ih3 = 1 / (Math.hypot(h3x, h3y, h3z) || 1);
      const ndh3 = Math.max(0, (nx * h3x + ny * h3y + nz * h3z) * ih3);

      const s1 = (Math.pow(ndh1, 22) * 0.14 + Math.pow(ndh1, 64) * 0.11) * smooth(0.12, 0.42, ndl1);
      const s2 = (Math.pow(ndh2, 20) * 0.14 + Math.pow(ndh2, 58) * 0.11) * smooth(0.12, 0.42, ndl2);
      const s3 = (Math.pow(ndh3, 26) * 0.08 + Math.pow(ndh3, 68) * 0.06) * smooth(0.16, 0.46, ndl3);
      const fres = fresnel * (0.012 + 0.055 * Math.max(ndl1, ndl2, ndl3 * 0.5)) * fresWeight;
      const dom = Math.max(s1, s2, s3);
      const raw = (dom + (s1 + s2 + s3 - dom) * 0.30 + fres) * sheenGain;
      // Soft-shoulder roll-off so direct key angles keep a smooth moving gradient and stay unmistakably black.
      return sheenCap * (raw / (raw + sheenCap * 0.75));
    };

    let low = 0, high = 0;
    let lowVal = Infinity, highVal = -Infinity;
    let lowX = 0, lowY = 0, lowZ = 0;
    let highX = 0, highY = 0, highZ = 0;
    for (let i = 0; i < len; i++) {
      const v = top[i];
      const x = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
      const y = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
      const z = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
      const sp = evalSpec(x, y, z);
      if (sp < lowVal) {
        lowVal = sp; low = i;
        lowX = x; lowY = y; lowZ = z;
      }
      if (sp > highVal) {
        highVal = sp; high = i;
        highX = x; highY = y; highZ = z;
      }
    }
    if (high === low) {
      high = (low + (len >> 1)) % len;
      const v = top[high];
      highX = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
      highY = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
      highZ = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
      highVal = evalSpec(highX, highY, highZ);
    }

    const reflection = node.reflection ??= this.#reflection('mirror', MIRROR_STOPS);
    run(reflection, spots[low * 2], spots[low * 2 + 1], spots[high * 2], spots[high * 2 + 1]);

    const midSpec = evalSpec((lowX + highX) * 0.5, (lowY + highY) * 0.5, (lowZ + highZ) * 0.5);
    const writeStop = (idx: number, sp: number): void => {
      const keep = 1 - sp * 0.42;
      const r = Math.round(clamp(baseR * keep + sp * (isLight ? 252 : 244), 0, 255));
      const g = Math.round(clamp(baseG * keep + sp * (isLight ? 253 : 248), 0, 255));
      const b = Math.round(clamp(baseB * keep + sp * 255, 0, 255));
      tint(reflection, idx, r, g, b);
    };
    writeStop(0, lowVal);
    writeStop(1, midSpec);
    writeStop(2, highVal);

    if (reflection.fill !== node.fill) {
      node.fill = reflection.fill;
      node.top.setAttribute('fill', reflection.fill);
    }
  }

  // Lazily precompute the logical perimeter sides of a regular plastic plate (each straight edge
  // merged with half of its adjacent rounded corner arcs) so 5-stop 3D clearcoat chamfer highlights
  // flow seamlessly across rounded corners with zero seams on BOTH solid and custom body paint.
  #ensurePlateChamferGeom(node: TileNode, tile: Tile, face: Face): TileChamferGeom {
    if (node.chamferGeom) return node.chamferGeom;
    const edges = this.#ensureTileEdges(node, tile, face.normal);
    const c = edges.count;
    const top = tile.top;
    if (c < 3 || top.length < 3) {
      return (node.chamferGeom = { sides: [] });
    }

    // Smooth per-vertex outward normal (exact corner bisector at every corner midpoint!).
    const vCount = top.length;
    const vOx = new Float64Array(vCount);
    const vOy = new Float64Array(vCount);
    const vOz = new Float64Array(vCount);
    for (let k = 0; k < c; k++) {
      const a = edges.i0[k], b = edges.i1[k];
      const ox = edges.ox[k], oy = edges.oy[k], oz = edges.oz[k];
      vOx[a] += ox; vOy[a] += oy; vOz[a] += oz;
      vOx[b] += ox; vOy[b] += oy; vOz[b] += oz;
    }
    for (let i = 0; i < vCount; i++) {
      const len = Math.hypot(vOx[i], vOy[i], vOz[i]) || 1;
      vOx[i] /= len; vOy[i] /= len; vOz[i] /= len;
    }

    let runStart = 0;
    for (let k = 0; k < c; k++) {
      if (edges.sideOf[k] !== edges.sideOf[(k + c - 1) % c]) {
        runStart = k;
        break;
      }
    }

    const sides: TileChamferSide[] = [];
    let step = 0;
    while (step < c) {
      const k0 = (runStart + step) % c;
      const side = edges.sideOf[k0];
      let cnt = 1;
      let bestK = k0;
      let bestLen = edges.len[k0];
      while (step + cnt < c) {
        const kn = (runStart + step + cnt) % c;
        if (edges.sideOf[kn] !== side) break;
        if (edges.len[kn] > bestLen) {
          bestLen = edges.len[kn];
          bestK = kn;
        }
        cnt++;
      }

      const verts = new Int32Array(cnt + 1);
      for (let j = 0; j < cnt; j++) verts[j] = edges.i0[(runStart + step + j) % c];
      verts[cnt] = edges.i1[(runStart + step + cnt - 1) % c];

      const sIdx = verts[0];
      const eIdx = verts[cnt];
      const p0 = top[sIdx], p1 = top[eIdx];
      const oxM = edges.ox[bestK], oyM = edges.oy[bestK], ozM = edges.oz[bestK];
      const ox0 = vOx[sIdx], oy0 = vOy[sIdx], oz0 = vOz[sIdx];
      const ox4 = vOx[eIdx], oy4 = vOy[eIdx], oz4 = vOz[eIdx];

      // Subtle molded crown curvature along the straight side (0 -> 25% -> 50% -> 75% -> 100%)
      // so specular ribbons physically ignite at a corner, grow, slide, and stretch across the edge.
      let ox1 = oxM * 0.92 + ox0 * 0.30, oy1 = oyM * 0.92 + oy0 * 0.30, oz1 = ozM * 0.92 + oz0 * 0.30;
      const l1 = Math.hypot(ox1, oy1, oz1) || 1;
      ox1 /= l1; oy1 /= l1; oz1 /= l1;

      let ox3 = oxM * 0.92 + ox4 * 0.30, oy3 = oyM * 0.92 + oy4 * 0.30, oz3 = ozM * 0.92 + oz4 * 0.30;
      const l3 = Math.hypot(ox3, oy3, oz3) || 1;
      ox3 /= l3; oy3 /= l3; oz3 /= l3;

      const pts = new Float64Array(15);
      const outs = new Float64Array(15);
      const frac = [0, 0.25, 0.5, 0.75, 1];
      const oxs = [ox0, ox1, oxM, ox3, ox4];
      const oys = [oy0, oy1, oyM, oy3, oy4];
      const ozs = [oz0, oz1, ozM, oz3, oz4];
      for (let i = 0; i < 5; i++) {
        const t = frac[i];
        pts[i * 3] = p0[0] + (p1[0] - p0[0]) * t;
        pts[i * 3 + 1] = p0[1] + (p1[1] - p0[1]) * t;
        pts[i * 3 + 2] = p0[2] + (p1[2] - p0[2]) * t;
        outs[i * 3] = oxs[i];
        outs[i * 3 + 1] = oys[i];
        outs[i * 3 + 2] = ozs[i];
      }

      let cut = 1;
      for (const b of face.bevelled.bevels) {
        if (oxM * b.outward[0] + oyM * b.outward[1] + ozM * b.outward[2] > 0.90) {
          cut = b.cut;
          break;
        }
      }

      sides.push({ verts, pts, outs, cut });
      step += cnt;
    }

    return (node.chamferGeom = { sides });
  }

  #ensureTileChamferNode(node: TileNode, sideCount: number, isSticker: boolean): PlateChamferNode {
    if (node.chamfer) return node.chamfer;
    const prefix = isSticker ? 'st' : 'pl';
    const clipId = `${prefix}-ch-${node.pieceIndex}-${node.faceIndex}`;
    const clip = el('clipPath', { id: clipId });
    const clipPoly = el('polygon');
    clip.append(clipPoly);
    this.#gradients.append(clip);

    const group = el('g', {
      class: isSticker ? 'sticker-chamfer' : 'plate-chamfer',
      'clip-path': `url(#${clipId})`,
      'pointer-events': 'none',
    });
    const softGroup = el('g', {
      fill: 'none',
      'stroke-linecap': 'butt',
      'stroke-linejoin': 'round',
      'stroke-opacity': isSticker ? '0.28' : '0.30',
    });
    const coreGroup = el('g', {
      fill: 'none',
      'stroke-linecap': 'butt',
      'stroke-linejoin': 'round',
      'stroke-opacity': isSticker ? '0.76' : '0.78',
    });

    const sides: PlateChamferSideNode[] = [];
    for (let s = 0; s < sideCount; s++) {
      const gradId = `${prefix}-chg-${node.pieceIndex}-${node.faceIndex}-${s}`;
      const gradient = el('linearGradient', {
        id: gradId, gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: 0, y2: 0,
      });
      const stops = FILLET_STOPS.map((offset) => el('stop', { offset, 'stop-color': '#fff', 'stop-opacity': '0' }));
      gradient.append(...stops);
      this.#gradients.append(gradient);

      const fill = `url(#${gradId})`;
      const grad: ChamferGrad = {
        fill,
        stops: stops.map((st) => st.style),
        ends: [gradient.x1.baseVal, gradient.y1.baseVal, gradient.x2.baseVal, gradient.y2.baseVal],
        at: new Int32Array(4).fill(-(2 ** 31)),
        opacities: new Int32Array(5).fill(-1),
        tone: 0,
      };
      const soft = el('path', { stroke: fill });
      const core = el('path', { stroke: fill });
      softGroup.append(soft);
      coreGroup.append(core);
      sides.push({ grad, soft, core, shown: true });
    }

    group.append(softGroup, coreGroup);
    const anchor = node.tex ? node.tex.group : node.top;
    anchor.after(group);

    return (node.chamfer = { group, softGroup, coreGroup, clip, clipPoly, sides, shown: true, unitKey: -1 });
  }

  // Paint true 3D clearcoat specular bevel highlights (and sculpted shadow bevels on bright/painted
  // bodies) right along the clipped outer crease of a regular plastic plate OR raised dark/colored
  // vinyl sticker. Works cleanly over solid fills AND custom CSS/SVG patterns!
  #paintTileChamfer(
    node: TileNode, tile: Tile, face: Face, world: Mat3, shift: Vec3,
    nx: number, ny: number, nz: number, isLight: boolean, isSticker = false,
  ): void {
    const geom = this.#ensurePlateChamferGeom(node, tile, face);
    if (geom.sides.length === 0) {
      this.#hideTileChamfer(node);
      return;
    }

    const ch = this.#ensureTileChamferNode(node, geom.sides.length, isSticker);
    const anchor = node.tex ? node.tex.group : node.top;
    if (ch.group.previousSibling !== anchor) anchor.after(ch.group);
    if (!ch.shown) {
      ch.shown = true;
      show(ch.group, true);
    }

    // Scale bevel lip width proportionally with on-screen cubie scale so 3×3, 5×5, and zoom stay crisp.
    const unit = this.unit;
    const unitKey = Math.round(unit * 4);
    if (unitKey !== ch.unitKey) {
      ch.unitKey = unitKey;
      const softW = isSticker ? clamp(unit * 0.044, 1.8, 6.2) : clamp(unit * 0.062, 2.4, 8.8);
      const coreW = isSticker ? clamp(unit * 0.018, 0.9, 2.8) : clamp(unit * 0.024, 1.1, 3.6);
      ch.softGroup.setAttribute('stroke-width', softW.toFixed(2));
      ch.coreGroup.setAttribute('stroke-width', coreW.toFixed(2));
    }

    // Clip pixel-accurately to `tile.top` using the already-projected screen coords in `this.#spots`.
    const spots = this.#spots;
    const topLen = tile.top.length;
    this.#outline(ch.clipPoly, topLen);
    for (let i = 0, j = 0; i < topLen; i++, j += 2) {
      this.#point(spots[j], spots[j + 1]);
    }

    const m0 = world[0], m1 = world[1], m2 = world[2];
    const m3 = world[3], m4 = world[4], m5 = world[5];
    const m6 = world[6], m7 = world[7], m8 = world[8];
    const sx = shift[0], sy = shift[1], sz = shift[2];

    const base = this.#plasticBaseRgb();
    const albedo = (base[0] * 0.2126 + base[1] * 0.7152 + base[2] * 0.0722) / 255;
    const hasBodyPaint = !isSticker && this.#hasActivePlasticCss;
    const isLightPlastic = !isSticker && !hasBodyPaint && albedo > 0.65;
    const wantShadowBevel = !isSticker && (hasBodyPaint || albedo > 0.42);
    const specGain = isSticker
      ? (isLight ? 0.84 : 0.98)
      : hasBodyPaint
        ? (isLight ? 0.76 : 0.88)
        : (isLightPlastic ? (isLight ? 0.78 : 0.92) : (isLight ? 0.82 : 0.94));

    const specArr = this.#spot; // scratch float64[8]
    const ndlArr = this.#tone;
    const ndls = [0, 0, 0, 0, 0];

    for (let s = 0; s < geom.sides.length; s++) {
      const side = geom.sides[s];
      const snode = ch.sides[s];
      const verts = side.verts;
      const v0 = verts[0], vLast = verts[verts.length - 1];
      const x1 = spots[v0 * 2], y1 = spots[v0 * 2 + 1];
      const x2 = spots[vLast * 2], y2 = spots[vLast * 2 + 1];
      if ((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1) < 1.0) {
        if (snode.shown) {
          snode.shown = false;
          show(snode.soft, false);
          show(snode.core, false);
        }
        continue;
      }

      // Raised die-cut stickers sit proud above the plate (high exposure); recessed plate cut grooves
      // stay noticeably softer than 90° outer shell ridges.
      const ao = isSticker ? 0.90 : (side.cut > 0.5 ? 0.74 : 1.0);
      const specAo = ao * ao;
      let maxSpec = 0;
      let minNdl = 1;
      for (let i = 0, j = 0; i < 5; i++, j += 3) {
        const px = m0 * side.pts[j] + m1 * side.pts[j + 1] + m2 * side.pts[j + 2] + sx;
        const py = m3 * side.pts[j] + m4 * side.pts[j + 1] + m5 * side.pts[j + 2] + sy;
        const pz = m6 * side.pts[j] + m7 * side.pts[j + 1] + m8 * side.pts[j + 2] + sz;
        const ox = m0 * side.outs[j] + m1 * side.outs[j + 1] + m2 * side.outs[j + 2];
        const oy = m3 * side.outs[j] + m4 * side.outs[j + 1] + m5 * side.outs[j + 2];
        const oz = m6 * side.outs[j] + m7 * side.outs[j + 1] + m8 * side.outs[j + 2];

        // 60° chamfer crease normal between flat face normal N and outward edge normal O,
        // catching crisp single-sided studio highlights even on camera-facing faces.
        let bx = nx * 0.500 + ox * 0.866;
        let by = ny * 0.500 + oy * 0.866;
        let bz = nz * 0.500 + oz * 0.866;
        const blen = 1 / (Math.hypot(bx, by, bz) || 1);
        bx *= blen; by *= blen; bz *= blen;

        const dz = pz - CAMERA;
        const invR = 1 / (Math.hypot(px, py, dz) || 1);
        const rx = px * invR, ry = py * invR, rz = dz * invR;
        const vx = -rx, vy = -ry, vz = -rz;

        // Back-face cull chamfer normals turned edge-on or away from the camera so
        // bottom/underside silhouette edges NEVER flare bright white through the cube.
        const rawNdv = bx * vx + by * vy + bz * vz;
        const ndl = Math.max(0, bx * LIGHT[0] + by * LIGHT[1] + bz * LIGHT[2]);
        ndls[i] = ndl;
        if (ndl < minNdl) minNdl = ndl;
        if (rawNdv <= 0.06) {
          specArr[i] = 0;
          continue;
        }
        const viewVis = smooth(0.06, 0.30, rawNdv);
        const ndv = rawNdv;

        const twice = 2 * (rx * bx + ry * by + rz * bz);
        const rrx = rx - bx * twice;
        const rry = ry - by * twice;
        const rrz = rz - bz * twice;

        // Single dominant overhead-left studio key softbox so ONLY the light-facing side
        // of each groove/sticker catches a glossy highlight while the opposite wall stays dark.
        const keyBox = smooth(-0.88, -0.52, rrx) * (1 - smooth(0.10, 0.38, rrx))
          * smooth(0.18, 0.44, rry) * (1 - smooth(0.86, 0.98, rry))
          * (0.35 + 0.65 * smooth(-0.20, 0.30, rrz));
        const topStrip = smooth(0.62, 0.80, rry) * (1 - smooth(0.93, 0.995, rry))
          * smooth(-0.68, -0.32, rrx) * (1 - smooth(0.24, 0.56, rrx));

        let hx1 = LIGHT[0] + vx, hy1 = LIGHT[1] + vy, hz1 = LIGHT[2] + vz;
        const inv1 = 1 / (Math.hypot(hx1, hy1, hz1) || 1);
        hx1 *= inv1; hy1 *= inv1; hz1 *= inv1;
        const ndh1 = Math.max(0, bx * hx1 + by * hy1 + bz * hz1);

        let hx2 = RIM_LIGHT[0] + vx, hy2 = RIM_LIGHT[1] + vy, hz2 = RIM_LIGHT[2] + vz;
        const inv2 = 1 / (Math.hypot(hx2, hy2, hz2) || 1);
        hx2 *= inv2; hy2 *= inv2; hz2 *= inv2;
        const ndh2 = Math.max(0, bx * hx2 + by * hy2 + bz * hz2);
        const ndl2 = Math.max(0, bx * RIM_LIGHT[0] + by * RIM_LIGHT[1] + bz * RIM_LIGHT[2]);

        const omv = 1 - ndv;
        const fresnel = 0.05 + 0.95 * omv * omv * omv;

        const keyMask = smooth(0.20, 0.54, ndl);
        const rimMask = smooth(0.62, 0.90, ndl2) * (isSticker ? 0.24 : (side.cut > 0.5 ? 0.16 : 0.72));

        const keySpec = (fresnel * (0.08 + (keyBox * 1.18 + topStrip * 0.68))
          + Math.pow(ndh1, 38) * 1.18
          + Math.pow(ndh1, 14) * 0.38) * keyMask;
        const rimSpec = Math.pow(ndh2, 64) * 0.62 * rimMask;

        const rawSpec = (keySpec + rimSpec) * specAo * viewVis;
        const sp = clamp((rawSpec - 0.10) * specGain, 0, isSticker ? 0.74 : 0.84);
        specArr[i] = sp;
        if (sp > maxSpec) maxSpec = sp;
      }

      // On bright white plastic bodies, light-catching edges flash pure white specular against
      // studio-shaded white faces while shadow-turning edges carve crisp cool-slate bevels.
      const shThreshold = isLightPlastic ? 0.70 : 0.44;
      const useShadow = wantShadowBevel && (isLightPlastic
        ? (maxSpec < 0.20 && minNdl < shThreshold)
        : (maxSpec < 0.02 && minNdl < 0.42));
      if (maxSpec < 0.015 && !useShadow) {
        if (snode.shown) {
          snode.shown = false;
          show(snode.soft, false);
          show(snode.core, false);
        }
        continue;
      }

      if (!snode.shown) {
        snode.shown = true;
        show(snode.soft, true);
        show(snode.core, true);
      }

      const grad = snode.grad;
      const endsAt = [x1, y1, x2, y2];
      for (let e = 0; e < 4; e++) {
        const val = endsAt[e];
        const n = val < 0 ? -tenths(-val) : tenths(val);
        if (n !== grad.at[e]) {
          grad.at[e] = n;
          grad.ends[e].value = n / 10;
        }
      }

      const nextTone = useShadow ? 1 : 0;
      if (nextTone !== grad.tone) {
        grad.tone = nextTone;
        const color = nextTone === 1 ? '#06080e' : '#fff';
        for (let i = 0; i < 5; i++) grad.stops[i].stopColor = color;
      }

      const shScale = isLightPlastic
        ? (side.cut > 0.5 ? 0.64 : 0.52) * (isLight ? 0.86 : 1.0)
        : (side.cut > 0.5 ? 0.56 : 0.38) * (isLight ? 0.82 : 1.0);
      const shCap = isLightPlastic ? 0.42 : 0.28;
      for (let i = 0; i < 5; i++) {
        const op = useShadow
          ? clamp((shThreshold - ndls[i]) * shScale, 0, shCap)
          : specArr[i];
        const q = Math.round(op * 255);
        if (q !== grad.opacities[i]) {
          grad.opacities[i] = q;
          grad.stops[i].stopOpacity = q === 0 ? '0' : (q / 255).toFixed(3);
        }
      }

      // Build exact screen polyline path tracing this side & its adjacent corner half-arcs.
      let d = `M${x1.toFixed(1)} ${y1.toFixed(1)}`;
      for (let j = 1; j < verts.length; j++) {
        const vi = verts[j] * 2;
        d += `L${spots[vi].toFixed(1)} ${spots[vi + 1].toFixed(1)}`;
      }
      snode.soft.setAttribute('d', d);
      snode.core.setAttribute('d', d);
    }
    void ndlArr;
  }

  // Darken or brighten a CSS fill color toward studio white for 3D dielectric clearcoat
  // specular when the HTML-in-Canvas shader pipeline is active.
  #mixClearcoat(fill: string, specPct: number, darkScale = 1): string {
    if (!fill || fill === 'none') return fill;
    let out = fill;
    if (darkScale < 0.995) {
      const keep = Math.round(clamp(darkScale, 0.15, 1) * 100);
      out = `color-mix(in srgb, ${out} ${keep}%, #06070a)`;
    }
    if (specPct > 0.5) {
      const pct = Math.min(82, Math.round(specPct));
      out = `color-mix(in srgb, ${out}, #fff ${pct}%)`;
    }
    return out;
  }

  // A painted face: the face itself, which only shows down in the grooves
  // around its plate, then the plastic plate (or true 3D rounded molded ABS bevels
  // when the HTML-in-Canvas shader pipeline is active), then the sticker on that.
  // Returns whether the sticker, which carries any printed mark, is in view.
  #drawPainted(node: FaceNode, face: Face, world: Mat3, shift: Vec3, theme: Painted): boolean {
    const m0 = world[0], m1 = world[1], m2 = world[2];
    const m3 = world[3], m4 = world[4], m5 = world[5];
    const m6 = world[6], m7 = world[7], m8 = world[8];
    const sx = shift[0], sy = shift[1], sz = shift[2];
    const { normal, verts } = face;
    const nx = m0 * normal[0] + m1 * normal[1] + m2 * normal[2];
    const ny = m3 * normal[0] + m4 * normal[1] + m5 * normal[2];
    const nz = m6 * normal[0] + m7 * normal[1] + m8 * normal[2];

    const first = verts[0];
    const ex = 0 - (m0 * first[0] + m1 * first[1] + m2 * first[2] + sx);
    const ey = 0 - (m3 * first[0] + m4 * first[1] + m5 * first[2] + sy);
    const ez = CAMERA - (m6 * first[0] + m7 * first[1] + m8 * first[2] + sz);
    const away = 1 / (Math.hypot(ex, ey, ez) || 1);
    const vx = ex * away, vy = ey * away, vz = ez * away;
    const facing = nx * vx + ny * vy + nz * vz;
    const rawLit = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);

    const env = activeMetallicEnv;
    const isLight = env === 'light';
    const beveled = this.#usesBeveledPlastic() && face.bevelled.bevels.length > 0;
    // Keep regular-body faces at their full readable OKLCH directional contrast (so scrambled
    // non-stickered cut faces & angled black planes stay distinct shades of charcoal/slate).
    const lit = env === 'default' || !beveled
      ? rawLit
      : isLight
        ? 0.18 + 0.82 * Math.pow(rawLit, 1.12)
        : Math.pow(rawLit, 1.32);

    const grooveDark = env === 'default'
      ? 1
      : beveled
        ? (isLight ? 0.45 : 0.28)
        : face.shell < 0
          ? (isLight ? 0.82 : 0.72)
          : (isLight ? 0.62 : 0.46);
    const stickerEdgeDark = env === 'default' ? 1 : (isLight ? 0.86 : 0.80);

    const shown = facing > 1e-6;
    if (shown !== node.shown) {
      node.shown = shown;
      node.body.style.display = shown ? '' : 'none';
    }
    if (shown) {
      const focal = this.focal;
      this.#outline(node.body, verts.length);
      for (let i = 0; i < verts.length; i++) {
        const v = verts[i];
        const s = focal / (CAMERA - (m6 * v[0] + m7 * v[1] + m8 * v[2] + sz));
        this.#point((m0 * v[0] + m1 * v[1] + m2 * v[2] + sx) * s, -(m3 * v[0] + m4 * v[1] + m5 * v[2] + sy) * s);
      }
      const groove = this.#mixClearcoat(theme.groove(lit), 0, grooveDark);
      if (groove !== node.fill) this.#paintBody(node, groove, beveled ? 'none' : groove);
    }

    if (beveled) {
      this.#drawBeveledPlastic(node, face, world, shift, nx, ny, nz, shown, isLight);
    } else if (node.plate && face.plate) {
      for (let k = 0; k < node.bevels.length; k++) {
        const bnode = node.bevels[k];
        if (bnode.shown) {
          bnode.shown = false;
          show(bnode.polygon, false);
        }
      }
      const pRot = face.shell >= 0 ? (this.#custom.plasticFaceRot?.[face.shell] ?? 0) : 0;
      const isLightPlastic = env !== 'default' && !this.#hasActivePlasticCss
        && (this.#theme === 'black' || (this.#theme === 'custom' && hexAlpha(this.#custom.plastic) >= 0.995 && hexToOklch(this.#custom.plastic).l >= 0.80));
      const plateShades = env === 'default'
        ? theme.plastic
        : isLightPlastic
          ? {
            top: (l: number) => {
              const floor = isLight ? 0.80 : 0.72;
              return this.#mixClearcoat(theme.plastic.top(l), 0, floor + (1 - floor) * Math.pow(l, 0.82));
            },
            edge: (l: number) => {
              const floor = isLight ? 0.72 : 0.60;
              return this.#mixClearcoat(theme.plastic.edge(l), 0, floor + (0.92 - floor) * Math.pow(l, 0.85));
            },
          }
          : {
            top: theme.plastic.top,
            edge: (l: number) => this.#mixClearcoat(theme.plastic.edge(l), 0, isLight ? 0.86 : 0.74),
          };
      const plateMode = this.#drawTile(
        node.plate, face.plate, face.normal, face.shell < 0, facing, lit, plateShades, world, shift,
        this.#hasActivePlasticCss ? this.#plasticSlot : null,
        Boolean(this.#custom.plasticAlign),
        pRot,
        false,
        false,
        this.#theme === 'custom' ? (this.#custom.plasticEdge ?? null) : null,
      );
      // On regular-body outer plates when the shader is active (roundedBevels off), keep
      // the distinct directional OKLCH face shading on `plate.top` and layer true 3D
      // growing/stretching clearcoat chamfer highlights along the clipped outer perimeter.
      if (plateMode === 'front' && face.shell >= 0 && this.#usesRegularPlateChamfer()) {
        this.#paintTileChamfer(node.plate, face.plate, face, world, shift, nx, ny, nz, isLight, false);
      } else {
        this.#hideTileChamfer(node.plate);
      }
    }

    const stickerInsetContour = this.#hasActiveStickerInsetContour;
    const stickerInsetLocal = Boolean(this.#custom.stickerInset) && !stickerInsetContour && this.#hasActiveStickerCss;
    const sRot = face.shell >= 0 ? (this.#custom.stickerFaceRot?.[face.shell] ?? 0) : 0;
    // Lift the sticker flush onto the rounded bevel crown when true 3D plastic bevels are drawn.
    const lift = beveled ? this.#puzzle.bevelLift : 0;
    const stickerShift: Vec3 = lift !== 0
      ? [sx + nx * lift, sy + ny * lift, sz + nz * lift]
      : shift;
    const isDarkSticker = this.#theme === 'black'
      || (this.#theme === 'custom' && hexToOklch(this.#custom.stickers).l < 0.36);
    const stickerOnLightPlastic = this.#theme === 'black'
      || (this.#theme === 'custom' && hexToOklch(this.#custom.plastic).l >= 0.80);
    const useStickerSheen = this.#usesStickerSheen();
    const stickerShades = env === 'default'
      ? theme.stickers
      : {
        top: theme.stickers.top,
        edge: (l: number) => this.#mixClearcoat(
          theme.stickers.edge(l),
          isDarkSticker && !stickerOnLightPlastic ? 10 : 0,
          isDarkSticker && stickerOnLightPlastic ? (isLight ? 0.74 : 0.64) : (isDarkSticker ? 0.9 : stickerEdgeDark),
        ),
      };
    const htmlFolded = this.#hasActiveStickerOverlay
      && this.#theme === 'custom'
      && this.#custom.stickerEdge === 'folded';
    const stickerMode: TileMode = node.sticker && face.sticker
      ? this.#drawTile(
        node.sticker, face.sticker, face.normal, false, facing, lit, stickerShades, world, stickerShift,
        this.#hasActiveStickerCss ? this.#stickerSlot : null,
        Boolean(this.#custom.stickerAlign),
        sRot,
        stickerInsetContour,
        stickerInsetLocal,
        this.#theme === 'custom' ? (this.#custom.stickerEdge ?? null) : null,
        useStickerSheen,
        htmlFolded,
      )
      : 'hidden';
    const stickerShown = stickerMode === 'front';
    if ((stickerShown || (stickerMode === 'back' && htmlFolded)) && node.sticker && face.sticker && this.#hasActiveStickerOverlay && face.shell >= 0) {
      const fitToSticker = this.#hasActiveStickerLiveTab
        ? this.#liveTabFit === 'sticker'
        : this.#htmlStickerFit === 'sticker';
      const htmlFrame = this.#custom.stickerInset && !this.#hasActiveStickerLiveTab && node.sticker.localFrame
        ? node.sticker.localFrame
        : this.#tileFrame(node.sticker, Boolean(this.#custom.stickerAlign), sRot, fitToSticker);
      if (htmlFrame) {
        const { origin, across, down, u0, v0, pxPerCubie } = htmlFrame;
        const tileEdges = htmlFolded ? this.#ensureTileEdges(node.sticker, face.sticker, face.normal) : null;
        const halfTex = STICKER_TEX_SIZE * 0.5;
        let foldScale = 1;
        if (htmlFolded && tileEdges && tileEdges.height > 1e-6) {
          const foldPx = tileEdges.height * pxPerCubie;
          const marginPx = this.#custom.stickerInset ? foldPx + 3 : foldPx + 2.5;
          foldScale = (halfTex + marginPx) / halfTex;
        }

        let uvA = 0, uvB = 0, uvC = 0, uvD = 0, uvE = 0, uvF = 0;
        if (stickerShown) {
          const ox = origin[0], oy = origin[1], oz = origin[2];
          const topVerts = face.sticker.top;
          const topLen = topVerts.length;
          const spots = this.#spots;
          let rawA = 0, rawB = 0, rawC = 0, rawD = 0, rawE = 0, rawF = 0;
          let fitted = false;

          // Fit the 2D affine UV transform via least-squares directly to the projected
          // sticker polygon vertices so perspective error is balanced evenly instead of
          // drifting past [0..240] along the near edge of outer stickers.
          if (topLen >= 3) {
            let sumU = 0, sumV = 0, sumX = 0, sumY = 0;
            for (let i = 0, j = 0; i < topLen; i++, j += 2) {
              const tv = topVerts[i];
              const rx = tv[0] - ox, ry = tv[1] - oy, rz = tv[2] - oz;
              sumU += (rx * across[0] + ry * across[1] + rz * across[2]) * pxPerCubie;
              sumV += (rx * down[0] + ry * down[1] + rz * down[2]) * pxPerCubie;
              sumX += spots[j];
              sumY += spots[j + 1];
            }
            const invN = 1 / topLen;
            const meanU = sumU * invN, meanV = sumV * invN;
            const meanX = sumX * invN, meanY = sumY * invN;
            let suu = 0, suv = 0, svv = 0, sux = 0, svx = 0, suy = 0, svy = 0;
            for (let i = 0, j = 0; i < topLen; i++, j += 2) {
              const tv = topVerts[i];
              const rx = tv[0] - ox, ry = tv[1] - oy, rz = tv[2] - oz;
              const du = (rx * across[0] + ry * across[1] + rz * across[2]) * pxPerCubie - meanU;
              const dv = (rx * down[0] + ry * down[1] + rz * down[2]) * pxPerCubie - meanV;
              const dx = spots[j] - meanX;
              const dy = spots[j + 1] - meanY;
              suu += du * du;
              suv += du * dv;
              svv += dv * dv;
              sux += du * dx;
              svx += dv * dx;
              suy += du * dy;
              svy += dv * dy;
            }
            const det = suu * svv - suv * suv;
            if (det > 1e-4) {
              const invDet = 1 / det;
              rawA = (svv * sux - suv * svx) * invDet;
              rawC = (-suv * sux + suu * svx) * invDet;
              rawB = (svv * suy - suv * svy) * invDet;
              rawD = (-suv * suy + suu * svy) * invDet;
              const cu = u0 + meanU, cv = v0 + meanV;
              rawE = meanX - cu * rawA - cv * rawC;
              rawF = meanY - cu * rawB - cv * rawD;
              fitted = true;
            }
          }

          if (!fitted) {
            const step = 0.25;
            const pxPerStep = step * pxPerCubie;
            const fsx = stickerShift[0], fsy = stickerShift[1], fsz = stickerShift[2];
            const focal = this.focal;
            const os = focal / (CAMERA - (m6 * ox + m7 * oy + m8 * oz + fsz));
            const opx = (m0 * ox + m1 * oy + m2 * oz + fsx) * os;
            const opy = -(m3 * ox + m4 * oy + m5 * oz + fsy) * os;

            const ax3 = ox + across[0] * step, ay3 = oy + across[1] * step, az3 = oz + across[2] * step;
            const as = focal / (CAMERA - (m6 * ax3 + m7 * ay3 + m8 * az3 + fsz));
            const apx = (m0 * ax3 + m1 * ay3 + m2 * az3 + fsx) * as;
            const apy = -(m3 * ax3 + m4 * ay3 + m5 * az3 + fsy) * as;

            const dx3 = ox + down[0] * step, dy3 = oy + down[1] * step, dz3 = oz + down[2] * step;
            const ds = focal / (CAMERA - (m6 * dx3 + m7 * dy3 + m8 * dz3 + fsz));
            const dpx = (m0 * dx3 + m1 * dy3 + m2 * dz3 + fsx) * ds;
            const dpy = -(m3 * dx3 + m4 * dy3 + m5 * dz3 + fsy) * ds;

            rawA = (apx - opx) / pxPerStep;
            rawB = (apy - opy) / pxPerStep;
            rawC = (dpx - opx) / pxPerStep;
            rawD = (dpy - opy) / pxPerStep;
            rawE = opx - u0 * rawA - v0 * rawC;
            rawF = opy - u0 * rawB - v0 * rawD;
          }

          if (foldScale !== 1) {
            const oneMinusS = 1 - foldScale;
            uvA = rawA * foldScale;
            uvB = rawB * foldScale;
            uvC = rawC * foldScale;
            uvD = rawD * foldScale;
            uvE = rawE + (rawA * halfTex + rawC * halfTex) * oneMinusS;
            uvF = rawF + (rawB * halfTex + rawD * halfTex) * oneMinusS;
          } else {
            uvA = rawA;
            uvB = rawB;
            uvC = rawC;
            uvD = rawD;
            uvE = rawE;
            uvF = rawF;
          }
        }

        const walls = htmlFolded && tileEdges && tileEdges.height > 1e-6
          ? this.#buildHtmlFoldedWalls(
            tileEdges, face.sticker, stickerMode, facing, htmlFrame, foldScale,
            uvA, uvB, uvC, uvD, uvE, uvF, world, stickerShift,
          )
          : undefined;

        if (stickerShown) {
          const topLen = face.sticker.top.length;
          const spots = this.#spots;
          const poly = new Float32Array(topLen * 2);
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (let i = 0, j = 0; i < topLen; i++, j += 2) {
            const px = spots[j], py = spots[j + 1];
            poly[j] = px;
            poly[j + 1] = py;
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
          }
          const pIdx = node.sticker.pieceIndex;
          const pieceView = mat3.mul(world, this.#toUprightLocal[pIdx]);
          this.#htmlPieceDraws[pIdx].push({
            pieceIndex: pIdx,
            faceIndex: node.sticker.faceIndex,
            shell: face.shell,
            nx,
            ny,
            nz,
            poly,
            minX,
            minY,
            maxX,
            maxY,
            a: uvA,
            b: uvB,
            c: uvC,
            d: uvD,
            e: uvE,
            f: uvF,
            lit,
            pieceView,
            walls: walls && walls.length > 0 ? walls : undefined,
          });
        } else if (walls && walls.length > 0) {
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (let i = 0; i < walls.length; i++) {
            const w = walls[i];
            if (w.minX < minX) minX = w.minX;
            if (w.maxX > maxX) maxX = w.maxX;
            if (w.minY < minY) minY = w.minY;
            if (w.maxY > maxY) maxY = w.maxY;
          }
          const pIdx = node.sticker.pieceIndex;
          const pieceView = mat3.mul(world, this.#toUprightLocal[pIdx]);
          this.#htmlPieceDraws[pIdx].push({
            pieceIndex: pIdx,
            faceIndex: node.sticker.faceIndex,
            shell: face.shell,
            nx,
            ny,
            nz,
            isBack: true,
            poly: EMPTY_POLY,
            minX,
            minY,
            maxX,
            maxY,
            a: 0,
            b: 0,
            c: 0,
            d: 0,
            e: 0,
            f: 0,
            lit,
            pieceView,
            walls,
          });
        }
      }
    }
    if (stickerShown && node.sticker && face.sticker && useStickerSheen) {
      this.#paintStickerSheen(node.sticker, face.sticker, world, stickerShift, nx, ny, nz, lit, isLight);
    }
    if (stickerShown && node.sticker && face.sticker && this.#usesStickerChamfer()) {
      this.#paintTileChamfer(node.sticker, face.sticker, face, world, stickerShift, nx, ny, nz, isLight, true);
    } else if (node.sticker) {
      this.#hideTileChamfer(node.sticker);
    }
    return stickerShown;
  }

  // Build true 3D folded sidewalls for a live HTML sticker using the projected
  // top/base vertices already populated in `this.#spots` by `#drawTile`.
  #buildHtmlFoldedWalls(
    tileEdges: TileEdgeGeom,
    tile: Tile,
    mode: TileMode,
    facing: number,
    frame: StickerFrame,
    foldScale: number,
    uvA: number,
    uvB: number,
    uvC: number,
    uvD: number,
    uvE: number,
    uvF: number,
    world: Mat3,
    shift: Vec3,
  ): HtmlStickerWall[] {
    const walls: HtmlStickerWall[] = [];
    const c = tileEdges.count;
    if (c <= 0) return walls;
    const vis = this.#wallVis;
    const {
      i0: ei0, i1: ei1, len: elen, sideOf,
      ox: eoxArr, oy: eoyArr, oz: eozArr,
      mx: emxArr, my: emyArr, mz: emzArr,
    } = tileEdges;
    const m0 = world[0], m1 = world[1], m2 = world[2];
    const m3 = world[3], m4 = world[4], m5 = world[5];
    const m6 = world[6], m7 = world[7], m8 = world[8];
    const sx = shift[0], sy = shift[1], sz = shift[2];
    const spots = this.#spots;
    const top = tile.top;
    const topLen = top.length;

    let anyVis = false;
    for (let k = 0; k < c; k++) {
      const lox = eoxArr[k], loy = eoyArr[k], loz = eozArr[k];
      const wox = m0 * lox + m1 * loy + m2 * loz;
      const woy = m3 * lox + m4 * loy + m5 * loz;
      const woz = m6 * lox + m7 * loy + m8 * loz;
      const lmx = emxArr[k], lmy = emyArr[k], lmz = emzArr[k];
      const vx = m0 * lmx + m1 * lmy + m2 * lmz + sx;
      const vy = m3 * lmx + m4 * lmy + m5 * lmz + sy;
      const vz = m6 * lmx + m7 * lmy + m8 * lmz + sz;
      const v = (wox * -vx + woy * -vy + woz * (CAMERA - vz)) > 1e-5 ? 1 : 0;
      vis[k] = v;
      if (v) anyVis = true;
    }
    if (!anyVis) return walls;

    const grpStart = this.#grpStart;
    const grpCount = this.#grpCount;
    const grpAnchor = this.#grpAnchor;
    let numGroups = 0;
    let runStart = -1;
    for (let k = 0; k < c; k++) {
      if (vis[k] && !vis[(k + c - 1) % c]) {
        runStart = k;
        break;
      }
    }
    if (runStart < 0) {
      runStart = 0;
      for (let k = 0; k < c; k++) {
        if (sideOf[k] !== sideOf[(k + c - 1) % c]) {
          runStart = k;
          break;
        }
      }
    }
    let step = 0;
    while (step < c && numGroups < 32) {
      const k0 = (runStart + step) % c;
      if (!vis[k0]) {
        step++;
        continue;
      }
      const side = sideOf[k0];
      let cnt = 1;
      let bestK = k0;
      let bestLen = elen[k0];
      let prevK = k0;
      while (step + cnt < c) {
        const kn = (runStart + step + cnt) % c;
        if (!vis[kn] || sideOf[kn] !== side || ei1[prevK] !== ei0[kn]) break;
        if (elen[kn] > bestLen) {
          bestLen = elen[kn];
          bestK = kn;
        }
        prevK = kn;
        cnt++;
      }
      grpStart[numGroups] = k0;
      grpCount[numGroups] = cnt;
      grpAnchor[numGroups] = bestK;
      numGroups++;
      step += cnt;
    }

    const { origin, across, down, u0, v0, pxPerCubie } = frame;
    const foldCenter = STICKER_TEX_SIZE * 0.5;
    const invScale = 1 / foldScale;
    const uvDet = uvA * uvD - uvB * uvC;
    const useCreaseSnap = mode === 'front' && facing > 0.05 && Math.abs(uvDet) > 1e-4;
    const invUvDet = useCreaseSnap ? 1 / uvDet : 0;
    const foldFactor = tileEdges.height * pxPerCubie * invScale;
    const ux = across[0], uy = across[1], uz = across[2];
    const dxAxis = down[0], dyAxis = down[1], dzAxis = down[2];
    const orx = origin[0], ory = origin[1], orz = origin[2];

    for (let g = 0; g < numGroups; g++) {
      const gStart = grpStart[g];
      const gCount = grpCount[g];
      const anchor = grpAnchor[g];
      const lastEdge = (gStart + gCount - 1) % c;

      let aIdx = ei0[anchor];
      let bIdx = ei1[anchor];
      let tx0 = spots[aIdx * 2];
      let ty0 = spots[aIdx * 2 + 1];
      let tx1 = spots[bIdx * 2];
      let ty1 = spots[bIdx * 2 + 1];
      let bx0 = spots[(topLen + aIdx) * 2];
      let by0 = spots[(topLen + aIdx) * 2 + 1];
      let bx1 = spots[(topLen + bIdx) * 2];
      let by1 = spots[(topLen + bIdx) * 2 + 1];
      let etx = tx1 - tx0;
      let ety = ty1 - ty0;
      let eox = ((bx0 - tx0) + (bx1 - tx1)) * 0.5;
      let eoy = ((by0 - ty0) + (by1 - ty1)) * 0.5;

      if (Math.abs(etx * eoy - ety * eox) < 0.02 && gCount > 1) {
        aIdx = ei0[gStart];
        bIdx = ei1[lastEdge];
        tx0 = spots[aIdx * 2];
        ty0 = spots[aIdx * 2 + 1];
        tx1 = spots[bIdx * 2];
        ty1 = spots[bIdx * 2 + 1];
        bx0 = spots[(topLen + aIdx) * 2];
        by0 = spots[(topLen + aIdx) * 2 + 1];
        bx1 = spots[(topLen + bIdx) * 2];
        by1 = spots[(topLen + bIdx) * 2 + 1];
        etx = tx1 - tx0;
        ety = ty1 - ty0;
        eox = ((bx0 - tx0) + (bx1 - tx1)) * 0.5;
        eoy = ((by0 - ty0) + (by1 - ty1)) * 0.5;
      }
      if (Math.abs(etx * eoy - ety * eox) < 0.02) continue;

      const lox = eoxArr[anchor], loy = eoyArr[anchor], loz = eozArr[anchor];
      const duO = (lox * ux + loy * uy + loz * uz) * foldFactor;
      const dvO = (lox * dxAxis + loy * dyAxis + loz * dzAxis) * foldFactor;

      let u0c: number, v0c: number, u1c: number, v1c: number;
      if (useCreaseSnap) {
        const rx0 = tx0 - uvE, ry0 = ty0 - uvF;
        u0c = (uvD * rx0 - uvC * ry0) * invUvDet;
        v0c = (-uvB * rx0 + uvA * ry0) * invUvDet;
        const rx1 = tx1 - uvE, ry1 = ty1 - uvF;
        u1c = (uvD * rx1 - uvC * ry1) * invUvDet;
        v1c = (-uvB * rx1 + uvA * ry1) * invUvDet;
      } else {
        const p0 = top[aIdx], p1 = top[bIdx];
        const d0x = p0[0] - orx, d0y = p0[1] - ory, d0z = p0[2] - orz;
        const uG0 = u0 + (d0x * ux + d0y * uy + d0z * uz) * pxPerCubie;
        const vG0 = v0 + (d0x * dxAxis + d0y * dyAxis + d0z * dzAxis) * pxPerCubie;
        u0c = foldCenter + (uG0 - foldCenter) * invScale;
        v0c = foldCenter + (vG0 - foldCenter) * invScale;
        const d1x = p1[0] - orx, d1y = p1[1] - ory, d1z = p1[2] - orz;
        const uG1 = u0 + (d1x * ux + d1y * uy + d1z * uz) * pxPerCubie;
        const vG1 = v0 + (d1x * dxAxis + d1y * dyAxis + d1z * dzAxis) * pxPerCubie;
        u1c = foldCenter + (uG1 - foldCenter) * invScale;
        v1c = foldCenter + (vG1 - foldCenter) * invScale;
      }

      let duT = u1c - u0c;
      let dvT = v1c - v0c;
      let detW = duT * dvO - dvT * duO;
      if (Math.abs(detW) < 1e-6) {
        const p0 = top[aIdx], p1 = top[bIdx];
        const d0x = p0[0] - orx, d0y = p0[1] - ory, d0z = p0[2] - orz;
        const uG0 = u0 + (d0x * ux + d0y * uy + d0z * uz) * pxPerCubie;
        const vG0 = v0 + (d0x * dxAxis + d0y * dyAxis + d0z * dzAxis) * pxPerCubie;
        u0c = foldCenter + (uG0 - foldCenter) * invScale;
        v0c = foldCenter + (vG0 - foldCenter) * invScale;
        const d1x = p1[0] - orx, d1y = p1[1] - ory, d1z = p1[2] - orz;
        const uG1 = u0 + (d1x * ux + d1y * uy + d1z * uz) * pxPerCubie;
        const vG1 = v0 + (d1x * dxAxis + d1y * dyAxis + d1z * dzAxis) * pxPerCubie;
        u1c = foldCenter + (uG1 - foldCenter) * invScale;
        v1c = foldCenter + (vG1 - foldCenter) * invScale;
        duT = u1c - u0c;
        dvT = v1c - v0c;
        detW = duT * dvO - dvT * duO;
        if (Math.abs(detW) < 1e-6) continue;
      }

      const invDetW = 1 / detW;
      const wa = (etx * dvO - eox * dvT) * invDetW;
      const wc = (-etx * duO + eox * duT) * invDetW;
      const wb = (ety * dvO - eoy * dvT) * invDetW;
      const wd = (-ety * duO + eoy * duT) * invDetW;
      const we = tx0 - wa * u0c - wc * v0c;
      const wf = ty0 - wb * u0c - wd * v0c;

      let startTuckX = 0, startTuckY = 0;
      let endTuckX = 0, endTuckY = 0;
      const gEndVert = ei1[lastEdge];
      const gStartVert = ei0[gStart];
      if (g + 1 < numGroups) {
        const nextEdge = grpStart[g + 1];
        if (ei0[nextEdge] === gEndVert) {
          const nVert = ei1[nextEdge];
          const ndx = spots[nVert * 2] - spots[gEndVert * 2];
          const ndy = spots[nVert * 2 + 1] - spots[gEndVert * 2 + 1];
          const nlen = Math.hypot(ndx, ndy);
          if (nlen > 1e-3) {
            const tuck = Math.min(0.45, nlen * 0.45) / nlen;
            endTuckX = ndx * tuck;
            endTuckY = ndy * tuck;
          }
        }
      }
      if (g === 0 && numGroups > 1) {
        const prevLastEdge = (grpStart[numGroups - 1] + grpCount[numGroups - 1] - 1) % c;
        if (ei1[prevLastEdge] === gStartVert) {
          const pVert = ei0[prevLastEdge];
          const pdx = spots[pVert * 2] - spots[gStartVert * 2];
          const pdy = spots[pVert * 2 + 1] - spots[gStartVert * 2 + 1];
          const plen = Math.hypot(pdx, pdy);
          if (plen > 1e-3) {
            const tuck = Math.min(0.45, plen * 0.45) / plen;
            startTuckX = pdx * tuck;
            startTuckY = pdy * tuck;
          }
        }
      }

      const vertCount = gCount + 1;
      const padTop = mode === 'front';
      const wallPoly = new Float32Array(vertCount * 4);
      let wMinX = Infinity, wMinY = Infinity, wMaxX = -Infinity, wMaxY = -Infinity;
      let wi = 0;
      for (let j = 0; j < vertCount; j++) {
        const vIdx = j < gCount ? ei0[(gStart + j) % c] : ei1[lastEdge];
        let px = spots[vIdx * 2];
        let py = spots[vIdx * 2 + 1];
        if (padTop) {
          const bvx = spots[(topLen + vIdx) * 2];
          const bvy = spots[(topLen + vIdx) * 2 + 1];
          const vh = Math.hypot(px - bvx, py - bvy);
          if (vh > 1e-3) {
            const pad = Math.min(0.55, vh * 0.45 + 0.15) / vh;
            px += (px - bvx) * pad;
            py += (py - bvy) * pad;
          }
        }
        if (j === 0) { px += startTuckX; py += startTuckY; }
        else if (j === gCount) { px += endTuckX; py += endTuckY; }
        wallPoly[wi++] = px;
        wallPoly[wi++] = py;
        if (px < wMinX) wMinX = px;
        if (px > wMaxX) wMaxX = px;
        if (py < wMinY) wMinY = py;
        if (py > wMaxY) wMaxY = py;
      }
      for (let j = gCount; j >= 0; j--) {
        const vIdx = j < gCount ? ei0[(gStart + j) % c] : ei1[lastEdge];
        let px = spots[(topLen + vIdx) * 2];
        let py = spots[(topLen + vIdx) * 2 + 1];
        if (j === 0) { px += startTuckX; py += startTuckY; }
        else if (j === gCount) { px += endTuckX; py += endTuckY; }
        wallPoly[wi++] = px;
        wallPoly[wi++] = py;
        if (px < wMinX) wMinX = px;
        if (px > wMaxX) wMaxX = px;
        if (py < wMinY) wMinY = py;
        if (py > wMaxY) wMaxY = py;
      }

      const wox = m0 * lox + m1 * loy + m2 * loz;
      const woy = m3 * lox + m4 * loy + m5 * loz;
      const woz = m6 * lox + m7 * loy + m8 * loz;
      const wallLit = Math.max(0, wox * LIGHT[0] + woy * LIGHT[1] + woz * LIGHT[2]);
      const env = activeMetallicEnv;
      let darkAlpha = wallLit < 0.84
        ? 0.05 + ((0.84 - wallLit) / 0.84) * (env === 'dark' ? 0.52 : 0.39)
        : 0.05 * (1 - (wallLit - 0.84) / 0.16);
      let specAlpha = 0;
      if (env !== 'default') {
        const wmx = m0 * emxArr[anchor] + m1 * emyArr[anchor] + m2 * emzArr[anchor] + sx;
        const wmy = m3 * emxArr[anchor] + m4 * emyArr[anchor] + m5 * emzArr[anchor] + sy;
        const wmz = m6 * emxArr[anchor] + m7 * emyArr[anchor] + m8 * emzArr[anchor] + sz;
        const invW = 1 / (Math.hypot(-wmx, -wmy, CAMERA - wmz) || 1);
        const wvx = -wmx * invW, wvy = -wmy * invW, wvz = (CAMERA - wmz) * invW;
        let hx1 = LIGHT[0] + wvx, hy1 = LIGHT[1] + wvy, hz1 = LIGHT[2] + wvz;
        const inv1 = 1 / (Math.hypot(hx1, hy1, hz1) || 1);
        hx1 *= inv1; hy1 *= inv1; hz1 *= inv1;
        const ndh1 = Math.max(0, wox * hx1 + woy * hy1 + woz * hz1);
        let hx2 = RIM_LIGHT[0] + wvx, hy2 = RIM_LIGHT[1] + wvy, hz2 = RIM_LIGHT[2] + wvz;
        const inv2 = 1 / (Math.hypot(hx2, hy2, hz2) || 1);
        hx2 *= inv2; hy2 *= inv2; hz2 *= inv2;
        const ndh2 = Math.max(0, wox * hx2 + woy * hy2 + woz * hz2);
        const ndv = Math.max(0, wox * wvx + woy * wvy + woz * wvz);
        const f = 1 - ndv;
        const fresnel = 0.05 + 0.95 * f * f * f;
        const spec = Math.pow(ndh1, 28) * 0.42 + Math.pow(ndh2, 26) * 0.20 + fresnel * wallLit * 0.18;
        if (spec > 0.12) {
          specAlpha = clamp((spec - 0.10) * 0.46, 0, 0.28);
          darkAlpha = 0;
        }
      }

      walls.push({
        poly: wallPoly,
        minX: wMinX,
        minY: wMinY,
        maxX: wMaxX,
        maxY: wMaxY,
        a: wa,
        b: wb,
        c: wc,
        d: wd,
        e: we,
        f: wf,
        shadeFill: specAlpha > 0.005 ? '#fff' : '#000',
        shadeAlpha: specAlpha > 0.005 ? specAlpha : darkAlpha,
      });
    }
    return walls;
  }

  // Return the UV frame for an outer tile, lazily rotating `q` clockwise 90° turns
  // in the face's upright right-handed plane so manual rotations stay CW even when
  // seam-aligned mirroring is active. Zero work when `rot === 0`.
  #tileFrame(node: TileNode, aligned: boolean, rot: number, fitStickerEdge = false): StickerFrame | null {
    const basePair = fitStickerEdge && node.stickerEdgeFrames ? node.stickerEdgeFrames : node.frames;
    if (!basePair) return null;
    const q = ((rot % 4) + 4) % 4;
    if (q === 0) return basePair[aligned ? 1 : 0];
    const idx = (aligned ? 4 : 0) + q;
    const cache = fitStickerEdge
      ? (node.stickerEdgeRotFrames ??= new Array<StickerFrame | null>(8).fill(null))
      : (node.rotFrames ??= new Array<StickerFrame | null>(8).fill(null));
    const hit = cache[idx];
    if (hit) return hit;

    const up = basePair[0];
    const base = basePair[aligned ? 1 : 0];
    const R = up.across;
    const D = up.down;
    const halfPx = STICKER_TEX_SIZE * 0.5;
    const du = up.u0 - halfPx;
    const dv = up.v0 - halfPx;

    const rotAxis = (w: Vec3): { vec: Vec3; rx: number; ry: number } => {
      let rx = dot(w, R);
      let ry = dot(w, D);
      for (let k = 0; k < q; k++) {
        const nx = -ry;
        ry = rx;
        rx = nx;
      }
      return { vec: add(scale(R, rx), scale(D, ry)), rx, ry };
    };
    const uRot = rotAxis(base.across);
    const vRot = rotAxis(base.down);
    const frame: StickerFrame = {
      origin: base.origin,
      across: uRot.vec,
      down: vRot.vec,
      u0: halfPx + uRot.rx * du + uRot.ry * dv,
      v0: halfPx + vRot.rx * du + vRot.ry * dv,
      pxPerCubie: base.pxPerCubie,
    };
    cache[idx] = frame;
    return frame;
  }

  // A tile is a thin raised slab. Facing you, it is its top plus whatever
  // shows of its edge; just past edge-on, the edge still peeks over the
  // piece. A `flat` tile has no height, so it is only ever its top.
  #drawTile(
    node: TileNode, tile: Tile, faceNormal: Vec3, flat: boolean, facing: number, lit: number, shades: { top: Shade; edge: Shade },
    world: Mat3, shift: Vec3, texSlot: CssTexSlot | null, aligned: boolean, faceRot: number,
    insetContour: boolean, insetLocal: boolean, edge: SurfaceEdge,
    deferTopFill = false,
    hideSolidRim = false,
  ): TileMode {
    const mode: TileMode = facing > 1e-6 ? 'front' : !flat && facing > -RIM_LIMIT ? 'back' : 'hidden';
    const wantTexMode: TileTexMode | null = insetContour && node.insetFrame && node.insetArt
      ? 'inset'
      : texSlot !== null
        ? 'slot'
        : null;
    const transparentSlot = wantTexMode === 'slot' && texSlot?.kind === 'sticker' && !texSlot.result?.opaque;
    const transparentTex = (wantTexMode === 'inset' && Boolean(node.insetArt?.hasTransparency)) || transparentSlot;
    const isCustomEdgeColor = edge !== null && edge !== 'folded';
    const wantTexRim = !isCustomEdgeColor && wantTexMode !== null && (edge === 'folded' || transparentTex);
    const frame = wantTexMode === 'inset'
      ? node.insetFrame
      : insetLocal && node.localFrame
        ? node.localFrame
        : this.#tileFrame(node, aligned, faceRot);
    const useTex = mode === 'front' && !flat && frame !== null && wantTexMode !== null;
    const useTexRim = (mode === 'front' || mode === 'back') && !flat && frame !== null && wantTexRim;
    const suppressSolidRim = useTexRim || hideSolidRim;
    if (mode !== node.mode) {
      node.mode = mode;
      node.top.style.display = mode === 'front' ? '' : 'none';
      node.side.style.display = mode === 'front' && !flat && !suppressSolidRim ? '' : 'none';
      node.under.style.display = mode === 'back' && !suppressSolidRim ? '' : 'none';
    } else if (mode === 'front' && !flat) {
      show(node.side, !suppressSolidRim);
    } else if (mode === 'back') {
      show(node.under, !suppressSolidRim);
    }
    if (!useTex && node.tex?.shown) {
      node.tex.shown = false;
      show(node.tex.group, false);
    }
    if (!useTexRim) this.#hideTileTexRim(node.tex?.rim);
    if (mode === 'hidden') return mode;

    const m0 = world[0], m1 = world[1], m2 = world[2];
    const m3 = world[3], m4 = world[4], m5 = world[5];
    const m6 = world[6], m7 = world[7], m8 = world[8];
    const sx = shift[0], sy = shift[1], sz = shift[2];
    const focal = this.focal, spots = this.#spots;

    // Its top: where its corners land, and its outline if it is in view.
    const { top, base } = tile;
    let tex: StickerTex | null = null;
    if ((useTex || useTexRim) && wantTexMode) {
      if (node.tex && node.tex.mode !== wantTexMode) {
        this.#destroyTileTex(node);
      }
      tex = node.tex ??= this.#createTileTex(node, texSlot, wantTexMode);
      if (useTex) {
        if (wantTexMode === 'inset' && tex.insetVersion !== this.#stickerInsetVersion) {
          tex.insetVersion = this.#stickerInsetVersion;
          tex.shade.setAttribute('d', this.#insetShadePathD(node));
        }
        if (!tex.shown) {
          tex.shown = true;
          show(tex.group, true);
        }
      } else if (tex.shown) {
        tex.shown = false;
        show(tex.group, false);
      }
    }
    if (mode === 'front') this.#outline(node.top, top.length, useTex ? (tex?.clipPoly ?? null) : null);
    for (let i = 0, j = 0; i < top.length; i++, j += 2) {
      const v = top[i];
      const s = focal / (CAMERA - (m6 * v[0] + m7 * v[1] + m8 * v[2] + sz));
      spots[j] = (m0 * v[0] + m1 * v[1] + m2 * v[2] + sx) * s;
      spots[j + 1] = -(m3 * v[0] + m4 * v[1] + m5 * v[2] + sy) * s;
      if (mode === 'front') this.#point(spots[j], spots[j + 1]);
    }
    // Repeating patterns, full-canvas linear/radial gradients, and per-sticker
    // inset linear gradients bleed seamlessly past the tile perimeter at exact
    // 1:1 scale; bounded non-repeating images, SVGs, and untiled conics enlarge
    // slightly around their center so real outer image pixels wrap over folded edges.
    const tileEdges = useTexRim ? this.#ensureTileEdges(node, tile, faceNormal) : null;
    const trueFold = useTexRim && edge === 'folded';
    let foldScale = 1;
    const foldCenterU = wantTexMode === 'inset' ? 0 : STICKER_TEX_SIZE * 0.5;
    const foldCenterV = wantTexMode === 'inset' ? 0 : STICKER_TEX_SIZE * 0.5;
    if (trueFold && frame && tileEdges && wantTexMode === 'slot' && texSlot && !texSlot.canBleed) {
      const halfTex = STICKER_TEX_SIZE * 0.5;
      const foldPx = tileEdges.height * frame.pxPerCubie;
      const marginPx = insetLocal
        ? foldPx + 4
        : texSlot.kind === 'plastic'
          ? foldPx * 2 + 8
          : foldPx + 6;
      foldScale = (halfTex + marginPx) / halfTex;
    }

    let uvA = 0, uvB = 0, uvC = 0, uvD = 0, uvE = 0, uvF = 0;
    if (tex && frame && (useTex || useTexRim)) {
      const { origin, across, down, u0, v0, pxPerCubie } = frame;
      const step = 0.25;
      const pxPerStep = step * pxPerCubie;
      const ox = origin[0], oy = origin[1], oz = origin[2];
      const os = focal / (CAMERA - (m6 * ox + m7 * oy + m8 * oz + sz));
      const opx = (m0 * ox + m1 * oy + m2 * oz + sx) * os;
      const opy = -(m3 * ox + m4 * oy + m5 * oz + sy) * os;

      const ax3 = ox + across[0] * step, ay3 = oy + across[1] * step, az3 = oz + across[2] * step;
      const as = focal / (CAMERA - (m6 * ax3 + m7 * ay3 + m8 * az3 + sz));
      const apx = (m0 * ax3 + m1 * ay3 + m2 * az3 + sx) * as;
      const apy = -(m3 * ax3 + m4 * ay3 + m5 * az3 + sy) * as;

      const dx3 = ox + down[0] * step, dy3 = oy + down[1] * step, dz3 = oz + down[2] * step;
      const ds = focal / (CAMERA - (m6 * dx3 + m7 * dy3 + m8 * dz3 + sz));
      const dpx = (m0 * dx3 + m1 * dy3 + m2 * dz3 + sx) * ds;
      const dpy = -(m3 * dx3 + m4 * dy3 + m5 * dz3 + sy) * ds;

      const rawA = (apx - opx) / pxPerStep;
      const rawB = (apy - opy) / pxPerStep;
      const rawC = (dpx - opx) / pxPerStep;
      const rawD = (dpy - opy) / pxPerStep;
      const rawE = opx - u0 * rawA - v0 * rawC;
      const rawF = opy - u0 * rawB - v0 * rawD;

      if (foldScale !== 1) {
        const oneMinusS = 1 - foldScale;
        uvA = rawA * foldScale;
        uvB = rawB * foldScale;
        uvC = rawC * foldScale;
        uvD = rawD * foldScale;
        uvE = rawE + (rawA * foldCenterU + rawC * foldCenterV) * oneMinusS;
        uvF = rawF + (rawB * foldCenterU + rawD * foldCenterV) * oneMinusS;
      } else {
        uvA = rawA;
        uvB = rawB;
        uvC = rawC;
        uvD = rawD;
        uvE = rawE;
        uvF = rawF;
      }
    }
    if (mode === 'front') {
      // Transparent sticker patterns/gradients and folded textured rims let the
      // top pattern sit cleanly with zero solid-color bleed while keeping hit-testing.
      if (!deferTopFill) {
        const fill = (transparentTex || (useTex && useTexRim) || hideSolidRim) ? 'transparent' : shades.top(lit);
        if (fill !== node.fill) {
          node.fill = fill;
          node.top.setAttribute('fill', fill);
        }
      }
      if (tex && frame && useTex) {
        tex.content.setAttribute(
          'transform',
          `matrix(${uvA.toFixed(4)} ${uvB.toFixed(4)} ${uvC.toFixed(4)} ${uvD.toFixed(4)} ${uvE.toFixed(2)} ${uvF.toFixed(2)})`,
        );

        if (transparentSlot) {
          // Shade only the painted pattern pixels (leaving alpha=0 body passthrough untouched).
          let filter = '';
          if (lit < 0.72) {
            const b = 1 - ((0.72 - lit) / 0.72) * 0.34;
            if (b < 0.995) filter = `brightness(${b.toFixed(3)})`;
          } else if (lit > 0.78) {
            const b = 1 + ((lit - 0.78) / 0.22) * 0.12;
            if (b > 1.005) filter = `brightness(${b.toFixed(3)})`;
          }
          if (filter !== tex.filter) {
            tex.filter = filter;
            tex.group.style.filter = filter;
          }
          if (tex.shadeOp !== '0') {
            tex.shadeOp = '0';
            tex.shade.setAttribute('fill-opacity', '0');
          }
        } else {
          if (tex.filter !== '') {
            tex.filter = '';
            tex.group.style.filter = '';
          }
          let shadeFill = '#000';
          let shadeAlpha = 0;
          const isShadedBodyTex = activeMetallicEnv !== 'default' && texSlot?.kind === 'plastic';
          if (isShadedBodyTex) {
            // Stronger sculptural 3D studio face lighting on custom body paint (no milky washout).
            const maxShadow = activeMetallicEnv === 'light' ? 0.38 : 0.48;
            if (lit < 0.78) shadeAlpha = ((0.78 - lit) / 0.78) * maxShadow;
            else if (lit > 0.84) {
              shadeFill = '#fff';
              shadeAlpha = ((lit - 0.84) / 0.16) * 0.045;
            }
          } else if (lit < 0.72) {
            shadeAlpha = ((0.72 - lit) / 0.72) * 0.34;
          } else if (lit > 0.78) {
            shadeFill = '#fff';
            shadeAlpha = ((lit - 0.78) / 0.22) * 0.09;
          }
          const shadeOp = shadeAlpha < 0.005 ? '0' : shadeAlpha.toFixed(3);
          if (shadeFill !== tex.shadeFill) {
            tex.shadeFill = shadeFill;
            tex.shade.setAttribute('fill', shadeFill);
          }
          if (shadeOp !== tex.shadeOp) {
            tex.shadeOp = shadeOp;
            tex.shade.setAttribute('fill-opacity', shadeOp);
          }
        }
      }
    }
    if (flat) return mode;

    // Project the tile's base vertices so both solid edges and transparent textured
    // rims can compute the exact raised silhouette hull(top ∪ base).
    for (let i = 0, j = top.length * 2; i < base.length; i++, j += 2) {
      const v = base[i];
      const s = focal / (CAMERA - (m6 * v[0] + m7 * v[1] + m8 * v[2] + sz));
      spots[j] = (m0 * v[0] + m1 * v[1] + m2 * v[2] + sx) * s;
      spots[j + 1] = -(m3 * v[0] + m4 * v[1] + m5 * v[2] + sy) * s;
    }

    if (useTexRim) {
      if (tex && wantTexMode && frame && tileEdges && tileEdges.height > 1e-6) {
        const rimObj = tex.rim ??= this.#createTileTexRim(node);
        const targetLayer = mode === 'front' ? 'front' : 'back';
        if (rimObj.layer !== targetLayer) {
          rimObj.layer = targetLayer;
          if (targetLayer === 'front') node.side.after(rimObj.group);
          else node.under.after(rimObj.group);
        }
        if (!rimObj.shown) {
          rimObj.shown = true;
          show(rimObj.group, true);
        }

        const c = tileEdges.count;
        const vis = this.#wallVis;
        const {
          i0: ei0, i1: ei1, len: elen, sideOf,
          ox: eoxArr, oy: eoyArr, oz: eozArr,
          mx: emxArr, my: emyArr, mz: emzArr,
        } = tileEdges;
        const topLen = top.length;
        let anyVis = false;
        for (let k = 0; k < c; k++) {
          const lox = eoxArr[k], loy = eoyArr[k], loz = eozArr[k];
          const wox = m0 * lox + m1 * loy + m2 * loz;
          const woy = m3 * lox + m4 * loy + m5 * loz;
          const woz = m6 * lox + m7 * loy + m8 * loz;
          const lmx = emxArr[k], lmy = emyArr[k], lmz = emzArr[k];
          const vx = m0 * lmx + m1 * lmy + m2 * lmz + sx;
          const vy = m3 * lmx + m4 * lmy + m5 * lmz + sy;
          const vz = m6 * lmx + m7 * lmy + m8 * lmz + sz;
          const v = (wox * -vx + woy * -vy + woz * (CAMERA - vz)) > 1e-5 ? 1 : 0;
          vis[k] = v;
          if (v) anyVis = true;
        }

        // Partition front-facing micro-edges into contiguous straight-side groups
        // (merging rounded-corner arcs into their adjacent straight sides: ~2–3
        // clipped walls per visible tile instead of 9–12, with exact smooth curves).
        const grpStart = this.#grpStart;
        const grpCount = this.#grpCount;
        const grpAnchor = this.#grpAnchor;
        let numGroups = 0;
        if (anyVis && c > 0) {
          let runStart = -1;
          for (let k = 0; k < c; k++) {
            if (vis[k] && !vis[(k + c - 1) % c]) {
              runStart = k;
              break;
            }
          }
          if (runStart < 0) {
            runStart = 0;
            for (let k = 0; k < c; k++) {
              if (sideOf[k] !== sideOf[(k + c - 1) % c]) {
                runStart = k;
                break;
              }
            }
          }
          let step = 0;
          while (step < c && numGroups < 32) {
            const k0 = (runStart + step) % c;
            if (!vis[k0]) {
              step++;
              continue;
            }
            const side = sideOf[k0];
            let cnt = 1;
            let bestK = k0;
            let bestLen = elen[k0];
            let prevK = k0;
            while (step + cnt < c) {
              const kn = (runStart + step + cnt) % c;
              if (!vis[kn] || sideOf[kn] !== side || ei1[prevK] !== ei0[kn]) break;
              if (elen[kn] > bestLen) {
                bestLen = elen[kn];
                bestK = kn;
              }
              prevK = kn;
              cnt++;
            }
            grpStart[numGroups] = k0;
            grpCount[numGroups] = cnt;
            grpAnchor[numGroups] = bestK;
            numGroups++;
            step += cnt;
          }
        }

        const { origin, across, down, u0, v0, pxPerCubie } = frame;
        const invScale = 1 / foldScale;
        const uvDet = uvA * uvD - uvB * uvC;
        // Lock the wall crease onto M_top⁻¹(tx, ty) whenever the top face is clearly
        // visible so perspective foreshortening never causes even a 0.1px seam drift.
        const useCreaseSnap = mode === 'front' && facing > 0.05 && Math.abs(uvDet) > 1e-4;
        const invUvDet = useCreaseSnap ? 1 / uvDet : 0;
        // True fold unfolds 90° outward (+height along outward normal); non-folded
        // transparent Auto rims extrude the exact perimeter edge color straight down.
        const unfoldStep = trueFold ? tileEdges.height : -Math.min(tileEdges.height * 0.15, 0.003);
        const foldFactor = unfoldStep * pxPerCubie * invScale;
        const ux = across[0], uy = across[1], uz = across[2];
        const dxAxis = down[0], dyAxis = down[1], dzAxis = down[2];
        const orx = origin[0], ory = origin[1], orz = origin[2];

        let wallIdx = 0;
        for (let g = 0; g < numGroups; g++) {
          const gStart = grpStart[g];
          const gCount = grpCount[g];
          const anchor = grpAnchor[g];
          const lastEdge = (gStart + gCount - 1) % c;

          let aIdx = ei0[anchor];
          let bIdx = ei1[anchor];
          let tx0 = spots[aIdx * 2];
          let ty0 = spots[aIdx * 2 + 1];
          let tx1 = spots[bIdx * 2];
          let ty1 = spots[bIdx * 2 + 1];
          let bx0 = spots[(topLen + aIdx) * 2];
          let by0 = spots[(topLen + aIdx) * 2 + 1];
          let bx1 = spots[(topLen + bIdx) * 2];
          let by1 = spots[(topLen + bIdx) * 2 + 1];
          let etx = tx1 - tx0;
          let ety = ty1 - ty0;
          let eox = ((bx0 - tx0) + (bx1 - tx1)) * 0.5;
          let eoy = ((by0 - ty0) + (by1 - ty1)) * 0.5;

          if (Math.abs(etx * eoy - ety * eox) < 0.02 && gCount > 1) {
            aIdx = ei0[gStart];
            bIdx = ei1[lastEdge];
            tx0 = spots[aIdx * 2];
            ty0 = spots[aIdx * 2 + 1];
            tx1 = spots[bIdx * 2];
            ty1 = spots[bIdx * 2 + 1];
            bx0 = spots[(topLen + aIdx) * 2];
            by0 = spots[(topLen + aIdx) * 2 + 1];
            bx1 = spots[(topLen + bIdx) * 2];
            by1 = spots[(topLen + bIdx) * 2 + 1];
            etx = tx1 - tx0;
            ety = ty1 - ty0;
            eox = ((bx0 - tx0) + (bx1 - tx1)) * 0.5;
            eoy = ((by0 - ty0) + (by1 - ty1)) * 0.5;
          }
          if (Math.abs(etx * eoy - ety * eox) < 0.02) continue;

          const lox = eoxArr[anchor], loy = eoyArr[anchor], loz = eozArr[anchor];
          const duO = (lox * ux + loy * uy + loz * uz) * foldFactor;
          const dvO = (lox * dxAxis + loy * dyAxis + loz * dzAxis) * foldFactor;

          let u0c: number, v0c: number, u1c: number, v1c: number;
          if (useCreaseSnap) {
            const rx0 = tx0 - uvE, ry0 = ty0 - uvF;
            u0c = (uvD * rx0 - uvC * ry0) * invUvDet;
            v0c = (-uvB * rx0 + uvA * ry0) * invUvDet;
            const rx1 = tx1 - uvE, ry1 = ty1 - uvF;
            u1c = (uvD * rx1 - uvC * ry1) * invUvDet;
            v1c = (-uvB * rx1 + uvA * ry1) * invUvDet;
          } else {
            const p0 = top[aIdx], p1 = top[bIdx];
            const d0x = p0[0] - orx, d0y = p0[1] - ory, d0z = p0[2] - orz;
            const uG0 = u0 + (d0x * ux + d0y * uy + d0z * uz) * pxPerCubie;
            const vG0 = v0 + (d0x * dxAxis + d0y * dyAxis + d0z * dzAxis) * pxPerCubie;
            u0c = foldCenterU + (uG0 - foldCenterU) * invScale;
            v0c = foldCenterV + (vG0 - foldCenterV) * invScale;
            const d1x = p1[0] - orx, d1y = p1[1] - ory, d1z = p1[2] - orz;
            const uG1 = u0 + (d1x * ux + d1y * uy + d1z * uz) * pxPerCubie;
            const vG1 = v0 + (d1x * dxAxis + d1y * dyAxis + d1z * dzAxis) * pxPerCubie;
            u1c = foldCenterU + (uG1 - foldCenterU) * invScale;
            v1c = foldCenterV + (vG1 - foldCenterV) * invScale;
          }

          let duT = u1c - u0c;
          let dvT = v1c - v0c;
          let detW = duT * dvO - dvT * duO;
          if (Math.abs(detW) < 1e-6) {
            const p0 = top[aIdx], p1 = top[bIdx];
            const d0x = p0[0] - orx, d0y = p0[1] - ory, d0z = p0[2] - orz;
            const uG0 = u0 + (d0x * ux + d0y * uy + d0z * uz) * pxPerCubie;
            const vG0 = v0 + (d0x * dxAxis + d0y * dyAxis + d0z * dzAxis) * pxPerCubie;
            u0c = foldCenterU + (uG0 - foldCenterU) * invScale;
            v0c = foldCenterV + (vG0 - foldCenterV) * invScale;
            const d1x = p1[0] - orx, d1y = p1[1] - ory, d1z = p1[2] - orz;
            const uG1 = u0 + (d1x * ux + d1y * uy + d1z * uz) * pxPerCubie;
            const vG1 = v0 + (d1x * dxAxis + d1y * dyAxis + d1z * dzAxis) * pxPerCubie;
            u1c = foldCenterU + (uG1 - foldCenterU) * invScale;
            v1c = foldCenterV + (vG1 - foldCenterV) * invScale;
            duT = u1c - u0c;
            dvT = v1c - v0c;
            detW = duT * dvO - dvT * duO;
            if (Math.abs(detW) < 1e-6) continue;
          }

          const invDetW = 1 / detW;
          const wa = (etx * dvO - eox * dvT) * invDetW;
          const wc = (-etx * duO + eox * duT) * invDetW;
          const wb = (ety * dvO - eoy * dvT) * invDetW;
          const wd = (-ety * duO + eoy * duT) * invDetW;
          const we = tx0 - wa * u0c - wc * v0c;
          const wf = ty0 - wb * u0c - wd * v0c;

          const wall = this.#ensureFoldedWall(rimObj, wallIdx++, node, texSlot, wantTexMode);
          if (!wall.shown) {
            wall.shown = true;
            show(wall.group, true);
          }
          wall.content.setAttribute(
            'transform',
            `matrix(${wa.toFixed(4)} ${wb.toFixed(4)} ${wc.toFixed(4)} ${wd.toFixed(4)} ${we.toFixed(2)} ${wf.toFixed(2)})`,
          );

          // Seal anti-aliasing seams on opaque walls: tuck 0.5px behind the top face
          // along the crease and 0.45px behind the later-drawn adjacent visible group
          // along the next group's own screen edge (zero outward corner bulge).
          let startTuckX = 0, startTuckY = 0;
          let endTuckX = 0, endTuckY = 0;
          if (!transparentTex) {
            const gEndVert = ei1[lastEdge];
            const gStartVert = ei0[gStart];
            if (g + 1 < numGroups) {
              const nextEdge = grpStart[g + 1];
              if (ei0[nextEdge] === gEndVert) {
                const nVert = ei1[nextEdge];
                const ndx = spots[nVert * 2] - spots[gEndVert * 2];
                const ndy = spots[nVert * 2 + 1] - spots[gEndVert * 2 + 1];
                const nlen = Math.hypot(ndx, ndy);
                if (nlen > 1e-3) {
                  const tuck = Math.min(0.45, nlen * 0.45) / nlen;
                  endTuckX = ndx * tuck;
                  endTuckY = ndy * tuck;
                }
              }
            }
            if (g === 0 && numGroups > 1) {
              const prevLastEdge = (grpStart[numGroups - 1] + grpCount[numGroups - 1] - 1) % c;
              if (ei1[prevLastEdge] === gStartVert) {
                const pVert = ei0[prevLastEdge];
                const pdx = spots[pVert * 2] - spots[gStartVert * 2];
                const pdy = spots[pVert * 2 + 1] - spots[gStartVert * 2 + 1];
                const plen = Math.hypot(pdx, pdy);
                if (plen > 1e-3) {
                  const tuck = Math.min(0.45, plen * 0.45) / plen;
                  startTuckX = pdx * tuck;
                  startTuckY = pdy * tuck;
                }
              }
            }
          }

          const vertCount = gCount + 1;
          const padTop = !transparentTex && mode === 'front';
          this.#outline(wall.clipPoly, vertCount * 2, transparentTex ? null : wall.shade);
          for (let j = 0; j < vertCount; j++) {
            const vIdx = j < gCount ? ei0[(gStart + j) % c] : ei1[lastEdge];
            let px = spots[vIdx * 2];
            let py = spots[vIdx * 2 + 1];
            if (padTop) {
              const bvx = spots[(topLen + vIdx) * 2];
              const bvy = spots[(topLen + vIdx) * 2 + 1];
              const vh = Math.hypot(px - bvx, py - bvy);
              if (vh > 1e-3) {
                const pad = Math.min(0.55, vh * 0.45 + 0.15) / vh;
                px += (px - bvx) * pad;
                py += (py - bvy) * pad;
              }
            }
            if (j === 0) { px += startTuckX; py += startTuckY; }
            else if (j === gCount) { px += endTuckX; py += endTuckY; }
            this.#point(px, py);
          }
          for (let j = gCount; j >= 0; j--) {
            const vIdx = j < gCount ? ei0[(gStart + j) % c] : ei1[lastEdge];
            let px = spots[(topLen + vIdx) * 2];
            let py = spots[(topLen + vIdx) * 2 + 1];
            if (j === 0) { px += startTuckX; py += startTuckY; }
            else if (j === gCount) { px += endTuckX; py += endTuckY; }
            this.#point(px, py);
          }

          // Real 3D Lambertian + dielectric glossy specular lighting per sidewall
          // (lets folded custom body paint catch crisp stretching white specular highlights on lit walls!).
          const wox = m0 * lox + m1 * loy + m2 * loz;
          const woy = m3 * lox + m4 * loy + m5 * loz;
          const woz = m6 * lox + m7 * loy + m8 * loz;
          const wallLit = Math.max(0, wox * LIGHT[0] + woy * LIGHT[1] + woz * LIGHT[2]);
          const env = activeMetallicEnv;
          let darkAlpha = wallLit < 0.84
            ? 0.05 + ((0.84 - wallLit) / 0.84) * (env === 'dark' ? 0.52 : 0.39)
            : 0.05 * (1 - (wallLit - 0.84) / 0.16);
          let specAlpha = 0;
          if (env !== 'default' && !transparentTex) {
            const wmx = m0 * emxArr[anchor] + m1 * emyArr[anchor] + m2 * emzArr[anchor] + sx;
            const wmy = m3 * emxArr[anchor] + m4 * emyArr[anchor] + m5 * emzArr[anchor] + sy;
            const wmz = m6 * emxArr[anchor] + m7 * emyArr[anchor] + m8 * emzArr[anchor] + sz;
            const invW = 1 / (Math.hypot(-wmx, -wmy, CAMERA - wmz) || 1);
            const wvx = -wmx * invW, wvy = -wmy * invW, wvz = (CAMERA - wmz) * invW;
            let hx1 = LIGHT[0] + wvx, hy1 = LIGHT[1] + wvy, hz1 = LIGHT[2] + wvz;
            const inv1 = 1 / (Math.hypot(hx1, hy1, hz1) || 1);
            hx1 *= inv1; hy1 *= inv1; hz1 *= inv1;
            const ndh1 = Math.max(0, wox * hx1 + woy * hy1 + woz * hz1);
            let hx2 = RIM_LIGHT[0] + wvx, hy2 = RIM_LIGHT[1] + wvy, hz2 = RIM_LIGHT[2] + wvz;
            const inv2 = 1 / (Math.hypot(hx2, hy2, hz2) || 1);
            hx2 *= inv2; hy2 *= inv2; hz2 *= inv2;
            const ndh2 = Math.max(0, wox * hx2 + woy * hy2 + woz * hz2);
            const ndv = Math.max(0, wox * wvx + woy * wvy + woz * wvz);
            const f = 1 - ndv;
            const fresnel = 0.05 + 0.95 * f * f * f;
            const spec = Math.pow(ndh1, 28) * 0.42 + Math.pow(ndh2, 26) * 0.20 + fresnel * wallLit * 0.18;
            if (spec > 0.12) {
              specAlpha = clamp((spec - 0.10) * 0.46, 0, 0.28);
              darkAlpha = 0;
            }
          }

          if (transparentTex) {
            const filter = `brightness(${(1 - darkAlpha).toFixed(3)})`;
            if (filter !== wall.filter) {
              wall.filter = filter;
              wall.group.style.filter = filter;
            }
            if (wall.shadeOp !== '0') {
              wall.shadeOp = '0';
              wall.shade.setAttribute('fill-opacity', '0');
            }
          } else {
            if (wall.filter !== '') {
              wall.filter = '';
              wall.group.style.filter = '';
            }
            const nextFill = specAlpha > 0.005 ? '#fff' : '#000';
            const nextAlpha = specAlpha > 0.005 ? specAlpha : darkAlpha;
            const shadeOp = nextAlpha < 0.005 ? '0' : nextAlpha.toFixed(3);
            if (wall.shadeFill !== nextFill) {
              wall.shadeFill = nextFill;
              wall.shade.setAttribute('fill', nextFill);
            }
            if (shadeOp !== wall.shadeOp) {
              wall.shadeOp = shadeOp;
              wall.shade.setAttribute('fill-opacity', shadeOp);
            }
          }
        }

        for (let i = wallIdx; i < rimObj.walls.length; i++) {
          const wall = rimObj.walls[i];
          if (wall.shown) {
            wall.shown = false;
            show(wall.group, false);
          }
        }
      }
      return mode;
    }
    if (hideSolidRim) return mode;

    // Its edge, on whichever of its two polygons is in view: seen from in
    // front or from behind, the slab's silhouette is the hull of its top and
    // bottom outlines.
    const rim = shades.edge(lit);
    if (mode === 'front') {
      if (rim !== node.sideRim) {
        node.sideRim = rim;
        node.side.setAttribute('fill', rim);
      }
    } else if (rim !== node.underRim) {
      node.underRim = rim;
      node.under.setAttribute('fill', rim);
    }
    this.#hull(mode === 'front' ? node.side : node.under, node, top.length + base.length);
    return mode;
  }

  // Give `polygon` the convex hull of the first `count` points in #spots.
  // It is `hull` above, step for step, on numbers where they lie instead of
  // on lists made for the purpose: a frame asks for some sixty.
  #hull(polygon: SVGPolygonElement, tile: TileNode, count: number): void {
    const spots = this.#spots, stack = this.#stack;
    // In order of x, then of y. They start in the order they were last in,
    // which is nearly right, and each is slid into its place among those
    // before it. (Points that are equal may change places. They are the same
    // point, so the hull comes out the same.)
    let order = tile.across;
    if (order?.length !== count) order = tile.across = Int32Array.from({ length: count }, (_, i) => i);
    for (let i = 1; i < count; i++) {
      const moving = order[i], x = spots[moving * 2], y = spots[moving * 2 + 1];
      let at = i;
      for (; at > 0; at--) {
        const before = order[at - 1] * 2;
        if (!(spots[before] > x || (spots[before] === x && spots[before + 1] > y))) break;
        order[at] = order[at - 1];
      }
      order[at] = moving;
    }
    // One chain along the bottom and one back along the top, each dropping
    // any point that does not turn the right way, and each without its last
    // point, which is the other's first.
    this.#outline(polygon, count);
    for (let back = 0; back < 2; back++) {
      let size = 0;
      for (let k = 0; k < count; k++) {
        const p = order[back ? count - 1 - k : k] * 2;
        const px = spots[p], py = spots[p + 1];
        while (size > 1) {
          const o = stack[size - 2], a = stack[size - 1];
          if (!((spots[a] - spots[o]) * (py - spots[o + 1]) - (spots[a + 1] - spots[o + 1]) * (px - spots[o]) <= 0)) break;
          size--;
        }
        stack[size++] = p;
      }
      for (let k = 0; k < size - 1; k++) this.#point(spots[stack[k]], spots[stack[k] + 1]);
    }
  }

  // Begin the outline of `polygon`, which has at most `corners` corners.
  // Each call to #point after it gives the next of them.
  #outline(polygon: SVGPolygonElement, corners: number, mirror: SVGPolygonElement | null = null): void {
    if (this.#inked + corners * ROOM > this.#ink.length) {
      const more = new Uint8Array((this.#inked + corners * ROOM) * 2);
      more.set(this.#ink);
      this.#ink = more;
    }
    if (this.#penned === this.#marks.length) {
      const more = new Int32Array(this.#penned * 2);
      more.set(this.#marks);
      this.#marks = more;
    }
    this.#pens[this.#penned] = polygon;
    this.#mirrors[this.#penned] = mirror;
    this.#marks[this.#penned++] = this.#inked;
    this.#first = true;
  }

  #point(x: number, y: number): void {
    const ink = this.#ink;
    let at = this.#inked;
    if (this.#first) this.#first = false;
    else ink[at++] = 32;   // a space
    at = put(ink, at, x);
    ink[at++] = 44;        // a comma
    this.#inked = put(ink, at, y);
  }

  // Hand every polygon outlined this frame its points.
  #write(): void {
    const count = this.#penned;
    if (!count) return;
    const text = TEXT.decode(this.#ink.subarray(0, this.#inked));
    const pens = this.#pens, mirrors = this.#mirrors, marks = this.#marks;
    for (let i = 0; i < count; i++) {
      const pts = text.substring(marks[i], i + 1 < count ? marks[i + 1] : this.#inked);
      pens[i].setAttribute('points', pts);
      const mirror = mirrors[i];
      if (mirror) mirror.setAttribute('points', pts);
    }
    this.#inked = this.#penned = 0;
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
  // Returns whether the face is turned towards the eye.
  //
  // While the whole puzzle turns, this places some 7,000 points and works out
  // some 3,000 reflections every frame. So it is written out in plain numbers,
  // with nothing made to be thrown away: done with a new vector at every step,
  // it took several times as long. `world` and `shift` take the piece's own
  // coordinates to view space; a point there lands on the screen at its x and
  // minus its y, each times `focal / (CAMERA - z)`.
  #drawPlated(node: FaceNode, face: Face, world: Mat3, shift: Vec3, look: Surroundings): boolean {
    const m0 = world[0], m1 = world[1], m2 = world[2];
    const m3 = world[3], m4 = world[4], m5 = world[5];
    const m6 = world[6], m7 = world[7], m8 = world[8];
    const sx = shift[0], sy = shift[1], sz = shift[2];
    const focal = this.focal, at = this.#at, sees = this.#sees, spot = this.#spot, tone = this.#tone;

    // The way the face points, and the way it does as a mirror: leaning a
    // little, as its plate does.
    const { normal, verts, bevelled: { top, bevels } } = face;
    const nx = m0 * normal[0] + m1 * normal[1] + m2 * normal[2];
    const ny = m3 * normal[0] + m4 * normal[1] + m5 * normal[2];
    const nz = m6 * normal[0] + m7 * normal[1] + m8 * normal[2];
    const plate = node.plate;
    let lx = 0, ly = 0, lz = 0;
    if (plate) {
      const { lean } = plate;
      lx = m0 * lean[0] + m1 * lean[1] + m2 * lean[2];
      ly = m3 * lean[0] + m4 * lean[1] + m5 * lean[2];
      lz = m6 * lean[0] + m7 * lean[1] + m8 * lean[2];
    }
    let tx = nx + lx, ty = ny + ly, tz = nz + lz;
    const tilt = 1 / (Math.hypot(tx, ty, tz) || 1);
    tx *= tilt; ty *= tilt; tz *= tilt;

    // It is in view if it is turned towards the eye, as its first corner sees it.
    const first = verts[0];
    const ex = 0 - (m0 * first[0] + m1 * first[1] + m2 * first[2] + sx);
    const ey = 0 - (m3 * first[0] + m4 * first[1] + m5 * first[2] + sy);
    const ez = CAMERA - (m6 * first[0] + m7 * first[1] + m8 * first[2] + sz);
    const away = 1 / (Math.hypot(ex, ey, ez) || 1);
    const shown = nx * (ex * away) + ny * (ey * away) + nz * (ez * away) > 1e-6;
    if (shown !== node.shown) {
      node.shown = shown;
      node.body.style.display = shown ? '' : 'none';
    }

    if (shown) {
      // The face itself, down between its bevels: its outline, and in one
      // colour what its middle reflects, darkened where bevels stand over it.
      let cx = 0, cy = 0, cz = 0;
      this.#outline(node.body, verts.length);
      for (let i = 0; i < verts.length; i++) {
        const v = verts[i];
        const x = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
        const y = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
        const z = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
        if (i) {
          cx += x; cy += y; cz += z;
        } else {
          cx = x; cy = y; cz = z;
        }
        const s = focal / (CAMERA - z);
        this.#point(x * s, -y * s);
      }
      const share = 1 / verts.length;
      let rx = cx * share, ry = cy * share, rz = cz * share - CAMERA;
      const far = 1 / (Math.hypot(rx, ry, rz) || 1);
      rx *= far; ry *= far; rz *= far;
      const twice = 2 * (rx * tx + ry * ty + rz * tz);
      look(rx - tx * twice, ry - ty * twice, rz - tz * twice, tone);
      const edged = bevels.length > 0, dim = edged ? 0.16 : 1;
      const fill = rgb(Math.round(tone[0] * dim), Math.round(tone[1] * dim), Math.round(tone[2] * dim));
      if (fill !== node.fill) this.#paintBody(node, fill, edged ? 'none' : fill);
    }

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
        // A flat mirror shows a slightly different direction at each point. So
        // find the corners that see lowest and highest, and run a gradient
        // from the one to the other, through what the middle sees.
        const reflection = plate.reflection ??= this.#reflection('mirror', MIRROR_STOPS);
        let low = 0, high = 0;
        this.#outline(plate.top, top.length);
        for (let i = 0, j = 0; i < top.length; i++, j += 3) {
          const v = top[i];
          const x = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
          const y = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
          const z = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
          at[j] = x; at[j + 1] = y; at[j + 2] = z;
          // What it sees: the ray from the eye, turned back by the mirror.
          const depth = z - CAMERA;
          const far = 1 / (Math.hypot(x, y, depth) || 1);
          const dx = x * far, dy = y * far, dz = depth * far;
          const twice = 2 * (dx * tx + dy * ty + dz * tz);
          sees[j] = dx - tx * twice; sees[j + 1] = dy - ty * twice; sees[j + 2] = dz - tz * twice;
          if (sees[j + 1] < sees[low * 3 + 1]) low = i;
          if (sees[j + 1] > sees[high * 3 + 1]) high = i;
          const s = focal / (CAMERA - z);
          this.#point(x * s, -y * s);
        }
        const l = low * 3, h = high * 3;
        const sl = focal / (CAMERA - at[l + 2]), sh = focal / (CAMERA - at[h + 2]);
        run(reflection, at[l] * sl, -at[l + 1] * sl, at[h] * sh, -at[h + 1] * sh);
        look(sees[l], sees[l + 1], sees[l + 2], tone);
        tint(reflection, 0, Math.round(tone[0]), Math.round(tone[1]), Math.round(tone[2]));
        let mx = (at[l] + at[h]) * 0.5, my = (at[l + 1] + at[h + 1]) * 0.5, mz = (at[l + 2] + at[h + 2]) * 0.5 - CAMERA;
        const far = 1 / (Math.hypot(mx, my, mz) || 1);
        mx *= far; my *= far; mz *= far;
        const twice = 2 * (mx * tx + my * ty + mz * tz);
        look(mx - tx * twice, my - ty * twice, mz - tz * twice, tone);
        tint(reflection, 1, Math.round(tone[0]), Math.round(tone[1]), Math.round(tone[2]));
        look(sees[h], sees[h + 1], sees[h + 2], tone);
        tint(reflection, 2, Math.round(tone[0]), Math.round(tone[1]), Math.round(tone[2]));
        if (reflection.fill !== plate.fill) {
          plate.fill = reflection.fill;
          plate.top.setAttribute('fill', reflection.fill);
        }
      }
    }

    // The fillets: a curved chrome gradient across each rounded edge and
    // corner. A fillet of a face that is turned away can still be in view.
    for (let k = 0; k < bevels.length; k++) {
      const bevel = bevels[k], bnode = node.bevels[k];
      const { quad, brow, foot, outward } = bevel;
      // It is in view if its slope, leaning as the face does, is turned
      // towards the eye, as its first corner sees it.
      const slope = bevel.normal;
      let px = m0 * slope[0] + m1 * slope[1] + m2 * slope[2] + lx;
      let py = m3 * slope[0] + m4 * slope[1] + m5 * slope[2] + ly;
      let pz = m6 * slope[0] + m7 * slope[1] + m8 * slope[2] + lz;
      const steep = 1 / (Math.hypot(px, py, pz) || 1);
      px *= steep; py *= steep; pz *= steep;
      const q = quad[0];
      const fx = m0 * q[0] + m1 * q[1] + m2 * q[2] + sx;
      const fy = m3 * q[0] + m4 * q[1] + m5 * q[2] + sy;
      const fz = m6 * q[0] + m7 * q[1] + m8 * q[2] + sz;
      const visible = px * (0 - fx) + py * (0 - fy) + pz * (CAMERA - fz) > 1e-6;
      if (visible !== bnode.shown) {
        bnode.shown = visible;
        show(bnode.polygon, visible);
      }
      if (!visible) continue;

      // Its corners on the screen: [f0, f1, b1, b0], f along its foot and b
      // back along its crown, or [f0, b1, b0] at a sharp corner of the shell.
      const corners = quad.length;
      this.#outline(bnode.polygon, corners);
      for (let i = 0, j = 0; i < corners; i++, j += 2) {
        let x = fx, y = fy, z = fz;
        if (i) {
          const v = quad[i];
          x = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
          y = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
          z = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
        }
        const s = focal / (CAMERA - z);
        spot[j] = x * s;
        spot[j + 1] = -y * s;
        this.#point(spot[j], spot[j + 1]);
      }
      // The gradient runs from the middle of the crown's edge, square to that
      // edge as it lies on the screen, as far as the middle of the foot: so
      // that its bands run strictly along the edge at any viewing angle.
      const b0 = (corners - 1) * 2, b1 = (corners - 2) * 2, f1 = corners === 4 ? 2 : 0;
      const bx = (spot[b0] + spot[b1]) / 2, by = (spot[b0 + 1] + spot[b1 + 1]) / 2;
      const hx = (spot[0] + spot[f1]) / 2, hy = (spot[1] + spot[f1 + 1]) / 2;
      const ax = spot[b1] - spot[b0], ay = spot[b1 + 1] - spot[b0 + 1], along = Math.hypot(ax, ay);
      let gx = hx - bx, gy = hy - by;
      if (along > 0.2) {
        const ux = -ay / along, uy = ax / along;
        const span = (hx - bx) * ux + (hy - by) * uy;
        gx = ux * span;
        gy = uy * span;
      }

      // The ray from the eye to its middle, and the way out from the face.
      let rx = ((m0 * brow[0] + m1 * brow[1] + m2 * brow[2] + sx) + (m0 * foot[0] + m1 * foot[1] + m2 * foot[2] + sx)) * 0.5;
      let ry = ((m3 * brow[0] + m4 * brow[1] + m5 * brow[2] + sy) + (m3 * foot[0] + m4 * foot[1] + m5 * foot[2] + sy)) * 0.5;
      let rz = ((m6 * brow[0] + m7 * brow[1] + m8 * brow[2] + sz) + (m6 * foot[0] + m7 * foot[1] + m8 * foot[2] + sz)) * 0.5 - CAMERA;
      const far = 1 / (Math.hypot(rx, ry, rz) || 1);
      rx *= far; ry *= far; rz *= far;
      const ox = m0 * outward[0] + m1 * outward[1] + m2 * outward[2];
      const oy = m3 * outward[0] + m4 * outward[1] + m5 * outward[2];
      const oz = m6 * outward[0] + m7 * outward[1] + m8 * outward[2];

      let fill: string;
      if (Math.hypot(gx, gy) < 0.2) {
        // Too narrow on the screen for a gradient: the one colour of half way across it.
        let wx = tx + ox, wy = ty + oy, wz = tz + oz;
        const size = 1 / (Math.hypot(wx, wy, wz) || 1);
        wx *= size; wy *= size; wz *= size;
        const twice = 2 * (rx * wx + ry * wy + rz * wz);
        look(rx - wx * twice, ry - wy * twice, rz - wz * twice, tone);
        const light = 1 - bevel.cut * 0.25;
        fill = rgb(Math.round(tone[0] * light), Math.round(tone[1] * light), Math.round(tone[2] * light));
      } else {
        // What it reflects at each stop across it, as the surface turns from
        // the face's way towards the way out.
        const reflection = bnode.reflection ??= this.#reflection('fillet', FILLET_STOPS);
        run(reflection, bx, by, bx + gx, by + gy);
        const { turns } = bnode;
        for (let i = 0, j = 0; i < FILLET_STOPS.length; i++, j += 3) {
          const cos = turns[j], sin = turns[j + 1], light = turns[j + 2];
          let wx = tx * cos + ox * sin, wy = ty * cos + oy * sin, wz = tz * cos + oz * sin;
          const size = 1 / (Math.hypot(wx, wy, wz) || 1);
          wx *= size; wy *= size; wz *= size;
          const twice = 2 * (rx * wx + ry * wy + rz * wz);
          look(rx - wx * twice, ry - wy * twice, rz - wz * twice, tone);
          tint(reflection, i, Math.round(tone[0] * light), Math.round(tone[1] * light), Math.round(tone[2] * light));
        }
        fill = reflection.fill;
      }
      if (fill !== bnode.fill) {
        bnode.fill = fill;
        bnode.polygon.setAttribute('fill', fill);
        bnode.polygon.setAttribute('stroke', fill);
      }
    }
    return shown;
  }

  // A gradient for a plated surface to reflect in, with stops at `offsets`.
  #reflection(name: string, offsets: readonly number[]): Reflection {
    // Its ends start as plain numbers, so that they are in pixels and stay so.
    const gradient = el('linearGradient', {
      id: `${name}-${this.#gradients.childElementCount}`, gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: 0, y2: 0,
    });
    const stops = offsets.map((offset) => el('stop', { offset }));
    gradient.append(...stops);
    this.#gradients.append(gradient);
    return {
      fill: `url(#${gradient.id})`,
      stops: stops.map((stop) => stop.style),
      ends: [gradient.x1.baseVal, gradient.y1.baseVal, gradient.x2.baseVal, gradient.y2.baseVal],
      // Neither a colour nor a place that anything is: so that the first of each is written.
      colours: new Int32Array(offsets.length).fill(-1),
      at: new Int32Array(4).fill(-(2 ** 31)),
    };
  }

  // Take a face out of the picture: an inner one, which is no more than
  // itself and its flat plate.
  #leaveOut(node: FaceNode): void {
    if (node.shown) {
      node.shown = false;
      node.body.style.display = 'none';
    }
    if (node.plate) this.#hideTile(node.plate);
  }

  #hideTile(node: TileNode): TileMode {
    if (node.mode !== 'hidden') {
      node.mode = 'hidden';
      node.top.style.display = node.side.style.display = node.under.style.display = 'none';
    }
    if (node.tex?.shown) {
      node.tex.shown = false;
      show(node.tex.group, false);
    }
    this.#hideTileTexRim(node.tex?.rim);
    this.#hideTileChamfer(node);
    return 'hidden';
  }

  // SVG transforms are flat, so approximate the perspective at the mark's
  // own spot: where its centre lands, and how a small step along and down
  // the sticker moves on screen. Also orient the clear die-cut vinyl
  // sticker's sheen and edge catch-light to the light direction.
  #layDecal(
    node: DecalNode,
    decal: Decal,
    plated: boolean,
    world: Mat3,
    lit: number,
    screen: Projector,
    captureHtml?: Omit<HtmlStickerDecalDraw, 'orderIndex' | 'opacity'>[],
  ): void {
    const origin = plated ? decal.platedOrigin : decal.origin;
    const step = 0.1, k = step * DECAL_SCALE;
    const o = screen(origin);
    const a = screen(add(origin, scale(decal.across, step)));
    const d = screen(add(origin, scale(decal.down, step)));
    const ma = (a[0] - o[0]) / k;
    const mb = (a[1] - o[1]) / k;
    const mc = (d[0] - o[0]) / k;
    const md = (d[1] - o[1]) / k;
    const me = o[0];
    const mf = o[1];
    node.group.setAttribute(
      'transform',
      `matrix(${ma.toFixed(4)} ${mb.toFixed(4)} ${mc.toFixed(4)} ${md.toFixed(4)} ${me.toFixed(4)} ${mf.toFixed(4)})`,
    );
    let dx = -0.6, dy = -0.8;
    let s0 = 0, s1 = 0, s2 = 0;
    if (node.film) {
      const lx = dot(mat3.apply(world, decal.across), LIGHT);
      const ly = dot(mat3.apply(world, decal.down), LIGHT);
      const len = Math.hypot(lx, ly);
      if (len > 1e-4) { dx = lx / len; dy = ly / len; }
      const bevel = 3.0;
      node.film.highlight.setAttribute('transform', `translate(${(-dx * bevel).toFixed(2)} ${(-dy * bevel).toFixed(2)})`);
      node.film.shadow.setAttribute('transform', `translate(${(dx * bevel).toFixed(2)} ${(dy * bevel).toFixed(2)})`);
      const r = node.film.radius;
      node.film.sheen.setAttribute('x1', (dx * r).toFixed(1));
      node.film.sheen.setAttribute('y1', (dy * r).toFixed(1));
      node.film.sheen.setAttribute('x2', (-dx * r).toFixed(1));
      node.film.sheen.setAttribute('y2', (-dy * r).toFixed(1));
      const dark = this.isDarkSurface;
      const outline = this.#theme === 'custom' ? (this.#custom.logoOutline ?? 1) : 1;
      const sheenScale = Math.min(1, clamp(outline, 0, 2));
      s0 = (dark ? 0.008 + 0.016 * lit : 0.03 + 0.05 * lit) * sheenScale;
      s1 = (dark ? 0.004 : 0.015) * sheenScale;
      s2 = (dark ? 0.006 : 0.025) * sheenScale;
      node.film.sheen.children[0].setAttribute('stop-opacity', s0.toFixed(3));
      node.film.sheen.children[1].setAttribute('stop-opacity', s1.toFixed(3));
      node.film.sheen.children[2].setAttribute('stop-opacity', s2.toFixed(3));
    }
    if (captureHtml) {
      const artRadius = 'svg' in decal
        ? Math.hypot(decal.width * 0.5, decal.height * 0.5) * DECAL_SCALE
        : decal.size * Math.max(1, decal.text.length * 0.5) * DECAL_SCALE;
      const boundR = Math.max(node.film?.radius ?? 0, artRadius) + 12;
      const spanX = (Math.abs(ma) + Math.abs(mc)) * boundR;
      const spanY = (Math.abs(mb) + Math.abs(md)) * boundR;
      const style = this.#decalStyle;
      captureHtml.push({
        decal,
        cutoutPath: node.film?.cutoutPath ?? null,
        cutoutRadius: node.film?.radius ?? 0,
        a: ma,
        b: mb,
        c: mc,
        d: md,
        e: me,
        f: mf,
        minX: me - spanX,
        maxX: me + spanX,
        minY: mf - spanY,
        maxY: mf + spanY,
        dx,
        dy,
        sheenStop0: s0,
        sheenStop1: s1,
        sheenStop2: s2,
        color: style.color,
        filmColor: style.filmColor,
        shadowStroke: style.shadowStroke,
        highlightStroke: style.highlightStroke,
        edgeStroke: style.edgeStroke,
      });
    }
  }

  // Rotation and translation taking a piece's own coordinates to view space.
  #placement(piece: Piece, p: number): { world: Mat3; shift: Vec3 } {
    const { toView, layerView, axis, explode, staged, offset } = this.#last;
    const part = staged?.[p];
    if (part?.world && part.shift) {
      return { world: part.world, shift: offset ? add(part.shift, offset) : part.shift };
    }
    const { radii } = this.#puzzle;
    const layer = layerView[piece.pos[axis] + radii[axis]];
    const spread = part ? part.spread : explode;
    let world = mat3.mul(layer, piece.rot);
    let shift = spread ? mat3.apply(layer, this.#puzzle.spreadOffset(piece.pos, spread)) : NONE;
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

  // Exact back-to-front painter's order for arbitrary free-flying/resting convex
  // pieces (broken cube / repair). Uses 2D AABB overlap filtering, exact convex
  // separating-plane tests across face planes, a ray-polyhedron tiebreaker for
  // skew-edge crossings, and Kahn's topological sort — eliminating SVG z-clipping
  // between stacked or neighboring wedges of uneven size.
  #freeformPaintOrder(pieces: readonly Piece[]): number[] {
    const n = pieces.length;
    // Bitmask Kahn's topological sort handles up to 31 pieces (3×3×3 = 26).
    // For larger puzzles (5×5×5 = 98 pieces), bare-minimum centroid depth sort
    // stays O(n log n) at 60fps.
    if (n > 31) {
      const d2 = new Float64Array(n);
      const order: number[] = new Array(n);
      for (let p = 0; p < n; p++) {
        const { world, shift } = this.#placement(pieces[p], p);
        const mid = this.#middles[p];
        const cx = world[0] * mid[0] + world[1] * mid[1] + world[2] * mid[2] + shift[0];
        const cy = world[3] * mid[0] + world[4] * mid[1] + world[5] * mid[2] + shift[1];
        const cz = world[6] * mid[0] + world[7] * mid[1] + world[8] * mid[2] + shift[2];
        const dz = cz - CAMERA;
        d2[p] = cx * cx + cy * cy + dz * dz;
        order[p] = p;
      }
      order.sort((a, b) => d2[b] - d2[a]);
      return order;
    }
    const focal = this.focal || 1;
    const verts: Vec3[][] = new Array(n);
    const planes: { nx: number; ny: number; nz: number; d: number; eyeSide: number }[][] = new Array(n);
    const minX = new Float64Array(n);
    const maxX = new Float64Array(n);
    const minY = new Float64Array(n);
    const maxY = new Float64Array(n);
    const d2 = new Float64Array(n);

    for (let p = 0; p < n; p++) {
      const piece = pieces[p];
      const { world, shift } = this.#placement(piece, p);
      const m0 = world[0], m1 = world[1], m2 = world[2];
      const m3 = world[3], m4 = world[4], m5 = world[5];
      const m6 = world[6], m7 = world[7], m8 = world[8];
      const sx = shift[0], sy = shift[1], sz = shift[2];

      const mid = this.#middles[p];
      const cx = m0 * mid[0] + m1 * mid[1] + m2 * mid[2] + sx;
      const cy = m3 * mid[0] + m4 * mid[1] + m5 * mid[2] + sy;
      const cz = m6 * mid[0] + m7 * mid[1] + m8 * mid[2] + sz;
      const dz = cz - CAMERA;
      d2[p] = cx * cx + cy * cy + dz * dz;

      const corners = this.#corners[p];
      const pv: Vec3[] = new Array(corners.length);
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < corners.length; i++) {
        const v = corners[i];
        const vx = m0 * v[0] + m1 * v[1] + m2 * v[2] + sx;
        const vy = m3 * v[0] + m4 * v[1] + m5 * v[2] + sy;
        const vz = m6 * v[0] + m7 * v[1] + m8 * v[2] + sz;
        pv[i] = [vx, vy, vz];
        const s = focal / Math.max(0.5, CAMERA - vz);
        const px = vx * s;
        const py = -vy * s;
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      verts[p] = pv;
      // Pad 2D AABB slightly for raised plastic plates & stickers.
      minX[p] = x0 - 3;
      maxX[p] = x1 + 3;
      minY[p] = y0 - 3;
      maxY[p] = y1 + 3;

      const pPlanes: { nx: number; ny: number; nz: number; d: number; eyeSide: number }[] = new Array(piece.faces.length);
      for (let f = 0; f < piece.faces.length; f++) {
        const face = piece.faces[f];
        const fn = face.normal;
        const nx = m0 * fn[0] + m1 * fn[1] + m2 * fn[2];
        const ny = m3 * fn[0] + m4 * fn[1] + m5 * fn[2];
        const nz = m6 * fn[0] + m7 * fn[1] + m8 * fn[2];
        const fv = face.verts[0];
        const px = m0 * fv[0] + m1 * fv[1] + m2 * fv[2] + sx;
        const py = m3 * fv[0] + m4 * fv[1] + m5 * fv[2] + sy;
        const pz = m6 * fv[0] + m7 * fv[1] + m8 * fv[2] + sz;
        const d = nx * px + ny * py + nz * pz;
        pPlanes[f] = { nx, ny, nz, d, eyeSide: nz * CAMERA - d };
      }
      planes[p] = pPlanes;
    }

    const rayDepth = (p: number, rx: number, ry: number): number => {
      let tEnter = 0;
      let tExit = Infinity;
      const pp = planes[p];
      for (let f = 0; f < pp.length; f++) {
        const pl = pp[f];
        const den = pl.nx * rx + pl.ny * ry - pl.nz; // ray = [rx, ry, -1]
        if (Math.abs(den) < 1e-8) {
          if (pl.eyeSide > 1e-4) return Infinity;
        } else {
          const t = -pl.eyeSide / den;
          if (den < 0) {
            if (t > tEnter) tEnter = t;
          } else {
            if (t < tExit) tExit = t;
          }
          if (tEnter > tExit + 1e-4) return Infinity;
        }
      }
      return tExit > 0 ? tEnter : Infinity;
    };

    // Adjacency bitmasks: bit `v` in `after[u]` means `u` is behind `v` (draw `u` first).
    const after = new Int32Array(n);
    const inDeg = new Int32Array(n);
    const addEdge = (behind: number, front: number) => {
      const bit = 1 << front;
      if ((after[behind] & bit) === 0) {
        after[behind] |= bit;
        inDeg[front]++;
      }
    };

    for (let a = 0; a < n; a++) {
      const va = verts[a], pa = planes[a];
      for (let b = a + 1; b < n; b++) {
        if (maxX[a] < minX[b] || maxX[b] < minX[a] || maxY[a] < minY[b] || maxY[b] < minY[a]) continue;

        const vb = verts[b], pb = planes[b];
        let bestMargin = -Infinity;
        let aBehindB = false;

        // Test all face planes of A against vertices of B.
        for (let f = 0; f < pa.length; f++) {
          const pl = pa[f];
          if (Math.abs(pl.eyeSide) < 1e-3) continue;
          let margin = Infinity;
          for (let i = 0; i < vb.length; i++) {
            const v = vb[i];
            const dist = pl.nx * v[0] + pl.ny * v[1] + pl.nz * v[2] - pl.d;
            if (dist < margin) margin = dist;
          }
          if (margin > bestMargin) {
            bestMargin = margin;
            aBehindB = pl.eyeSide > 0;
          }
        }

        // Test all face planes of B against vertices of A.
        for (let f = 0; f < pb.length; f++) {
          const pl = pb[f];
          if (Math.abs(pl.eyeSide) < 1e-3) continue;
          let margin = Infinity;
          for (let i = 0; i < va.length; i++) {
            const v = va[i];
            const dist = pl.nx * v[0] + pl.ny * v[1] + pl.nz * v[2] - pl.d;
            if (dist < margin) margin = dist;
          }
          if (margin > bestMargin) {
            bestMargin = margin;
            aBehindB = pl.eyeSide < 0;
          }
        }

        if (bestMargin >= -0.025) {
          addEdge(aBehindB ? a : b, aBehindB ? b : a);
          continue;
        }

        // Rare skew-edge visual crossing: sample rays through the 2D overlap box
        // to compare exact polyhedron front depths at shared screen pixels.
        const ox0 = Math.max(minX[a], minX[b]);
        const ox1 = Math.min(maxX[a], maxX[b]);
        const oy0 = Math.max(minY[a], minY[b]);
        const oy1 = Math.min(maxY[a], maxY[b]);
        const mx = (ox0 + ox1) * 0.5;
        const my = (oy0 + oy1) * 0.5;
        const dx = (ox1 - ox0) * 0.25;
        const dy = (oy1 - oy0) * 0.25;
        let resolved = false;
        const probes = [
          [mx, my],
          [mx - dx, my],
          [mx + dx, my],
          [mx, my - dy],
          [mx, my + dy],
        ];
        for (let k = 0; k < probes.length; k++) {
          const rx = probes[k][0] / focal;
          const ry = -probes[k][1] / focal;
          const ta = rayDepth(a, rx, ry);
          const tb = rayDepth(b, rx, ry);
          if (ta < Infinity && tb < Infinity && Math.abs(ta - tb) > 1e-4) {
            addEdge(ta > tb ? a : b, ta > tb ? b : a);
            resolved = true;
            break;
          }
        }
        if (!resolved) {
          addEdge(d2[a] >= d2[b] ? a : b, d2[a] >= d2[b] ? b : a);
        }
      }
    }

    // Kahn's topological sort: farthest ready piece first; break any rare cycle by
    // lowest remaining in-degree then farthest centroid.
    const placed = new Uint8Array(n);
    const order: number[] = new Array(n);
    for (let k = 0; k < n; k++) {
      let pick = -1;
      let bestDeg = Infinity;
      let bestD2 = -1;
      for (let i = 0; i < n; i++) {
        if (placed[i]) continue;
        const deg = inDeg[i];
        if (deg < bestDeg || (deg === bestDeg && d2[i] > bestD2)) {
          bestDeg = deg;
          bestD2 = d2[i];
          pick = i;
        }
      }
      placed[pick] = 1;
      order[k] = pick;
      let mask = after[pick];
      for (let v = 0; mask; v++, mask >>>= 1) {
        if (mask & 1) inDeg[v]--;
      }
    }
    return order;
  }

  // Back-to-front list of piece indices for an eye at `eye` (grid coordinates).
  #paintOrder(axis: number, layerRot: readonly Mat3[], eye: Vec3, explode: number): number[] {
    const b = (axis + 1) % 3, c = (axis + 2) % 3;
    const { axisCuts, axisLayers, radii, dims } = this.#puzzle;
    // Far side first; if the eye is aligned with a slab, that slab goes last.
    const walk = (ax: number, e: number): number[] => {
      const cuts = axisCuts[ax], layers = axisLayers[ax], radius = radii[ax], size = dims[ax];
      const step = radius ? explode / radius : 0;
      let pivot = 0;
      while (pivot < cuts.length && e > cuts[pivot] + (pivot - radius + 0.5) * step) pivot++;
      const out: number[] = [];
      for (let i = 0; i < pivot; i++) out.push(layers[i]);
      for (let i = size - 1; i > pivot; i--) out.push(layers[i]);
      out.push(layers[pivot]);
      return out;
    };
    const at = new Map(this.#puzzle.pieces.map((piece, p) => [piece.pos.join(), p]));
    const order: number[] = [];
    for (const i of walk(axis, eye[axis])) {
      const local = mat3.apply(mat3.transpose(layerRot[i + radii[axis]]), eye);
      for (const j of walk(b, local[b])) for (const k of walk(c, local[c])) {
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

  // For tools that draw over the pieces: the element a piece is drawn in, and
  // where points on its face `f` (in the piece's own coordinates) land on the
  // screen as it was drawn last, or null while that face is turned away.
  pieceGroup(p: number): SVGGElement { return this.#nodes[p].group; }
  onFace(p: number, f: number, points: readonly Vec3[]): Vec2[] | null {
    const piece = this.#puzzle.pieces[p], face = piece.faces[f];
    const { world, shift } = this.#placement(piece, p);
    const anchor = add(mat3.apply(world, face.verts[0]), shift);
    if (dot(mat3.apply(world, face.normal), sub(EYE, anchor)) <= 0) return null;
    return points.map((v) => this.project(add(mat3.apply(world, v), shift)));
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
    return this.screenTravel(point, cross(AXES[axis], point));
  }

  // How far across the screen (pixels per cubie) a grid point goes, moved along `along`.
  screenTravel(point: Vec3, along: Vec3): Vec2 {
    const { toView } = this.#last;
    const step = 1e-3;
    const a = this.project(mat3.apply(toView, point));
    const b = this.project(mat3.apply(toView, add(point, scale(along, step))));
    return [(b[0] - a[0]) / step, (b[1] - a[1]) / step];
  }
}
