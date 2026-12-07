// Per-sticker polygon inset geometry and 1D CSS linear-gradient -> concentric
// contour renderer. Maps a CSS linear-gradient() / repeating-linear-gradient()
// inward from every edge of each asymmetric Ghost Cube sticker (0% = outer
// sticker perimeter, 100% = sticker incenter/medial axis; px = uniform physical
// inset width across all stickers).

import { add, clamp, dot, scale, sub } from './math';
import type { Vec2, Vec3 } from './math';
import { parseColorInput, parseHex } from './color';
import { isSvgMarkup } from './css-svg-loader';
import { GHOST } from './geometry';

export const INSET_SVG_SCALE = 100;
const TEX_SIZE_REF = 240;
const PX_TO_CUBIES = (GHOST.half * 2) / TEX_SIZE_REF; // 3.0 / 240 = 0.0125 cubies per CSS px

export type InsetStopUnit = '%' | 'px';

export interface InsetStop {
  color: string;   // canonical #rrggbb
  alpha: number;   // 0..1
  pos: number;
  unit: InsetStopUnit;
}

export interface LinearGradientSpec {
  repeating: boolean;
  stops: InsetStop[];
}

export interface Edge2d {
  nx: number;
  ny: number;
  k: number;
}

export interface StickerInsetGeometry {
  origin: Vec3;
  uAxis: Vec3;
  vAxis: Vec3;
  edges: readonly Edge2d[];
  cornerRadius: number;
  maxInset: number;
  minU: number;
  maxU: number;
  minV: number;
  maxV: number;
}

export interface InsetGradientStop {
  offset: number;  // 0..1
  color: string;   // canonical #rrggbb
  opacity: number; // 0..1
}

export interface InsetGradientDef {
  id: string;
  kind: 'linear' | 'radial';
  // linear: [x1, y1, x2, y2], radial: [cx, cy, r]
  coords: readonly number[];
  stops: readonly InsetGradientStop[];
}

export interface InsetBandPath {
  d: string;
  fill: string;
  opacity: number;
  evenOdd: boolean;
  stroke?: string;
  strokeWidth?: number;
}

export interface StickerInsetArt {
  defs: InsetGradientDef[];
  bands: InsetBandPath[];
  shadePath: string | null; // non-null when transparent cutouts exist, so lighting avoids the hole
  outerHex: string;
  hasTransparency: boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const fmtNum = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

const fmtPrec = (n: number, digits = 4): string => {
  if (!Number.isFinite(n)) return '0';
  const factor = 10 ** digits;
  const r = Math.round(n * factor) / factor;
  return Object.is(r, -0) ? '0' : String(r);
};

// ───── 2D convex polygon inset (straight-skeleton half-plane clipping) ─────

function signedArea2d(poly: readonly Vec2[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    a += x0 * y1 - x1 * y0;
  }
  return a * 0.5;
}

function clipHalfPlane2d(poly: readonly Vec2[], nx: number, ny: number, k: number): Vec2[] {
  const out: Vec2[] = [];
  const push = (p: Vec2) => {
    const last = out[out.length - 1];
    if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) > 1e-6) out.push(p);
  };
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const da = nx * a[0] + ny * a[1] - k;
    const db = nx * b[0] + ny * b[1] - k;
    if (da >= -1e-7) push(a);
    if ((da > 1e-7 && db < -1e-7) || (da < -1e-7 && db > 1e-7)) {
      const t = da / (da - db);
      push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  if (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= 1e-6) {
    out.pop();
  }
  return out.length >= 3 && Math.abs(signedArea2d(out)) > 1e-8 ? out : [];
}

export function edgesFromPoly2d(poly: readonly Vec2[]): Edge2d[] {
  if (poly.length < 3) return [];
  const ccw = signedArea2d(poly) > 0;
  const edges: Edge2d[] = [];
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const nx = ccw ? -dy / len : dy / len;
    const ny = ccw ? dx / len : -dx / len;
    edges.push({ nx, ny, k: nx * x0 + ny * y0 });
  }
  return edges;
}

function roundPoly2d(core: readonly Vec2[], radius: number): Vec2[] {
  const n = core.length;
  if (n < 3 || radius <= 1e-4) return [...core];
  const ccw = signedArea2d(core) > 0;
  const outward: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const [x0, y0] = core[i];
    const [x1, y1] = core[(i + 1) % n];
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy) || 1;
    outward.push(ccw ? [dy / len, -dx / len] : [-dy / len, dx / len]);
  }
  const out: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const [cx, cy] = core[i];
    const from = outward[(i + n - 1) % n];
    const to = outward[i];
    const crossZ = from[0] * to[1] - from[1] * to[0];
    const dotV = from[0] * to[0] + from[1] * to[1];
    const sweep = Math.atan2(crossZ, dotV);
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 6)));
    const a0 = Math.atan2(from[1], from[0]);
    for (let step = 0; step <= steps; step++) {
      const a = a0 + (sweep * step) / steps;
      out.push([cx + Math.cos(a) * radius, cy + Math.sin(a) * radius]);
    }
  }
  return out;
}

export function insetPoly2d(edges: readonly Edge2d[], depth: number, cornerRadius = 0): Vec2[] {
  if (!edges.length) return [];
  const box = 6;
  let poly: Vec2[] = [[-box, -box], [box, -box], [box, box], [-box, box]];
  for (const e of edges) {
    poly = clipHalfPlane2d(poly, e.nx, e.ny, e.k + depth);
    if (!poly.length) return [];
  }
  const r = cornerRadius - Math.max(0, depth);
  if (r > 0.004) {
    let core: Vec2[] = [[-box, -box], [box, -box], [box, box], [-box, box]];
    for (const e of edges) {
      core = clipHalfPlane2d(core, e.nx, e.ny, e.k + depth + r);
      if (!core.length) break;
    }
    if (core.length >= 3) return roundPoly2d(core, r);
  }
  return poly;
}

export function maxInsetDepth(edges: readonly Edge2d[], upperBound = 2): number {
  if (edges.length < 3) return 0;
  let lo = 0;
  let hi = upperBound;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) * 0.5;
    if (insetPoly2d(edges, mid, 0).length >= 3) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function buildStickerInsetGeometry(
  sharpVerts: readonly Vec3[],
  topVerts: readonly Vec3[],
  uAxis: Vec3,
  vAxis: Vec3,
  cornerRadius: number,
): StickerInsetGeometry | null {
  if (sharpVerts.length < 3) return null;
  const origin = scale(topVerts.reduce(add), 1 / topVerts.length);
  const proj = (v: Vec3): Vec2 => {
    const rel = sub(v, origin);
    return [dot(rel, uAxis), dot(rel, vAxis)];
  };
  const sharp2d = sharpVerts.map(proj);
  const top2d = topVerts.map(proj);
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const [u, v] of top2d) {
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const edges = edgesFromPoly2d(sharp2d);
  if (edges.length < 3) return null;
  const span = Math.max(maxU - minU, maxV - minV, 0.1);
  const maxInset = maxInsetDepth(edges, span * 0.75);
  if (maxInset < 1e-4) return null;
  return { origin, uAxis, vAxis, edges, cornerRadius, maxInset, minU, maxU, minV, maxV };
}

// ───── CSS linear-gradient() / repeating-linear-gradient() parser & serializer ─────

function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (depth === 0 && ch === sep) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function tokenizeSpace(input: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = -1;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (start === -1) start = i;
      quote = ch;
      continue;
    }
    if (ch === '(') {
      if (start === -1) start = i;
      depth++;
    } else if (ch === ')' && depth > 0) {
      depth--;
    } else if (depth === 0 && /\s/.test(ch)) {
      if (start !== -1) {
        tokens.push(input.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) tokens.push(input.slice(start));
  return tokens;
}

function extractColorAndAlpha(raw: string): { color: string; alpha: number } | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.toLowerCase() === 'transparent') return { color: '#000000', alpha: 0 };

  let alpha = 1;
  const h8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(s);
  if (h8) {
    return { color: `#${h8[1].toLowerCase()}`, alpha: parseInt(h8[2], 16) / 255 };
  }
  const h4 = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s);
  if (h4) {
    return {
      color: `#${h4[1]}${h4[1]}${h4[2]}${h4[2]}${h4[3]}${h4[3]}`.toLowerCase(),
      alpha: parseInt(h4[4] + h4[4], 16) / 255,
    };
  }
  const rgbaComma = /^rgba?\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([^)]+)\s*\)$/i.exec(s);
  if (rgbaComma) {
    const t = rgbaComma[1].trim();
    const v = t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t);
    if (Number.isFinite(v)) alpha = clamp(v, 0, 1);
  } else {
    const slash = /\/\s*([^)]+)\)$/i.exec(s);
    if (slash) {
      const t = slash[1].trim();
      const v = t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t);
      if (Number.isFinite(v)) alpha = clamp(v, 0, 1);
    }
  }
  const parsed = parseColorInput(s);
  if (!parsed) return null;
  return { color: parsed.toLowerCase(), alpha };
}

function parseStopLength(token: string): { pos: number; unit: InsetStopUnit | null } | null {
  const trimmed = token.trim();
  if (trimmed === '0') return { pos: 0, unit: null };
  const m = /^(-?(?:\d+\.?\d*|\.\d+))(%|px)$/i.exec(trimmed);
  if (!m) return null;
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val)) return null;
  return { pos: val, unit: m[2].toLowerCase() === 'px' ? 'px' : '%' };
}

function isDirectionToken(part: string): boolean {
  const s = part.trim().toLowerCase();
  if (/^to\s+(?:top|bottom|left|right)(?:\s+(?:top|bottom|left|right))?$/.test(s)) return true;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:deg|rad|grad|turn)$/.test(s)) return true;
  if (/^in\s+[a-z0-9-]+(?:\s+(?:shorter|longer|increasing|decreasing)\s+hue)?$/.test(s)) return true;
  return false;
}

function parseLinearGradientFromSvg(svgText: string): LinearGradientSpec | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.querySelector('parsererror')) return null;
  const grads = root.querySelectorAll('linearGradient');
  if (grads.length !== 1) return null;
  // Only treat SVG as a pure 1D linear-gradient swatch if it has no other patterns/radial gradients/images/extra shapes.
  if (root.querySelector('radialGradient, pattern, image, path, polygon, circle, ellipse, polyline, line, text')) return null;
  if (root.querySelectorAll('rect').length > 1) return null;
  const grad = grads[0];
  const stopEls = [...grad.querySelectorAll('stop')];
  if (stopEls.length < 2) return null;
  const stops: InsetStop[] = [];
  for (let i = 0; i < stopEls.length; i++) {
    const el = stopEls[i];
    const rawColor = el.getAttribute('stop-color') ?? '#000000';
    const ca = extractColorAndAlpha(rawColor);
    if (!ca) return null;
    const opAttr = el.getAttribute('stop-opacity');
    const op = opAttr !== null ? parseFloat(opAttr) : 1;
    const rawOff = (el.getAttribute('offset') ?? '').trim();
    let pos = (i / (stopEls.length - 1)) * 100;
    if (rawOff.endsWith('%')) {
      const p = parseFloat(rawOff);
      if (Number.isFinite(p)) pos = p;
    } else if (rawOff) {
      const p = parseFloat(rawOff);
      if (Number.isFinite(p)) pos = p <= 1 ? p * 100 : p;
    }
    stops.push({
      color: ca.color,
      alpha: clamp(ca.alpha * (Number.isFinite(op) ? op : 1), 0, 1),
      pos: Math.round(pos * 100) / 100,
      unit: '%',
    });
  }
  const spread = grad.getAttribute('spreadMethod');
  return { repeating: spread === 'repeat', stops };
}

export function parseLinearGradientSpec(raw: string): LinearGradientSpec | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isSvgMarkup(trimmed)) return parseLinearGradientFromSvg(trimmed);

  // Strip CSS comments and optional selector/property wrapper (`background:`, `background-image:`).
  let cleaned = trimmed.replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  const braceOpen = cleaned.indexOf('{');
  const braceClose = cleaned.lastIndexOf('}');
  if (braceOpen !== -1 && braceClose > braceOpen) {
    cleaned = cleaned.slice(braceOpen + 1, braceClose).trim();
  }
  // Extract a single background / background-image declaration if present.
  // Any additional declarations (background-color, background-size, --vars, etc.) mean
  // this is not a clean standalone linear gradient.
  const decls = splitTopLevel(cleaned, ';').map((d) => d.trim()).filter(Boolean);
  let expr = cleaned;
  if (decls.length >= 1 && decls.some((d) => d.includes(':'))) {
    if (decls.length !== 1) return null;
    if (!/^background(?:-image)?\s*:/i.test(decls[0])) return null;
    expr = decls[0].replace(/^background(?:-image)?\s*:/i, '').trim();
  }
  expr = expr.replace(/;+\s*$/, '').trim();

  // Must be a single (repeating-)linear-gradient(...) call with no extra layers or trailing tokens.
  const layers = splitTopLevel(expr, ',');
  if (layers.length !== 1) return null;
  const single = layers[0].trim();
  const headMatch = /^(repeating-)?linear-gradient\(/i.exec(single);
  if (!headMatch || !single.endsWith(')')) return null;
  // Verify the opening '(' closes at the very last character (no trailing shorthand tokens or second call).
  let depth = 0;
  for (let i = headMatch[0].length - 1; i < single.length; i++) {
    if (single[i] === '(') depth++;
    else if (single[i] === ')') {
      depth--;
      if (depth === 0 && i !== single.length - 1) return null;
    }
  }
  if (depth !== 0) return null;

  const repeating = Boolean(headMatch[1]);
  const inner = single.slice(headMatch[0].length, -1);
  const parts = splitTopLevel(inner, ',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;

  let idx = 0;
  // Skip optional angle / side-or-corner / color-interpolation prefix.
  if (isDirectionToken(parts[0]) || /^in\s+/i.test(parts[0]) || /^to\s+/i.test(parts[0])) {
    idx = 1;
  }
  const rawStops = parts.slice(idx);
  if (rawStops.length < 2) return null;

  const parsed: { color: string; alpha: number; pos: number | null; unit: InsetStopUnit | null }[] = [];
  for (const part of rawStops) {
    const tokens = tokenizeSpace(part);
    if (!tokens.length) return null;
    const ca = extractColorAndAlpha(tokens[0]);
    if (!ca) return null;
    if (tokens.length === 1) {
      parsed.push({ color: ca.color, alpha: ca.alpha, pos: null, unit: null });
    } else if (tokens.length === 2) {
      const p1 = parseStopLength(tokens[1]);
      if (!p1) return null;
      parsed.push({ color: ca.color, alpha: ca.alpha, pos: p1.pos, unit: p1.unit });
    } else if (tokens.length === 3) {
      // CSS Images 4 double-position stop: `color p1 p2` -> two stops at p1 and p2.
      const p1 = parseStopLength(tokens[1]);
      const p2 = parseStopLength(tokens[2]);
      if (!p1 || !p2) return null;
      parsed.push({ color: ca.color, alpha: ca.alpha, pos: p1.pos, unit: p1.unit });
      parsed.push({ color: ca.color, alpha: ca.alpha, pos: p2.pos, unit: p2.unit });
    } else {
      return null;
    }
  }
  if (parsed.length < 2) return null;

  // Resolve omitted stop positions per CSS Images 3 spec.
  const dominantUnit: InsetStopUnit = parsed.find((s) => s.unit !== null)?.unit ?? 'px';
  const defaultMax = dominantUnit === 'px' ? 48 : 100;
  if (parsed[0].pos === null) {
    parsed[0].pos = 0;
    parsed[0].unit = dominantUnit;
  }
  const last = parsed[parsed.length - 1];
  if (last.pos === null) {
    last.pos = defaultMax;
    last.unit = dominantUnit;
  }
  let i = 0;
  while (i < parsed.length) {
    if (parsed[i].pos !== null) { i++; continue; }
    let j = i;
    while (j < parsed.length && parsed[j].pos === null) j++;
    const prevPos = parsed[i - 1].pos ?? 0;
    const nextPos = parsed[j].pos ?? defaultMax;
    const span = j - i + 1;
    for (let k = i; k < j; k++) {
      parsed[k].pos = prevPos + ((nextPos - prevPos) * (k - i + 1)) / span;
      parsed[k].unit = dominantUnit;
    }
    i = j;
  }

  // Enforce non-decreasing stop order.
  let running = parsed[0].pos ?? 0;
  const stops: InsetStop[] = parsed.map((s) => {
    const pos = Math.max(running, s.pos ?? running);
    running = pos;
    return {
      color: s.color,
      alpha: s.alpha,
      pos: Math.round(pos * 100) / 100,
      unit: s.unit ?? dominantUnit,
    };
  });

  return { repeating, stops };
}

export function formatInsetStopColor(stop: Pick<InsetStop, 'color' | 'alpha'>): string {
  const a = clamp(stop.alpha, 0, 1);
  if (a <= 0.004) return 'transparent';
  if (a >= 0.996) return stop.color.toLowerCase();
  const [r, g, b] = parseHex(stop.color);
  return `rgba(${r}, ${g}, ${b}, ${fmtNum(a)})`;
}

export function formatLinearGradientCss(spec: LinearGradientSpec): string {
  const fn = spec.repeating ? 'repeating-linear-gradient' : 'linear-gradient';
  const stops = spec.stops.map((st) => `${formatInsetStopColor(st)} ${fmtNum(st.pos)}${st.unit}`).join(', ');
  return `${fn}(${stops})`;
}

export function insetCenterHex(spec: LinearGradientSpec, plasticHex: string): string {
  const last = spec.stops[spec.stops.length - 1];
  if (!last) return plasticHex;
  return last.alpha >= 0.5 ? last.color : plasticHex;
}

export function defaultInsetSpec(outerHex: string, innerHex: string): LinearGradientSpec {
  const outer = outerHex.toLowerCase();
  const inner = innerHex.toLowerCase() === outer ? '#1a1c20' : innerHex.toLowerCase();
  return {
    repeating: false,
    stops: [
      { color: outer, alpha: 1, pos: 0, unit: 'px' },
      { color: outer, alpha: 1, pos: 10, unit: 'px' },
      { color: inner, alpha: 1, pos: 10, unit: 'px' },
      { color: inner, alpha: 1, pos: 48, unit: 'px' },
    ],
  };
}

// ───── Concentric polygon inset contour builder ─────

interface DepthStop {
  d: number;
  r: number;
  g: number;
  b: number;
  a: number;
  hex: string;
}

function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function resolveDepthStops(spec: LinearGradientSpec, maxInset: number, pxToUnits: number): DepthStop[] {
  const toDepth = (st: InsetStop): number => (st.unit === 'px' ? st.pos * pxToUnits : (st.pos / 100) * maxInset);
  const base: DepthStop[] = spec.stops.map((st) => {
    const [r, g, b] = parseHex(st.color);
    return { d: Math.max(0, toDepth(st)), r, g, b, a: clamp(st.alpha, 0, 1), hex: st.color.toLowerCase() };
  });
  if (!base.length) return [];

  if (!spec.repeating) {
    const out: DepthStop[] = [];
    if (base[0].d > 1e-4) out.push({ ...base[0], d: 0 });
    out.push(...base);
    const last = out[out.length - 1];
    if (last.d < maxInset) out.push({ ...last, d: maxInset });
    return out;
  }

  const startD = base[0].d;
  const endD = base[base.length - 1].d;
  const period = endD - startD;
  if (period < 0.004) {
    const last = base[base.length - 1];
    return [{ ...last, d: 0 }, { ...last, d: maxInset }];
  }

  const out: DepthStop[] = [];
  const maxCycles = 24;
  let offset = startD > 0 ? -Math.ceil(startD / period) * period : 0;
  for (let cycle = 0; cycle < maxCycles && offset + startD < maxInset + 1e-4; cycle++, offset += period) {
    for (const st of base) {
      const d = st.d + offset;
      if (d < -1e-4) continue;
      if (d > maxInset + period) break;
      out.push({ ...st, d: clamp(d, 0, maxInset) });
    }
  }
  if (!out.length) return [{ ...base[0], d: 0 }, { ...base[0], d: maxInset }];
  if (out[0].d > 1e-4) out.unshift({ ...out[0], d: 0 });
  const tail = out[out.length - 1];
  if (tail.d < maxInset - 1e-4) out.push({ ...tail, d: maxInset });
  return out;
}

function polyPath2d(poly: readonly Vec2[], mult: number): string {
  if (poly.length < 3) return '';
  let d = `M${fmtNum(poly[0][0] * mult)} ${fmtNum(poly[0][1] * mult)}`;
  for (let i = 1; i < poly.length; i++) {
    d += `L${fmtNum(poly[i][0] * mult)} ${fmtNum(poly[i][1] * mult)}`;
  }
  return `${d}Z`;
}

function sameStopColor(a: DepthStop, b: DepthStop): boolean {
  return Math.abs(a.r - b.r) <= 1 && Math.abs(a.g - b.g) <= 1 && Math.abs(a.b - b.b) <= 1 && Math.abs(a.a - b.a) <= 0.005;
}

function lerpDepthStop(a: DepthStop, b: DepthStop, d: number): DepthStop {
  const span = b.d - a.d;
  const t = span > 1e-7 ? clamp((d - a.d) / span, 0, 1) : 0;
  const r = a.r + (b.r - a.r) * t;
  const g = a.g + (b.g - a.g) * t;
  const bl = a.b + (b.b - a.b) * t;
  const al = a.a + (b.a - a.a) * t;
  return { d, r, g, b: bl, a: al, hex: rgbToHex(r, g, bl) };
}

// Clip a piecewise-linear depth-stop ramp strictly to [lo, hi], preserving
// internal hard stops (coincident depth pairs) while truncating cleanly at bounds.
function clipDepthStops(stops: readonly DepthStop[], lo: number, hi: number): DepthStop[] {
  if (!stops.length || hi <= lo + 1e-6) return [];
  const out: DepthStop[] = [];
  const push = (st: DepthStop) => {
    const last = out[out.length - 1];
    if (last && Math.abs(last.d - st.d) <= 1e-6 && sameStopColor(last, st)) return;
    out.push(st);
  };
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (b.d < lo - 1e-6 || a.d > hi + 1e-6) continue;
    if (Math.abs(b.d - a.d) <= 1e-6) {
      if (a.d > lo + 1e-6 && a.d < hi - 1e-6) {
        push(a);
        push(b);
      }
      continue;
    }
    const s0 = a.d < lo ? lerpDepthStop(a, b, lo) : a;
    const s1 = b.d > hi ? lerpDepthStop(a, b, hi) : b;
    if (s1.d > s0.d + 1e-6) {
      push(s0);
      push(s1);
    }
  }
  if (!out.length) {
    const fallback = stops.find((st) => st.d >= lo - 1e-6) ?? stops[stops.length - 1];
    return [{ ...fallback, d: lo }, { ...fallback, d: hi }];
  }
  return out;
}

function isUniformStops(stops: readonly DepthStop[]): boolean {
  if (stops.length <= 1) return true;
  const first = stops[0];
  for (let i = 1; i < stops.length; i++) {
    if (!sameStopColor(first, stops[i])) return false;
  }
  return true;
}

function buildVoronoiGradientBands(
  edges: readonly Edge2d[],
  cornerRadius: number,
  maxInset: number,
  stops: readonly DepthStop[],
  scale: number,
  bleed: number,
  idPrefix: string,
  defs: InsetGradientDef[],
  bands: InsetBandPath[],
): void {
  const clipped = clipDepthStops(stops, 0, maxInset);
  if (!clipped.length) return;
  const hasTranslucent = clipped.some((st) => st.a > 0.004 && st.a < 0.996);
  const seamStroke = (hasTranslucent ? 0.003 : 0.008) * scale;
  const fmtPoly = (poly: readonly Vec2[]): string => {
    if (poly.length < 3) return '';
    const f = scale >= 10 ? fmtNum : (v: number) => fmtPrec(v, 4);
    let d = `M${f(poly[0][0] * scale)} ${f(poly[0][1] * scale)}`;
    for (let i = 1; i < poly.length; i++) {
      d += `L${f(poly[i][0] * scale)} ${f(poly[i][1] * scale)}`;
    }
    return `${d}Z`;
  };

  // Single uniform color across the entire sticker depth -> one flat polygon, zero gradients.
  if (isUniformStops(clipped)) {
    const st = clipped[0];
    if (st.a <= 0.004) return;
    const outer = insetPoly2d(edges, -bleed, cornerRadius);
    if (outer.length >= 3) {
      bands.push({ d: fmtPoly(outer), fill: st.hex, opacity: st.a, evenOdd: false });
    }
    return;
  }

  const linearStops: InsetGradientStop[] = clipped.map((st) => ({
    offset: clamp(st.d / maxInset, 0, 1),
    color: st.hex,
    opacity: st.a,
  }));

  // Check if the rounded inset core survives at depth = cornerRadius (matching geometry.ts).
  const r = cornerRadius;
  let core: Vec2[] = [];
  if (r > 0.004 && r < maxInset - 1e-4) {
    const box = 6;
    core = [[-box, -box], [box, -box], [box, box], [-box, box]];
    for (const e of edges) {
      core = clipHalfPlane2d(core, e.nx, e.ny, e.k + r);
      if (!core.length) break;
    }
  }

  if (core.length >= 3) {
    // Exact Minkowski decomposition of a rounded convex polygon S = core ⊕ B(0, r):
    // Each surviving core edge gets one spliced straight-skeleton Voronoi cell + outer strip
    // filled with one native SVG <linearGradient>, and each core corner gets an exact circular
    // pie sector filled with one native SVG <radialGradient>.
    const nc = core.length;
    const coreEdges: { a: Vec2; b: Vec2; nx: number; ny: number; ux: number; uy: number; kOuter: number }[] = [];
    for (let i = 0; i < nc; i++) {
      const a = core[i];
      const b = core[(i + 1) % nc];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      // `core` is CCW (from clipping a CCW box), so inward normal is (-dy/len, dx/len).
      const nx = -dy / len;
      const ny = dx / len;
      const kOuter = nx * a[0] + ny * a[1] - r;
      coreEdges.push({ a, b, nx, ny, ux: -nx, uy: -ny, kOuter });
    }

    const R = r + bleed;
    const fCoord = scale >= 10 ? fmtNum : (v: number) => fmtPrec(v, 4);

    for (let i = 0; i < coreEdges.length; i++) {
      const ei = coreEdges[i];
      let cell: Vec2[] = core;
      for (let j = 0; j < coreEdges.length; j++) {
        if (j === i) continue;
        const ej = coreEdges[j];
        const dnx = ej.nx - ei.nx;
        const dny = ej.ny - ei.ny;
        const dlen = Math.hypot(dnx, dny);
        if (dlen < 1e-7) continue;
        cell = clipHalfPlane2d(cell, dnx / dlen, dny / dlen, (ej.kOuter - ei.kOuter) / dlen);
        if (!cell.length) break;
      }

      const gradId = `${idPrefix}-e${i}`;
      defs.push({
        id: gradId,
        kind: 'linear',
        coords: [
          ei.nx * ei.kOuter * scale,
          ei.ny * ei.kOuter * scale,
          ei.nx * (ei.kOuter + maxInset) * scale,
          ei.ny * (ei.kOuter + maxInset) * scale,
        ],
        stops: linearStops,
      });
      const fill = `url(#${gradId})`;
      const aOut: Vec2 = [ei.a[0] + ei.ux * R, ei.a[1] + ei.uy * R];
      const bOut: Vec2 = [ei.b[0] + ei.ux * R, ei.b[1] + ei.uy * R];

      if (cell.length >= 3) {
        let edgeIdx = -1;
        for (let k = 0; k < cell.length; k++) {
          const cur = cell[k];
          const nxt = cell[(k + 1) % cell.length];
          if (Math.hypot(cur[0] - ei.a[0], cur[1] - ei.a[1]) < 1e-3
            && Math.hypot(nxt[0] - ei.b[0], nxt[1] - ei.b[1]) < 1e-3) {
            edgeIdx = k;
            break;
          }
        }
        if (edgeIdx !== -1) {
          const combined: Vec2[] = [];
          for (let k = 0; k < cell.length; k++) {
            combined.push(cell[k]);
            if (k === edgeIdx) combined.push(aOut, bOut);
          }
          bands.push({ d: fmtPoly(combined), fill, opacity: 1, evenOdd: false, stroke: fill, strokeWidth: seamStroke });
        } else {
          bands.push({ d: fmtPoly(cell), fill, opacity: 1, evenOdd: false, stroke: fill, strokeWidth: seamStroke });
          bands.push({ d: fmtPoly([ei.a, aOut, bOut, ei.b]), fill, opacity: 1, evenOdd: false, stroke: fill, strokeWidth: seamStroke });
        }
      } else {
        bands.push({ d: fmtPoly([ei.a, aOut, bOut, ei.b]), fill, opacity: 1, evenOdd: false, stroke: fill, strokeWidth: seamStroke });
      }
    }

    // Exact circular corner wedges (depth d = r - ||p - c|| in [0, r]).
    const cornerClipped = clipDepthStops(stops, 0, r);
    const cornerUniform = isUniformStops(cornerClipped);
    const cornerUniformStop = cornerClipped[0];
    const radialStops: InsetGradientStop[] = cornerUniform
      ? []
      : [...cornerClipped].reverse().map((st) => ({
        offset: clamp(1 - st.d / r, 0, 1),
        color: st.hex,
        opacity: st.a,
      }));

    for (let k = 0; k < coreEdges.length; k++) {
      if (cornerUniform && (!cornerUniformStop || cornerUniformStop.a <= 0.004)) continue;
      const prev = coreEdges[(k + coreEdges.length - 1) % coreEdges.length];
      const curr = coreEdges[k];
      const c = curr.a;
      const p0x = (c[0] + prev.ux * R) * scale;
      const p0y = (c[1] + prev.uy * R) * scale;
      const p1x = (c[0] + curr.ux * R) * scale;
      const p1y = (c[1] + curr.uy * R) * scale;
      const crossZ = prev.ux * curr.uy - prev.uy * curr.ux;
      const sweep = crossZ >= 0 ? 1 : 0;
      const rSvg = R * scale;
      const wedgeD = `M${fCoord(c[0] * scale)} ${fCoord(c[1] * scale)}L${fCoord(p0x)} ${fCoord(p0y)}A${fCoord(rSvg)} ${fCoord(rSvg)} 0 0 ${sweep} ${fCoord(p1x)} ${fCoord(p1y)}Z`;

      if (cornerUniform && cornerUniformStop) {
        bands.push({
          d: wedgeD,
          fill: cornerUniformStop.hex,
          opacity: cornerUniformStop.a,
          evenOdd: false,
          stroke: cornerUniformStop.hex,
          strokeWidth: seamStroke,
        });
      } else {
        const gradId = `${idPrefix}-c${k}`;
        defs.push({
          id: gradId,
          kind: 'radial',
          coords: [c[0] * scale, c[1] * scale, r * scale],
          stops: radialStops,
        });
        const fill = `url(#${gradId})`;
        bands.push({ d: wedgeD, fill, opacity: 1, evenOdd: false, stroke: fill, strokeWidth: seamStroke });
      }
    }
    return;
  }

  // Sharp polygon (or tiny sliver where cornerRadius >= maxInset): pure straight-skeleton Voronoi cells.
  const outer = insetPoly2d(edges, -bleed, 0);
  if (outer.length < 3) return;
  for (let i = 0; i < edges.length; i++) {
    const ei = edges[i];
    let cell: Vec2[] = outer;
    for (let j = 0; j < edges.length; j++) {
      if (j === i) continue;
      const ej = edges[j];
      const dnx = ej.nx - ei.nx;
      const dny = ej.ny - ei.ny;
      const dlen = Math.hypot(dnx, dny);
      if (dlen < 1e-7) continue;
      cell = clipHalfPlane2d(cell, dnx / dlen, dny / dlen, (ej.k - ei.k) / dlen);
      if (!cell.length) break;
    }
    if (cell.length < 3) continue;
    const gradId = `${idPrefix}-e${i}`;
    defs.push({
      id: gradId,
      kind: 'linear',
      coords: [
        ei.nx * ei.k * scale,
        ei.ny * ei.k * scale,
        ei.nx * (ei.k + maxInset) * scale,
        ei.ny * (ei.k + maxInset) * scale,
      ],
      stops: linearStops,
    });
    const fill = `url(#${gradId})`;
    bands.push({ d: fmtPoly(cell), fill, opacity: 1, evenOdd: false, stroke: fill, strokeWidth: seamStroke });
  }
}

export function buildInsetArtFromEdges(
  edges: readonly Edge2d[],
  cornerRadius: number,
  maxInset: number,
  spec: LinearGradientSpec,
  { scale = INSET_SVG_SCALE, pxToUnits = PX_TO_CUBIES, bleed = 0.006, idPrefix = 'ig' } = {},
): StickerInsetArt {
  const stops = resolveDepthStops(spec, maxInset, pxToUnits);
  const outerHex = stops[0]?.hex ?? '#ffffff';
  const hasTransparency = stops.some((st) => st.a < 0.996);
  const defs: InsetGradientDef[] = [];
  const bands: InsetBandPath[] = [];

  const polyAt = (depth: number): Vec2[] => {
    // Slightly bleed the outermost contour (d = 0) outward so it fills cleanly
    // to the exact clipped sticker edge with zero subpixel hairline.
    const d = depth <= 1e-5 ? -bleed : depth;
    return insetPoly2d(edges, d, cornerRadius);
  };

  let hasSmoothTransition = false;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (b.d <= a.d + 1e-5 || a.d >= maxInset - 1e-5) continue;
    if (!sameStopColor(a, b)) {
      hasSmoothTransition = true;
      break;
    }
  }

  if (hasSmoothTransition) {
    // True vector per-edge <linearGradient> Voronoi cells + rounded-corner <radialGradient>
    // wedges: infinite-zoom smooth feathering with zero staircasing/banding.
    buildVoronoiGradientBands(edges, cornerRadius, maxInset, stops, scale, bleed, idPrefix, defs, bands);
  } else {
    // Pure flat hard-stop contours: render as minimal nested polygons with zero internal seams.
    const emitBand = (d0: number, d1: number, fill: string, opacity: number, solidStack: boolean) => {
      if (opacity <= 0.004 || d1 <= d0 + 1e-5 || d0 >= maxInset - 1e-5) return;
      const outer = polyAt(d0);
      if (outer.length < 3) return;
      const outerPath = polyPath2d(outer, scale);
      if (solidStack || d1 >= maxInset - 1e-4) {
        bands.push({ d: outerPath, fill, opacity, evenOdd: false });
        return;
      }
      const inner = polyAt(d1);
      if (inner.length < 3) {
        bands.push({ d: outerPath, fill, opacity, evenOdd: false });
        return;
      }
      const ring = `${outerPath} ${polyPath2d(inner, scale)}`;
      bands.push({ d: ring, fill, opacity, evenOdd: true });
    };

    const transparentInside = (index: number): boolean => {
      for (let k = index + 1; k < stops.length; k++) {
        if (stops[k].a < 0.996) return true;
      }
      return false;
    };

    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i];
      const b = stops[i + 1];
      if (b.d <= a.d + 1e-5 || a.d >= maxInset - 1e-5) continue;
      const d0 = a.d;
      const d1 = Math.min(b.d, maxInset);
      const needHole = a.a < 0.996 || b.a < 0.996 || transparentInside(i);
      emitBand(d0, d1, a.hex, a.a, !needHole);
    }
  }

  // Build one minimal, non-overlapping silhouette path for 3D lighting when transparency is present,
  // so lighting shades only visible sticker bands without darkening hollow transparent cutouts.
  let shadePath: string | null = null;
  if (hasTransparency) {
    const visibleIntervals: [number, number][] = [];
    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i];
      const b = stops[i + 1];
      if (b.d <= a.d + 1e-5 || a.d >= maxInset - 1e-5) continue;
      if (a.a <= 0.004 && b.a <= 0.004) continue;
      const d0 = a.d;
      const d1 = Math.min(b.d, maxInset);
      const prev = visibleIntervals[visibleIntervals.length - 1];
      if (prev && d0 <= prev[1] + 1e-4) prev[1] = Math.max(prev[1], d1);
      else visibleIntervals.push([d0, d1]);
    }
    const segs: string[] = [];
    for (const [d0, d1] of visibleIntervals) {
      const outer = polyAt(d0);
      if (outer.length < 3) continue;
      const outerP = polyPath2d(outer, scale);
      if (d1 >= maxInset - 1e-4) {
        segs.push(outerP);
      } else {
        const inner = polyAt(d1);
        segs.push(inner.length >= 3 ? `${outerP} ${polyPath2d(inner, scale)}` : outerP);
      }
    }
    if (segs.length) shadePath = segs.join(' ');
  }

  return {
    defs,
    bands,
    shadePath,
    outerHex,
    hasTransparency,
  };
}

export function buildStickerInsetArt(
  geom: StickerInsetGeometry,
  spec: LinearGradientSpec,
  idPrefix = 'st-ig',
): StickerInsetArt {
  return buildInsetArtFromEdges(geom.edges, geom.cornerRadius, geom.maxInset, spec, {
    scale: INSET_SVG_SCALE,
    pxToUnits: PX_TO_CUBIES,
    bleed: 0.006,
    idPrefix,
  });
}

// Mount an inset art's gradient <defs> and <path> elements into SVG DOM containers.
// Returns the appended def elements so callers (e.g. Renderer) can track & clean them up.
export function appendInsetArtDom(defsTarget: Element, pathsTarget: Element, art: StickerInsetArt): Element[] {
  const createdDefs: Element[] = [];
  for (const def of art.defs) {
    const grad = document.createElementNS(SVG_NS, def.kind === 'linear' ? 'linearGradient' : 'radialGradient');
    grad.setAttribute('id', def.id);
    grad.setAttribute('gradientUnits', 'userSpaceOnUse');
    grad.setAttribute('spreadMethod', 'pad');
    if (def.kind === 'linear') {
      grad.setAttribute('x1', fmtPrec(def.coords[0], 4));
      grad.setAttribute('y1', fmtPrec(def.coords[1], 4));
      grad.setAttribute('x2', fmtPrec(def.coords[2], 4));
      grad.setAttribute('y2', fmtPrec(def.coords[3], 4));
    } else {
      grad.setAttribute('cx', fmtPrec(def.coords[0], 4));
      grad.setAttribute('cy', fmtPrec(def.coords[1], 4));
      grad.setAttribute('r', fmtPrec(def.coords[2], 4));
    }
    for (const st of def.stops) {
      const stopEl = document.createElementNS(SVG_NS, 'stop');
      stopEl.setAttribute('offset', fmtPrec(st.offset, 4));
      stopEl.setAttribute('stop-color', st.color);
      if (st.opacity < 0.996) stopEl.setAttribute('stop-opacity', fmtPrec(st.opacity, 3));
      grad.append(stopEl);
    }
    defsTarget.append(grad);
    createdDefs.push(grad);
  }
  for (const band of art.bands) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', band.d);
    p.setAttribute('fill', band.fill);
    if (band.opacity < 0.996) p.setAttribute('fill-opacity', band.opacity.toFixed(3));
    if (band.evenOdd) p.setAttribute('fill-rule', 'evenodd');
    if (band.stroke && band.strokeWidth) {
      p.setAttribute('stroke', band.stroke);
      p.setAttribute('stroke-width', fmtPrec(band.strokeWidth, 4));
      p.setAttribute('stroke-linejoin', 'round');
      if (band.opacity < 0.996) p.setAttribute('stroke-opacity', band.opacity.toFixed(3));
    }
    pathsTarget.append(p);
  }
  return createdDefs;
}

// Serialize an inset art's gradient <defs> and <path> elements to SVG markup strings (for favicon).
export function formatInsetArtSvg(art: StickerInsetArt): { defs: string; paths: string } {
  const defStrs: string[] = [];
  for (const def of art.defs) {
    const stops = def.stops.map((st) => {
      const op = st.opacity < 0.996 ? ` stop-opacity="${fmtPrec(st.opacity, 3)}"` : '';
      return `<stop offset="${fmtPrec(st.offset, 4)}" stop-color="${st.color}"${op}/>`;
    }).join('');
    if (def.kind === 'linear') {
      defStrs.push(
        `<linearGradient id="${def.id}" gradientUnits="userSpaceOnUse" spreadMethod="pad" x1="${fmtPrec(def.coords[0], 4)}" y1="${fmtPrec(def.coords[1], 4)}" x2="${fmtPrec(def.coords[2], 4)}" y2="${fmtPrec(def.coords[3], 4)}">${stops}</linearGradient>`,
      );
    } else {
      defStrs.push(
        `<radialGradient id="${def.id}" gradientUnits="userSpaceOnUse" spreadMethod="pad" cx="${fmtPrec(def.coords[0], 4)}" cy="${fmtPrec(def.coords[1], 4)}" r="${fmtPrec(def.coords[2], 4)}">${stops}</radialGradient>`,
      );
    }
  }
  const pathStrs: string[] = [];
  for (const band of art.bands) {
    const op = band.opacity < 0.996 ? ` fill-opacity="${band.opacity.toFixed(3)}"` : '';
    const rule = band.evenOdd ? ' fill-rule="evenodd"' : '';
    const stroke = band.stroke && band.strokeWidth
      ? ` stroke="${band.stroke}" stroke-width="${fmtPrec(band.strokeWidth, 4)}" stroke-linejoin="round"${band.opacity < 0.996 ? ` stroke-opacity="${band.opacity.toFixed(3)}"` : ''}`
      : '';
    pathStrs.push(`<path d="${band.d}" fill="${band.fill}"${op}${rule}${stroke}/>`);
  }
  return { defs: defStrs.join(''), paths: pathStrs.join('') };
}
