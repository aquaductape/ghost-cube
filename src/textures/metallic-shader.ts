// Lightweight WebGL2 surface post-process pass for Chrome HTML-in-Canvas.
// Supports two physically distinct material pipelines sharing one WebGL2 context:
// 1. Metallic (electroplated chrome): monotonic hue-safe polish, subtle cube-locked
//    liquid-mirror undulation, groove-adjacent bevel catch-lights, HDR bloom, 4-point glints.
// 2. Non-metallic (glossy ABS plastic + satin-gloss die-cut vinyl stickers):
//    pure-white dielectric Fresnel clearcoat sheen, crisp glossy ABS rim highlights,
//    tactile seam/crevice contact depth, dark/light studio awareness, logo & pattern safety.

import { cross, normalize } from '../math';
import type { Mat3, Vec3 } from '../math';
import { CAMERA, LIGHT } from '../renderer';
import type { ShadowScene } from '../renderer';

const SHADOW_MAP_SIZE = 1024;
const LIGHT_Z: Vec3 = LIGHT;
const LIGHT_X: Vec3 = normalize(cross([0, 1, 0], LIGHT_Z));
const LIGHT_Y: Vec3 = cross(LIGHT_Z, LIGHT_X);

const SHADOW_DEPTH_VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNorm;
layout(location = 2) in float aPiece;

uniform sampler2D uXform;
uniform vec3 uLightX;
uniform vec3 uLightY;
uniform vec3 uLightZ;
uniform vec3 uCenter;
uniform float uInvRadius;

void main() {
  int p = int(aPiece + 0.5);
  vec4 r0 = texelFetch(uXform, ivec2(0, p), 0);
  vec4 r1 = texelFetch(uXform, ivec2(1, p), 0);
  vec4 r2 = texelFetch(uXform, ivec2(2, p), 0);
  float solid = texelFetch(uXform, ivec2(3, p), 0).x;
  if (solid < 0.35) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 wp = vec3(
    dot(r0.xyz, aPos) + r0.w,
    dot(r1.xyz, aPos) + r1.w,
    dot(r2.xyz, aPos) + r2.w
  );
  vec3 d = wp - uCenter;
  gl_Position = vec4(
    dot(d, uLightX) * uInvRadius,
    dot(d, uLightY) * uInvRadius,
    -dot(d, uLightZ) * uInvRadius,
    1.0
  );
}`;

const SHADOW_DEPTH_FRAG_SRC = `#version 300 es
precision mediump float;
void main() {}`;

const SHADOW_RECV_VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNorm;
layout(location = 2) in float aPiece;

uniform sampler2D uXform;
uniform float uCamera;
uniform vec2 uProjScale;
uniform float uOffsetNdcY;

out vec3 vWorldPos;
out vec3 vWorldNorm;

void main() {
  int p = int(aPiece + 0.5);
  vec4 r0 = texelFetch(uXform, ivec2(0, p), 0);
  vec4 r1 = texelFetch(uXform, ivec2(1, p), 0);
  vec4 r2 = texelFetch(uXform, ivec2(2, p), 0);
  float solid = texelFetch(uXform, ivec2(3, p), 0).x;
  if (solid < 0.35) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vWorldPos = vec3(0.0);
    vWorldNorm = vec3(0.0, 0.0, 1.0);
    return;
  }
  vec3 wp = vec3(
    dot(r0.xyz, aPos) + r0.w,
    dot(r1.xyz, aPos) + r1.w,
    dot(r2.xyz, aPos) + r2.w
  );
  vec3 wn = normalize(vec3(
    dot(r0.xyz, aNorm),
    dot(r1.xyz, aNorm),
    dot(r2.xyz, aNorm)
  ));
  vWorldPos = wp;
  vWorldNorm = wn;

  float w = max(0.5, uCamera - wp.z);
  float nearP = 1.0;
  float farP = 42.0;
  float clipZ = ((farP + nearP) * w - 2.0 * farP * nearP) / (farP - nearP);
  gl_Position = vec4(
    wp.x * uProjScale.x,
    wp.y * uProjScale.y - uOffsetNdcY * w,
    clipZ,
    w
  );
}`;

const SHADOW_RECV_FRAG_SRC = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vWorldNorm;
out vec4 fragColor;

uniform highp sampler2DShadow uShadowMap;
uniform vec3 uLightX;
uniform vec3 uLightY;
uniform vec3 uLightZ;
uniform vec3 uCenter;
uniform float uInvRadius;
uniform float uTexelSize;

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec3 N = normalize(vWorldNorm);
  float ndl = dot(N, uLightZ);
  float lightFacing = smoothstep(0.08, 0.30, ndl);
  if (lightFacing <= 0.001) {
    fragColor = vec4(1.0);
    return;
  }

  float slope = clamp(1.0 - ndl, 0.0, 1.0);
  vec3 biased = vWorldPos + N * (0.016 + 0.034 * slope) + uLightZ * 0.014;
  vec3 d = biased - uCenter;
  vec3 sc = vec3(
    dot(d, uLightX) * uInvRadius,
    dot(d, uLightY) * uInvRadius,
    -dot(d, uLightZ) * uInvRadius
  ) * 0.5 + 0.5;

  if (sc.x <= 0.002 || sc.x >= 0.998 || sc.y <= 0.002 || sc.y >= 0.998 || sc.z <= 0.0 || sc.z >= 1.0) {
    fragColor = vec4(1.0);
    return;
  }

  float rot = ign(gl_FragCoord.xy) * 6.2831853;
  float radius = uTexelSize * 4.8;
  float vis = 0.0;
  for (int i = 0; i < 12; i++) {
    float fi = float(i) + 0.5;
    float r = sqrt(fi / 12.0) * radius;
    float a = fi * 2.39996323 + rot;
    vec2 off = vec2(cos(a), sin(a)) * r;
    vis += texture(uShadowMap, vec3(sc.xy + off, sc.z));
  }
  vis /= 12.0;

  float outVis = mix(1.0, vis, lightFacing);
  fragColor = vec4(outVis, outVis, outVis, 1.0);
}`;

const VERT_SRC = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID & 1) << 2, (gl_VertexID & 2) << 1) - 1.0;
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

// Pass 1 (Metallic): Extract genuine chrome specular peaks & groove-adjacent bevel catch-lights.
const BRIGHT_METAL_FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uLightMode;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float maxCh(vec3 c) { return max(c.r, max(c.g, c.b)); }
float chroma(vec3 c) { return maxCh(c) - min(c.r, min(c.g, c.b)); }
float bright(vec3 c) { return mix(luma(c), maxCh(c), 0.55); }

vec4 solidTap(vec2 uv, vec4 fallback) {
  vec4 s = texture(uSrc, uv);
  return mix(fallback, s, smoothstep(0.55, 0.92, s.a));
}

void main() {
  vec4 c = texture(uSrc, vUv);
  float mask = smoothstep(0.60, 0.95, c.a);
  if (mask <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 sx = vec2(uTexel.x * 2.0, 0.0);
  vec2 sy = vec2(0.0, uTexel.y * 2.0);
  vec4 sL = solidTap(vUv - sx, c);
  vec4 sR = solidTap(vUv + sx, c);
  vec4 sD = solidTap(vUv - sy, c);
  vec4 sU = solidTap(vUv + sy, c);

  float vC = maxCh(c.rgb);
  float bC = bright(c.rgb);
  float vL = maxCh(sL.rgb), vR = maxCh(sR.rgb);
  float vD = maxCh(sD.rgb), vU = maxCh(sU.rgb);
  float minV = min(min(vL, vR), min(vD, vU));

  // Reject isolated thin white logo strokes on flat faces.
  float nbChroma = max(max(chroma(sL.rgb), chroma(sR.rgb)), max(chroma(sD.rgb), chroma(sU.rgb)));
  float whiteLogoOnColor = smoothstep(0.14, 0.28, nbChroma) * (1.0 - smoothstep(0.04, 0.14, chroma(c.rgb)));
  float symH = step(0.12, vC - max(vL, vR)) * (1.0 - smoothstep(0.06, 0.18, abs(vL - vR)));
  float symV = step(0.12, vC - max(vD, vU)) * (1.0 - smoothstep(0.06, 0.18, abs(vD - vU)));
  float logoReject = clamp(max(whiteLogoOnColor, max(symH, symV)), 0.0, 1.0);

  float grooveAdj = 1.0 - smoothstep(0.14, 0.30, minV);
  float ridge = grooveAdj * smoothstep(0.44, 0.84, bC) * (1.0 - logoReject);
  float broad = smoothstep(0.76, 0.97, bC) * (1.0 - logoReject);

  float modeGain = mix(1.0, 0.52, uLightMode);
  float energy = (broad * 0.72 + ridge * 1.25) * mask * modeGain;

  vec3 tint = mix(c.rgb, vec3(max(vC, 0.96)), 0.50 + 0.34 * broad);
  fragColor = vec4(tint * energy, energy);
}`;

// Pass 1 (Non-metallic): Extract only very tight hot clearcoat specular peaks on glossy ABS/vinyl.
const BRIGHT_PLASTIC_FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uLightMode;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float maxCh(vec3 c) { return max(c.r, max(c.g, c.b)); }
float chroma(vec3 c) { return maxCh(c) - min(c.r, min(c.g, c.b)); }

vec4 solidTap(vec2 uv, vec4 fallback) {
  vec4 s = texture(uSrc, uv);
  return mix(fallback, s, smoothstep(0.55, 0.92, s.a));
}

void main() {
  vec4 c = texture(uSrc, vUv);
  float mask = smoothstep(0.60, 0.95, c.a);
  if (mask <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 sx = vec2(uTexel.x * 2.0, 0.0);
  vec2 sy = vec2(0.0, uTexel.y * 2.0);
  vec4 sL = solidTap(vUv - sx, c);
  vec4 sR = solidTap(vUv + sx, c);
  vec4 sD = solidTap(vUv - sy, c);
  vec4 sU = solidTap(vUv + sy, c);

  float vC = maxCh(c.rgb);
  float lC = luma(c.rgb);
  float vL = maxCh(sL.rgb), vR = maxCh(sR.rgb);
  float vD = maxCh(sD.rgb), vU = maxCh(sU.rgb);

  // Protect thin white printed logos from glowing.
  float symH = step(0.14, vC - max(vL, vR)) * (1.0 - smoothstep(0.06, 0.18, abs(vL - vR)));
  float symV = step(0.14, vC - max(vD, vU)) * (1.0 - smoothstep(0.06, 0.18, abs(vD - vU)));
  float nbChroma = max(max(chroma(sL.rgb), chroma(sR.rgb)), max(chroma(sD.rgb), chroma(sU.rgb)));
  float whiteLogo = smoothstep(0.14, 0.28, nbChroma) * (1.0 - smoothstep(0.04, 0.14, chroma(c.rgb)));
  float logoReject = clamp(max(whiteLogo, max(symH, symV)), 0.0, 1.0);

  // Extract ONLY narrow, genuinely hot 3D specular bevel/chamfer highlights
  // (next to dark cut grooves OR on blazing outer 90° cube corners — never flat stickers or logos).
  float minV = min(min(vL, vR), min(vD, vU));
  float maxV = max(max(vL, vR), max(vD, vU));
  float alphaNb = min(
    min(texture(uSrc, vUv - sx).a, texture(uSrc, vUv + sx).a),
    min(texture(uSrc, vUv - sy).a, texture(uSrc, vUv + sy).a)
  );
  float outerRim = 1.0 - smoothstep(0.35, 0.92, alphaNb);
  float grooveAdj = 1.0 - smoothstep(0.08, 0.24, minV);
  float nearBevel = max(
    grooveAdj * (1.0 - smoothstep(0.72, 0.90, maxV)),
    outerRim * smoothstep(0.88, 0.99, lC) * (1.0 - smoothstep(0.10, 0.24, chroma(c.rgb)))
  );
  float isNarrowHighlight = nearBevel * smoothstep(0.52, 0.90, lC);
  float energy = isNarrowHighlight * (1.0 - logoReject) * mask * mix(0.52, 0.28, uLightMode);
  fragColor = vec4(vec3(energy), energy);
}`;

// Pass 2-5: Separable 9-tap Gaussian blur (tight + medium optical bloom).
const BLUR_FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSrc;
uniform vec2 uStep;

void main() {
  vec4 sum = texture(uSrc, vUv) * 0.227027;
  sum += (texture(uSrc, vUv + uStep * 1.384615) + texture(uSrc, vUv - uStep * 1.384615)) * 0.316216;
  sum += (texture(uSrc, vUv + uStep * 3.230769) + texture(uSrc, vUv - uStep * 3.230769)) * 0.070270;
  fragColor = sum;
}`;

// Pass 6 (Metallic): Strictly monotonic, background-aware electroplated chrome finish.
const COMPOSITE_METAL_FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSrc;
uniform sampler2D uBloom;
uniform sampler2D uShadow;
uniform vec2 uTexel;
uniform vec2 uResolution;
uniform mat3 uView;
uniform float uLightMode;
uniform float uRoundedBevels;
uniform float uShadowStrength;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float maxCh(vec3 c) { return max(c.r, max(c.g, c.b)); }
float chroma(vec3 c) { return maxCh(c) - min(c.r, min(c.g, c.b)); }
float bright(vec3 c) { return mix(luma(c), maxCh(c), 0.55); }

vec4 solidTap(vec2 uv, vec4 fallback) {
  vec4 s = texture(uSrc, uv);
  return mix(fallback, s, smoothstep(0.55, 0.92, s.a));
}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float chromeRipple(vec2 p) {
  float n1 = vnoise(p);
  float n2 = vnoise(p * 2.15 + vec2(n1 * 1.25, -n1 * 1.1));
  return (n1 * 0.60 + n2 * 0.40) - 0.5;
}

vec3 softHighlight(vec3 c) {
  float peak = maxCh(c);
  if (peak <= 0.88) return clamp(c, 0.0, 1.0);
  float over = peak - 0.88;
  float mappedPeak = 0.88 + 0.12 * (over / (over + 0.14));
  vec3 scaled = c * (mappedPeak / peak);
  float desat = clamp(over * 0.64, 0.0, 0.76);
  return clamp(mix(scaled, vec3(mappedPeak), desat), 0.0, 1.0);
}

void main() {
  vec4 src = texture(uSrc, vUv);
  vec3 bloom = texture(uBloom, vUv).rgb;

  float cubeMask = smoothstep(0.60, 0.96, src.a);
  vec3 col = src.rgb;

  if (cubeMask > 0.001) {
    float v = maxCh(col);
    float b = bright(col);
    float ch = chroma(col);
    float isColored = smoothstep(0.08, 0.22, ch);

    vec4 sL = solidTap(vUv - vec2(uTexel.x, 0.0), src);
    vec4 sR = solidTap(vUv + vec2(uTexel.x, 0.0), src);
    vec4 sD = solidTap(vUv - vec2(0.0, uTexel.y), src);
    vec4 sU = solidTap(vUv + vec2(0.0, uTexel.y), src);
    float vL = maxCh(sL.rgb), vR = maxCh(sR.rgb);
    float vD = maxCh(sD.rgb), vU = maxCh(sU.rgb);
    float minV = min(min(vL, vR), min(vD, vU));
    float avgCh = 0.25 * (chroma(sL.rgb) + chroma(sR.rgb) + chroma(sD.rgb) + chroma(sU.rgb));

    float darkInk = 1.0 - smoothstep(0.07, 0.18, v);
    float whiteLogoOnColor = smoothstep(0.14, 0.28, avgCh) * (1.0 - smoothstep(0.04, 0.14, ch));
    float symBright = max(
      step(0.12, v - max(vL, vR)) * (1.0 - smoothstep(0.06, 0.18, abs(vL - vR))),
      step(0.12, v - max(vD, vU)) * (1.0 - smoothstep(0.06, 0.18, abs(vD - vU)))
    );
    float symDark = max(
      step(0.12, min(vL, vR) - v) * (1.0 - smoothstep(0.06, 0.18, abs(vL - vR))),
      step(0.12, min(vD, vU) - v) * (1.0 - smoothstep(0.06, 0.18, abs(vD - vU)))
    );
    float logoProtect = clamp(max(max(darkInk, whiteLogoOnColor), max(symBright, symDark)), 0.0, 1.0);
    float metalMask = 1.0 - logoProtect;

    vec2 centered = (vUv - 0.5) * vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
    vec3 screenRay = normalize(vec3(centered * 1.45, 1.0));
    vec3 localRay = transpose(uView) * screenRay;
    float mold = chromeRipple(localRay.xy * 4.6 + vec2(localRay.z * 1.3, -localRay.z * 1.1));

    vec3 roomDir = uView * screenRay;
    float softSweep = smoothstep(0.25, 0.92, sin(roomDir.y * 2.4 + roomDir.x * 1.6 + mold * 0.45) * 0.5 + 0.5);

    float targetB = mix(pow(max(b, 0.0001), 1.05), b, uLightMode);
    targetB *= (1.0 + mold * mix(0.095, 0.075, isColored) * metalMask);

    float gain = b > 0.008 ? clamp(targetB / b, 0.78, 1.22) : 1.0;
    vec3 graded = col * mix(1.0, gain, metalMask);

    float lG = luma(graded);
    float shadowChroma = (1.0 - uLightMode) * isColored * smoothstep(0.08, 0.36, b) * (1.0 - smoothstep(0.54, 0.84, b));
    graded = mix(vec3(lG), graded, 1.0 + 0.14 * shadowChroma * metalMask);

    float grooveAdj = 1.0 - smoothstep(0.14, 0.30, minV);
    float bevelCatch = grooveAdj * clamp((v - minV) * 2.2, 0.0, 1.0) * smoothstep(0.42, 0.84, b);
    float keySheen = softSweep * smoothstep(0.36, 0.88, b) * mix(0.10, 0.07, uLightMode);
    float specPeak = smoothstep(0.74, 0.96, b) * mix(0.18, 0.14, uLightMode);

    vec3 pureHue = v > 0.01 ? (col / v) : vec3(1.0);
    vec3 specTint = mix(vec3(0.99, 1.0, 1.01), mix(pureHue, vec3(1.0), 0.72), isColored);

    graded += specTint * (keySheen + specPeak) * metalMask;
    graded += mix(specTint, vec3(1.0), 0.50) * bevelCatch * mix(0.40, 0.32, uLightMode) * metalMask;

    if (uShadowStrength > 0.001) {
      float shadowVis = texture(uShadow, vUv).r;
      float shadowAmt = (1.0 - shadowVis) * uShadowStrength;
      graded *= (1.0 - shadowAmt) * mix(vec3(1.0), vec3(0.96, 0.98, 1.0), shadowAmt);
    }

    col = mix(col, graded, cubeMask);
  }

  vec2 d1 = uTexel * 2.8;
  vec2 d2 = vec2(d1.x, -d1.y);
  vec3 streak = (
    texture(uBloom, vUv + d1).rgb + texture(uBloom, vUv - d1).rgb +
    texture(uBloom, vUv + d2).rgb + texture(uBloom, vUv - d2).rgb +
    texture(uBloom, vUv + d1 * 2.0).rgb * 0.5 + texture(uBloom, vUv - d1 * 2.0).rgb * 0.5 +
    texture(uBloom, vUv + d2 * 2.0).rgb * 0.5 + texture(uBloom, vUv - d2 * 2.0).rgb * 0.5
  ) * 0.16;
  float streakHot = smoothstep(0.28, 0.84, bright(streak));

  float bloomStrength = mix(0.38, 0.16, uLightMode);
  float streakStrength = mix(0.26, 0.12, uLightMode);
  vec3 totalBloom = bloom * bloomStrength + streak * streakHot * streakStrength;

  vec3 litRgb = softHighlight(col + totalBloom * cubeMask);
  vec3 haloBloom = totalBloom * (1.0 - cubeMask) * mix(0.75, 0.25, uLightMode);
  float haloA = clamp(maxCh(haloBloom), 0.0, 1.0);
  float outA = clamp(src.a + haloA * (1.0 - src.a), 0.0, 1.0);
  vec3 outRgb = min(litRgb * src.a + haloBloom, vec3(outA));
  fragColor = vec4(outRgb, outA);
}`;

// Pass 6 (Non-metallic): Glossy injection-molded ABS plastic + satin-gloss die-cut vinyl.
// Pure neutral dielectric white clearcoat specular, tactile ABS rim catch-lights,
// deep jet-black plastic contrast, soft crevice AO, and crisp pattern/logo preservation.
const COMPOSITE_PLASTIC_FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSrc;
uniform sampler2D uBloom;
uniform sampler2D uShadow;
uniform vec2 uTexel;
uniform vec2 uResolution;
uniform mat3 uView;
uniform float uLightMode;
uniform float uRoundedBevels;
uniform float uShadowStrength;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float maxCh(vec3 c) { return max(c.r, max(c.g, c.b)); }
float chroma(vec3 c) { return maxCh(c) - min(c.r, min(c.g, c.b)); }
float bright(vec3 c) { return mix(luma(c), maxCh(c), 0.50); }

vec4 solidTap(vec2 uv, vec4 fallback) {
  vec4 s = texture(uSrc, uv);
  return mix(fallback, s, smoothstep(0.55, 0.92, s.a));
}

// Smooth subtle micro-grain noise for real vinyl/ABS surface realism (never blotchy).
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

// Gentle photographic highlight shoulder so white stickers stay crisp with subtle satin depth.
vec3 softHighlight(vec3 c) {
  float peak = maxCh(c);
  if (peak <= 0.92) return clamp(c, 0.0, 1.0);
  float over = peak - 0.92;
  float mappedPeak = 0.92 + 0.08 * (over / (over + 0.14));
  vec3 scaled = c * (mappedPeak / peak);
  return clamp(mix(scaled, vec3(mappedPeak), clamp(over * 0.45, 0.0, 0.50)), 0.0, 1.0);
}

void main() {
  vec4 src = texture(uSrc, vUv);
  vec3 bloom = texture(uBloom, vUv).rgb;

  // Mask strictly to solid cube pixels so translucent floor shadows & alpha fills stay clean.
  float cubeMask = smoothstep(0.60, 0.96, src.a);
  vec3 col = src.rgb;

  if (cubeMask > 0.001) {
    float v = maxCh(col);
    float l = luma(col);
    float b = bright(col);
    float ch = chroma(col);

    // 1px + 2.5px neighborhood probes for tactile plastic bevel rims, crevice AO,
    // and logo/pattern edge protection.
    vec2 ox = vec2(uTexel.x, 0.0);
    vec2 oy = vec2(0.0, uTexel.y);
    vec4 sL = solidTap(vUv - ox, src);
    vec4 sR = solidTap(vUv + ox, src);
    vec4 sD = solidTap(vUv - oy, src);
    vec4 sU = solidTap(vUv + oy, src);
    float vL = maxCh(sL.rgb), vR = maxCh(sR.rgb);
    float vD = maxCh(sD.rgb), vU = maxCh(sU.rgb);
    float lL = luma(sL.rgb), lR = luma(sR.rgb);
    float lD = luma(sD.rgb), lU = luma(sU.rgb);

    // Wider 2.5px probe along upper-left scene key light direction (-0.55, +0.84).
    vec2 lightDir2D = normalize(vec2(-0.55, 0.84)) * uTexel * 2.2;
    vec4 sToward = solidTap(vUv + lightDir2D, src);
    vec4 sAway   = solidTap(vUv - lightDir2D, src);
    float lToward = luma(sToward.rgb);
    float lAway   = luma(sAway.rgb);

    // Outer silhouette rim check (measures proximity to transparent background).
    float alphaNb = min(
      min(texture(uSrc, vUv - ox * 2.0).a, texture(uSrc, vUv + ox * 2.0).a),
      min(texture(uSrc, vUv - oy * 2.0).a, texture(uSrc, vUv + oy * 2.0).a)
    );
    float outerRim = (1.0 - smoothstep(0.35, 0.92, alphaNb)) * cubeMask;

    // Detect thin printed logo strokes (both dark ink & white ink) so logos stay razor-crisp.
    float symBright = max(
      step(0.14, v - max(vL, vR)) * (1.0 - smoothstep(0.05, 0.16, abs(vL - vR))),
      step(0.14, v - max(vD, vU)) * (1.0 - smoothstep(0.05, 0.16, abs(vD - vU)))
    );
    float symDark = max(
      step(0.14, min(vL, vR) - v) * (1.0 - smoothstep(0.05, 0.16, abs(vL - vR))),
      step(0.14, min(vD, vU) - v) * (1.0 - smoothstep(0.05, 0.16, abs(vD - vU)))
    );
    float logoStroke = clamp(max(symBright, symDark), 0.0, 1.0);

    // 1. Clean multiplicative studio lighting & crisp contrast.
    //    All bevel specular ribbons (both regular-body 3D clearcoat chamfers and dev-console
    //    true 3D rounded fillets) come from exact 3D surface normals — zero flat outlines or milky wash!
    vec2 centered = (vUv - 0.5) * vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
    vec3 screenRay = normalize(vec3(centered * 1.40, 1.0));
    vec3 localRay = transpose(uView) * screenRay;
    float microTex = (vnoise(localRay.xy * 18.0 + localRay.z * 3.0) - 0.5) * 0.010;

    float diag = dot(centered, vec2(-0.56, 0.83));
    float upperLeft = smoothstep(-0.36, 0.36, diag);
    float lightRamp = mix(mix(0.95, 1.04, upperLeft), mix(0.97, 1.02, upperLeft), uLightMode);

    // Keep dark charcoal/slate face shades distinct and readable on regular bodies
    // (only apply deeper S-curve contrast on rounded molded bevels).
    float gamma = mix(mix(1.00, 1.04, uRoundedBevels), 1.00, uLightMode);
    float curveB = mix(pow(max(b, 0.0001), gamma), b, 0.55);
    float gain = b > 0.006 ? clamp((curveB * lightRamp) / b, 0.88, 1.07) : 1.0;
    vec3 graded = col * mix(1.0, gain, 1.0 - logoStroke * 0.85);

    // 2. Deep-seam contact occlusion (only for rounded bevels — regular bodies keep their
    //    distinct dark charcoal/slate face planes uncrushed!) + raised sticker border relief.
    float minV = min(min(vL, vR), min(vD, vU));
    float maxV = max(max(vL, vR), max(vD, vU));
    float inGroove = (1.0 - smoothstep(0.05, 0.14, maxV)) * (1.0 - logoStroke) * uRoundedBevels;
    graded *= 1.0 - inGroove * mix(0.36, 0.24, uLightMode);

    // Subtle crisp dark contact shadow on the shadow-side lip where a raised sticker sits on the body.
    float nearDarkBorder = (1.0 - smoothstep(0.08, 0.24, minV)) * smoothstep(0.32, 0.70, v);
    float lipShadow = nearDarkBorder * clamp((lToward - lAway) * 1.6 + 0.32, 0.0, 1.0) * (1.0 - uRoundedBevels);
    graded *= 1.0 - lipShadow * mix(0.16, 0.12, uLightMode) * (1.0 - logoStroke);

    // 3. Crisp optical lift strictly on already-hot 3D chamfer/bevel specular highlight cores
    //    (narrow bright ridges next to dark grooves or sunlit outer corners — never broad white plates).
    float avgV = 0.25 * (vL + vR + vD + vU);
    float thinBevel = (1.0 - smoothstep(0.08, 0.24, minV)) * (1.0 - smoothstep(0.56, 0.70, avgV));
    float hotEdge = max(thinBevel, outerRim * 0.85 * smoothstep(0.25, 0.75, upperLeft));
    float hotBevel = hotEdge * smoothstep(0.42, 0.88, l) * (1.0 - smoothstep(0.14, 0.30, ch)) * (1.0 - logoStroke);

    float shadowAmt = 0.0;
    if (uShadowStrength > 0.001) {
      float shadowVis = texture(uShadow, vUv).r;
      shadowAmt = (1.0 - shadowVis) * uShadowStrength;
    }

    graded *= 1.0 + microTex * (1.0 - logoStroke);
    graded += vec3(0.975, 0.99, 1.0) * hotBevel * mix(0.11, 0.07, uLightMode) * (1.0 - shadowAmt * 0.75);

    // Keep deep jet-black printed logos crisp when resting on bright stickers.
    float blackLogoOnBright = (1.0 - smoothstep(0.08, 0.22, v)) * smoothstep(0.45, 0.75, maxV);
    graded = mix(graded, col * 0.80, blackLogoOnBright * logoStroke);

    if (shadowAmt > 0.001) {
      vec3 shadowTint = mix(vec3(1.0), vec3(0.955, 0.975, 1.0), shadowAmt);
      graded *= (1.0 - shadowAmt) * shadowTint;
    }

    col = mix(col, graded, cubeMask);
  }

  // Tight optical micro-bloom ONLY on the hottest stretching 3D specular bevel/chamfer highlights.
  vec3 totalBloom = bloom * mix(0.20, 0.10, uLightMode);
  vec3 litRgb = softHighlight(col + totalBloom * cubeMask);
  vec3 haloBloom = totalBloom * (1.0 - cubeMask) * mix(0.45, 0.12, uLightMode);
  float haloA = clamp(maxCh(haloBloom), 0.0, 1.0);
  float outA = clamp(src.a + haloA * (1.0 - src.a), 0.0, 1.0);
  vec3 outRgb = min(litRgb * src.a + haloBloom, vec3(outA));
  fragColor = vec4(outRgb, outA);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn('[metallic-shader] compile failed:', gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vert: WebGLShader, fragSrc: string): WebGLProgram | null {
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!frag) return null;
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(frag);
    return null;
  }
  gl.attachShader(prog, vert);
  gl.attachShader(prog, frag);
  gl.linkProgram(prog);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.warn('[metallic-shader] link failed:', gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function createLinearTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function linkProgramFromSrc(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram | null {
  const vert = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  if (!vert) return null;
  const prog = linkProgram(gl, vert, fragSrc);
  gl.deleteShader(vert);
  return prog;
}

function buildShadowMesh(scene: ShadowScene): { data: Float32Array; castVerts: number; recvVerts: number } {
  const pieces = scene.puzzle.pieces;
  let castTris = 0;
  let extraTris = 0;
  for (let p = 0; p < pieces.length; p++) {
    for (const face of pieces[p].faces) {
      if (face.verts.length >= 3) castTris += face.verts.length - 2;
      if (face.plate && face.plate.top.length >= 3) extraTris += face.plate.top.length - 2;
      if (face.sticker && face.sticker.top.length >= 3) extraTris += face.sticker.top.length - 2;
    }
  }
  const castVerts = castTris * 3;
  const recvVerts = (castTris + extraTris) * 3;
  const data = new Float32Array(recvVerts * 7);
  let ptr = 0;
  const pushFan = (pts: readonly Vec3[], normal: Vec3, pieceIdx: number): void => {
    const n = pts.length;
    if (n < 3) return;
    const v0 = pts[0];
    const nx = normal[0], ny = normal[1], nz = normal[2];
    for (let i = 1; i < n - 1; i++) {
      const v1 = pts[i], v2 = pts[i + 1];
      data[ptr++] = v0[0]; data[ptr++] = v0[1]; data[ptr++] = v0[2];
      data[ptr++] = nx; data[ptr++] = ny; data[ptr++] = nz; data[ptr++] = pieceIdx;
      data[ptr++] = v1[0]; data[ptr++] = v1[1]; data[ptr++] = v1[2];
      data[ptr++] = nx; data[ptr++] = ny; data[ptr++] = nz; data[ptr++] = pieceIdx;
      data[ptr++] = v2[0]; data[ptr++] = v2[1]; data[ptr++] = v2[2];
      data[ptr++] = nx; data[ptr++] = ny; data[ptr++] = nz; data[ptr++] = pieceIdx;
    }
  };
  for (let p = 0; p < pieces.length; p++) {
    for (const face of pieces[p].faces) pushFan(face.verts, face.normal, p);
  }
  for (let p = 0; p < pieces.length; p++) {
    for (const face of pieces[p].faces) {
      if (face.plate) pushFan(face.plate.top, face.normal, p);
      if (face.sticker) pushFan(face.sticker.top, face.normal, p);
    }
  }
  return { data, castVerts, recvVerts };
}

export interface MetallicShaderPass {
  render(
    source: HTMLCanvasElement,
    view: Mat3,
    lightMode: boolean,
    metallic: boolean,
    roundedBevels?: boolean,
    shadowScene?: ShadowScene | null,
  ): HTMLCanvasElement | null;
  dispose(): void;
}

export function createMetallicShader(): MetallicShaderPass | null {
  if (typeof document === 'undefined') return null;
  const glCanvas = document.createElement('canvas');
  const gl = glCanvas.getContext('webgl2', {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) return null;

  const vert = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  if (!vert) return null;
  const brightMetalProg = linkProgram(gl, vert, BRIGHT_METAL_FRAG_SRC);
  const brightPlasticProg = linkProgram(gl, vert, BRIGHT_PLASTIC_FRAG_SRC);
  const blurProg = linkProgram(gl, vert, BLUR_FRAG_SRC);
  const compMetalProg = linkProgram(gl, vert, COMPOSITE_METAL_FRAG_SRC);
  const compPlasticProg = linkProgram(gl, vert, COMPOSITE_PLASTIC_FRAG_SRC);
  gl.deleteShader(vert);
  if (!brightMetalProg || !brightPlasticProg || !blurProg || !compMetalProg || !compPlasticProg) {
    if (brightMetalProg) gl.deleteProgram(brightMetalProg);
    if (brightPlasticProg) gl.deleteProgram(brightPlasticProg);
    if (blurProg) gl.deleteProgram(blurProg);
    if (compMetalProg) gl.deleteProgram(compMetalProg);
    if (compPlasticProg) gl.deleteProgram(compPlasticProg);
    return null;
  }

  // Optional 3D GPU self-shadow pipeline (shadow map + camera-space Vogel-disk PCF mask).
  const shadowDepthProg = linkProgramFromSrc(gl, SHADOW_DEPTH_VERT_SRC, SHADOW_DEPTH_FRAG_SRC);
  const shadowRecvProg = linkProgramFromSrc(gl, SHADOW_RECV_VERT_SRC, SHADOW_RECV_FRAG_SRC);
  const shadowMapTex = shadowDepthProg && shadowRecvProg ? gl.createTexture() : null;
  const shadowMapFbo = shadowMapTex ? gl.createFramebuffer() : null;
  const shadowMaskTex = shadowMapFbo ? createLinearTexture(gl) : null;
  const shadowMaskDepthRb = shadowMaskTex ? gl.createRenderbuffer() : null;
  const shadowMaskFbo = shadowMaskDepthRb ? gl.createFramebuffer() : null;
  const xformTex = shadowMaskFbo ? gl.createTexture() : null;
  const meshVao = xformTex ? gl.createVertexArray() : null;
  const meshVbo = meshVao ? gl.createBuffer() : null;
  let shadowReady = Boolean(
    shadowDepthProg && shadowRecvProg && shadowMapTex && shadowMapFbo
    && shadowMaskTex && shadowMaskDepthRb && shadowMaskFbo
    && xformTex && meshVao && meshVbo,
  );
  let shadowMaskUseRgba = false;
  if (shadowReady && shadowMapTex && shadowMapFbo && xformTex && meshVao && meshVbo) {
    gl.bindTexture(gl.TEXTURE_2D, shadowMapTex);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24,
      SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, 0,
      gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowMapFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadowMapTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      shadowReady = false;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    gl.bindTexture(gl.TEXTURE_2D, xformTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindVertexArray(meshVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, meshVbo);
    const stride = 7 * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 6 * 4);
    gl.bindVertexArray(null);
  }

  const srcTex = createLinearTexture(gl);
  const bloomTexA = createLinearTexture(gl);
  const bloomTexB = createLinearTexture(gl);
  const fboA = gl.createFramebuffer();
  const fboB = gl.createFramebuffer();
  if (!srcTex || !bloomTexA || !bloomTexB || !fboA || !fboB) return null;

  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);

  const brightLocs = (prog: WebGLProgram) => ({
    src: gl.getUniformLocation(prog, 'uSrc'),
    texel: gl.getUniformLocation(prog, 'uTexel'),
    light: gl.getUniformLocation(prog, 'uLightMode'),
  });
  const compLocs = (prog: WebGLProgram) => ({
    src: gl.getUniformLocation(prog, 'uSrc'),
    bloom: gl.getUniformLocation(prog, 'uBloom'),
    shadow: gl.getUniformLocation(prog, 'uShadow'),
    texel: gl.getUniformLocation(prog, 'uTexel'),
    res: gl.getUniformLocation(prog, 'uResolution'),
    view: gl.getUniformLocation(prog, 'uView'),
    light: gl.getUniformLocation(prog, 'uLightMode'),
    rounded: gl.getUniformLocation(prog, 'uRoundedBevels'),
    shadowStrength: gl.getUniformLocation(prog, 'uShadowStrength'),
  });

  const loc = {
    brightMetal: brightLocs(brightMetalProg),
    brightPlastic: brightLocs(brightPlasticProg),
    blurSrc: gl.getUniformLocation(blurProg, 'uSrc'),
    blurStep: gl.getUniformLocation(blurProg, 'uStep'),
    compMetal: compLocs(compMetalProg),
    compPlastic: compLocs(compPlasticProg),
    shadowDepth: shadowDepthProg ? {
      xform: gl.getUniformLocation(shadowDepthProg, 'uXform'),
      lightX: gl.getUniformLocation(shadowDepthProg, 'uLightX'),
      lightY: gl.getUniformLocation(shadowDepthProg, 'uLightY'),
      lightZ: gl.getUniformLocation(shadowDepthProg, 'uLightZ'),
      center: gl.getUniformLocation(shadowDepthProg, 'uCenter'),
      invRadius: gl.getUniformLocation(shadowDepthProg, 'uInvRadius'),
    } : null,
    shadowRecv: shadowRecvProg ? {
      xform: gl.getUniformLocation(shadowRecvProg, 'uXform'),
      camera: gl.getUniformLocation(shadowRecvProg, 'uCamera'),
      projScale: gl.getUniformLocation(shadowRecvProg, 'uProjScale'),
      offsetNdcY: gl.getUniformLocation(shadowRecvProg, 'uOffsetNdcY'),
      shadowMap: gl.getUniformLocation(shadowRecvProg, 'uShadowMap'),
      lightX: gl.getUniformLocation(shadowRecvProg, 'uLightX'),
      lightY: gl.getUniformLocation(shadowRecvProg, 'uLightY'),
      lightZ: gl.getUniformLocation(shadowRecvProg, 'uLightZ'),
      center: gl.getUniformLocation(shadowRecvProg, 'uCenter'),
      invRadius: gl.getUniformLocation(shadowRecvProg, 'uInvRadius'),
      texelSize: gl.getUniformLocation(shadowRecvProg, 'uTexelSize'),
    } : null,
  };

  let curW = 0;
  let curH = 0;
  let bloomW = 0;
  let bloomH = 0;
  let uploadedMeshId = 0;
  let uploadedPieces = 0;
  let castVertCount = 0;
  let recvVertCount = 0;
  const viewBuf = new Float32Array(9);

  const ensureShadowMesh = (scene: ShadowScene): void => {
    if (!shadowReady || !meshVbo || !xformTex) return;
    if (scene.meshId !== uploadedMeshId) {
      uploadedMeshId = scene.meshId;
      const mesh = buildShadowMesh(scene);
      castVertCount = mesh.castVerts;
      recvVertCount = mesh.recvVerts;
      gl.bindBuffer(gl.ARRAY_BUFFER, meshVbo);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.data, gl.STATIC_DRAW);
      uploadedPieces = 0;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, xformTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    if (scene.pieceCount !== uploadedPieces) {
      uploadedPieces = scene.pieceCount;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 4, scene.pieceCount, 0, gl.RGBA, gl.FLOAT, scene.transforms);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, scene.pieceCount, gl.RGBA, gl.FLOAT, scene.transforms);
    }
  };

  const ensureSize = (w: number, h: number): void => {
    if (w === curW && h === curH) return;
    curW = w;
    curH = h;
    glCanvas.width = w;
    glCanvas.height = h;
    bloomW = Math.max(2, Math.round(w / 4));
    bloomH = Math.max(2, Math.round(h / 4));

    const allocFbo = (fbo: WebGLFramebuffer, tex: WebGLTexture): void => {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bloomW, bloomH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    };
    allocFbo(fboA, bloomTexA);
    allocFbo(fboB, bloomTexB);

    if (shadowReady && shadowMaskFbo && shadowMaskTex && shadowMaskDepthRb) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, shadowMaskDepthRb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, shadowMaskFbo);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, shadowMaskDepthRb);
      gl.bindTexture(gl.TEXTURE_2D, shadowMaskTex);
      const allocMask = (useRgba: boolean): boolean => {
        if (useRgba) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        else gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, shadowMaskTex, 0);
        return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      };
      if (!allocMask(shadowMaskUseRgba)) {
        shadowMaskUseRgba = true;
        if (!allocMask(true)) shadowReady = false;
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };

  return {
    render(
      source: HTMLCanvasElement,
      view: Mat3,
      lightMode: boolean,
      metallic: boolean,
      roundedBevels = false,
      shadowScene: ShadowScene | null = null,
    ): HTMLCanvasElement | null {
      const w = source.width;
      const h = source.height;
      if (!w || !h || gl.isContextLost()) return null;
      ensureSize(w, h);
      const lightVal = lightMode ? 1 : 0;

      // Optional 3D self-shadow passes (Pass A: light depth map; Pass B: camera-space soft PCF mask).
      let shadowStrength = 0;
      if (
        shadowReady && shadowScene && shadowScene.opacity > 0.01
        && shadowScene.focal > 0 && shadowScene.viewW > 0 && shadowScene.viewH > 0
        && shadowDepthProg && shadowRecvProg && loc.shadowDepth && loc.shadowRecv
        && shadowMapFbo && shadowMapTex && shadowMaskFbo && xformTex && meshVao
      ) {
        ensureShadowMesh(shadowScene);
        if (castVertCount > 0 && recvVertCount > 0) {
          const invR = 1 / Math.max(0.5, shadowScene.radius);

          gl.bindVertexArray(meshVao);
          gl.enable(gl.DEPTH_TEST);
          gl.depthMask(true);
          gl.depthFunc(gl.LESS);

          // Pass A: Render light-space shadow depth map (watertight piece hulls).
          gl.bindFramebuffer(gl.FRAMEBUFFER, shadowMapFbo);
          gl.viewport(0, 0, SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
          gl.colorMask(false, false, false, false);
          gl.clear(gl.DEPTH_BUFFER_BIT);
          gl.useProgram(shadowDepthProg);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, xformTex);
          gl.uniform1i(loc.shadowDepth.xform, 0);
          gl.uniform3f(loc.shadowDepth.lightX, LIGHT_X[0], LIGHT_X[1], LIGHT_X[2]);
          gl.uniform3f(loc.shadowDepth.lightY, LIGHT_Y[0], LIGHT_Y[1], LIGHT_Y[2]);
          gl.uniform3f(loc.shadowDepth.lightZ, LIGHT_Z[0], LIGHT_Z[1], LIGHT_Z[2]);
          gl.uniform3f(loc.shadowDepth.center, shadowScene.centerX, shadowScene.centerY, shadowScene.centerZ);
          gl.uniform1f(loc.shadowDepth.invRadius, invR);
          gl.drawArrays(gl.TRIANGLES, 0, castVertCount);

          // Pass B: Render camera-space soft PCF shadow visibility mask aligned 1:1 with SVG.
          gl.bindFramebuffer(gl.FRAMEBUFFER, shadowMaskFbo);
          gl.viewport(0, 0, w, h);
          gl.colorMask(true, true, true, true);
          gl.clearColor(1, 1, 1, 1);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          gl.useProgram(shadowRecvProg);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, xformTex);
          gl.uniform1i(loc.shadowRecv.xform, 0);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, shadowMapTex);
          gl.uniform1i(loc.shadowRecv.shadowMap, 1);
          gl.uniform1f(loc.shadowRecv.camera, CAMERA);
          gl.uniform2f(
            loc.shadowRecv.projScale,
            (2 * shadowScene.focal) / shadowScene.viewW,
            (2 * shadowScene.focal) / shadowScene.viewH,
          );
          gl.uniform1f(loc.shadowRecv.offsetNdcY, (2 * shadowScene.offsetY) / shadowScene.viewH);
          gl.uniform3f(loc.shadowRecv.lightX, LIGHT_X[0], LIGHT_X[1], LIGHT_X[2]);
          gl.uniform3f(loc.shadowRecv.lightY, LIGHT_Y[0], LIGHT_Y[1], LIGHT_Y[2]);
          gl.uniform3f(loc.shadowRecv.lightZ, LIGHT_Z[0], LIGHT_Z[1], LIGHT_Z[2]);
          gl.uniform3f(loc.shadowRecv.center, shadowScene.centerX, shadowScene.centerY, shadowScene.centerZ);
          gl.uniform1f(loc.shadowRecv.invRadius, invR);
          gl.uniform1f(loc.shadowRecv.texelSize, 1 / SHADOW_MAP_SIZE);
          gl.drawArrays(gl.TRIANGLES, 0, recvVertCount);

          gl.bindVertexArray(null);
          gl.disable(gl.DEPTH_TEST);
          const baseStrength = metallic
            ? (lightMode ? 0.10 : 0.16)
            : (lightMode ? 0.16 : 0.22);
          shadowStrength = baseStrength * shadowScene.opacity;
        }
      }

      // Upload live HTML-in-Canvas snapshot (flipped vertically to WebGL UV space).
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

      // Pass 1: Extract specular highlights -> fboA (1/4 res).
      const brightProg = metallic ? brightMetalProg : brightPlasticProg;
      const bLoc = metallic ? loc.brightMetal : loc.brightPlastic;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
      gl.viewport(0, 0, bloomW, bloomH);
      gl.useProgram(brightProg);
      gl.uniform1i(bLoc.src, 0);
      gl.uniform2f(bLoc.texel, 1 / w, 1 / h);
      gl.uniform1f(bLoc.light, lightVal);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Pass 2 & 3: Tight separable Gaussian blur -> fboB -> fboA.
      gl.useProgram(blurProg);
      gl.uniform1i(loc.blurSrc, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);
      gl.bindTexture(gl.TEXTURE_2D, bloomTexA);
      gl.uniform2f(loc.blurStep, 0.85 / bloomW, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
      gl.bindTexture(gl.TEXTURE_2D, bloomTexB);
      gl.uniform2f(loc.blurStep, 0, 0.85 / bloomH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (metallic) {
        // Pass 4 & 5: Medium separable Gaussian blur for silky chrome optical bloom.
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);
        gl.bindTexture(gl.TEXTURE_2D, bloomTexA);
        gl.uniform2f(loc.blurStep, 1.55 / bloomW, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
        gl.bindTexture(gl.TEXTURE_2D, bloomTexB);
        gl.uniform2f(loc.blurStep, 0, 1.55 / bloomH);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      // Final pass: Full-res metallic chrome or glossy ABS/vinyl composite.
      const compProg = metallic ? compMetalProg : compPlasticProg;
      const cLoc = metallic ? loc.compMetal : loc.compPlastic;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.useProgram(compProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.uniform1i(cLoc.src, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, bloomTexA);
      gl.uniform1i(cLoc.bloom, 1);
      if (shadowMaskTex && cLoc.shadow) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, shadowMaskTex);
        gl.uniform1i(cLoc.shadow, 2);
      }
      if (cLoc.shadowStrength) gl.uniform1f(cLoc.shadowStrength, shadowStrength);
      gl.uniform2f(cLoc.texel, 1 / w, 1 / h);
      gl.uniform2f(cLoc.res, w, h);
      gl.uniform1f(cLoc.light, lightVal);
      if (cLoc.rounded) gl.uniform1f(cLoc.rounded, roundedBevels ? 1 : 0);
      // Transpose row-major Mat3 into WebGL's column-major mat3 layout.
      viewBuf[0] = view[0]; viewBuf[1] = view[3]; viewBuf[2] = view[6];
      viewBuf[3] = view[1]; viewBuf[4] = view[4]; viewBuf[5] = view[7];
      viewBuf[6] = view[2]; viewBuf[7] = view[5]; viewBuf[8] = view[8];
      gl.uniformMatrix3fv(cLoc.view, false, viewBuf);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      return glCanvas;
    },

    dispose(): void {
      gl.deleteFramebuffer(fboA);
      gl.deleteFramebuffer(fboB);
      if (shadowMapFbo) gl.deleteFramebuffer(shadowMapFbo);
      if (shadowMaskFbo) gl.deleteFramebuffer(shadowMaskFbo);
      if (shadowMaskDepthRb) gl.deleteRenderbuffer(shadowMaskDepthRb);
      gl.deleteTexture(srcTex);
      gl.deleteTexture(bloomTexA);
      gl.deleteTexture(bloomTexB);
      if (shadowMapTex) gl.deleteTexture(shadowMapTex);
      if (shadowMaskTex) gl.deleteTexture(shadowMaskTex);
      if (xformTex) gl.deleteTexture(xformTex);
      if (meshVbo) gl.deleteBuffer(meshVbo);
      if (meshVao) gl.deleteVertexArray(meshVao);
      gl.deleteProgram(brightMetalProg);
      gl.deleteProgram(brightPlasticProg);
      gl.deleteProgram(blurProg);
      gl.deleteProgram(compMetalProg);
      gl.deleteProgram(compPlasticProg);
      if (shadowDepthProg) gl.deleteProgram(shadowDepthProg);
      if (shadowRecvProg) gl.deleteProgram(shadowRecvProg);
      glCanvas.width = 0;
      glCanvas.height = 0;
    },
  };
}
