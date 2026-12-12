// Lightweight Shadertoy-compatible GLSL sticker detection, settings parser,
// and single-pass / multi-pass serializer. Always loaded (zero WebGL code here);
// the actual WebGL2 multi-pass runner (`./shader-runner.ts`) is lazy-imported
// only when a shader sticker is active.

import { isHtmlMarkup, isSvgMarkup } from './css-svg-loader';

export type ShaderPassId = 'common' | 'bufferA' | 'bufferB' | 'bufferC' | 'bufferD' | 'image';
export type ShaderBufferPassId = 'bufferA' | 'bufferB' | 'bufferC' | 'bufferD';
export type ShaderRenderPassId = ShaderBufferPassId | 'image';
export type ShaderChannelSource = 'none' | 'A' | 'B' | 'C' | 'D' | 'keyboard' | 'noise';
export type ShaderStickerFit = 'sticker' | 'body';
export type ShaderStickerAspect = 'contain' | 'cover' | 'stretch';
export type ShaderStickerMapping = 'face' | 'cube';

export type ShaderChannels = readonly [
  ShaderChannelSource,
  ShaderChannelSource,
  ShaderChannelSource,
  ShaderChannelSource,
];

export const SHADER_BUFFER_IDS: readonly ShaderBufferPassId[] = ['bufferA', 'bufferB', 'bufferC', 'bufferD'];
export const SHADER_RENDER_PASS_IDS: readonly ShaderRenderPassId[] = ['bufferA', 'bufferB', 'bufferC', 'bufferD', 'image'];
export const SHADER_ALL_PASS_IDS: readonly ShaderPassId[] = ['common', 'bufferA', 'bufferB', 'bufferC', 'bufferD', 'image'];

export const SHADER_DIM_MIN = 128;
export const SHADER_DIM_MAX = 1200;
export const SHADER_DEFAULT_SINGLE_PASS_DIM = 720;
export const SHADER_DEFAULT_MULTI_PASS_DIM = 512;
export const SHADER_GRAVITY_TILT_MIN = -90;
export const SHADER_GRAVITY_TILT_MAX = 90;
/** Default gravity axis pitch in degrees (matches default starting 3/4 view `rotX(31deg)`). */
export const SHADER_GRAVITY_TILT_DEFAULT = 31;
/** Clamped overscan margin (in texels per side) rendered inside each 3x2 whole-cube atlas tile so tilted stickers never clip to empty pixels or bleed across neighbor tiles. */
export const SHADER_FACE_ATLAS_PAD = 12;

export const SHADER_RESOLUTION_PRESETS: readonly {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}[] = [
  { label: '256', width: 256, height: 256 },
  { label: '360', width: 360, height: 360 },
  { label: '512', width: 512, height: 512 },
  { label: '720', width: 720, height: 720 },
  { label: '1024', width: 1024, height: 1024 },
  { label: '800×450', width: 800, height: 450 },
];

export interface ShaderStickerSettings {
  readonly width: number;
  readonly height: number;
  readonly fit: ShaderStickerFit;
  readonly aspect: ShaderStickerAspect;
  readonly mapping: ShaderStickerMapping;
  readonly gravity: boolean;
  readonly gravityMixed: boolean;
  readonly gravityTilt: number;
}

export const DEFAULT_SHADER_STICKER_SETTINGS: Readonly<ShaderStickerSettings> = {
  width: SHADER_DEFAULT_SINGLE_PASS_DIM,
  height: SHADER_DEFAULT_SINGLE_PASS_DIM,
  fit: 'sticker',
  aspect: 'contain',
  mapping: 'face',
  gravity: false,
  gravityMixed: false,
  gravityTilt: SHADER_GRAVITY_TILT_DEFAULT,
};

export interface ShaderPassConfig {
  readonly code: string;
  readonly channels: ShaderChannels;
}

export interface ParsedShaderSticker {
  readonly settings: ShaderStickerSettings;
  readonly multiPass: boolean;
  readonly common: string;
  readonly passes: Readonly<Record<ShaderRenderPassId, ShaderPassConfig>>;
  readonly usesMouse: boolean;
  readonly usesKeyboard: boolean;
  readonly usesInteraction: boolean;
}

export const EMPTY_CHANNELS: ShaderChannels = ['none', 'none', 'none', 'none'];

const HEADER_LINE_RE = /^\s*\/\/\s*@shadertoy\b([^\r\n]*)/im;
const PASS_DIRECTIVE_RE = /^\s*\/\/\s*@pass\s+(common|bufferA|bufferB|bufferC|bufferD|image)\b([^\r\n]*)$/gim;
const MAIN_IMAGE_RE = /\bvoid\s+mainImage\s*\(\s*(?:out\s+)?vec4\b/;
const CLASSIC_GLSL_RE = /(?:#version\s+300\s+es|\bprecision\s+(?:lowp|mediump|highp)\s+float\s*;[\s\S]*\bvoid\s+main\s*\(|\bgl_FragColor\b[\s\S]*\bvoid\s+main\s*\(|\bvoid\s+main\s*\(\s*(?:void\s*)?\)[\s\S]*\bgl_FragColor\b)/;

function clampDim(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(SHADER_DIM_MAX, Math.max(SHADER_DIM_MIN, value)));
}

function clampGravityTilt(value: number, fallback: number = SHADER_GRAVITY_TILT_DEFAULT): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(SHADER_GRAVITY_TILT_MAX, Math.max(SHADER_GRAVITY_TILT_MIN, value)));
}

const CUBE_FACE_API_RE = /\b(?:iCubeFace(?:Normal|Right|Up)?|ghostCube(?:Pos|ViewPos|RayDir))\b/;
const MULTIPASS_HINT_RE = /^\s*\/\/\s*@pass\s+(?:common|buffer[a-d]|buf[a-d]|[a-d])\b/im;

/** True when shader source references 3D per-face cube surface uniforms or helpers. */
export function detectShaderUsesCubeFace(raw: string): boolean {
  return CUBE_FACE_API_RE.test(stripGlslComments(raw));
}

/** True when shader source declares Common or Buffer A–D passes (multi-pass). */
export function detectShaderIsMultiPass(raw: string): boolean {
  return MULTIPASS_HINT_RE.test(raw);
}

export function normalizeShaderStickerSettings(
  partial?: Partial<ShaderStickerSettings> | null,
): ShaderStickerSettings {
  const fit: ShaderStickerFit = partial?.fit === 'body' || partial?.fit === 'sticker'
    ? partial.fit
    : DEFAULT_SHADER_STICKER_SETTINGS.fit;
  const aspect: ShaderStickerAspect = partial?.aspect === 'cover' || partial?.aspect === 'stretch' || partial?.aspect === 'contain'
    ? partial.aspect
    : DEFAULT_SHADER_STICKER_SETTINGS.aspect;
  const mapping: ShaderStickerMapping = partial?.mapping === 'cube' || partial?.mapping === 'face'
    ? partial.mapping
    : DEFAULT_SHADER_STICKER_SETTINGS.mapping;
  const gravity = Boolean(partial?.gravity);
  const gravityMixed = Boolean(partial?.gravityMixed);
  const gravityTilt = clampGravityTilt(
    partial?.gravityTilt ?? DEFAULT_SHADER_STICKER_SETTINGS.gravityTilt,
    DEFAULT_SHADER_STICKER_SETTINGS.gravityTilt,
  );
  return {
    width: clampDim(partial?.width ?? DEFAULT_SHADER_STICKER_SETTINGS.width, DEFAULT_SHADER_STICKER_SETTINGS.width),
    height: clampDim(partial?.height ?? DEFAULT_SHADER_STICKER_SETTINGS.height, DEFAULT_SHADER_STICKER_SETTINGS.height),
    fit,
    aspect,
    mapping,
    gravity,
    gravityMixed,
    gravityTilt,
  };
}

function normalizeChannelSource(raw: string | undefined): ShaderChannelSource {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'a' || v === 'buffera' || v === 'bufa') return 'A';
  if (v === 'b' || v === 'bufferb' || v === 'bufb') return 'B';
  if (v === 'c' || v === 'bufferc' || v === 'bufc') return 'C';
  if (v === 'd' || v === 'bufferd' || v === 'bufd') return 'D';
  if (v === 'keyboard' || v === 'keys' || v === 'key') return 'keyboard';
  if (v === 'noise' || v === 'rand') return 'noise';
  return 'none';
}

function parseChannelsFromAttrs(attrs: string): ShaderChannels {
  const out: [ShaderChannelSource, ShaderChannelSource, ShaderChannelSource, ShaderChannelSource] = [
    'none', 'none', 'none', 'none',
  ];
  for (const m of attrs.matchAll(/\b(?:ch|iChannel)([0-3])\s*=\s*([a-z0-9_-]+)/gi)) {
    const idx = Number(m[1]);
    if (idx >= 0 && idx <= 3) out[idx] = normalizeChannelSource(m[2]);
  }
  return out;
}

function normalizePassId(raw: string): ShaderPassId | null {
  const low = raw.trim().toLowerCase();
  if (low === 'common') return 'common';
  if (low === 'buffera') return 'bufferA';
  if (low === 'bufferb') return 'bufferB';
  if (low === 'bufferc') return 'bufferC';
  if (low === 'bufferd') return 'bufferD';
  if (low === 'image') return 'image';
  return null;
}

/** True when `raw` is a Shadertoy / GLSL fragment shader (single-pass or multi-pass). */
export function isShaderMarkup(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Never steal HTML, SVG, or CSS declarations/gradients.
  if (isHtmlMarkup(trimmed) || isSvgMarkup(trimmed)) return false;
  if (HEADER_LINE_RE.test(trimmed)) return true;
  PASS_DIRECTIVE_RE.lastIndex = 0;
  if (PASS_DIRECTIVE_RE.test(trimmed)) return true;
  if (MAIN_IMAGE_RE.test(trimmed)) return true;
  return CLASSIC_GLSL_RE.test(trimmed);
}

/** Parse `// @shadertoy width=... height=... fit=... aspect=... map=... gravity=... mixed=...` header settings. */
export function parseShaderStickerSettings(raw: string): ShaderStickerSettings {
  const defaultMapping: ShaderStickerMapping = detectShaderUsesCubeFace(raw) ? 'cube' : 'face';
  const defaultDim = detectShaderIsMultiPass(raw)
    ? SHADER_DEFAULT_MULTI_PASS_DIM
    : SHADER_DEFAULT_SINGLE_PASS_DIM;
  const settings: {
    width: number;
    height: number;
    fit: ShaderStickerFit;
    aspect: ShaderStickerAspect;
    mapping: ShaderStickerMapping;
    gravity: boolean;
    gravityMixed: boolean;
    gravityTilt: number;
  } = {
    ...DEFAULT_SHADER_STICKER_SETTINGS,
    width: defaultDim,
    height: defaultDim,
    mapping: defaultMapping,
  };
  const m = HEADER_LINE_RE.exec(raw);
  if (!m) return settings;
  let explicitHeight = false;
  for (const part of m[1].split(/[\s,;]+/)) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (!val) continue;
    if (key === 'width' || key === 'w') {
      const n = Number(val);
      if (Number.isFinite(n)) settings.width = clampDim(n, settings.width);
    } else if (key === 'height' || key === 'h') {
      const n = Number(val);
      if (Number.isFinite(n)) {
        settings.height = clampDim(n, settings.height);
        explicitHeight = true;
      }
    } else if (key === 'res' || key === 'size') {
      const parts = val.toLowerCase().split('x');
      const w = Number(parts[0]);
      const h = Number(parts[1] ?? parts[0]);
      if (Number.isFinite(w)) settings.width = clampDim(w, settings.width);
      if (Number.isFinite(h)) {
        settings.height = clampDim(h, settings.height);
        explicitHeight = true;
      }
    } else if (key === 'fit') {
      const f = val.toLowerCase();
      if (f === 'body' || f === 'face' || f === 'full') settings.fit = 'body';
      else if (f === 'sticker' || f === 'edge') settings.fit = 'sticker';
    } else if (key === 'aspect') {
      const a = val.toLowerCase();
      if (a === 'contain' || a === 'cover' || a === 'stretch') settings.aspect = a;
    } else if (key === 'map' || key === 'mapping' || key === 'scope') {
      const mp = val.toLowerCase();
      if (mp === 'cube' || mp === 'whole' || mp === 'all') settings.mapping = 'cube';
      else if (mp === 'face' || mp === 'per-face' || mp === 'perface') settings.mapping = 'face';
    } else if (key === 'gravity' || key === 'grav') {
      const g = val.toLowerCase();
      if (g === '1' || g === 'true' || g === 'on' || g === 'world' || g === 'cube') {
        settings.gravity = true;
      } else if (g === 'adjust' || g === 'pieces' || g === 'mixed') {
        settings.gravity = true;
        settings.gravityMixed = true;
      } else if (g === '0' || g === 'false' || g === 'off' || g === 'none') {
        settings.gravity = false;
      }
    } else if (key === 'mixed' || key === 'gravitymixed' || key === 'pieces' || key === 'gp') {
      const gm = val.toLowerCase();
      if (gm === '1' || gm === 'true' || gm === 'on' || gm === 'adjust' || gm === 'world' || gm === 'follow') {
        settings.gravityMixed = true;
      } else if (gm === '0' || gm === 'false' || gm === 'off' || gm === 'fixed' || gm === 'locked' || gm === 'keep') {
        settings.gravityMixed = false;
      }
    } else if (key === 'tilt' || key === 'gravitytilt' || key === 'gtilt') {
      const n = Number(val);
      if (Number.isFinite(n)) settings.gravityTilt = clampGravityTilt(n, settings.gravityTilt);
    }
  }
  if (!explicitHeight && settings.width !== defaultDim) {
    settings.height = settings.width;
  }
  return settings;
}

export function formatShaderHeader(
  settings: ShaderStickerSettings,
  defaultMapping: ShaderStickerMapping = 'face',
  defaultDim: number = SHADER_DEFAULT_SINGLE_PASS_DIM,
): string {
  const s = normalizeShaderStickerSettings(settings);
  const parts: string[] = [];
  if (s.width !== defaultDim || s.height !== defaultDim) {
    if (s.width === s.height) parts.push(`res=${s.width}`);
    else parts.push(`res=${s.width}x${s.height}`);
  }
  if (s.fit !== DEFAULT_SHADER_STICKER_SETTINGS.fit) parts.push(`fit=${s.fit}`);
  if (s.aspect !== DEFAULT_SHADER_STICKER_SETTINGS.aspect) parts.push(`aspect=${s.aspect}`);
  if (s.mapping === 'cube' || s.mapping !== defaultMapping) parts.push(`map=${s.mapping}`);
  if (s.gravity) {
    parts.push('gravity=1');
    if (s.gravityMixed) parts.push('mixed=adjust');
    if (s.gravityTilt !== SHADER_GRAVITY_TILT_DEFAULT) parts.push(`tilt=${s.gravityTilt}`);
  }
  return parts.length ? `// @shadertoy ${parts.join(' ')}` : '';
}

export function stripShaderHeader(raw: string): string {
  return raw.replace(/^\s*\/\/\s*@shadertoy\b[^\r\n]*(?:\r?\n)?/im, '').trim();
}

export function upsertShaderStickerSettings(
  raw: string,
  patch: Partial<ShaderStickerSettings>,
): string {
  const merged = normalizeShaderStickerSettings({ ...parseShaderStickerSettings(raw), ...patch });
  const body = stripShaderHeader(raw);
  const defaultMapping: ShaderStickerMapping = detectShaderUsesCubeFace(body) ? 'cube' : 'face';
  const defaultDim = detectShaderIsMultiPass(body)
    ? SHADER_DEFAULT_MULTI_PASS_DIM
    : SHADER_DEFAULT_SINGLE_PASS_DIM;
  const header = formatShaderHeader(merged, defaultMapping, defaultDim);
  if (!header) return body;
  return body ? `${header}\n${body}` : header;
}

function stripGlslComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\r\n]*/g, ' ');
}

/** Parse single-pass or multi-pass Shadertoy GLSL into structured pass configs. */
export function parseShaderSticker(raw: string): ParsedShaderSticker {
  const settings = parseShaderStickerSettings(raw);
  const body = stripShaderHeader(raw);

  const passes: Record<ShaderRenderPassId, ShaderPassConfig> = {
    bufferA: { code: '', channels: EMPTY_CHANNELS },
    bufferB: { code: '', channels: EMPTY_CHANNELS },
    bufferC: { code: '', channels: EMPTY_CHANNELS },
    bufferD: { code: '', channels: EMPTY_CHANNELS },
    image: { code: '', channels: EMPTY_CHANNELS },
  };
  let common = '';

  const directives: { id: ShaderPassId; attrs: string; start: number; contentStart: number }[] = [];
  PASS_DIRECTIVE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PASS_DIRECTIVE_RE.exec(body)) !== null) {
    const id = normalizePassId(m[1]);
    if (!id) continue;
    let contentStart = m.index + m[0].length;
    if (body[contentStart] === '\r') contentStart++;
    if (body[contentStart] === '\n') contentStart++;
    directives.push({ id, attrs: m[2] ?? '', start: m.index, contentStart });
  }

  let multiPass = false;
  if (directives.length > 0) {
    for (let i = 0; i < directives.length; i++) {
      const cur = directives[i];
      const nextStart = i + 1 < directives.length ? directives[i + 1].start : body.length;
      const code = body.slice(cur.contentStart, nextStart).trim();
      if (cur.id === 'common') {
        common = code;
      } else {
        passes[cur.id] = { code, channels: parseChannelsFromAttrs(cur.attrs) };
      }
    }
    multiPass = Boolean(
      common.trim()
      || SHADER_BUFFER_IDS.some((id) => passes[id].code.trim().length > 0)
      || passes.image.channels.some((ch) => ch !== 'none'),
    );
  } else {
    // Single-pass shader: auto-bind procedural noise if iChannel0 is referenced, or keyboard if keyHeld/texelFetch?
    // Keep channels explicit on single-pass unless `iChannel0` is referenced (bind noise for convenience).
    const clean = stripGlslComments(body);
    const ch0: ShaderChannelSource = /\biChannel0\b/.test(clean) ? 'noise' : 'none';
    passes.image = { code: body, channels: [ch0, 'none', 'none', 'none'] };
  }

  let usesKeyboard = false;
  let usesMouse = false;
  const checkSources = [common, ...SHADER_RENDER_PASS_IDS.map((id) => passes[id].code)];
  for (const id of SHADER_RENDER_PASS_IDS) {
    if (passes[id].code.trim() && passes[id].channels.includes('keyboard')) {
      usesKeyboard = true;
    }
  }
  for (const src of checkSources) {
    if (!src.trim()) continue;
    const clean = stripGlslComments(src);
    if (/\biMouse\b/.test(clean)) {
      usesMouse = true;
      break;
    }
  }

  return {
    settings,
    multiPass,
    common,
    passes,
    usesMouse,
    usesKeyboard,
    usesInteraction: usesMouse || usesKeyboard,
  };
}

export interface SerializeShaderInput {
  readonly settings: ShaderStickerSettings;
  readonly multiPass: boolean;
  readonly common: string;
  readonly passes: Readonly<Record<ShaderRenderPassId, ShaderPassConfig>>;
}

function formatPassAttrs(channels: ShaderChannels): string {
  const parts: string[] = [];
  for (let i = 0; i < 4; i++) {
    if (channels[i] !== 'none') parts.push(`ch${i}=${channels[i]}`);
  }
  return parts.length ? ` ${parts.join(' ')}` : '';
}

/** Serialize single-pass or multi-pass shader state back into compact pasteable GLSL text. */
export function serializeShaderSticker(input: SerializeShaderInput): string {
  const allCode = [input.common, ...SHADER_RENDER_PASS_IDS.map((id) => input.passes[id].code)].join('\n');
  const defaultMapping: ShaderStickerMapping = detectShaderUsesCubeFace(allCode) ? 'cube' : 'face';
  const defaultDim = input.multiPass ? SHADER_DEFAULT_MULTI_PASS_DIM : SHADER_DEFAULT_SINGLE_PASS_DIM;
  const header = formatShaderHeader(input.settings, defaultMapping, defaultDim);
  const imageCode = input.passes.image.code.trim();

  if (!input.multiPass) {
    const imgAttrs = formatPassAttrs(input.passes.image.channels);
    const body = imgAttrs ? `// @pass image${imgAttrs}\n${imageCode}` : imageCode;
    return [header, body].filter(Boolean).join('\n');
  }

  const sections: string[] = [];
  if (header) sections.push(header);
  if (input.common.trim()) {
    sections.push(`// @pass common\n${input.common.trim()}`);
  }
  for (const id of SHADER_RENDER_PASS_IDS) {
    const pass = input.passes[id];
    if (!pass.code.trim() && id !== 'image') continue;
    sections.push(`// @pass ${id}${formatPassAttrs(pass.channels)}\n${pass.code.trim()}`);
  }
  return sections.join('\n\n');
}

/**
 * Compute destination draw rect inside `[0..240, 0..240]` texture coordinates for a
 * shader canvas of size `(srcW, srcH)` under `contain` / `cover` / `stretch`.
 */
export function computeShaderBlitRect(
  srcW: number,
  srcH: number,
  aspect: ShaderStickerAspect,
  texSize = 240,
): { x: number; y: number; w: number; h: number } {
  if (!(srcW > 0 && srcH > 0) || aspect === 'stretch' || srcW === srcH) {
    return { x: 0, y: 0, w: texSize, h: texSize };
  }
  const ratio = srcW / srcH;
  if (aspect === 'contain') {
    if (ratio > 1) {
      const h = texSize / ratio;
      return { x: 0, y: (texSize - h) * 0.5, w: texSize, h };
    }
    const w = texSize * ratio;
    return { x: (texSize - w) * 0.5, y: 0, w, h: texSize };
  }
  // cover
  if (ratio > 1) {
    const w = texSize * ratio;
    return { x: (texSize - w) * 0.5, y: 0, w, h: texSize };
  }
  const h = texSize / ratio;
  return { x: 0, y: (texSize - h) * 0.5, w: texSize, h };
}
