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
import { A380_BUFFER_A, A380_COMMON, A380_IMAGE } from './a380-shader';
import {
  A380_OCEAN_BUFFER_A,
  A380_OCEAN_BUFFER_B,
  A380_OCEAN_BUFFER_C,
  A380_OCEAN_COMMON,
  A380_OCEAN_IMAGE,
} from './a380-ocean-shader';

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
    id: 'ocean',
    name: 'Ocean (API)',
    multiPass: false,
    common: '',
    settings: { mapping: 'cube', gravity: true, gravityMixed: true },
    passes: {
      ...createEmptyPasses(),
      image: {
        channels: EMPTY_CHANNELS,
        code: `// Ocean: whole-cube isometric cutaway diorama.
// A block of ocean on a cream studio backdrop: a rolling Seascape sea with a glassy rounded rim,
// a clear water body with light shafts, pale caustic sand with dark rocks on the left, and
// layered sediment strata underneath.
//
// The wave surface is "Seascape" by Alexander Alekseev aka TDM, 2014
// (https://www.shadertoy.com/view/Ms2SD1), as commented by bteitler and recoloured by
// CaliCoastReplay, 2016. License: Creative Commons Attribution-NonCommercial-ShareAlike 3.0
// Unported.

const float WATER_BASE = 0.25;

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

// ---- Ocean surface: Seascape's height field ----
// The block looks onto a patch of Seascape's endless sea SEA_SCALE units across per block unit;
// heights shrink by the same factor, so the waves keep their shape.

const float SEA_SCALE  = 12.0;              // Seascape units per block unit
const vec2  SEA_ORIGIN = vec2(3.0, 11.0);   // which patch of the sea fills the block
const float SEA_MID    = 0.15;              // Seascape height that sits at WATER_BASE

const int   SEA_ITER_GEOMETRY = 2;
const int   SEA_ITER_FRAGMENT = 5;
const float SEA_HEIGHT = 0.5;
const float SEA_CHOPPY = 3.0;
const float SEA_SPEED  = 1.9;
const float SEA_FREQ   = 0.24;
const vec3  SEA_BASE   = vec3(0.11, 0.19, 0.22);
const vec3  SEA_WATER_COLOR = vec3(0.55, 0.9, 0.7);
const mat2  SEA_OCTAVE_M = mat2(1.7, 1.2, -1.2, 1.4);
// Seascape's sun sits ahead of its camera, low over the sea, so light comes through the crests.
// From the block's default view that is over the back corner. It lights the sand and casts the
// caustics and rays too.
const vec3  SEA_LIGHT = vec3(-0.566, 1.0, -0.566);

float seaHash(vec2 p) {
  float h = dot(p, vec2(127.1, 311.7));
  return fract(sin(h) * 83758.5453123);
}

float seaNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return -1.0 + 2.0 * mix(
    mix(seaHash(i), seaHash(i + vec2(1.0, 0.0)), u.x),
    mix(seaHash(i + vec2(0.0, 1.0)), seaHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// One octave: a noise-warped grid of pointy crests and rounded troughs.
float seaOctave(vec2 uv, float choppy) {
  uv += seaNoise(uv);
  vec2 wv = 1.0 - abs(sin(uv));
  vec2 swv = abs(cos(uv));
  wv = mix(wv, swv, wv);
  return pow(1.0 - pow(wv.x * wv.y, 0.65), choppy);
}

// Seascape's height at sea-space uv: coarse for the geometry (map) ...
float seaHeight(vec2 uv, float t) {
  float freq = SEA_FREQ;
  float amp = SEA_HEIGHT;
  float choppy = SEA_CHOPPY;
  uv.x *= 0.75;
  float h = 0.0;
  for (int i = 0; i < SEA_ITER_GEOMETRY; i++) {
    h += seaOctave((uv + t * SEA_SPEED) * freq, choppy) * amp;
    uv *= SEA_OCTAVE_M;
    freq *= 1.9;
    amp *= 0.22;
    choppy = mix(choppy, 1.0, 0.2);
  }
  return h;
}

// ... and detailed, two crossing wave trains per octave, for the normals (map_detailed).
float seaHeightDetailed(vec2 uv, float t) {
  float freq = SEA_FREQ;
  float amp = SEA_HEIGHT;
  float choppy = SEA_CHOPPY;
  uv.x *= 0.75;
  float h = 0.0;
  for (int i = 0; i < SEA_ITER_FRAGMENT; i++) {
    float d = seaOctave((uv + t * SEA_SPEED) * freq, choppy);
    d += seaOctave((uv - t * SEA_SPEED) * freq, choppy);
    h += d * amp;
    uv *= SEA_OCTAVE_M / 1.2;
    freq *= 1.9;
    amp *= 0.22;
    choppy = mix(choppy, 1.0, 0.2);
  }
  return h;
}

vec2 seaUV(vec2 xz) {
  return xz * SEA_SCALE + SEA_ORIGIN;
}

// Water surface height in the gravity frame; the cube's spin and strain (chop) swell the waves.
float waterHeight(vec2 p, float t, float chop) {
  return WATER_BASE + (seaHeight(seaUV(p), t) - SEA_MID) * (1.0 + chop) / SEA_SCALE;
}

// How far the surface can reach above or below WATER_BASE.
float waterMaxAmp(float chop) {
  return (SEA_HEIGHT * 1.22 - SEA_MID + 0.03) * (1.0 + chop) / SEA_SCALE;
}

// Surface normal from the detailed height field (Seascape's getNormal); eps is in sea units,
// about a pixel across.
vec3 waterNormal(vec2 p, float t, float chop, float eps) {
  vec2 uv = seaUV(p);
  float h0 = seaHeightDetailed(uv, t);
  float hx = seaHeightDetailed(uv + vec2(eps, 0.0), t);
  float hz = seaHeightDetailed(uv + vec2(0.0, eps), t);
  return normalize(vec3((h0 - hx) * (1.0 + chop), eps, (h0 - hz) * (1.0 + chop)));
}

// ---- Caustics and light rays: the sun refracted by the same waves ----
// Each wave bends the sunlight under it like a lens: a crest gathers the rays below it into
// bright lines, a trough spreads them. For a point under water, find where its sun ray came in
// through the surface, then how strongly the waves there focus neighbouring rays at that depth:
// the light is 1 / det(I + c * Hessian(h)), c being how far a unit of slope moves a ray by then.

const float WATER_IOR = 1.33;
// Lensing strength (1 = the physical small-slope value; less keeps the lines from folding into noise).
const float CAUSTIC_FOCUS = 0.15;
const float CAUSTIC_GAIN = 0.9;    // brightness of the caustic lines on the sand
const float CAUSTIC_DIM = 0.35;    // how much the sunlight between the lines dims
const int   SHAFT_ITERS = 2;       // the rays come from the bigger waves only, so they stay broad
const float SHAFT_STEP = 1.0;      // ...and are smoothed over this many sea units
const float SHAFT_DEPTH = 0.6;     // depth (block units) whose focusing shapes the shafts
const float SHAFT_FOCUS = 1.4;
const float SHAFT_GAIN = 0.4;

// The sunlight's direction once inside the water (travelling down).
vec3 sunInWater() {
  return refract(-normalize(SEA_LIGHT), vec3(0.0, 1.0, 0.0), 1.0 / WATER_IOR);
}

// Seascape's detailed height with only its first few octaves: the waves that make the caustics.
float seaHeightCaustic(vec2 uv, float t, int iters) {
  float freq = SEA_FREQ;
  float amp = SEA_HEIGHT;
  float choppy = SEA_CHOPPY;
  uv.x *= 0.75;
  float h = 0.0;
  for (int i = 0; i < 4; i++) {
    if (i >= iters) break;
    float d = seaOctave((uv + t * SEA_SPEED) * freq, choppy);
    d += seaOctave((uv - t * SEA_SPEED) * freq, choppy);
    h += d * amp;
    uv *= SEA_OCTAVE_M / 1.2;
    freq *= 1.9;
    amp *= 0.22;
    choppy = mix(choppy, 1.0, 0.2);
  }
  return h;
}

// How much the waves around sea-space uv gather light that has travelled c (sea units, times
// the bend per unit of slope) below them: 1 for flat water, above 1 in the bright lines.
float causticFocus(vec2 uv, float c, float t, int iters, float e) {
  float h0  = seaHeightCaustic(uv, t, iters);
  float hx1 = seaHeightCaustic(uv + vec2(e, 0.0), t, iters);
  float hx0 = seaHeightCaustic(uv - vec2(e, 0.0), t, iters);
  float hz1 = seaHeightCaustic(uv + vec2(0.0, e), t, iters);
  float hz0 = seaHeightCaustic(uv - vec2(0.0, e), t, iters);
  float hxz = seaHeightCaustic(uv + vec2(e, e), t, iters);
  float ie2 = 1.0 / (e * e);
  float dxx = (hx1 - 2.0 * h0 + hx0) * ie2;
  float dzz = (hz1 - 2.0 * h0 + hz0) * ie2;
  float dxz = (hxz - hx1 - hz1 + h0) * ie2;
  float det = (1.0 + c * dxx) * (1.0 + c * dzz) - c * c * dxz * dxz;
  return 1.0 / sqrt(det * det + 0.02);
}

// Cheaper, for the shafts: the four-neighbour Laplacian only (no twist term).
float causticFocusLite(vec2 uv, float c, float t, int iters, float e) {
  float h0 = seaHeightCaustic(uv, t, iters);
  float dxx = seaHeightCaustic(uv + vec2(e, 0.0), t, iters) + seaHeightCaustic(uv - vec2(e, 0.0), t, iters) - 2.0 * h0;
  float dzz = seaHeightCaustic(uv + vec2(0.0, e), t, iters) + seaHeightCaustic(uv - vec2(0.0, e), t, iters) - 2.0 * h0;
  float det = (1.0 + c * dxx / (e * e)) * (1.0 + c * dzz / (e * e));
  return 1.0 / sqrt(det * det + 0.02);
}

// Where the sun ray reaching p (gravity frame) came in through the surface, and how far it then
// travelled through the water, in block units.
vec2 sunEntry(vec3 p, out float path) {
  vec3 lw = sunInWater();
  path = max(WATER_BASE - p.y, 0.0) / -lw.y;
  return p.xz - lw.xz * path;
}

// Sunlight reaching p relative to flat water: 1 on average, above 1 in the bright caustic lines,
// below between them. iters picks how fine the waves that cast it are; e is the finite-difference
// step in sea units.
float causticLight(vec3 p, float t, float chop, int iters, float e, float focus) {
  float path;
  vec2 xz = sunEntry(p, path);
  // a slope s tilts a ray by about s * (1 - 1/IOR); over the path (in sea units) that moves it
  float c = path * SEA_SCALE * (1.0 - 1.0 / WATER_IOR) * (1.0 + chop) * focus;
  return causticFocus(seaUV(xz), c, t, iters, e);
}

// Light shafts: sheets of light the bigger waves gather, running straight down the refracted sun
// ray from where it came in, sampled through the water along the view ray.
vec3 lightShafts(vec3 roG, vec3 rdG, float tLen, float t, float chop, float jitter) {
  float acc = 0.0;
  float span = min(tLen, 2.6);
  float stepLen = span / 8.0;
  float c = SHAFT_DEPTH * SEA_SCALE * (1.0 - 1.0 / WATER_IOR) * (1.0 + chop) * SHAFT_FOCUS;
  for (int i = 0; i < 8; i++) {
    vec3 p = roG + rdG * ((float(i) + jitter) * stepLen);
    float depth = WATER_BASE - p.y;
    if (depth < 0.0) continue;
    float path;
    vec2 xz = sunEntry(p, path);
    float beam = smoothstep(1.0, 2.2, causticFocusLite(seaUV(xz), c, t, SHAFT_ITERS, SHAFT_STEP));
    acc += beam * exp(-depth * 1.5) * smoothstep(0.0, 0.18, depth) * stepLen;
  }
  return vec3(0.20, 0.60, 0.70) * acc * SHAFT_GAIN;
}

// ---- Seabed ----

// Smooth seabed: deep on the left, rising onto a shelf in the back-right quadrant.
float terrainBase(vec2 xz) {
  // left-face profile (deep at the left corner) plus right-face profile (low plain, then an
  // S-curve up onto the shelf), and a gentle mound on the shelf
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

// Distance between the nearest two animated Voronoi cell borders (cracks in the rock strata).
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

float sdEllipsoid(vec3 p, vec3 r) {
  float k0 = length(p / r);
  float k1 = length(p / (r * r));
  return k0 * (k0 - 1.0) / max(k1, 1e-4);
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
  float maxAmp = waterMaxAmp(chop);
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

  float tRock = traceRocks(roG, rdG, bestT);
  if (tRock > 0.0 && tRock < bestT) {
    bestT = tRock;
    hitKind = 2;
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
    // sunlight through the waves above: bright caustic lines, dimmer between them
    float light = causticLight(hp, t, chop, 3, 0.12, CAUSTIC_FOCUS);
    float diff = clamp(dot(pn, sunDir) * 0.6 + 0.4, 0.0, 1.0);
    hitCol = albedo * (0.34 + 0.62 * diff * mix(1.0, min(light, 1.6), CAUSTIC_DIM));
    float lines = 1.0 - exp(-max(light - 1.0, 0.0) * 0.8);
    hitCol += vec3(0.95, 0.97, 0.92) * lines * (1.0 - peb * 0.7) * mix(0.42, 0.26, faceLit) * CAUSTIC_GAIN;
  } else if (hitKind == 2) {
    vec3 hp = roG + rdG * bestT;
    vec3 rn = rocksNormal(hp);
    float diff = max(dot(rn, sunDir), 0.0);
    float rockN = fbm2(hp.xz * 20.0 + hp.y * 12.0);
    vec3 albedo = mix(vec3(0.06, 0.08, 0.09), vec3(0.24, 0.29, 0.30), rockN);
    hitCol = albedo * (0.30 + 1.10 * diff) + albedo * vec3(0.4, 0.7, 0.7) * max(rn.y, 0.0) * 0.35;
    hitCol += vec3(0.45, 0.70, 0.70) * max(causticLight(hp, t, chop, 3, 0.12, CAUSTIC_FOCUS) - 1.0, 0.0) * 0.12 * max(rn.y, 0.0);
  } else if (hitUnderside) {
    // Total internal reflection: the underside mirrors the dark water, crests catch a little light
    vec3 sp = roG + rdG * bestT;
    vec3 wn = waterNormal(sp.xz, t, chop, 0.05);
    float glint = pow(clamp(1.0 - abs(dot(wn, rdG)), 0.0, 1.0), 3.0);
    hitCol = scatter * 0.70 + vec3(0.10, 0.20, 0.26) * glint;
  }

  vec3 absorb = mix(vec3(3.0, 1.90, 1.60), vec3(0.72, 0.44, 0.40), faceLit);
  vec3 trans = exp(-absorb * bestT * (0.40 + 0.90 * bestT));
  vec3 col = mix(scatter, hitCol, trans);
  col += lightShafts(roG, rdG, bestT, t, chop, 0.5) * shaftAmt;
  return col;
}

// ---- Ocean surface seen from above: Seascape's sea colour and CaliCoastReplay's day grade ----

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

vec3 seaSkyColor(vec3 e) {
  e.y = max(e.y, 0.0);
  return vec3(pow(1.0 - e.y, 2.0), 1.0 - e.y, 0.6 + (1.0 - e.y) * 0.4);
}

float seaDiffuse(vec3 n, vec3 l, float p) {
  return pow(dot(n, l) * 0.4 + 0.6, p);
}

float seaSpecular(vec3 n, vec3 l, vec3 e, float s) {
  float nrm = (s + 8.0) / (3.1415 * 8.0);
  return pow(max(dot(reflect(e, n), l), 0.0), s) * nrm;
}

// The camera distance whose darkening and grade the whole block gets (Seascape varies it per pixel).
const float SEA_VIEW_DIST = 9.0;

vec3 shadeOceanSurface(vec3 hitPosC, vec3 rdC, mat3 G, float t, float chop, float pxScale) {
  vec3 hitPosG = G * hitPosC;
  vec3 rdG = G * rdC;
  // Seascape widens its normal step with distance; a few pixels keeps the glitter from aliasing
  vec3 n = waterNormal(hitPosG.xz, t, chop, max(pxScale * SEA_SCALE * 3.0, 0.02));

  // Rounded glassy lip: the surface curls down into the cut faces
  vec3 ah = abs(hitPosC);
  float edgeD = 1.0 - max(ah.x, ah.z);
  float lip = 1.0 - smoothstep(0.0, 0.022, edgeD);
  if (lip > 0.0) {
    vec3 outward = G * (ah.x > ah.z ? vec3(sign(hitPosC.x), 0.0, 0.0) : vec3(0.0, 0.0, sign(hitPosC.z)));
    n = normalize(mix(n, normalize(n + outward * 1.6), lip));
  }

  // Seascape's getSeaColor: sky reflection by fresnel over the sunlit water, lighter on the crests
  vec3 light = normalize(SEA_LIGHT);
  float fresnel = pow(1.0 - max(dot(n, -rdG), 0.0), 3.0) * 0.45;
  vec3 reflected = seaSkyColor(reflect(rdG, n)) * 0.99;
  vec3 refracted = SEA_BASE + seaDiffuse(n, light, 80.0) * SEA_WATER_COLOR * 0.27;
  vec3 col = mix(refracted, reflected, fresnel);
  float seaY = (hitPosG.y - WATER_BASE) * SEA_SCALE + SEA_MID;
  float atten = max(1.0 - SEA_VIEW_DIST * SEA_VIEW_DIST * 0.001, 0.0);
  col += SEA_WATER_COLOR * (seaY - SEA_HEIGHT) * 0.15 * atten;
  col += vec3(seaSpecular(n, light, rdG, 90.0)) * 0.5;

  // CaliCoastReplay's day grade: distance falloff, brightened back up, a sheen on the highs,
  // then contrast, saturation and a slight hue shift
  col = max(col, 0.0) / sqrt(sqrt(SEA_VIEW_DIST));
  col *= sqrt(sqrt(col)) * 4.0;
  vec3 hsv = rgb2hsv(col);
  if (hsv.z > 0.75) hsv.z -= (0.9 - hsv.z) * 1.3;
  col = pow(max(hsv2rgb(hsv), 0.0), vec3(0.75));
  hsv = rgb2hsv(col);
  hsv.y += 0.131;
  hsv.z *= sqrt(hsv.z) * 1.1;
  hsv.z *= 0.9;
  hsv.x -= hsv.z / 10.0;
  hsv.x += 0.02 + hsv.z / 50.0;
  hsv.z *= 1.01;
  hsv.y += 0.07;
  col = clamp(hsv2rgb(hsv), 0.0, 1.0);

  // Bright rim line right on the lip
  col = mix(col, vec3(0.74, 0.86, 0.94), (1.0 - smoothstep(0.0, 0.006, edgeD)) * 0.55);
  return col;
}

// ---- Air above the water: open backdrop and the sea surface ----

vec3 shadeOpenAir(
  vec3 entryPosC,
  vec3 rdC,
  mat3 G,
  float t,
  float chop,
  float pxScale,
  vec3 openSkyCol
) {
  float tBox = rayBoxExit(entryPosC, rdC);
  vec3 entryPosG = G * entryPosC;
  vec3 rdG = G * rdC;

  float maxAmp = waterMaxAmp(chop);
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
    vec3 surfCol = shadeOceanSurface(hitPosC, rdC, G, t, chop, pxScale);
    sceneCol = mix(openSkyCol, surfCol, waterCov);
  }

  return sceneCol;
}

// ---- Whole-cube cutaway: open air above, sea surface, water body, seabed strata ----

vec3 shadeOceanCube(vec3 posC, vec3 nFaceC, vec3 rdC, float t, vec3 openSkyCol) {
  float pxScale = clamp(length(fwidth(posC)), 0.002, 0.025);

  float spinChop = clamp(iCubeVel.w * 0.10, 0.0, 0.9);
  float strain = iCubeStrain;
  float broken = iCubeState.z;
  float repairing = iCubeState.w;
  float chop = clamp(spinChop + strain * 1.0 + broken * 0.45, 0.0, 1.5);

  vec3 sunDir = normalize(SEA_LIGHT);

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
    airCol = shadeOpenAir(posC, rdC, G, t, chop, pxScale, openSkyCol);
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
    vec3 col = shadeOceanCube(pos, iCubeFaceNormal, rd, iTime, openSky);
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
    col = shadeOceanCube(hitPos, nFace, rd, iTime, bg);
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
  {
    // Source and controls in ./a380-shader.ts. Space: gear, click: night lights, arrows: roll / pitch.
    id: 'a380',
    name: 'a380',
    multiPass: true,
    common: A380_COMMON,
    settings: { mapping: 'cube', gravity: true, gravityMixed: false, gravityTilt: -10, width: 720, height: 720 },
    passes: {
      ...createEmptyPasses(),
      bufferA: { code: A380_BUFFER_A, channels: ['A', 'keyboard', 'none', 'none'] },
      image: { code: A380_IMAGE, channels: ['A', 'none', 'none', 'none'] },
    },
  },
  {
    // Source and controls in ./a380-ocean-shader.ts: the a380 over a vast sea in the Ocean cutaway cube.
    // Arrows fly it (in the water a held pitch key runs the engines: dive or take off), Space: gear, click: night.
    id: 'a380-ocean',
    name: 'a380 ocean',
    multiPass: true,
    common: A380_OCEAN_COMMON,
    // 448: the live cube shades three whole faces at this size, and this scene fills every pixel of them.
    // At 512 about one frame in eight misses 120 fps over the clouds; at 720 it runs at 60.
    settings: { mapping: 'cube', gravity: true, gravityMixed: true, width: 448, height: 448 },
    passes: {
      ...createEmptyPasses(),
      bufferA: { code: A380_OCEAN_BUFFER_A, channels: ['A', 'keyboard', 'noise', 'none'] },
      bufferB: { code: A380_OCEAN_BUFFER_B, channels: ['B', 'A', 'noise', 'none'] },
      bufferC: { code: A380_OCEAN_BUFFER_C, channels: ['A', 'noise', 'none', 'none'] },
      image: { code: A380_OCEAN_IMAGE, channels: ['A', 'B', 'noise', 'C'] },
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
  const [viewSpin, setViewSpin] = createSignal(0);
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

            <label class="flex items-center gap-[8px] text-[0.76rem]">
              <span class="text-muted shrink-0">Rotate view</span>
              <input
                id="shader-lab-view-spin"
                type="range"
                min="-180"
                max="180"
                step="1"
                value={viewSpin()}
                class="flex-1 min-w-0"
                title="Spin the simulated cube about its vertical axis, as dragging spins the live cube (double-click to reset)"
                onInput={(e) => setViewSpin(Number(e.currentTarget.value))}
                onDblClick={() => setViewSpin(0)}
              />
              <span class="font-mono w-[3.4em] text-right">{viewSpin()}°</span>
            </label>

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
              spinDeg={viewSpin()}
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
