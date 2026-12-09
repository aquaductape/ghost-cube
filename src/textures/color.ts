// Perceptually uniform OKLCH colour engine (Björn Ottosson's OKLab/OKLCH)
// plus CSS Color Level 4 feature detection, automatic cube colour fallbacks,
// and full opaque colour-space conversions (no alpha) for the colour picker.

import { clamp } from '../math';

export type Rgb = readonly [number, number, number];
export type Vec3Color = readonly [number, number, number];

export interface Oklch {
  readonly l: number;   // perceptual lightness 0..1
  readonly c: number;   // chroma >= 0
  readonly h: number;   // hue angle in degrees 0..360
}

export interface Oklab {
  readonly l: number;   // perceptual lightness 0..1
  readonly a: number;   // green (-0.4) to red (+0.4)
  readonly b: number;   // blue (-0.4) to yellow (+0.4)
}

export type CubeColorMode = 'oklch' | 'p3' | 'srgb';

export interface CssColorSupport {
  readonly oklch: boolean;
  readonly oklab: boolean;
  readonly oklabGradient: boolean;
  readonly p3: boolean;
  readonly srgb: boolean;
  readonly srgbLinear: boolean;
  readonly a98: boolean;
  readonly prophoto: boolean;
  readonly rec2020: boolean;
  readonly xyzD65: boolean;
  readonly xyzD50: boolean;
  readonly lch: boolean;
  readonly lab: boolean;
  readonly hwb: boolean;
  readonly lightDark: boolean;
  readonly wideGamut: boolean;
  readonly cubeMode: CubeColorMode;
  readonly fallbackActive: boolean;
}

function supportsCss(prop: string, value: string): boolean {
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false;
  try {
    return CSS.supports(prop, value);
  } catch {
    return false;
  }
}

function computeCubeMode(oklch: boolean, p3: boolean): CubeColorMode {
  if (oklch) return 'oklch';
  if (p3) return 'p3';
  return 'srgb';
}

export function detectCssColorSupport(): CssColorSupport {
  const oklch = supportsCss('color', 'oklch(50% 0.1 180)');
  const oklab = supportsCss('color', 'oklab(50% 0.1 0.1)');
  const oklabGradient = oklch && oklab && supportsCss(
    'background-image',
    'linear-gradient(to right in oklab, oklch(50% 0.1 0), oklch(50% 0.1 180))',
  );
  const p3 = supportsCss('color', 'color(display-p3 0.5 0.5 0.5)');
  const srgb = supportsCss('color', 'color(srgb 0.5 0.5 0.5)');
  const srgbLinear = supportsCss('color', 'color(srgb-linear 0.5 0.5 0.5)');
  const a98 = supportsCss('color', 'color(a98-rgb 0.5 0.5 0.5)');
  const prophoto = supportsCss('color', 'color(prophoto-rgb 0.5 0.5 0.5)');
  const rec2020 = supportsCss('color', 'color(rec2020 0.5 0.5 0.5)');
  const xyzD65 = supportsCss('color', 'color(xyz-d65 0.5 0.5 0.5)');
  const xyzD50 = supportsCss('color', 'color(xyz-d50 0.5 0.5 0.5)');
  const lch = supportsCss('color', 'lch(50% 40 180)');
  const lab = supportsCss('color', 'lab(50% 20 20)');
  const hwb = supportsCss('color', 'hwb(180 20% 20%)');
  const lightDark = supportsCss('color', 'light-dark(#ffffff, #000000)');
  const wideGamut = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(color-gamut: p3)').matches;
  const cubeMode = computeCubeMode(oklch, p3);
  return {
    oklch,
    oklab,
    oklabGradient,
    p3,
    srgb,
    srgbLinear,
    a98,
    prophoto,
    rec2020,
    xyzD65,
    xyzD50,
    lch,
    lab,
    hwb,
    lightDark,
    wideGamut,
    cubeMode,
    fallbackActive: cubeMode !== 'oklch',
  };
}

const DETECTED_SUPPORT: CssColorSupport = detectCssColorSupport();
let activeSupport: CssColorSupport = DETECTED_SUPPORT;

// Live feature-detection snapshot checked once on page load.
export const CSS_COLOR_SUPPORT: CssColorSupport = DETECTED_SUPPORT;

export function getCssColorSupport(): CssColorSupport {
  return activeSupport;
}

// Override detected CSS colour support (used by tests and fallback inspection).
export function setCssColorSupportOverride(override: Partial<CssColorSupport> | null): CssColorSupport {
  if (!override) {
    activeSupport = DETECTED_SUPPORT;
  } else {
    const merged = { ...DETECTED_SUPPORT, ...override };
    const cubeMode = override.cubeMode ?? computeCubeMode(merged.oklch, merged.p3);
    activeSupport = { ...merged, cubeMode, fallbackActive: cubeMode !== 'oklch' };
  }
  CACHE.clear();
  return activeSupport;
}

// ───── Hex & sRGB transfer helpers ─────

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value.trim());
}

export function parseHex(hex: string): Rgb {
  const m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(hex.trim());
  if (!m) return [229, 190, 92];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function hexAlpha(hex: string): number {
  const m = /^#[0-9a-f]{6}([0-9a-f]{2})$/i.exec(hex.trim());
  return m ? parseInt(m[1], 16) / 255 : 1;
}

export function stripHexAlpha(hex: string): string {
  const m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(hex.trim());
  return m ? `#${m[1].toLowerCase()}` : '#e5be5c';
}

export function withHexAlpha(hex: string, alpha: number): string {
  const base = stripHexAlpha(hex);
  const aa = clamp(Math.round(clamp(alpha, 0, 1) * 255), 0, 255);
  return aa >= 255 ? base : `${base}${aa.toString(16).padStart(2, '0')}`;
}

export function compositeHex(fgHex: string, bgHex: string): string {
  const a = hexAlpha(fgHex);
  if (a >= 0.996) return stripHexAlpha(fgHex);
  const [fr, fg, fb] = parseHex(fgHex);
  const [br, bg, bb] = parseHex(bgHex);
  return rgbToHex(br + (fr - br) * a, bg + (fg - bg) * a, bb + (fb - bb) * a);
}

export function rgbToHex(r: number, g: number, b: number): string {
  const hx = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${hx(r)}${hx(g)}${hx(b)}`;
}

function srgb01ToLinear(s: number): number {
  const sign = s < 0 ? -1 : 1;
  const a = Math.abs(s);
  return a <= 0.04045 ? s / 12.92 : sign * (((a + 0.055) / 1.055) ** 2.4);
}

function linearToSrgb01(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  return a <= 0.0031308 ? 12.92 * x : sign * (1.055 * (a ** (1 / 2.4)) - 0.055);
}

const srgbToLinear = (c: number): number => srgb01ToLinear(c / 255);
const linearToSrgb = (x: number): number => Math.round(clamp(linearToSrgb01(clamp(x, 0, 1)), 0, 1) * 255);

// ───── 3×3 matrix utilities & W3C CSS Color 4 matrices ─────

type Mat3Color = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
];

function mul3(m: Mat3Color, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ];
}

const LIN_SRGB_TO_XYZ65: Mat3Color = [
  0.4123907992659595, 0.357584339383878, 0.1804807884018343,
  0.21263900587151036, 0.715168678767756, 0.07219231536073371,
  0.01933081871559185, 0.11919477979462599, 0.9505321522496607,
];

const XYZ65_TO_LIN_SRGB: Mat3Color = [
  3.2409699419045213, -1.5373831775700935, -0.4986107602930033,
  -0.9692436362808798, 1.8759675015077206, 0.04155505740717561,
  0.05563007969699361, -0.20397695888897657, 1.0569715142428786,
];

const XYZ65_TO_XYZ50: Mat3Color = [
  1.0479298208405488, 0.022946793341019088, -0.05019222954313557,
  0.029627815688159344, 0.990434484573249, -0.01707382502938514,
  -0.009243058152591178, 0.015055144896577895, 0.7518742899580008,
];

const XYZ50_TO_XYZ65: Mat3Color = [
  0.9554734527042182, -0.023098536874261423, 0.0632593086610217,
  -0.028369706963208136, 1.0099954580058226, 0.021041398966943008,
  0.012314001688319899, -0.020507696433477912, 1.3303659366080753,
];

const LIN_P3_TO_XYZ65: Mat3Color = [
  0.4865709486482162, 0.26566769316909306, 0.1982172852343625,
  0.2289745640697488, 0.6917385218365064, 0.079286914093745,
  0, 0.04511338185890264, 1.043944368900976,
];

const XYZ65_TO_LIN_P3: Mat3Color = [
  2.493496911941425, -0.9313836179191239, -0.40271078445071684,
  -0.8294889695615747, 1.7626640603183463, 0.023624685841943577,
  0.03584583024378447, -0.07617238926804182, 0.9568845240076872,
];

const LIN_A98_TO_XYZ65: Mat3Color = [
  0.5766690429101305, 0.1855582379065463, 0.1882286462349947,
  0.29734497525053605, 0.6273635662554661, 0.07529145849399788,
  0.02703136138641234, 0.07068885253582723, 0.9913375368376388,
];

const XYZ65_TO_LIN_A98: Mat3Color = [
  2.0415879038107465, -0.5650069742788596, -0.34473135077832956,
  -0.9692436362808798, 1.8759675015077206, 0.04155505740717561,
  0.013444280632031142, -0.11836239223101838, 1.0151749943912054,
];

const LIN_PROPHOTO_TO_XYZ50: Mat3Color = [
  0.7977604896723027, 0.13518583717574031, 0.0313493495815248,
  0.2880711282292934, 0.7118432178101014, 0.00008565396060525902,
  0, 0, 0.8251046025104601,
];

const XYZ50_TO_LIN_PROPHOTO: Mat3Color = [
  1.3457989731028281, -0.25558010007997534, -0.05110628506753401,
  -0.5446224939028347, 1.5082327413132781, 0.02053603239147973,
  0, 0, 1.2119675456389454,
];

const LIN_REC2020_TO_XYZ65: Mat3Color = [
  0.6369580483012914, 0.14461690358620832, 0.1688809751641721,
  0.2627002120112671, 0.6779980715188708, 0.05930171646986196,
  0, 0.028072693049087428, 1.060985057710791,
];

const XYZ65_TO_LIN_REC2020: Mat3Color = [
  1.7166511879712674, -0.35567078377639233, -0.25336628137365974,
  -0.6666843518324892, 1.6164812366349395, 0.01576854581391113,
  0.017639857445310783, -0.042770613257808524, 0.9421031212354738,
];

const D50_WHITE: Vec3Color = [0.9642956764295677, 1, 0.8251046025104602];
const LAB_EPS = 216 / 24389;
const LAB_KAPPA = 24389 / 27;

const A98_GAMMA = 563 / 256;
const a98ToLinear = (c: number): number => Math.sign(c) * (Math.abs(c) ** A98_GAMMA);
const linearToA98 = (c: number): number => Math.sign(c) * (Math.abs(c) ** (1 / A98_GAMMA));

const prophotoToLinear = (c: number): number => {
  const a = Math.abs(c);
  return a <= 16 / 512 ? c / 16 : Math.sign(c) * (a ** 1.8);
};
const linearToProphoto = (c: number): number => {
  const a = Math.abs(c);
  return a >= 1 / 512 ? Math.sign(c) * (a ** (1 / 1.8)) : 16 * c;
};

const REC2020_ALPHA = 1.09929682680944;
const REC2020_BETA = 0.018053968510807;
const rec2020ToLinear = (c: number): number => {
  const a = Math.abs(c);
  return a < REC2020_BETA * 4.5 ? c / 4.5 : Math.sign(c) * (((a + REC2020_ALPHA - 1) / REC2020_ALPHA) ** (1 / 0.45));
};
const linearToRec2020 = (c: number): number => {
  const a = Math.abs(c);
  return a > REC2020_BETA ? Math.sign(c) * (REC2020_ALPHA * (a ** 0.45) - (REC2020_ALPHA - 1)) : 4.5 * c;
};

// ───── OKLab / OKLCH core ─────

export function linearRgbToOklab(lr: number, lg: number, lb: number): Oklab {
  const l_ = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m_ = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s_ = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return {
    l: clamp(0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_, 0, 1),
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  };
}

export function oklabToOklch(lab: Oklab): Oklch {
  const c = Math.hypot(lab.a, lab.b);
  const h = c < 1e-6 ? 0 : ((Math.atan2(lab.b, lab.a) * 180) / Math.PI + 360) % 360;
  return { l: clamp(lab.l, 0, 1), c, h };
}

export function oklchToOklab(l: number, c: number, h: number): Oklab {
  const rad = (h * Math.PI) / 180;
  return { l: clamp(l, 0, 1), a: c * Math.cos(rad), b: c * Math.sin(rad) };
}

export function rgbToOklab(r: number, g: number, b: number): Oklab {
  return linearRgbToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
}

export function rgbToOklch(r: number, g: number, b: number): Oklch {
  return oklabToOklch(rgbToOklab(r, g, b));
}

export function hexToOklch(hex: string): Oklch {
  const [r, g, b] = parseHex(hex);
  return rgbToOklch(r, g, b);
}

function oklabToLinearRgb(l: number, a: number, b: number): [number, number, number] {
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.2914855480 * b;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  return [
    +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3,
  ];
}

function oklchToLinearRgb(l: number, c: number, h: number): [number, number, number] {
  const rad = (h * Math.PI) / 180;
  return oklabToLinearRgb(l, c * Math.cos(rad), c * Math.sin(rad));
}

function oklchToLinearP3(l: number, c: number, h: number): [number, number, number] {
  const [lr, lg, lb] = oklchToLinearRgb(l, c, h);
  const [x, y, z] = mul3(LIN_SRGB_TO_XYZ65, lr, lg, lb);
  return mul3(XYZ65_TO_LIN_P3, x, y, z);
}

const inGamut = (r: number, g: number, b: number): boolean =>
  r >= -1e-4 && r <= 1.0001 && g >= -1e-4 && g <= 1.0001 && b >= -1e-4 && b <= 1.0001;

// Convert OKLCH to gamut-mapped sRGB [0..255], reducing chroma along constant
// (L, H) if out of sRGB gamut so hue never shifts.
export function oklchToRgb(l: number, c: number, h: number): [number, number, number] {
  const lc = clamp(l, 0, 1);
  if (lc <= 0) return [0, 0, 0];
  if (lc >= 1) return [255, 255, 255];
  let [r, g, b] = oklchToLinearRgb(lc, Math.max(0, c), h);
  if (!inGamut(r, g, b)) {
    let lo = 0, hi = Math.max(0, c);
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) * 0.5;
      const [mr, mg, mb] = oklchToLinearRgb(lc, mid, h);
      if (inGamut(mr, mg, mb)) lo = mid;
      else hi = mid;
    }
    [r, g, b] = oklchToLinearRgb(lc, lo, h);
  }
  return [linearToSrgb(r), linearToSrgb(g), linearToSrgb(b)];
}

// Convert OKLCH to gamut-mapped Display P3 [0..1], used for tier-2 cube fallback.
export function oklchToP3(l: number, c: number, h: number): [number, number, number] {
  const lc = clamp(l, 0, 1);
  if (lc <= 0) return [0, 0, 0];
  if (lc >= 1) return [1, 1, 1];
  let [r, g, b] = oklchToLinearP3(lc, Math.max(0, c), h);
  if (!inGamut(r, g, b)) {
    let lo = 0, hi = Math.max(0, c);
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) * 0.5;
      const [mr, mg, mb] = oklchToLinearP3(lc, mid, h);
      if (inGamut(mr, mg, mb)) lo = mid;
      else hi = mid;
    }
    [r, g, b] = oklchToLinearP3(lc, lo, h);
  }
  return [
    clamp(linearToSrgb01(clamp(r, 0, 1)), 0, 1),
    clamp(linearToSrgb01(clamp(g, 0, 1)), 0, 1),
    clamp(linearToSrgb01(clamp(b, 0, 1)), 0, 1),
  ];
}

export function oklchToHex(l: number, c: number, h: number): string {
  const [r, g, b] = oklchToRgb(l, c, h);
  return rgbToHex(r, g, b);
}

export function oklabToHex(l: number, a: number, b: number): string {
  const ok = oklabToOklch({ l, a, b });
  return oklchToHex(ok.l, ok.c, ok.h);
}

// Gamut-map arbitrary linear sRGB coordinates into sRGB #rrggbb via OKLCH.
function linearSrgbToHex(lr: number, lg: number, lb: number): string {
  if (inGamut(lr, lg, lb)) {
    return rgbToHex(linearToSrgb(lr), linearToSrgb(lg), linearToSrgb(lb));
  }
  const ok = oklabToOklch(linearRgbToOklab(lr, lg, lb));
  return oklchToHex(ok.l, ok.c, ok.h);
}

function xyz65ToHex(x: number, y: number, z: number): string {
  const [lr, lg, lb] = mul3(XYZ65_TO_LIN_SRGB, x, y, z);
  return linearSrgbToHex(lr, lg, lb);
}

function hexToXyz65(hex: string): [number, number, number] {
  const [r, g, b] = parseHex(hex);
  return mul3(LIN_SRGB_TO_XYZ65, srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
}

// ───── HSL / HWB / HSV ─────

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return [0, 0, l * 100];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return [((h % 360) + 360) % 360, s * 100, l * 100];
}

export function hslToRgb(h: number, sPct: number, lPct: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360;
  const s = clamp(sPct, 0, 100) / 100;
  const l = clamp(lPct, 0, 100) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (hn < 60) [r, g, b] = [c, x, 0];
  else if (hn < 120) [r, g, b] = [x, c, 0];
  else if (hn < 180) [r, g, b] = [0, c, x];
  else if (hn < 240) [r, g, b] = [0, x, c];
  else if (hn < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const s = max === 0 ? 0 : d / max;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  return [((h % 360) + 360) % 360, s * 100, max * 100];
}

export function hsvToRgb(h: number, sPct: number, vPct: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360;
  const s = clamp(sPct, 0, 100) / 100;
  const v = clamp(vPct, 0, 100) / 100;
  const c = v * s;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (hn < 60) [r, g, b] = [c, x, 0];
  else if (hn < 120) [r, g, b] = [x, c, 0];
  else if (hn < 180) [r, g, b] = [0, c, x];
  else if (hn < 240) [r, g, b] = [0, x, c];
  else if (hn < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

export function rgbToHwb(r: number, g: number, b: number): [number, number, number] {
  const [h] = rgbToHsv(r, g, b);
  const w = (Math.min(r, g, b) / 255) * 100;
  const bl = (1 - Math.max(r, g, b) / 255) * 100;
  return [h, w, bl];
}

export function hwbToRgb(h: number, wPct: number, bPct: number): [number, number, number] {
  const w = clamp(wPct, 0, 100) / 100;
  const bl = clamp(bPct, 0, 100) / 100;
  if (w + bl >= 1) {
    const gray = Math.round((w / (w + bl)) * 255);
    return [gray, gray, gray];
  }
  const [r, g, b] = hslToRgb(h, 100, 50);
  const scale = 1 - w - bl;
  return [
    Math.round(((r / 255) * scale + w) * 255),
    Math.round(((g / 255) * scale + w) * 255),
    Math.round(((b / 255) * scale + w) * 255),
  ];
}

// ───── CIE Lab / LCH ─────

export function xyz50ToLab(x: number, y: number, z: number): [number, number, number] {
  const f = (t: number) => (t > LAB_EPS ? Math.cbrt(t) : (LAB_KAPPA * t + 16) / 116);
  const fx = f(x / D50_WHITE[0]);
  const fy = f(y / D50_WHITE[1]);
  const fz = f(z / D50_WHITE[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labToXyz50(l: number, a: number, b: number): [number, number, number] {
  const fy = (l + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const xr = fx ** 3 > LAB_EPS ? fx ** 3 : (116 * fx - 16) / LAB_KAPPA;
  const yr = l > LAB_KAPPA * LAB_EPS ? ((l + 16) / 116) ** 3 : l / LAB_KAPPA;
  const zr = fz ** 3 > LAB_EPS ? fz ** 3 : (116 * fz - 16) / LAB_KAPPA;
  return [xr * D50_WHITE[0], yr * D50_WHITE[1], zr * D50_WHITE[2]];
}

export function hexToLab(hex: string): [number, number, number] {
  const [x65, y65, z65] = hexToXyz65(hex);
  const [x50, y50, z50] = mul3(XYZ65_TO_XYZ50, x65, y65, z65);
  return xyz50ToLab(x50, y50, z50);
}

export function labToHex(l: number, a: number, b: number): string {
  const [x50, y50, z50] = labToXyz50(clamp(l, 0, 100), a, b);
  const [x65, y65, z65] = mul3(XYZ50_TO_XYZ65, x50, y50, z50);
  return xyz65ToHex(x65, y65, z65);
}

export function hexToLch(hex: string): [number, number, number] {
  const [l, a, b] = hexToLab(hex);
  const c = Math.hypot(a, b);
  const h = c < 1e-4 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return [l, c, h];
}

export function lchToHex(l: number, c: number, h: number): string {
  const rad = (h * Math.PI) / 180;
  return labToHex(l, Math.max(0, c) * Math.cos(rad), Math.max(0, c) * Math.sin(rad));
}

// ───── All opaque colour formats for the colour picker dropdown (NO alpha) ─────

export type ColorFormatId =
  | 'oklch'
  | 'oklab'
  | 'p3'
  | 'hex'
  | 'rgb'
  | 'hsl'
  | 'hwb'
  | 'hsv'
  | 'lch'
  | 'lab'
  | 'srgb'
  | 'srgb-linear'
  | 'a98-rgb'
  | 'prophoto-rgb'
  | 'rec2020'
  | 'xyz-d65'
  | 'xyz-d50';

export interface ColorChannelSpec {
  readonly key: string;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly decimals: number;
  readonly unit?: '%';
}

export interface ColorFormatSpec {
  readonly id: ColorFormatId;
  readonly shortLabel: string;
  readonly name: string;
  readonly channels: readonly [ColorChannelSpec, ColorChannelSpec, ColorChannelSpec] | null;
}

export const COLOR_FORMATS: readonly ColorFormatSpec[] = [
  {
    id: 'oklch',
    shortLabel: 'OKLCH',
    name: 'OKLCH',
    channels: [
      { key: 'l', label: 'Lightness', min: 0, max: 100, step: 1, decimals: 1, unit: '%' },
      { key: 'c', label: 'Chroma', min: 0, max: 0.4, step: 0.005, decimals: 3 },
      { key: 'h', label: 'Hue', min: 0, max: 360, step: 1, decimals: 1 },
    ],
  },
  {
    id: 'oklab',
    shortLabel: 'OKLAB',
    name: 'OKLAB',
    channels: [
      { key: 'l', label: 'Lightness', min: 0, max: 100, step: 1, decimals: 1, unit: '%' },
      { key: 'a', label: 'Green–Red (a)', min: -0.4, max: 0.4, step: 0.005, decimals: 3 },
      { key: 'b', label: 'Blue–Yellow (b)', min: -0.4, max: 0.4, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'p3',
    shortLabel: 'P3',
    name: 'Display P3',
    channels: [
      { key: 'r', label: 'P3 Red', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'g', label: 'P3 Green', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'b', label: 'P3 Blue', min: 0, max: 1, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'hex',
    shortLabel: 'HEX',
    name: 'HEX',
    channels: null,
  },
  {
    id: 'rgb',
    shortLabel: 'RGB',
    name: 'RGB',
    channels: [
      { key: 'r', label: 'Red', min: 0, max: 255, step: 1, decimals: 0 },
      { key: 'g', label: 'Green', min: 0, max: 255, step: 1, decimals: 0 },
      { key: 'b', label: 'Blue', min: 0, max: 255, step: 1, decimals: 0 },
    ],
  },
  {
    id: 'hsl',
    shortLabel: 'HSL',
    name: 'HSL',
    channels: [
      { key: 'h', label: 'Hue', min: 0, max: 360, step: 1, decimals: 0 },
      { key: 's', label: 'Saturation', min: 0, max: 100, step: 1, decimals: 0, unit: '%' },
      { key: 'l', label: 'Lightness', min: 0, max: 100, step: 1, decimals: 0, unit: '%' },
    ],
  },
  {
    id: 'hwb',
    shortLabel: 'HWB',
    name: 'HWB',
    channels: [
      { key: 'h', label: 'Hue', min: 0, max: 360, step: 1, decimals: 0 },
      { key: 'w', label: 'Whiteness', min: 0, max: 100, step: 1, decimals: 0, unit: '%' },
      { key: 'b', label: 'Blackness', min: 0, max: 100, step: 1, decimals: 0, unit: '%' },
    ],
  },
  {
    id: 'hsv',
    shortLabel: 'HSV',
    name: 'HSV',
    channels: [
      { key: 'h', label: 'Hue', min: 0, max: 360, step: 1, decimals: 0 },
      { key: 's', label: 'Saturation', min: 0, max: 100, step: 1, decimals: 0, unit: '%' },
      { key: 'v', label: 'Value', min: 0, max: 100, step: 1, decimals: 0, unit: '%' },
    ],
  },
  {
    id: 'lch',
    shortLabel: 'LCH',
    name: 'CIE LCH',
    channels: [
      { key: 'l', label: 'Lightness', min: 0, max: 100, step: 1, decimals: 1, unit: '%' },
      { key: 'c', label: 'Chroma', min: 0, max: 150, step: 1, decimals: 1 },
      { key: 'h', label: 'Hue', min: 0, max: 360, step: 1, decimals: 1 },
    ],
  },
  {
    id: 'lab',
    shortLabel: 'LAB',
    name: 'CIE LAB',
    channels: [
      { key: 'l', label: 'Lightness', min: 0, max: 100, step: 1, decimals: 1, unit: '%' },
      { key: 'a', label: 'Green–Red (a)', min: -125, max: 125, step: 1, decimals: 1 },
      { key: 'b', label: 'Blue–Yellow (b)', min: -125, max: 125, step: 1, decimals: 1 },
    ],
  },
  {
    id: 'srgb',
    shortLabel: 'sRGB',
    name: 'sRGB',
    channels: [
      { key: 'r', label: 'sRGB Red', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'g', label: 'sRGB Green', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'b', label: 'sRGB Blue', min: 0, max: 1, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'srgb-linear',
    shortLabel: 'Lin',
    name: 'sRGB Linear',
    channels: [
      { key: 'r', label: 'Linear Red', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'g', label: 'Linear Green', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'b', label: 'Linear Blue', min: 0, max: 1, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'a98-rgb',
    shortLabel: 'A98',
    name: 'A98 RGB',
    channels: [
      { key: 'r', label: 'A98 Red', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'g', label: 'A98 Green', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'b', label: 'A98 Blue', min: 0, max: 1, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'prophoto-rgb',
    shortLabel: 'ProP',
    name: 'ProPhoto RGB',
    channels: [
      { key: 'r', label: 'ProPhoto Red', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'g', label: 'ProPhoto Green', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'b', label: 'ProPhoto Blue', min: 0, max: 1, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'rec2020',
    shortLabel: '2020',
    name: 'Rec. 2020',
    channels: [
      { key: 'r', label: 'Rec. 2020 Red', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'g', label: 'Rec. 2020 Green', min: 0, max: 1, step: 0.005, decimals: 3 },
      { key: 'b', label: 'Rec. 2020 Blue', min: 0, max: 1, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'xyz-d65',
    shortLabel: 'XYZ',
    name: 'XYZ D65',
    channels: [
      { key: 'x', label: 'X (D65)', min: 0, max: 1.1, step: 0.005, decimals: 3 },
      { key: 'y', label: 'Y (D65)', min: 0, max: 1.1, step: 0.005, decimals: 3 },
      { key: 'z', label: 'Z (D65)', min: 0, max: 1.2, step: 0.005, decimals: 3 },
    ],
  },
  {
    id: 'xyz-d50',
    shortLabel: 'XYZ50',
    name: 'XYZ D50',
    channels: [
      { key: 'x', label: 'X (D50)', min: 0, max: 1.1, step: 0.005, decimals: 3 },
      { key: 'y', label: 'Y (D50)', min: 0, max: 1.1, step: 0.005, decimals: 3 },
      { key: 'z', label: 'Z (D50)', min: 0, max: 1.2, step: 0.005, decimals: 3 },
    ],
  },
];

export const COLOR_FORMAT_MAP: Readonly<Record<ColorFormatId, ColorFormatSpec>> =
  Object.fromEntries(COLOR_FORMATS.map((f) => [f.id, f])) as Record<ColorFormatId, ColorFormatSpec>;

export function isColorFormatId(value: string): value is ColorFormatId {
  return value in COLOR_FORMAT_MAP;
}

export function hexToFormatChannels(hex: string, format: Exclude<ColorFormatId, 'hex'>, oklchHint?: Oklch): [number, number, number] {
  const [r, g, b] = parseHex(hex);
  switch (format) {
    case 'oklch': {
      const ok = oklchHint ?? rgbToOklch(r, g, b);
      return [ok.l * 100, ok.c, ok.h];
    }
    case 'oklab': {
      const lab = oklchHint ? oklchToOklab(oklchHint.l, oklchHint.c, oklchHint.h) : rgbToOklab(r, g, b);
      return [lab.l * 100, lab.a, lab.b];
    }
    case 'rgb':
      return [r, g, b];
    case 'hsl':
      return rgbToHsl(r, g, b);
    case 'hwb':
      return rgbToHwb(r, g, b);
    case 'hsv':
      return rgbToHsv(r, g, b);
    case 'lch':
      return hexToLch(hex);
    case 'lab':
      return hexToLab(hex);
    case 'srgb':
      return [r / 255, g / 255, b / 255];
    case 'srgb-linear':
      return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
    case 'p3': {
      const [x, y, z] = mul3(LIN_SRGB_TO_XYZ65, srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
      const [pr, pg, pb] = mul3(XYZ65_TO_LIN_P3, x, y, z);
      return [linearToSrgb01(pr), linearToSrgb01(pg), linearToSrgb01(pb)];
    }
    case 'a98-rgb': {
      const [x, y, z] = mul3(LIN_SRGB_TO_XYZ65, srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
      const [ar, ag, ab] = mul3(XYZ65_TO_LIN_A98, x, y, z);
      return [linearToA98(ar), linearToA98(ag), linearToA98(ab)];
    }
    case 'prophoto-rgb': {
      const [x65, y65, z65] = mul3(LIN_SRGB_TO_XYZ65, srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
      const [x50, y50, z50] = mul3(XYZ65_TO_XYZ50, x65, y65, z65);
      const [pr, pg, pb] = mul3(XYZ50_TO_LIN_PROPHOTO, x50, y50, z50);
      return [linearToProphoto(pr), linearToProphoto(pg), linearToProphoto(pb)];
    }
    case 'rec2020': {
      const [x, y, z] = mul3(LIN_SRGB_TO_XYZ65, srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
      const [rr, rg, rb] = mul3(XYZ65_TO_LIN_REC2020, x, y, z);
      return [linearToRec2020(rr), linearToRec2020(rg), linearToRec2020(rb)];
    }
    case 'xyz-d65':
      return mul3(LIN_SRGB_TO_XYZ65, srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
    case 'xyz-d50': {
      const [x65, y65, z65] = mul3(LIN_SRGB_TO_XYZ65, srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
      return mul3(XYZ65_TO_XYZ50, x65, y65, z65);
    }
  }
}

export function formatChannelsToHex(format: Exclude<ColorFormatId, 'hex'>, values: readonly [number, number, number]): { hex: string; oklch: Oklch } {
  const [c0, c1, c2] = values;
  switch (format) {
    case 'oklch': {
      const l = clamp(c0 / 100, 0, 1);
      const c = Math.max(0, c1);
      const h = ((c2 % 360) + 360) % 360;
      return { hex: oklchToHex(l, c, h), oklch: { l, c, h } };
    }
    case 'oklab': {
      const ok = oklabToOklch({ l: clamp(c0 / 100, 0, 1), a: c1, b: c2 });
      return { hex: oklchToHex(ok.l, ok.c, ok.h), oklch: ok };
    }
    case 'rgb': {
      const hex = rgbToHex(clamp(c0, 0, 255), clamp(c1, 0, 255), clamp(c2, 0, 255));
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'hsl': {
      const [r, g, b] = hslToRgb(c0, c1, c2);
      const hex = rgbToHex(r, g, b);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'hwb': {
      const [r, g, b] = hwbToRgb(c0, c1, c2);
      const hex = rgbToHex(r, g, b);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'hsv': {
      const [r, g, b] = hsvToRgb(c0, c1, c2);
      const hex = rgbToHex(r, g, b);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'lch': {
      const hex = lchToHex(c0, c1, c2);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'lab': {
      const hex = labToHex(c0, c1, c2);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'srgb': {
      const hex = rgbToHex(clamp(c0, 0, 1) * 255, clamp(c1, 0, 1) * 255, clamp(c2, 0, 1) * 255);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'srgb-linear': {
      const hex = linearSrgbToHex(c0, c1, c2);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'p3': {
      const [x, y, z] = mul3(LIN_P3_TO_XYZ65, srgb01ToLinear(c0), srgb01ToLinear(c1), srgb01ToLinear(c2));
      const hex = xyz65ToHex(x, y, z);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'a98-rgb': {
      const [x, y, z] = mul3(LIN_A98_TO_XYZ65, a98ToLinear(c0), a98ToLinear(c1), a98ToLinear(c2));
      const hex = xyz65ToHex(x, y, z);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'prophoto-rgb': {
      const [x50, y50, z50] = mul3(LIN_PROPHOTO_TO_XYZ50, prophotoToLinear(c0), prophotoToLinear(c1), prophotoToLinear(c2));
      const [x65, y65, z65] = mul3(XYZ50_TO_XYZ65, x50, y50, z50);
      const hex = xyz65ToHex(x65, y65, z65);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'rec2020': {
      const [x, y, z] = mul3(LIN_REC2020_TO_XYZ65, rec2020ToLinear(c0), rec2020ToLinear(c1), rec2020ToLinear(c2));
      const hex = xyz65ToHex(x, y, z);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'xyz-d65': {
      const hex = xyz65ToHex(c0, c1, c2);
      return { hex, oklch: hexToOklch(hex) };
    }
    case 'xyz-d50': {
      const [x65, y65, z65] = mul3(XYZ50_TO_XYZ65, c0, c1, c2);
      const hex = xyz65ToHex(x65, y65, z65);
      return { hex, oklch: hexToOklch(hex) };
    }
  }
}

export function formatChannelValue(val: number, decimals: number): string {
  if (!Number.isFinite(val)) return '0';
  const factor = 10 ** decimals;
  const rounded = Math.round(val * factor) / factor;
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  return String(clean);
}

// ───── Universal CSS Color Level 4 parser (works even without browser CSS Color 4 support) ─────

export type ColorInput = string | (Oklch & { a?: number; alpha?: number });

const NUM_TOK = '(none|[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)(%|deg|rad|grad|turn)?';
const ALPHA_TOK = '(none|[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)(%)?';
const FUNC3_RE = new RegExp(
  `^(oklch|oklab|lch|lab|hwb|hsl|hsla|rgb|rgba)\\(\\s*${NUM_TOK}[\\s,]+${NUM_TOK}[\\s,]+${NUM_TOK}(?:\\s*[,/]\\s*${ALPHA_TOK})?\\s*\\)$`,
  'i',
);
const COLOR_FN_RE = new RegExp(
  `^color\\(\\s*(srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz|xyz-d65|xyz-d50)\\s+${NUM_TOK}\\s+${NUM_TOK}\\s+${NUM_TOK}(?:\\s*\\/\\s*${ALPHA_TOK})?\\s*\\)$`,
  'i',
);

function parseAlpha(valStr: string | undefined, unit: string | undefined): number {
  if (!valStr) return 1;
  if (valStr.toLowerCase() === 'none') return 0;
  const v = parseFloat(valStr);
  if (!Number.isFinite(v)) return 1;
  return clamp(unit === '%' ? v / 100 : v, 0, 1);
}

function parseAngle(valStr: string, unit?: string): number {
  if (valStr.toLowerCase() === 'none') return 0;
  const v = parseFloat(valStr);
  switch (unit?.toLowerCase()) {
    case 'rad': return (v * 180) / Math.PI;
    case 'grad': return v * 0.9;
    case 'turn': return v * 360;
    default: return v;
  }
}

function parseScaled(valStr: string, unit: string | undefined, pctRef: number): number {
  if (valStr.toLowerCase() === 'none') return 0;
  const v = parseFloat(valStr);
  return unit === '%' ? (v / 100) * pctRef : v;
}

let probeCtx: CanvasRenderingContext2D | null | undefined;

// Parse #rrggbb, #rrggbbaa, #rgb, #rgba, { l, c, h, a? }, `transparent`, or any
// CSS Color 4 string into canonical lowercase #rrggbb (opaque) or #rrggbbaa (alpha < 1).
// Returns null if unrecognised.
export function parseColorInput(input: ColorInput): string | null {
  if (typeof input === 'object' && input !== null) {
    const { l, c, h } = input;
    if (!Number.isFinite(l) || !Number.isFinite(c) || !Number.isFinite(h)) return null;
    const normL = l > 1 && l <= 100 ? l / 100 : l;
    const rawA = input.a ?? input.alpha;
    const alpha = rawA !== undefined && Number.isFinite(rawA) ? clamp(rawA, 0, 1) : 1;
    return withHexAlpha(oklchToHex(clamp(normL, 0, 1), Math.max(0, c), h), alpha);
  }
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;
  if (s.toLowerCase() === 'transparent') return '#00000000';

  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  const hex8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(s);
  if (hex8) return withHexAlpha(`#${hex8[1]}`, parseInt(hex8[2], 16) / 255);
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/i.exec(s);
  if (short) {
    const base = `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
    return short[4] ? withHexAlpha(base, parseInt(short[4] + short[4], 16) / 255) : base;
  }

  const fn = FUNC3_RE.exec(s);
  if (fn) {
    const name = fn[1].toLowerCase();
    const [, , v1, u1, v2, u2, v3, u3, aVal, aUnit] = fn;
    const alpha = parseAlpha(aVal, aUnit);
    let base: string | null = null;
    switch (name) {
      case 'oklch': {
        const l = parseScaled(v1, u1, 1);
        const c = parseScaled(v2, u2, 0.4);
        const h = parseAngle(v3, u3);
        base = oklchToHex(clamp(l, 0, 1), Math.max(0, c), h);
        break;
      }
      case 'oklab': {
        const l = parseScaled(v1, u1, 1);
        const a = parseScaled(v2, u2, 0.4);
        const b = parseScaled(v3, u3, 0.4);
        base = oklabToHex(clamp(l, 0, 1), a, b);
        break;
      }
      case 'lch': {
        const l = parseScaled(v1, u1, 100);
        const c = parseScaled(v2, u2, 150);
        const h = parseAngle(v3, u3);
        base = lchToHex(l, c, h);
        break;
      }
      case 'lab': {
        const l = parseScaled(v1, u1, 100);
        const a = parseScaled(v2, u2, 125);
        const b = parseScaled(v3, u3, 125);
        base = labToHex(l, a, b);
        break;
      }
      case 'hwb': {
        const h = parseAngle(v1, u1);
        const w = parseScaled(v2, u2, 100);
        const b = parseScaled(v3, u3, 100);
        base = rgbToHex(...hwbToRgb(h, w, b));
        break;
      }
      case 'hsl':
      case 'hsla': {
        const h = parseAngle(v1, u1);
        const sat = parseScaled(v2, u2, 100);
        const lig = parseScaled(v3, u3, 100);
        base = rgbToHex(...hslToRgb(h, sat, lig));
        break;
      }
      case 'rgb':
      case 'rgba': {
        const r = parseScaled(v1, u1, 255);
        const g = parseScaled(v2, u2, 255);
        const b = parseScaled(v3, u3, 255);
        base = rgbToHex(r, g, b);
        break;
      }
    }
    if (base) return withHexAlpha(base, alpha);
  }

  const cf = COLOR_FN_RE.exec(s);
  if (cf) {
    const space = cf[1].toLowerCase();
    const c0 = parseScaled(cf[2], cf[3], 1);
    const c1 = parseScaled(cf[4], cf[5], 1);
    const c2 = parseScaled(cf[6], cf[7], 1);
    const alpha = parseAlpha(cf[8], cf[9]);
    const mapSpace: Record<string, Exclude<ColorFormatId, 'hex'>> = {
      srgb: 'srgb',
      'srgb-linear': 'srgb-linear',
      'display-p3': 'p3',
      'a98-rgb': 'a98-rgb',
      'prophoto-rgb': 'prophoto-rgb',
      rec2020: 'rec2020',
      xyz: 'xyz-d65',
      'xyz-d65': 'xyz-d65',
      'xyz-d50': 'xyz-d50',
    };
    const fmt = mapSpace[space];
    if (fmt) return withHexAlpha(formatChannelsToHex(fmt, [c0, c1, c2]).hex, alpha);
  }

  // Fallback for named CSS colours and expressions (e.g. color-mix) in the browser.
  if (typeof document !== 'undefined') {
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && !CSS.supports('color', s)) {
      return null;
    }
    if (probeCtx === undefined) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      probeCtx = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (probeCtx) {
      probeCtx.clearRect(0, 0, 1, 1);
      probeCtx.fillStyle = '#010203';
      probeCtx.fillStyle = s;
      if (probeCtx.fillStyle === '#010203' && s.toLowerCase() !== '#010203') return null;
      probeCtx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = probeCtx.getImageData(0, 0, 1, 1).data;
      if (a === 0) return '#00000000';
      return withHexAlpha(rgbToHex(r, g, b), a / 255);
    }
  }
  return null;
}

// Convert any modern CSS colour function into a gamut-mapped #rrggbb fallback
// whenever the current browser does not support that CSS colour syntax.
export function cssColorFallback(rawColor: string): string {
  const s = rawColor.trim();
  const lower = s.toLowerCase();
  const sup = activeSupport;
  let supported = true;
  if (lower.startsWith('oklch(')) supported = sup.oklch;
  else if (lower.startsWith('oklab(')) supported = sup.oklab;
  else if (lower.startsWith('lch(')) supported = sup.lch;
  else if (lower.startsWith('lab(')) supported = sup.lab;
  else if (lower.startsWith('hwb(')) supported = sup.hwb;
  else if (lower.startsWith('color(')) {
    const m = /^color\(\s*([a-z0-9-]+)/i.exec(lower);
    const space = m?.[1] ?? '';
    switch (space) {
      case 'display-p3': supported = sup.p3; break;
      case 'srgb': supported = sup.srgb; break;
      case 'srgb-linear': supported = sup.srgbLinear; break;
      case 'a98-rgb': supported = sup.a98; break;
      case 'prophoto-rgb': supported = sup.prophoto; break;
      case 'rec2020': supported = sup.rec2020; break;
      case 'xyz':
      case 'xyz-d65': supported = sup.xyzD65; break;
      case 'xyz-d50': supported = sup.xyzD50; break;
      default: supported = supportsCss('color', s); break;
    }
  }
  if (supported) return s;
  const parsed = parseColorInput(s);
  if (!parsed) return s;
  const a = hexAlpha(parsed);
  if (a >= 0.996) return parsed;
  const [r, g, b] = parseHex(parsed);
  return `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
}

// ───── Perceptual contrast, chroma tapering, and cached cube colour formatter ─────

// Perceptual lightness threshold matching the classic neutral luminance cutoff
// (~0.24 linear Y = 0.62 OKLab L) uniformly across every hue.
export function isDarkOklch(color: Oklch): boolean {
  return color.l < 0.62;
}

export function isDarkHex(hex: string): boolean {
  return isDarkOklch(hexToOklch(hex));
}

// Scale chroma smoothly as lightness moves away from a base colour toward black
// or white, keeping highlights crisp and shadows rich without gamut clipping.
export function chromaForLightness(base: Oklch, targetL: number, factor = 1): number {
  const l = clamp(targetL, 0, 1);
  if (base.c < 1e-5 || l <= 0.005 || l >= 0.995) return 0;
  let taper = 1;
  if (l > base.l) {
    const headroom = Math.max(0.06, 1 - base.l);
    taper = clamp((1 - l) / headroom, 0.08, 1);
    taper = 0.15 + 0.85 * taper;
  } else if (l < base.l) {
    const footroom = Math.max(0.08, base.l);
    taper = clamp(l / footroom, 0.2, 1);
    taper = 0.2 + 0.8 * taper;
  }
  return base.c * taper * factor;
}

// Always format an OKLCH string for human-readable inspection output.
export function formatOklch(l: number, c: number, h: number, alpha = 1): string {
  const lPct = (clamp(l, 0, 1) * 100).toFixed(1);
  const cStr = clamp(c, 0, 0.45).toFixed(3);
  const hStr = (c < 1e-5 ? 0 : (((h % 360) + 360) % 360)).toFixed(1);
  if (alpha < 0.996) {
    const aStr = String(Math.round(clamp(alpha, 0, 1) * 1000) / 1000);
    return `oklch(${lPct}% ${cStr} ${hStr} / ${aStr})`;
  }
  return `oklch(${lPct}% ${cStr} ${hStr})`;
}

// Cached CSS colour formatter for per-frame cube & swatch shading.
// Quantises L to 0.1%, C to 0.001, and H to 0.5° so rendering reuses cached
// strings with zero allocations. Automatically emits native `oklch()`,
// `color(display-p3 ...)`, or gamut-mapped `#rrggbb` / `rgba(...)` fallback
// according to the CSS colour support detected when the page loads.
const CACHE = new Map<number, string[]>();

export function oklchCss(l: number, c: number, h: number, alpha = 1): string {
  const lKey = Math.round(clamp(l, 0, 1) * 1000);
  const cKey = Math.round(clamp(c, 0, 0.45) * 1000);
  const hKey = cKey === 0 ? 0 : Math.round((((h % 360) + 360) % 360) * 2) % 720;
  const aKey = clamp(Math.round(clamp(alpha, 0, 1) * 255), 0, 255);
  const mode = activeSupport.cubeMode;
  if (aKey < 255) {
    const aStr = (aKey / 255).toFixed(3).replace(/\.?0+$/, '');
    if (mode === 'oklch') {
      return `oklch(${(lKey / 10).toFixed(1)}% ${(cKey / 1000).toFixed(3)} ${(hKey / 2).toFixed(1)} / ${aStr})`;
    }
    if (mode === 'p3') {
      const [r, g, b] = oklchToP3(lKey / 1000, cKey / 1000, hKey / 2);
      return `color(display-p3 ${r.toFixed(4)} ${g.toFixed(4)} ${b.toFixed(4)} / ${aStr})`;
    }
    const [r, g, b] = oklchToRgb(lKey / 1000, cKey / 1000, hKey / 2);
    return `rgba(${r}, ${g}, ${b}, ${aStr})`;
  }
  const bucketKey = hKey * 512 + cKey;
  let made = CACHE.get(bucketKey);
  if (!made) CACHE.set(bucketKey, made = []);
  const cached = made[lKey];
  if (cached !== undefined) return cached;

  let value: string;
  if (mode === 'oklch') {
    value = `oklch(${(lKey / 10).toFixed(1)}% ${(cKey / 1000).toFixed(3)} ${(hKey / 2).toFixed(1)})`;
  } else if (mode === 'p3') {
    const [r, g, b] = oklchToP3(lKey / 1000, cKey / 1000, hKey / 2);
    value = `color(display-p3 ${r.toFixed(4)} ${g.toFixed(4)} ${b.toFixed(4)})`;
  } else {
    value = oklchToHex(lKey / 1000, cKey / 1000, hKey / 2);
  }
  return made[lKey] = value;
}
