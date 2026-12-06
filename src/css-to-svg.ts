// CSS background/gradient -> SVG translator (cube textures & dev lab).
// Translates CSS `background-image` (linear-gradient, repeating-linear-gradient,
// radial-gradient, repeating-radial-gradient, conic-gradient, url(...)),
// `background-size`, `background-position`, `background-repeat`,
// `background-color`, `opacity`, and `background` shorthand into mathematically
// equivalent SVG <defs>, <pattern>, <image>, and gradient primitives.

import { cssColorFallback, parseColorInput, parseHex } from './color';

export interface ImageSize {
  width: number;
  height: number;
  isSvg?: boolean;
}

export interface CssToSvgOptions {
  width: number;
  height: number;
  idPrefix?: string;
  imageSizes?: Readonly<Record<string, ImageSize>>;
  quality?: 'full' | 'preview';
}

export interface LayerSummary {
  index: number;
  kind: 'linear' | 'repeating-linear' | 'radial' | 'repeating-radial' | 'conic' | 'repeating-conic' | 'image' | 'svg';
  tileWidth: number;
  tileHeight: number;
  posX: number;
  posY: number;
  tiled: boolean;
  stops: number;
  detail: string;
}

export interface CssToSvgResult {
  svg: string;
  defs: string;
  body: string;
  backgroundColor: string | null;
  opacity: number | null;
  layers: LayerSummary[];
  imageUrls: string[];
  representativeColor: string | null;
  opaque: boolean;
  warnings: string[];
  appliedCss: Record<string, string>;
}

interface LengthVal {
  px: number;
  pct: number;
  auto?: boolean;
}

interface ParsedStop {
  color: string;
  opacity: number;
  isTransparent: boolean;
  pos: LengthVal | null;
}

interface ResolvedStop {
  color: string;
  opacity: number;
  isTransparent: boolean;
  px: number;
}

interface LayerSpec {
  rawImage: string;
  sizeW: LengthVal;
  sizeH: LengthVal;
  sizeKeyword: 'cover' | 'contain' | null;
  hasExplicitSize: boolean;
  posX: LengthVal;
  posY: LengthVal;
  repeat: 'repeat' | 'repeat-x' | 'repeat-y' | 'no-repeat';
  blend: string | null;
}

const fmt = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// Split a CSS string by `sep` at parenthesis/quote depth 0.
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

// Split whitespace-separated CSS tokens while keeping function calls and quotes intact.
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
    } else if (ch === '(') {
      if (start === -1) start = i;
      depth++;
    } else if (ch === ')') {
      if (depth > 0) depth--;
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

// Evaluate CSS calc() expressions into an affine length { px, pct } so mixed
// expressions like `calc(25%/3)` or `calc(50% - 4px)` resolve accurately.
interface CalcVal {
  px: number;
  pct: number;
  isDim: boolean;
}

function evalCalcExpr(expr: string): CalcVal | null {
  let pos = 0;
  const s = expr;
  const skipWs = () => { while (pos < s.length && /\s/.test(s[pos])) pos++; };

  const parsePrimary = (): CalcVal | null => {
    skipWs();
    if (pos >= s.length) return null;
    if (s[pos] === '+' || s[pos] === '-') {
      const sign = s[pos++] === '-' ? -1 : 1;
      const inner = parsePrimary();
      return inner ? { px: inner.px * sign, pct: inner.pct * sign, isDim: inner.isDim } : null;
    }
    const fnMatch = /^(calc|sin|cos|tan|sqrt|abs)\(/i.exec(s.slice(pos));
    if (fnMatch) {
      const fn = fnMatch[1].toLowerCase();
      pos += fnMatch[0].length;
      const inner = parseAddSub();
      skipWs();
      if (!inner || s[pos] !== ')') return null;
      pos++;
      if (fn === 'calc') return inner;
      if (fn === 'sin') return { px: Math.sin((inner.px * Math.PI) / 180), pct: 0, isDim: false };
      if (fn === 'cos') return { px: Math.cos((inner.px * Math.PI) / 180), pct: 0, isDim: false };
      if (fn === 'tan') return { px: Math.tan((inner.px * Math.PI) / 180), pct: 0, isDim: false };
      if (fn === 'sqrt') return inner.px >= 0 ? { px: Math.sqrt(inner.px), pct: 0, isDim: false } : null;
      return { px: Math.abs(inner.px), pct: Math.abs(inner.pct), isDim: inner.isDim };
    }
    if (s[pos] === '(') {
      pos++;
      const inner = parseAddSub();
      skipWs();
      if (!inner || s[pos] !== ')') return null;
      pos++;
      return inner;
    }
    const m = /^(\d+\.?\d*|\.\d+)(px|%|rem|em|deg|rad|grad|turn)?/i.exec(s.slice(pos));
    if (!m) return null;
    pos += m[0].length;
    const v = parseFloat(m[1]);
    const unit = m[2]?.toLowerCase();
    if (!unit) return { px: v, pct: 0, isDim: false };
    if (unit === '%') return { px: 0, pct: v, isDim: true };
    if (unit === 'rem' || unit === 'em') return { px: v * 16, pct: 0, isDim: true };
    if (unit === 'rad') return { px: (v * 180) / Math.PI, pct: 0, isDim: true };
    if (unit === 'grad') return { px: v * 0.9, pct: 0, isDim: true };
    if (unit === 'turn') return { px: v * 360, pct: 0, isDim: true };
    return { px: v, pct: 0, isDim: true };
  };

  const parseMulDiv = (): CalcVal | null => {
    let left = parsePrimary();
    if (!left) return null;
    while (true) {
      skipWs();
      const op = s[pos];
      if (op !== '*' && op !== '/') break;
      pos++;
      const right = parsePrimary();
      if (!right) return null;
      if (op === '*') {
        if (!left.isDim) left = { px: left.px * right.px, pct: left.px * right.pct, isDim: right.isDim };
        else if (!right.isDim) left = { px: left.px * right.px, pct: left.pct * right.px, isDim: left.isDim };
        else return null;
      } else {
        if (right.isDim || Math.abs(right.px) < 1e-12) return null;
        left = { px: left.px / right.px, pct: left.pct / right.px, isDim: left.isDim };
      }
    }
    return left;
  };

  const parseAddSub = (): CalcVal | null => {
    let left = parseMulDiv();
    if (!left) return null;
    while (true) {
      skipWs();
      const op = s[pos];
      if (op !== '+' && op !== '-') break;
      pos++;
      const right = parseMulDiv();
      if (!right) return null;
      const sign = op === '-' ? -1 : 1;
      left = {
        px: left.px + right.px * sign,
        pct: left.pct + right.pct * sign,
        isDim: left.isDim || right.isDim,
      };
    }
    return left;
  };

  const result = parseAddSub();
  skipWs();
  return result && pos === s.length ? result : null;
}

const evalLength = (len: LengthVal, ref: number): number => len.px + (len.pct / 100) * ref;

function parseLength(token: string): LengthVal | null {
  const t = token.trim();
  const low = t.toLowerCase();
  if (low === 'auto') return { px: 0, pct: 0, auto: true };
  if (low === '0') return { px: 0, pct: 0 };
  if (low.startsWith('calc(') && low.endsWith(')')) {
    const res = evalCalcExpr(t.slice(5, -1));
    return res ? { px: res.px, pct: res.pct } : null;
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%|rem|em|vw|vh)?$/.exec(low);
  if (!m) return null;
  const val = parseFloat(m[1]);
  const unit = m[2] ?? 'px';
  if (unit === '%') return { px: 0, pct: val };
  if (unit === 'rem' || unit === 'em') return { px: val * 16, pct: 0 };
  return { px: val, pct: 0 };
}

function parsePositionKeyword(token: string, axis: 'x' | 'y'): LengthVal | null {
  const t = token.trim().toLowerCase();
  if (t === 'center') return { px: 0, pct: 50 };
  if (axis === 'x') {
    if (t === 'left') return { px: 0, pct: 0 };
    if (t === 'right') return { px: 0, pct: 100 };
  } else {
    if (t === 'top') return { px: 0, pct: 0 };
    if (t === 'bottom') return { px: 0, pct: 100 };
  }
  return parseLength(token);
}

// Full CSS Values & Units L4 `<position>` parser supporting 1-, 2-, 3-, and
// 4-value edge-offset syntax (e.g. `left 50% bottom calc(-.8*24px)`).
function parsePositionPair(raw: string): [LengthVal, LengthVal] {
  const parts = tokenizeSpace(raw.trim());
  if (!parts.length) return [{ px: 0, pct: 0 }, { px: 0, pct: 0 }];

  const isXKey = (t: string) => t === 'left' || t === 'right';
  const isYKey = (t: string) => t === 'top' || t === 'bottom';
  const isEdgeKey = (t: string) => isXKey(t) || isYKey(t) || t === 'center';
  const fromEdge = (edge: string, offset: LengthVal | null): LengthVal => {
    const o = offset ?? { px: 0, pct: 0 };
    if (edge === 'right' || edge === 'bottom') return { px: -o.px, pct: 100 - o.pct };
    if (edge === 'center') return { px: 0, pct: 50 };
    return o;
  };

  // 1-value syntax
  if (parts.length === 1) {
    const t = parts[0].toLowerCase();
    if (isYKey(t)) return [{ px: 0, pct: 50 }, fromEdge(t, null)];
    return [parsePositionKeyword(parts[0], 'x') ?? { px: 0, pct: 0 }, { px: 0, pct: 50 }];
  }

  // 2-value syntax
  if (parts.length === 2) {
    const a = parts[0].toLowerCase();
    const b = parts[1].toLowerCase();
    if (isYKey(a) && (isXKey(b) || b === 'center')) {
      return [fromEdge(b, null), fromEdge(a, null)];
    }
    return [
      parsePositionKeyword(parts[0], 'x') ?? { px: 0, pct: 0 },
      parsePositionKeyword(parts[1], 'y') ?? { px: 0, pct: 0 },
    ];
  }

  // 3- and 4-value edge-offset syntax
  let x: LengthVal | null = null;
  let y: LengthVal | null = null;
  for (let i = 0; i < parts.length; i++) {
    const low = parts[i].toLowerCase();
    if (isXKey(low)) {
      const next = i + 1 < parts.length && !isEdgeKey(parts[i + 1].toLowerCase()) ? parseLength(parts[++i]) : null;
      x = fromEdge(low, next);
    } else if (isYKey(low)) {
      const next = i + 1 < parts.length && !isEdgeKey(parts[i + 1].toLowerCase()) ? parseLength(parts[++i]) : null;
      y = fromEdge(low, next);
    } else if (low === 'center') {
      if (x === null) x = { px: 0, pct: 50 };
      else if (y === null) y = { px: 0, pct: 50 };
    } else {
      const len = parseLength(parts[i]);
      if (len) {
        if (x === null) x = len;
        else if (y === null) y = len;
      }
    }
  }
  return [x ?? { px: 0, pct: 50 }, y ?? { px: 0, pct: 50 }];
}

function parseSizePair(raw: string): {
  w: LengthVal;
  h: LengthVal;
  keyword: 'cover' | 'contain' | null;
  explicit: boolean;
} {
  const parts = tokenizeSpace(raw.trim());
  if (!parts.length) return { w: { px: 0, pct: 0, auto: true }, h: { px: 0, pct: 0, auto: true }, keyword: null, explicit: false };
  const first = parts[0].toLowerCase();
  if (first === 'cover' || first === 'contain') {
    return { w: { px: 0, pct: 0, auto: true }, h: { px: 0, pct: 0, auto: true }, keyword: first, explicit: true };
  }
  if (first === 'auto' && parts.length === 1) {
    return { w: { px: 0, pct: 0, auto: true }, h: { px: 0, pct: 0, auto: true }, keyword: null, explicit: false };
  }
  const w = parseLength(parts[0]) ?? { px: 0, pct: 0, auto: true };
  const h = parts[1] ? (parseLength(parts[1]) ?? { px: 0, pct: 0, auto: true }) : { px: 0, pct: 0, auto: true };
  const explicit = !w.auto || !h.auto;
  return { w, h, keyword: null, explicit };
}

function resolveSize(
  w: LengthVal,
  h: LengthVal,
  keyword: 'cover' | 'contain' | null,
  boxW: number,
  boxH: number,
  intrinsic?: ImageSize,
): [number, number] {
  if (keyword === 'contain' || keyword === 'cover') {
    if (intrinsic && intrinsic.width > 0 && intrinsic.height > 0) {
      const scale = keyword === 'contain'
        ? Math.min(boxW / intrinsic.width, boxH / intrinsic.height)
        : Math.max(boxW / intrinsic.width, boxH / intrinsic.height);
      return [Math.max(0.5, intrinsic.width * scale), Math.max(0.5, intrinsic.height * scale)];
    }
    return [boxW, boxH];
  }
  const rw = w.auto ? null : evalLength(w, boxW);
  const rh = h.auto ? null : evalLength(h, boxH);
  if (rw !== null && rh !== null) return [Math.max(0.5, rw), Math.max(0.5, rh)];
  if (intrinsic && intrinsic.width > 0 && intrinsic.height > 0) {
    if (rw !== null) return [Math.max(0.5, rw), Math.max(0.5, rw * (intrinsic.height / intrinsic.width))];
    if (rh !== null) return [Math.max(0.5, rh * (intrinsic.width / intrinsic.height)), Math.max(0.5, rh)];
    return [intrinsic.width, intrinsic.height];
  }
  if (rw !== null) return [Math.max(0.5, rw), Math.max(0.5, boxH)];
  if (rh !== null) return [Math.max(0.5, boxW), Math.max(0.5, rh)];
  return [boxW, boxH];
}

function resolveBgPos(pos: LengthVal, container: number, tile: number): number {
  return pos.px + (container - tile) * (pos.pct / 100);
}

function parseAngleDeg(token: string): number | null {
  const t = token.trim();
  const low = t.toLowerCase();
  if (low === '0') return 0;
  if (low.startsWith('calc(') && low.endsWith(')')) {
    const res = evalCalcExpr(t.slice(5, -1));
    return res ? res.px + (res.pct / 100) * 360 : null;
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/i.exec(low);
  if (!m) return null;
  const v = parseFloat(m[1]);
  switch (m[2].toLowerCase()) {
    case 'deg': return v;
    case 'rad': return (v * 180) / Math.PI;
    case 'grad': return v * 0.9;
    case 'turn': return v * 360;
    default: return v;
  }
}

// Split CSS colour into SVG-safe `stop-color` and `stop-opacity`.
function splitColorAlpha(raw: string): { color: string; opacity: number; isTransparent: boolean } {
  const c = raw.trim();
  const lower = c.toLowerCase();
  if (lower === 'transparent') {
    return { color: '#000000', opacity: 0, isTransparent: true };
  }
  // 8-digit hex #rrggbbaa
  const hex8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(c);
  if (hex8) {
    const a = parseInt(hex8[2], 16) / 255;
    return { color: `#${hex8[1]}`, opacity: a, isTransparent: a === 0 };
  }
  // 4-digit hex #rgba
  const hex4 = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(c);
  if (hex4) {
    const a = parseInt(hex4[4] + hex4[4], 16) / 255;
    return {
      color: `#${hex4[1]}${hex4[1]}${hex4[2]}${hex4[2]}${hex4[3]}${hex4[3]}`,
      opacity: a,
      isTransparent: a === 0,
    };
  }
  // rgba(r, g, b, a) or rgb(r g b / a)
  const rgbaComma = /^rgba?\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\s*\)$/i.exec(c);
  if (rgbaComma) {
    const alphaRaw = rgbaComma[4].trim();
    const a = alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
    const clamped = Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1;
    return {
      color: `rgb(${rgbaComma[1].trim()}, ${rgbaComma[2].trim()}, ${rgbaComma[3].trim()})`,
      opacity: clamped,
      isTransparent: clamped === 0,
    };
  }
  const slashAlpha = /^([a-z]+\([^/]+)\/\s*([^)]+)\)$/i.exec(c);
  if (slashAlpha) {
    const alphaRaw = slashAlpha[2].trim();
    const a = alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
    const clamped = Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1;
    return {
      color: cssColorFallback(`${slashAlpha[1].trim()})`),
      opacity: clamped,
      isTransparent: clamped === 0,
    };
  }
  return { color: cssColorFallback(c), opacity: 1, isTransparent: false };
}

function parseColorStops(rawArgs: string[], lineLen: number): ResolvedStop[] {
  const parsed: ParsedStop[] = [];
  for (const raw of rawArgs) {
    const tokens = tokenizeSpace(raw.trim());
    if (!tokens.length) continue;
    // Standalone length/percentage token is a CSS colour transition hint — skip
    // (or preserve position gracefully without emitting a broken colour stop).
    if (tokens.length === 1 && parseLength(tokens[0]) !== null) continue;

    // Extract trailing 0..2 stop positions (lengths, percentages, or calc()).
    const positions: LengthVal[] = [];
    while (tokens.length > 1 && positions.length < 2) {
      const maybeLen = parseLength(tokens[tokens.length - 1]);
      if (!maybeLen || maybeLen.auto) break;
      positions.unshift(maybeLen);
      tokens.pop();
    }
    const colorRaw = tokens.join(' ');
    const { color, opacity, isTransparent } = splitColorAlpha(colorRaw);
    if (!positions.length) {
      parsed.push({ color, opacity, isTransparent, pos: null });
    } else {
      for (const pos of positions) {
        parsed.push({ color, opacity, isTransparent, pos });
      }
    }
  }
  if (!parsed.length) return [];

  // Resolve to pixels along the gradient line (CSS Images L3/L4 stop fixup).
  const pxList: (number | null)[] = parsed.map((s) =>
    s.pos === null ? null : evalLength(s.pos, lineLen),
  );
  if (pxList[0] === null) pxList[0] = 0;
  if (pxList[pxList.length - 1] === null) pxList[pxList.length - 1] = lineLen;

  // Enforce monotonic non-decreasing positions before filling gaps.
  let maxSoFar = pxList[0]!;
  for (let i = 1; i < pxList.length; i++) {
    if (pxList[i] !== null) {
      if (pxList[i]! < maxSoFar) pxList[i] = maxSoFar;
      else maxSoFar = pxList[i]!;
    }
  }

  // Linearly interpolate any unspecified intermediate stops.
  let i = 0;
  while (i < pxList.length) {
    if (pxList[i] !== null) { i++; continue; }
    const startIdx = i - 1;
    let endIdx = i;
    while (endIdx < pxList.length && pxList[endIdx] === null) endIdx++;
    const startPx = pxList[startIdx]!;
    const endPx = pxList[endIdx]!;
    const span = endIdx - startIdx;
    for (let k = startIdx + 1; k < endIdx; k++) {
      pxList[k] = startPx + ((endPx - startPx) * (k - startIdx)) / span;
    }
    i = endIdx + 1;
  }

  const resolved: ResolvedStop[] = parsed.map((s, idx) => ({
    color: s.color,
    opacity: s.opacity,
    isTransparent: s.isTransparent,
    px: pxList[idx]!,
  }));

  // Match CSS premultiplied-alpha blending: when a soft transition goes into or
  // out of `transparent`, inherit the neighbour's RGB so SVG doesn't fringe grey.
  for (let k = 0; k < resolved.length; k++) {
    if (!resolved[k].isTransparent) continue;
    const prev = resolved[k - 1];
    const next = resolved[k + 1];
    if (prev && !prev.isTransparent && Math.abs(prev.px - resolved[k].px) > 1e-4) {
      resolved[k].color = prev.color;
    } else if (next && !next.isTransparent && Math.abs(next.px - resolved[k].px) > 1e-4) {
      resolved[k].color = next.color;
    }
  }

  return resolved;
}

function renderStopsXml(stops: readonly { offset: number; color: string; opacity: number }[], indent: string): string {
  return stops.map((s) => {
    const pct = `${fmt(Math.max(0, Math.min(1, s.offset)) * 100)}%`;
    const op = s.opacity < 0.9995 ? ` stop-opacity="${fmt(s.opacity)}"` : '';
    return `${indent}<stop offset="${pct}" stop-color="${esc(s.color)}"${op}/>`;
  }).join('\n');
}

function parseLinearDirection(
  prelude: string,
  w: number,
  h: number,
  legacyWebkit: boolean,
): { angleRad: number; label: string } | null {
  const t = prelude.trim().toLowerCase();
  const deg = parseAngleDeg(t);
  if (deg !== null) {
    // Legacy `-webkit-linear-gradient(45deg, ...)` measured CCW from +X (90 - deg).
    const cssDeg = legacyWebkit ? 90 - deg : deg;
    return { angleRad: (cssDeg * Math.PI) / 180, label: `${fmt(cssDeg)}deg` };
  }
  const toMatch = /^to\s+(.+)$/.exec(t);
  const dirText = toMatch ? toMatch[1].trim() : legacyWebkit ? t : null;
  if (!dirText) return null;
  const words = new Set(dirText.split(/\s+/));
  const validWords = ['top', 'bottom', 'left', 'right'];
  if (![...words].every((word) => validWords.includes(word))) return null;

  let top = words.has('top');
  let bottom = words.has('bottom');
  let left = words.has('left');
  let right = words.has('right');
  // Legacy `-webkit-linear-gradient(top, ...)` specified the STARTING side.
  if (legacyWebkit && !toMatch) {
    [top, bottom] = [bottom, top];
    [left, right] = [right, left];
  }
  if (top && !left && !right) return { angleRad: 0, label: 'to top' };
  if (right && !top && !bottom) return { angleRad: Math.PI / 2, label: 'to right' };
  if (bottom && !left && !right) return { angleRad: Math.PI, label: 'to bottom' };
  if (left && !top && !bottom) return { angleRad: (3 * Math.PI) / 2, label: 'to left' };

  // CSS Images L3 exact corner direction: perpendicular to the corner diagonal.
  const cornerAngle = Math.atan2(h, w);
  if (top && right) return { angleRad: cornerAngle, label: 'to top right' };
  if (bottom && right) return { angleRad: Math.PI - cornerAngle, label: 'to bottom right' };
  if (bottom && left) return { angleRad: Math.PI + cornerAngle, label: 'to bottom left' };
  if (top && left) return { angleRad: 2 * Math.PI - cornerAngle, label: 'to top left' };
  return null;
}

interface ColorSample {
  color: string;
  opacity: number;
}

function buildLinearGradient(
  gradId: string,
  args: string[],
  repeating: boolean,
  legacyWebkit: boolean,
  tileW: number,
  tileH: number,
): { def: string; detail: string; stopCount: number; solidFallback?: string; samples: ColorSample[]; fullyOpaque: boolean } {
  let angleRad = Math.PI;   // CSS default: 180deg (to bottom)
  let detail = '180deg';
  let stopArgs = args;
  if (args.length >= 2) {
    const dir = parseLinearDirection(args[0], tileW, tileH, legacyWebkit);
    if (dir) {
      angleRad = dir.angleRad;
      detail = dir.label;
      stopArgs = args.slice(1);
    }
  }

  const dx = Math.sin(angleRad);
  const dy = -Math.cos(angleRad);
  const lineLen = Math.abs(tileW * dx) + Math.abs(tileH * dy);
  const half = lineLen * 0.5;
  const xStart = tileW * 0.5 - half * dx;
  const yStart = tileH * 0.5 - half * dy;

  const stops = parseColorStops(stopArgs, lineLen);
  if (!stops.length) {
    return { def: '', detail, stopCount: 0, solidFallback: 'none', samples: [], fullyOpaque: false };
  }
  const samples = stops.map((s) => ({ color: s.color, opacity: s.opacity }));
  const fullyOpaque = stops.every((s) => s.opacity >= 0.995);

  if (repeating) {
    const first = stops[0].px;
    const last = stops[stops.length - 1].px;
    const period = last - first;
    if (period <= 1e-4) {
      return { def: '', detail: `${detail} (0px period)`, stopCount: stops.length, solidFallback: stops[stops.length - 1].color, samples, fullyOpaque };
    }
    const x1 = xStart + dx * first;
    const y1 = yStart + dy * first;
    const x2 = xStart + dx * last;
    const y2 = yStart + dy * last;
    const mapped = stops.map((s) => ({
      offset: (s.px - first) / period,
      color: s.color,
      opacity: s.opacity,
    }));
    const def = [
      `    <linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" spreadMethod="repeat" x1="${fmt(x1)}" y1="${fmt(y1)}" x2="${fmt(x2)}" y2="${fmt(y2)}">`,
      renderStopsXml(mapped, '      '),
      '    </linearGradient>',
    ].join('\n');
    return { def, detail: `${detail}, period ${fmt(period)}px`, stopCount: stops.length, samples, fullyOpaque };
  }

  // Non-repeating: expand SVG endpoints if any stop lies outside [0, lineLen].
  const minPx = Math.min(0, stops[0].px);
  const maxPx = Math.max(lineLen, stops[stops.length - 1].px);
  const span = Math.max(1e-4, maxPx - minPx);
  const x1 = xStart + dx * minPx;
  const y1 = yStart + dy * minPx;
  const x2 = xStart + dx * maxPx;
  const y2 = yStart + dy * maxPx;
  const mapped = stops.map((s) => ({
    offset: (s.px - minPx) / span,
    color: s.color,
    opacity: s.opacity,
  }));
  const def = [
    `    <linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="${fmt(x1)}" y1="${fmt(y1)}" x2="${fmt(x2)}" y2="${fmt(y2)}">`,
    renderStopsXml(mapped, '      '),
    '    </linearGradient>',
  ].join('\n');
  return { def, detail, stopCount: stops.length, samples, fullyOpaque };
}

interface RadialPrelude {
  shape: 'circle' | 'ellipse' | null;
  extent: 'closest-side' | 'farthest-side' | 'closest-corner' | 'farthest-corner' | null;
  explicitRadii: LengthVal[];
  cx: number;
  cy: number;
}

function parseRadialPrelude(raw: string, w: number, h: number): RadialPrelude | null {
  const s = raw.trim();
  const atSplit = /\bat\b/i.exec(s);
  const left = (atSplit ? s.slice(0, atSplit.index) : s).trim();
  const right = atSplit ? s.slice(atSplit.index + 2).trim() : '';

  const tokens = left ? tokenizeSpace(left) : [];
  let shape: RadialPrelude['shape'] = null;
  let extent: RadialPrelude['extent'] = null;
  const explicitRadii: LengthVal[] = [];

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'circle' || low === 'ellipse') {
      shape = low;
    } else if (low === 'closest-side' || low === 'farthest-side' || low === 'closest-corner' || low === 'farthest-corner') {
      extent = low;
    } else {
      const len = parseLength(tok);
      if (!len || len.auto) return null;   // Not a radial prelude — probably a colour stop!
      explicitRadii.push(len);
    }
  }

  if (!atSplit && !shape && !extent && !explicitRadii.length) return null;

  let cx = w * 0.5;
  let cy = h * 0.5;
  if (right) {
    const [px, py] = parsePositionPair(right);
    cx = evalLength(px, w);
    cy = evalLength(py, h);
  }
  return { shape, extent, explicitRadii, cx, cy };
}

function buildRadialGradient(
  gradId: string,
  args: string[],
  repeating: boolean,
  tileW: number,
  tileH: number,
): { def: string; detail: string; stopCount: number; solidFallback?: string; samples: ColorSample[]; fullyOpaque: boolean } {
  let prelude: RadialPrelude = {
    shape: null,
    extent: null,
    explicitRadii: [],
    cx: tileW * 0.5,
    cy: tileH * 0.5,
  };
  let stopArgs = args;
  if (args.length >= 2) {
    const parsed = parseRadialPrelude(args[0], tileW, tileH);
    if (parsed) {
      prelude = parsed;
      stopArgs = args.slice(1);
    }
  }

  const { cx, cy } = prelude;
  const dxNear = Math.min(Math.abs(cx), Math.abs(tileW - cx));
  const dxFar = Math.max(Math.abs(cx), Math.abs(tileW - cx));
  const dyNear = Math.min(Math.abs(cy), Math.abs(tileH - cy));
  const dyFar = Math.max(Math.abs(cy), Math.abs(tileH - cy));

  const shape = prelude.shape ?? (prelude.explicitRadii.length === 1 ? 'circle' : 'ellipse');
  const extent = prelude.extent ?? 'farthest-corner';

  let rx: number;
  let ry: number;
  if (prelude.explicitRadii.length === 1) {
    const r = prelude.explicitRadii[0];
    rx = ry = evalLength(r, Math.hypot(tileW, tileH) * 0.5);
  } else if (prelude.explicitRadii.length >= 2) {
    const a = prelude.explicitRadii[0];
    const b = prelude.explicitRadii[1];
    rx = evalLength(a, tileW);
    ry = evalLength(b, tileH);
  } else if (shape === 'circle') {
    let r: number;
    if (extent === 'closest-side') r = Math.min(dxNear, dyNear);
    else if (extent === 'farthest-side') r = Math.max(dxFar, dyFar);
    else if (extent === 'closest-corner') r = Math.hypot(dxNear, dyNear);
    else r = Math.hypot(dxFar, dyFar);
    rx = ry = r;
  } else {
    if (extent === 'closest-side') { rx = dxNear; ry = dyNear; }
    else if (extent === 'farthest-side') { rx = dxFar; ry = dyFar; }
    else if (extent === 'closest-corner') { rx = dxNear * Math.SQRT2; ry = dyNear * Math.SQRT2; }
    else { rx = dxFar * Math.SQRT2; ry = dyFar * Math.SQRT2; }
  }

  rx = Math.max(0.01, rx);
  ry = Math.max(0.01, ry);
  const stops = parseColorStops(stopArgs, rx);
  if (!stops.length) {
    return { def: '', detail: `${shape} at (${fmt(cx)},${fmt(cy)})`, stopCount: 0, solidFallback: 'none', samples: [], fullyOpaque: false };
  }
  const samples = stops.map((s) => ({ color: s.color, opacity: s.opacity }));
  const fullyOpaque = stops.every((s) => s.opacity >= 0.995);

  const ratio = ry / rx;
  const transformAttr = Math.abs(ratio - 1) > 1e-3
    ? ` gradientTransform="translate(${fmt(cx)} ${fmt(cy)}) scale(1 ${fmt(ratio)}) translate(${fmt(-cx)} ${fmt(-cy)})"`
    : '';
  const sizeLabel = prelude.explicitRadii.length
    ? `${fmt(rx)}×${fmt(ry)}`
    : extent;
  const detail = `${shape} ${sizeLabel} at (${fmt(cx)}, ${fmt(cy)})`;

  if (repeating) {
    const first = Math.max(0, stops[0].px);
    const last = Math.max(first, stops[stops.length - 1].px);
    const period = last - first;
    if (period <= 1e-4) {
      return { def: '', detail, stopCount: stops.length, solidFallback: stops[stops.length - 1].color, samples, fullyOpaque };
    }
    if (first <= 0.01) {
      const mapped = stops.map((s) => ({
        offset: Math.max(0, s.px) / last,
        color: s.color,
        opacity: s.opacity,
      }));
      const def = [
        `    <radialGradient id="${gradId}" gradientUnits="userSpaceOnUse" spreadMethod="repeat" cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(last)}"${transformAttr}>`,
        renderStopsXml(mapped, '      '),
        '    </radialGradient>',
      ].join('\n');
      return { def, detail: `${detail}, period ${fmt(period)}px`, stopCount: stops.length, samples, fullyOpaque };
    }
    // Unroll repeating rings when the repeat cycle begins past r = 0.
    const maxR = Math.max(rx, Math.hypot(dxFar, dyFar / Math.max(0.05, ratio)));
    const unrolled: { offset: number; color: string; opacity: number }[] = [];
    const maxCycles = Math.min(40, Math.ceil(maxR / period) + 1);
    for (let cycle = 0; cycle < maxCycles; cycle++) {
      const base = first + cycle * period;
      if (base > maxR) break;
      for (const s of stops) {
        const pos = base + (s.px - first);
        if (pos <= maxR + 1e-3) {
          unrolled.push({ offset: Math.min(1, pos / maxR), color: s.color, opacity: s.opacity });
        }
      }
    }
    const def = [
      `    <radialGradient id="${gradId}" gradientUnits="userSpaceOnUse" cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(maxR)}"${transformAttr}>`,
      renderStopsXml(unrolled, '      '),
      '    </radialGradient>',
    ].join('\n');
    return { def, detail: `${detail}, unrolled ${maxCycles} cycles`, stopCount: unrolled.length, samples, fullyOpaque };
  }

  const maxStop = Math.max(rx, stops[stops.length - 1].px);
  const mapped = stops.map((s) => ({
    offset: Math.max(0, s.px) / maxStop,
    color: s.color,
    opacity: s.opacity,
  }));
  const def = [
    `    <radialGradient id="${gradId}" gradientUnits="userSpaceOnUse" cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(maxStop)}"${transformAttr}>`,
    renderStopsXml(mapped, '      '),
    '    </radialGradient>',
  ].join('\n');
  return { def, detail, stopCount: stops.length, samples, fullyOpaque };
}

// Translate CSS conic-gradient / repeating-conic-gradient into SVG polygon
// wedges. Hard-stop sectors (like checkerboard/pinwheel patterns) are exact;
// smooth colour ramps and CSS Images L4 colour transition hints are adaptively
// subdivided by colour delta (< 1.6 sRGB steps/wedge) for visually seamless
// vector output.
function buildConicWedges(
  args: string[],
  repeating: boolean,
  tileW: number,
  tileH: number,
  preview = false,
): { shapes: string; detail: string; stopCount: number; exact: boolean; samples: ColorSample[]; fullyOpaque: boolean } {
  let fromDeg = 0;
  let cx = tileW * 0.5;
  let cy = tileH * 0.5;
  let stopArgs = args;

  if (args.length >= 2) {
    const first = args[0].trim();
    const fromMatch = /^from\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:deg|rad|grad|turn)?|calc\([^)]+\))/i.exec(first);
    const atMatch = /\bat\s+(.+)$/i.exec(first);
    if (fromMatch || atMatch) {
      if (fromMatch) fromDeg = parseAngleDeg(fromMatch[1]) ?? 0;
      if (atMatch) {
        const [px, py] = parsePositionPair(atMatch[1]);
        cx = evalLength(px, tileW);
        cy = evalLength(py, tileH);
      }
      stopArgs = args.slice(1);
    }
  }

  const parseConicAngleDeg = (tok: string): number | null => {
    const d = parseAngleDeg(tok);
    if (d !== null) return d;
    const t = tok.trim();
    if (t.endsWith('%')) {
      const p = parseFloat(t);
      if (Number.isFinite(p)) return (p / 100) * 360;
    }
    const len = parseLength(t);
    if (len && !len.auto && len.px === 0 && t.includes('%')) return (len.pct / 100) * 360;
    return null;
  };

  // Parse angle stops and CSS Images L4 colour transition hints (standalone angles/percentages).
  interface RawConicStop {
    color: string;
    opacity: number;
    deg: number | null;
    hintBefore: number | null;
  }
  const rawStops: RawConicStop[] = [];
  let pendingHint: number | null = null;
  for (const raw of stopArgs) {
    const tokens = tokenizeSpace(raw.trim());
    if (!tokens.length) continue;
    if (tokens.length === 1) {
      const hintDeg = parseConicAngleDeg(tokens[0]);
      if (hintDeg !== null) {
        pendingHint = hintDeg;
        continue;
      }
    }
    const degs: number[] = [];
    while (tokens.length > 1 && degs.length < 2) {
      const tok = tokens[tokens.length - 1];
      const d = parseConicAngleDeg(tok);
      if (d === null) break;
      degs.unshift(d);
      tokens.pop();
    }
    const { color, opacity } = splitColorAlpha(tokens.join(' '));
    if (!degs.length) {
      rawStops.push({ color, opacity, deg: null, hintBefore: pendingHint });
    } else {
      degs.forEach((d, idx) => {
        rawStops.push({ color, opacity, deg: d, hintBefore: idx === 0 ? pendingHint : null });
      });
    }
    pendingHint = null;
  }
  if (!rawStops.length) return { shapes: '', detail: 'conic (empty)', stopCount: 0, exact: true, samples: [], fullyOpaque: false };

  // Exact CSS Images L4 stop fixup: defaults, monotonic clamping, gap interpolation.
  if (rawStops[0].deg === null) rawStops[0].deg = 0;
  if (rawStops[rawStops.length - 1].deg === null) rawStops[rawStops.length - 1].deg = 360;
  let maxSoFar = rawStops[0].deg;
  for (let i = 1; i < rawStops.length; i++) {
    if (rawStops[i].deg !== null) {
      if (rawStops[i].deg! < maxSoFar) rawStops[i].deg = maxSoFar;
      else maxSoFar = rawStops[i].deg!;
    }
  }
  for (let i = 0; i < rawStops.length; i++) {
    if (rawStops[i].deg !== null) continue;
    const prev = i - 1;
    let next = i;
    while (next < rawStops.length && rawStops[next].deg === null) next++;
    const a = rawStops[prev].deg!, b = rawStops[next].deg!;
    for (let k = prev + 1; k < next; k++) {
      rawStops[k].deg = a + ((b - a) * (k - prev)) / (next - prev);
    }
  }

  interface ResolvedConicStop {
    color: string;
    opacity: number;
    deg: number;
    hintBefore: number | null;
    rgb: [number, number, number] | null;
  }
  const stops: ResolvedConicStop[] = rawStops.map((s) => ({
    color: s.color,
    opacity: s.opacity,
    deg: s.deg!,
    hintBefore: s.hintBefore,
    rgb: colorToRgb(s.color),
  }));

  const radius = Math.hypot(Math.max(cx, tileW - cx), Math.max(cy, tileH - cy)) * 1.45;
  let exact = true;
  let wedgeCount = 0;

  const isAxisAligned = (deg: number): boolean => {
    const m = (((deg % 90) + 90) % 90);
    return m < 1e-3 || 90 - m < 1e-3;
  };

  const wedge = (startDeg: number, endDeg: number, color: string, opacity: number, crispEdges = false): string => {
    if (opacity <= 1e-4 || endDeg - startDeg <= 1e-4) return '';
    const crisp = crispEdges && isAxisAligned(fromDeg + startDeg) && isAxisAligned(fromDeg + endDeg)
      ? ' shape-rendering="crispEdges"'
      : '';
    // Split wedges > 90° so triangle fans extend past tile corners cleanly.
    const pieces = Math.max(1, Math.ceil((endDeg - startDeg) / 90));
    const out: string[] = [];
    for (let p = 0; p < pieces; p++) {
      const a0 = ((fromDeg + startDeg + ((endDeg - startDeg) * p) / pieces) * Math.PI) / 180;
      const a1 = ((fromDeg + startDeg + ((endDeg - startDeg) * (p + 1)) / pieces) * Math.PI) / 180;
      const x1 = cx + Math.sin(a0) * radius;
      const y1 = cy - Math.cos(a0) * radius;
      const x2 = cx + Math.sin(a1) * radius;
      const y2 = cy - Math.cos(a1) * radius;
      const op = opacity < 0.9995 ? ` fill-opacity="${fmt(opacity)}"` : '';
      out.push(`      <polygon points="${fmt(cx)},${fmt(cy)} ${fmt(x1)},${fmt(y1)} ${fmt(x2)},${fmt(y2)}" fill="${esc(color)}"${op}${crisp}/>`);
      wedgeCount++;
    }
    return out.join('\n');
  };

  const emitSegment = (
    d0: number,
    d1: number,
    sA: ResolvedConicStop,
    sB: ResolvedConicStop,
    hintDeg: number | null,
    sealEnd: boolean,
  ): void => {
    const clipA = Math.max(0, d0);
    const clipB = Math.min(360, d1);
    if (clipB - clipA <= 1e-4) return;
    const sameColor = sA.color === sB.color && Math.abs(sA.opacity - sB.opacity) <= 1e-3;
    if (sameColor || !sA.rgb || !sB.rgb) {
      if (!sameColor) exact = false;
      shapes.push(wedge(clipA, clipB, sA.color, sA.opacity, true));
      return;
    }

    exact = false;
    const span = d1 - d0;
    const [r0, g0, b0] = sA.rgb;
    const [r1, g1, b1] = sB.rgb;
    const a0 = sA.opacity;
    const a1 = sB.opacity;
    const opaqueRamp = a0 >= 0.995 && a1 >= 0.995;

    // CSS Images L4 §4.2.1 colour transition hint power curve: C(t) = t^(ln(0.5)/ln(h)).
    const h = hintDeg !== null ? Math.max(0, Math.min(1, (hintDeg - d0) / span)) : 0.5;
    const gamma = h > 1e-6 && h < 1 - 1e-6 && Math.abs(h - 0.5) > 1e-5
      ? Math.log(0.5) / Math.log(h)
      : 1;

    const evalMix = (t: number): number => {
      if (t <= 0) return 0;
      if (t >= 1) return 1;
      if (h <= 1e-6) return 1;
      if (h >= 1 - 1e-6) return 0;
      return gamma === 1 ? t : t ** gamma;
    };

    const evalColor = (t: number): [number, number, number, number] => {
      const f = evalMix(t);
      const a = a0 + (a1 - a0) * f;
      if (a <= 1e-5) return [0, 0, 0, 0];
      const w0 = a0 * (1 - f);
      const w1 = a1 * f;
      return [(r0 * w0 + r1 * w1) / a, (g0 * w0 + g1 * w1) / a, (b0 * w0 + b1 * w1) / a, a];
    };

    const chanDiff = (u: [number, number, number, number], v: [number, number, number, number]): number =>
      Math.max(Math.abs(u[0] - v[0]), Math.abs(u[1] - v[1]), Math.abs(u[2] - v[2]), Math.abs(u[3] - v[3]) * 255);

    const colorThreshold = preview ? 9.5 : 1.6;
    const minDeg = preview ? 1.5 : 0.08;
    const maxDepth = preview ? 8 : 12;

    const subdiv = (segA: number, segB: number, depth: number): void => {
      const t0 = (segA - d0) / span;
      const t1 = (segB - d0) / span;
      const tm = (t0 + t1) * 0.5;
      const c0 = evalColor(t0);
      const c1 = evalColor(t1);
      const cm = evalColor(tm);
      const maxDiff = Math.max(chanDiff(c0, c1), chanDiff(c0, cm) * 2, chanDiff(cm, c1) * 2);
      const degSpan = segB - segA;
      if (degSpan > 45 || (degSpan > minDeg && maxDiff > colorThreshold && depth < maxDepth)) {
        const mid = (segA + segB) * 0.5;
        subdiv(segA, mid, depth + 1);
        subdiv(mid, segB, depth + 1);
        return;
      }
      if (cm[3] <= 1e-4) return;
      // Overlap opaque trailing edges slightly so adjacent wedges never show hairline seams,
      // while keeping the final segment boundary crisp when next sector jumps colours.
      const pad = opaqueRamp && (segB < clipB - 1e-4 || sealEnd)
        ? Math.min(preview ? 0.8 : 0.25, degSpan * 0.5, 360 - segB)
        : 0;
      shapes.push(wedge(segA, segB + pad, rgbToHex(cm[0], cm[1], cm[2]), cm[3], false));
    };

    subdiv(clipA, clipB, 0);
  };

  const shapes: string[] = [];
  if (repeating) {
    const first = stops[0].deg;
    const last = stops[stops.length - 1].deg;
    const period = last - first;
    if (period > 1e-4) {
      const startCycle = Math.floor((0 - first) / period);
      const endCycle = Math.min(startCycle + 48, Math.ceil((360 - first) / period));
      for (let c = startCycle; c < endCycle; c++) {
        const off = c * period;
        for (let i = 0; i < stops.length - 1; i++) {
          const d0 = off + stops[i].deg;
          const d1 = off + stops[i + 1].deg;
          const hint = stops[i + 1].hintBefore !== null ? off + stops[i + 1].hintBefore! : null;
          const next = stops[i + 2];
          const continuousNext = Boolean(next && next.deg - stops[i + 1].deg > 1e-4);
          emitSegment(d0, d1, stops[i], stops[i + 1], hint, continuousNext);
        }
      }
    }
  } else {
    if (stops[0].deg > 1e-4) {
      shapes.push(wedge(0, Math.min(360, stops[0].deg), stops[0].color, stops[0].opacity, true));
    }
    for (let i = 0; i < stops.length - 1; i++) {
      const next = stops[i + 2];
      const continuousNext = Boolean(next && next.deg - stops[i + 1].deg > 1e-4);
      emitSegment(stops[i].deg, stops[i + 1].deg, stops[i], stops[i + 1], stops[i + 1].hintBefore, continuousNext);
    }
    const tail = stops[stops.length - 1];
    if (tail.deg < 360 - 1e-4) {
      shapes.push(wedge(Math.max(0, tail.deg), 360, tail.color, tail.opacity, true));
    }
  }

  return {
    shapes: shapes.filter(Boolean).join('\n'),
    detail: `from ${fmt(fromDeg)}deg at (${fmt(cx)}, ${fmt(cy)})${exact ? ' (exact wedges)' : ` (smooth, ${wedgeCount} wedges)`}`,
    stopCount: stops.length,
    exact,
    samples: stops.map((s) => ({ color: s.color, opacity: s.opacity })),
    fullyOpaque: stops.every((s) => s.opacity >= 0.995),
  };
}

// Substitute `--var` custom properties in CSS values (supporting nested `var(--x, fallback)`).
function resolveVars(value: string, vars: Record<string, string>, depth = 0): string {
  if (depth > 8 || !value.includes('var(')) return value;
  let out = '';
  let i = 0;
  while (i < value.length) {
    const idx = value.indexOf('var(', i);
    if (idx === -1) { out += value.slice(i); break; }
    out += value.slice(i, idx);
    let d = 1;
    let j = idx + 4;
    while (j < value.length && d > 0) {
      if (value[j] === '(') d++;
      else if (value[j] === ')') d--;
      j++;
    }
    const inner = value.slice(idx + 4, j - 1);
    const parts = splitTopLevel(inner, ',');
    const name = parts[0].trim();
    const fallback = parts.slice(1).join(',').trim();
    const resolved = name in vars ? resolveVars(vars[name], vars, depth + 1) : resolveVars(fallback, vars, depth + 1);
    out += resolved;
    i = j;
  }
  return out;
}

// Parse CSS text (raw declarations or selector block) into ordered declarations + custom vars.
function parseDeclarations(cssText: string): {
  decls: Record<string, string>;
  ordered: [string, string][];
  vars: Record<string, string>;
} {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const brace = /\{([\s\S]*)\}/.exec(clean);
  const body = brace ? brace[1] : clean;
  const rawOrdered: [string, string][] = [];
  const vars: Record<string, string> = {};
  for (const part of splitTopLevel(body, ';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const prop = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1).trim();
    if (!prop || !val) continue;
    if (prop.startsWith('--')) vars[prop] = val;
    else rawOrdered.push([prop.toLowerCase(), val]);
  }
  const decls: Record<string, string> = {};
  const ordered: [string, string][] = [];
  for (const [prop, rawVal] of rawOrdered) {
    const val = resolveVars(rawVal, vars);
    decls[prop] = val;
    ordered.push([prop, val]);
  }
  return { decls, ordered, vars };
}

const GRADIENT_RE = /^(?:-(?:webkit|moz|o)-)?(repeating-)?(linear|radial|conic)-gradient\(([\s\S]*)\)$/i;
const URL_RE = /^url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)'"\s][^)]*?))\s*\)$/i;
const CSS_DECL_RE = /(?:^|[;{\s])(?:--[a-z0-9_-]+|(?:-webkit-)?background(?:-(?:image|color|size|position|position-x|position-y|repeat|blend-mode))?|opacity)\s*:/i;
const CSS_IMAGE_FN_RE = /(?:-(?:webkit|moz|o)-)?(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(|\burl\s*\(/i;
const SVG_PROLOG_RE = /^(?:\s*(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->))*\s*/i;
const SVG_ROOT_RE = /^<svg\b([^>]*)>([\s\S]*)<\/svg\s*>$/i;

// True when a string is standalone `<svg ...>...</svg>` markup.
export function isSvgMarkup(raw: string): boolean {
  const body = raw.replace(SVG_PROLOG_RE, '').trim();
  return SVG_ROOT_RE.test(body);
}

// True when a string looks like CSS background/gradient/image declarations or values.
export function isCssBackgroundInput(raw: string): boolean {
  if (isSvgMarkup(raw)) return false;
  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!clean) return false;
  return CSS_DECL_RE.test(clean) || CSS_IMAGE_FN_RE.test(clean);
}

// Wrap bare CSS values (e.g. `linear-gradient(...)` or `center / contain url(...)`)
// as a `background:` declaration while leaving full declaration blocks untouched.
export function normalizeCssBackground(raw: string): string {
  const trimmed = raw.trim();
  const clean = trimmed.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!clean) return trimmed;
  if (clean.includes('{') || CSS_DECL_RE.test(clean)) return trimmed;
  return `background: ${trimmed.replace(/;+$/, '')};`;
}

function rgbToHex(r: number, g: number, b: number): string {
  const hx = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${hx(r)}${hx(g)}${hx(b)}`;
}

function colorToRgb(raw: string): [number, number, number] | null {
  const hex = parseColorInput(raw);
  if (!hex) return null;
  const [r, g, b] = parseHex(hex);
  return [r, g, b];
}

function parseUrlToken(raw: string): string | null {
  const m = URL_RE.exec(raw.trim());
  if (!m) return null;
  const val = m[1] ?? m[2] ?? m[3] ?? '';
  return val.replace(/\\(.)/g, '$1').trim() || null;
}

const isBgSizeToken = (tok: string): boolean => {
  const low = tok.toLowerCase();
  if (low === 'cover' || low === 'contain' || low === 'auto') return true;
  return parseLength(tok) !== null;
};

const isSvgUrl = (url: string): boolean =>
  /^data:image\/svg\+xml\b/i.test(url) || /\.svgz?(?:[?#]|$)/i.test(url);

function preserveRatioFor(
  keyword: 'cover' | 'contain' | null,
  posX: LengthVal,
  posY: LengthVal,
  hasIntrinsic: boolean,
  svgSource: boolean,
): string | null {
  if (keyword && !hasIntrinsic) {
    const xAlign = posX.pct <= 1 && posX.px === 0 ? 'xMin' : posX.pct >= 99 && posX.px === 0 ? 'xMax' : 'xMid';
    const yAlign = posY.pct <= 1 && posY.px === 0 ? 'YMin' : posY.pct >= 99 && posY.px === 0 ? 'YMax' : 'YMid';
    return `${xAlign}${yAlign} ${keyword === 'contain' ? 'meet' : 'slice'}`;
  }
  // CSS stretches raster images to fill explicit `background-size` (`none`),
  // whereas SVG background images establish a viewport and preserve their own
  // aspect ratio (SVG `<image>` default `xMidYMid meet`).
  return svgSource ? null : 'none';
}

function extractLayersFromDecls(
  decls: Record<string, string>,
  ordered: [string, string][],
  warnings: string[],
): {
  backgroundColor: string | null;
  opacity: number | null;
  layers: LayerSpec[];
  appliedCss: Record<string, string>;
} {
  let backgroundColor: string | null = decls['background-color'] ?? null;
  const opacityRaw = decls['opacity'];
  const opacity = opacityRaw !== undefined && Number.isFinite(parseFloat(opacityRaw))
    ? Math.max(0, Math.min(1, parseFloat(opacityRaw)))
    : null;

  let rawImages: string[] = [];
  let rawSizes: string[] = [];
  let rawPositions: string[] = [];
  let rawRepeats: string[] = [];
  let rawBlends: string[] = [];

  // Parse `background` shorthand first if provided.
  if (decls['background']) {
    const bgLayers = splitTopLevel(decls['background'], ',').map((s) => s.trim()).filter(Boolean);
    for (const bgLayer of bgLayers) {
      const tokens = tokenizeSpace(bgLayer);
      let imageToken: string | null = null;
      const repeatTokens: string[] = [];
      const posTokens: string[] = [];
      const sizeTokens: string[] = [];
      let afterSlash = false;
      for (const tok of tokens) {
        if (GRADIENT_RE.test(tok) || URL_RE.test(tok)) {
          imageToken = tok;
          afterSlash = false;
          continue;
        }
        const slashParts = splitTopLevel(tok, '/');
        if (slashParts.length > 1) {
          if (slashParts[0]) posTokens.push(slashParts[0]);
          afterSlash = true;
          if (slashParts[1]) sizeTokens.push(slashParts[1]);
        } else if (/^(repeat|repeat-x|repeat-y|no-repeat|space|round)$/i.test(tok)) {
          repeatTokens.push(tok.toLowerCase());
          afterSlash = false;
        } else if (/^(fixed|scroll|local|border-box|padding-box|content-box)$/i.test(tok)) {
          afterSlash = false;
          continue;
        } else if (afterSlash && sizeTokens.length < 2 && isBgSizeToken(tok)) {
          sizeTokens.push(tok);
        } else if (parsePositionKeyword(tok, 'x') || parsePositionKeyword(tok, 'y')) {
          afterSlash = false;
          posTokens.push(tok);
        } else if (tok.toLowerCase() !== 'none') {
          afterSlash = false;
          // Colour inside shorthand (allowed on final layer in CSS)
          backgroundColor = tok;
        }
      }
      if (imageToken) {
        rawImages.push(imageToken);
        rawPositions.push(posTokens.join(' ') || '0 0');
        rawSizes.push(sizeTokens.join(' ') || 'auto');
        rawRepeats.push(repeatTokens.join(' ') || 'repeat');
      }
    }
  }

  const bgImageProp = decls['background-image'] ?? decls['-webkit-background-image'];
  if (bgImageProp) {
    rawImages = splitTopLevel(bgImageProp, ',').map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== 'none');
  }

  const bgSizeProp = decls['background-size'] ?? decls['-webkit-background-size'];
  if (bgSizeProp) {
    rawSizes = splitTopLevel(bgSizeProp, ',').map((s) => s.trim()).filter(Boolean);
  }

  if (decls['background-position']) {
    rawPositions = splitTopLevel(decls['background-position'], ',').map((s) => s.trim()).filter(Boolean);
  } else if (decls['background-position-x'] || decls['background-position-y']) {
    const xs = splitTopLevel(decls['background-position-x'] ?? '0', ',');
    const ys = splitTopLevel(decls['background-position-y'] ?? '0', ',');
    const count = Math.max(xs.length, ys.length);
    rawPositions = Array.from({ length: count }, (_, i) => `${xs[i % xs.length].trim()} ${ys[i % ys.length].trim()}`);
  }

  if (decls['background-repeat']) {
    rawRepeats = splitTopLevel(decls['background-repeat'], ',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  if (decls['background-blend-mode']) {
    rawBlends = splitTopLevel(decls['background-blend-mode'], ',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  const layers: LayerSpec[] = rawImages.map((rawImage, i) => {
    const sizeRaw = rawSizes.length ? rawSizes[i % rawSizes.length] : 'auto';
    const posRaw = rawPositions.length ? rawPositions[i % rawPositions.length] : '0 0';
    const repRaw = rawRepeats.length ? rawRepeats[i % rawRepeats.length] : 'repeat';
    const blend = rawBlends.length ? rawBlends[i % rawBlends.length] : null;
    const { w, h, keyword, explicit } = parseSizePair(sizeRaw);
    const [posX, posY] = parsePositionPair(posRaw);
    let repeat: LayerSpec['repeat'] = 'repeat';
    if (repRaw === 'no-repeat' || repRaw === 'repeat-x' || repRaw === 'repeat-y' || repRaw === 'repeat') {
      repeat = repRaw;
    } else if (repRaw.includes(' ')) {
      const [rx, ry] = repRaw.split(/\s+/);
      if (rx === 'no-repeat' && ry === 'no-repeat') repeat = 'no-repeat';
      else if (rx === 'repeat' && ry === 'no-repeat') repeat = 'repeat-x';
      else if (rx === 'no-repeat' && ry === 'repeat') repeat = 'repeat-y';
    } else if (repRaw === 'space' || repRaw === 'round') {
      warnings.push(`Layer ${i + 1}: background-repeat "${repRaw}" approximated as "repeat".`);
    }
    return { rawImage, sizeW: w, sizeH: h, sizeKeyword: keyword, hasExplicitSize: explicit, posX, posY, repeat, blend };
  });

  // Collect safe CSS properties in original declaration order for the CSS reference preview box.
  const appliedCss: Record<string, string> = {};
  const allowed = new Set([
    'background', 'background-color', 'background-image', 'background-size',
    'background-position', 'background-position-x', 'background-position-y',
    'background-repeat', 'background-blend-mode', 'opacity',
  ]);
  for (const [key, val] of ordered) {
    if (allowed.has(key)) appliedCss[key] = val;
  }
  if (!appliedCss['background-size'] && decls['-webkit-background-size']) {
    appliedCss['background-size'] = decls['-webkit-background-size'];
  }
  if (!appliedCss['background-image'] && decls['-webkit-background-image']) {
    appliedCss['background-image'] = decls['-webkit-background-image'];
  }

  return { backgroundColor, opacity, layers, appliedCss };
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  }
  return out;
}

function parseSvgNumericDim(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^\s*([+]?(?:\d+\.?\d*|\.\d+))(?:px)?\s*$/i.exec(raw);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function computeSvgViewportTransform(
  vbX: number,
  vbY: number,
  vbW: number,
  vbH: number,
  targetW: number,
  targetH: number,
  parRaw: string | undefined,
): { transform: string; modeLabel: string } {
  const par = (parRaw ?? '').trim().replace(/^defer\s+/i, '');
  if (par.toLowerCase() === 'none') {
    const sx = targetW / vbW;
    const sy = targetH / vbH;
    const tx = -vbX * sx;
    const ty = -vbY * sy;
    return {
      transform: `translate(${fmt(tx)} ${fmt(ty)}) scale(${fmt(sx)} ${fmt(sy)})`,
      modeLabel: 'none',
    };
  }
  // Default to `xMidYMid slice` (cover) so rectangular SVGs fill square cube faces
  // edge-to-edge without stretching circles or leaving blank letterbox bars.
  const parts = par ? par.split(/\s+/) : [];
  const align = /^x(Min|Mid|Max)Y(Min|Mid|Max)$/.test(parts[0] ?? '') ? parts[0] : 'xMidYMid';
  const meetOrSlice = parts[1] === 'meet' || parts[1] === 'slice' ? parts[1] : 'slice';
  const s = meetOrSlice === 'meet'
    ? Math.min(targetW / vbW, targetH / vbH)
    : Math.max(targetW / vbW, targetH / vbH);
  const rw = vbW * s;
  const rh = vbH * s;
  const ax = align.startsWith('xMin') ? 0 : align.startsWith('xMax') ? targetW - rw : (targetW - rw) / 2;
  const ay = align.endsWith('YMin') ? 0 : align.endsWith('YMax') ? targetH - rh : (targetH - rh) / 2;
  const tx = ax - vbX * s;
  const ty = ay - vbY * s;
  return {
    transform: `translate(${fmt(tx)} ${fmt(ty)}) scale(${fmt(s)})`,
    modeLabel: meetOrSlice,
  };
}

// Normalize standalone `<svg>...</svg>` markup into a namespaced, viewBox-fitted
// `CssToSvgResult` so pasted SVGs render identically on the 3D cube, Ghost Orb
// swatches, Stickers preview dot, and favicon with zero ID collisions.
function svgMarkupToResult(rawSvg: string, width: number, height: number, prefix: string): CssToSvgResult {
  const cleaned = rawSvg.replace(SVG_PROLOG_RE, '').trim();
  const rootMatch = SVG_ROOT_RE.exec(cleaned);
  if (!rootMatch) {
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n  <g/>\n</svg>`,
      defs: '',
      body: '  <g/>',
      backgroundColor: null,
      opacity: null,
      layers: [],
      imageUrls: [],
      representativeColor: null,
      opaque: false,
      warnings: ['Invalid SVG markup.'],
      appliedCss: {},
    };
  }

  const rootAttrs = parseXmlAttrs(rootMatch[1]);
  let inner = rootMatch[2]
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');

  // Determine source coordinate box from viewBox or width/height.
  let vbX = 0, vbY = 0, vbW = width, vbH = height;
  if (rootAttrs['viewbox']) {
    const nums = rootAttrs['viewbox'].trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      [vbX, vbY, vbW, vbH] = nums;
    }
  } else {
    const wAttr = parseSvgNumericDim(rootAttrs['width']);
    const hAttr = parseSvgNumericDim(rootAttrs['height']);
    if (wAttr && hAttr) { vbW = wAttr; vbH = hAttr; }
  }

  // Namespace every id and internal reference (`url(#...)`, `href="#..."`) so
  // multiple instances (cube, swatches, dot, favicon) never collide in the DOM.
  const ids = new Set<string>();
  const idScan = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let idm: RegExpExecArray | null;
  while ((idm = idScan.exec(inner))) {
    const found = idm[1] ?? idm[2];
    if (found) ids.add(found);
  }
  if (ids.size) {
    inner = inner
      .replace(/\bid\s*=\s*(["'])([^"']+)\1/gi, (full, q: string, id: string) =>
        ids.has(id) ? `id=${q}${prefix}-${id}${q}` : full)
      .replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi, (full, q: string, ref: string) =>
        ids.has(ref) ? `url(${q}#${prefix}-${ref}${q})` : full)
      .replace(/\b(?:xlink:)?href\s*=\s*(["'])#([^"']+)\1/gi, (full, q: string, ref: string) =>
        ids.has(ref) ? `href=${q}#${prefix}-${ref}${q}` : full);
  }
  // Convert remaining `xlink:href` (e.g. external <image>) to standard SVG 2 `href`.
  inner = inner.replace(/\bxlink:href\s*=/gi, 'href=');

  // Collect external <image> hrefs so Renderer can observe them if needed.
  const imageUrls: string[] = [];
  const imgScan = /<image\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let im: RegExpExecArray | null;
  while ((im = imgScan.exec(inner))) {
    const u = (im[1] ?? im[2] ?? '').trim();
    if (u && !u.startsWith('#') && !imageUrls.includes(u)) imageUrls.push(u);
  }

  // Extract representative colour & coverage opacity for rims and auto logo contrast.
  const colorSamples: ColorSample[] = [];
  const stopRe = /<stop\b([^>]*)\/?>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = stopRe.exec(inner))) {
    const a = parseXmlAttrs(sm[1]);
    if (!a['stop-color']) continue;
    const parsed = splitColorAlpha(a['stop-color']);
    const stopOp = a['stop-opacity'] !== undefined && Number.isFinite(parseFloat(a['stop-opacity']))
      ? Math.max(0, Math.min(1, parseFloat(a['stop-opacity'])))
      : 1;
    const op = parsed.opacity * stopOp;
    if (op > 0.01) colorSamples.push({ color: parsed.color, opacity: op });
  }

  let hasOpaqueFullRect = false;
  let backgroundColor: string | null = null;
  const shapeRe = /<(rect|circle|ellipse|path|polygon|polyline)\b([^>]*)\/?>/gi;
  let shm: RegExpExecArray | null;
  while ((shm = shapeRe.exec(inner))) {
    const tag = shm[1].toLowerCase();
    const a = parseXmlAttrs(shm[2]);
    const fill = a['fill']?.trim();
    const fillOpRaw = a['fill-opacity'] ?? a['opacity'];
    const fillOp = fillOpRaw !== undefined && Number.isFinite(parseFloat(fillOpRaw))
      ? Math.max(0, Math.min(1, parseFloat(fillOpRaw)))
      : 1;
    if (fill && !/^(none|transparent|currentcolor)$/i.test(fill) && !/^url\(/i.test(fill)) {
      const parsed = splitColorAlpha(fill);
      const op = parsed.opacity * fillOp;
      if (op > 0.01) colorSamples.push({ color: parsed.color, opacity: op });
      if (tag === 'rect' && op >= 0.995) {
        const rw = a['width'] === '100%' ? vbW : (parseSvgNumericDim(a['width']) ?? 0);
        const rh = a['height'] === '100%' ? vbH : (parseSvgNumericDim(a['height']) ?? 0);
        if (rw >= vbW * 0.99 && rh >= vbH * 0.99) {
          hasOpaqueFullRect = true;
          if (!backgroundColor) backgroundColor = fill;
        }
      }
    } else if (tag === 'rect' && fill && /^url\(/i.test(fill) && fillOp >= 0.995) {
      const rw = a['width'] === '100%' ? vbW : (parseSvgNumericDim(a['width']) ?? 0);
      const rh = a['height'] === '100%' ? vbH : (parseSvgNumericDim(a['height']) ?? 0);
      if (rw >= vbW * 0.99 && rh >= vbH * 0.99 && colorSamples.length > 0 && colorSamples.every((s) => s.opacity >= 0.995)) {
        hasOpaqueFullRect = true;
      }
    }
  }

  let rSum = 0, gSum = 0, bSum = 0, wSum = 0;
  for (const s of colorSamples) {
    const rgb = colorToRgb(s.color);
    if (!rgb) continue;
    rSum += rgb[0] * s.opacity;
    gSum += rgb[1] * s.opacity;
    bSum += rgb[2] * s.opacity;
    wSum += s.opacity;
  }
  const representativeColor = wSum > 1e-4 ? rgbToHex(rSum / wSum, gSum / wSum, bSum / wSum) : null;
  const rootOpacity = rootAttrs['opacity'] !== undefined && Number.isFinite(parseFloat(rootAttrs['opacity']))
    ? Math.max(0, Math.min(1, parseFloat(rootAttrs['opacity'])))
    : null;
  const opaque = (rootOpacity === null || rootOpacity >= 0.995) && hasOpaqueFullRect;

  // Separate <defs> blocks from body content.
  const extractedDefs: string[] = [];
  const bodyInner = inner
    .replace(/<defs\b[^>]*>([\s\S]*?)<\/defs\s*>/gi, (_full, content: string) => {
      const t = content.trim();
      if (t) extractedDefs.push(t);
      return '';
    })
    .replace(/<defs\b[^>]*\/>/gi, '')
    .trim();

  const { transform, modeLabel } = computeSvgViewportTransform(
    vbX, vbY, vbW, vbH, width, height, rootAttrs['preserveaspectratio'],
  );

  // Forward root presentation attributes (e.g. `fill`, `stroke`, `opacity`) to the wrapper <g>.
  const forwardedKeys = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-rule', 'opacity', 'color'];
  const forwardedAttrs = forwardedKeys
    .filter((k) => rootAttrs[k] !== undefined)
    .map((k) => `${k}="${esc(rootAttrs[k])}"`)
    .join(' ');
  const innerGroupAttrs = `transform="${transform}"${forwardedAttrs ? ` ${forwardedAttrs}` : ''}`;

  const vbClipId = `${prefix}-vb`;
  const defBlocks = [
    `    <clipPath id="${vbClipId}"><rect width="${width}" height="${height}"/></clipPath>`,
    ...extractedDefs.map((d) => `    ${d}`),
  ];
  const defs = `  <defs>\n${defBlocks.join('\n')}\n  </defs>`;
  const body = [
    `  <g clip-path="url(#${vbClipId})">`,
    `    <g ${innerGroupAttrs}>`,
    bodyInner,
    '    </g>',
    '  </g>',
  ].join('\n');
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    defs,
    body,
    '</svg>',
  ].join('\n');

  return {
    svg,
    defs,
    body,
    backgroundColor,
    opacity: rootOpacity,
    layers: [{
      index: 0,
      kind: 'svg',
      tileWidth: width,
      tileHeight: height,
      posX: 0,
      posY: 0,
      tiled: false,
      stops: colorSamples.length,
      detail: `svg ${fmt(vbW)}×${fmt(vbH)} (${modeLabel})`,
    }],
    imageUrls,
    representativeColor,
    opaque,
    warnings: [],
    appliedCss: {},
  };
}

export function cssToSvg(cssText: string, options: CssToSvgOptions): CssToSvgResult {
  const width = Math.max(1, Math.round(options.width));
  const height = Math.max(1, Math.round(options.height));
  const prefix = options.idPrefix ?? 'g';
  if (isSvgMarkup(cssText)) {
    return svgMarkupToResult(cssText, width, height, prefix);
  }
  const imageSizes = options.imageSizes ?? {};
  const warnings: string[] = [];
  const imageUrls: string[] = [];

  const { decls, ordered } = parseDeclarations(normalizeCssBackground(cssText));
  const { backgroundColor, opacity, layers, appliedCss } = extractLayersFromDecls(decls, ordered, warnings);

  const defBlocks: string[] = [];
  const bodyBlocks: string[] = [];
  const summaries: LayerSummary[] = [];
  const colorSamples: ColorSample[] = [];
  let hasOpaqueFullLayer = false;

  // Prepare all parsed layers in back-to-front paint order (CSS N-1 down to 0).
  interface PreparedLayer {
    cssIndex: number;
    tileW: number;
    tileH: number;
    posX: number;
    posY: number;
    tiled: boolean;
    repeat: LayerSpec['repeat'];
    blendAttr: string;
    fillRef: string;
    inlineShapes: string | null;
    imageTag: string | null;
  }
  const prepared: PreparedLayer[] = [];

  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    const url = parseUrlToken(layer.rawImage);
    const blendAttr = layer.blend && layer.blend !== 'normal'
      ? ` style="mix-blend-mode:${esc(layer.blend)}"`
      : '';

    if (url !== null) {
      if (!imageUrls.includes(url)) imageUrls.push(url);
      const intrinsic = imageSizes[url];
      const hasIntrinsic = Boolean(intrinsic && intrinsic.width > 0 && intrinsic.height > 0);
      const [tileW, tileH] = resolveSize(layer.sizeW, layer.sizeH, layer.sizeKeyword, width, height, intrinsic);
      const posX = resolveBgPos(layer.posX, width, tileW);
      const posY = resolveBgPos(layer.posY, height, tileH);
      // Images have intrinsic dimensions, so any non-`no-repeat` layer tiles.
      const tiled = layer.repeat !== 'no-repeat' && (layer.hasExplicitSize || hasIntrinsic);
      const svgSource = intrinsic?.isSvg ?? isSvgUrl(url);
      const par = preserveRatioFor(layer.sizeKeyword, layer.posX, layer.posY, hasIntrinsic, svgSource);
      const parAttr = par ? ` preserveAspectRatio="${par}"` : '';
      const imageTag = `<image href="${esc(url)}" width="${fmt(tileW)}" height="${fmt(tileH)}"${parAttr}/>`;

      const sizeNote = layer.sizeKeyword
        ? `${layer.sizeKeyword}${hasIntrinsic ? ` (${fmt(tileW)}×${fmt(tileH)})` : ''}`
        : hasIntrinsic && !layer.hasExplicitSize
          ? `auto (${fmt(tileW)}×${fmt(tileH)})`
          : `${fmt(tileW)}×${fmt(tileH)}`;
      const shortUrl = url.startsWith('data:') ? 'data:image' : url.split('/').pop() || url;
      summaries.unshift({
        index: i,
        kind: 'image',
        tileWidth: tileW,
        tileHeight: tileH,
        posX,
        posY,
        tiled,
        stops: 0,
        detail: `${shortUrl}, ${sizeNote}, ${layer.repeat}`,
      });
      prepared.push({
        cssIndex: i,
        tileW,
        tileH,
        posX,
        posY,
        tiled,
        repeat: layer.repeat,
        blendAttr,
        fillRef: 'none',
        inlineShapes: null,
        imageTag,
      });
      continue;
    }

    const match = GRADIENT_RE.exec(layer.rawImage);
    if (!match) {
      warnings.push(`Layer ${i + 1}: unsupported background-image "${layer.rawImage.slice(0, 48)}".`);
      continue;
    }
    const legacyWebkit = /^-webkit-/i.test(layer.rawImage);
    const repeating = Boolean(match[1]);
    const baseKind = match[2].toLowerCase() as 'linear' | 'radial' | 'conic';
    const kind = (repeating ? `repeating-${baseKind}` : baseKind) as LayerSummary['kind'];
    const args = splitTopLevel(match[3], ',').map((s) => s.trim()).filter(Boolean);

    const [tileW, tileH] = resolveSize(layer.sizeW, layer.sizeH, layer.sizeKeyword, width, height);
    const posX = resolveBgPos(layer.posX, width, tileW);
    const posY = resolveBgPos(layer.posY, height, tileH);
    const tiled = layer.hasExplicitSize && !layer.sizeKeyword && layer.repeat !== 'no-repeat';
    const gradId = `${prefix}-grad-${i}`;

    let detail = '';
    let stopCount = 0;
    let fillRef = `url(#${gradId})`;
    let inlineShapes: string | null = null;
    let layerSamples: ColorSample[] = [];
    let layerOpaque = false;

    if (baseKind === 'linear') {
      const built = buildLinearGradient(gradId, args, repeating, legacyWebkit, tileW, tileH);
      detail = built.detail;
      stopCount = built.stopCount;
      layerSamples = built.samples;
      layerOpaque = built.fullyOpaque;
      if (built.solidFallback) fillRef = built.solidFallback;
      else if (built.def) defBlocks.push(built.def);
    } else if (baseKind === 'radial') {
      const built = buildRadialGradient(gradId, args, repeating, tileW, tileH);
      detail = built.detail;
      stopCount = built.stopCount;
      layerSamples = built.samples;
      layerOpaque = built.fullyOpaque;
      if (built.solidFallback) fillRef = built.solidFallback;
      else if (built.def) defBlocks.push(built.def);
    } else {
      const built = buildConicWedges(args, repeating, tileW, tileH, options.quality === 'preview');
      detail = built.detail;
      stopCount = built.stopCount;
      layerSamples = built.samples;
      layerOpaque = built.fullyOpaque;
      inlineShapes = built.shapes;
    }

    for (const s of layerSamples) {
      if (s.opacity > 0.01) colorSamples.push(s);
    }
    const coversBox = (tiled && layer.repeat === 'repeat')
      || (!tiled && tileW >= width - 0.5 && tileH >= height - 0.5 && posX <= 0.5 && posY <= 0.5);
    if (layerOpaque && coversBox && (!layer.blend || layer.blend === 'normal')) {
      hasOpaqueFullLayer = true;
    }

    summaries.unshift({
      index: i,
      kind,
      tileWidth: tileW,
      tileHeight: tileH,
      posX,
      posY,
      tiled,
      stops: stopCount,
      detail,
    });

    prepared.push({
      cssIndex: i,
      tileW,
      tileH,
      posX,
      posY,
      tiled,
      repeat: layer.repeat,
      blendAttr,
      fillRef,
      inlineShapes,
      imageTag: null,
    });
  }

  // Merge contiguous full-repeat tiled layers sharing the same tile period into
  // a single composite <pattern> (cleaner SVG and eliminates cross-pattern seam
  // bleed between stacked layers).
  let bgEmitted = false;
  let patCounter = 0;
  let idx = 0;
  while (idx < prepared.length) {
    const first = prepared[idx];
    if (first.tiled && first.repeat === 'repeat' && !first.blendAttr) {
      let end = idx + 1;
      while (
        end < prepared.length
        && prepared[end].tiled
        && prepared[end].repeat === 'repeat'
        && !prepared[end].blendAttr
        && Math.abs(prepared[end].tileW - first.tileW) < 1e-4
        && Math.abs(prepared[end].tileH - first.tileH) < 1e-4
      ) {
        end++;
      }
      const group = prepared.slice(idx, end);
      const W = first.tileW;
      const H = first.tileH;
      const patId = `${prefix}-pat-${patCounter++}`;
      const inner: string[] = [];

      // If this composite pattern is the bottom-most layer, fold background-color
      // inside the tile so the pattern bitmap is opaque with zero transparent edge bleed.
      if (!bgEmitted && idx === 0 && backgroundColor) {
        const { color, opacity: bgOp } = splitColorAlpha(backgroundColor);
        const opAttr = bgOp < 0.9995 ? ` fill-opacity="${fmt(bgOp)}"` : '';
        inner.push(`      <rect width="${fmt(W)}" height="${fmt(H)}" fill="${esc(color)}"${opAttr} shape-rendering="crispEdges"/>`);
        bgEmitted = true;
      }

      // If all layers in this group share the exact same position, keep it on <pattern x/y>;
      // otherwise wrap each layer's offset cleanly inside [0..W, 0..H].
      const sharedPos = group.every((g) => Math.abs(g.posX - first.posX) < 1e-4 && Math.abs(g.posY - first.posY) < 1e-4);
      const patX = sharedPos ? first.posX : 0;
      const patY = sharedPos ? first.posY : 0;

      for (const g of group) {
        const drawOne = (tx: number, ty: number): void => {
          if (g.imageTag !== null) {
            if (Math.abs(tx) > 1e-4 || Math.abs(ty) > 1e-4) {
              inner.push(`      <g transform="translate(${fmt(tx)} ${fmt(ty)})">${g.imageTag}</g>`);
            } else {
              inner.push(`      ${g.imageTag}`);
            }
          } else if (g.inlineShapes !== null) {
            const tileClip = `${prefix}-tc-${g.cssIndex}-${fmt(tx)}-${fmt(ty)}`.replace(/[^a-z0-9_-]/gi, '_');
            defBlocks.push(`    <clipPath id="${tileClip}"><rect width="${fmt(W)}" height="${fmt(H)}"/></clipPath>`);
            const tr = Math.abs(tx) > 1e-4 || Math.abs(ty) > 1e-4 ? ` transform="translate(${fmt(tx)} ${fmt(ty)})"` : '';
            inner.push(`      <g${tr} clip-path="url(#${tileClip})">\n${g.inlineShapes}\n      </g>`);
          } else if (g.fillRef !== 'none') {
            if (Math.abs(tx) > 1e-4 || Math.abs(ty) > 1e-4) {
              inner.push(`      <g transform="translate(${fmt(tx)} ${fmt(ty)})"><rect width="${fmt(W)}" height="${fmt(H)}" fill="${g.fillRef}" shape-rendering="crispEdges"/></g>`);
            } else {
              inner.push(`      <rect width="${fmt(W)}" height="${fmt(H)}" fill="${g.fillRef}" shape-rendering="crispEdges"/>`);
            }
          }
        };

        if (sharedPos) {
          drawOne(0, 0);
        } else {
          const ox = ((g.posX % W) + W) % W;
          const oy = ((g.posY % H) + H) % H;
          const xs = ox < 1e-4 ? [0] : [ox - W, ox];
          const ys = oy < 1e-4 ? [0] : [oy - H, oy];
          for (const tx of xs) {
            for (const ty of ys) drawOne(tx, ty);
          }
        }
      }

      const xAttr = Math.abs(patX) > 1e-4 ? ` x="${fmt(patX)}"` : '';
      const yAttr = Math.abs(patY) > 1e-4 ? ` y="${fmt(patY)}"` : '';
      defBlocks.push([
        `    <pattern id="${patId}" patternUnits="userSpaceOnUse"${xAttr}${yAttr} width="${fmt(W)}" height="${fmt(H)}">`,
        ...inner,
        '    </pattern>',
      ].join('\n'));
      bodyBlocks.push(`    <rect width="${width}" height="${height}" fill="url(#${patId})"/>`);
      idx = end;
      continue;
    }

    if (!bgEmitted && backgroundColor) {
      const { color, opacity: bgOp } = splitColorAlpha(backgroundColor);
      const opAttr = bgOp < 0.9995 ? ` fill-opacity="${fmt(bgOp)}"` : '';
      bodyBlocks.push(`    <rect width="${width}" height="${height}" fill="${esc(color)}"${opAttr}/>`);
      bgEmitted = true;
    }

    if (first.tiled) {
      const patId = `${prefix}-pat-${patCounter++}`;
      const patInner = first.imageTag !== null
        ? `      ${first.imageTag}`
        : first.inlineShapes !== null
          ? first.inlineShapes
          : `      <rect width="${fmt(first.tileW)}" height="${fmt(first.tileH)}" fill="${first.fillRef}" shape-rendering="crispEdges"/>`;
      defBlocks.push([
        `    <pattern id="${patId}" patternUnits="userSpaceOnUse" x="${fmt(first.posX)}" y="${fmt(first.posY)}" width="${fmt(first.tileW)}" height="${fmt(first.tileH)}">`,
        patInner,
        '    </pattern>',
      ].join('\n'));
      if (first.repeat === 'repeat-x') {
        bodyBlocks.push(`    <rect x="0" y="${fmt(first.posY)}" width="${width}" height="${fmt(first.tileH)}" fill="url(#${patId})"${first.blendAttr}/>`);
      } else if (first.repeat === 'repeat-y') {
        bodyBlocks.push(`    <rect x="${fmt(first.posX)}" y="0" width="${fmt(first.tileW)}" height="${height}" fill="url(#${patId})"${first.blendAttr}/>`);
      } else {
        bodyBlocks.push(`    <rect width="${width}" height="${height}" fill="url(#${patId})"${first.blendAttr}/>`);
      }
    } else if (first.imageTag !== null) {
      const txAttr = (Math.abs(first.posX) > 1e-3 || Math.abs(first.posY) > 1e-3)
        ? ` transform="translate(${fmt(first.posX)} ${fmt(first.posY)})"`
        : '';
      if (txAttr || first.blendAttr) {
        bodyBlocks.push(`    <g${txAttr}${first.blendAttr}>${first.imageTag}</g>`);
      } else {
        bodyBlocks.push(`    ${first.imageTag}`);
      }
    } else if (first.inlineShapes !== null) {
      const clipId = `${prefix}-clip-${first.cssIndex}`;
      defBlocks.push([
        `    <clipPath id="${clipId}">`,
        `      <rect x="${fmt(first.posX)}" y="${fmt(first.posY)}" width="${fmt(first.tileW)}" height="${fmt(first.tileH)}"/>`,
        '    </clipPath>',
      ].join('\n'));
      bodyBlocks.push([
        `    <g clip-path="url(#${clipId})" transform="translate(${fmt(first.posX)} ${fmt(first.posY)})"${first.blendAttr}>`,
        first.inlineShapes,
        '    </g>',
      ].join('\n'));
    } else if (first.fillRef !== 'none') {
      const txAttr = (Math.abs(first.posX) > 1e-3 || Math.abs(first.posY) > 1e-3)
        ? ` transform="translate(${fmt(first.posX)} ${fmt(first.posY)})"`
        : '';
      if (txAttr) {
        bodyBlocks.push(`    <g${txAttr}${first.blendAttr}><rect width="${fmt(first.tileW)}" height="${fmt(first.tileH)}" fill="${first.fillRef}"/></g>`);
      } else {
        bodyBlocks.push(`    <rect width="${fmt(first.tileW)}" height="${fmt(first.tileH)}" fill="${first.fillRef}"${first.blendAttr}/>`);
      }
    }
    idx++;
  }

  if (!bgEmitted && backgroundColor) {
    const { color, opacity: bgOp } = splitColorAlpha(backgroundColor);
    const opAttr = bgOp < 0.9995 ? ` fill-opacity="${fmt(bgOp)}"` : '';
    bodyBlocks.push(`    <rect width="${width}" height="${height}" fill="${esc(color)}"${opAttr}/>`);
  }

  const hasBlend = layers.some((l) => l.blend && l.blend !== 'normal');
  const defs = defBlocks.length ? `  <defs>\n${defBlocks.join('\n')}\n  </defs>` : '';
  const gAttrs = [
    ...(opacity !== null && opacity < 0.9995 ? [`opacity="${fmt(opacity)}"`] : []),
    ...(hasBlend ? ['style="isolation:isolate"'] : []),
  ];
  const groupOpen = gAttrs.length ? `  <g ${gAttrs.join(' ')}>` : '  <g>';
  const body = bodyBlocks.length ? `${groupOpen}\n${bodyBlocks.join('\n')}\n  </g>` : '  <g/>';
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    ...(defs ? [defs] : []),
    body,
    '</svg>',
  ].join('\n');

  let bgRgb: [number, number, number] | null = null;
  let bgAlpha = 0;
  if (backgroundColor) {
    const parsedBg = splitColorAlpha(backgroundColor);
    bgRgb = colorToRgb(parsedBg.color);
    bgAlpha = bgRgb ? parsedBg.opacity : 0;
  }

  let rSum = 0, gSum = 0, bSum = 0, wSum = 0;
  for (const s of colorSamples) {
    const rgb = colorToRgb(s.color);
    if (!rgb) continue;
    rSum += rgb[0] * s.opacity;
    gSum += rgb[1] * s.opacity;
    bSum += rgb[2] * s.opacity;
    wSum += s.opacity;
  }
  const layerAvg: [number, number, number] | null = wSum > 1e-4
    ? [rSum / wSum, gSum / wSum, bSum / wSum]
    : null;

  let representativeColor: string | null = null;
  if (bgRgb && bgAlpha >= 0.5) {
    if (hasOpaqueFullLayer && layerAvg) {
      representativeColor = rgbToHex(layerAvg[0], layerAvg[1], layerAvg[2]);
    } else if (layerAvg) {
      representativeColor = rgbToHex(
        bgRgb[0] * 0.62 + layerAvg[0] * 0.38,
        bgRgb[1] * 0.62 + layerAvg[1] * 0.38,
        bgRgb[2] * 0.62 + layerAvg[2] * 0.38,
      );
    } else {
      representativeColor = rgbToHex(bgRgb[0], bgRgb[1], bgRgb[2]);
    }
  } else if (layerAvg) {
    representativeColor = rgbToHex(layerAvg[0], layerAvg[1], layerAvg[2]);
  }
  const opaque = (opacity === null || opacity >= 0.995) && (bgAlpha >= 0.995 || hasOpaqueFullLayer);

  return {
    svg,
    defs,
    body,
    backgroundColor,
    opacity,
    layers: summaries,
    imageUrls,
    representativeColor,
    opaque,
    warnings,
    appliedCss,
  };
}
