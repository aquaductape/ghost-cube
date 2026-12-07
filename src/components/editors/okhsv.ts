// Björn Ottosson's OKHSV ↔ OKLCH conversions and CSS `in oklab` gradient
// builders for the native Solid 2.0 perceptual 2D colour plane and hue bar.
// Public-domain sRGB gamut cusp + toe equations from bottosson.github.io/posts/colorpicker/.

import { clamp } from '../../math';

const DEG_TO_RAD = Math.PI / 180;
const K1 = 0.206;
const K2 = 0.03;
const K3 = (1 + K1) / (1 + K2);

function toe(x: number): number {
  return 0.5 * (K3 * x - K1 + Math.sqrt((K3 * x - K1) * (K3 * x - K1) + 4 * K2 * K3 * x));
}

function toeInv(x: number): number {
  return (x * x + K1 * x) / (K3 * (x + K2));
}

// Compute max saturation S = C/L for unit OKLab direction (a, b) inside sRGB.
function computeMaxSaturation(a: number, b: number): number {
  let k0: number, k1: number, k2: number, k3: number, k4: number;
  let wl: number, wm: number, ws: number;

  if (-1.88170328 * a - 0.80936493 * b > 1) {
    k0 = 1.19086277; k1 = 1.76576728; k2 = 0.59662641; k3 = 0.75515197; k4 = 0.56771245;
    wl = 4.0767416621; wm = -3.3077115913; ws = 0.2309699292;
  } else if (1.81444104 * a - 1.19445276 * b > 1) {
    k0 = 0.73956515; k1 = -0.45954404; k2 = 0.08285427; k3 = 0.12541070; k4 = 0.14503204;
    wl = -1.2684380046; wm = 2.6097574011; ws = -0.3413193965;
  } else {
    k0 = 1.35733652; k1 = -0.00915799; k2 = -1.15130210; k3 = -0.50559606; k4 = 0.00692167;
    wl = -0.0041960863; wm = -0.7034186147; ws = 1.7076147010;
  }

  let s = k0 + k1 * a + k2 * b + k3 * a * a + k4 * a * b;
  const kl = 0.3963377774 * a + 0.2158037573 * b;
  const km = -0.1055613458 * a - 0.0638541728 * b;
  const ks = -0.0894841775 * a - 1.2914855480 * b;

  // One Halley iteration refines the polynomial approximation to machine precision.
  const l = 1 + s * kl;
  const m = 1 + s * km;
  const sv = 1 + s * ks;
  const l3 = l * l * l;
  const m3 = m * m * m;
  const s3 = sv * sv * sv;
  const ldt = 3 * kl * l * l;
  const mdt = 3 * km * m * m;
  const sdt = 3 * ks * sv * sv;
  const ldt2 = 6 * kl * kl * l;
  const mdt2 = 6 * km * km * m;
  const sdt2 = 6 * ks * ks * sv;

  const f = wl * l3 + wm * m3 + ws * s3;
  const f1 = wl * ldt + wm * mdt + ws * sdt;
  const f2 = wl * ldt2 + wm * mdt2 + ws * sdt2;

  s -= (f * f1) / (f1 * f1 - 0.5 * f * f2);
  return s;
}

// Find exact sRGB gamut cusp [L, C] for unit OKLab direction (a, b).
export function findSrgbCusp(a: number, b: number): [number, number] {
  const sCusp = computeMaxSaturation(a, b);
  const l = 1 + 0.3963377774 * sCusp * a + 0.2158037573 * sCusp * b;
  const m = 1 - 0.1055613458 * sCusp * a - 0.0638541728 * sCusp * b;
  const sv = 1 - 0.0894841775 * sCusp * a - 1.2914855480 * sCusp * b;
  const l3 = l * l * l;
  const m3 = m * m * m;
  const s3 = sv * sv * sv;
  const r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const bl = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;
  const lCusp = Math.cbrt(1 / Math.max(r, g, bl));
  return [lCusp, lCusp * sCusp];
}

function cuspST(a: number, b: number): [number, number] {
  const [lc, cc] = findSrgbCusp(a, b);
  return [cc / lc, cc / Math.max(1e-6, 1 - lc)];
}

// Max in-gamut chroma at lightness L and hue h (degrees) inside sRGB.
export function maxSrgbChroma(l: number, h: number): number {
  if (l <= 0 || l >= 1) return 0;
  const rad = h * DEG_TO_RAD;
  const a = Math.cos(rad);
  const b = Math.sin(rad);
  const [lc, cc] = findSrgbCusp(a, b);
  // Linear triangle upper bound, then tighten via binary search on exact sRGB cube.
  let hi = l < lc ? (cc * l) / lc : (cc * (1 - l)) / Math.max(1e-6, 1 - lc);
  let lo = 0;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) * 0.5;
    const la = mid * a;
    const lb = mid * b;
    const l_ = l + 0.3963377774 * la + 0.2158037573 * lb;
    const m_ = l - 0.1055613458 * la - 0.0638541728 * lb;
    const s_ = l - 0.0894841775 * la - 1.2914855480 * lb;
    const l3 = l_ * l_ * l_;
    const m3 = m_ * m_ * m_;
    const s3 = s_ * s_ * s_;
    const r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
    const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
    const bl = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;
    if (r >= -1e-5 && r <= 1 + 1e-5 && g >= -1e-5 && g <= 1 + 1e-5 && bl >= -1e-5 && bl <= 1 + 1e-5) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function okhsvToOklch(h: number, s: number, v: number): { l: number; c: number; h: number } {
  const hue = ((h % 360) + 360) % 360;
  const sc = clamp(s, 0, 1);
  const vc = clamp(v, 0, 1);
  if (vc <= 0) return { l: 0, c: 0, h: hue };
  if (sc <= 0) return { l: toeInv(vc), c: 0, h: hue };

  const rad = hue * DEG_TO_RAD;
  const [sMax, tMax] = cuspST(Math.cos(rad), Math.sin(rad));
  const s0 = 0.5;
  const k = 1 - s0 / sMax;

  const lv = 1 - (sc * s0) / (s0 + tMax - tMax * k * sc);
  const cv = (sc * tMax * s0) / (s0 + tMax - tMax * k * sc);

  const lRaw = vc * lv;
  const cRaw = vc * cv;

  const lVt = toeInv(lv);
  const cVt = (cv * lVt) / lv;
  const lNew = toeInv(lRaw);
  const cNew = lRaw > 1e-6 ? (cRaw * lNew) / lRaw : 0;

  // Keep slight top-edge curvature within exact sRGB gamut.
  const lScale = lVt > 0 ? lNew : 0;
  const cClamped = Math.min(cNew, Math.max(0, cVt), maxSrgbChroma(lScale, hue));
  return { l: clamp(lScale, 0, 1), c: Math.max(0, cClamped), h: hue };
}

export function oklchToOkhsv(l: number, c: number, h: number): { h: number; s: number; v: number } {
  const hue = ((h % 360) + 360) % 360;
  const lc = clamp(l, 0, 1);
  const cc = Math.max(0, c);
  if (lc <= 1e-6) return { h: hue, s: 0, v: 0 };
  if (cc <= 1e-6) return { h: hue, s: 0, v: clamp(toe(lc), 0, 1) };

  const rad = hue * DEG_TO_RAD;
  const [sMax, tMax] = cuspST(Math.cos(rad), Math.sin(rad));
  const s0 = 0.5;
  const k = 1 - s0 / sMax;

  const t = tMax / (cc + lc * tMax);
  const lv = t * lc;
  const cv = t * cc;

  const lVt = toeInv(lv);
  const cVt = (cv * lVt) / Math.max(1e-6, lv);
  const lOut = toe(lc);
  const v = clamp(lVt > 1e-6 ? lOut / toe(lVt) : 0, 0, 1);
  const s = clamp(((s0 + tMax) * cVt) / Math.max(1e-6, tMax * s0 + tMax * k * cVt), 0, 1);
  return { h: hue, s, v };
}

export interface OkhsvLayer {
  readonly background: string;
  readonly mask?: string;
}

const LAYER_S = [0, 0.2, 0.5, 0.77, 0.91, 0.98, 1];
const LAYER_Y = [0, 0.12, 0.25, 0.4, 0.55, 0.7, 0.85, 1];

let cachedSquare: { hue: number; layers: OkhsvLayer[] } | null = null;

// Seven vertically-graded OKLab columns blended horizontally with CSS masks
// reproduce the exact perceptual OKHSV square at arbitrary DPI with zero banding.
export function okhsvSquareLayers(h: number): readonly OkhsvLayer[] {
  const hue = Math.round((((h % 360) + 360) % 360) * 10) / 10;
  if (cachedSquare && cachedSquare.hue === hue) return cachedSquare.layers;

  const layers = LAYER_S.map((s, idx): OkhsvLayer => {
    const stops = LAYER_Y.map((y) => {
      const col = okhsvToOklch(hue, s, 1 - y);
      return `oklch(${col.l.toFixed(4)} ${col.c.toFixed(4)} ${hue}) ${(y * 100).toFixed(1)}%`;
    });
    const background = `linear-gradient(to bottom in oklab, ${stops.join(', ')})`;
    if (idx === 0) return { background };
    const from = `${(LAYER_S[idx - 1] * 100).toFixed(1)}%`;
    const to = `${(s * 100).toFixed(1)}%`;
    return { background, mask: `linear-gradient(to right, transparent ${from}, #000 ${to})` };
  });

  cachedSquare = { hue, layers };
  return layers;
}

let cachedHueBar: string | null = null;

// Smoothed-lightness OKLCH hue bar (triangular ±28° smoothing over cusp lightness)
// so red/green/blue corners never show hard brightness steps.
export function oklchHueBarGradient(): string {
  if (cachedHueBar) return cachedHueBar;

  const N = 90;
  const step = 360 / N;
  const rawL: number[] = [];
  for (let i = 0; i < N; i++) {
    const rad = i * step * DEG_TO_RAD;
    rawL.push(findSrgbCusp(Math.cos(rad), Math.sin(rad))[0]);
  }
  const smoothL = rawL.map((_, i) => {
    let sum = 0;
    let wSum = 0;
    for (let j = -7; j <= 7; j++) {
      const w = 8 - Math.abs(j);
      sum += rawL[(i + j + N) % N] * w;
      wSum += w;
    }
    return sum / wSum;
  });

  const stops: string[] = [];
  for (let i = 0; i <= 36; i++) {
    const h = i * 10;
    const idx = Math.floor((h % 360) / step);
    const l = smoothL[idx];
    const c = maxSrgbChroma(l, h);
    stops.push(`oklch(${l.toFixed(4)} ${c.toFixed(4)} ${h}) ${((i / 36) * 100).toFixed(1)}%`);
  }
  cachedHueBar = `linear-gradient(to right in oklab, ${stops.join(', ')})`;
  return cachedHueBar;
}

export function oklchHueBarColor(h: number): string {
  const hue = ((h % 360) + 360) % 360;
  const rad = hue * DEG_TO_RAD;
  const [lc] = findSrgbCusp(Math.cos(rad), Math.sin(rad));
  const l = clamp(lc * 0.72 + 0.18, 0.55, 0.85);
  const c = maxSrgbChroma(l, hue);
  return `oklch(${l.toFixed(4)} ${c.toFixed(4)} ${hue.toFixed(1)})`;
}
