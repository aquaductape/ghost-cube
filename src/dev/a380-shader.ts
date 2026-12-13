// "a380" preset for the Shader Sticker Lab: an Airbus A380 in the 2016 Qantas livery, flying in an
// otherwise empty sky. Multi-pass: Buffer A keeps the aircraft's state (gear, flaps, night, attitude,
// control surfaces) from the keyboard and clicks; Image ray-marches the aircraft from signed distances.
//
// Sources:
// - Livery, wordmark, kangaroo, red tail sweep and fuselage profile: traced from a side profile of the
//   2016 livery (the user's qantas-new-livery image).
// - Proportions (wing planform, engines, tail, gear positions) cross-checked against "Qantas A380" by
//   zairiq-zairiq-123-pixar-cars-bfdi, https://sketchfab.com/3d-models/qantas-a380-a502bd0e1d044b06b63597d00309bb56,
//   licensed CC BY 4.0. No mesh data or textures from it are used.
// - Control surfaces and laws: Airbus, "A380 Flight Controls overview" (2007): ailerons 3x2,
//   spoilers 8x2 (roll: 3-8), elevators 2x2, THS, rudders x2, flaps 3x2, slats 6x2, droop nose 2x2;
//   roll-rate demand with automatic turn coordination, load-factor demand in pitch with auto-trim.

export const A380_COMMON = `// A380: shared constants and the Buffer A state layout.
// Buffer A, row 0:
//   texel 0: x gear (0 up .. 1 down), y gear target, z night (0 day .. 1 night), w night target
//   texel 1: x bank (rad, + right wing down), y pitch (rad, + nose up),
//            z roll stick (-1..1, + right), w pitch stick (-1..1, + nose up)
//   texel 2: x flaps and slats (0..1), y THS auto-trim (rad, + nose up), z rudder (-1..1, + trailing edge right)

const float PI = 3.14159265;
const float DEG = 0.017453293;

const int KEY_SPACE = 32;
const int KEY_LEFT = 37;
const int KEY_UP = 38;
const int KEY_RIGHT = 39;
const int KEY_DOWN = 40;

// 1: the Up arrow pushes the side-stick forward (nose down), as in flight simulators.
// -1: the Up arrow raises the nose.
const float UP_ARROW_PUSHES = 1.0;

const float GEAR_TIME = 6.0;    // seconds for a full gear cycle: doors open, legs swing, doors close
const float FLAP_TIME = 7.0;    // flaps and slats follow the gear (landing configuration)
const float NIGHT_TIME = 1.2;
const float STICK_LAG = 0.2;

// Normal law: roll-rate demand and load-factor demand, with their attitude protections.
const float MAX_ROLL_RATE = 15.0 * DEG;
const float BANK_NEUTRAL = 33.0 * DEG;   // bank held with the stick released up to here
const float BANK_MAX = 67.0 * DEG;
const float MAX_PITCH_RATE = 4.0 * DEG;
const float PITCH_MAX = 30.0 * DEG;
const float PITCH_MIN = -15.0 * DEG;
`;

export const A380_BUFFER_A = `// A380 state. Space toggles the gear, a click toggles night, the arrows fly the aircraft.
// iChannel0: this buffer (previous frame), iChannel1: keyboard.

float keyHeld(int k) { return texelFetch(iChannel1, ivec2(k, 0), 0).x; }
float keyHit(int k) { return texelFetch(iChannel1, ivec2(k, 1), 0).x; }
float toward(float v, float target, float stepSize) { return v + clamp(target - v, -stepSize, stepSize); }

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  ivec2 px = ivec2(fragCoord);
  if (px.y > 0 || px.x > 2) { fragColor = vec4(0.0); return; }
  vec4 s0 = texelFetch(iChannel0, ivec2(0, 0), 0);
  vec4 s1 = texelFetch(iChannel0, ivec2(1, 0), 0);
  vec4 s2 = texelFetch(iChannel0, ivec2(2, 0), 0);
  if (iFrame == 0) { s0 = vec4(0.0); s1 = vec4(0.0); s2 = vec4(0.0); }
  float dt = clamp(iTimeDelta, 0.0, 0.1);

  if (keyHit(KEY_SPACE) > 0.5) s0.y = 1.0 - s0.y;
  if (iMouse.w > 0.0) s0.w = 1.0 - s0.w;          // iMouse.w is positive only on the click frame
  s0.x = toward(s0.x, s0.y, dt / GEAR_TIME);
  s0.z = toward(s0.z, s0.w, dt / NIGHT_TIME);
  s2.x = toward(s2.x, s0.y, dt / FLAP_TIME);

  float rollIn = keyHeld(KEY_RIGHT) - keyHeld(KEY_LEFT);
  float pitchIn = (keyHeld(KEY_DOWN) - keyHeld(KEY_UP)) * UP_ARROW_PUSHES;
  float k = 1.0 - exp(-dt / STICK_LAG);
  s1.z += (rollIn - s1.z) * k;
  s1.w += (pitchIn - s1.w) * k;

  // Roll-rate demand; with the stick released the bank holds, and beyond 33 degrees it eases back.
  float bank = s1.x + s1.z * MAX_ROLL_RATE * dt;
  if (abs(rollIn) < 0.5 && abs(bank) > BANK_NEUTRAL) {
    bank = sign(bank) * max(BANK_NEUTRAL, abs(bank) - 5.0 * DEG * dt);
  }
  s1.x = clamp(bank, -BANK_MAX, BANK_MAX);
  // Load-factor demand shows here as a pitch rate; the attitude holds when released.
  s1.y = clamp(s1.y + s1.w * MAX_PITCH_RATE * dt, PITCH_MIN, PITCH_MAX);

  // Auto-trim: the THS slowly takes over from the elevators, then relaxes.
  s2.y += (s1.w * 2.5 * DEG - s2.y) * (1.0 - exp(-dt / 2.5));
  // Rudder: automatic turn coordination into the roll, a little held in the turn.
  float rudderTarget = 0.6 * s1.z + 0.3 * sin(s1.x);
  s2.z += (rudderTarget - s2.z) * (1.0 - exp(-dt / 0.35));

  fragColor = px.x == 0 ? s0 : (px.x == 1 ? s1 : s2);
}
`;

export const A380_IMAGE = `// Airbus A380 in the 2016 Qantas livery, flying in an empty sky.
//   Space   landing gear down/up (the flaps and slats follow: landing configuration)
//   Click   day / night; at night the aircraft's lights come on (landing, taxi, wing, logo floodlights,
//           beacons, navigation lights, strobes and the cabin windows)
//   Arrows  Left/Right roll: ailerons (3 per wing), roll spoilers 3-8, rudder turn coordination.
//           Up/Down pitch: elevators (2 per side), THS auto-trim. Normal law: the attitude holds when released.
// Body frame (metres): x toward the right wing, y up, z aft from the nose.
// iChannel0: Buffer A (state).

// ---------------- state ----------------
float gLeg, gDoor, gFlap, gNight, gT;
float gAilL, gAilR, gSplL, gSplR, gElev, gThs, gRud;

const float AIL_MAX = 25.0 * DEG;
const float SPL_MAX = 30.0 * DEG;
const float ELEV_MAX = 25.0 * DEG;
const float RUD_MAX = 20.0 * DEG;
const float FLAP_MAX = 26.0 * DEG;

// Placement: metres per cube unit, the pivot the attitude turns about, and the heading.
const float CUBE_M = 45.0;
const vec3 PIVOT = vec3(0.0, -0.4, 35.0);
// Heading in the cube: from the starting view, a 3/4 front view of the right side, as in the photos.
// The live cube starts 34 degrees round from the lab's front-on preview, hence the two values.
const float HEADING = -145.0 * DEG;
const float HEADING_LIVE = -111.0 * DEG;
const vec3 SUN_DIR = vec3(0.36, 0.80, 0.48);     // relative to the viewer
const vec3 FLOOD_DIR = vec3(0.25, -0.50, 0.83);   // night fill from below and in front (approach lights)

// ---------------- helpers ----------------
mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }
mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0); }
vec2 rot2(vec2 v, float a) { float c = cos(a), s = sin(a); return vec2(c * v.x - s * v.y, s * v.x + c * v.y); }
float smin(float a, float b, float k) { float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }
vec2 opU(vec2 a, vec2 b) { return a.x < b.x ? a : b; }
float sdBox(vec3 p, vec3 b) { vec3 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0); }
float sdBox2(vec2 p, vec2 b) { vec2 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0); }
float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}
float sdSeg(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h);
}
// Capped cone of revolution in (radius, axial) coordinates, from (t0, r0) to (t1, r1).
float coneSeg(vec2 q, float t0, float r0, float t1, float r1) {
  float h = 0.5 * (t1 - t0);
  q.y -= t0 + h;
  vec2 k1 = vec2(r1, h);
  vec2 k2 = vec2(r1 - r0, 2.0 * h);
  vec2 ca = vec2(q.x - min(q.x, q.y < 0.0 ? r0 : r1), abs(q.y) - h);
  vec2 cb = q - k1 + k2 * clamp(dot(k1 - q, k2) / dot(k2, k2), 0.0, 1.0);
  float s = (cb.x < 0.0 && ca.y < 0.0) ? -1.0 : 1.0;
  return s * sqrt(min(dot(ca, ca), dot(cb, cb)));
}
// Approximate distance to an ellipse outline (2D), positive outside.
float ellipseD(vec2 q, vec2 r) {
  float k0 = length(q / r), k1 = length(q / (r * r));
  return k0 * (k0 - 1.0) / max(k1, 1e-5);
}

float sdPoly4(vec2 p, vec2 a, vec2 b, vec2 c, vec2 d4) {
  vec2 v[4] = vec2[4](a, b, c, d4);
  float d = dot(p - v[0], p - v[0]);
  float s = 1.0;
  int j = 3;
  for (int i = 0; i < 4; i++) {
    vec2 e = v[j] - v[i];
    vec2 w = p - v[i];
    vec2 bb = w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
    d = min(d, dot(bb, bb));
    bvec3 cond = bvec3(p.y >= v[i].y, p.y < v[j].y, e.x * w.y > e.y * w.x);
    if (all(cond) || all(not(cond))) s *= -1.0;
    j = i;
  }
  return s * sqrt(d);
}

// ---------------- fuselage ----------------
// Forward nose (0..14 m) uses a single seamless implicit surface G(x, y, z) = 0 with
// A(s) = a(s)^2 / s and B(s) = b(s)^2 / s so the sqrt(s) nose-tip singularity cancels
// algebraically: zero seam at the radome, proud sleek snout protruding ahead of the
// cockpit, subtle windshield rake (s = 2.6..3.6 m), steep domed A380 forehead rising
// boldly above the brow into the constant double-deck cabin (a = 3.58 m, b = 4.24 m),
// and a 12 m plan-view width taper. The tail cone (44..70.9 m) is a Catmull-Rom table.
const vec3 NOSE[15] = vec3[15](
  vec3(2.5500, 2.5500, -1.3500), vec3(2.4964, 2.6244, -1.2800), vec3(2.3328, 2.5088, -1.1800),
  vec3(2.2188, 2.5208, -0.9900), vec3(2.1025, 2.6244, -0.7200), vec3(1.9971, 2.6499, -0.4600),
  vec3(1.8704, 2.5611, -0.2600), vec3(1.7301, 2.4014, -0.1200), vec3(1.5753, 2.1977, -0.0430),
  vec3(1.4201, 1.9858, -0.0125), vec3(1.2816, 1.7969, -0.0010), vec3(1.1651, 1.6343, 0.0000),
  vec3(1.0680, 1.4981, 0.0000),  vec3(0.9859, 1.3829, 0.0000),  vec3(0.9155, 1.2841, 0.0000)
);
const vec3 TAIL[15] = vec3[15](
  vec3(4.24, -4.24, 3.58), vec3(4.24, -4.20, 3.58), vec3(4.24, -4.03, 3.55), vec3(4.24, -3.74, 3.50),
  vec3(4.23, -3.42, 3.42), vec3(4.20, -3.05, 3.28), vec3(4.13, -2.63, 3.10), vec3(4.03, -2.22, 2.86),
  vec3(3.89, -1.77, 2.56), vec3(3.71, -1.28, 2.22), vec3(3.48, -0.78, 1.86), vec3(3.20, -0.25, 1.50),
  vec3(2.88, 0.33, 1.15), vec3(2.50, 0.95, 0.80), vec3(2.05, 1.60, 0.45)
);
const float TAIL_END = 70.9;

void crInterp(vec3 p0, vec3 p1, vec3 p2, vec3 p3, float t, float h, out vec3 v, out vec3 dv) {
  vec3 b = p2 - p0;
  vec3 c = 2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3;
  vec3 d = -p0 + 3.0 * p1 - 3.0 * p2 + p3;
  v = p1 + 0.5 * t * (b + t * (c + t * d));
  dv = 0.5 * (b + t * (2.0 * c + 3.0 * t * d)) / h;
}

float dSmoothstep(float e0, float e1, float x) {
  if (x <= e0 || x >= e1) return 0.0;
  float t = (x - e0) / (e1 - e0);
  return 6.0 * t * (1.0 - t) / (e1 - e0);
}

// Seamless forward-fuselage SDF (p.z <= 14 m) via exact Taubin distance G / |grad G|.
float noseDist(vec3 p) {
  float s = clamp(p.z, 0.0, 14.0);
  vec3 v, dv;
  if (s >= 12.0) {
    v = vec3(12.8164 / s, 17.9776 / s, 0.0);
    dv = vec3(-v.x / s, -v.y / s, 0.0);
  } else {
    int i = min(int(s), 13);
    crInterp(NOSE[max(i - 1, 0)], NOSE[i], NOSE[i + 1], NOSE[min(i + 2, 14)], s - float(i), 1.0, v, dv);
  }
  if (p.z < 0.0) dv = vec3(0.0);
  float A = v.x, B = v.y, c = v.z;
  float dA = dv.x, dB = dv.y, dc = dv.z;
  float dy = p.y - c;
  // Subtle A380 upper-lobe narrowing: broad, rounded dome crown (5.5% narrower on top).
  float b = sqrt(max(s * B, 0.04));
  float dbds = (s * B > 0.04) ? (B + s * dB) / (2.0 * b) : 0.0;
  float ny = dy / b;
  float narrow = 0.055 * smoothstep(1.5, 9.0, s);
  float dnarrow = 0.055 * dSmoothstep(1.5, 9.0, s);
  float sy = smoothstep(-0.2, 1.0, ny);
  float dsy = dSmoothstep(-0.2, 1.0, ny);
  float eta = 1.0 - narrow * sy;
  float deta_dy = -narrow * dsy / b;
  float dny_ds = (-dc * b - dy * dbds) / (b * b);
  float deta_ds = -dnarrow * sy - narrow * dsy * dny_ds;
  float Aeff = A * eta * eta;
  float dAeff_dy = 2.0 * A * eta * deta_dy;
  float dAeff_ds = dA * eta * eta + 2.0 * A * eta * deta_ds;
  float x2 = p.x * p.x;
  float invA = 1.0 / Aeff;
  float invB = 1.0 / B;
  float G = x2 * invA + dy * dy * invB - p.z;
  float gx = 2.0 * p.x * invA;
  float gy = 2.0 * dy * invB - x2 * invA * invA * dAeff_dy;
  float gz = -1.0 - x2 * invA * invA * dAeff_ds - 2.0 * dy * dc * invB - dy * dy * invB * invB * dB;
  return G / max(length(vec3(gx, gy, gz)), 1e-4);
}

void fuselageProfile(float s, out vec3 v, out vec3 dv) {
  if (s < 44.0) {
    v = vec3(4.24, -4.24, 3.58);
    dv = vec3(0.0);
  } else {
    float f = (s - 44.0) * 0.5;
    int i = min(int(f), 13);
    crInterp(TAIL[max(i - 1, 0)], TAIL[i], TAIL[i + 1], TAIL[min(i + 2, 14)], f - float(i), 2.0, v, dv);
  }
}

float fuselage(vec3 p) {
  if (p.z <= 12.2) return noseDist(p);
  float s = min(p.z, TAIL_END);
  vec3 v, dv;
  fuselageProfile(s, v, dv);
  float c = 0.5 * (v.x + v.y);
  float b = max(0.5 * (v.x - v.y), 0.02);
  float a = max(v.z, 0.02);
  vec2 q = vec2(p.x, p.y - c);
  // Subtle A380 upper-lobe narrowing matching noseDist exactly at s = 12.2..13.8 m.
  a *= 1.0 - 0.055 * smoothstep(-0.2, 1.0, q.y / b);
  float d = ellipseD(q, vec2(a, b));
  // The surface's outward slope along the fuselage in this point's direction round the section
  // (a' cos^2 + b' sin^2 + c' sin), so the distance stays in metres; a steepest-slope bound
  // under-scales it on the gentler sides and bands the normals.
  vec2 qe = q / vec2(a, b);
  vec2 cs = qe / max(length(qe), 1e-4);
  float slope = dv.z * cs.x * cs.x + 0.5 * (dv.x - dv.y) * cs.y * cs.y + 0.5 * (dv.x + dv.y) * cs.y;
  d *= inversesqrt(1.0 + slope * slope);
  float over = p.z - s;
  if (over > 0.0) d = length(vec2(max(d, 0.0), over));      // flat end of the tail cone
  if (p.z < 13.8) d = mix(noseDist(p), d, smoothstep(12.2, 13.8, p.z));
  return d;
}

// The large wing-to-body fairing under the centre fuselage.
float fairing(vec3 p) {
  vec3 r = vec3(4.25, 2.2, 15.5);
  vec3 q = p - vec3(0.0, -2.45, 32.0);
  float k0 = length(q / r), k1 = length(q / (r * r));
  return k0 * (k0 - 1.0) / k1;
}

// ---------------- aerofoils ----------------
float foilT(float u) {
  float su = sqrt(u);
  return 5.0 * (0.2969 * su - 0.1260 * u - 0.3516 * u * u + 0.2843 * u * u * u - 0.1036 * u * u * u * u);
}
float foilTD(float u) {
  return 5.0 * (0.14845 / sqrt(u) - 0.1260 - 0.7032 * u + 0.8529 * u * u - 0.4144 * u * u * u);
}
// Distance to the part of an aerofoil section between chord stations u0..u1.
// s: chordwise, y: thickness direction; le, c: leading edge and chord; t: thickness; yc: chord line; cam: camber.
float foil(float s, float y, float le, float c, float t, float yc, float cam, float u0, float u1) {
  float u = (s - le) / c;
  float uc = clamp(u, max(u0, 0.003), u1);
  float ym = yc + cam * 4.0 * uc * (1.0 - uc);
  float dy = abs(y - ym) - t * foilT(uc);
  float sl = t * foilTD(uc) / c;
  dy *= inversesqrt(1.0 + 1.6 * sl * sl);
  float dc = max(u0 - u, u - u1) * c;
  return max(dy, dc);
}

// ---------------- wing ----------------
const float WING_TIP = 39.6;
float wLE(float x) { return 18.9 + max(x - 3.6, 0.0) * 0.757; }
float wTE(float x) { return x < 11.9 ? 37.5 + max(x - 3.8, 0.0) * 0.2346 : 39.40 + (x - 11.9) * 0.4513; }
float wY(float x) { return -2.0 + max(x - 3.6, 0.0) * 0.098; }
float wTC(float x) { return mix(0.135, 0.085, clamp((x - 3.6) / 36.0, 0.0, 1.0)); }

vec2 wing(vec3 p, float x) {
  float le = wLE(x), te = wTE(x), c = te - le;
  float t = wTC(x) * c, yc = wY(x), cam = 0.012 * c;
  bool right = p.x > 0.0;
  bool flapSpan = x > 4.0 && x < 26.3;
  bool ailSpan = x >= 26.3 && x < 38.9;
  float uh = flapSpan ? 0.72 : (ailSpan ? 0.76 : 1.0);
  bool slats = gFlap > 0.002 && x > 4.6 && x < 38.6;
  float ul = slats ? 0.1 : 0.0;
  vec2 res = vec2(max(foil(p.z, p.y, le, c, t, yc, cam, ul, uh), x - WING_TIP), 2.0);

  if (slats) {
    // droop nose inboard, slats outboard: out and down on their tracks
    float hs = le + 0.1 * c;
    float yh = yc + cam * 0.36;
    vec2 q = vec2(p.z - hs + gFlap * 0.05 * c, p.y - yh + gFlap * 0.03 * c);
    q = rot2(q, -gFlap * 20.0 * DEG);
    float ds = foil(hs + q.x, yh + q.y, le, c, t, yc, cam, 0.0, 0.1);
    ds = max(ds, max(4.6 - x, x - 38.6));
    ds = max(ds, 0.05 - abs(x - 11.0));   // droop nose / slat split
    res = opU(res, vec2(ds, 2.0));
  }

  if (uh < 1.0) {
    // trailing edge: three Fowler flaps inboard, three ailerons outboard
    float sh = le + uh * c;
    float yh = yc + cam * 4.0 * uh * (1.0 - uh);
    float defl = flapSpan ? gFlap * FLAP_MAX : (right ? gAilR : gAilL);
    float aft = flapSpan ? gFlap * 0.09 : 0.0;
    float drop = flapSpan ? gFlap * 0.03 : 0.0;
    vec2 q = rot2(vec2(p.z - sh - aft * c, p.y - yh + drop * c), defl);
    float ds = foil(sh + q.x, yh + q.y, le, c, t, yc, cam, uh, 1.0);
    float g = flapSpan ? min(abs(x - 11.9), abs(x - 19.4)) : min(abs(x - 30.5), abs(x - 34.7));
    ds = max(ds, 0.06 - g);
    ds = max(ds, flapSpan ? max(4.0 - x, x - 26.25) : max(26.35 - x, x - 38.9));
    res = opU(res, vec2(ds, 3.0));
  }

  // Five exposed flap track fairings ("canoes") per wing, matching the real A380 (Track 1 sits
  // inside the wing-to-body fairing; Tracks 2-6 are spaced cleanly from inboard of the inner
  // engine out to aft of the outer engine). Each fairing is split at the flap hinge (uh = 0.72):
  // a fixed forward canoe hugs strictly beneath the main wing box, and a hinged aft beaver-tail
  // translates and pitches downward flush underneath the Fowler flap so it never pokes through
  // the upper skin.
  if (x > 8.4 && x < 27.6) {
    float xc = x < 12.6 ? 10.4 : (x < 16.7 ? 14.8 : (x < 20.3 ? 18.6 : (x < 23.65 ? 22.0 : 25.3)));
    float dx = abs(x - xc);
    if (dx < 1.5) {
      float lec = wLE(xc), cc = wTE(xc) - lec;
      float ycF = wY(xc), tcF = wTC(xc) * cc, camF = 0.012 * cc;
      float sc = cc / 13.0;
      float rx = 0.39 * sc;
      float ry = 0.54 * sc;
      float yScale = rx / ry;

      // Fixed forward half: fuller streamlined teardrop nose under the main wing box (u = 0.42..0.77)
      float sh = lec + 0.72 * cc;
      float yh = ycF + camF * 4.0 * 0.72 * 0.28;
      float yBotH = yh - tcF * foilT(0.72);
      float yFwd = yBotH - 0.36 * ry;
      vec2 rfFwd = vec2(length(vec2(dx, (p.y - yFwd) * yScale)), p.z);
      float dFwd = coneSeg(rfFwd, lec + 0.42 * cc, 0.03 * sc, lec + 0.64 * cc, rx);
      dFwd = smin(dFwd, coneSeg(rfFwd, lec + 0.64 * cc, rx, lec + 0.76 * cc, rx * 0.94), 0.16 * sc);
      // Keep strictly below the wing upper surface
      dFwd = max(dFwd, p.y - (yh - 0.06));

      // Hinged aft beaver-tail: moves identically to the Fowler flap (aft, down, +FLAP_MAX pitch)
      vec2 qf = rot2(vec2(p.z - sh - gFlap * 0.09 * cc, p.y - yh + gFlap * 0.03 * cc), gFlap * FLAP_MAX);
      float uLocal = clamp(qf.x / (0.335 * cc), 0.0, 1.0);
      // Matches yFwd smoothly at the hinge (uLocal = 0) and tapers cleanly beneath the flap TE
      float yAft = -0.36 * ry * (1.0 - 0.22 * uLocal) - tcF * foilT(mix(0.72, 0.99, uLocal));
      vec2 rfAft = vec2(length(vec2(dx, (qf.y - yAft) * yScale)), qf.x);
      float dAft = coneSeg(rfAft, -0.02 * cc, rx * 0.96, 0.12 * cc, rx * 0.86);
      dAft = smin(dAft, coneSeg(rfAft, 0.12 * cc, rx * 0.86, 0.335 * cc, 0.028 * sc), 0.14 * sc);
      // Keep strictly beneath the flap's upper chord plane so nothing pokes through on top
      dAft = max(dAft, qf.y + 0.02);

      float dCan = gFlap < 0.08 ? smin(dFwd, dAft, 0.14 * sc) : min(dFwd, dAft);
      // Crisp small red safety tip at the very rear point of each canoe (as on the real A380)
      float matCan = (dAft < dFwd && qf.x > 0.305 * cc) ? 11.0 : 2.0;
      res = opU(res, vec2(dCan, matCan));
    }
  }

  // roll spoilers 3-8 (the outer six of eight) rise on the down-going wing
  float spl = right ? gSplR : gSplL;
  if (spl > 0.002 && x > 9.6 && x < 26.3) {
    float us = 0.56;
    float sh = le + us * c;
    float yh = yc + cam * 4.0 * us * (1.0 - us) + t * foilT(us);
    vec2 q = rot2(vec2(p.z - sh, p.y - yh), -spl);
    float len = 0.16 * c;
    float dp = sdBox2(q - vec2(0.5 * len, -0.05), vec2(0.5 * len, 0.05));
    float panel = mod(x - 9.6, 2.783);
    dp = max(dp, 0.05 - min(panel, 2.783 - panel));
    dp = max(dp, max(9.6 - x, x - 26.3));
    res = opU(res, vec2(dp, 2.0));
  }
  return res;
}

// Wingtip fence: a delta above and below the tip.
float fence(vec3 p, float x) {
  float le = wLE(WING_TIP), te = wTE(WING_TIP), yc = wY(WING_TIP);
  vec2 q = vec2(p.z, p.y);
  float d2 = sdPoly4(q, vec2(le + 0.4, yc), vec2(te + 0.55, yc + 1.35), vec2(te - 0.1, yc), vec2(te + 0.2, yc - 0.85));
  vec2 w = vec2(d2, abs(x - WING_TIP - 0.04) - 0.09);
  return min(max(w.x, w.y), 0.0) + length(max(w, 0.0));
}

// ---------------- engines ----------------
const vec3 ENG_IN = vec3(15.0, -3.35, 22.4);    // x, y of the axis, z of the intake lip
const vec3 ENG_OUT = vec3(25.3, -2.45, 30.9);

vec2 engine(vec3 p, vec3 c) {
  vec3 q = p - c;
  float r = length(q.xy);
  vec2 rq = vec2(r, q.z);
  float d = coneSeg(rq, 0.0, 1.76, 0.7, 1.97);
  d = smin(d, coneSeg(rq, 0.7, 1.97, 4.4, 1.94), 0.25);
  d = smin(d, coneSeg(rq, 4.4, 1.94, 6.7, 1.52), 0.25);
  d = max(d, -max(r - 1.56, q.z - 1.15));         // intake; the fan face sits 1.15 m in
  vec2 res = vec2(d, 4.0);
  float dCore = min(coneSeg(rq, 6.3, 1.18, 7.9, 0.82), coneSeg(rq, 7.8, 0.60, 9.0, 0.05));
  res = opU(res, vec2(dCore, 12.0));
  res = opU(res, vec2(coneSeg(rq, 0.42, 0.0, 1.17, 0.56), 13.0));   // spinner
  // pylon: a thin fairing that ramps up from the nacelle top into the wing and runs back over the core
  float le = wLE(c.x) - c.z;      // wing leading edge, in nacelle coordinates
  float wyl = wY(c.x) - c.y;      // wing chord line above the engine axis
  float d2 = sdPoly4(vec2(q.z, q.y), vec2(1.6, 1.7), vec2(le + 0.6, wyl + 0.2), vec2(le + 5.0, wyl + 0.2), vec2(8.8, 1.05));
  res = opU(res, vec2(max(d2, abs(q.x) - 0.2) - 0.08, 10.0));
  return res;
}

// ---------------- tail ----------------
const float H_TIP = 15.2;
float hLE(float x) { return 59.5 + max(x - 3.6, 0.0) * 0.80; }
float hTE(float x) { return 68.8 + max(x - 3.6, 0.0) * 0.336; }
float hY(float x) { return 1.3 + max(x - 3.6, 0.0) * 0.112; }

vec2 htail(vec3 p, float x) {
  vec2 sy = rot2(vec2(p.z, p.y) - vec2(66.0, 1.6), -gThs) + vec2(66.0, 1.6);   // trimmable stabiliser
  float le = hLE(x), te = hTE(x), c = te - le, t = 0.10 * c, yc = hY(x);
  bool eSpan = x > 3.8 && x < 15.0;
  float uh = eSpan ? 0.70 : 1.0;
  vec2 res = vec2(max(foil(sy.x, sy.y, le, c, t, yc, 0.0, 0.0, uh), x - H_TIP), 6.0);
  if (eSpan) {
    float sh = le + uh * c;
    vec2 q = rot2(vec2(sy.x - sh, sy.y - yc), gElev);
    float de = foil(sh + q.x, yc + q.y, le, c, t, yc, 0.0, uh, 1.0);
    de = max(de, 0.05 - abs(x - 9.4));             // inboard / outboard elevator
    de = max(de, max(3.8 - x, x - 15.0));
    res = opU(res, vec2(de, 6.0));
  }
  return res;
}

const float FIN_TOP = 17.5;
float fLE(float y) { return y > 4.86 ? 56.0 + (y - 4.86) * 0.955 : 56.0 - (4.86 - y) * 2.4; }
float fTE(float y) { return 66.96 + (y - 4.86) * 0.449; }

float finD(vec3 p) {
  float y = clamp(p.y, 2.2, FIN_TOP);
  float le = fLE(y), te = fTE(y), c = te - le;
  float t = mix(0.11, 0.09, clamp((y - 4.86) / 12.6, 0.0, 1.0)) * c;
  bool rSpan = y > 5.0 && y < 17.3;
  float uh = rSpan ? 0.68 : 1.0;
  float d = foil(p.z, p.x, le, c, t, 0.0, 0.0, 0.0, uh);
  if (rSpan) {
    float sh = le + uh * c;
    vec2 q = rot2(vec2(p.z - sh, p.x), -gRud);
    float dr = foil(sh + q.x, q.y, le, c, t, 0.0, 0.0, uh, 1.0);
    dr = max(dr, 0.05 - abs(y - 11.2));            // lower / upper rudder
    dr = max(dr, max(5.0 - p.y, p.y - 17.3));
    d = min(d, dr);
  }
  return max(d, max(p.y - FIN_TOP, 2.2 - p.y));
}

// ---------------- landing gear ----------------
float tyrePair(vec3 q, float off, float r, float hw) {
  q.x = abs(q.x) - off;
  vec2 d = vec2(length(q.yz) - r, abs(q.x) - hw);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0)) - 0.05;
}

vec2 gear(vec3 p) {
  vec2 res = vec2(1e5, 0.0);
  float swing = (1.0 - gLeg) * 1.57;
  vec3 pm = vec3(abs(p.x), p.y, p.z);
  if (gLeg > 0.001) {
    // nose gear: swings forward into its bay under the flight deck
    vec3 q = p - vec3(0.0, -2.4, 5.6);
    q.yz = rot2(q.yz, -swing * 1.04);
    float dl = sdCapsule(q, vec3(0.0), vec3(0.0, -4.15, 0.0), 0.17);
    dl = min(dl, sdCapsule(q, vec3(-0.45, -4.2, 0.0), vec3(0.45, -4.2, 0.0), 0.09));
    res = opU(res, vec2(dl, 8.0));
    res = opU(res, vec2(tyrePair(q - vec3(0.0, -4.2, 0.0), 0.42, 0.62, 0.17), 9.0));

    // wing gears: four wheels, retract inboard
    q = pm - vec3(6.0, -2.0, 32.75);
    q.xy = rot2(q.xy, swing);
    dl = sdCapsule(q, vec3(0.0), vec3(0.0, -4.6, 0.0), 0.24);
    vec3 b = q - vec3(0.0, -4.7, 0.0);
    dl = min(dl, sdBox(b, vec3(0.15, 0.15, 1.1)));
    res = opU(res, vec2(dl, 8.0));
    vec3 w = b;
    w.z = abs(w.z) - 0.85;
    res = opU(res, vec2(tyrePair(w, 0.6, 0.70, 0.2), 9.0));
    res = opU(res, vec2(sdBox(q - vec3(0.55, -1.9, 0.0), vec3(0.04, 1.55, 0.95)), 14.0));   // leg door

    // body gears: six wheels, retract aft
    q = pm - vec3(2.2, -1.6, 34.3);
    q.yz = rot2(q.yz, swing);
    dl = sdCapsule(q, vec3(0.0), vec3(0.0, -5.0, 0.0), 0.26);
    b = q - vec3(0.0, -5.1, 0.0);
    dl = min(dl, sdBox(b, vec3(0.16, 0.16, 1.95)));
    res = opU(res, vec2(dl, 8.0));
    w = b;
    w.z -= 1.7 * clamp(floor(w.z / 1.7 + 0.5), -1.0, 1.0);
    res = opU(res, vec2(tyrePair(w, 0.62, 0.70, 0.2), 9.0));
  }
  if (gDoor > 0.001) {
    float open = gDoor * 1.45;
    // nose gear bay doors, hinged along the belly
    vec3 q = pm - vec3(0.72, -3.7, 4.4);
    q.xy = rot2(q.xy, -open);
    res = opU(res, vec2(sdBox(q - vec3(-0.36, 0.0, 0.0), vec3(0.36, 0.035, 1.9)), 14.0));
    // body gear bay doors
    q = pm - vec3(0.45, -4.55, 37.4);
    q.xy = rot2(q.xy, open);
    res = opU(res, vec2(sdBox(q - vec3(1.2, 0.0, 0.0), vec3(1.2, 0.04, 3.4)), 14.0));
  }
  return res;
}

// ---------------- the whole aircraft ----------------
// Material ids: 1 fuselage, 2 wing, 3 flaps/ailerons, 4 nacelle, 6 tailplane, 7 fin, 8 gear, 9 tyres,
// 10 pylon, 11 wingtip fence, 12 engine core, 13 spinner, 14 gear doors.
vec2 map(vec3 p) {
  float x = abs(p.x);
  float dF = smin(fuselage(p), fairing(p), 1.2);
  vec2 res = vec2(dF, 1.0);

  float bw = sdBox(p - vec3(0.0, 0.5, 36.0), vec3(41.0, 5.6, 18.5));
  if (bw < 1.5) {
    vec2 w = wing(p, x);
    res = vec2(smin(res.x, w.x, 0.6), w.x < res.x ? w.y : res.y);
    res = opU(res, vec2(fence(p, x), 11.0));
  } else {
    res.x = min(res.x, bw);
  }

  float be = sdBox(vec3(x, p.y, p.z) - vec3(20.2, -2.6, 32.0), vec3(7.8, 3.1, 10.0));
  if (be < 1.0) {
    vec3 c = x < 20.15 ? ENG_IN : ENG_OUT;
    vec2 e = engine(vec3(x, p.y, p.z), c);
    e.x = min(e.x, abs(x - 20.15) + 0.9);
    res = opU(res, e);
  } else {
    res.x = min(res.x, be);
  }

  float bh = sdBox(vec3(x, p.y, p.z) - vec3(7.9, 2.3, 66.5), vec3(7.9, 2.6, 7.6));
  if (bh < 1.0) {
    vec2 h = htail(p, x);
    res = vec2(smin(res.x, h.x, 0.4), h.x < res.x ? h.y : res.y);
  } else {
    res.x = min(res.x, bh);
  }

  float bf = sdBox(p - vec3(0.0, 10.0, 60.0), vec3(1.6, 8.2, 14.0));
  if (bf < 1.0) {
    float df = finD(p);
    res = vec2(smin(res.x, df, 0.8), df < res.x ? 7.0 : res.y);
  } else {
    res.x = min(res.x, bf);
  }

  if (gLeg > 0.001 || gDoor > 0.001) {
    float bg = sdBox(vec3(x, p.y, p.z) - vec3(4.0, -4.4, 21.0), vec3(4.6, 3.9, 20.5));
    if (bg < 1.0) res = opU(res, gear(p));
    else res.x = min(res.x, bg);
  }
  return res;
}

vec3 calcNormal(vec3 p, float t) {
  float e = 0.003 + 0.00004 * t;     // small: the fuselage's slope scaling would otherwise band the normals
  vec2 k = vec2(1.0, -1.0);
  return normalize(k.xyy * map(p + k.xyy * e).x + k.yyx * map(p + k.yyx * e).x
                 + k.yxy * map(p + k.yxy * e).x + k.xxx * map(p + k.xxx * e).x);
}

float softShadow(vec3 ro, vec3 rd) {
  float res = 1.0;
  float t = 0.2;
  for (int i = 0; i < 22; i++) {
    float h = map(ro + rd * t).x;
    res = min(res, 10.0 * h / t);
    t += clamp(h, 0.3, 6.0);
    if (res < 0.02 || t > 60.0) break;
  }
  return clamp(res, 0.0, 1.0);
}

float ambOcc(vec3 p, vec3 n) {
  float occ = 0.0;
  float w = 1.0;
  for (int i = 1; i <= 3; i++) {
    float h = 0.35 * float(i * i);
    occ += (h - map(p + n * h).x) * w;
    w *= 0.5;
  }
  return clamp(1.0 - 0.35 * occ, 0.0, 1.0);
}

// ---------------- livery ----------------
const vec3 C_WHITE = vec3(0.86, 0.88, 0.90);
const vec3 C_RED = vec3(0.70, 0.012, 0.018);
const vec3 C_BAND = vec3(0.56, 0.57, 0.59);
const vec3 C_SILVER = vec3(0.66, 0.68, 0.70);
const vec3 C_WING = vec3(0.60, 0.62, 0.65);
const vec3 C_TEXT = vec3(0.065, 0.066, 0.075);
const vec3 C_GLASS = vec3(0.030, 0.040, 0.055);

// The 2016 flying kangaroo, traced from the tail of the livery profile (side-view metres: z aft, y up).
const vec2 KANGA[34] = vec2[34](
  vec2(71.03, 13.99), vec2(69.79, 11.11), vec2(69.71, 11.19), vec2(68.52, 10.08), vec2(65.88, 8.15),
  vec2(64.28, 6.42), vec2(63.62, 4.98), vec2(63.42, 3.50), vec2(63.25, 3.29), vec2(61.11, 2.76),
  vec2(59.18, 2.02), vec2(57.20, 0.95), vec2(55.23, -0.45), vec2(56.34, 0.74), vec2(57.74, 1.89),
  vec2(59.47, 3.00), vec2(61.77, 4.07), vec2(62.18, 4.61), vec2(62.18, 5.19), vec2(61.60, 5.76),
  vec2(60.41, 6.13), vec2(58.52, 6.46), vec2(58.23, 6.67), vec2(58.44, 7.00), vec2(59.51, 7.70),
  vec2(60.45, 8.11), vec2(60.58, 8.02), vec2(60.41, 7.33), vec2(60.78, 7.08), vec2(61.15, 7.20),
  vec2(62.76, 8.60), vec2(64.32, 9.59), vec2(69.05, 11.60), vec2(70.33, 12.76)
);

float kangarooD(vec2 p) {
  float d = 1e5;
  float s = 1.0;
  int j = 33;
  for (int i = 0; i < 34; i++) {
    vec2 vi = KANGA[i], vj = KANGA[j];
    vec2 e = vj - vi;
    vec2 w = p - vi;
    vec2 b = w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
    d = min(d, dot(b, b));
    bvec3 cond = bvec3(p.y >= vi.y, p.y < vj.y, e.x * w.y > e.y * w.x);
    if (all(cond) || all(not(cond))) s *= -1.0;
    j = i;
  }
  return s * sqrt(d);
}

// QANTAS wordmark: q in metres, x along the reading direction from the left edge of the Q, y above the baseline.
float letterA(vec2 a) {
  float d = min(sdSeg(a, vec2(0.10, 0.0), vec2(0.945, 1.18)), sdSeg(a, vec2(1.79, 0.0), vec2(0.945, 1.18)));
  return min(d, sdSeg(a, vec2(0.52, 0.40), vec2(1.37, 0.40)));
}
float wordmarkD(vec2 q) {
  if (q.x < -0.3 || q.x > 11.9 || q.y < -0.3 || q.y > 1.6) return 1e5;
  float d = abs(ellipseD(q - vec2(1.03, 0.64), vec2(0.885, 0.495)));                 // Q
  d = min(d, sdSeg(q, vec2(1.30, 0.12), vec2(2.02, 0.12)));
  d = min(d, letterA(q - vec2(2.14, 0.0)));                                              // A
  vec2 a = q - vec2(4.16, 0.0);                                                          // N
  d = min(d, min(sdSeg(a, vec2(0.145, 0.0), vec2(0.145, 1.20)), sdSeg(a, vec2(1.50, 0.08), vec2(1.50, 1.28))));
  d = min(d, sdSeg(a, vec2(0.16, 1.16), vec2(1.49, 0.12)));
  a = q - vec2(5.85, 0.0);                                                               // T
  d = min(d, min(sdSeg(a, vec2(0.0, 1.135), vec2(1.90, 1.135)), sdSeg(a, vec2(0.95, 0.0), vec2(0.95, 1.135))));
  d = min(d, letterA(q - vec2(7.75, 0.0)));                                              // A
  a = q - vec2(9.80, 0.0);                                                               // S
  d = min(d, sdSeg(a, vec2(0.62, 1.135), vec2(1.62, 1.135)));
  d = min(d, sdSeg(a, vec2(0.62, 0.64), vec2(1.15, 0.64)));
  d = min(d, sdSeg(a, vec2(1.15, 0.145), vec2(0.15, 0.145)));
  vec2 k = a - vec2(0.62, 0.8875);
  if (k.x <= 0.0) d = min(d, abs(ellipseD(k, vec2(0.47, 0.2475))));
  k = a - vec2(1.15, 0.3925);
  if (k.x >= 0.0) d = min(d, abs(ellipseD(k, vec2(0.47, 0.2475))));
  return d - 0.145;
}

float nearDoor(float s, int deck) {
  float d = 1e5;
  if (deck == 0) {
    d = min(min(abs(s - 20.9), abs(s - 40.6)), abs(s - 49.7));
  } else {
    d = min(min(min(abs(s - 6.1), abs(s - 16.4)), min(abs(s - 32.9), abs(s - 45.1))), abs(s - 54.2));
  }
  return d;
}

float cabinWindows(float s, float y, float side, out float lit) {
  float m = 0.0;
  lit = 0.0;
  for (int deck = 0; deck < 2; deck++) {
    float yc = deck == 0 ? 2.47 : -0.37;
    float s0 = deck == 0 ? 12.6 : 7.7;
    float s1 = deck == 0 ? 54.0 : 50.9;
    if (abs(y - yc) < 0.35 && s > s0 - 0.4 && s < s1 + 0.4) {
      float sc = s0 + 0.556 * floor((s - s0) / 0.556 + 0.5);
      if (sc > s0 - 0.01 && sc < s1 + 0.01 && nearDoor(sc, deck) > 0.9) {
        float d = sdBox2(vec2(s - sc, y - yc), vec2(0.07, 0.13)) - 0.06;
        float w = 1.0 - smoothstep(-0.025, 0.025, d);
        if (w > m) {
          m = w;
          // about a third of the blinds are down; the rest glow a little unevenly
          float h = fract(sin(sc * 12.9898 + float(deck) * 78.233 + side * 37.719) * 43758.5453);
          lit = step(0.33, h) * (0.7 + 0.6 * fract(h * 7.31));
        }
      }
    }
  }
  return m;
}

float doorLines(float s, float y) {
  float d = 1e5;
  for (int i = 0; i < 8; i++) {
    float sc = i == 0 ? 6.1 : i == 1 ? 16.4 : i == 2 ? 32.9 : i == 3 ? 45.1 : i == 4 ? 54.2 : i == 5 ? 20.9 : i == 6 ? 40.6 : 49.7;
    float yc = i < 5 ? -0.5 : 2.5;
    d = min(d, abs(sdBox2(vec2(s - sc, y - yc), vec2(0.42, 0.82)) - 0.12));
  }
  return 1.0 - smoothstep(0.02, 0.05, d);
}

struct Paint { vec3 alb; float gloss; float metal; vec3 emit; };

Paint fuselagePaint(vec3 p, vec3 n) {
  Paint P = Paint(C_WHITE, 1.0, 0.0, vec3(0.0));
  float s = p.z, y = p.y;
  float aa = 0.05;
  // Red tail sweep with the silver band ahead of it; the tail cone stays light grey.
  float edge = 52.0 + y * 0.85;
  float band = edge - mix(2.9, 0.9, clamp((y + 4.2) / 8.6, 0.0, 1.0));
  P.alb = mix(P.alb, C_BAND, smoothstep(band - aa, band + aa, s));
  P.alb = mix(P.alb, C_RED, smoothstep(edge - aa, edge + aa, s));
  P.alb = mix(P.alb, C_SILVER, smoothstep(65.0 - aa, 65.0 + aa, s) * step(y, 3.0));
  if (s > 54.5 && y > -1.0) {
    float dk = kangarooD(vec2(s, y));
    P.alb = mix(P.alb, mix(C_WHITE, C_SILVER, 0.35), 1.0 - smoothstep(-aa, aa, dk));
  }
  float side = abs(n.x);
  if (side > 0.25) {
    // QANTAS reads nose-to-tail on the left side, tail-to-nose on the right.
    float tx = p.x < 0.0 ? s - 7.65 : 19.22 - s;
    float dw = wordmarkD(vec2(tx, y - 0.41));
    P.alb = mix(P.alb, C_TEXT, (1.0 - smoothstep(-aa, aa, dw)) * smoothstep(0.25, 0.45, side));
    float lit;
    float win = cabinWindows(s, y, sign(p.x), lit) * smoothstep(0.25, 0.5, side);
    P.alb = mix(P.alb, C_GLASS, win);
    P.emit += win * lit * gNight * vec3(1.0, 0.86, 0.64) * 1.5;
    P.alb = mix(P.alb, P.alb * 0.72, doorLines(s, y) * smoothstep(0.3, 0.6, side));
  }
  // Flight deck 6-pane arched visor (matching head-on and 3/4 approach photos):
  // Two compact horizontal trapezoidal front windshields flanking a crisp white center post,
  // followed by two slender raked side panes per side that sweep smoothly aft and downward
  // along the upper shoulder, with rounded corners, dark gasket trim, and obsidian Fresnel glass.
  if (s > 1.5 && s < 4.9 && y > 0.56 && y < 1.75) {
    float u = 2.35 * atan(abs(p.x), max(4.85 - s, 0.01));
    vec2 wq = vec2(u, y);
    float R = 0.056;
    // Pane 1: front windshield (flat horizontal top & bottom, outward-slanted outer pillar)
    float d1 = sdPoly4(wq,
      vec2(0.145, 1.15), vec2(0.92, 1.15), vec2(0.76, 1.47), vec2(0.145, 1.47)) - R;
    // Pane 2: middle corner pane (begins the iconic A380 downward crescent arch)
    float d2 = sdPoly4(wq,
      vec2(1.12, 1.11), vec2(1.88, 0.87), vec2(1.72, 1.27), vec2(0.96, 1.45)) - R;
    // Pane 3: aft side pane (slender, sweeps down and aft along the cheek)
    float d3 = sdPoly4(wq,
      vec2(2.07, 0.84), vec2(2.74, 0.70), vec2(2.60, 1.00), vec2(1.91, 1.24)) - R;
    float dWin = min(d1, min(d2, d3));
    float frame = 1.0 - smoothstep(0.010, 0.028, dWin);
    float glass = 1.0 - smoothstep(-0.010, 0.010, dWin);
    P.alb = mix(P.alb, vec3(0.045, 0.050, 0.060), frame * 0.85);
    P.alb = mix(P.alb, vec3(0.001, 0.0015, 0.0025), glass);
    // Jet-black straight on, cool sky reflection along the curved grazing side panes
    float sideGraz = smoothstep(0.28, 0.85, abs(n.x));
    P.gloss = mix(P.gloss, mix(0.26, 0.98, sideGraz), glass);
    // Faint warm cockpit instrument glow at night
    P.emit += glass * gNight * vec3(0.32, 0.28, 0.22) * smoothstep(1.48, 0.92, y) * 0.35;
  }
  return P;
}

Paint paintAt(vec3 p, vec3 n, float id) {
  Paint P = Paint(C_WHITE, 1.0, 0.0, vec3(0.0));
  if (id < 1.5) {
    P = fuselagePaint(p, n);
  } else if (id < 3.5) {
    P.alb = id < 2.5 ? C_WING : C_WING * 0.93;
    P.gloss = 0.7;
  } else if (id < 4.5) {
    // nacelle: white cowl with the kangaroo, polished intake lip, dark intake and fan
    vec3 c = abs(p.x) < 20.15 ? ENG_IN : ENG_OUT;
    vec3 q = vec3(abs(p.x), p.y, p.z) - c;
    float r = length(q.xy);
    if (r < 1.59 && q.z > 0.15 && q.z < 1.25) {
      if (q.z > 1.08) {
        // fan: 24 swept titanium blades, grey with dark gaps
        float ang = atan(q.y, q.x);
        float bl = fract(ang * 24.0 / 6.2832 + r * 0.45);
        float blade = smoothstep(0.02, 0.1, bl) * (1.0 - smoothstep(0.62, 0.8, bl));
        P.alb = mix(vec3(0.025), vec3(0.30, 0.31, 0.32), blade * smoothstep(0.45, 0.8, r));
        P.metal = 0.7;
        P.gloss = 0.7;
      } else {
        P.alb = mix(vec3(0.50, 0.51, 0.53), vec3(0.12), smoothstep(0.15, 0.9, q.z));   // intake wall
        P.metal = 0.5;
        P.gloss = 0.6;
      }
    } else if (q.z < 0.5) {
      P.alb = vec3(0.72, 0.73, 0.75);                    // polished intake lip
      P.metal = 1.0;
    } else {
      float dk = kangarooD(vec2(63.1, 6.77) + (vec2(q.z, q.y) - vec2(3.25, 0.15)) / 0.105);
      P.alb = mix(C_WHITE, C_RED, (1.0 - smoothstep(-0.3, 0.3, dk)) * smoothstep(0.7, 1.0, abs(q.x)));
    }
  } else if (id < 6.5) {
    P.alb = C_SILVER;
    P.gloss = 0.8;
  } else if (id < 7.5) {
    float dk = kangarooD(p.zy);
    P.alb = mix(C_RED, mix(C_WHITE, C_SILVER, 0.35 * smoothstep(10.0, 4.0, p.y)), 1.0 - smoothstep(-0.05, 0.05, dk));
  } else if (id < 8.5) {
    P.alb = vec3(0.42, 0.43, 0.45);
    P.metal = 0.6;
  } else if (id < 9.5) {
    P.alb = vec3(0.018);
    P.gloss = 0.15;
  } else if (id < 10.5) {
    P.alb = C_WHITE * 0.95;
  } else if (id < 11.5) {
    P.alb = C_RED;
  } else if (id < 12.5) {
    P.alb = vec3(0.30, 0.30, 0.31);
    P.metal = 0.5;
  } else if (id < 13.5) {
    // spinner: black with the white spiral
    vec3 c = abs(p.x) < 20.15 ? ENG_IN : ENG_OUT;
    vec3 q = vec3(abs(p.x), p.y, p.z) - c;
    float rr = length(q.xy);
    float sp = fract(atan(q.y, q.x) / 6.2832 + rr * 1.7);
    float line = 1.0 - smoothstep(0.035, 0.07, min(sp, 1.0 - sp));
    P.alb = mix(vec3(0.025), vec3(0.85), line * smoothstep(0.03, 0.08, rr));
    P.gloss = 0.8;
  }
  return P;
}

// ---------------- lights ----------------
float flashBeacon(float phase) { return step(fract(gT * 1.0 + phase), 0.08); }
float flashStrobe() { float f = fract(gT / 1.3); return step(f, 0.035) + step(0.13, f) * step(f, 0.165); }

vec3 skyColor(vec3 d) {
  float y = d.y;
  vec3 dayHi = vec3(0.030, 0.45, 0.88), dayHor = vec3(0.085, 0.50, 0.885), dayLo = vec3(0.12, 0.54, 0.89);
  vec3 day = y > 0.0 ? mix(dayHor, dayHi, smoothstep(0.0, 0.7, y)) : mix(dayHor, dayLo, smoothstep(0.0, 0.6, -y));
  vec3 nHi = vec3(0.0025, 0.0035, 0.012), nHor = vec3(0.0065, 0.0085, 0.022), nLo = vec3(0.004, 0.005, 0.009);
  vec3 night = y > 0.0 ? mix(nHor, nHi, smoothstep(0.0, 0.6, y)) : mix(nHor, nLo, smoothstep(0.0, 0.4, -y));
  return mix(day, night, gNight);
}

vec3 envColor(vec3 d) {
  vec3 ground = mix(vec3(0.17, 0.15, 0.11), vec3(0.016, 0.012, 0.009), gNight);
  return mix(skyColor(d), ground, smoothstep(0.0, 0.35, -d.y));
}

void spotLight(inout vec3 dif, inout vec3 spe, vec3 p, vec3 n, vec3 rd, vec3 lp, vec3 ld,
               float cosOut, float cosIn, vec3 lc) {
  vec3 l = lp - p;
  float d2 = dot(l, l);
  l *= inversesqrt(d2);
  float cone = smoothstep(cosOut, cosIn, dot(-l, ld));
  if (cone <= 0.0) return;
  float ndl = max(dot(n, l), 0.0);
  float att = cone / (4.0 + d2);
  dif += lc * att * ndl;
  spe += lc * att * ndl * pow(max(dot(n, normalize(l - rd)), 0.0), 60.0);
}

void pointLight(inout vec3 dif, vec3 p, vec3 n, vec3 lp, vec3 lc) {
  vec3 l = lp - p;
  float d2 = dot(l, l);
  dif += lc * max(dot(n, l * inversesqrt(d2)), 0.0) / (0.5 + d2);
}

vec3 taxiLightPos() {
  vec3 q = vec3(0.0, -3.3, -0.25);
  q.yz = rot2(q.yz, (1.0 - gLeg) * 1.57 * 1.04);
  return q + vec3(0.0, -2.4, 5.6);
}

vec3 nightLights(vec3 p, vec3 n, vec3 rd, Paint P, float ao, float nUp, vec3 floodB, vec3 envS, float F) {
  vec3 dif = vec3(0.0), spe = vec3(0.0);
  dif += vec3(0.040, 0.050, 0.085) * (0.55 + 0.45 * nUp) * ao;            // moonlight
  dif += vec3(0.30, 0.31, 0.33) * max(dot(n, floodB), 0.0) * ao;          // fill from below
  dif += vec3(0.05, 0.035, 0.022) * (0.5 - 0.5 * nUp) * ao;
  vec3 W = vec3(1.0, 0.96, 0.90);
  for (int sgn = -1; sgn <= 1; sgn += 2) {
    float sx = float(sgn);
    // Wing-root landing lights (mounted cleanly outside the fairing on the inboard wing LE):
    // tightly collimated forward beam so it gives only a gentle grazing spill along the belly.
    if (p.x * sx > -0.2 && p.z < 19.4) {
      spotLight(dif, spe, p, n, rd, vec3(4.35 * sx, -1.95, 19.2), normalize(vec3(0.11 * sx, -0.08, -1.0)), 0.91, 0.98, W * 65.0);
    }
    // Wing inspection lights (recessed in the fuselage side, aimed strictly outboard onto the
    // wing leading edge & engine nacelles — smooth even wash with no clipped fuselage hotspot).
    if (p.x * sx > 3.68 && p.z > 17.0 && p.z < 48.0) {
      spotLight(dif, spe, p, n, rd, vec3(3.85 * sx, -0.35, 18.2), normalize(vec3(0.80 * sx, -0.14, 0.58)), 0.70, 0.94, W * 95.0);
    }
    // Tail logo floodlights (recessed in the upper horizontal stabiliser, shining up & inward
    // onto the same side of the vertical fin without spilling onto the forward fuselage).
    if (p.z > 52.0 && p.y > 1.2 && p.x * sx > -0.25) {
      spotLight(dif, spe, p, n, rd, vec3(5.6 * sx, hY(5.6) + 0.28, 65.2), normalize(vec3(-0.78 * sx, 0.62, -0.08)), 0.50, 0.86, W * 210.0);
    }
    pointLight(dif, p, n, vec3(39.75 * sx, 1.65, 52.2), vec3(8.0) * flashStrobe());
    pointLight(dif, p, n, vec3(39.75 * sx, 1.65, 45.9), sx < 0.0 ? vec3(1.2, 0.04, 0.03) : vec3(0.05, 1.1, 0.3));
  }
  if (gLeg > 0.95) {
    spotLight(dif, spe, p, n, rd, taxiLightPos(), normalize(vec3(0.0, -0.08, -1.0)), 0.86, 0.96, W * 95.0);
  }
  pointLight(dif, p, n, vec3(0.0, 4.36, 33.0), vec3(3.0, 0.05, 0.03) * flashBeacon(0.0));
  pointLight(dif, p, n, vec3(0.0, -4.72, 31.0), vec3(3.0, 0.05, 0.03) * flashBeacon(0.5));
  pointLight(dif, p, n, vec3(0.0, 1.75, 71.0), vec3(1.5) + vec3(8.0) * flashStrobe());
  vec3 specCol = mix(vec3(1.0), P.alb, P.metal);
  return P.alb * dif + specCol * (spe * 0.6 + envS * F * ao) * P.gloss;
}

// Light seen directly: a soft core and halo where the source is not hidden by the aircraft.
vec3 glarePt(vec3 ro, vec3 rd, float tHit, vec3 lp, vec3 lc, float size) {
  vec3 w = lp - ro;
  float dist = length(w);
  float tl = dot(w, rd);
  if (tl <= 0.0 || (tHit > 0.0 && tHit < dist - 0.18)) return vec3(0.0);
  float ang = sqrt(max(dist * dist - tl * tl, 0.0)) / dist;
  float x = ang / size;
  return lc * (exp(-x * x) + 0.025 / (1.0 + x * x * 1.1));
}

// Volumetric landing/taxi light cone via exact ray-cone intersection (singularity-free at all
// viewing angles, including dead head-on, with bounded optical depth so beams never blow out).
vec3 beam(vec3 ro, vec3 rd, float tMax, vec3 o, vec3 a, float tanA, vec3 lc) {
  const float R0 = 0.35;
  const float L = 110.0;
  float t0 = 0.0, t1 = tMax;
  vec3 w = ro - o;
  float dv = dot(rd, a);
  float e = dot(w, a);
  if (abs(dv) < 1e-5) {
    if (e < 0.0 || e > L) return vec3(0.0);
  } else {
    float ta = -e / dv, tb = (L - e) / dv;
    t0 = max(t0, min(ta, tb));
    t1 = min(t1, max(ta, tb));
  }
  if (t1 <= t0) return vec3(0.0);

  vec3 o0 = o - a * (R0 / tanA);
  vec3 w0 = ro - o0;
  float c2 = 1.0 / (1.0 + tanA * tanA);
  float wv = dot(w0, a);
  float qa = c2 - dv * dv;
  float qb = c2 * dot(rd, w0) - dv * wv;
  float qc = c2 * dot(w0, w0) - wv * wv;
  if (abs(qa) < 1e-5) {
    if (abs(qb) < 1e-5) {
      if (qc > 0.0) return vec3(0.0);
    } else {
      float r = -0.5 * qc / qb;
      if (qb > 0.0) t1 = min(t1, r); else t0 = max(t0, r);
    }
  } else {
    float disc = qb * qb - qa * qc;
    if (qa > 0.0) {
      if (disc <= 0.0) return vec3(0.0);
      float sq = sqrt(disc);
      t0 = max(t0, (-qb - sq) / qa);
      t1 = min(t1, (-qb + sq) / qa);
    } else if (disc > 0.0) {
      float sq = sqrt(disc);
      float r1 = (-qb + sq) / qa;
      float r2 = (-qb - sq) / qa;
      float a0 = t0, a1 = min(t1, r1);
      float b0 = max(t0, r2), b1 = t1;
      if (a1 - a0 > b1 - b0) { t0 = a0; t1 = a1; } else { t0 = b0; t1 = b1; }
    }
  }
  if (t1 <= t0) return vec3(0.0);

  float dt = (t1 - t0) / 14.0;
  float acc = 0.0;
  for (int i = 0; i < 14; i++) {
    vec3 v = ro + rd * (t0 + (float(i) + 0.5) * dt) - o;
    float along = dot(v, a);
    if (along > 0.0) {
      float width = along * tanA + R0;
      float rad2 = max(dot(v, v) - along * along, 0.0);
      float edge = exp(-3.2 * rad2 / (width * width));
      float nearFade = smoothstep(0.0, 2.5, along);
      acc += edge * nearFade / (2.5 + width * width) * exp(-along / 65.0);
    }
  }
  float tau = acc * dt;
  float phase = 0.55 + 0.45 * pow(max(dot(-rd, a), 0.0), 3.0);
  // Soft optical-depth saturation keeps the beam translucent even when viewed head-on
  return lc * (1.0 - exp(-tau * phase));
}

vec3 airLights(vec3 ro, vec3 rd, float tHit) {
  vec3 c = vec3(0.0);
  float tMax = tHit > 0.0 ? tHit : 2000.0;
  vec3 W = vec3(0.95, 0.95, 1.0);
  float n = gNight;
  for (int sgn = -1; sgn <= 1; sgn += 2) {
    float sx = float(sgn);
    vec3 lp = vec3(4.35 * sx, -1.95, 19.2);
    vec3 ld = normalize(vec3(0.06 * sx, -0.08, -1.0));
    if (n > 0.01) c += n * beam(ro, rd, tMax, lp, ld, 0.14, W * 0.24);
    float facing = smoothstep(0.60, 0.98, dot(-rd, ld));
    // Landing light bulb is recessed facing forward; dim sharply when viewed from behind
    float visL = smoothstep(-0.15, 0.25, dot(-rd, ld));
    c += glarePt(ro, rd, tHit, lp, W * (0.45 + 1.8 * facing) * visL * n, 0.0024 + 0.0050 * facing);
    // Wing inspection bulb is recessed in the fuselage side (visible from the outboard side)
    float visW = smoothstep(-0.05, 0.35, -rd.x * sx);
    c += glarePt(ro, rd, tHit, vec3(3.68 * sx, -0.45, 19.6), W * 0.40 * visW * n, 0.0014);
    // Logo floodlight is recessed in the upper tailplane (visible from above, not beneath)
    float visLogo = smoothstep(-0.05, 0.30, -rd.y);
    c += glarePt(ro, rd, tHit, vec3(5.6 * sx, hY(5.6) + 0.28, 65.2), W * 0.45 * visLogo * n, 0.0018);
    vec3 nav = sx < 0.0 ? vec3(1.0, 0.03, 0.02) : vec3(0.04, 1.0, 0.25);
    c += glarePt(ro, rd, tHit, vec3(39.8 * sx, 1.65, 45.85), nav * mix(0.35, 1.6, n), mix(0.0015, 0.003, n));
    c += glarePt(ro, rd, tHit, vec3(39.8 * sx, 1.65, 52.25), vec3(5.0) * flashStrobe(), mix(0.0025, 0.004, n));
  }
  if (gLeg > 0.95) {
    vec3 tp = taxiLightPos();
    vec3 td = normalize(vec3(0.0, -0.08, -1.0));
    if (n > 0.01) c += n * beam(ro, rd, tMax, tp, td, 0.16, W * 0.22);
    float facing = smoothstep(0.60, 0.98, dot(-rd, td));
    float visT = smoothstep(-0.15, 0.25, dot(-rd, td));
    c += glarePt(ro, rd, tHit, tp, W * (0.35 + 1.8 * facing) * visT * n, 0.0026 + 0.0052 * facing);
  }
  vec3 red = vec3(1.0, 0.04, 0.03);
  float bs = mix(0.0025, 0.006, n);
  c += glarePt(ro, rd, tHit, vec3(0.0, 4.4, 33.0), red * mix(1.2, 2.5, n) * flashBeacon(0.0), bs);
  c += glarePt(ro, rd, tHit, vec3(0.0, -4.76, 31.0), red * mix(1.2, 2.5, n) * flashBeacon(0.5), bs);
  c += glarePt(ro, rd, tHit, vec3(0.0, 1.75, 71.05), vec3(0.9) * mix(0.3, 1.4, n) + vec3(5.0) * flashStrobe(), mix(0.0015, 0.003, n));
  return c;
}

// ---------------- render ----------------
vec3 softClip(vec3 c) {
  return mix(c, 0.8 + 0.2 * (1.0 - exp(-(c - 0.8) / 0.2)), step(0.8, c));
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec4 s0 = texelFetch(iChannel0, ivec2(0, 0), 0);
  vec4 s1 = texelFetch(iChannel0, ivec2(1, 0), 0);
  vec4 s2 = texelFetch(iChannel0, ivec2(2, 0), 0);
  gT = iTime;
  gLeg = smoothstep(0.12, 0.88, s0.x);
  gDoor = smoothstep(0.0, 0.12, s0.x) * (1.0 - smoothstep(0.88, 1.0, s0.x));
  gNight = smoothstep(0.0, 1.0, s0.z);
  gFlap = smoothstep(0.0, 1.0, s2.x);
  float roll = clamp(s1.z, -1.0, 1.0);
  gAilR = -roll * AIL_MAX;
  gAilL = roll * AIL_MAX;
  gSplR = max(roll, 0.0) * SPL_MAX;
  gSplL = max(-roll, 0.0) * SPL_MAX;
  gElev = -clamp(s1.w, -1.0, 1.0) * ELEV_MAX;
  gThs = s2.y;
  gRud = clamp(s2.z, -1.0, 1.0) * RUD_MAX;

  // Camera ray in cube units: through the live cube's face, or the lab preview's own camera.
  vec3 roC, rdC, camC;
  if (iCubeMapping.y > 0.5) {
    roC = ghostCubePos(fragCoord);
    rdC = ghostCubeRayDir(fragCoord);
    camC = transpose(iCubeView) * vec3(0.0, 0.0, 1.0);
  } else {
    vec2 uv = (fragCoord - 0.5 * iResolution.xy) / min(iResolution.x, iResolution.y);
    mat3 viewM = iCubeView;
    if (iCubeMapping.w < 0.5) viewM = rotX(31.0 * DEG) * viewM;   // the live cube's starting pitch
    mat3 invV = transpose(viewM);
    roC = invV * vec3(0.0, 0.0, 5.9);
    camC = invV * vec3(0.0, 0.0, 1.0);
    rdC = invV * normalize(vec3(uv + vec2(-0.045, 0.035), -3.0));
  }
  // World-upright scene (Gravity setting), metres.
  // Scene frame: world up from the gravity frame (cube up when Gravity is off) and the cube's own
  // horizontal axes, so the aircraft stays level yet turns whenever the cube spins.
  mat3 G = iCubeGravityFrame;
  vec3 upC = normalize(vec3(G[0][1], G[1][1], G[2][1]));
  vec3 ax = vec3(1.0, 0.0, 0.0) - upC * upC.x;
  vec3 bz = cross(upC, vec3(0.0, 0.0, 1.0) - upC * upC.z);
  vec3 ref = ax + bz;
  if (dot(ref, ref) < 0.04) ref = dot(ax, ax) > dot(bz, bz) ? ax : bz;
  vec3 xs = normalize(ref);
  mat3 Sc = transpose(mat3(xs, upC, cross(xs, upC)));
  vec3 roS = Sc * roC * CUBE_M;
  vec3 rdS = normalize(Sc * rdC);

  float heading = iCubeMapping.w > 0.5 ? HEADING_LIVE : HEADING;
  float bank = s1.x + 0.6 * DEG * sin(gT * 0.37);
  float pitch = s1.y + 0.4 * DEG * sin(gT * 0.53 + 1.3);
  mat3 Rm = rotY(heading) * rotX(pitch) * rotZ(-bank);
  mat3 Rt = transpose(Rm);
  vec3 ro = Rt * (roS - vec3(0.0, 0.35 * sin(gT * 0.41), 0.0)) + PIVOT;
  vec3 rd = Rt * rdS;
  // Sun and night fill stay where they are relative to the viewer, so the side facing you is lit.
  vec3 camS = Sc * camC;
  mat3 Rsun = rotY(atan(camS.x, camS.z));
  vec3 sunB = Rt * (Rsun * normalize(SUN_DIR));
  vec3 floodB = Rt * (Rsun * normalize(FLOOD_DIR));
  vec3 upB = Rt * vec3(0.0, 1.0, 0.0);

  // Bounding box of the aircraft, then sphere-trace.
  vec3 bmin = vec3(-41.8, -8.6, -0.6), bmax = vec3(41.8, 18.2, 74.2);
  vec3 rdSafe = vec3(abs(rd.x) < 1e-6 ? 1e-6 : rd.x, abs(rd.y) < 1e-6 ? 1e-6 : rd.y, abs(rd.z) < 1e-6 ? 1e-6 : rd.z);
  vec3 ta = (bmin - ro) / rdSafe, tb = (bmax - ro) / rdSafe;
  vec3 tmn = min(ta, tb), tmx = max(ta, tb);
  float tn = max(max(max(tmn.x, tmn.y), tmn.z), 0.0);
  float tf = min(min(tmx.x, tmx.y), tmx.z);
  float tHit = -1.0;
  float mat = 0.0;
  if (tf > tn) {
    float t = tn;
    for (int i = 0; i < 200; i++) {
      vec2 h = map(ro + rd * t);
      if (h.x < 0.0002 * t + 0.002) { tHit = t; mat = h.y; break; }
      t += h.x * 0.9;
      if (t > tf) break;
    }
  }

  vec3 col;
  if (tHit > 0.0) {
    vec3 p = ro + rd * tHit;
    vec3 n = calcNormal(p, tHit);
    Paint P = paintAt(p, n, mat);
    float nUp = dot(n, upB);
    float ao = ambOcc(p, n);
    float ndv = max(dot(n, -rd), 0.0);
    float F = 0.04 + 0.96 * pow(1.0 - ndv, 5.0);
    vec3 refl = reflect(rd, n);
    vec3 envS = envColor(Rm * refl);
    vec3 specCol = mix(vec3(1.0), P.alb, P.metal);
    col = vec3(0.0);
    if (gNight < 0.999) {
      float ndl = max(dot(n, sunB), 0.0);
      float sh = ndl > 0.0 ? softShadow(p + n * 0.05, sunB) : 0.0;
      vec3 sunCol = vec3(1.0, 0.96, 0.90) * 2.4;
      vec3 sky = vec3(0.20, 0.42, 0.85) * 0.75 * (0.5 + 0.5 * nUp);
      vec3 bounce = vec3(0.50, 0.42, 0.30) * 0.42 * (0.5 - 0.5 * nUp);
      vec3 dif = P.alb * (sunCol * ndl * sh + (sky + bounce) * ao);
      float hl = pow(max(dot(refl, sunB), 0.0), 90.0) * 1.4 * sh;
      vec3 spc = specCol * (envS * mix(F, 0.8, P.metal) * ao + sunCol * hl * mix(0.05, 1.0, F)) * P.gloss;
      col += (1.0 - gNight) * (dif + spc);
    }
    if (gNight > 0.001) col += gNight * nightLights(p, n, rd, P, ao, nUp, floodB, envS, F);
    col += P.emit;
  } else {
    col = skyColor(rdS);
  }
  col += airLights(ro, rd, tHit);

  col = pow(softClip(max(col, 0.0)), vec3(1.0 / 2.2));
  fragColor = vec4(col, 1.0);
}
`;
