// Live Shadertoy GLSL -> Shader Sticker Lab (dev-only page).
// Starts in single-pass mode with a Multi-pass toggle revealing Common,
// Buffer A–D, Image, and iChannel0–3 bindings (compatible with multi-pass
// RGBA32F Shadertoy projects such as Raymold). Outputs a single pasteable
// GLSL block and zero-XSS `#color=~!...` share link for Ghost Cube.

import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { dot, mat3 } from '../math';
import { Puzzle } from '../puzzles/puzzle';
import { DEFAULT_CUSTOM_THEME, SHELL_UV_UPRIGHT, STICKER_TEX_SIZE } from '../renderer';
import { ShaderStickerRunner } from '../textures/shader-runner';
import type { ShaderRunnerStatus } from '../textures/shader-runner';
import {
  DEFAULT_SHADER_STICKER_SETTINGS,
  EMPTY_CHANNELS,
  SHADER_ALL_PASS_IDS,
  SHADER_DEFAULT_MULTI_PASS_DIM,
  SHADER_DEFAULT_SINGLE_PASS_DIM,
  SHADER_DIM_MAX,
  SHADER_DIM_MIN,
  SHADER_GRAVITY_TILT_DEFAULT,
  SHADER_GRAVITY_TILT_MAX,
  SHADER_GRAVITY_TILT_MIN,
  SHADER_RENDER_PASS_IDS,
  SHADER_RESOLUTION_PRESETS,
  computeShaderBlitRect,
  isShaderMarkup,
  normalizeShaderStickerSettings,
  parseShaderSticker,
  serializeShaderSticker,
  upsertShaderStickerSettings,
} from '../textures/shader-sticker';
import type {
  ShaderChannelSource,
  ShaderChannels,
  ShaderPassConfig,
  ShaderPassId,
  ShaderRenderPassId,
  ShaderStickerAspect,
  ShaderStickerFit,
  ShaderStickerMapping,
  ShaderStickerSettings,
} from '../textures/shader-sticker';
import { buildThemeShareUrl } from '../textures/theme-share';
import { createMockStickerCubeController } from '../textures/sticker-cube-api';
import { ariaBool } from '../ui/styles';
import { CubeStateSimulator } from './CubeStateSimulator';

const STORAGE_KEY = 'ghost-cube-dev-shader-lab-v1';
const COLLECTION_STORAGE_KEY = 'ghost-cube-dev-shader-lab-collection-v1';
const COLLECTION_SORT_KEY = 'ghost-cube-dev-shader-lab-sort-v1';
const COLLECTION_FILTER_KEY = 'ghost-cube-dev-shader-lab-filter-v1';

// Front-face Ghost Cube sticker polygons mapped into 240x240 UV space (matches renderer.ts).
const FRONT = 2;
const puzzle = new Puzzle();
const uvFront = SHELL_UV_UPRIGHT[FRONT];
const halfU = Math.abs(dot(uvFront.across, puzzle.shellHalf));
const halfV = Math.abs(dot(uvFront.down, puzzle.shellHalf));
const faceSpan = Math.max(halfU, halfV) * 2;
const pxPerCubie = STICKER_TEX_SIZE / faceSpan;

let ghostStickerMinU = Infinity, ghostStickerMaxU = -Infinity;
let ghostStickerMinV = Infinity, ghostStickerMaxV = -Infinity;

const GHOST_POLYS: readonly { points: string; path: string }[] = puzzle.pieces.flatMap((piece) => {
  const solved = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], piece.home[1] ? puzzle.ghost : 0));
  return piece.faces.filter((face) => face.shell === FRONT).flatMap((face) => {
    const outline = face.sticker?.top ?? face.bevelled.top;
    if (!outline || outline.length < 3) return [];
    const pts = outline.map((v) => mat3.apply(solved, v)).map((p) => [
      (dot(p, uvFront.across) + faceSpan / 2) * pxPerCubie,
      (dot(p, uvFront.down) + faceSpan / 2) * pxPerCubie,
    ] as const);
    if (face.sticker) {
      for (const [x, y] of pts) {
        if (x < ghostStickerMinU) ghostStickerMinU = x;
        if (x > ghostStickerMaxU) ghostStickerMaxU = x;
        if (y < ghostStickerMinV) ghostStickerMinV = y;
        if (y > ghostStickerMaxV) ghostStickerMaxV = y;
      }
    }
    const points = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const path = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)} `
      + pts.slice(1).map(([x, y]) => `L ${x.toFixed(1)} ${y.toFixed(1)}`).join(' ')
      + ' Z';
    return [{ points, path }];
  });
});

const ghostStickerSpan = ghostStickerMinU < ghostStickerMaxU && ghostStickerMinV < ghostStickerMaxV
  ? Math.max(ghostStickerMaxU - ghostStickerMinU, ghostStickerMaxV - ghostStickerMinV)
  : STICKER_TEX_SIZE;
const GHOST_STICKER_FIT = {
  scale: ghostStickerSpan / STICKER_TEX_SIZE,
  offsetX: ghostStickerMinU < ghostStickerMaxU
    ? (ghostStickerMinU + ghostStickerMaxU - ghostStickerSpan) * 0.5
    : 0,
  offsetY: ghostStickerMinV < ghostStickerMaxV
    ? (ghostStickerMinV + ghostStickerMaxV - ghostStickerSpan) * 0.5
    : 0,
} as const;

const GHOST_MASK_PATH =
  `M 0 0 H ${STICKER_TEX_SIZE} V ${STICKER_TEX_SIZE} H 0 Z `
  + GHOST_POLYS.map((p) => p.path).join(' ');

const PASS_LABELS: Record<ShaderPassId, string> = {
  common: 'Common',
  bufferA: 'Buffer A',
  bufferB: 'Buffer B',
  bufferC: 'Buffer C',
  bufferD: 'Buffer D',
  image: 'Image',
};

const CHANNEL_OPTIONS: readonly { readonly value: ShaderChannelSource; readonly label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'A', label: 'Buffer A' },
  { value: 'B', label: 'Buffer B' },
  { value: 'C', label: 'Buffer C' },
  { value: 'D', label: 'Buffer D' },
  { value: 'keyboard', label: 'Keyboard' },
  { value: 'noise', label: 'Noise' },
];

type PassesState = Record<ShaderRenderPassId, ShaderPassConfig>;

function createEmptyPasses(): PassesState {
  return {
    bufferA: { code: '', channels: EMPTY_CHANNELS },
    bufferB: { code: '', channels: EMPTY_CHANNELS },
    bufferC: { code: '', channels: EMPTY_CHANNELS },
    bufferD: { code: '', channels: EMPTY_CHANNELS },
    image: { code: '', channels: EMPTY_CHANNELS },
  };
}

function clonePasses(passes: Readonly<PassesState>): PassesState {
  return {
    bufferA: { code: passes.bufferA.code, channels: [...passes.bufferA.channels] as ShaderChannels },
    bufferB: { code: passes.bufferB.code, channels: [...passes.bufferB.channels] as ShaderChannels },
    bufferC: { code: passes.bufferC.code, channels: [...passes.bufferC.channels] as ShaderChannels },
    bufferD: { code: passes.bufferD.code, channels: [...passes.bufferD.channels] as ShaderChannels },
    image: { code: passes.image.code, channels: [...passes.image.channels] as ShaderChannels },
  };
}

interface ShaderPreset {
  readonly id: string;
  readonly name: string;
  readonly multiPass: boolean;
  readonly common: string;
  readonly passes: PassesState;
  readonly settings?: Partial<ShaderStickerSettings>;
}

const PRESETS: readonly ShaderPreset[] = [
  {
    id: 'plasma',
    name: 'Chromatic Flow',
    multiPass: false,
    common: '',
    passes: {
      ...createEmptyPasses(),
      image: {
        channels: EMPTY_CHANNELS,
        code: `void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec2 uv = (fragCoord - 0.5 * iResolution.xy) / iResolution.y;
  float t = iTime * 0.7;
  vec2 p = uv * 2.6;
  for (int i = 1; i <= 4; i++) {
    float fi = float(i);
    p.x += 0.35 / fi * sin(fi * 2.2 * p.y + t + fi * 1.1);
    p.y += 0.35 / fi * cos(fi * 2.2 * p.x + t * 0.9 + fi * 0.7);
  }
  vec3 col = 0.52 + 0.48 * cos(vec3(0.0, 2.0, 4.0) + p.x * 1.5 + p.y * 1.2 + t * 0.6);
  col *= 0.88 + 0.12 * sin(length(uv) * 14.0 - t * 3.0);
  fragColor = vec4(col, 1.0);
}`,
      },
    },
  },
  {
    id: 'sdf-orb',
    name: 'SDF Orb (Mouse)',
    multiPass: false,
    common: '',
    passes: {
      ...createEmptyPasses(),
      image: {
        channels: EMPTY_CHANNELS,
        code: `float map(vec3 p) {
  float s = length(p) - 0.95;
  float wave = 0.08 * sin(p.x * 6.0 + iTime * 2.0) * sin(p.y * 6.0 - iTime * 1.6) * sin(p.z * 6.0);
  float torus = length(vec2(length(p.xz) - 1.35, p.y)) - 0.16;
  return min(s + wave, torus);
}

vec3 calcNormal(vec3 p) {
  vec2 e = vec2(0.002, -0.002);
  return normalize(
    e.xyy * map(p + e.xyy) + e.yyx * map(p + e.yyx) +
    e.yxy * map(p + e.yxy) + e.xxx * map(p + e.xxx)
  );
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec2 uv = (fragCoord - 0.5 * iResolution.xy) / iResolution.y;
  float yaw = iTime * 0.45;
  float pitch = 0.25;
  if (iMouse.z > 0.0 || iMouse.x > 0.0) {
    yaw = (iMouse.x / iResolution.x - 0.5) * 6.28318;
    pitch = (iMouse.y / iResolution.y - 0.5) * 2.2;
  }
  vec3 ro = vec3(cos(yaw) * cos(pitch), sin(pitch), sin(yaw) * cos(pitch)) * 3.3;
  vec3 fwd = normalize(-ro);
  vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), fwd));
  vec3 up = cross(fwd, right);
  vec3 rd = normalize(fwd * 1.45 + right * uv.x + up * uv.y);

  float t = 0.0;
  bool hit = false;
  for (int i = 0; i < 72; i++) {
    float d = map(ro + rd * t);
    if (d < 0.002) { hit = true; break; }
    t += d;
    if (t > 12.0) break;
  }

  vec3 col = mix(vec3(0.05, 0.07, 0.12), vec3(0.14, 0.19, 0.30), uv.y + 0.5);
  if (hit) {
    vec3 pos = ro + rd * t;
    vec3 n = calcNormal(pos);
    vec3 l1 = normalize(vec3(0.8, 1.0, 0.6));
    vec3 l2 = normalize(vec3(-0.9, -0.3, -0.5));
    float diff = max(dot(n, l1), 0.0);
    float spec = pow(max(dot(reflect(-l1, n), -rd), 0.0), 36.0);
    float rim = pow(1.0 - max(dot(n, -rd), 0.0), 3.0);
    vec3 base = 0.5 + 0.5 * cos(vec3(0.4, 1.4, 2.6) + pos.y * 2.4 + iTime * 0.5);
    col = base * (0.18 + 0.85 * diff) + vec3(0.2, 0.55, 1.0) * max(dot(n, l2), 0.0) * 0.45
        + vec3(1.0) * spec * 0.85 + vec3(0.45, 0.8, 1.0) * rim * 0.55;
  }
  col = pow(clamp(col, 0.0, 1.0), vec3(0.85));
  fragColor = vec4(col, 1.0);
}`,
      },
    },
  },
  {
    id: 'cube-liquid',
    name: 'Cube Liquid (API)',
    multiPass: false,
    common: '',
    settings: { mapping: 'cube', gravity: true, gravityMixed: true },
    passes: {
      ...createEmptyPasses(),
      image: {
        channels: EMPTY_CHANNELS,
        code: `// Seamless 3D liquid across the whole cube using ghostCubePos() + iCubeGravityFrame!
// Reacts to world gravity (iCubeGravityFrame), spin slosh (iCubeVel), strain (iCubeStrain),
// broken/repairing/solved states (iCubeState), and solved ratio (iCubeProgress.x).
void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec2 p = (fragCoord / iResolution.xy) * 2.0 - 1.0;

  // Exact 3D position on this cube face [-1, 1]^3 -> gravity-upright space
  // (follows world gravity when Gravity is On; stays fixed to cube +Y when Off).
  vec3 gravPos = iCubeGravityFrame * ghostCubePos(fragCoord);
  float height = gravPos.y;

  // Smooth horizontal waves with zero gimbal snap across all 6 faces
  float slosh = clamp(iCubeVel.w * 0.045, 0.0, 0.24);
  float fill = mix(-0.45, 0.05, iCubeProgress.x);
  float wave = sin(gravPos.x * 4.2 + iTime * (2.4 + iCubeVel.w * 1.1)) * (0.025 + slosh)
             + cos(gravPos.z * 4.8 - iTime * (3.1 + iCubeVel.w * 0.9)) * (0.018 + slosh * 0.65);
  float surface = height - (fill + wave);

  // Palette shifts: ocean blue -> emerald (solved) -> magma orange (strain) -> crimson (broken) -> cyan (repairing)
  float solved = iCubeState.x;
  float broken = iCubeState.z;
  float repairing = iCubeState.w;
  float strain = iCubeStrain;

  vec3 liqBase = mix(vec3(0.06, 0.48, 0.90), vec3(0.08, 0.80, 0.48), solved);
  liqBase = mix(liqBase, vec3(0.98, 0.28, 0.08), strain);
  liqBase = mix(liqBase, vec3(0.95, 0.12, 0.35), broken * (1.0 - repairing));
  liqBase = mix(liqBase, vec3(0.12, 0.88, 0.98), repairing);

  vec3 bg = mix(vec3(0.05, 0.07, 0.11), vec3(0.11, 0.14, 0.20), clamp(height * 0.5 + 0.5, 0.0, 1.0));
  float inLiquid = smoothstep(0.03, -0.03, surface);
  float depth = smoothstep(-1.1, 0.05, surface);
  float meniscus = exp(-abs(surface) * 28.0);

  vec3 col = mix(bg, liqBase * (0.58 + 0.52 * depth), inLiquid);
  col += mix(liqBase, vec3(0.90, 0.98, 1.0), 0.72) * meniscus * 0.75;

  // Magma stress cracks while forcing a jammed layer
  if (strain > 0.02) {
    float crack = abs(sin(p.x * 12.0 + sin(p.y * 8.0) * 1.8));
    float glow = smoothstep(0.08 + strain * 0.08, 0.0, crack) * strain;
    col += vec3(1.0, 0.42, 0.08) * glow * 1.25;
  }

  // Scanline glitch when broken; cyan healing sweep when repairing
  if (broken > 0.5 && repairing < 0.5) {
    float band = step(0.82, fract(sin(floor(height * 14.0) * 19.1 + floor(iTime * 16.0)) * 43758.5));
    col = mix(col, vec3(1.0, 0.18, 0.28), band * 0.55);
  } else if (repairing > 0.5) {
    float sweep = exp(-abs(height - (fract(iTime * 0.85) * 2.6 - 1.3)) * 10.0);
    col += vec3(0.25, 0.92, 1.0) * sweep * 0.85;
  }

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
      },
    },
  },
  {
    id: 'isometric-water',
    name: 'Isometric Water (API)',
    multiPass: false,
    common: '',
    settings: { mapping: 'cube', gravity: true, gravityMixed: true },
    passes: {
      ...createEmptyPasses(),
      image: {
        channels: EMPTY_CHANNELS,
        code: `// Whole-cube translucent ocean diorama with a 3D isometric sailboat & world gravity!
// Uses ghostCubePos() + ghostCubeRayDir() + iCubeGravityFrame for true 3D interior parallax:
// - Exposed air chamber above WATER_BASE = 0.28 with a 3D raymarched sailboat, mast & billowing sails.
// - Crystal-clear transparent turquoise water revealing the submerged hull, keel, rudder & floor shadow.
// - Roll or flip the cube with Gravity On and the water & sailboat stay level with the default starting view!

const float WATER_BASE = 0.28;
const vec2  BOAT_XZ    = vec2(0.06, -0.06);

float waterHeight(vec2 p, float t, float chop) {
  float w = 0.0;
  w += sin(p.x * 3.5 + p.y * 2.0 + t * 1.9) * 0.036;
  w += sin(p.x * -2.7 + p.y * 4.0 - t * 1.5) * 0.026;
  w += cos(p.x * 6.0 - p.y * 4.8 + t * 2.4) * 0.011;
  w += sin(p.x * 9.8 + p.y * 7.8 - t * 3.0) * 0.005;
  return WATER_BASE + w * (1.0 + chop);
}

vec3 waterNormal(vec2 p, float t, float chop) {
  float e = 0.025;
  float hL = waterHeight(p - vec2(e, 0.0), t, chop);
  float hR = waterHeight(p + vec2(e, 0.0), t, chop);
  float hD = waterHeight(p - vec2(0.0, e), t, chop);
  float hU = waterHeight(p + vec2(0.0, e), t, chop);
  return normalize(vec3(hL - hR, 2.0 * e, hD - hU));
}

float causticCell(vec2 p, float t) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float md = 1.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 nb = vec2(float(x), float(y));
      vec2 h = fract(sin(vec2(
        dot(i + nb, vec2(127.1, 311.7)),
        dot(i + nb, vec2(269.5, 183.3))
      )) * 43758.5453);
      vec2 pt = 0.5 + 0.42 * sin(t + 6.2831 * h);
      md = min(md, length(nb + pt - f));
    }
  }
  return pow(clamp(md, 0.0, 1.0), 3.0);
}

float caustics(vec2 xz, float t) {
  float c1 = causticCell(xz * 2.6 + vec2(t * 0.11, -t * 0.08), t * 1.1);
  float c2 = causticCell(xz * 4.2 - vec2(t * 0.13, t * 0.10) + 1.9, t * 0.9);
  return clamp((c1 + c2 * 0.72) * 1.35, 0.0, 1.0);
}

float rayBoxExit(vec3 ro, vec3 rd) {
  float tExit = 1e4;
  if (rd.x > 1e-4)       tExit = min(tExit, (1.0 - ro.x) / rd.x);
  else if (rd.x < -1e-4) tExit = min(tExit, (-1.0 - ro.x) / rd.x);
  if (rd.y < -1e-4)      tExit = min(tExit, (-1.0 - ro.y) / rd.y);
  else if (rd.y > 1e-4)  tExit = min(tExit, (1.0 - ro.y) / rd.y);
  if (rd.z > 1e-4)       tExit = min(tExit, (1.0 - ro.z) / rd.z);
  else if (rd.z < -1e-4) tExit = min(tExit, (-1.0 - ro.z) / rd.z);
  return max(tExit, 0.0);
}

vec3 exitWallInwardNormal(vec3 p) {
  vec3 a = abs(p);
  if (a.x >= a.y && a.x >= a.z) return vec3(-sign(p.x), 0.0, 0.0);
  if (a.y >= a.z) return vec3(0.0, -sign(p.y), 0.0);
  return vec3(0.0, 0.0, -sign(p.z));
}

// ---- 3D Isometric Sailboat SDF (hull + submerged keel/rudder + cabin + mast + sails) ----

float sdBox3(vec3 p, vec3 b) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

float sdTri2D(vec2 p, vec2 a, vec2 b, vec2 c) {
  vec2 e0 = b - a, e1 = c - b, e2 = a - c;
  vec2 v0 = p - a, v1 = p - b, v2 = p - c;
  vec2 pq0 = v0 - e0 * clamp(dot(v0, e0) / dot(e0, e0), 0.0, 1.0);
  vec2 pq1 = v1 - e1 * clamp(dot(v1, e1) / dot(e1, e1), 0.0, 1.0);
  vec2 pq2 = v2 - e2 * clamp(dot(v2, e2) / dot(e2, e2), 0.0, 1.0);
  float s = sign(e0.x * e2.y - e0.y * e2.x);
  vec2 d = min(min(
    vec2(dot(pq0, pq0), s * (v0.x * e0.y - v0.y * e0.x)),
    vec2(dot(pq1, pq1), s * (v1.x * e1.y - v1.y * e1.x))),
    vec2(dot(pq2, pq2), s * (v2.x * e2.y - v2.y * e2.x)));
  return -sqrt(d.x) * sign(d.y);
}

vec3 toBoatLocal(vec3 p, float t, float chop) {
  float bobY = waterHeight(BOAT_XZ, t, chop);
  vec3 q = p - vec3(BOAT_XZ.x, bobY, BOAT_XZ.y);
  // Broadside-to-3/4 heading (bow pointing left-front like the reference sailboat)
  float yaw = -2.42 + sin(t * 0.55) * 0.03;
  float cy = cos(yaw), sy = sin(yaw);
  q.xz = mat2(cy, sy, -sy, cy) * q.xz;
  // Gentle wave roll & pitch
  float roll = sin(t * 1.65) * (0.04 + chop * 0.035);
  float pitch = cos(t * 1.25) * (0.028 + chop * 0.025);
  float cr = cos(roll), sr = sin(roll);
  q.yz = mat2(cr, -sr, sr, cr) * q.yz;
  float cp = cos(pitch), sp = sin(pitch);
  q.xy = mat2(cp, -sp, sp, cp) * q.xy;
  return q / 1.12;
}

// Returns vec2(signedDistance, materialId)
// mat: 1 = white hull, 2 = coral-red underwater hull/keel, 3 = cobalt deck trim,
//      4 = cabin & tinted window, 5 = silver mast/boom, 6 = billowing white sails
vec2 mapBoat(vec3 p, float t, float chop) {
  vec3 q = toBoatLocal(p, t, chop);

  // 1. Pointed yacht hull (exact vesica planform clipped at stern + V-bottom taper)
  float dPlan = max(
    length(q.xz - vec2(-0.04, 0.44)) - 0.575,
    length(q.xz - vec2(-0.04, -0.44)) - 0.575
  );
  dPlan = max(dPlan, -0.29 - q.x);
  float sheer = 0.062 + 0.028 * smoothstep(-0.14, 0.34, q.x);
  float bottom = -0.105 + 0.045 * smoothstep(0.10, 0.34, q.x);
  float vPinch = max(0.0, -q.y) * 0.65;
  float dHull = (max(dPlan + vPinch, max(q.y - sheer, bottom - q.y)) - 0.012) * 0.78;
  float hullMat = (q.y < -0.008) ? 2.0 : ((abs(q.y - (sheer - 0.016)) < 0.016 && q.x > -0.25) ? 3.0 : 1.0);
  vec2 res = vec2(dHull, hullMat);

  // 2. Submerged hydrodynamic fin keel & stern rudder (clearly visible underwater!)
  vec3 qk = q - vec3(-0.02 + q.y * 0.28, -0.175, 0.0);
  float dKeel = (sdBox3(qk, vec3(0.085, 0.105, 0.011)) - 0.007) * 0.85;
  if (dKeel < res.x) res = vec2(dKeel, 2.0);

  vec3 qr = q - vec3(-0.23, -0.145, 0.0);
  float dRudder = sdBox3(qr, vec3(0.032, 0.075, 0.009)) - 0.005;
  if (dRudder < res.x) res = vec2(dRudder, 2.0);

  // 3. Sleek low-profile cabin & dark cobalt cockpit window
  vec3 qc = q - vec3(-0.02, 0.092, 0.0);
  float cabNarrow = smoothstep(-0.04, 0.14, qc.x) * 0.022;
  float dCab = (sdBox3(qc, vec3(0.13, 0.038, 0.074 - cabNarrow)) - 0.012) * 0.85;
  if (dCab < res.x) res = vec2(dCab, 4.0);

  // 4. Tall vertical mast & horizontal boom
  float dMast = sdCapsule(q, vec3(0.03, 0.08, 0.0), vec3(0.01, 0.58, 0.0), 0.009);
  float dBoom = sdCapsule(q, vec3(0.025, 0.165, 0.0), vec3(-0.25, 0.165, -0.020), 0.0075);
  float dRig = min(dMast, dBoom);
  if (dRig < res.x) res = vec2(dRig, 5.0);

  // 5. Crisp billowing triangular mainsail + foresail jib (puffed gently toward camera -q.z)
  float tMain = sdTri2D(q.xy, vec2(0.012, 0.55), vec2(0.025, 0.172), vec2(-0.24, 0.172));
  float billowM = -0.042 * smoothstep(0.0, -0.07, tMain);
  vec2 wm = vec2(max(tMain, 0.0), abs(q.z - billowM) - 0.006);
  float dMain = (min(max(wm.x, wm.y), 0.0) + length(max(wm, 0.0))) * 0.72;

  float tJib = sdTri2D(q.xy, vec2(0.022, 0.51), vec2(0.31, 0.095), vec2(0.06, 0.155));
  float billowJ = -0.034 * smoothstep(0.0, -0.06, tJib);
  vec2 wj = vec2(max(tJib, 0.0), abs(q.z - billowJ) - 0.006);
  float dJib = (min(max(wj.x, wj.y), 0.0) + length(max(wj, 0.0))) * 0.72;

  float dSail = min(dMain, dJib);
  if (dSail < res.x) res = vec2(dSail, 6.0);

  return vec2(res.x * 1.12, res.y);
}

vec3 boatNormal(vec3 p, float t, float chop) {
  vec2 e = vec2(0.003, -0.003);
  return normalize(
    e.xyy * mapBoat(p + e.xyy, t, chop).x +
    e.yyx * mapBoat(p + e.yyx, t, chop).x +
    e.yxy * mapBoat(p + e.yxy, t, chop).x +
    e.xxx * mapBoat(p + e.xxx, t, chop).x
  );
}

// Fast bounding-sphere-culled raymarch against the 3D sailboat with silhouette AA.
// Returns vec3(hitDist, matId, coverage) with coverage in [0, 1].
vec3 traceBoat(vec3 ro, vec3 rd, float tMin, float tMax, float t, float chop, float pxScale) {
  vec3 center = vec3(BOAT_XZ.x, WATER_BASE + 0.17, BOAT_XZ.y);
  float rad = 0.70;
  vec3 oc = ro - center;
  float b = dot(oc, rd);
  float c = dot(oc, oc) - rad * rad;
  float disc = b * b - c;
  if (disc < 0.0) return vec3(-1.0, -1.0, 0.0);

  float sDisc = sqrt(disc);
  float startT = max(tMin, -b - sDisc);
  float endT = min(tMax, -b + sDisc);
  if (startT >= endT) return vec3(-1.0, -1.0, 0.0);

  float d = startT;
  float minD = 1e4;
  float minT = startT;
  float minMat = -1.0;
  for (int i = 0; i < 36; i++) {
    vec2 h = mapBoat(ro + rd * d, t, chop);
    if (h.x < minD) {
      minD = h.x;
      minT = d;
      minMat = h.y;
    }
    if (h.x < 0.0022) return vec3(d, h.y, 1.0);
    d += max(h.x, 0.0025);
    if (d > endT) break;
  }
  float aa = max(pxScale * 0.95, 0.0055);
  if (minD < aa && minMat > 0.0) {
    float cov = 1.0 - smoothstep(0.002, aa, minD);
    return vec3(minT, minMat, cov);
  }
  return vec3(-1.0, -1.0, 0.0);
}

vec3 shadeBoatHit(
  vec3 pos,
  float matId,
  vec3 rd,
  float t,
  float chop,
  vec3 shallowCol,
  vec3 sunDir,
  bool underwater
) {
  vec3 n = boatNormal(pos, t, chop);
  vec3 q = toBoatLocal(pos, t, chop);

  // Crisp isometric sailboat materials
  vec3 albedo = vec3(0.96, 0.98, 1.0); // 1: bright white hull
  float specPow = 28.0;
  float specAmt = 0.35;
  if (matId > 1.5 && matId < 2.5) {
    // 2: classic warm coral-red antifouling underwater hull & keel (pops cleanly through cyan water!)
    albedo = vec3(0.84, 0.24, 0.20);
    specPow = 18.0;
    specAmt = 0.22;
  } else if (matId > 2.5 && matId < 3.5) {
    // 3: cobalt blue sheer trim stripe
    albedo = vec3(0.08, 0.38, 0.78);
    specPow = 36.0;
    specAmt = 0.45;
  } else if (matId > 3.5 && matId < 4.5) {
    // 4: white cabin with sleek navy wraparound window band
    float win = smoothstep(0.015, 0.005, abs(q.y - 0.095)) * smoothstep(0.11, 0.08, abs(q.x + 0.01));
    albedo = mix(vec3(0.95, 0.98, 1.0), vec3(0.06, 0.16, 0.30), win);
    specPow = 48.0;
    specAmt = mix(0.35, 0.80, win);
  } else if (matId > 4.5 && matId < 5.5) {
    // 5: brushed aluminum mast & boom
    albedo = vec3(0.76, 0.83, 0.89);
    specPow = 40.0;
    specAmt = 0.55;
  } else if (matId > 5.5) {
    // 6: sunlit sailcloth with subtle horizontal cobalt racing stripe
    float stripe = smoothstep(0.022, 0.014, abs(q.y - 0.30));
    albedo = mix(vec3(0.97, 0.99, 1.0), vec3(0.14, 0.52, 0.88), stripe * 0.85);
    specPow = 10.0;
    specAmt = 0.14;
  }

  float diff = max(dot(n, sunDir), 0.0);
  float fill = max(dot(n, normalize(vec3(-0.6, 0.35, -0.5))), 0.0);
  // Upward turquoise bounce light reflected from the water onto the hull & sails
  float waterBounce = clamp(0.5 - 0.5 * n.y, 0.0, 1.0);
  float spec = pow(max(dot(reflect(-sunDir, n), -rd), 0.0), specPow);

  vec3 col = albedo * (0.34 + 0.68 * diff + 0.18 * fill)
           + shallowCol * albedo * waterBounce * 0.34
           + vec3(1.0) * spec * specAmt;

  // Translucent sunlit glow through the thin sailcloth
  if (matId > 5.5) {
    float trans = max(dot(-n, sunDir), 0.0);
    col += albedo * vec3(0.88, 0.96, 1.0) * trans * 0.34;
  }

  // Dancing underwater caustics & seafloor bounce lighting on the submerged hull, keel & rudder!
  if (underwater) {
    float c = caustics(pos.xz * 1.15 + pos.y * 0.25, t * 0.95);
    float underBounce = 0.45 + 0.55 * max(-n.y, 0.0);
    col += albedo * vec3(0.28, 0.72, 0.78) * underBounce * 0.55;
    col += vec3(0.42, 0.95, 0.98) * c * (0.34 + 0.46 * max(-n.y, 0.25));
  }
  return col;
}

// ---- Transparent Underwater Raytracer (submerged boat + caustic seafloor + underside waves) ----

vec3 traceUnderwater(
  vec3 roC,
  vec3 rdC,
  mat3 G,
  float t,
  float chop,
  vec3 shallowCol,
  vec3 deepCol,
  vec3 sunDir,
  float pxScale
) {
  float tExit = rayBoxExit(roC, rdC);
  vec3 roG = G * roC;
  vec3 rdG = G * rdC;

  // Smoothly intersect the underside of the wavy water surface for all upward/grazing rays
  // (no hard rdG.y threshold cliff).
  float maxAmp = 0.095 * (1.0 + chop);
  float yMin = WATER_BASE - maxAmp;
  float yMax = WATER_BASE + maxAmp;
  float tStart = 0.005;
  float tEnd = -1.0;
  if (abs(rdG.y) > 1e-4) {
    float ta = (yMin - roG.y) / rdG.y;
    float tb = (yMax - roG.y) / rdG.y;
    tStart = clamp(min(ta, tb), 0.005, tExit);
    tEnd   = clamp(max(ta, tb), 0.005, tExit);
  } else if (roG.y >= yMin && roG.y <= yMax) {
    tStart = 0.005;
    tEnd   = tExit;
  }

  float tSurf = tExit;
  bool hitUnderside = false;
  float minUnder = 1e4;
  float minUnderT = tExit;
  if (tEnd > tStart + 1e-4 && (rdG.y > -0.15 || roG.y > yMin)) {
    const int USTEPS = 16;
    float prevT = tStart;
    float dt = (tEnd - tStart) / float(USTEPS);
    for (int i = 0; i <= USTEPS; i++) {
      float curT = tStart + dt * float(i);
      vec3 pCur = roG + rdG * curT;
      float gap = waterHeight(pCur.xz, t, chop) - pCur.y;
      if (gap < minUnder) {
        minUnder = gap;
        minUnderT = curT;
      }
      if (gap <= 0.0) {
        if (i == 0) {
          tSurf = curT;
        } else {
          float a = prevT, b = curT;
          for (int k = 0; k < 4; k++) {
            float mid = 0.5 * (a + b);
            vec3 pm = roG + rdG * mid;
            if (waterHeight(pm.xz, t, chop) - pm.y <= 0.0) b = mid;
            else a = mid;
          }
          tSurf = 0.5 * (a + b);
        }
        hitUnderside = true;
        break;
      }
      prevT = curT;
    }
  }

  vec3 exitPosC = roC + rdC * tExit;
  vec3 exitPosG = G * exitPosC;
  float exitGap = waterHeight(exitPosG.xz, t, chop) - exitPosG.y;
  float aaW = max(pxScale * 1.9, 0.015);
  float signedUnder = hitUnderside
    ? min(0.0, min(exitGap, waterHeight((roG + rdG * min(tSurf + 0.08, tExit)).xz, t, chop) - (roG.y + rdG.y * min(tSurf + 0.08, tExit))))
    : max(0.0, minUnder);
  float underCov = (hitUnderside || minUnder < aaW) ? (1.0 - smoothstep(-aaW, aaW, signedUnder)) : 0.0;
  float maxWaterT = hitUnderside ? tSurf : tExit;

  // 1. Dynamic interior seafloor (any wall facing upward in gravity space) or translucent side wall
  vec3 exitInG = G * exitWallInwardNormal(exitPosC);
  float onFloor = smoothstep(0.08, 0.55, exitInG.y);

  float hWall = clamp((exitPosG.y + 1.15) / (WATER_BASE + 1.15), 0.0, 1.0);
  vec3 sideCol = mix(deepCol * 0.95, shallowCol * 0.95, hWall);
  float wCaus = caustics(vec2(exitPosG.x + exitPosG.z, exitPosG.y) * 1.1, t * 0.8);
  sideCol += vec3(0.24, 0.82, 0.88) * wCaus * 0.16;

  vec3 bgCol = sideCol;
  if (onFloor > 0.005) {
    float floorCaus = caustics(exitPosG.xz * 0.95 + exitPosG.y * 0.12, t * 0.85);
    // Soft shadow of the floating boat cast down along sunDir onto any sunlit seabed wall
    float dzSun = max(0.0, WATER_BASE - exitPosG.y) / max(sunDir.y, 0.25);
    vec2 shadP = exitPosG.xz - (BOAT_XZ - sunDir.xz * dzSun);
    float boatShad = exp(-dot(shadP, shadP) * 9.5) * smoothstep(WATER_BASE, WATER_BASE - 0.18, exitPosG.y);
    vec3 sand = mix(vec3(0.05, 0.44, 0.54), vec3(0.46, 0.93, 0.94), floorCaus);
    sand *= (1.0 - boatShad * 0.48);
    bgCol = mix(sideCol, sand, onFloor);
  }
  vec3 transWall = exp(-tExit * vec3(0.62, 0.17, 0.12));
  vec3 inScatter = mix(deepCol, shallowCol, 0.38);
  vec3 waterBg = mix(inScatter, bgCol, transWall);

  // 2. Blend underside Snell's window smoothly where the ray rises through the surface
  if (underCov > 0.002) {
    float evalT = hitUnderside ? tSurf : minUnderT;
    vec3 sPos = roG + rdG * evalT;
    vec3 wn = waterNormal(sPos.xz, t, chop);
    float c = caustics(sPos.xz + wn.xz * 0.2, t);
    float snell = pow(max(dot(-wn, -rdG), 0.0), 1.4);
    vec3 skyThrough = mix(shallowCol * 1.15, vec3(0.76, 0.96, 0.99), snell * 0.72);
    skyThrough += vec3(0.45, 0.96, 1.0) * c * 0.35;
    vec3 transSurf = exp(-evalT * vec3(0.55, 0.14, 0.10));
    vec3 surfCol = mix(deepCol, skyThrough, transSurf);
    waterBg = mix(waterBg, surfCol, underCov);
  }

  // 3. Check submerged 3D boat hull / keel / rudder inside the crystal-clear water!
  vec3 bHit = traceBoat(roG, rdG, 0.004, maxWaterT, t, chop, pxScale);
  if (bHit.z > 0.002) {
    vec3 bPos = roG + rdG * bHit.x;
    vec3 bCol = shadeBoatHit(bPos, bHit.y, rdG, t, chop, shallowCol, sunDir, true);
    // Crystal-clear Beer-Lambert water absorption (low extinction so submerged boat reads sharply!)
    vec3 trans = exp(-bHit.x * vec3(0.38, 0.10, 0.07));
    vec3 scatter = mix(deepCol, shallowCol, 0.58);
    vec3 boatFinal = mix(scatter, bCol, trans);
    return mix(waterBg, boatFinal, bHit.z);
  }

  return waterBg;
}

// ---- Transparent Ocean Surface (refracts down to submerged boat & seafloor!) ----

vec3 shadeOceanSurface(
  vec3 hitPosC,
  vec3 rdC,
  mat3 G,
  float t,
  float chop,
  vec3 shallowCol,
  vec3 deepCol,
  vec3 sunDir,
  float pxScale
) {
  vec3 hitPosG = G * hitPosC;
  vec3 rdG = G * rdC;
  vec3 wn = waterNormal(hitPosG.xz, t, chop);
  float caus = caustics(hitPosG.xz + wn.xz * 0.20, t);
  float fres = 0.06 + 0.94 * pow(1.0 - max(dot(wn, -rdG), 0.0), 3.8);
  float spec = pow(max(dot(reflect(-sunDir, wn), -rdG), 0.0), 48.0);

  // Refract into the crystal-clear water to see the submerged keel, hull & floor underneath!
  vec3 rUnderG = refract(rdG, wn, 1.0 / 1.33);
  if (dot(rUnderG, rUnderG) < 0.001) rUnderG = rdG;
  vec3 rUnderC = transpose(G) * rUnderG;
  vec3 underCol = traceUnderwater(hitPosC + rUnderC * 0.008, rUnderC, G, t, chop, shallowCol, deepCol, sunDir, pxScale);

  // Gentle expanding ripple wake ring around the floating hull
  vec2 wp = hitPosG.xz - BOAT_XZ;
  float wakeR = length(wp);
  float wake = sin(wakeR * 34.0 - t * 3.6) * exp(-wakeR * 4.5) * smoothstep(0.14, 0.24, wakeR);

  // Sky reflection + translucent turquoise surface sheen
  vec3 skyRefl = mix(shallowCol * 1.15, vec3(0.84, 0.98, 1.0), 0.55);
  vec3 col = mix(underCol, skyRefl, clamp(fres * 0.58, 0.05, 0.56));
  col += vec3(0.42, 0.94, 0.98) * caus * 0.24;
  col += vec3(0.75, 0.98, 1.0) * max(0.0, wake) * 0.26;
  col += vec3(0.98, 1.0, 1.0) * spec * 0.85;

  // Crisp bright rim where water meets any of the 6 interior glass walls
  vec3 ah = abs(hitPosC);
  float wallRim = smoothstep(0.90, 1.0, max(ah.x, max(ah.y, ah.z)));
  col = mix(col, vec3(0.86, 0.99, 1.0), wallRim * 0.42);
  return col;
}

// ---- Hollow Exposed-Air Upper Chamber (above-water 3D boat + recessed transparent water) ----

vec3 shadeExposedAir(
  vec3 entryPosC,
  vec3 nFaceC,
  vec3 rdC,
  mat3 G,
  float t,
  float chop,
  vec3 shallowCol,
  vec3 deepCol,
  vec3 sunDir,
  float pxScale
) {
  float tBox = rayBoxExit(entryPosC, rdC);
  float glassFres = pow(1.0 - max(dot(nFaceC, -rdC), 0.0), 3.6);
  vec3 entryPosG = G * entryPosC;
  vec3 rdG = G * rdC;

  // Intersect the ray with the full horizontal wave slab for ALL directions
  // (removes hard rdG.y threshold cliffs and undersampled grazing wave strobing).
  float maxAmp = 0.095 * (1.0 + chop);
  float yMin = WATER_BASE - maxAmp;
  float yMax = WATER_BASE + maxAmp;
  float tStart = 0.0;
  float tEnd = -1.0;
  if (abs(rdG.y) > 1e-4) {
    float ta = (yMax - entryPosG.y) / rdG.y;
    float tb = (yMin - entryPosG.y) / rdG.y;
    tStart = clamp(min(ta, tb), 0.0, tBox);
    tEnd   = clamp(max(ta, tb), 0.0, tBox);
  } else if (entryPosG.y >= yMin && entryPosG.y <= yMax) {
    tStart = 0.0;
    tEnd   = tBox;
  }

  bool hitWater = false;
  float tWater = tBox;
  float minClear = 1e4;
  float minClearT = tBox;
  if (tEnd > tStart + 1e-4) {
    vec3 p0 = entryPosG + rdG * tStart;
    float h0 = p0.y - waterHeight(p0.xz, t, chop);
    minClear = h0;
    minClearT = tStart;
    if (h0 <= 0.0) {
      hitWater = true;
      tWater = tStart;
    } else {
      float prevT = tStart;
      const int STEPS = 28;
      float dt = (tEnd - tStart) / float(STEPS);
      for (int i = 1; i <= STEPS; i++) {
        float curT = tStart + dt * float(i);
        vec3 pCur = entryPosG + rdG * curT;
        float hCur = pCur.y - waterHeight(pCur.xz, t, chop);
        if (hCur < minClear) {
          minClear = hCur;
          minClearT = curT;
        }
        if (hCur <= 0.0) {
          float a = prevT, b = curT;
          for (int k = 0; k < 5; k++) {
            float mid = 0.5 * (a + b);
            vec3 pm = entryPosG + rdG * mid;
            if (pm.y - waterHeight(pm.xz, t, chop) <= 0.0) b = mid;
            else a = mid;
          }
          hitWater = true;
          tWater = 0.5 * (a + b);
          break;
        }
        prevT = curT;
      }
    }
  }

  // Exposed air glass chamber backdrop (interior dry glass walls)
  vec3 backPosC = entryPosC + rdC * tBox;
  vec3 backPosG = G * backPosC;
  float hNorm = clamp((backPosG.y - WATER_BASE) / (1.0 - WATER_BASE), 0.0, 1.0);
  float isDark = (iCubeMapping.w > 0.5) ? iCubeProgress.w : 0.0;

  vec3 darkAir = mix(vec3(0.11, 0.16, 0.21), vec3(0.18, 0.24, 0.30), hNorm);
  vec3 lightAir = mix(vec3(0.68, 0.91, 0.94), vec3(0.84, 0.96, 0.98), hNorm);
  vec3 airCol = mix(lightAir, darkAir, isDark);

  float waterBounce = exp(-max(0.0, backPosG.y - WATER_BASE) * 5.2);
  airCol += shallowCol * waterBounce * mix(0.15, 0.22, isDark);

  vec3 ab = abs(backPosC);
  float edgeXY = smoothstep(0.955, 0.995, ab.x) * smoothstep(0.955, 0.995, ab.y);
  float edgeYZ = smoothstep(0.955, 0.995, ab.y) * smoothstep(0.955, 0.995, ab.z);
  float edgeXZ = smoothstep(0.955, 0.995, ab.x) * smoothstep(0.955, 0.995, ab.z);
  float cornerEdge = max(edgeXY, max(edgeYZ, edgeXZ));
  airCol += vec3(0.62, 0.90, 0.96) * cornerEdge * mix(0.28, 0.22, isDark);

  airCol = mix(airCol, vec3(0.82, 0.95, 0.99), glassFres * mix(0.26, 0.20, isDark));

  // Smooth C1-continuous anti-aliasing across both the far glass-wall waterline
  // and grazing interior wave-crest silhouettes (eliminates 1-texel staircases).
  float backDiff = backPosG.y - waterHeight(backPosG.xz, t, chop);
  float aaW = max(pxScale * 2.0, 0.016);
  float signedH;
  if (hitWater) {
    vec3 p1 = entryPosG + rdG * min(tWater + 0.06, tBox);
    vec3 p2 = entryPosG + rdG * min(tWater + 0.16, tBox);
    float dip1 = p1.y - waterHeight(p1.xz, t, chop);
    float dip2 = p2.y - waterHeight(p2.xz, t, chop);
    signedH = min(0.0, min(backDiff, min(dip1, dip2)));
  } else {
    signedH = max(0.0, minClear);
  }
  float waterCov = (hitWater || minClear < aaW) ? (1.0 - smoothstep(-aaW, aaW, signedH)) : 0.0;

  vec3 sceneCol = airCol;
  if (waterCov > 0.002) {
    float evalT = hitWater ? tWater : minClearT;
    vec3 hitPosC = entryPosC + rdC * evalT;
    vec3 surfCol = shadeOceanSurface(hitPosC, rdC, G, t, chop, shallowCol, deepCol, sunDir, pxScale);
    surfCol = mix(surfCol, vec3(0.84, 0.96, 0.99), glassFres * 0.15);
    sceneCol = mix(airCol, surfCol, waterCov);
  }

  // Check 3D sailboat in the exposed air BEFORE the ray hits the water or back glass wall!
  vec3 bHit = traceBoat(entryPosG, rdG, 0.002, hitWater ? tWater : tBox, t, chop, pxScale);
  if (bHit.z > 0.002) {
    vec3 bPosG = entryPosG + rdG * bHit.x;
    vec3 bCol = shadeBoatHit(bPosG, bHit.y, rdG, t, chop, shallowCol, sunDir, false);
    bCol = mix(bCol, vec3(0.86, 0.97, 1.0), glassFres * 0.14);
    return mix(sceneCol, bCol, bHit.z);
  }

  return sceneCol;
}

vec3 shadeWaterCube(vec3 posC, vec3 nFaceC, vec3 rdC, float t) {
  // Uniform screen-space texel footprint on the cube face for branch-safe AA.
  float pxScale = clamp(length(fwidth(posC)), 0.003, 0.025);

  float spinChop = clamp(iCubeVel.w * 0.12, 0.0, 1.0);
  float strain = iCubeStrain;
  float broken = iCubeState.z;
  float repairing = iCubeState.w;
  float chop = clamp(spinChop + strain * 1.1 + broken * 0.55, 0.0, 1.8);

  vec3 shallowCol = vec3(0.10, 0.80, 0.88);
  vec3 deepCol    = vec3(0.015, 0.40, 0.56);
  if (broken > 0.5 && repairing < 0.5) {
    shallowCol = vec3(0.09, 0.44, 0.68);
    deepCol    = vec3(0.02, 0.16, 0.32);
  } else if (repairing > 0.5) {
    shallowCol = vec3(0.18, 0.94, 0.96);
    deepCol    = vec3(0.03, 0.52, 0.70);
  }
  shallowCol = mix(shallowCol, vec3(0.28, 0.64, 0.72), strain * 0.5);

  vec3 sunDir = normalize(vec3(0.45, 0.85, 0.28));

  // Transform cube entry point & face normal into gravity-upright space.
  // When Gravity is Off, iCubeGravityFrame is identity; when On, rolling or flipping the cube
  // keeps water level, waves horizontal, and the 3D sailboat floating upright!
  mat3 G = iCubeGravityFrame;
  vec3 posG = G * posC;
  vec3 nG = G * nFaceC;

  // Unified across all 6 faces: smoothly split exposed air (above surfY) vs translucent water (below surfY).
  float surfY = waterHeight(posG.xz, t, chop);
  float wallSlope = sqrt(max(0.05, 1.0 - nG.y * nG.y));
  float frontAA = max(pxScale * 1.8 * wallSlope, 0.012);
  float aboveT = smoothstep(-frontAA, frontAA, posG.y - surfY);

  vec3 airCol = vec3(0.0);
  if (aboveT > 0.002) {
    airCol = shadeExposedAir(posC, nFaceC, rdC, G, t, chop, shallowCol, deepCol, sunDir, pxScale);
  }

  vec3 volCol = vec3(0.0);
  if (aboveT < 0.998) {
    vec3 rInC = refract(rdC, nFaceC, 1.0 / 1.08);
    if (dot(rInC, rInC) < 0.001) rInC = rdC;
    volCol = traceUnderwater(posC + rInC * 0.008, rInC, G, t, chop, shallowCol, deepCol, sunDir, pxScale);

    // Bottom-facing glass walls get gentle seabed shimmer; side/tilted walls get depth sun shafts.
    float bottomAmt = smoothstep(-0.35, -0.80, nG.y);
    float sideAmt = 1.0 - bottomAmt;
    float depth = clamp((surfY - posG.y) / (WATER_BASE + 1.02), 0.0, 1.0);
    float sideShade = mix(1.0, 0.92 + 0.12 * max(dot(nG, sunDir), 0.0), sideAmt);
    volCol *= sideShade;
    float rayBand = 0.5 + 0.5 * sin((posG.x + posG.z) * 6.5 - posG.y * 2.2 + t * 1.15);
    volCol += vec3(0.28, 0.90, 0.94) * pow(rayBand, 3.0) * (1.0 - depth) * 0.11 * sideAmt;
    if (bottomAmt > 0.002) {
      float floorCaus = caustics(posG.xz * 0.95, t * 0.85);
      volCol = mix(volCol, vec3(0.24, 0.80, 0.86), floorCaus * 0.18 * bottomAmt);
    }
  }

  vec3 col = mix(volCol, airCol, aboveT);

  // Crisp glistening meniscus lip where the undulating waterline meets vertical/tilted glass walls.
  float meniscus = exp(-abs(posG.y - surfY) * (44.0 / wallSlope))
                 * (1.0 - smoothstep(0.82, 0.97, abs(nG.y)));
  col += vec3(0.86, 0.99, 1.0) * meniscus * 0.74;
  return col;
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  // On the live 3D Ghost Cube in Whole-cube mode, shade the exact cube face directly.
  if (iCubeMapping.y > 0.5) {
    vec3 pos = ghostCubePos(fragCoord);
    vec3 rd = ghostCubeRayDir(fragCoord);
    vec3 col = shadeWaterCube(pos, iCubeFaceNormal, rd, iTime);
    fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    return;
  }

  // In 2D Lab preview (or Per-face mode), raytrace a floating 3D isometric water cube!
  vec2 uv = (fragCoord - 0.5 * iResolution.xy) / iResolution.y;

  vec3 bg = mix(vec3(0.46, 0.85, 0.88), vec3(0.76, 0.96, 0.96), clamp(uv.y + 0.55, 0.0, 1.0));
  float shadow = exp(-length((uv - vec2(0.0, -0.26)) * vec2(1.4, 2.8)) * 4.5);
  bg = mix(bg, vec3(0.16, 0.56, 0.62), shadow * 0.35);

  mat3 viewM = iCubeView;
  if (iCubeMapping.w < 0.5) {
    float cx = cos(0.54), sx = sin(0.54);
    float cy = cos(-0.785), sy = sin(-0.785);
    mat3 rx = mat3(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx);
    mat3 ry = mat3(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy);
    viewM = rx * ry * viewM;
  }

  vec3 roV = vec3(0.0, 0.0, 5.2);
  vec3 rdV = normalize(vec3(uv * 1.45, -2.0));
  mat3 invV = transpose(viewM);
  vec3 ro = invV * roV;
  vec3 rd = normalize(invV * rdV);

  vec3 invD = 1.0 / (abs(rd) + vec3(1e-5)) * sign(rd + vec3(1e-6));
  vec3 t0 = (-1.0 - ro) * invD;
  vec3 t1 = (1.0 - ro) * invD;
  vec3 tMinV = min(t0, t1);
  vec3 tMaxV = max(t0, t1);
  float tNear = max(max(tMinV.x, tMinV.y), tMinV.z);
  float tFar = min(min(tMaxV.x, tMaxV.y), tMaxV.z);

  vec3 col = bg;
  if (tFar > max(tNear, 0.0)) {
    vec3 hitPos = ro + rd * tNear;
    vec3 a = abs(hitPos);
    vec3 nFace = a.x >= a.y && a.x >= a.z
      ? vec3(sign(hitPos.x), 0.0, 0.0)
      : (a.y >= a.z ? vec3(0.0, sign(hitPos.y), 0.0) : vec3(0.0, 0.0, sign(hitPos.z)));
    col = shadeWaterCube(hitPos, nFace, rd, iTime);
  }

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
      },
    },
  },
  {
    id: 'coral-reef-ocean',
    name: 'Coral Reef Ocean (API)',
    multiPass: false,
    common: '',
    settings: { mapping: 'cube', gravity: true, gravityMixed: true },
    passes: {
      ...createEmptyPasses(),
      image: {
        channels: EMPTY_CHANNELS,
        code: `// Coral Reef Ocean: whole-cube isometric cutaway diorama.
// A block of ocean on a cream studio backdrop: choppy steel-navy sea with a glassy rounded rim,
// a clear water body with light shafts, pale caustic sand with dark rocks on the left, a dense
// coral reef with a fish school on the right, layered sediment strata underneath, and a small
// stylized wooden fishing boat (planked hull, crates, barrel, rigging, blue & white lateen sail,
// and a fishing net draped over the side).

const float WATER_BASE = 0.25;
const vec2  BOAT_XZ    = vec2(0.14, -0.02);
const float BOAT_YAW   = -1.45;

// ---- Noise ----

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
    mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm2(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    v += a * vnoise(p);
    p = rot * p * 2.04 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return v;
}

// ---- Ocean surface ----

// Long swells: they shape the wavy cut rim and the silhouette against the backdrop.
float swell(vec2 p, float t) {
  float w = 0.0;
  w += sin(dot(p, vec2(2.1, -1.5)) + t * 0.90) * 0.040;
  w += sin(dot(p, vec2(-1.2, -2.8)) - t * 0.75) * 0.032;
  w += sin(dot(p, vec2(4.4, 3.2)) + t * 1.35) * 0.015;
  w += sin(dot(p, vec2(-6.6, 4.7)) - t * 1.70) * 0.008;
  return w;
}

// Wind chop: peaked exp(sin) wave octaves with domain drag, so crests bunch up like a real sea.
float chopWaves(vec2 p, float t, int iters) {
  float freq = 1.0;
  float speed = 1.5;
  float weight = 1.0;
  float sum = 0.0;
  float wsum = 0.0;
  for (int i = 0; i < 16; i++) {
    if (i >= iters) break;
    // wind-driven: crests mostly run across the view, with some spread
    float ang = 0.785 + (fract(sin(float(i) * 12.9898 + 4.1) * 43758.5453) - 0.5) * 3.0;
    vec2 dir = vec2(sin(ang), cos(ang));
    float x = dot(dir, p) * freq + t * speed;
    float wave = exp(sin(x) - 1.0);
    float dx = wave * cos(x);
    p -= dir * dx * weight * 0.34;
    sum += wave * weight;
    wsum += weight;
    weight *= 0.72;
    freq *= 1.19;
    speed *= 1.07;
  }
  return sum / wsum;
}

const float CHOP_SCALE = 21.0;
const float CHOP_AMP   = 0.026;

float waterHeight(vec2 p, float t, float chop) {
  float amp = 1.0 + chop;
  return WATER_BASE + swell(p, t) * amp + (chopWaves(p * CHOP_SCALE, t, 3) - 0.42) * CHOP_AMP * amp;
}

float waterDetail(vec2 p, float t, float chop) {
  float amp = 1.0 + chop;
  return swell(p, t) * amp + (chopWaves(p * CHOP_SCALE, t, 10) - 0.42) * CHOP_AMP * amp;
}

vec3 waterNormal(vec2 p, float t, float chop) {
  float e = 0.0035;
  float h0 = waterDetail(p, t, chop);
  float hx = waterDetail(p + vec2(e, 0.0), t, chop);
  float hz = waterDetail(p + vec2(0.0, e), t, chop);
  return normalize(vec3(h0 - hx, e, h0 - hz));
}

// ---- Seabed ----

// Smooth seabed: deep on the left, rising toward the reef in the back-right quadrant.
float terrainBase(vec2 xz) {
  // left-face profile (deep at the left corner) plus right-face profile (low plain, then an
  // S-curve up onto the reef shelf), and a gentle mound under the corals
  float hF = -0.90 + 0.21 * smoothstep(-1.0, 0.2, xz.x) - 0.05 * smoothstep(0.5, 1.0, xz.x);
  float plain = -0.86 + 0.12 * smoothstep(0.3, 1.0, xz.y);
  float hR = mix(-0.60, plain, smoothstep(-0.45, -0.02, xz.y));
  vec2 m = (xz - vec2(0.64, -0.60)) * vec2(1.7, 1.5);
  return hF + (hR + 0.74) * smoothstep(-0.6, 0.6, xz.x) + 0.10 * exp(-dot(m, m) * 2.0);
}

float terrainHeight(vec2 xz) {
  float n = fbm2(xz * 2.6 + 4.3) - 0.5;
  float ripple = sin(xz.x * 21.0 + xz.y * 9.0 + n * 5.0) * 0.004;
  return terrainBase(xz) + n * 0.05 + ripple;
}

vec3 terrainNormal(vec2 xz) {
  float e = 0.012;
  float h0 = terrainHeight(xz);
  float hx = terrainHeight(xz + vec2(e, 0.0));
  float hz = terrainHeight(xz + vec2(0.0, e));
  return normalize(vec3(h0 - hx, e, h0 - hz));
}

// Caustic web: bright lines along animated Voronoi cell borders, two layers.
float causticLayer(vec2 p, float t) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float d1 = 8.0;
  float d2 = 8.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 o = 0.5 + 0.42 * sin(t + 6.2831 * hash22(i + g));
      float d = length(g + o - f);
      if (d < d1) {
        d2 = d1;
        d1 = d;
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  return d2 - d1;
}

float caustics(vec2 xz, float t) {
  xz += (vec2(vnoise(xz * 3.0 + 1.7), vnoise(xz * 3.0 + 8.3)) - 0.5) * 0.12;
  float e1 = causticLayer(xz * 8.5 + vec2(t * 0.05, -t * 0.04), t * 0.9);
  float e2 = causticLayer(xz * 13.0 - vec2(t * 0.06, t * 0.05) + 3.7, t * 1.1 + 1.3);
  return exp(-e1 * 11.0) + 0.5 * exp(-e2 * 13.0);
}

// Scattered dark pebbles on the sand (one jittered pebble per cell, denser on the left).
float pebbleMask(vec2 xz, out vec2 rel) {
  vec2 p = xz * 13.0;
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 o = 0.25 + 0.5 * hash22(i + 17.3);
  float r = 0.10 + 0.14 * hash12(i + 5.1);
  float density = mix(0.14, 0.50, smoothstep(0.4, -0.6, xz.x));
  float present = step(1.0 - density, hash12(i + 9.7));
  rel = (f - o) / r;
  float d = length(rel * vec2(1.0, 1.25));
  return present * (1.0 - smoothstep(0.75, 1.0, d));
}

// ---- Box & SDF helpers ----

float rayBoxExit(vec3 ro, vec3 rd) {
  float tExit = 1e4;
  if (rd.x > 1e-4)       tExit = min(tExit, (1.0 - ro.x) / rd.x);
  else if (rd.x < -1e-4) tExit = min(tExit, (-1.0 - ro.x) / rd.x);
  if (rd.y < -1e-4)      tExit = min(tExit, (-1.0 - ro.y) / rd.y);
  else if (rd.y > 1e-4)  tExit = min(tExit, (1.0 - ro.y) / rd.y);
  if (rd.z > 1e-4)       tExit = min(tExit, (1.0 - ro.z) / rd.z);
  else if (rd.z < -1e-4) tExit = min(tExit, (-1.0 - ro.z) / rd.z);
  return max(tExit, 0.0);
}

vec2 rayAabb(vec3 ro, vec3 rd, vec3 bMin, vec3 bMax) {
  vec3 invD = 1.0 / (abs(rd) + vec3(1e-5)) * sign(rd + vec3(1e-6));
  vec3 t0 = (bMin - ro) * invD;
  vec3 t1 = (bMax - ro) * invD;
  vec3 lo = min(t0, t1);
  vec3 hi = max(t0, t1);
  return vec2(max(max(lo.x, lo.y), lo.z), min(min(hi.x, hi.y), hi.z));
}

float sdBox3(vec3 p, vec3 b) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

float sdTaper(vec3 p, vec3 a, vec3 b, float ra, float rb) {
  vec3 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - mix(ra, rb, h);
}

float sdEllipsoid(vec3 p, vec3 r) {
  float k0 = length(p / r);
  float k1 = length(p / (r * r));
  return k0 * (k0 - 1.0) / max(k1, 1e-4);
}

float sdTri2D(vec2 p, vec2 a, vec2 b, vec2 c) {
  vec2 e0 = b - a, e1 = c - b, e2 = a - c;
  vec2 v0 = p - a, v1 = p - b, v2 = p - c;
  vec2 pq0 = v0 - e0 * clamp(dot(v0, e0) / dot(e0, e0), 0.0, 1.0);
  vec2 pq1 = v1 - e1 * clamp(dot(v1, e1) / dot(e1, e1), 0.0, 1.0);
  vec2 pq2 = v2 - e2 * clamp(dot(v2, e2) / dot(e2, e2), 0.0, 1.0);
  float s = sign(e0.x * e2.y - e0.y * e2.x);
  vec2 d = min(min(
    vec2(dot(pq0, pq0), s * (v0.x * e0.y - v0.y * e0.x)),
    vec2(dot(pq1, pq1), s * (v1.x * e1.y - v1.y * e1.x))),
    vec2(dot(pq2, pq2), s * (v2.x * e2.y - v2.y * e2.x)));
  return -sqrt(d.x) * sign(d.y);
}

// ---- Wooden fishing boat ----
// Local frame: x toward the bow, y up (0 = waterline), z to port. The viewer sees the -z side.

vec3 gBoatO;
mat3 gBoatR;

void setupBoat(float t, float chop) {
  gBoatO = vec3(BOAT_XZ.x, WATER_BASE + (waterHeight(BOAT_XZ, t, chop) - WATER_BASE) * 0.6 + 0.004, BOAT_XZ.y);
  float yaw = BOAT_YAW + sin(t * 0.45) * 0.03;
  float roll = sin(t * 1.30) * (0.030 + chop * 0.030);
  float pitch = cos(t * 1.05) * (0.020 + chop * 0.020);
  float cy = cos(yaw), sy = sin(yaw);
  float cr = cos(roll), sr = sin(roll);
  float cp = cos(pitch), sp = sin(pitch);
  mat3 mYaw = mat3(cy, 0.0, sy, 0.0, 1.0, 0.0, -sy, 0.0, cy);
  mat3 mRoll = mat3(1.0, 0.0, 0.0, 0.0, cr, sr, 0.0, -sr, cr);
  mat3 mPitch = mat3(cp, sp, 0.0, -sp, cp, 0.0, 0.0, 0.0, 1.0);
  gBoatR = mPitch * mRoll * mYaw;
}

vec3 toBoat(vec3 p) {
  return gBoatR * (p - gBoatO);
}

float hullSheer(float x) {
  return 0.086 + 0.052 * smoothstep(0.10, 0.44, x) + 0.020 * smoothstep(-0.10, -0.37, x);
}

float hullKeel(float x) {
  return -0.050 + 0.064 * smoothstep(0.16, 0.44, x) + 0.024 * smoothstep(-0.18, -0.37, x);
}

float hullBeam(float x) {
  float xb = x / 0.44;
  float xs = x / 0.36;
  float b = x > 0.0 ? sqrt(max(0.0, 1.0 - xb * xb)) : 1.0 - 0.20 * xs * xs;
  return 0.124 * b;
}

// Half-beam at a given height: the bilge rounds in toward the keel.
float hullWidth(vec3 q) {
  float sh = hullSheer(q.x);
  float kl = hullKeel(q.x);
  float f = clamp((q.y - kl) / max(sh - kl, 1e-3), 0.0, 1.0);
  return hullBeam(q.x) * (0.30 + 0.70 * f * (2.0 - f));
}

const vec2  SAIL_PEAK = vec2(0.290, 0.655);
const vec2  SAIL_FOOT = vec2(-0.215, 0.080);
const vec2  SAIL_CLEW = vec2(0.200, 0.110);
const vec3  MAST_TOP  = vec3(0.010, 0.430, 0.0);
const float YARD_Z    = -0.022;

// Lateen sail in two panels, in the boat's x-y plane (negative inside): 0 = deep blue upper panel
// with a full curved leech running peak -> clew, 1 = white lower panel between yard, mast and clew.
float sailOutline(vec2 s, float which) {
  vec2 tMid = mix(SAIL_FOOT, SAIL_PEAK, 0.55);
  if (which < 0.5) {
    float yr = clamp((s.y - SAIL_CLEW.y) / (SAIL_PEAK.y - SAIL_CLEW.y), 0.0, 1.0);
    float fore = mix(SAIL_CLEW.x, SAIL_PEAK.x, yr) + 0.120 * pow(sin(3.14159 * yr), 0.8);
    float aft = s.y > tMid.y
      ? mix(SAIL_FOOT.x, SAIL_PEAK.x, (s.y - SAIL_FOOT.y) / (SAIL_PEAK.y - SAIL_FOOT.y))
      : mix(SAIL_CLEW.x, tMid.x, (s.y - SAIL_CLEW.y) / (tMid.y - SAIL_CLEW.y));
    return max(max(aft - s.x, s.x - fore), max(s.y - SAIL_PEAK.y, SAIL_CLEW.y - s.y)) * 0.8;
  }
  vec2 tLow = mix(SAIL_FOOT, SAIL_PEAK, 0.06);
  return sdTri2D(s, tMid, tLow, SAIL_CLEW);
}

// Billowed canvas: bellies out toward the viewer (-z), deepest in the middle of each panel.
float sailDepth(vec2 s, float which) {
  float d2 = sailOutline(s, which);
  return which < 0.5
    ? YARD_Z - 0.006 - 0.070 * smoothstep(0.0, 0.16, -d2)
    : YARD_Z - 0.016 - 0.055 * smoothstep(0.0, 0.12, -d2);
}

// Ray vs billowed panel in boat-local space (fixed-point on the depth field): (t, coverage).
vec2 traceSail(vec3 o, vec3 d, float which, float aa) {
  if (abs(d.z) < 1e-3) return vec2(-1.0, 0.0);
  float t = (YARD_Z - 0.04 - o.z) / d.z;
  for (int i = 0; i < 6; i++) {
    vec3 q = o + d * t;
    t = (sailDepth(q.xy, which) - o.z) / d.z;
  }
  vec3 q = o + d * t;
  float cov = 1.0 - smoothstep(-aa, aa, sailOutline(q.xy, which));
  return (t > 0.0 && cov > 0.001) ? vec2(t, cov) : vec2(-1.0, 0.0);
}

vec3 sailNormalLocal(vec2 s, float which) {
  float e = 0.004;
  float z0 = sailDepth(s, which);
  float zx = sailDepth(s + vec2(e, 0.0), which);
  float zy = sailDepth(s + vec2(0.0, e), which);
  return normalize(vec3((zx - z0) / e, (zy - z0) / e, -1.0));
}

// mat: 1 hull planks, 2 cockpit & thwarts, 3 gunwale rail & stem, 4 mast & yard,
//      5 blue sail, 6 white sail, 7 crates, 8 rope, 9 barrel, 10 net floats
vec2 mapBoat(vec3 p) {
  vec3 q = toBoat(p);

  // Planked skiff hull: pointed bow, raked transom, rising sheer and an open cockpit
  float w = hullWidth(q);
  float sh = hullSheer(q.x);
  float dOuter = max(max(abs(q.z) - w, q.y - sh), max(hullKeel(q.x) - q.y, max(-0.36 - q.x, q.x - 0.445)));
  float dInner = max(max(abs(q.z) - (w - 0.014), 0.014 - q.y), max(-0.345 - q.x, q.x - 0.40));
  float dHull = max(dOuter, -dInner) * 0.7;
  float hullMat = abs(dInner) < abs(dOuter) ? 2.0 : 1.0;
  if (q.y > sh - 0.013) hullMat = 3.0;
  vec2 res = vec2(dHull, hullMat);

  // Rounded rub rail along the sheer and a raised stem post at the bow
  float dRub = length(vec2(abs(q.z) - hullBeam(q.x), q.y - (sh - 0.009))) - 0.0085;
  dRub = max(dRub, max(-0.36 - q.x, q.x - 0.43));
  float dStem = sdCapsule(q, vec3(0.425, 0.0, 0.0), vec3(0.452, 0.172, 0.0), 0.0105);
  float dTrim = min(dRub, dStem);
  if (dTrim < res.x) res = vec2(dTrim, 3.0);

  // Thwarts across the cockpit
  float dThwart = min(
    sdBox3(q - vec3(0.06, 0.058, 0.0), vec3(0.022, 0.006, 0.108)),
    sdBox3(q - vec3(-0.135, 0.058, 0.0), vec3(0.020, 0.006, 0.112))
  );
  if (dThwart < res.x) res = vec2(dThwart, 2.0);

  // Cargo: a big slatted crate at the stern, a small crate and a barrel
  float dCrate = sdBox3(q - vec3(-0.262, 0.074, 0.0), vec3(0.066, 0.060, 0.078)) - 0.004;
  dCrate = min(dCrate, sdBox3(q - vec3(-0.150, 0.050, 0.052), vec3(0.032, 0.036, 0.034)) - 0.003);
  if (dCrate < res.x) res = vec2(dCrate, 7.0);
  vec3 qb = q - vec3(0.255, 0.056, 0.030);
  float bulge = 1.0 - (qb.y / 0.042) * (qb.y / 0.042);
  float dBarrel = max(length(qb.xz) - (0.028 + 0.006 * bulge), abs(qb.y) - 0.042);
  if (dBarrel < res.x) res = vec2(dBarrel, 9.0);

  // Mast and the long lateen yard
  vec2 yardDir = normalize(SAIL_PEAK - SAIL_FOOT);
  float dSpar = min(
    sdCapsule(q, vec3(0.0, 0.0, 0.0), MAST_TOP, 0.0095),
    sdCapsule(q, vec3(SAIL_FOOT - yardDir * 0.035, YARD_Z), vec3(SAIL_PEAK + yardDir * 0.03, YARD_Z), 0.0085)
  );
  if (dSpar < res.x) res = vec2(dSpar, 4.0);

  // Rigging: backstay, peak halyard, shrouds, sheet and vang
  float dRope = sdCapsule(q, MAST_TOP, vec3(-0.352, 0.124, 0.0), 0.0026);
  dRope = min(dRope, sdCapsule(q, vec3(SAIL_PEAK, YARD_Z), MAST_TOP + vec3(0.0, 0.0, -0.008), 0.0024));
  dRope = min(dRope, sdCapsule(q, MAST_TOP, vec3(0.0, 0.092, -0.122), 0.0024));
  dRope = min(dRope, sdCapsule(q, MAST_TOP, vec3(0.0, 0.092, 0.122), 0.0024));
  dRope = min(dRope, sdCapsule(q, vec3(SAIL_CLEW, YARD_Z - 0.02), vec3(0.345, 0.122, -0.070), 0.0024));
  dRope = min(dRope, sdCapsule(q, vec3(mix(SAIL_FOOT, SAIL_PEAK, 0.32), YARD_Z), vec3(-0.300, 0.112, -0.095), 0.0022));
  if (dRope < res.x) res = vec2(dRope, 8.0);

  // Cork floats along the net's hem where it meets the water
  vec3 qf = q - vec3(-0.20, 0.004, -0.176);
  qf.x = qf.x - 0.075 * clamp(floor(qf.x / 0.075 + 0.5), -1.0, 1.0);
  float dFloat = sdEllipsoid(qf, vec3(0.016, 0.011, 0.016));
  if (dFloat < res.x) res = vec2(dFloat, 10.0);

  return res;
}

vec3 boatNormal(vec3 p) {
  vec2 e = vec2(0.0012, -0.0012);
  return normalize(
    e.xyy * mapBoat(p + e.xyy).x +
    e.yyx * mapBoat(p + e.yyx).x +
    e.yxy * mapBoat(p + e.yxy).x +
    e.xxx * mapBoat(p + e.xxx).x
  );
}

// Returns (t, material, coverage); coverage < 1 antialiases thin ropes, spars and sail edges.
vec3 traceBoat(vec3 ro, vec3 rd, float tMin, float tMax, float pxScale) {
  vec2 span = rayAabb(toBoat(ro), gBoatR * rd, vec3(-0.40, -0.07, -0.20), vec3(0.50, 0.70, 0.14));
  float startT = max(tMin, span.x);
  float endT = min(tMax, span.y);
  if (startT >= endT) return vec3(-1.0, -1.0, 0.0);

  float d = startT;
  float minD = 1e4;
  float minT = startT;
  float minMat = -1.0;
  for (int i = 0; i < 110; i++) {
    vec2 h = mapBoat(ro + rd * d);
    if (h.x < minD) {
      minD = h.x;
      minT = d;
      minMat = h.y;
    }
    if (h.x < 0.0008) return vec3(d, h.y, 1.0);
    d += max(h.x, 0.0012);
    if (d > endT) break;
  }
  float aa = max(pxScale * 0.9, 0.0025);
  if (minD < aa && minMat > 0.0) {
    return vec3(minT, minMat, 1.0 - smoothstep(0.0008, aa, minD));
  }
  return vec3(-1.0, -1.0, 0.0);
}

// Fishing net draped over the starboard gunwale: an analytic plane with a see-through mesh.
// Returns (t, alpha).
vec2 traceNet(vec3 ro, vec3 rd, float tMax, float pxScale) {
  vec3 o = toBoat(ro);
  vec3 d = gBoatR * rd;
  vec3 nrm = vec3(0.0, -0.4104, 0.9119);
  float c0 = -0.1557;
  float den = dot(d, nrm);
  if (abs(den) < 1e-4) return vec2(-1.0, 0.0);
  float th = (c0 - dot(o, nrm)) / den;
  if (th <= 0.0 || th >= tMax) return vec2(-1.0, 0.0);
  vec3 q = o + d * th;
  float drop = 0.095 - q.y;
  float x0 = -0.30 - drop * 0.40;
  float x1 = -0.07 + drop * 0.30;
  float hem = 0.11 + 0.012 * sin(q.x * 70.0);
  if (drop < 0.0 || drop > hem || q.x < x0 || q.x > x1) return vec2(-1.0, 0.0);
  float s = drop * 1.0966;
  float sagX = q.x + 0.010 * sin(drop * 55.0 + q.x * 20.0);
  vec2 g = vec2(sagX + s, sagX - s) / 0.019;
  vec2 fg = abs(fract(g) - 0.5);
  float dl = (0.5 - max(fg.x, fg.y)) * 0.0134;
  float hw = 0.0015;
  float aa = max(pxScale * 0.55, 0.0007);
  float strand = 1.0 - smoothstep(hw - aa, hw + aa, dl);
  strand = max(strand, 1.0 - smoothstep(0.003, 0.006, drop));
  float edge = smoothstep(0.0, 0.010, min(min(q.x - x0, x1 - q.x), hem - drop));
  return vec2(th, strand * mix(0.55, 0.95, edge));
}

vec3 shadeBoat(vec3 pos, float matId, vec3 rd, vec3 sunDir) {
  vec3 n = boatNormal(pos);
  vec3 q = toBoat(pos);
  vec3 nl = gBoatR * n;

  vec3 albedo = vec3(0.70, 0.46, 0.24);
  float specPow = 16.0;
  float specAmt = 0.10;
  float ao = 1.0;

  if (matId < 1.5) {
    // Outer planking: four lapped strakes with dark seams following the sheer
    float sh = hullSheer(q.x);
    float kl = hullKeel(q.x);
    float s = clamp((sh - q.y) / max(sh - kl, 1e-3), 0.0, 1.0) * 4.2;
    float strake = floor(s);
    float fs = fract(s);
    float seam = 1.0 - smoothstep(0.0, 0.07, fs) * smoothstep(1.0, 0.90, fs);
    float tone = hash12(vec2(strake, 3.0)) * 0.12;
    float grain = fbm2(vec2(q.x * 26.0, s * 6.0 + strake * 3.1));
    albedo = mix(vec3(0.74, 0.48, 0.24), vec3(0.94, 0.68, 0.38), grain * 0.8 + tone);
    albedo *= 1.0 - seam * 0.55;
    albedo *= 0.86 + 0.14 * smoothstep(0.0, 0.25, fs);
    ao = mix(0.72, 1.0, smoothstep(-0.05, 0.06, q.y));
  } else if (matId < 2.5) {
    // Cockpit: floorboards along the boat, frames up the sides, thwarts
    float boards = smoothstep(0.0, 0.08, abs(fract(q.z * 34.0) - 0.5) * 2.0);
    float frames = 1.0 - smoothstep(0.08, 0.20, abs(fract(q.x * 15.0) - 0.5) * 2.0);
    float grain = fbm2(vec2(q.x * 22.0, q.z * 60.0));
    albedo = mix(vec3(0.70, 0.46, 0.24), vec3(0.90, 0.67, 0.40), grain);
    albedo *= mix(0.62, 1.0, boards);
    if (abs(nl.y) < 0.6) albedo *= 1.0 - frames * 0.35;
    ao = mix(0.55, 1.0, smoothstep(0.014, 0.085, q.y));
  } else if (matId < 3.5) {
    // Gunwale, rub rail and stem: slightly darker oiled trim
    float grain = fbm2(vec2(q.x * 30.0, q.y * 30.0));
    albedo = mix(vec3(0.56, 0.33, 0.15), vec3(0.78, 0.52, 0.27), grain);
    specAmt = 0.18;
    specPow = 28.0;
  } else if (matId < 4.5) {
    // Mast and yard
    albedo = vec3(0.50, 0.31, 0.15);
    specAmt = 0.16;
    specPow = 24.0;
  } else if (matId < 5.5) {
    // Deep royal blue upper sail panel
    albedo = vec3(0.06, 0.13, 0.60);
    specAmt = 0.12;
    specPow = 12.0;
  } else if (matId < 6.5) {
    // Off-white lower sail panel
    albedo = vec3(0.93, 0.93, 0.90);
    specAmt = 0.08;
    specPow = 10.0;
  } else if (matId < 7.5) {
    // Crates: pale slats with dark gaps and corner battens
    vec3 a = abs(nl);
    vec2 uv = a.y > 0.6 ? q.xz : (a.x > a.z ? q.yz : q.xy);
    float slats = 1.0 - smoothstep(0.80, 0.95, abs(fract(uv.y * 34.0) - 0.5) * 2.0);
    float grain = fbm2(uv * vec2(40.0, 9.0));
    albedo = mix(vec3(0.66, 0.46, 0.25), vec3(0.88, 0.70, 0.45), grain);
    albedo *= mix(0.55, 1.0, slats);
  } else if (matId < 8.5) {
    // Hemp rigging
    albedo = vec3(0.84, 0.77, 0.62);
    specAmt = 0.04;
  } else if (matId < 9.5) {
    // Barrel: staves and dark iron hoops
    float hoop = 1.0 - smoothstep(0.004, 0.007, min(abs(q.y - 0.056 - 0.024), abs(q.y - 0.056 + 0.024)));
    float stave = smoothstep(0.0, 0.15, abs(fract(atan(q.z - 0.030, q.x - 0.255) * 2.2) - 0.5) * 2.0);
    albedo = mix(vec3(0.48, 0.28, 0.13), vec3(0.70, 0.45, 0.22), stave);
    albedo = mix(albedo, vec3(0.20, 0.18, 0.17), hoop);
  } else {
    // Red-orange net floats
    albedo = vec3(0.86, 0.34, 0.16);
    specAmt = 0.20;
  }

  float diff = max(dot(n, sunDir), 0.0);
  float fill = max(dot(n, normalize(vec3(-0.6, 0.45, 0.5))), 0.0);
  float sky = 0.5 + 0.5 * n.y;
  float spec = pow(max(dot(reflect(-sunDir, n), -rd), 0.0), specPow);
  vec3 col = albedo * (0.30 * sky + 0.85 * diff + 0.16 * fill) * ao;
  col += vec3(0.10, 0.22, 0.32) * albedo * clamp(-n.y, 0.0, 1.0) * 0.5;
  col += vec3(1.0, 0.97, 0.92) * spec * specAmt;

  if (matId > 4.5 && matId < 6.5) {
    // Thin canvas glows when back-lit
    float trans = max(dot(-n, sunDir), 0.0);
    col += albedo * trans * 0.35;
  }
  return col;
}

vec3 shadeSail(vec3 posW, float which, vec3 rd, vec3 sunDir) {
  vec3 q = toBoat(posW);
  vec3 n = transpose(gBoatR) * sailNormalLocal(q.xy, which);
  if (dot(n, rd) > 0.0) n = -n;
  float inside = -sailOutline(q.xy, which);
  vec3 albedo = which < 0.5 ? vec3(0.06, 0.13, 0.62) : vec3(0.94, 0.94, 0.91);
  float diff = max(dot(n, sunDir), 0.0);
  float back = max(dot(-n, sunDir), 0.0);
  float sky = 0.5 + 0.5 * n.y;
  vec3 col = albedo * (which < 0.5 ? 0.36 * sky + 0.80 * diff + 0.28 * back : 0.68 * sky + 0.58 * diff + 0.30 * back);
  col *= mix(1.0, 0.85, smoothstep(0.0, 0.16, inside));
  col += vec3(1.0) * pow(max(dot(reflect(-sunDir, n), -rd), 0.0), 14.0) * 0.10;
  // stitched bolt rope along the panel edge
  col *= 1.0 - 0.30 * (1.0 - smoothstep(0.0, 0.006, inside));
  return col;
}

// Composite the boat (solid parts and both sail panels, back to front) over a background.
vec3 renderBoat(vec3 ro, vec3 rd, float tMax, float pxScale, vec3 sunDir, vec3 behind, out float tHit, out float alpha) {
  tHit = tMax;
  alpha = 0.0;
  vec3 bHit = traceBoat(ro, rd, 0.002, tMax, pxScale);
  float l0 = bHit.z > 0.002 ? bHit.x : -1.0;
  float tOpaque = bHit.z > 0.98 ? bHit.x : tMax;
  float l1 = -1.0;
  float l2 = -1.0;
  vec2 sB = vec2(-1.0, 0.0);
  vec2 sW = vec2(-1.0, 0.0);
  vec3 o = toBoat(ro);
  vec3 d = gBoatR * rd;
  vec2 span = rayAabb(o, d, vec3(-0.26, 0.05, -0.13), vec3(0.46, 0.72, 0.0));
  if (span.y > max(span.x, 0.0) && span.x < tOpaque) {
    float aa = max(pxScale * 0.8, 0.0015);
    sB = traceSail(o, d, 0.0, aa);
    sW = traceSail(o, d, 1.0, aa);
    if (sB.x > 0.0 && sB.x < tOpaque) l1 = sB.x;
    if (sW.x > 0.0 && sW.x < tOpaque) l2 = sW.x;
  }
  vec3 col = behind;
  for (int pass = 0; pass < 3; pass++) {
    float far = max(l0, max(l1, l2));
    if (far < 0.0) break;
    float cov;
    if (far == l0) {
      cov = bHit.z;
      col = mix(col, shadeBoat(ro + rd * l0, bHit.y, rd, sunDir), cov);
      l0 = -1.0;
    } else if (far == l1) {
      cov = sB.y;
      col = mix(col, shadeSail(ro + rd * l1, 0.0, rd, sunDir), cov);
      l1 = -1.0;
    } else {
      cov = sW.y;
      col = mix(col, shadeSail(ro + rd * l2, 1.0, rd, sunDir), cov);
      l2 = -1.0;
    }
    alpha = alpha + cov * (1.0 - alpha);
    if (cov > 0.5) tHit = min(tHit, far);
  }
  return col;
}

// ---- Coral reef (back-right shelf, seen through the right face) ----

// Branching coral bush: trunk forking into upturned tines (staghorn, finger and soft corals).
float sdCoralBush(vec3 q, float s, float seed, float spread) {
  q /= s;
  float d = sdTaper(q, vec3(0.0, -0.02, 0.0), vec3(0.0, 0.06, 0.0), 0.022, 0.016);
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    float a = fi * 1.0472 + seed;
    vec3 dir = vec3(cos(a), 0.0, sin(a));
    vec3 b0 = vec3(0.0, 0.025 + 0.012 * mod(fi, 2.0), 0.0);
    vec3 b1 = dir * (0.055 + 0.02 * sin(fi * 2.3 + seed)) * spread + vec3(0.0, 0.085 + 0.03 * cos(fi * 1.7 + seed), 0.0);
    d = min(d, sdTaper(q, b0, b1, 0.016, 0.011));
    vec3 b2 = b1 + dir * 0.03 * spread + vec3(0.0, 0.055, 0.0);
    d = min(d, sdTaper(q, b1, b2, 0.011, 0.008));
  }
  return d * s;
}

// Knobbly mound (cauliflower coral)
float sdLumps(vec3 q, float r) {
  float d = length(q) - r;
  d = min(d, length(q - vec3(r * 0.85, -r * 0.25, r * 0.35)) - r * 0.72);
  d = min(d, length(q - vec3(-r * 0.75, -r * 0.30, r * 0.45)) - r * 0.70);
  d = min(d, length(q - vec3(r * 0.10, -r * 0.30, -r * 0.85)) - r * 0.68);
  d = min(d, length(q - vec3(-r * 0.55, r * 0.10, -r * 0.55)) - r * 0.62);
  return d + 0.0045 * sin(q.x * 110.0) * sin(q.y * 105.0) * sin(q.z * 115.0);
}

// Bounding-sphere gate: march straight to the cluster until close enough to evaluate it.
#define REEF_GATE(c, r) { float bnd_ = length(p - (c)) - (r); if (bnd_ > 0.03) { res.x = min(res.x, bnd_); } else {
#define REEF_END } }

// mat: 1 yellow tube sponge, 2 salmon cauliflower, 3 pale pink finger coral, 4 brain coral,
//      5 tan staghorn, 6 green kelp, 7 reef rock, 8 grey-green plate coral, 9 blue-grey soft coral,
//      10 red coral, 11 sea grass, 12+ small encrusting corals (palette index)
vec2 mapReef(vec3 p, float t) {
  vec2 res = vec2(1e4, 0.0);

  // Rough reef rocks forming the shelf the corals grow on
  REEF_GATE(vec3(0.60, -0.52, -0.58), 0.52)
    float bump = 0.012 * sin(p.x * 47.0) * sin(p.y * 41.0) * sin(p.z * 43.0)
               + 0.006 * sin(p.x * 97.0 + 1.0) * sin(p.z * 89.0);
    float d = sdEllipsoid(p - vec3(0.62, terrainBase(vec2(0.62, -0.62)) - 0.01, -0.62), vec3(0.20, 0.065, 0.17));
    d = min(d, sdEllipsoid(p - vec3(0.42, terrainBase(vec2(0.42, -0.46)) - 0.01, -0.46), vec3(0.13, 0.060, 0.11)));
    d = min(d, sdEllipsoid(p - vec3(0.80, terrainBase(vec2(0.80, -0.80)) - 0.01, -0.80), vec3(0.14, 0.050, 0.12)));
    d = min(d, sdEllipsoid(p - vec3(0.36, terrainBase(vec2(0.36, -0.22)) + 0.01, -0.22), vec3(0.09, 0.060, 0.08)));
    d = min(d, sdEllipsoid(p - vec3(0.52, terrainBase(vec2(0.52, -0.86)) - 0.01, -0.86), vec3(0.12, 0.050, 0.10)));
    d = (d + bump) * 0.8;
    if (d < res.x) res = vec2(d, 7.0);
  REEF_END

  // Brain coral dome on a grey-green plate, crowning the reef
  REEF_GATE(vec3(0.59, -0.40, -0.62), 0.19)
    vec3 q = p - vec3(0.59, terrainBase(vec2(0.59, -0.62)) + 0.058, -0.62);
    float d = sdEllipsoid(q, vec3(0.102, 0.072, 0.098));
    if (d < res.x) res = vec2(d, 4.0);
    float plate = sdEllipsoid(q - vec3(0.02, -0.046, 0.03), vec3(0.160, 0.015, 0.135));
    if (plate < res.x) res = vec2(plate, 8.0);
  REEF_END

  // Tan staghorn coral behind the brain coral
  REEF_GATE(vec3(0.58, -0.36, -0.90), 0.28)
    vec3 q = p - vec3(0.58, terrainBase(vec2(0.58, -0.90)) - 0.01, -0.90);
    float d = sdCoralBush(q, 1.55, 0.4, 1.45);
    if (d < res.x) res = vec2(d, 5.0);
  REEF_END

  // Tall swaying kelp at the back-right corner
  REEF_GATE(vec3(0.88, -0.34, -0.93), 0.33)
    vec3 q = p - vec3(0.88, terrainBase(vec2(0.88, -0.93)), -0.93);
    float d = 1e4;
    for (int i = 0; i < 4; i++) {
      float fi = float(i);
      vec3 o = vec3(sin(fi * 2.4) * 0.06, 0.0, cos(fi * 2.4) * 0.06);
      float hgt = 0.40 + 0.07 * sin(fi * 1.9);
      vec3 k = q - o;
      float wav = sin(k.y * 19.0 - t * 1.6 + fi * 1.3) * 0.034 * smoothstep(0.0, 0.10, k.y);
      k.x -= wav;
      k.z -= wav * 0.6;
      float blade = sdCapsule(k * vec3(1.0, 1.0, 2.4), vec3(0.0, -0.02, 0.0), vec3(0.0, hgt, 0.0), 0.017);
      d = min(d, blade * 0.40);
    }
    if (d < res.x) res = vec2(d, 6.0);
  REEF_END

  // Golden-yellow tube sponges
  REEF_GATE(vec3(0.69, -0.45, -0.35), 0.16)
    vec3 q = (p - vec3(0.69, terrainBase(vec2(0.69, -0.35)) - 0.015, -0.35)) / 1.2;
    float d = sdCapsule(q, vec3(0.0, 0.0, 0.0), vec3(-0.008, 0.130, 0.004), 0.021);
    d = min(d, sdCapsule(q, vec3(0.038, 0.0, -0.016), vec3(0.048, 0.105, -0.022), 0.019));
    d = min(d, sdCapsule(q, vec3(-0.036, 0.0, 0.020), vec3(-0.052, 0.092, 0.030), 0.018));
    d = min(d, sdCapsule(q, vec3(0.010, 0.0, 0.042), vec3(0.016, 0.074, 0.056), 0.016));
    d = min(d, sdCapsule(q, vec3(-0.020, 0.0, -0.038), vec3(-0.028, 0.064, -0.052), 0.015));
    d = max(d, -(length(q.xz - vec2(-0.008, 0.004)) - 0.012) * step(0.115, q.y)) * 1.2;
    if (d < res.x) res = vec2(d, 1.0);
  REEF_END

  // Salmon cauliflower coral and red balls near the glass
  REEF_GATE(vec3(0.92, -0.53, -0.46), 0.17)
    vec3 q = p - vec3(0.92, terrainBase(vec2(0.92, -0.40)) + 0.048, -0.40);
    float d = sdLumps(q, 0.062);
    if (d < res.x) res = vec2(d, 2.0);
    vec3 qr = p - vec3(0.93, terrainBase(vec2(0.93, -0.56)) + 0.028, -0.56);
    float dr = length(qr) - 0.032;
    dr = min(dr, length(qr - vec3(-0.035, -0.006, 0.040)) - 0.026);
    dr = min(dr, length(qr - vec3(-0.050, -0.010, -0.025)) - 0.022);
    dr += 0.003 * sin(qr.x * 150.0) * sin(qr.y * 140.0) * sin(qr.z * 160.0);
    if (dr < res.x) res = vec2(dr, 10.0);
  REEF_END

  // Pink finger coral at the front of the reef, pale white-pink branching coral below it
  REEF_GATE(vec3(0.87, -0.56, -0.22), 0.18)
    vec3 q = p - vec3(0.87, terrainBase(vec2(0.87, -0.22)) - 0.01, -0.22);
    float d = sdCoralBush(q, 1.35, 1.1, 1.05);
    d = min(d, sdCoralBush(q - vec3(-0.06, -0.005, 0.07), 0.95, 2.3, 0.9));
    if (d < res.x) res = vec2(d, 3.0);
  REEF_END
  REEF_GATE(vec3(0.76, -0.72, -0.05), 0.17)
    vec3 q = p - vec3(0.76, terrainBase(vec2(0.76, -0.05)) - 0.01, -0.05);
    float d = sdCoralBush(q, 1.15, 0.5, 1.5);
    if (d < res.x) res = vec2(d, 3.0);
  REEF_END

  // Dark red coral bush
  REEF_GATE(vec3(0.63, -0.65, -0.16), 0.13)
    vec3 q = p - vec3(0.63, terrainBase(vec2(0.63, -0.16)) - 0.01, -0.16);
    float d = sdCoralBush(q, 0.85, 0.3, 1.3);
    if (d < res.x) res = vec2(d, 10.0);
  REEF_END

  // Grey-green plate coral and blue-grey / violet soft corals on the far side
  REEF_GATE(vec3(0.48, -0.62, -0.19), 0.13)
    vec3 q = p - vec3(0.48, terrainBase(vec2(0.48, -0.19)), -0.19);
    float d = sdEllipsoid(q - vec3(0.0, 0.060, 0.0), vec3(0.095, 0.013, 0.080));
    d = min(d, sdCapsule(q, vec3(0.0, -0.01, 0.0), vec3(0.0, 0.055, 0.0), 0.016));
    if (d < res.x) res = vec2(d, 8.0);
  REEF_END
  REEF_GATE(vec3(0.41, -0.46, -0.34), 0.19)
    vec3 q = p - vec3(0.41, terrainBase(vec2(0.41, -0.34)) - 0.01, -0.34);
    float d = sdCoralBush(q, 1.20, 2.0, 1.4);
    if (d < res.x) res = vec2(d, 9.0);
  REEF_END
  REEF_GATE(vec3(0.53, -0.43, -0.39), 0.14)
    vec3 q = p - vec3(0.53, terrainBase(vec2(0.53, -0.39)) - 0.01, -0.39);
    float d = sdCoralBush(q, 0.90, 0.9, 1.3);
    if (d < res.x) res = vec2(d, 12.0);
  REEF_END

  // Hazy back-left end of the reef: rocks with soft corals and a plate coral
  REEF_GATE(vec3(0.26, -0.49, -0.42), 0.26)
    vec3 q1 = p - vec3(0.30, terrainBase(vec2(0.30, -0.32)) - 0.01, -0.32);
    vec3 q2 = p - vec3(0.18, terrainBase(vec2(0.18, -0.52)) - 0.01, -0.52);
    float bump = 0.010 * sin(p.x * 51.0) * sin(p.y * 44.0) * sin(p.z * 47.0);
    float dr = min(sdEllipsoid(q1, vec3(0.12, 0.075, 0.10)), sdEllipsoid(q2, vec3(0.11, 0.065, 0.09)));
    dr = (dr + bump) * 0.8;
    if (dr < res.x) res = vec2(dr, 7.0);
    float ds = sdCoralBush(q1 - vec3(0.02, 0.05, -0.02), 1.0, 0.7, 1.5);
    if (ds < res.x) res = vec2(ds, 9.0);
    float dp = sdEllipsoid(q2 - vec3(0.0, 0.075, 0.0), vec3(0.08, 0.012, 0.07));
    dp = min(dp, sdCapsule(q2, vec3(0.0, 0.03, 0.0), vec3(0.0, 0.07, 0.0), 0.012));
    if (dp < res.x) res = vec2(dp, 8.0);
  REEF_END

  REEF_GATE(vec3(0.20, -0.66, -0.16), 0.15)
    vec3 q = p - vec3(0.20, terrainBase(vec2(0.20, -0.16)) - 0.01, -0.16);
    float dr = (sdEllipsoid(q, vec3(0.09, 0.05, 0.08)) + 0.008 * sin(p.x * 53.0) * sin(p.z * 49.0)) * 0.8;
    if (dr < res.x) res = vec2(dr, 7.0);
    float ds = sdCoralBush(q - vec3(-0.01, 0.03, 0.01), 0.95, 1.9, 1.5);
    if (ds < res.x) res = vec2(ds, 9.0);
  REEF_END

  // Sea grass tuft and a small round urchin-like coral on the open sand
  REEF_GATE(vec3(0.43, -0.75, 0.03), 0.11)
    vec3 q = p - vec3(0.43, terrainBase(vec2(0.43, 0.03)) - 0.01, 0.03);
    float d = 1e4;
    for (int i = 0; i < 7; i++) {
      float fi = float(i);
      float a = fi * 0.9 + 0.3;
      vec3 tip = vec3(cos(a) * 0.055, 0.085 + 0.025 * sin(fi * 2.7), sin(a) * 0.050);
      tip.x += sin(t * 1.4 + fi) * 0.008;
      d = min(d, sdTaper(q, vec3(0.0), tip, 0.006, 0.002));
    }
    if (d < res.x) res = vec2(d, 11.0);
  REEF_END
  REEF_GATE(vec3(0.60, -0.79, 0.33), 0.07)
    vec3 q = p - vec3(0.60, terrainBase(vec2(0.60, 0.33)) + 0.012, 0.33);
    float d = sdEllipsoid(q, vec3(0.038, 0.030, 0.038));
    if (d < res.x) res = vec2(d, 4.0);
  REEF_END

  // Dense carpet of small encrusting corals over the shelf (one jittered coral per cell)
  float cs = 0.075;
  vec2 zc = (p.xz - vec2(0.58, -0.56)) / vec2(0.40, 0.42);
  if (dot(zc, zc) < 1.4 && p.y < -0.30) {
    vec2 cell = floor(p.xz / cs);
    vec2 cc = (cell + 0.5) * cs;
    vec2 local = p.xz - cc;
    vec2 ze = (cc - vec2(0.58, -0.56)) / vec2(0.40, 0.42);
    float hsh = hash12(cell * 1.7 + 0.3);
    vec2 jit = (hash22(cell + 11.0) - 0.5) * cs * 0.32;
    float border = cs * 0.5 - max(abs(local.x), abs(local.y));
    if (dot(ze, ze) < 1.0 && hsh > 0.22) {
      vec3 q = vec3(local.x - jit.x, p.y - terrainBase(cc + jit) + 0.008, local.y - jit.y);
      float sz = 0.016 + 0.014 * hash12(cell + 4.2);
      float kind = floor(hsh * 3.0);
      float d;
      if (kind < 0.5) {
        d = sdLumps(q - vec3(0.0, sz * 0.4, 0.0), sz);
      } else if (kind < 1.5) {
        d = sdCoralBush(q, sz * 22.0, hsh * 6.0, 1.2);
      } else {
        d = min(
          sdCapsule(q, vec3(0.0), vec3(0.004, sz * 2.4, 0.0), sz * 0.55),
          sdCapsule(q, vec3(sz * 0.8, 0.0, sz * 0.3), vec3(sz, sz * 1.8, sz * 0.4), sz * 0.45)
        );
      }
      float pal = floor(hash12(cell + 7.7) * 6.0);
      if (d < res.x) res = vec2(d, 12.0 + pal);
    }
    // never step past a cell border (or below the carpet top) without re-evaluating
    float above = p.y - terrainBase(p.xz) - 0.11;
    res.x = min(res.x, max(max(border, above), 0.0) + 0.006);
  }

  return res;
}

vec3 reefNormal(vec3 p, float t) {
  vec2 e = vec2(0.0022, -0.0022);
  return normalize(
    e.xyy * mapReef(p + e.xyy, t).x +
    e.yyx * mapReef(p + e.yyx, t).x +
    e.yxy * mapReef(p + e.yxy, t).x +
    e.xxx * mapReef(p + e.xxx, t).x
  );
}

vec2 traceReef(vec3 ro, vec3 rd, float tMax, float t) {
  vec2 span = rayAabb(ro, rd, vec3(0.05, -0.86, -1.0), vec3(1.0, -0.05, 0.42));
  float startT = max(span.x, 0.004);
  float endT = min(span.y, tMax);
  if (startT >= endT) return vec2(-1.0, -1.0);
  float d = startT;
  for (int i = 0; i < 96; i++) {
    vec2 h = mapReef(ro + rd * d, t);
    if (h.x < 0.0015) return vec2(d, h.y);
    d += max(h.x, 0.0018);
    if (d > endT) break;
  }
  return vec2(-1.0, -1.0);
}

vec3 reefPalette(float idx) {
  if (idx < 0.5) return vec3(0.58, 0.36, 0.72);
  if (idx < 1.5) return vec3(0.95, 0.56, 0.62);
  if (idx < 2.5) return vec3(0.98, 0.56, 0.26);
  if (idx < 3.5) return vec3(0.30, 0.64, 0.62);
  if (idx < 4.5) return vec3(0.94, 0.80, 0.32);
  return vec3(0.92, 0.84, 0.70);
}

vec3 shadeReef(vec3 pos, float matId, float t, vec3 sunDir) {
  vec3 n = reefNormal(pos, t);
  vec3 albedo = vec3(0.30, 0.32, 0.30);

  if (matId < 1.5) {
    float rib = 0.5 + 0.5 * sin(pos.y * 120.0);
    albedo = mix(vec3(0.88, 0.60, 0.06), vec3(1.00, 0.85, 0.20), 0.5 + 0.5 * rib);
  } else if (matId < 2.5) {
    float knob = vnoise(pos.xz * 90.0 + pos.y * 60.0);
    albedo = mix(vec3(0.90, 0.50, 0.40), vec3(1.00, 0.78, 0.64), knob);
  } else if (matId < 3.5) {
    float tip = smoothstep(0.0, 0.10, pos.y - terrainBase(pos.xz));
    albedo = mix(vec3(0.84, 0.50, 0.56), vec3(1.00, 0.90, 0.90), tip);
  } else if (matId < 4.5) {
    // Brain coral meandering grooves
    vec2 bp = pos.xz * 75.0 + vec2(fbm2(pos.xz * 18.0), fbm2(pos.xz * 18.0 + 5.0)) * 6.0;
    float groove = abs(sin(bp.x + sin(bp.y * 0.7) * 2.0));
    albedo = mix(vec3(0.44, 0.40, 0.30), vec3(0.90, 0.84, 0.66), smoothstep(0.15, 0.55, groove));
  } else if (matId < 5.5) {
    float tip = smoothstep(0.04, 0.18, pos.y - terrainBase(pos.xz));
    albedo = mix(vec3(0.72, 0.44, 0.26), vec3(0.96, 0.72, 0.50), tip);
  } else if (matId < 6.5) {
    float leaf = 0.5 + 0.5 * sin(pos.y * 40.0 + pos.x * 20.0);
    albedo = mix(vec3(0.12, 0.34, 0.12), vec3(0.42, 0.64, 0.22), leaf);
  } else if (matId < 7.5) {
    float rockN = fbm2(pos.xz * 11.0 + pos.y * 7.0);
    albedo = mix(vec3(0.16, 0.19, 0.19), vec3(0.36, 0.40, 0.36), rockN);
    albedo = mix(albedo, vec3(0.36, 0.48, 0.32), smoothstep(0.55, 0.70, fbm2(pos.xz * 16.0 + 3.0)) * 0.6);
  } else if (matId < 8.5) {
    float ring = 0.5 + 0.5 * sin(length(pos.xz - vec2(0.60, -0.60)) * 150.0);
    albedo = mix(vec3(0.42, 0.52, 0.42), vec3(0.64, 0.72, 0.56), ring * max(n.y, 0.0));
  } else if (matId < 9.5) {
    float tip = smoothstep(0.03, 0.13, pos.y - terrainBase(pos.xz));
    albedo = mix(vec3(0.28, 0.40, 0.56), vec3(0.56, 0.66, 0.80), tip);
  } else if (matId < 10.5) {
    albedo = vec3(0.84, 0.24, 0.26);
  } else if (matId < 11.5) {
    albedo = vec3(0.30, 0.56, 0.22);
  } else {
    albedo = reefPalette(matId - 12.0);
    albedo *= 0.85 + 0.3 * vnoise(pos.xz * 140.0 + pos.y * 90.0);
  }

  float diff = max(dot(n, sunDir), 0.0);
  float sky = 0.5 + 0.5 * n.y;
  float caus = caustics(pos.xz * 1.1 + pos.y * 0.25, t * 0.9);
  vec3 col = albedo * (0.36 * sky + 0.80 * diff);
  col += vec3(0.55, 0.85, 0.85) * albedo * caus * 0.30 * max(n.y, 0.0);
  return col;
}

// ---- Dark rocks on the left sand ----

vec2 mapRocks(vec3 p) {
  float d = 1e4;
  for (int i = 0; i < 10; i++) {
    float fi = float(i);
    vec2 h = hash22(vec2(fi * 7.31, fi * 3.17 + 1.0));
    vec2 xz = vec2(-0.48, 0.62) + (h - 0.5) * vec2(0.70, 0.46);
    float s = 0.28 + 0.30 * hash12(h * 9.1);
    if (i == 0) { xz = vec2(-0.52, 0.66); s = 1.0; }
    if (i == 1) { xz = vec2(-0.38, 0.72); s = 0.78; }
    if (i == 2) { xz = vec2(-0.62, 0.54); s = 0.70; }
    if (i == 3) { xz = vec2(-0.28, 0.58); s = 0.50; }
    if (i == 9) { xz = vec2(-0.06, 0.46); s = 0.42; }
    vec3 r = vec3(0.16, 0.12, 0.135) * s;
    vec3 c = vec3(xz.x, terrainBase(xz) + r.y * 0.30, xz.y);
    vec3 q = p - c;
    float a = fi * 1.9;
    q.xz = mat2(cos(a), sin(a), -sin(a), cos(a)) * q.xz;
    float bnd = length(q) - r.x * 1.3;
    if (bnd > 0.03) {
      d = min(d, bnd);
      continue;
    }
    // faceted, craggy boulder
    float facet = max(max(dot(q, normalize(vec3(0.6, 0.8, 0.2))), dot(q, normalize(vec3(-0.7, 0.6, 0.3)))),
                      dot(q, normalize(vec3(0.1, 0.7, -0.7)))) - r.y * 0.62;
    float rough = 0.010 * s * sin(q.x * 70.0 + fi) * sin(q.y * 64.0) * sin(q.z * 75.0 + fi);
    d = min(d, (max(sdEllipsoid(q, r), facet) + rough) * 0.8);
  }
  return vec2(d, 1.0);
}

vec3 rocksNormal(vec3 p) {
  vec2 e = vec2(0.002, -0.002);
  return normalize(
    e.xyy * mapRocks(p + e.xyy).x +
    e.yyx * mapRocks(p + e.yyx).x +
    e.yxy * mapRocks(p + e.yxy).x +
    e.xxx * mapRocks(p + e.xxx).x
  );
}

float traceRocks(vec3 ro, vec3 rd, float tMax) {
  vec2 span = rayAabb(ro, rd, vec3(-1.0, -0.96, 0.18), vec3(0.14, -0.58, 1.0));
  float startT = max(span.x, 0.004);
  float endT = min(span.y, tMax);
  if (startT >= endT) return -1.0;
  float d = startT;
  for (int i = 0; i < 48; i++) {
    float h = mapRocks(ro + rd * d).x;
    if (h < 0.0015) return d;
    d += max(h, 0.002);
    if (d > endT) break;
  }
  return -1.0;
}

// ---- Fish school (upper right, below the surface) ----

vec2 traceFish(vec3 ro, vec3 rd, float tMax, float t) {
  vec2 span = rayAabb(ro, rd, vec3(0.55, -0.22, -1.0), vec3(1.0, 0.08, -0.10));
  if (max(span.x, 0.004) >= min(span.y, tMax)) return vec2(-1.0, 0.0);
  float bestT = tMax;
  float shadeY = 0.0;
  bool found = false;
  for (int i = 0; i < 12; i++) {
    float fi = float(i);
    vec2 h = hash22(vec2(fi * 3.7, fi * 1.3 + 4.0));
    float lane = fi / 11.0;
    vec3 fc = vec3(
      0.80 + (h.x - 0.5) * 0.22,
      mix(-0.01, -0.15, lane) + (h.y - 0.5) * 0.10 + sin(t * 0.9 + fi * 2.1) * 0.008,
      mix(-0.22, -0.92, lane) + (h.x - 0.5) * 0.10 + sin(t * 0.35 + fi) * 0.03
    );
    // body ellipsoid elongated along +z (the school swims toward the front)
    vec3 rad = vec3(0.011, 0.016, 0.042);
    vec3 oc = (ro - fc) / rad;
    vec3 rds = rd / rad;
    float a = dot(rds, rds);
    float b = dot(oc, rds);
    float c = dot(oc, oc) - 1.0;
    float disc = b * b - a * c;
    if (disc > 0.0) {
      float th = (-b - sqrt(disc)) / a;
      if (th > 0.004 && th < bestT) {
        bestT = th;
        shadeY = ((ro + rd * th - fc) / rad).y;
        found = true;
      }
    }
    // forked tail fin behind the body
    vec3 tc = fc - vec3(0.0, 0.0, 0.050);
    vec3 trad = vec3(0.005, 0.016, 0.012);
    vec3 toc = (ro - tc) / trad;
    vec3 trd = rd / trad;
    float ta = dot(trd, trd);
    float tb = dot(toc, trd);
    float tcc = dot(toc, toc) - 1.0;
    float tdisc = tb * tb - ta * tcc;
    if (tdisc > 0.0) {
      float th = (-tb - sqrt(tdisc)) / ta;
      if (th > 0.004 && th < bestT) {
        bestT = th;
        shadeY = 0.7;
        found = true;
      }
    }
  }
  return found ? vec2(bestT, shadeY) : vec2(-1.0, 0.0);
}

// ---- Layered sediment strata on the cut faces below the seabed ----

float strataRelief(vec2 sc) {
  // chunky lumps, loosely layered (rock, not wood grain)
  return fbm2(sc * vec2(5.0, 9.0) + 2.0) * 0.7 + fbm2(sc * vec2(2.0, 16.0) + 7.0) * 0.3;
}

vec3 shadeBedrock(vec3 posG, vec3 nG, float terrH) {
  float depth = terrH - posG.y;
  float along = posG.x - posG.z;
  vec2 sc = vec2(along, posG.y);
  float warp = (fbm2(vec2(along * 1.8, posG.y * 3.0) + 2.0) - 0.5) * 0.06;
  float rel = strataRelief(sc);
  float relX = strataRelief(sc + vec2(0.004, 0.0));
  float relY = strataRelief(sc + vec2(0.0, 0.004));
  float streak = fbm2(vec2(along * 2.0, posG.y * 18.0) + 7.0);

  vec3 sandTop = vec3(0.82, 0.76, 0.62);
  vec3 darkLine = vec3(0.44, 0.36, 0.27);
  vec3 tanRock = vec3(0.64, 0.55, 0.43);
  vec3 brownRock = vec3(0.60, 0.50, 0.38);
  vec3 deepRock = vec3(0.30, 0.24, 0.18);

  vec3 col = sandTop;
  col = mix(col, darkLine, smoothstep(0.026, 0.034, depth) * (1.0 - smoothstep(0.040, 0.050, depth)));
  col = mix(col, tanRock, smoothstep(0.045, 0.060, depth));
  float lower = depth * 0.45 + (-0.70 - posG.y) * 0.9 + warp;
  col = mix(col, brownRock, smoothstep(0.02, 0.10, lower));
  col = mix(col, deepRock, smoothstep(0.16, 0.30, lower));
  float rockTex = smoothstep(0.05, 0.08, depth);
  col *= mix(1.0, 0.62 + 0.70 * rel, rockTex);
  col *= 1.0 - 0.16 * smoothstep(0.62, 0.80, streak) * rockTex;
  // blocky cracks between rock chunks, stretched along the layers
  float crack = 1.0 - smoothstep(0.015, 0.06, causticLayer(vec2(along * 5.0, posG.y * 11.0) + warp * 8.0, 0.0));
  col *= 1.0 - 0.30 * crack * smoothstep(0.07, 0.11, depth);

  // rough relief: bump the face normal with the relief gradient
  vec3 tangent = normalize(vec3(nG.z, 0.0, -nG.x) + vec3(1e-4));
  vec3 bn = normalize(nG - (tangent * (relX - rel) + vec3(0.0, relY - rel, 0.0)) * 30.0 * rockTex);
  vec3 keyDir = normalize(vec3(0.80, 0.50, -0.25));
  float diff = max(dot(bn, keyDir), 0.0);
  float ao = mix(0.55, 1.0, smoothstep(-1.0, -0.80, posG.y));
  return col * (0.50 + 0.66 * diff) * ao;
}

// ---- Seabed trace ----

float traceTerrain(vec3 ro, vec3 rd, float tMax) {
  float yLo = -0.97;
  float yHi = -0.30;
  float tStart = 0.004;
  float tEnd = tMax;
  if (abs(rd.y) > 1e-4) {
    float ta = (yHi - ro.y) / rd.y;
    float tb = (yLo - ro.y) / rd.y;
    tStart = clamp(min(ta, tb), 0.004, tMax);
    tEnd = clamp(max(ta, tb), 0.004, tMax);
  } else if (ro.y > yHi || ro.y < yLo) {
    return -1.0;
  }
  if (tEnd <= tStart + 1e-4) return -1.0;

  const int TSTEPS = 24;
  float prevT = tStart;
  float dt = (tEnd - tStart) / float(TSTEPS);
  for (int i = 0; i <= TSTEPS; i++) {
    float curT = tStart + dt * float(i);
    vec3 p = ro + rd * curT;
    if (p.y <= terrainHeight(p.xz)) {
      if (i == 0) return curT;
      float a = prevT, b = curT;
      for (int k = 0; k < 5; k++) {
        float mid = 0.5 * (a + b);
        vec3 pm = ro + rd * mid;
        if (pm.y <= terrainHeight(pm.xz)) b = mid;
        else a = mid;
      }
      return 0.5 * (a + b);
    }
    prevT = curT;
  }
  return -1.0;
}

// ---- Light shafts fanning down from the surface ----

vec3 lightShafts(vec3 roG, vec3 rdG, float tLen, float t, float jitter) {
  vec3 lightPos = vec3(0.55, 1.45, 0.70);
  float acc = 0.0;
  float span = min(tLen, 2.6);
  float stepLen = span / 16.0;
  for (int i = 0; i < 16; i++) {
    float d = (float(i) + jitter) * stepLen;
    vec3 p = roG + rdG * d;
    float depth = WATER_BASE - p.y;
    if (depth < 0.0) continue;
    // where the light reaching p entered the surface (beams diverge from a point above)
    vec2 s = lightPos.xz + (p.xz - lightPos.xz) * (lightPos.y - WATER_BASE) / (lightPos.y - p.y);
    float beam = vnoise(s * vec2(11.0, 7.0) + vec2(t * 0.20, -t * 0.12));
    beam = beam * 0.65 + 0.35 * vnoise(s * vec2(23.0, 15.0) - vec2(t * 0.15, 0.0));
    beam = pow(clamp(beam, 0.0, 1.0), 5.0);
    acc += beam * exp(-depth * 1.5) * smoothstep(0.0, 0.18, depth) * stepLen;
  }
  return vec3(0.20, 0.60, 0.70) * acc;
}

// ---- Underwater view through a side face ----

vec3 traceUnderwater(
  vec3 roC,
  vec3 rdC,
  mat3 G,
  float t,
  float chop,
  vec3 waterTint,
  vec3 sunDir,
  float shaftAmt,
  float faceLit
) {
  float tExit = rayBoxExit(roC, rdC);
  vec3 roG = G * roC;
  vec3 rdG = G * rdC;

  // Underside of the wavy surface when the ray climbs toward it
  float maxAmp = 0.105 * (1.0 + chop);
  float yMin = WATER_BASE - maxAmp;
  float yMax = WATER_BASE + maxAmp;
  float tSurf = tExit;
  bool hitUnderside = false;
  if (rdG.y > 0.0 && roG.y > yMin - 0.4) {
    float tStart = 0.004;
    float tEnd = tExit;
    if (abs(rdG.y) > 1e-4) {
      float ta = (yMin - roG.y) / rdG.y;
      float tb = (yMax - roG.y) / rdG.y;
      tStart = clamp(min(ta, tb), 0.004, tExit);
      tEnd = clamp(max(ta, tb), 0.004, tExit);
    }
    if (tEnd > tStart + 1e-4) {
      float prevT = tStart;
      float dt = (tEnd - tStart) / 12.0;
      for (int i = 0; i <= 12; i++) {
        float curT = tStart + dt * float(i);
        vec3 pc = roG + rdG * curT;
        if (pc.y >= waterHeight(pc.xz, t, chop)) {
          float a = prevT, b = curT;
          for (int k = 0; k < 4; k++) {
            float mid = 0.5 * (a + b);
            vec3 pm = roG + rdG * mid;
            if (pm.y >= waterHeight(pm.xz, t, chop)) b = mid;
            else a = mid;
          }
          tSurf = 0.5 * (a + b);
          hitUnderside = true;
          break;
        }
        prevT = curT;
      }
    }
  }

  float bestT = hitUnderside ? tSurf : tExit;
  int hitKind = 0;

  // The seabed runs on past the back walls and fades into the haze, as in a studio diorama
  float tTerr = traceTerrain(roG, rdG, hitUnderside ? tSurf : tExit + 2.5);
  if (tTerr > 0.0) {
    bestT = tTerr;
    hitKind = 1;
  }

  vec2 rHit = traceReef(roG, rdG, bestT, t);
  if (rHit.x > 0.0 && rHit.x < bestT) {
    bestT = rHit.x;
    hitKind = 2;
  }

  float tRock = traceRocks(roG, rdG, bestT);
  if (tRock > 0.0 && tRock < bestT) {
    bestT = tRock;
    hitKind = 5;
  }

  vec2 fHit = traceFish(roG, rdG, bestT, t);
  if (fHit.x > 0.0 && fHit.x < bestT) {
    bestT = fHit.x;
    hitKind = 3;
  }

  // Water colour seen along this ray: brighter toward the sunlit right, darker in the depths
  vec3 entry = roG;
  vec3 scatter = waterTint * mix(0.82, 1.05, smoothstep(-0.75, -0.10, entry.y)) * mix(1.0, 0.82, smoothstep(0.0, 0.22, entry.y));

  vec3 hitCol = scatter;
  if (hitKind == 1) {
    vec3 hp = roG + rdG * bestT;
    vec3 tn = terrainNormal(hp.xz);
    vec2 rel;
    float peb = pebbleMask(hp.xz, rel);
    float rockiness = smoothstep(0.03, 0.10, hp.y - terrainBase(hp.xz) + 0.02 * fbm2(hp.xz * 8.0))
                    * smoothstep(0.0, 0.25, hp.x);
    vec3 sand = mix(vec3(0.70, 0.68, 0.56), vec3(0.84, 0.78, 0.62), fbm2(hp.xz * 11.0));
    vec3 albedo = mix(sand, vec3(0.30, 0.34, 0.30), rockiness * 0.7);
    albedo = mix(albedo, vec3(0.13, 0.16, 0.17), peb * 0.85);
    vec3 pn = normalize(tn + vec3(rel.x, 0.0, rel.y) * peb * 0.35);
    float caus = caustics(hp.xz, t * 0.8) * (1.0 - peb * 0.7);
    float diff = max(dot(pn, sunDir), 0.0);
    hitCol = albedo * (0.34 + 0.62 * diff);
    hitCol += vec3(0.95, 0.97, 0.92) * caus * mix(0.42, 0.26, faceLit);
  } else if (hitKind == 2) {
    hitCol = shadeReef(roG + rdG * bestT, rHit.y, t, sunDir);
  } else if (hitKind == 5) {
    vec3 hp = roG + rdG * bestT;
    vec3 rn = rocksNormal(hp);
    float diff = max(dot(rn, sunDir), 0.0);
    float rockN = fbm2(hp.xz * 20.0 + hp.y * 12.0);
    vec3 albedo = mix(vec3(0.06, 0.08, 0.09), vec3(0.24, 0.29, 0.30), rockN);
    hitCol = albedo * (0.30 + 1.10 * diff) + albedo * vec3(0.4, 0.7, 0.7) * max(rn.y, 0.0) * 0.35;
    hitCol += vec3(0.45, 0.70, 0.70) * caustics(hp.xz * 1.3, t * 0.8) * 0.12 * max(rn.y, 0.0);
  } else if (hitKind == 3) {
    // fish: dark backs, silver bellies
    hitCol = mix(vec3(0.72, 0.80, 0.82), vec3(0.10, 0.16, 0.22), smoothstep(-0.4, 0.5, fHit.y));
  } else if (hitUnderside) {
    // Total internal reflection: the underside mirrors the dark water, crests catch a little light
    vec3 sp = roG + rdG * bestT;
    vec3 wn = waterNormal(sp.xz, t, chop);
    float glint = pow(clamp(1.0 - abs(dot(wn, rdG)), 0.0, 1.0), 3.0);
    hitCol = scatter * 0.70 + vec3(0.10, 0.20, 0.26) * glint;
  }

  vec3 absorb = mix(vec3(3.0, 1.90, 1.60), vec3(0.72, 0.44, 0.40), faceLit);
  vec3 trans = exp(-absorb * bestT * (0.40 + 0.90 * bestT));
  vec3 col = mix(scatter, hitCol, trans);
  col += lightShafts(roG, rdG, bestT, t, 0.5) * shaftAmt;
  return col;
}

// ---- Ocean surface seen from above (opaque deep sea) ----

vec3 skyColor(vec3 r) {
  float up = clamp(r.y, 0.0, 1.0);
  return mix(vec3(0.82, 0.84, 0.84), vec3(0.52, 0.62, 0.72), pow(up, 0.55));
}

vec3 shadeOceanSurface(vec3 hitPosC, vec3 rdC, mat3 G, float t, float chop, vec3 sunDir, float pxScale) {
  vec3 hitPosG = G * hitPosC;
  vec3 rdG = G * rdC;
  vec3 wn = waterNormal(hitPosG.xz, t, chop);

  // Rounded glassy lip: the surface curls down into the cut faces
  vec3 ah = abs(hitPosC);
  float edgeD = 1.0 - max(ah.x, ah.z);
  float lip = 1.0 - smoothstep(0.0, 0.022, edgeD);
  if (lip > 0.0) {
    vec3 outward = G * (ah.x > ah.z ? vec3(sign(hitPosC.x), 0.0, 0.0) : vec3(0.0, 0.0, sign(hitPosC.z)));
    wn = normalize(mix(wn, normalize(wn + outward * 1.6), lip));
  }

  float cosI = max(dot(wn, -rdG), 0.0);
  float fres = 0.02 + 0.98 * pow(1.0 - cosI, 5.0);
  vec3 refl = reflect(rdG, wn);
  vec3 sky = skyColor(refl);

  // Deep body colour: dark navy, a touch lighter on wave faces turned to the light
  float facing = clamp(dot(wn, normalize(vec3(0.35, 0.80, 0.45))), 0.0, 1.0);
  vec3 body = mix(vec3(0.035, 0.09, 0.17), vec3(0.10, 0.19, 0.29), facing * facing);
  vec3 col = mix(body, sky, clamp(0.03 + fres * 3.6, 0.0, 0.95));

  // Soft sun sheen
  float spec = pow(max(dot(refl, sunDir), 0.0), 60.0);
  col += vec3(1.0, 0.97, 0.92) * spec * 0.35;

  // Rippled reflection of the boat
  vec3 reflG = reflect(rdG, normalize(mix(wn, vec3(0.0, 1.0, 0.0), 0.35)));
  if (reflG.y > 0.0) {
    float tR;
    float aR;
    vec3 rc = renderBoat(hitPosG + reflG * 0.006, reflG, 1.3, pxScale * 1.5, sunDir, vec3(0.0), tR, aR);
    if (aR > 0.01) {
      col = mix(col, (rc / aR) * 0.55 + body * 0.25, aR * (0.55 + 0.35 * fres));
    }
  }

  // Foam collar where the hull and the net meet the water, a little wake off the stern
  vec3 qb = toBoat(hitPosG);
  float hb = hullBeam(qb.x);
  float hullDist = max(abs(qb.z) - hb * 0.85, max(-0.36 - qb.x, qb.x - 0.44));
  float foamN = vnoise(hitPosG.xz * 60.0 + t * 0.8);
  float foam = exp(-max(hullDist, 0.0) * 55.0) * step(-0.02, hullDist) * smoothstep(0.30, 0.75, foamN);
  float wake = smoothstep(-0.30, -0.50, qb.x) * exp(-abs(qb.z) * 18.0) * exp(-max(0.0, -0.36 - qb.x) * 5.0)
             * smoothstep(0.40, 0.80, foamN);
  col = mix(col, vec3(0.86, 0.90, 0.93), clamp(foam * 0.75 + wake * 0.45, 0.0, 0.8));

  // Bright rim line right on the lip
  col = mix(col, vec3(0.74, 0.86, 0.94), (1.0 - smoothstep(0.0, 0.006, edgeD)) * 0.55);
  return col;
}

// ---- Air above the water: open backdrop, the sea surface and the boat ----

vec3 shadeOpenAir(
  vec3 entryPosC,
  vec3 rdC,
  mat3 G,
  float t,
  float chop,
  vec3 sunDir,
  float pxScale,
  vec3 openSkyCol
) {
  float tBox = rayBoxExit(entryPosC, rdC);
  vec3 entryPosG = G * entryPosC;
  vec3 rdG = G * rdC;

  float maxAmp = 0.105 * (1.0 + chop);
  float yMin = WATER_BASE - maxAmp;
  float yMax = WATER_BASE + maxAmp;
  float tStart = 0.0;
  float tEnd = -1.0;
  if (abs(rdG.y) > 1e-4) {
    float ta = (yMax - entryPosG.y) / rdG.y;
    float tb = (yMin - entryPosG.y) / rdG.y;
    tStart = clamp(min(ta, tb), 0.0, tBox);
    tEnd = clamp(max(ta, tb), 0.0, tBox);
  } else if (entryPosG.y >= yMin && entryPosG.y <= yMax) {
    tStart = 0.0;
    tEnd = tBox;
  }

  bool hitWater = false;
  float tWater = tBox;
  float minClear = 1e4;
  float minClearT = tBox;
  if (tEnd > tStart + 1e-4) {
    vec3 p0 = entryPosG + rdG * tStart;
    float h0 = p0.y - waterHeight(p0.xz, t, chop);
    minClear = h0;
    minClearT = tStart;
    if (h0 <= 0.0) {
      hitWater = true;
      tWater = tStart;
    } else {
      float prevT = tStart;
      const int STEPS = 30;
      float dt = (tEnd - tStart) / float(STEPS);
      for (int i = 1; i <= STEPS; i++) {
        float curT = tStart + dt * float(i);
        vec3 pCur = entryPosG + rdG * curT;
        float hCur = pCur.y - waterHeight(pCur.xz, t, chop);
        if (hCur < minClear) {
          minClear = hCur;
          minClearT = curT;
        }
        if (hCur <= 0.0) {
          float a = prevT, b = curT;
          for (int k = 0; k < 6; k++) {
            float mid = 0.5 * (a + b);
            vec3 pm = entryPosG + rdG * mid;
            if (pm.y - waterHeight(pm.xz, t, chop) <= 0.0) b = mid;
            else a = mid;
          }
          hitWater = true;
          tWater = 0.5 * (a + b);
          break;
        }
        prevT = curT;
      }
    }
  }

  // Antialiased silhouette of the far wave crests against the backdrop
  float aaW = max(pxScale * 1.5, 0.006);
  float waterCov = hitWater ? 1.0 : (1.0 - smoothstep(0.0, aaW, minClear));

  vec3 sceneCol = openSkyCol;
  if (waterCov > 0.002) {
    float evalT = hitWater ? tWater : minClearT;
    vec3 hitPosC = entryPosC + rdC * evalT;
    vec3 surfCol = shadeOceanSurface(hitPosC, rdC, G, t, chop, sunDir, pxScale);
    sceneCol = mix(openSkyCol, surfCol, waterCov);
  }

  float tLimit = hitWater ? tWater : tBox;
  float boatAlpha;
  sceneCol = renderBoat(entryPosG, rdG, tLimit, pxScale, sunDir, sceneCol, tLimit, boatAlpha);

  vec2 net = traceNet(entryPosG, rdG, tLimit, pxScale);
  if (net.x > 0.0) {
    vec3 np = toBoat(entryPosG + rdG * net.x);
    float fold = 0.78 + 0.22 * sin(np.x * 55.0 + np.y * 30.0);
    vec3 netCol = vec3(0.90, 0.88, 0.80) * fold * (0.55 + 0.50 * max(dot(vec3(0.0, 0.41, -0.91), gBoatR * sunDir), 0.0));
    sceneCol = mix(sceneCol, netCol, net.y);
  }

  return sceneCol;
}

// ---- Whole-cube cutaway: open air above, sea surface, water body, seabed strata ----

vec3 shadeReefCube(vec3 posC, vec3 nFaceC, vec3 rdC, float t, vec3 openSkyCol) {
  float pxScale = clamp(length(fwidth(posC)), 0.002, 0.025);

  float spinChop = clamp(iCubeVel.w * 0.10, 0.0, 0.9);
  float strain = iCubeStrain;
  float broken = iCubeState.z;
  float repairing = iCubeState.w;
  float chop = clamp(spinChop + strain * 1.0 + broken * 0.45, 0.0, 1.5);

  vec3 sunDir = normalize(vec3(0.42, 0.84, 0.34));
  setupBoat(t, chop);

  mat3 G = iCubeGravityFrame;
  vec3 posG = G * posC;
  vec3 nG = G * nFaceC;

  // Water tint per cut face: darker on the shaded left, clearer teal toward the sunlit right
  float faceLit = clamp(dot(normalize(nG.xz + vec2(1e-4)), normalize(vec2(0.90, -0.45))) * 0.5 + 0.5, 0.0, 1.0);
  vec3 waterTint = mix(vec3(0.016, 0.098, 0.185), vec3(0.070, 0.265, 0.36), faceLit);
  if (broken > 0.5 && repairing < 0.5) waterTint *= vec3(0.75, 0.70, 0.85);
  else if (repairing > 0.5) waterTint = mix(waterTint, vec3(0.10, 0.42, 0.50), 0.5);
  float shaftAmt = mix(4.6, 1.3, faceLit);

  float surfY = waterHeight(posG.xz, t, chop);
  float terrH = terrainHeight(posG.xz);
  float wallSlope = sqrt(max(0.05, 1.0 - nG.y * nG.y));
  float frontAA = max(pxScale * 1.2 * wallSlope, 0.004);
  float aboveT = smoothstep(-frontAA, frontAA, posG.y - surfY);

  vec3 airCol = vec3(0.0);
  if (aboveT > 0.002) {
    airCol = shadeOpenAir(posC, rdC, G, t, chop, sunDir, pxScale, openSkyCol);
  }

  vec3 subCol = vec3(0.0);
  if (aboveT < 0.998) {
    float bedrockT = smoothstep(frontAA, -frontAA, posG.y - terrH);
    vec3 rockCol = vec3(0.0);
    if (bedrockT > 0.002) {
      rockCol = shadeBedrock(posG, nG, terrH);
    }

    vec3 waterCol = vec3(0.0);
    if (bedrockT < 0.998) {
      vec3 rInC = refract(rdC, nFaceC, 1.0 / 1.12);
      if (dot(rInC, rInC) < 0.001) rInC = rdC;
      waterCol = traceUnderwater(posC + rInC * 0.004, rInC, G, t, chop, waterTint, sunDir, shaftAmt, faceLit);

      // Glassy rounded vertical edges of the water block
      vec3 ac = abs(posC);
      float a1 = max(ac.x, max(ac.y, ac.z));
      float a3 = min(ac.x, min(ac.y, ac.z));
      float a2 = ac.x + ac.y + ac.z - a1 - a3;
      float edgeD = 1.0 - a2;
      float glass = exp(-edgeD / 0.0035) * 0.55 + (1.0 - smoothstep(0.0, 0.035, edgeD)) * 0.10;
      waterCol += vec3(0.55, 0.80, 0.88) * glass * (1.0 - smoothstep(0.6, 0.95, abs(nG.y)));
      // faint sheen on the glass skin
      waterCol += vec3(0.03, 0.05, 0.06) * pow(1.0 - abs(dot(rdC, nFaceC)), 3.0);
    }

    subCol = mix(waterCol, rockCol, bedrockT);
  }

  vec3 col = mix(subCol, airCol, aboveT);

  // Crisp meniscus line along the cut rim, with a slightly darker band just beneath it
  float below = surfY - posG.y;
  float side = 1.0 - smoothstep(0.80, 0.96, abs(nG.y));
  col += vec3(0.62, 0.80, 0.90) * exp(-abs(below) / (0.004 * wallSlope + pxScale * 0.5)) * 0.45 * side;
  col *= 1.0 - 0.25 * smoothstep(0.0, 0.01, below) * (1.0 - smoothstep(0.02, 0.06, below)) * side;
  return col;
}

// Warm cream studio backdrop with a soft cast shadow on the floor under the block.
vec3 studioBackdrop(vec2 uv, vec3 ro, vec3 rd) {
  vec3 bg = mix(vec3(0.85, 0.80, 0.73), vec3(0.955, 0.93, 0.88), smoothstep(-0.75, 0.75, uv.x * 0.55 - uv.y * 0.75));
  if (rd.y < -1e-3) {
    float tg = (-1.0 - ro.y) / rd.y;
    vec3 g = ro + rd * tg;
    vec2 sp = g.xz - vec2(-0.30, 0.32);
    vec2 q = abs(sp) - vec2(0.95);
    float boxD = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
    float soft = 1.0 - smoothstep(-0.30, 0.65, boxD);
    vec2 q2 = abs(g.xz) - vec2(1.0);
    float d2 = length(max(q2, 0.0)) + min(max(q2.x, q2.y), 0.0);
    float contact = 1.0 - smoothstep(0.0, 0.14, d2);
    bg *= 1.0 - clamp(soft * 0.30 + contact * 0.32, 0.0, 0.7);
  }
  return bg;
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  // On the live 3D Ghost Cube in Whole-cube mode, shade the exact cube face directly.
  if (iCubeMapping.y > 0.5) {
    vec3 pos = ghostCubePos(fragCoord);
    vec3 rd = ghostCubeRayDir(fragCoord);
    float isDark = iCubeProgress.w;
    // Match Ghost Cube's stage background in both Light & Dark mode (no glass box above water)
    vec3 openSky = mix(vec3(0.925, 0.933, 0.949), vec3(0.153, 0.169, 0.200), isDark);
    vec3 col = shadeReefCube(pos, iCubeFaceNormal, rd, iTime, openSky);
    fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    return;
  }

  // 2D Lab preview (or Per-face mode): raytrace the floating isometric block on a cream backdrop.
  vec2 uv = (fragCoord - 0.5 * iResolution.xy) / iResolution.y;

  mat3 viewM = iCubeView;
  if (iCubeMapping.w < 0.5) {
    float cx = cos(0.41), sx = sin(0.41);
    float cy = cos(-0.785), sy = sin(-0.785);
    mat3 rx = mat3(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx);
    mat3 ry = mat3(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy);
    viewM = rx * ry * viewM;
  }

  vec3 roV = vec3(0.0, 0.10, 9.0);
  vec3 rdV = normalize(vec3((uv + vec2(0.0, -0.128)) * 0.80, -2.0));
  mat3 invV = transpose(viewM);
  vec3 ro = invV * roV;
  vec3 rd = normalize(invV * rdV);

  vec3 bg = studioBackdrop(uv, ro, rd);

  vec2 span = rayAabb(ro, rd, vec3(-1.0), vec3(1.0));
  vec3 col = bg;
  if (span.y > max(span.x, 0.0)) {
    vec3 hitPos = ro + rd * span.x;
    vec3 a = abs(hitPos);
    vec3 nFace = a.x >= a.y && a.x >= a.z
      ? vec3(sign(hitPos.x), 0.0, 0.0)
      : (a.y >= a.z ? vec3(0.0, sign(hitPos.y), 0.0) : vec3(0.0, 0.0, sign(hitPos.z)));
    col = shadeReefCube(hitPos, nFace, rd, iTime, bg);
  }

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
      },
    },
  },
  {
    id: 'ripple-multipass',
    name: 'Liquid Ripple (Multi-pass)',
    multiPass: true,
    common: `// Multi-pass RGBA32F wave simulation + interactive mouse & keyboard
// Click/drag to stir ripples, press Space (32) or C (67) to reset.`,
    passes: {
      bufferA: {
        channels: ['A', 'keyboard', 'none', 'none'],
        code: `void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  ivec2 px = ivec2(fragCoord);
  ivec2 sz = ivec2(iResolution.xy);

  bool clearKey = texelFetch(iChannel1, ivec2(32, 1), 0).x > 0.5
               || texelFetch(iChannel1, ivec2(67, 1), 0).x > 0.5;
  if (iFrame < 2 || clearKey) {
    fragColor = vec4(0.0);
    return;
  }

  vec4 cur = texelFetch(iChannel0, px, 0);
  float c = cur.x;
  float prev = cur.y;

  float l = texelFetch(iChannel0, clamp(px + ivec2(-1, 0), ivec2(0), sz - 1), 0).x;
  float r = texelFetch(iChannel0, clamp(px + ivec2( 1, 0), ivec2(0), sz - 1), 0).x;
  float d = texelFetch(iChannel0, clamp(px + ivec2(0, -1), ivec2(0), sz - 1), 0).x;
  float u = texelFetch(iChannel0, clamp(px + ivec2(0,  1), ivec2(0), sz - 1), 0).x;

  float next = ((l + r + d + u) * 0.5 - prev) * 0.992;

  // Ambient raindrop every ~1.2s so it stays alive even before clicking
  float beat = fract(iTime * 0.85);
  if (beat < 0.025) {
    vec2 drop = (0.2 + 0.6 * fract(sin(vec2(floor(iTime * 0.85) * 12.9898, floor(iTime * 0.85) * 78.233)) * 43758.5453)) * iResolution.xy;
    next += exp(-dot(fragCoord - drop, fragCoord - drop) / 90.0) * 0.9;
  }

  // Interactive pointer ripple
  if (iMouse.z > 0.0) {
    vec2 dp = fragCoord - iMouse.xy;
    next += exp(-dot(dp, dp) / 140.0) * 1.15;
  }

  fragColor = vec4(clamp(next, -2.5, 2.5), c, 0.0, 1.0);
}`,
      },
      bufferB: { code: '', channels: EMPTY_CHANNELS },
      bufferC: { code: '', channels: EMPTY_CHANNELS },
      bufferD: { code: '', channels: EMPTY_CHANNELS },
      image: {
        channels: ['A', 'none', 'none', 'none'],
        code: `void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  ivec2 px = ivec2(fragCoord);
  ivec2 sz = ivec2(iResolution.xy);
  float hL = texelFetch(iChannel0, clamp(px + ivec2(-1, 0), ivec2(0), sz - 1), 0).x;
  float hR = texelFetch(iChannel0, clamp(px + ivec2( 1, 0), ivec2(0), sz - 1), 0).x;
  float hD = texelFetch(iChannel0, clamp(px + ivec2(0, -1), ivec2(0), sz - 1), 0).x;
  float hU = texelFetch(iChannel0, clamp(px + ivec2(0,  1), ivec2(0), sz - 1), 0).x;

  vec3 n = normalize(vec3((hL - hR) * 2.2, (hD - hU) * 2.2, 0.35));
  vec3 lDir = normalize(vec3(0.55, 0.75, 0.9));
  float diff = max(dot(n, lDir), 0.0);
  float spec = pow(max(dot(reflect(-lDir, n), vec3(0.0, 0.0, 1.0)), 0.0), 42.0);
  vec2 uv = fragCoord / iResolution.xy;

  vec3 deep = vec3(0.05, 0.14, 0.28);
  vec3 crest = vec3(0.14, 0.62, 0.86);
  vec3 base = mix(deep, crest, clamp(0.4 + 0.55 * diff + 0.25 * uv.y, 0.0, 1.0));
  vec3 col = base + vec3(0.82, 0.96, 1.0) * spec * 1.1;
  fragColor = vec4(col, 1.0);
}`,
      },
    },
  },
];

interface SavedShaderItem {
  readonly id: string;
  readonly name: string;
  readonly multiPass: boolean;
  readonly common: string;
  readonly passes: PassesState;
  readonly settings: ShaderStickerSettings;
  readonly savedAt: number;
}

type CollectionSort = 'newest' | 'oldest' | 'name';
type CollectionFilter = 'all' | 'single' | 'multi';

interface StoredDraft {
  multiPass: boolean;
  activeTab: ShaderPassId;
  common: string;
  passes: PassesState;
  presetId: string | null;
  savedId: string | null;
  settings: ShaderStickerSettings;
}

function loadDraft(): StoredDraft {
  const def = PRESETS[0];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredDraft>;
      if (parsed && parsed.passes && typeof parsed.passes.image?.code === 'string') {
        const passes = createEmptyPasses();
        for (const id of SHADER_RENDER_PASS_IDS) {
          const p = parsed.passes[id];
          if (p && typeof p.code === 'string') {
            passes[id] = {
              code: p.code,
              channels: Array.isArray(p.channels) && p.channels.length === 4
                ? ([p.channels[0], p.channels[1], p.channels[2], p.channels[3]] as ShaderChannels)
                : EMPTY_CHANNELS,
            };
          }
        }
        return {
          multiPass: Boolean(parsed.multiPass),
          activeTab: parsed.activeTab && SHADER_ALL_PASS_IDS.includes(parsed.activeTab) ? parsed.activeTab : 'image',
          common: typeof parsed.common === 'string' ? parsed.common : '',
          passes,
          presetId: typeof parsed.presetId === 'string' ? parsed.presetId : null,
          savedId: typeof parsed.savedId === 'string' ? parsed.savedId : null,
          settings: normalizeShaderStickerSettings(parsed.settings),
        };
      }
    }
  } catch { /* ignore */ }
  return {
    multiPass: def.multiPass,
    activeTab: 'image',
    common: def.common,
    passes: clonePasses(def.passes),
    presetId: def.id,
    savedId: null,
    settings: normalizeShaderStickerSettings(def.settings),
  };
}

function loadCollection(): SavedShaderItem[] {
  try {
    const raw = localStorage.getItem(COLLECTION_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: SavedShaderItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<SavedShaderItem>;
      if (typeof rec.id !== 'string' || typeof rec.name !== 'string' || !rec.passes) continue;
      const passes = createEmptyPasses();
      for (const id of SHADER_RENDER_PASS_IDS) {
        const p = rec.passes[id];
        if (p && typeof p.code === 'string') {
          passes[id] = {
            code: p.code,
            channels: Array.isArray(p.channels) && p.channels.length === 4
              ? ([p.channels[0], p.channels[1], p.channels[2], p.channels[3]] as ShaderChannels)
              : EMPTY_CHANNELS,
          };
        }
      }
      out.push({
        id: rec.id,
        name: rec.name.trim() || 'Untitled Shader',
        multiPass: Boolean(rec.multiPass),
        common: typeof rec.common === 'string' ? rec.common : '',
        passes,
        settings: normalizeShaderStickerSettings(rec.settings),
        savedAt: typeof rec.savedAt === 'number' && Number.isFinite(rec.savedAt) ? rec.savedAt : Date.now(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function loadSort(): CollectionSort {
  try {
    const v = localStorage.getItem(COLLECTION_SORT_KEY);
    if (v === 'newest' || v === 'oldest' || v === 'name') return v;
  } catch { /* ignore */ }
  return 'newest';
}

function loadFilter(): CollectionFilter {
  try {
    const v = localStorage.getItem(COLLECTION_FILTER_KEY);
    if (v === 'all' || v === 'single' || v === 'multi') return v;
  } catch { /* ignore */ }
  return 'all';
}

const PILL_BTN_CLS =
  'px-[10px] py-[4px] border border-line rounded-full bg-surface text-ink text-[0.78rem] font-[550] cursor-pointer transition-colors duration-150 hover:border-line-strong aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse aria-[pressed=true]:border-transparent';

const ACTION_BTN_CLS =
  'px-[11px] py-[5px] border border-line rounded-[8px] bg-surface text-ink text-[0.78rem] font-[550] cursor-pointer transition-colors duration-150 hover:border-line-strong hover:bg-well disabled:opacity-45 disabled:cursor-default';

export const ShaderStickerLab: VoidComponent = () => {
  const initial = loadDraft();

  const [multiPass, setMultiPass] = createSignal(initial.multiPass);
  const [activeTab, setActiveTab] = createSignal<ShaderPassId>(initial.multiPass ? initial.activeTab : 'image');
  const [common, setCommon] = createSignal(initial.common);
  const [passes, setPasses] = createSignal<PassesState>(initial.passes);
  const [settings, setSettings] = createSignal<ShaderStickerSettings>(initial.settings);
  const [activePresetId, setActivePresetId] = createSignal<string | null>(initial.presetId);
  const [activeSavedId, setActiveSavedId] = createSignal<string | null>(initial.savedId);

  const [autoCompile, setAutoCompile] = createSignal(true);
  const [paused, setPaused] = createSignal(false);
  const [ghostOverlay, setGhostOverlay] = createSignal<'off' | 'lines' | 'mask'>('off');
  const [previewScale, setPreviewScale] = createSignal<1 | 1.5 | 2>(1.5);
  const [compileRev, setCompileRev] = createSignal(0);

  const [runnerStatus, setRunnerStatus] = createSignal<ShaderRunnerStatus | null>(null);
  const [frameCount, setFrameCount] = createSignal(0);
  const [previewFocused, setPreviewFocused] = createSignal(false);

  const mockCube = createMockStickerCubeController({ scheme: document.documentElement.dataset.scheme === 'light' ? 'light' : 'dark' });

  // Import / Paste combined modal
  const [importOpen, setImportOpen] = createSignal(false);
  const [importText, setImportText] = createSignal('');
  const [importError, setImportError] = createSignal<string | null>(null);

  // Localhost Collection
  const [collection, setCollection] = createSignal<SavedShaderItem[]>(loadCollection());
  const [collectionName, setCollectionName] = createSignal(
    loadCollection().find((c) => c.id === initial.savedId)?.name ?? '',
  );
  const [collectionSort, setCollectionSort] = createSignal<CollectionSort>(loadSort());
  const [collectionFilter, setCollectionFilter] = createSignal<CollectionFilter>(loadFilter());

  const persistCollection = (next: SavedShaderItem[]): void => {
    setCollection(next);
    try { localStorage.setItem(COLLECTION_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  // Theme synced with Ghost Cube's localStorage scheme
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const readScheme = (): 'light' | 'dark' => {
    const s = document.documentElement.dataset.scheme;
    return s === 'light' || s === 'dark' ? s : (systemDark.matches ? 'dark' : 'light');
  };
  const [scheme, setScheme] = createSignal<'light' | 'dark'>(readScheme());
  const toggleScheme = (): void => {
    const next = scheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.scheme = next;
    try { localStorage.setItem('ghost-cube-scheme', next); } catch { /* ignore */ }
    mockCube.state.scheme = next;
    setScheme(next);
  };

  // Copy feedback
  const [copiedId, setCopiedId] = createSignal<string | null>(null);
  let copyTimer: number | undefined;
  const copyText = async (id: string, text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => setCopiedId(null), 1500);
    } catch { /* clipboard restricted */ }
  };

  // Active editor helpers
  const activePassCode = createMemo(() => {
    const tab = multiPass() ? activeTab() : 'image';
    return tab === 'common' ? common() : passes()[tab].code;
  });

  const setActivePassCode = (nextCode: string): void => {
    setActivePresetId(null);
    const tab = multiPass() ? activeTab() : 'image';
    if (tab === 'common') {
      setCommon(nextCode);
    } else {
      setPasses((prev) => ({
        ...prev,
        [tab]: { ...prev[tab], code: nextCode },
      }));
    }
  };

  const activeRenderTab = createMemo<ShaderRenderPassId | null>(() => {
    const tab = multiPass() ? activeTab() : 'image';
    return tab === 'common' ? null : tab;
  });

  const setChannel = (passId: ShaderRenderPassId, chIndex: number, src: ShaderChannelSource): void => {
    setActivePresetId(null);
    setPasses((prev) => {
      const nextCh = [...prev[passId].channels] as [ShaderChannelSource, ShaderChannelSource, ShaderChannelSource, ShaderChannelSource];
      nextCh[chIndex] = src;
      return {
        ...prev,
        [passId]: { ...prev[passId], channels: nextCh },
      };
    });
  };

  const updateSettings = (patch: Partial<ShaderStickerSettings>): void => {
    setSettings((prev) => normalizeShaderStickerSettings({ ...prev, ...patch }));
  };

  const applyRaymoldBindings = (): void => {
    setMultiPass(true);
    setPasses((prev) => ({
      bufferA: { ...prev.bufferA, channels: ['A', 'B', 'keyboard', 'C'] },
      bufferB: { ...prev.bufferB, channels: ['A', 'B', 'none', 'none'] },
      bufferC: { ...prev.bufferC, channels: ['A', 'B', 'C', 'none'] },
      bufferD: { ...prev.bufferD, channels: ['A', 'B', 'D', 'C'] },
      image: { ...prev.image, channels: ['A', 'B', 'D', 'C'] },
    }));
  };

  const applyPreset = (preset: ShaderPreset): void => {
    setMultiPass(preset.multiPass);
    setActiveTab('image');
    setCommon(preset.common);
    setPasses(clonePasses(preset.passes));
    const defaultDim = preset.multiPass ? SHADER_DEFAULT_MULTI_PASS_DIM : SHADER_DEFAULT_SINGLE_PASS_DIM;
    setSettings(normalizeShaderStickerSettings({
      width: defaultDim,
      height: defaultDim,
      ...preset.settings,
    }));
    setActivePresetId(preset.id);
    setActiveSavedId(null);
    setCompileRev((n) => n + 1);
  };

  const combinedOutput = createMemo(() => serializeShaderSticker({
    settings: settings(),
    multiPass: multiPass(),
    common: common(),
    passes: passes(),
  }));

  const parsedCombined = createMemo(() => parseShaderSticker(combinedOutput()));

  // Strip runtime-only gravity settings from the compile source so toggling Gravity or
  // editing Axis tilt updates the live preview at 60fps without recompiling or resetting iTime.
  const compileInput = createMemo(() => upsertShaderStickerSettings(combinedOutput(), {
    gravity: DEFAULT_SHADER_STICKER_SETTINGS.gravity,
    gravityMixed: DEFAULT_SHADER_STICKER_SETTINGS.gravityMixed,
    gravityTilt: DEFAULT_SHADER_STICKER_SETTINGS.gravityTilt,
  }));

  // Debounce compilation while typing when autoCompile is enabled.
  const [compiledSource, setCompiledSource] = createSignal(compileInput());
  let compileTimer: number | undefined;
  createEffect(
    () => ({ src: compileInput(), auto: autoCompile(), rev: compileRev() }),
    ({ src, auto }) => {
      clearTimeout(compileTimer);
      if (!auto) return;
      compileTimer = window.setTimeout(() => {
        setCompiledSource(src);
      }, 240);
    },
  );

  // Persist draft to localStorage
  createEffect(
    () => ({
      multiPass: multiPass(),
      activeTab: activeTab(),
      common: common(),
      passes: passes(),
      presetId: activePresetId(),
      savedId: activeSavedId(),
      settings: settings(),
    }),
    (draft) => {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(draft)); } catch { /* ignore */ }
    },
  );

  // Persist collection sort / filter
  createEffect(() => collectionSort(), (v) => {
    try { localStorage.setItem(COLLECTION_SORT_KEY, v); } catch { /* ignore */ }
  });
  createEffect(() => collectionFilter(), (v) => {
    try { localStorage.setItem(COLLECTION_FILTER_KEY, v); } catch { /* ignore */ }
  });

  // Live WebGL2 Runner mounted in the preview stage
  let previewStageEl: HTMLDivElement | undefined;
  let runner: ShaderStickerRunner | null = null;
  let activeDragPointerId: number | null = null;

  const ensureRunner = (): ShaderStickerRunner | null => {
    if (!previewStageEl) return null;
    if (!runner) {
      let lastUiUpdate = 0;
      runner = new ShaderStickerRunner({
        onFrame: () => {
          const now = performance.now();
          if (now - lastUiUpdate > 120) {
            lastUiUpdate = now;
            setFrameCount(runner?.status.frame ?? 0);
          }
        },
        getCubeState: () => mockCube.state,
      });
      runner.canvas.id = 'shader-lab-canvas';
      runner.canvas.className = 'block';
      runner.canvas.style.imageRendering = 'auto';
      previewStageEl.prepend(runner.canvas);
    }
    return runner;
  };

  // Position & size canvas inside the square 240×scale sticker stage according to aspect mode.
  const syncPreviewCanvasLayout = (): void => {
    const r = runner;
    if (!r) return;
    const st = settings();
    const stage = Math.round(STICKER_TEX_SIZE * previewScale());
    const rect = computeShaderBlitRect(st.width, st.height, st.aspect, stage);
    r.canvas.style.position = 'absolute';
    r.canvas.style.left = `${rect.x}px`;
    r.canvas.style.top = `${rect.y}px`;
    r.canvas.style.width = `${rect.w}px`;
    r.canvas.style.height = `${rect.h}px`;
  };

  createEffect(
    () => ({ src: compiledSource(), rev: compileRev() }),
    ({ src }) => {
      const r = ensureRunner();
      if (!r) return;
      const cur = settings();
      mockCube.setGravityTilt(cur.gravityTilt);
      const status = r.loadSource(src);
      r.setGravity(cur.gravity, cur.gravityMixed);
      setRunnerStatus({ ...status });
      setFrameCount(status.frame);
      syncPreviewCanvasLayout();
      if (!paused()) r.start();
    },
  );

  createEffect(
    () => ({ g: settings().gravity, gm: settings().gravityMixed, tilt: settings().gravityTilt }),
    ({ g, gm, tilt }) => {
      mockCube.setGravityTilt(tilt);
      if (!runner) return;
      runner.setGravity(g, gm);
      if (paused()) runner.renderFrame(0, false);
    },
  );

  createEffect(
    () => ({ w: settings().width, h: settings().height, a: settings().aspect, s: previewScale() }),
    () => syncPreviewCanvasLayout(),
  );

  createEffect(
    () => paused(),
    (isPaused) => {
      if (!runner) return;
      if (isPaused) runner.stop();
      else runner.start();
    },
  );

  const mapPreviewPointer = (event: PointerEvent): { x: number; y: number } | null => {
    const r = runner;
    if (!r) return null;
    const rect = r.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = ((event.clientX - rect.left) / rect.width) * r.canvas.width;
    const y = (1 - (event.clientY - rect.top) / rect.height) * r.canvas.height;
    return { x, y };
  };

  const onStagePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !runner) return;
    const pt = mapPreviewPointer(event);
    if (!pt) return;
    previewStageEl?.focus();
    setPreviewFocused(true);
    activeDragPointerId = event.pointerId;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    runner.setPointerDown(pt.x, pt.y);
  };

  const onStagePointerMove = (event: PointerEvent): void => {
    if (activeDragPointerId !== event.pointerId || !runner) return;
    const pt = mapPreviewPointer(event);
    if (pt) runner.setPointerMove(pt.x, pt.y);
  };

  const onStagePointerUp = (event: PointerEvent): void => {
    if (activeDragPointerId !== event.pointerId || !runner) return;
    const pt = mapPreviewPointer(event);
    if (pt) runner.setPointerUp(pt.x, pt.y);
    else runner.setPointerUp();
    activeDragPointerId = null;
  };

  const onStageKeyDown = (event: KeyboardEvent): void => {
    if (!previewFocused() || !runner || event.metaKey) return;
    runner.onKeyDown(event.keyCode, event.repeat);
    event.stopPropagation();
    if (
      event.ctrlKey
      || event.altKey
      || event.key === ' '
      || event.key === 'Tab'
      || event.key === 'Backspace'
      || event.key === 'Delete'
      || event.key === 'Home'
      || event.key.startsWith('Arrow')
    ) {
      event.preventDefault();
    }
  };

  const onStageKeyUp = (event: KeyboardEvent): void => {
    if (!previewFocused() || !runner || event.metaKey) return;
    runner.onKeyUp(event.keyCode);
    event.stopPropagation();
  };

  onSettled(() => () => {
    clearTimeout(compileTimer);
    clearTimeout(copyTimer);
    runner?.dispose();
    runner = null;
  });

  // Collection actions
  const filteredCollection = createMemo(() => {
    const f = collectionFilter();
    const s = collectionSort();
    const list = collection().filter((item) => (
      f === 'all' ? true : f === 'multi' ? item.multiPass : !item.multiPass
    ));
    return [...list].sort((a, b) => {
      if (s === 'oldest') return a.savedAt - b.savedAt;
      if (s === 'name') return a.name.localeCompare(b.name);
      return b.savedAt - a.savedAt;
    });
  });

  const saveToCollection = (asCopy = false): void => {
    const trimmedName = collectionName().trim() || `Shader ${collection().length + 1}`;
    const existingId = !asCopy ? activeSavedId() : null;
    const id = existingId && collection().some((c) => c.id === existingId)
      ? existingId
      : `sh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const entry: SavedShaderItem = {
      id,
      name: trimmedName,
      multiPass: multiPass(),
      common: common(),
      passes: clonePasses(passes()),
      settings: settings(),
      savedAt: Date.now(),
    };
    const next = existingId
      ? collection().map((c) => (c.id === id ? entry : c))
      : [entry, ...collection()];
    persistCollection(next);
    setActiveSavedId(id);
    setCollectionName(trimmedName);
  };

  const loadFromCollection = (item: SavedShaderItem): void => {
    setMultiPass(item.multiPass);
    setActiveTab('image');
    setCommon(item.common);
    setPasses(clonePasses(item.passes));
    setSettings(normalizeShaderStickerSettings(item.settings));
    setActivePresetId(null);
    setActiveSavedId(item.id);
    setCollectionName(item.name);
    setCompileRev((n) => n + 1);
  };

  const deleteFromCollection = (id: string): void => {
    persistCollection(collection().filter((c) => c.id !== id));
    if (activeSavedId() === id) setActiveSavedId(null);
  };

  // Import combined shader string (single-pass or multi-pass)
  const applyImportCombined = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setImportError('Paste GLSL shader code first.');
      return;
    }
    if (!isShaderMarkup(trimmed)) {
      setImportError('Input does not look like Shadertoy / GLSL code (expected void mainImage(...), // @pass, or GLSL main()).');
      return;
    }
    const parsed = parseShaderSticker(trimmed);
    setMultiPass(parsed.multiPass);
    setActiveTab('image');
    setCommon(parsed.common);
    setPasses(clonePasses(parsed.passes));
    setSettings(parsed.settings);
    setActivePresetId(null);
    setActiveSavedId(null);
    setCompiledSource(trimmed);
    setCompileRev((n) => n + 1);
    setImportOpen(false);
    setImportText('');
    setImportError(null);
  };

  const copyShareLink = async (): Promise<void> => {
    const out = combinedOutput().trim();
    if (!out) return;
    const baseHref = new URL('./', location.href).toString();
    const { url } = await buildThemeShareUrl(
      { ...DEFAULT_CUSTOM_THEME, stickers: '#16181f', stickerCss: out, metallic: false },
      '3x3',
      baseHref,
    );
    await copyText('share', url);
  };

  const copyConsoleCmd = async (): Promise<void> => {
    const out = combinedOutput().trim();
    if (!out) return;
    await copyText('console', `cube.color({ shader: ${JSON.stringify(out)} })`);
  };

  const stagePx = createMemo(() => Math.round(STICKER_TEX_SIZE * previewScale()));
  const ghostViewBox = createMemo(() => {
    if (settings().fit === 'sticker') {
      return `${GHOST_STICKER_FIT.offsetX.toFixed(2)} ${GHOST_STICKER_FIT.offsetY.toFixed(2)} ${(STICKER_TEX_SIZE * GHOST_STICKER_FIT.scale).toFixed(2)} ${(STICKER_TEX_SIZE * GHOST_STICKER_FIT.scale).toFixed(2)}`;
    }
    return `0 0 ${STICKER_TEX_SIZE} ${STICKER_TEX_SIZE}`;
  });

  const passHasCode = (id: ShaderPassId): boolean => (
    id === 'common' ? common().trim().length > 0 : passes()[id].code.trim().length > 0
  );

  const activePassCount = createMemo(() => {
    const p = parsedCombined();
    let count = p.passes.image.code.trim() ? 1 : 0;
    for (const id of SHADER_RENDER_PASS_IDS) {
      if (id !== 'image' && p.passes[id].code.trim()) count++;
    }
    return count;
  });

  return (
    <div class="min-h-screen text-ink text-[14px] leading-[1.45]">
      <header class="flex flex-wrap items-center justify-between gap-[12px] px-[20px] py-[14px] border-b border-line bg-raised">
        <div class="flex flex-wrap items-center gap-[10px]">
          <span class="px-[6px] py-[2px] rounded-[5px] bg-[#d9822b] text-white text-[0.68rem] font-bold tracking-[0.06em] uppercase">
            Dev
          </span>
          <h1 class="m-0 text-[1rem] font-[650]">Shader Sticker Lab</h1>
          <Show when={runnerStatus()}>
            {(st) => (
              <span
                id="shader-lab-gl-badge"
                class={[
                  'px-[8px] py-[2px] rounded-full text-[0.72rem] font-[600] border',
                  st().ok
                    ? 'border-[color-mix(in_oklab,var(--good)_45%,transparent)] bg-[color-mix(in_oklab,var(--good)_10%,transparent)] text-good'
                    : 'border-[color-mix(in_oklab,var(--danger)_45%,transparent)] bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] text-danger',
                ]}
              >
                {st().ok
                  ? `WebGL2 · ${st().floatBuffers ? 'RGBA32F' : 'RGBA16F'} · ${activePassCount()} pass${activePassCount() === 1 ? '' : 'es'}`
                  : 'Shader error'}
              </span>
            )}
          </Show>
        </div>
        <div class="flex flex-wrap items-center gap-[12px]">
          <a href="./" class="text-muted no-underline font-[550] hover:text-ink">
            ← Ghost Cube
          </a>
          <a href="./dev-html-stickers.html" class="text-muted no-underline font-[550] hover:text-ink">
            HTML Lab
          </a>
          <a href="./dev-gradients.html" class="text-muted no-underline font-[550] hover:text-ink">
            Gradient Lab
          </a>
          <button type="button" class={ACTION_BTN_CLS} onClick={toggleScheme}>
            {scheme() === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
        </div>
      </header>

      <main class="max-w-[1260px] mx-auto px-[20px] pt-[18px] pb-[36px] grid gap-[16px]">
        {/* Presets, Mode Toggle, Settings & GLSL Editor */}
        <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-[10px] mb-[12px] pb-[10px] border-b border-line">
            <div class="flex flex-wrap items-center gap-x-[8px] gap-y-[6px]">
              <span class="text-[0.78rem] text-muted mr-[2px]">Presets</span>
              <div class="flex flex-wrap items-center gap-[6px]" role="group" aria-label="Shader presets">
                <For each={PRESETS}>
                  {(preset) => (
                    <button
                      type="button"
                      id={`shader-preset-${preset.id}`}
                      aria-pressed={ariaBool(activePresetId() === preset.id)}
                      class={PILL_BTN_CLS}
                      onClick={() => applyPreset(preset)}
                    >
                      {preset.name}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-[6px]">
              {/* Single-pass / Multi-pass mode toggle */}
              <div class="inline-flex items-center gap-[4px] p-[2px] rounded-full border border-line bg-well" role="group" aria-label="Shader pass mode">
                <button
                  type="button"
                  id="shader-lab-mode-single"
                  aria-pressed={ariaBool(!multiPass())}
                  class="px-[9px] py-[3px] rounded-full border-0 text-[0.75rem] font-[600] cursor-pointer transition-colors aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse bg-transparent text-muted hover:text-ink"
                  onClick={() => {
                    setMultiPass(false);
                    setActiveTab('image');
                    const cur = settings();
                    if (cur.width === SHADER_DEFAULT_MULTI_PASS_DIM && cur.height === SHADER_DEFAULT_MULTI_PASS_DIM) {
                      updateSettings({ width: SHADER_DEFAULT_SINGLE_PASS_DIM, height: SHADER_DEFAULT_SINGLE_PASS_DIM });
                    }
                  }}
                >
                  Single-pass
                </button>
                <button
                  type="button"
                  id="shader-lab-mode-multi"
                  aria-pressed={ariaBool(multiPass())}
                  class="px-[9px] py-[3px] rounded-full border-0 text-[0.75rem] font-[600] cursor-pointer transition-colors aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse bg-transparent text-muted hover:text-ink"
                  onClick={() => {
                    setMultiPass(true);
                    const cur = settings();
                    if (cur.width === SHADER_DEFAULT_SINGLE_PASS_DIM && cur.height === SHADER_DEFAULT_SINGLE_PASS_DIM) {
                      updateSettings({ width: SHADER_DEFAULT_MULTI_PASS_DIM, height: SHADER_DEFAULT_MULTI_PASS_DIM });
                    }
                  }}
                >
                  Multi-pass
                </button>
              </div>

              <button
                type="button"
                id="shader-lab-import-btn"
                aria-pressed={ariaBool(importOpen())}
                class={ACTION_BTN_CLS}
                onClick={() => {
                  setImportError(null);
                  setImportOpen((v) => !v);
                }}
              >
                {importOpen() ? 'Close Import' : 'Import Shader'}
              </button>

              <button
                type="button"
                class={ACTION_BTN_CLS}
                onClick={() => {
                  setActivePresetId(null);
                  setActiveSavedId(null);
                  setCommon('');
                  setPasses(createEmptyPasses());
                  setCompileRev((n) => n + 1);
                }}
              >
                Clear
              </button>
            </div>
          </div>

          {/* Import combined shader drawer */}
          <Show when={importOpen()}>
            <div class="mb-[12px] p-[12px] rounded-[10px] border border-line bg-well grid gap-[8px]">
              <div class="flex flex-wrap items-center justify-between gap-[8px]">
                <span class="text-[0.8rem] font-[600]">Import single-pass or multi-pass GLSL (`// @pass ...`)</span>
                <div class="flex items-center gap-[6px]">
                  <button
                    type="button"
                    id="shader-lab-import-apply"
                    class={`${ACTION_BTN_CLS} !bg-ink !text-ink-inverse !border-transparent`}
                    onClick={() => applyImportCombined(importText())}
                  >
                    Load into Editor
                  </button>
                </div>
              </div>
              <textarea
                id="shader-lab-import-input"
                rows="6"
                spellcheck="false"
                placeholder="Paste raw void mainImage(...) or a combined // @shadertoy / // @pass bufferA ... block"
                value={importText()}
                onInput={(e) => setImportText(e.currentTarget.value)}
                class="w-full p-[10px] rounded-[8px] border border-line bg-surface text-ink font-mono text-[0.76rem] leading-[1.4] outline-none focus:border-accent"
              />
              <Show when={importError()}>
                {(err) => <div class="text-danger text-[0.76rem] font-mono">{err()}</div>}
              </Show>
            </div>
          </Show>

          {/* Shader settings strip: Resolution, Fit, Aspect */}
          <div class="flex flex-wrap items-center gap-x-[14px] gap-y-[8px] mb-[12px] pb-[10px] border-b border-line text-[0.78rem]">
            <div class="flex flex-wrap items-center gap-[5px]">
              <span class="text-muted font-[550] mr-[2px]">Resolution</span>
              <For each={SHADER_RESOLUTION_PRESETS}>
                {(preset) => (
                  <button
                    type="button"
                    aria-pressed={ariaBool(settings().width === preset.width && settings().height === preset.height)}
                    class={PILL_BTN_CLS}
                    onClick={() => updateSettings({ width: preset.width, height: preset.height })}
                  >
                    {preset.label}
                  </button>
                )}
              </For>
              <input
                type="number"
                min={SHADER_DIM_MIN}
                max={SHADER_DIM_MAX}
                step="10"
                aria-label="Shader width in pixels"
                value={settings().width}
                onInput={(e) => {
                  const n = Number(e.currentTarget.value);
                  if (Number.isFinite(n) && n >= SHADER_DIM_MIN) updateSettings({ width: n });
                }}
                class="w-[56px] h-[26px] px-[6px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.74rem] text-center outline-none focus:border-accent"
              />
              <span class="text-muted">×</span>
              <input
                type="number"
                min={SHADER_DIM_MIN}
                max={SHADER_DIM_MAX}
                step="10"
                aria-label="Shader height in pixels"
                value={settings().height}
                onInput={(e) => {
                  const n = Number(e.currentTarget.value);
                  if (Number.isFinite(n) && n >= SHADER_DIM_MIN) updateSettings({ height: n });
                }}
                class="w-[56px] h-[26px] px-[6px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.74rem] text-center outline-none focus:border-accent"
              />
            </div>

            <div class="flex items-center gap-[5px]">
              <span class="text-muted font-[550] mr-[2px]">Apply to</span>
              <For each={(['face', 'cube'] as const satisfies readonly ShaderStickerMapping[])}>
                {(mode) => (
                  <button
                    type="button"
                    id={`shader-lab-map-${mode}`}
                    aria-pressed={ariaBool(settings().mapping === mode)}
                    class={PILL_BTN_CLS}
                    onClick={() => updateSettings({ mapping: mode })}
                  >
                    {mode === 'cube' ? 'Whole cube' : 'Per face'}
                  </button>
                )}
              </For>
            </div>

            <div class="flex items-center gap-[5px]">
              <span class="text-muted font-[550] mr-[2px]">Gravity</span>
              <button
                type="button"
                id="shader-lab-gravity-off"
                aria-pressed={ariaBool(!settings().gravity)}
                title="Lock shader orientation to the cube (iCubeGravityFrame = identity)"
                class={PILL_BTN_CLS}
                onClick={() => updateSettings({ gravity: false })}
              >
                Off
              </button>
              <button
                type="button"
                id="shader-lab-gravity-on"
                aria-pressed={ariaBool(settings().gravity)}
                title="Align shader gravity to the default starting view so water & liquids stay level when rolling"
                class={PILL_BTN_CLS}
                onClick={() => updateSettings({ gravity: true })}
              >
                On
              </button>
            </div>

            <Show when={settings().gravity}>
              <div class="flex items-center gap-[5px]">
                <span class="text-muted font-[550] mr-[2px]">Mixed pieces</span>
                <button
                  type="button"
                  id="shader-lab-mixed-fixed"
                  aria-pressed={ariaBool(!settings().gravityMixed)}
                  title="Keep scrambled pieces locked to their face's water slice while the whole cube obeys gravity"
                  class={PILL_BTN_CLS}
                  onClick={() => updateSettings({ gravityMixed: false })}
                >
                  Fixed
                </button>
                <button
                  type="button"
                  id="shader-lab-mixed-adjust"
                  aria-pressed={ariaBool(settings().gravityMixed)}
                  title="Adjust gravity per rotated/mixed piece so liquids stay level across scrambled layers (Whole cube)"
                  class={PILL_BTN_CLS}
                  onClick={() => updateSettings({ gravityMixed: true })}
                >
                  Adjust
                </button>
              </div>
              <div class="flex items-center gap-[5px]">
                <span class="text-muted font-[550] mr-[2px]">Axis tilt</span>
                <button
                  type="button"
                  id="shader-lab-gravity-tilt-0"
                  aria-pressed={ariaBool(settings().gravityTilt === 0)}
                  title="0° — vertical to the screen (flat when viewing the cube at eye level)"
                  class={PILL_BTN_CLS}
                  onClick={() => updateSettings({ gravityTilt: 0 })}
                >
                  0°
                </button>
                <button
                  type="button"
                  id="shader-lab-gravity-tilt-31"
                  aria-pressed={ariaBool(settings().gravityTilt === SHADER_GRAVITY_TILT_DEFAULT)}
                  title="31° — matches the default starting view"
                  class={PILL_BTN_CLS}
                  onClick={() => updateSettings({ gravityTilt: SHADER_GRAVITY_TILT_DEFAULT })}
                >
                  31°
                </button>
                <input
                  id="shader-lab-gravity-tilt"
                  type="number"
                  min={SHADER_GRAVITY_TILT_MIN}
                  max={SHADER_GRAVITY_TILT_MAX}
                  step="1"
                  aria-label="Gravity axis tilt in degrees"
                  title="Gravity axis pitch tilt in degrees (-90° to 90°)"
                  value={settings().gravityTilt}
                  onInput={(e) => {
                    const raw = e.currentTarget.value.trim();
                    if (!raw || raw === '-') return;
                    const n = Number(raw);
                    if (Number.isFinite(n)) updateSettings({ gravityTilt: n });
                  }}
                  onBlur={(e) => {
                    const n = Number(e.currentTarget.value);
                    const next = Number.isFinite(n)
                      ? Math.round(Math.min(SHADER_GRAVITY_TILT_MAX, Math.max(SHADER_GRAVITY_TILT_MIN, n)))
                      : SHADER_GRAVITY_TILT_DEFAULT;
                    e.currentTarget.value = String(next);
                    updateSettings({ gravityTilt: next });
                  }}
                  class="w-[56px] h-[26px] px-[6px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.74rem] text-center outline-none focus:border-accent"
                />
                <span class="text-muted">°</span>
              </div>
            </Show>

            <div class="flex items-center gap-[5px]">
              <span class="text-muted font-[550] mr-[2px]">Fit</span>
              <For each={(['sticker', 'body'] as const satisfies readonly ShaderStickerFit[])}>
                {(mode) => (
                  <button
                    type="button"
                    aria-pressed={ariaBool(settings().fit === mode)}
                    class={PILL_BTN_CLS}
                    onClick={() => updateSettings({ fit: mode })}
                  >
                    {mode === 'sticker' ? 'Sticker edge' : 'Body'}
                  </button>
                )}
              </For>
            </div>

            <div class="flex items-center gap-[5px]">
              <span class="text-muted font-[550] mr-[2px]">Aspect</span>
              <For each={(['contain', 'cover', 'stretch'] as const satisfies readonly ShaderStickerAspect[])}>
                {(mode) => (
                  <button
                    type="button"
                    aria-pressed={ariaBool(settings().aspect === mode)}
                    class={PILL_BTN_CLS}
                    onClick={() => updateSettings({ aspect: mode })}
                  >
                    {mode[0].toUpperCase() + mode.slice(1)}
                  </button>
                )}
              </For>
            </div>
          </div>

          {/* Multi-pass Tab Bar */}
          <Show when={multiPass()}>
            <div id="shader-lab-pass-tabs" class="flex flex-wrap items-center justify-between gap-[8px] mb-[10px]">
              <div class="flex flex-wrap items-center gap-[6px]" role="tablist" aria-label="Shadertoy passes">
                <For each={SHADER_ALL_PASS_IDS}>
                  {(tabId) => (
                    <button
                      type="button"
                      role="tab"
                      id={`shader-tab-${tabId}`}
                      aria-selected={ariaBool(activeTab() === tabId)}
                      class={[
                        'inline-flex items-center gap-[6px] px-[10px] py-[5px] rounded-[8px] border text-[0.78rem] font-[600] cursor-pointer transition-colors',
                        activeTab() === tabId
                          ? 'bg-ink text-ink-inverse border-transparent'
                          : 'bg-surface text-ink border-line hover:border-line-strong',
                      ].join(' ')}
                      onClick={() => setActiveTab(tabId)}
                    >
                      <span>{PASS_LABELS[tabId]}</span>
                      <Show when={passHasCode(tabId)}>
                        <span
                          class={[
                            'w-[6px] h-[6px] rounded-full',
                            activeTab() === tabId ? 'bg-sky-400' : 'bg-[#d9822b]',
                          ].join(' ')}
                        />
                      </Show>
                    </button>
                  )}
                </For>
              </div>

              <button
                type="button"
                id="shader-lab-raymold-wire"
                class={ACTION_BTN_CLS}
                title="Pre-configure iChannel0–3 for Raymold (A/B/keyboard/C -> A/B -> A/B/C -> A/B/D/C -> A/B/D/C)"
                onClick={applyRaymoldBindings}
              >
                Raymold iChannels
              </button>
            </div>
          </Show>

          {/* Per-pass iChannel0..3 selector strip */}
          <Show when={activeRenderTab()}>
            {(renderTab) => (
              <div id="shader-lab-channels" class="flex flex-wrap items-center gap-[10px] mb-[10px] px-[10px] py-[7px] rounded-[9px] border border-line bg-well text-[0.76rem]">
                <span class="font-[600] text-muted">
                  {PASS_LABELS[renderTab()]} inputs
                </span>
                <For each={[0, 1, 2, 3] as const}>
                  {(chIdx) => (
                    <label class="inline-flex items-center gap-[5px]">
                      <span class="font-mono text-muted">iChannel{chIdx}</span>
                      <select
                        id={`shader-ch-${chIdx}`}
                        value={passes()[renderTab()].channels[chIdx]}
                        onChange={(e) => setChannel(renderTab(), chIdx, e.currentTarget.value as ShaderChannelSource)}
                        class="h-[26px] px-[6px] rounded-[6px] border border-line bg-surface text-ink text-[0.75rem] font-mono outline-none focus:border-accent"
                      >
                        <For each={CHANNEL_OPTIONS}>
                          {(opt) => <option value={opt.value}>{opt.label}</option>}
                        </For>
                      </select>
                    </label>
                  )}
                </For>
              </div>
            )}
          </Show>

          {/* GLSL Code Editor */}
          <div class="grid gap-[6px]">
            <div class="flex items-center justify-between text-[0.75rem] text-muted">
              <span class="font-[600] uppercase tracking-[0.04em]">
                {multiPass() ? `${PASS_LABELS[activeTab()]} GLSL` : 'Fragment Shader (Shadertoy GLSL)'}
              </span>
              <span class="font-mono">
                {activePassCode().split('\n').length} lines · {activePassCode().length.toLocaleString()} chars
              </span>
            </div>
            <textarea
              id="shader-lab-editor"
              rows="14"
              spellcheck="false"
              value={activePassCode()}
              placeholder={
                multiPass() && activeTab() === 'common'
                  ? '// Shared constants, SDFs, and helper functions prepended to every pass...'
                  : 'void mainImage(out vec4 fragColor, in vec2 fragCoord) {\n  vec2 uv = fragCoord / iResolution.xy;\n  fragColor = vec4(uv, 0.5 + 0.5 * sin(iTime), 1.0);\n}'
              }
              onInput={(e) => setActivePassCode(e.currentTarget.value)}
              class="w-full min-h-[260px] p-[12px] rounded-[10px] border border-line bg-well text-ink font-mono text-[0.78rem] leading-[1.45] outline-none resize-y focus:border-accent"
            />
          </div>
        </section>

        {/* Preview + Output 2-column grid */}
        <section class="grid grid-cols-1 lg:grid-cols-2 gap-[16px] items-start">
          {/* Live Interactive WebGL2 Preview */}
          <div class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] grid gap-[10px] min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-[8px]">
              <div class="flex items-center gap-[8px]">
                <span class="text-[0.8rem] font-[700] tracking-[0.04em] uppercase text-muted">Live Preview</span>
                <span class="font-mono text-[0.75rem] text-muted">
                  {settings().width}×{settings().height} · frame {frameCount()}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-[6px]">
                <label class="inline-flex items-center gap-[5px] text-[0.76rem] text-muted cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoCompile()}
                    onChange={(e) => setAutoCompile(e.currentTarget.checked)}
                  />
                  Auto-compile
                </label>
                <button
                  type="button"
                  id="shader-lab-run"
                  class={ACTION_BTN_CLS}
                  onClick={() => {
                    setCompiledSource(combinedOutput());
                    setCompileRev((n) => n + 1);
                  }}
                >
                  Run / Reset
                </button>
                <button
                  type="button"
                  id="shader-lab-pause"
                  class={ACTION_BTN_CLS}
                  onClick={() => setPaused((v) => !v)}
                >
                  {paused() ? 'Play' : 'Pause'}
                </button>
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-[8px] text-[0.76rem]">
              <div class="flex items-center gap-[5px]">
                <span class="text-muted">Ghost cuts</span>
                <For each={(['off', 'lines', 'mask'] as const)}>
                  {(mode) => (
                    <button
                      type="button"
                      aria-pressed={ariaBool(ghostOverlay() === mode)}
                      class={PILL_BTN_CLS}
                      onClick={() => setGhostOverlay(mode)}
                    >
                      {mode[0].toUpperCase() + mode.slice(1)}
                    </button>
                  )}
                </For>
              </div>

              <div class="flex items-center gap-[5px]">
                <For each={([1, 1.5, 2] as const)}>
                  {(scale) => (
                    <button
                      type="button"
                      aria-pressed={ariaBool(previewScale() === scale)}
                      class={PILL_BTN_CLS}
                      onClick={() => setPreviewScale(scale)}
                    >
                      {scale}×
                    </button>
                  )}
                </For>
              </div>
            </div>

            {/* Interactive Sticker Preview Box */}
            <div class="grid place-items-center p-[14px] rounded-[10px] border border-line bg-[repeating-conic-gradient(var(--chk-a)_0_25%,var(--chk-b)_0_50%)] bg-[length:16px_16px] overflow-auto">
              <div
                ref={(el) => { previewStageEl = el; }}
                id="shader-lab-stage"
                tabindex="0"
                role="application"
                aria-label="Interactive shader sticker preview (click to focus keyboard and mouse)"
                onPointerDown={onStagePointerDown}
                onPointerMove={onStagePointerMove}
                onPointerUp={onStagePointerUp}
                onPointerCancel={onStagePointerUp}
                onKeyDown={onStageKeyDown}
                onKeyUp={onStageKeyUp}
                onFocus={() => setPreviewFocused(true)}
                onBlur={() => {
                  setPreviewFocused(false);
                  runner?.releaseAllKeys();
                }}
                style={{ width: `${stagePx()}px`, height: `${stagePx()}px` }}
                class={[
                  'relative overflow-hidden rounded-[8px] bg-[#16181f] shadow-[0_8px_24px_rgba(0,0,0,0.35)] outline-none cursor-crosshair select-none',
                  previewFocused() ? 'ring-2 ring-sky-400/80' : 'ring-1 ring-white/10',
                ].join(' ')}
              >
                <Show when={ghostOverlay() !== 'off'}>
                  <svg
                    viewBox={ghostViewBox()}
                    class="absolute inset-0 w-full h-full pointer-events-none"
                    aria-hidden="true"
                  >
                    <Show when={ghostOverlay() === 'mask'}>
                      <path d={GHOST_MASK_PATH} fill="#14161b" fill-opacity="0.92" fill-rule="evenodd" />
                    </Show>
                    <For each={GHOST_POLYS}>
                      {(poly) => (
                        <polygon
                          points={poly.points}
                          fill="none"
                          stroke={ghostOverlay() === 'lines' ? '#f59e0b' : 'rgba(255,255,255,0.2)'}
                          stroke-width={ghostOverlay() === 'lines' ? '1.6' : '0.8'}
                          stroke-dasharray={ghostOverlay() === 'lines' ? '5 3' : undefined}
                        />
                      )}
                    </For>
                  </svg>
                </Show>
              </div>
            </div>

            <Show when={runnerStatus() && !runnerStatus()!.ok}>
              <pre
                id="shader-lab-error"
                class="m-0 p-[10px] rounded-[8px] border border-danger-line bg-well text-danger font-mono text-[0.74rem] leading-[1.4] whitespace-pre-wrap break-words max-h-[180px] overflow-auto"
              >
                {runnerStatus()?.errors.map((e) => `[${PASS_LABELS[e.pass]}] ${e.message}`).join('\n\n') || 'Shader compile error'}
              </pre>
            </Show>

            <p class="m-0 text-[0.75rem] text-muted">
              Click inside the preview to send <code class="font-mono">iMouse</code> + <code class="font-mono">Keyboard</code> input.
              {parsedCombined().usesInteraction
                ? ' On the live 3D cube, tap any sticker to focus this shader and click outside to exit.'
                : ' Pure visual shader — never intercepts cube clicks or keys.'}
            </p>

            <CubeStateSimulator
              mode="glsl"
              controller={mockCube}
              statusNote={
                runnerStatus()?.usesCubeFace
                  ? '3D 6-face + iCube* active'
                  : runnerStatus()?.usesCubeUniforms
                    ? 'iCube* active'
                    : 'iCube* unused (0 cost)'
              }
              onChange={() => {
                if (paused() && runner) runner.renderFrame(1 / 60);
              }}
            />
          </div>

          {/* Combined Output + Share + Save to Collection */}
          <div class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] grid gap-[10px] min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-[8px]">
              <span class="text-[0.8rem] font-[700] tracking-[0.04em] uppercase text-muted">
                Combined Output (Paste into Stickers)
              </span>
              <div class="flex flex-wrap items-center gap-[6px]">
                <button
                  type="button"
                  id="shader-lab-copy-out"
                  class={`${ACTION_BTN_CLS} !bg-ink !text-ink-inverse !border-transparent`}
                  onClick={() => void copyText('out', combinedOutput())}
                >
                  {copiedId() === 'out' ? 'Copied!' : 'Copy Shader'}
                </button>
                <button
                  type="button"
                  id="shader-lab-copy-share"
                  class={ACTION_BTN_CLS}
                  onClick={() => void copyShareLink()}
                >
                  {copiedId() === 'share' ? 'Link Copied!' : 'Copy Share Link'}
                </button>
                <button
                  type="button"
                  id="shader-lab-copy-console"
                  class={ACTION_BTN_CLS}
                  onClick={() => void copyConsoleCmd()}
                >
                  {copiedId() === 'console' ? 'Copied!' : 'cube.color()'}
                </button>
              </div>
            </div>

            <textarea
              id="shader-lab-output"
              readonly
              rows="12"
              value={combinedOutput()}
              class="w-full p-[10px] rounded-[10px] border border-line bg-well text-ink font-mono text-[0.74rem] leading-[1.4] outline-none resize-y"
            />

            <div class="flex flex-wrap items-center justify-between gap-[6px] text-[0.74rem] text-muted">
              <span>
                {parsedCombined().multiPass ? 'Multi-pass' : 'Single-pass'} · {combinedOutput().length.toLocaleString()} chars · Zero XSS (auto-runs on share links)
              </span>
              <span>
                {parsedCombined().usesMouse ? 'iMouse ✓ ' : ''}
                {parsedCombined().usesKeyboard ? 'Keyboard ✓' : ''}
              </span>
            </div>
          </div>
        </section>

        {/* Localhost Shader Collection */}
        <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] grid gap-[10px] min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-[10px]">
            <div class="flex items-center gap-[8px]">
              <h2 class="m-0 text-[0.86rem] font-[700] uppercase tracking-[0.04em] text-muted">
                Saved Collection (localhost)
              </h2>
              <span class="text-[0.76rem] text-muted font-mono">{collection().length} saved</span>
            </div>

            <div class="flex flex-wrap items-center gap-[6px]">
              <input
                id="shader-lab-save-name"
                type="text"
                placeholder="Shader name..."
                value={collectionName()}
                onInput={(e) => setCollectionName(e.currentTarget.value)}
                class="h-[30px] px-[10px] rounded-[8px] border border-line bg-well text-ink text-[0.78rem] outline-none focus:border-accent"
              />
              <button
                type="button"
                id="shader-lab-save-btn"
                class={`${ACTION_BTN_CLS} !bg-ink !text-ink-inverse !border-transparent`}
                onClick={() => saveToCollection(false)}
              >
                {activeSavedId() ? 'Update' : 'Save'}
              </button>
              <Show when={activeSavedId()}>
                <button
                  type="button"
                  class={ACTION_BTN_CLS}
                  onClick={() => saveToCollection(true)}
                >
                  Save Copy
                </button>
              </Show>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-[8px] pb-[8px] border-b border-line text-[0.76rem]">
            <div class="flex items-center gap-[5px]">
              <span class="text-muted">Filter</span>
              <For each={([
                ['all', 'All'],
                ['single', 'Single-pass'],
                ['multi', 'Multi-pass'],
              ] as const)}>
                {([val, label]) => (
                  <button
                    type="button"
                    id={`shader-filter-${val}`}
                    aria-pressed={ariaBool(collectionFilter() === val)}
                    class={PILL_BTN_CLS}
                    onClick={() => setCollectionFilter(val)}
                  >
                    {label}
                  </button>
                )}
              </For>
            </div>

            <div class="flex items-center gap-[5px]">
              <span class="text-muted">Sort</span>
              <For each={([
                ['newest', 'Newest'],
                ['oldest', 'Oldest'],
                ['name', 'Name'],
              ] as const)}>
                {([val, label]) => (
                  <button
                    type="button"
                    id={`shader-sort-${val}`}
                    aria-pressed={ariaBool(collectionSort() === val)}
                    class={PILL_BTN_CLS}
                    onClick={() => setCollectionSort(val)}
                  >
                    {label}
                  </button>
                )}
              </For>
            </div>
          </div>

          <Show
            when={filteredCollection().length > 0}
            fallback={
              <p class="m-0 py-[10px] text-center text-[0.78rem] text-muted">
                No shaders in this view yet. Enter a name above and click Save.
              </p>
            }
          >
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-[10px]">
              <For each={filteredCollection()}>
                {(item) => (
                  <div
                    class={[
                      'p-[10px] rounded-[10px] border bg-well grid gap-[6px]',
                      activeSavedId() === item.id ? 'border-accent' : 'border-line',
                    ].join(' ')}
                  >
                    <div class="flex items-center justify-between gap-[6px]">
                      <span class="font-[600] text-[0.82rem] truncate">{item.name}</span>
                      <span class="px-[6px] py-[1px] rounded-full border border-line bg-surface text-[0.68rem] font-mono text-muted">
                        {item.multiPass ? 'Multi' : 'Single'}
                      </span>
                    </div>
                    <div class="text-[0.72rem] text-muted font-mono">
                      {item.settings.width}×{item.settings.height} · {item.settings.fit}
                    </div>
                    <div class="flex items-center gap-[6px] pt-[2px]">
                      <button
                        type="button"
                        class={`${ACTION_BTN_CLS} flex-1`}
                        onClick={() => loadFromCollection(item)}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        class={ACTION_BTN_CLS}
                        onClick={() => deleteFromCollection(item.id)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </section>
      </main>
    </div>
  );
};
