// "a380 ocean" preset for the Shader Sticker Lab: the a380 preset's aircraft flying over a vast blue
// ocean with cumulus below it, in the Ocean preset's whole-cube cutaway. The cube is a window that
// follows the aircraft: in the air it looks through to the sea and clouds, at the surface it is a cut
// block of ocean, and when the aircraft dives the waterline climbs the cube until it is all under water.
//
// Passes:
//   Common    the a380 preset's constants, then the world: scale, flight and water numbers, Seascape's
//             wave height, the cloud field, a rough solid of the aircraft for the water.
//   Buffer A  state: gear, night, controls (as the a380 preset) plus the flight and water physics,
//             the camera that follows the aircraft and the wave window's scroll.
//   Buffer B  the water's reaction: a height-field wave simulation around the aircraft with foam and
//             spray, pushed by the aircraft's hull wherever it meets the surface.
//   Buffer C  the clouds near the cube, drawn once a frame as the cube's camera sees them.
//   Image     the a380 preset's aircraft (its model code is reused as it stands) in the ocean scene,
//             with the clouds looked up in Buffer C's picture.
//
// Sources:
// - The aircraft: ./a380-shader.ts (see its header for the livery, model and Airbus references).
// - The cutaway block, wave-driven caustics and light shafts: the lab's Ocean preset.
// - The wave surface is "Seascape" by Alexander Alekseev aka TDM, 2014
//   (https://www.shadertoy.com/view/Ms2SD1), as commented by bteitler and recoloured by
//   CaliCoastReplay, 2016. License: Creative Commons Attribution-NonCommercial-ShareAlike 3.0 Unported.

import { A380_COMMON, A380_IMAGE } from './a380-shader';

// The a380 preset's Image pass up to its own render section: the aircraft's signed distances, livery,
// lights and helpers. Reused as it stands, so changes to the aircraft show up here too.
const RENDER_MARK = '// ---------------- render ----------------';
const renderAt = A380_IMAGE.indexOf(RENDER_MARK);
const A380_MODEL = renderAt > 0
  ? A380_IMAGE.slice(0, renderAt)
  : A380_IMAGE.replace(/void\s+mainImage\s*\([\s\S]*$/, '');

const OCEAN_COMMON = `
// ---------------------------------------------------------------------------------------------
// a380 ocean: the world the aircraft flies in (metres, y up, mean sea level at y = 0).
// Buffer A, row 0, after the three texels above:
//   texel 3: xyz position of the aircraft's pivot (world), w heading (rad)
//   texel 4: xyz velocity (m/s), w how far under it is (0 airborne .. 1 fully under water)
//   texel 5: xyz the point the cube is centred on, w throttle from the pitch keys (0..1)
//   texel 6: xyz that point's velocity, w cloud density at the aircraft
//   texel 7: xy centre of the wave window (world xz, whole texels), zw its scroll this frame (texels)
//   texel 8: x pitch and y bank from the waves it floats on (rad), zw gravity-frame yaw fix (cos, sin)
//   texel 10: x sunlight reaching the aircraft through the clouds (0..1), y recent splashing (1, fading over ~12 s),
//             zw how far the world has been wrapped (m): added back for the clouds, which must not jump
//   texel 9: x 1 once initialised, y the force the water takes from it (m/s^2: drag plus thrust in the water),
//            z speed (m/s), w how much of it touches the water

const float OC_CUBE_M = 112.0;                 // metres per cube unit (the a380 preset uses 45: the aircraft is 2.5x smaller)
const vec3  OC_PIVOT = vec3(0.0, -0.4, 35.0);  // body point the attitude turns about
const float OC_HEADING = -111.0 * DEG;         // the aircraft's yaw inside the cube: 3/4 front view from the starting view

// Flight
const float OC_START_ALT = 1400.0;
const float OC_CEILING = 30000.0;              // it can climb to the edge of space, where the sky goes dark
// Above OC_FAST_ALT everything speeds up with height (flight speed, climb and descent), so the climb to
// the ceiling takes about a minute and a half and the sea still seems to pass below at the same rate.
const float OC_FAST_ALT = 2500.0;
const float OC_V_CRUISE = 100.0;               // m/s
const float OC_V_APPROACH = 72.0;              // with the gear and flaps down
const float OC_PITCH_RATE_AIR = 9.0 * DEG;
const float OC_PITCH_RATE_WATER = 16.0 * DEG;
const float OC_PITCH_MIN_AIR = -35.0 * DEG;
const float OC_PITCH_WATER = 60.0 * DEG;       // nose up or down, under water
const float OC_TURN_GAIN = 2.0;                // turn rate against a real coordinated turn
const float OC_THRUST_AIR = 25.0;              // m/s^2
const float OC_THRUST_WATER = 30.0;            // with a pitch key held: about 32 m/s flat out near the surface,
                                               // and faster the deeper it is (see deepFast in Buffer A)
// Water
const float OC_DRAG_SUB = 0.03;                // 1/m, quadratic, fully under: 100 m/s is gone in a fuselage length
const float OC_DRAG_TOUCH = 0.0015;            // engines and belly skimming
const float OC_FLOAT_D = -1.6;                 // it floats with the pivot this far above the water (negative: above)
const float OC_BUOYANCY = 4.5;                 // m/s^2; with the drag it rises at 3 to 4 m/s
const float OC_FLOAT_PITCH = 1.5 * DEG;
const float OC_FLOOR = 2400.0;                 // depth of the seabed. Daylight is gone by about 400 m; from there
                                               // down it is dark but for the aircraft's lamps. Flat out, nose
                                               // down, the dive takes about half a minute.
const float OC_WRAP = 32768.0;                 // the world repeats this far from the origin (keeps float precision)

// Water optics (linear RGB, per metre), tuned for a clear, vibrant blue sea at this scale
const vec3 W_ABS = vec3(0.0100, 0.0034, 0.0021);         // loss along a sight line
const vec3 W_KD = vec3(0.045, 0.0130, 0.0085);           // how fast daylight dies with depth
const vec3 W_SCAT = vec3(0.00007, 0.00040, 0.00170);     // daylight scattered back per metre
const vec3 W_ABYSS = vec3(0.0);                           // the deepest water is pitch black

// Wave simulation window (Buffer B): SIM_N x SIM_N texels of SIM_DX metres, centred on the cube
const int   SIM_N = 384;
const float SIM_DX = 1.0;
const float SIM_C = 13.0;                      // ripple speed, m/s (needs SIM_C * dt / SIM_DX < 0.7)
// Within this height of the seabed the same window holds the sand's reaction instead of the water's
// (the two are 2 km apart, so only one is ever in play).
const float OC_SAND_ZONE = 700.0;

float ocSpeedScale(float alt) { return 1.0 + max(alt - OC_FAST_ALT, 0.0) / 800.0; }

mat3 ocRotX(float a) { float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
mat3 ocRotY(float a) { float c = cos(a), s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }
mat3 ocRotZ(float a) { float c = cos(a), s = sin(a); return mat3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0); }
// Body -> world rotation. Heading 0 flies toward -z; + pitch is nose up, + bank is right wing down.
mat3 ocAttitude(float heading, float pitch, float bank) { return ocRotY(heading) * ocRotX(pitch) * ocRotZ(-bank); }

// How far below its pivot the airframe's lowest point hangs (m), for a pitch and a bank: the nacelles
// when it is level, the nose in a dive, the tail cone pitched up, a wingtip in a bank, the wheels when
// the gear is down (gear 0 up .. 1 down). Points are relative to the pivot, x right, y up, z aft, each
// less the radius of what is there.
float ocLowest(float pitch, float bank, float gear) {
  mat3 M = ocRotX(pitch) * ocRotZ(-bank);
  float lo = (M * vec3(0.0, -0.4, -33.5)).y - 1.8;                  // nose
  lo = min(lo, (M * vec3(0.0, 0.4, -27.0)).y - 3.9);                // belly, forward
  lo = min(lo, (M * vec3(0.0, 0.4, 22.0)).y - 3.9);                 // belly, aft
  lo = min(lo, (M * vec3(0.0, 2.0, 34.5)).y - 2.0);                 // tail cone
  lo = min(lo, min((M * vec3(39.6, 1.9, 14.0)).y, (M * vec3(-39.6, 1.9, 14.0)).y) - 0.3);              // wingtips
  lo = min(lo, min((M * vec3(15.0, -2.95, -11.0)).y, (M * vec3(-15.0, -2.95, -11.0)).y) - 1.95);       // inner nacelles
  lo = min(lo, min((M * vec3(25.3, -2.05, -2.5)).y, (M * vec3(-25.3, -2.05, -2.5)).y) - 1.95);         // outer nacelles
  lo = min(lo, min((M * vec3(0.0, -7.0 * gear, 2.0)).y, (M * vec3(0.0, -7.0 * gear, -27.0)).y) - 0.4); // wheels
  return -lo;
}

// ---- Ocean surface: Seascape's height field, in metres ----
const float SEA_M = 4.5;                       // metres per Seascape unit: the main swell is about 60 m long
const float SEA_MID = 0.15;                    // Seascape height that sits at mean sea level
const int   SEA_ITER_GEOMETRY = 2;
const float SEA_HEIGHT = 0.5;
const float SEA_CHOPPY = 3.0;
const float SEA_SPEED = 1.9;
const float SEA_FREQ = 0.24;
const mat2  SEA_OCTAVE_M = mat2(1.7, 1.2, -1.2, 1.4);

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

// Seascape's coarse height (map) at sea-space uv.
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

// Height of the undisturbed sea above mean level at world xz, metres (about -0.7 .. 2.2).
float seaHeightM(vec2 xz, float t) {
  return (seaHeight(xz / SEA_M, t) - SEA_MID) * SEA_M;
}

// ---- Noise from the lab's 256 x 256 white-noise texture (bilinear, repeating) ----
float ocN2(sampler2D tex, vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return textureLod(tex, (i + f + 0.5) / 256.0, 0.0).r;
}

float ocN3(sampler2D tex, vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 uv = i.xy + f.xy + i.z * vec2(37.0, 17.0);
  float a = textureLod(tex, (uv + 0.5) / 256.0, 0.0).r;
  float b = textureLod(tex, (uv + vec2(37.0, 17.0) + 0.5) / 256.0, 0.0).r;
  return mix(a, b, f.z);
}

// ---- The view, shared by the image and the cloud pass ----
// Toward the sun, relative to the viewer (x right, y up, z toward the viewer): out to the viewer's right
// and a little beyond the scene, 30 degrees up. Low side light: the clouds' crowns and right flanks are
// bright, the sides facing the viewer and the left flanks in deep shade, which is what gives them their
// shape. (The aircraft gets a fill light from the viewer's side to go with it: see shadePlane.)
const vec3 OC_SUN_DIR = vec3(0.853, 0.500, -0.150);

// Lab preview: stand in for the live cube, whose Axis tilt turns world-up about the screen's horizontal
// from the 31-degree starting view. Rebuilds the cube -> scene frame from the simulator's gravity frame
// (labV: the preview's own view, the starting view times the simulator's).
mat3 ocLabFrame(mat3 labV, mat3 view, mat3 G) {
  vec3 upL = normalize(transpose(labV) * (ocRotX(31.0 * DEG) * (view * vec3(G[0][1], G[1][1], G[2][1]))));
  vec3 ax = vec3(1.0, 0.0, 0.0) - upL * upL.x;
  vec3 bz = cross(upL, vec3(0.0, 0.0, 1.0) - upL * upL.z);
  vec3 ref = ax + bz;
  if (dot(ref, ref) < 0.04) ref = dot(ax, ax) > dot(bz, bz) ? ax : bz;
  vec3 xs = normalize(ref);
  return transpose(mat3(xs, upL, cross(xs, upL)));
}

// The colour of the haze on the horizon (altF 0 at sea level .. 1 at the edge of space; night 0..1).
vec3 ocHorizonCol(float altF, float night) {
  return mix(mix(vec3(0.30, 0.52, 0.80), vec3(0.16, 0.66, 0.92), altF), vec3(0.0065, 0.0085, 0.022), night);
}

// Two values in one float of a buffer: a in 0..2 (to 1/2048), b in 0..1.
float ocPack(float a, float b) { return floor(clamp(a, 0.0, 1.999) * 2048.0) + clamp(b, 0.0, 1.0) * 0.998; }
vec2 ocUnpack(float v) { float f = floor(v); return vec2(f / 2048.0, (v - f) / 0.998); }

// ---- The aircraft's outline from above, for the shadow it throws on the clouds ----
// Body metres in the wing plane (x right, y aft): negative inside. (The a380 preset's planform.)
float ocSeg2(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0));
}
float ocPlanform(vec2 q) {
  float x = abs(q.x);
  float d = ocSeg2(vec2(x, q.y), vec2(0.0, 4.5), vec2(0.0, 66.0)) - 3.5;
  float o = max(x - 3.6, 0.0);
  float wte = x < 11.9 ? 37.5 + max(x - 3.8, 0.0) * 0.2346 : 39.40 + (x - 11.9) * 0.4513;
  d = min(d, max(max(18.9 + o * 0.757 - q.y, q.y - wte), x - 39.6));
  d = min(d, max(max(59.5 + o * 0.80 - q.y, q.y - (68.8 + o * 0.336)), x - 15.2));
  d = min(d, ocSeg2(vec2(x, q.y), vec2(15.0, 23.0), vec2(15.0, 29.5)) - 1.9);
  d = min(d, ocSeg2(vec2(x, q.y), vec2(25.3, 31.5), vec2(25.3, 38.0)) - 1.9);
  return d;
}
// 0 in the aircraft's shadow, 1 in the sun, for a point in body coordinates (sunB: toward the sun, body).
float ocPlaneShade(vec3 q, vec3 sunB) {
  if (sunB.y < 0.12) return 1.0;
  float lam = (-1.2 - q.y) / sunB.y;
  if (lam <= 0.0 || lam > 2500.0) return 1.0;
  float soft = 0.5 + 0.0093 * lam;
  vec2 pp = (q + sunB * lam).xz;
  vec2 c = pp - vec2(0.0, 36.0);
  if (dot(c, c) > (46.0 + soft) * (46.0 + soft)) return 1.0;
  float s = smoothstep(-soft, soft, ocPlanform(pp));
  return mix(s, 1.0, smoothstep(600.0, 2500.0, lam));
}

// ---- Clouds: cumulus with flat bases at CL_BASE and heaped tops up to CL_TOP ----
const float CL_BASE = 380.0;
const float CL_TOP = 720.0;
const float CL_CELL = 300.0;                   // metres per cell of the cover noise
const vec2  CL_WIND = vec2(5.0, 2.0);          // m/s
const float CL_NEAR = 6000.0;                  // clouds are drawn in the round out to here (horizontal metres) ...
const float CL_FAR = 9000.0;                   // ... and gone by here, so the far sea shows, meeting the sky;
                                               // from high up a flat layer takes over

// Signed cover in x: above 0 over a cloud (near 1 at the core of the biggest heaps); below 0 in clear sky,
// where its size says how far off the nearest cloud can be (it changes by at most about CL_LIP per metre).
// In y, how big the cloud here is overall (about 0 a small puff .. 1 a big heap).
const float CL_LIP = 0.0076;    // (steeper only in rare spots, where a thin sliver of cloud may be stepped over)
// Clear lanes and busier patches, a couple of km across: 0..1, shifting the cover up or down.
float cloudLanes(sampler2D tex, vec2 xz, float t) {
  return ocN2(tex, (xz + CL_WIND * t) / CL_CELL * 0.17 + 40.0);
}
// (lanes: cloudLanes somewhere near; it changes so slowly that one value does for a whole sight line)
vec2 cloudCoverRaw(sampler2D tex, vec2 xz, float t, float lanes) {
  vec2 q = (xz + CL_WIND * t) / CL_CELL;
  float n = 0.60 * ocN2(tex, q) + (lanes - 0.5) * 0.20 - 0.575;
  float bulk = (n + 0.20) / 0.30;
  if (n < -0.46) return vec2((n + 0.40) / 0.30, bulk);     // the finer octave cannot make up the difference
  n += 0.40 * ocN2(tex, q * 2.13 + 11.7);
  return vec2(n / 0.30, bulk);
}
vec2 cloudCoverRaw(sampler2D tex, vec2 xz, float t) { return cloudCoverRaw(tex, xz, t, cloudLanes(tex, xz, t)); }
float cloudCover(sampler2D tex, vec2 xz, float t) { return clamp(cloudCoverRaw(tex, xz, t).x, 0.0, 1.0); }

// A cloud's hull: the solid between its flat base and a top that depends only on the cover r under it
// (0 at the rim), as a fraction of CL_TOP - CL_BASE. It rises steeply from the rim and ever more gently
// further in, so a small cloud is a low mound and a big one a broad heap, not a tower. The cloud itself
// is this hull with billows eaten into it (the cloud pass), so it never reaches outside.
float cloudHull(float r) { return sqrt(clamp(r, 0.0, 1.2) / 1.2); }

// Cloud density 0..1 at a world point (for the mist around the aircraft).
float cloudDensity(sampler2D tex, vec3 p, float t) {
  float hf = (p.y - CL_BASE) / (CL_TOP - CL_BASE);
  if (hf <= 0.0 || hf >= 1.0) return 0.0;
  vec2 rb = cloudCoverRaw(tex, p.xz, t);
  if (rb.x <= 0.0) return 0.0;
  return smoothstep(0.0, 0.07, cloudHull(rb.x) - hf) * smoothstep(0.0, 0.03, hf);
}

// ---- A rough solid of the aircraft (body metres) for the water: fuselage, wing and tail slabs, nacelles ----
float ocCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

float hullProxy(vec3 q) {
  float x = abs(q.x);
  vec3 m = vec3(x, q.y, q.z);
  float d = ocCapsule(q, vec3(0.0, 0.0, 5.0), vec3(0.0, 0.0, 57.0), 3.9);
  d = min(d, ocCapsule(q, vec3(0.0, 0.4, 57.0), vec3(0.0, 1.6, 69.5), 2.0));
  float o = max(x - 3.6, 0.0);
  float le = 18.9 + o * 0.757;
  float te = x < 11.9 ? 37.5 + max(x - 3.8, 0.0) * 0.2346 : 39.40 + (x - 11.9) * 0.4513;
  float th = mix(1.0, 0.25, clamp(o / 36.0, 0.0, 1.0));
  d = min(d, max(max(abs(q.y + 2.0 - o * 0.098) - th, max(le - q.z, q.z - te) * 0.8), x - 39.6));
  d = min(d, ocCapsule(m, vec3(15.0, -3.35, 24.0), vec3(15.0, -3.35, 29.0), 1.95));
  d = min(d, ocCapsule(m, vec3(25.3, -2.45, 32.5), vec3(25.3, -2.45, 37.5), 1.95));
  d = min(d, max(max(abs(q.y - 1.3 - o * 0.112) - 0.35, max(59.5 + o * 0.80 - q.z, q.z - 68.8 - o * 0.336)), x - 15.2));
  float fle = q.y > 4.86 ? 56.0 + (q.y - 4.86) * 0.955 : 56.0 - (4.86 - q.y) * 2.4;
  float fte = 66.96 + (q.y - 4.86) * 0.449;
  d = min(d, max(max(x - 0.5, max(fle - q.z, q.z - fte)), max(q.y - 17.5, 2.2 - q.y)));
  return d;
}
`;

export const A380_OCEAN_COMMON = `${A380_COMMON}${OCEAN_COMMON}`;

export const A380_OCEAN_BUFFER_A = `// a380 ocean state: the a380 preset's controls, then the flight and the water.
//   Space    landing gear (the flaps and slats follow)
//   Click    day / night
//   Arrows   Left/Right roll and turn. Up/Down pitch: in the air it climbs and dives; in the water a
//            held pitch key also runs the engines, so nose down dives and nose up takes off.
// iChannel0: this buffer (previous frame), iChannel1: keyboard, iChannel2: noise (the cloud field).

float keyHeld(int k) { return texelFetch(iChannel1, ivec2(k, 0), 0).x; }
float keyHit(int k) { return texelFetch(iChannel1, ivec2(k, 1), 0).x; }
float toward(float v, float target, float stepSize) { return v + clamp(target - v, -stepSize, stepSize); }

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  ivec2 px = ivec2(fragCoord);
  if (px.y > 0 || px.x > 12) { fragColor = vec4(0.0); return; }
  vec4 s0 = texelFetch(iChannel0, ivec2(0, 0), 0);
  vec4 s1 = texelFetch(iChannel0, ivec2(1, 0), 0);
  vec4 s2 = texelFetch(iChannel0, ivec2(2, 0), 0);
  vec4 s3 = texelFetch(iChannel0, ivec2(3, 0), 0);
  vec4 s4 = texelFetch(iChannel0, ivec2(4, 0), 0);
  vec4 s5 = texelFetch(iChannel0, ivec2(5, 0), 0);
  vec4 s6 = texelFetch(iChannel0, ivec2(6, 0), 0);
  vec4 s7 = texelFetch(iChannel0, ivec2(7, 0), 0);
  vec4 s8 = texelFetch(iChannel0, ivec2(8, 0), 0);
  vec4 s9 = texelFetch(iChannel0, ivec2(9, 0), 0);
  vec4 s10 = texelFetch(iChannel0, ivec2(10, 0), 0);
  vec4 s11 = texelFetch(iChannel0, ivec2(11, 0), 0);      // the seabed: x how far it is dug in (m), y silt in
                                                         // the water (0..1.5), z resting on the bed (0/1),
                                                         // w seconds before the engines can start to free it
  vec4 s12 = texelFetch(iChannel0, ivec2(12, 0), 0);      // its last blow on the seabed: x how hard (0..1),
                                                         // y seconds since, zw where (world xz)
  bool fresh = iFrame == 0 || s9.x < 0.5;
  if (fresh) {
    s0 = vec4(0.0); s1 = vec4(0.0); s2 = vec4(0.0);
    s3 = vec4(0.0, OC_START_ALT, 0.0, 0.0);
    s4 = vec4(0.0, 0.0, -OC_V_CRUISE, 0.0);
    s5 = vec4(s3.xyz, 0.0);
    s6 = vec4(s4.xyz, 0.0);
    s7 = vec4(0.0);
    s8 = vec4(0.0, 0.0, 1.0, 0.0);
    s9 = vec4(1.0, 0.0, OC_V_CRUISE, 0.0);
    s10 = vec4(1.0, 0.0, 0.0, 0.0);
    s11 = vec4(0.0);
    s12 = vec4(0.0, 1000.0, 0.0, 0.0);
  }
  float dt = clamp(iTimeDelta, 0.0, 1.0 / 30.0);
  float t = iTime;

  // ---- gear, night, sticks (as the a380 preset) ----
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
  float thr = s5.w + ((abs(pitchIn) > 0.5 ? 1.0 : 0.0) - s5.w) * (1.0 - exp(-dt / 0.35));

  vec3 pos = s3.xyz;
  float psi = s3.w;
  vec3 vel = s4.xyz;
  float bank = s1.x, pitch = s1.y;
  float speed = length(vel);

  // ---- the water under the aircraft ----
  vec2 fwdH = vec2(-sin(psi), -cos(psi));
  vec2 rightH = vec2(cos(psi), -sin(psi));
  float hC = seaHeightM(pos.xz, t);
  float hN = seaHeightM(pos.xz + fwdH * 28.0, t), hT = seaHeightM(pos.xz - fwdH * 28.0, t);
  float hR = seaHeightM(pos.xz + rightH * 22.0, t), hL = seaHeightM(pos.xz - rightH * 22.0, t);
  float hw = (2.0 * hC + hN + hT + hR + hL) / 6.0;
  float d = hw - pos.y;                              // how far the pivot is below the surface
  float sub = smoothstep(-4.2, 4.6, d);              // 0 clear of the water .. 1 fully under
  // the lowest point of the airframe below the pivot: nacelles, a wingtip in a bank, the nose in a dive
  float low = max(max(4.9, 38.0 * abs(sin(bank)) - 1.0), 30.0 * abs(sin(pitch)) + 1.0);
  float touch = smoothstep(-low - 0.5, -low + 2.0, d);
  float wetCtl = smoothstep(0.3, 0.8, sub);          // the controls and limits change to the water's
  float wetV = smoothstep(0.0, 0.2, sub);
  float flyF = smoothstep(32.0, 62.0, speed);        // enough airspeed for the wings to carry it
  float fast = ocSpeedScale(pos.y);                  // high up, everything runs faster

  // ---- attitude ----
  // Roll-rate demand; with the stick released the bank holds, and beyond 33 degrees it eases back.
  bank += s1.z * MAX_ROLL_RATE * mix(1.0, 1.6, wetCtl) * dt;
  if (abs(rollIn) < 0.5 && abs(bank) > BANK_NEUTRAL) {
    bank = sign(bank) * max(BANK_NEUTRAL, abs(bank) - 5.0 * DEG * dt);
  }
  bank = clamp(bank, -BANK_MAX, BANK_MAX);
  pitch += s1.w * mix(OC_PITCH_RATE_AIR, OC_PITCH_RATE_WATER, wetCtl) * dt;
  float pHi = mix(PITCH_MAX, OC_PITCH_WATER, wetCtl);
  float pLo = mix(OC_PITCH_MIN_AIR, -OC_PITCH_WATER, wetCtl);
  pHi = mix(pHi, 0.0, smoothstep(OC_CEILING * 0.86, OC_CEILING, pos.y));    // levels off at the ceiling
  if (pitch > pHi) pitch = max(pHi, pitch - 30.0 * DEG * dt);
  if (pitch < pLo) pitch = min(pLo, pitch + 30.0 * DEG * dt);
  // The water levels it: hard while it ploughs in, gently while it floats or drifts under.
  float settle = wetV * mix(1.0, 0.35, smoothstep(0.85, 1.0, sub)) * (0.7 + speed * 0.03);
  if (abs(pitchIn) < 0.5) pitch += (OC_FLOAT_PITCH * (1.0 - wetCtl) - pitch) * (1.0 - exp(-dt * settle));
  if (abs(rollIn) < 0.5) bank -= bank * (1.0 - exp(-dt * settle * 1.2));

  // Banking turns it: wings in the air, wings as hydroplanes under water.
  float turnAuth = max(flyF * (1.0 - sub), wetCtl * smoothstep(2.0, 12.0, speed));
  psi -= OC_TURN_GAIN * 9.81 * tan(bank) / max(speed / fast, 45.0) * turnAuth * dt;
  if (psi > PI) psi -= 2.0 * PI;
  if (psi < -PI) psi += 2.0 * PI;

  // ---- forces ----
  vec3 fwd = ocRotY(psi) * vec3(0.0, sin(pitch), -cos(pitch));
  float vTarget = (mix(OC_V_CRUISE, OC_V_APPROACH, s2.x) - 35.0 * sin(pitch)) * fast;   // faster in a dive
  float airAuth = max(1.0 - smoothstep(0.03, 0.15, sub), thr);   // auto-thrust idles once the belly is in
  float aAir = clamp((vTarget - dot(vel, fwd)) * 1.2, -6.0 - 10.0 * (fast - 1.0), OC_THRUST_AIR * fast) * airAuth;
  // Under water the engines drive it faster the deeper it is, so the seabed is half a minute away and not
  // five; it eases off again over the last 200 m above the sand.
  float deepFast = 1.0 + max(d - 30.0, 0.0) / 300.0 * smoothstep(0.0, 200.0, pos.y + OC_FLOOR);
  vec3 acc = fwd * mix(aAir, OC_THRUST_WATER * thr * deepFast * deepFast, smoothstep(0.35, 0.8, sub));
  float dragK = OC_DRAG_SUB * sub * sqrt(sub) + OC_DRAG_TOUCH * touch * (1.0 - sub);
  acc -= vel * speed * dragK;
  acc -= vel * (sub / 3.0);
  acc.y -= 9.81 * (1.0 - flyF) * (1.0 - smoothstep(0.0, 0.15, sub));        // too slow to fly: it falls
  // floats up: slowly near the surface, faster from the deep (or it would take a quarter of an hour)
  // (not against the engines, though: under power, fully under, it goes where it points)
  // (nor off the seabed: once it lies there it stays until the engines lift it)
  float powered = thr * smoothstep(0.55, 0.95, sub);
  acc.y += clamp((d - OC_FLOAT_D) * 1.2, -2.0, OC_BUOYANCY * (1.0 + min(max(d, 0.0), 1500.0) / 500.0))
         * smoothstep(0.0, 0.25, sub) * (1.0 - powered) * (1.0 - s11.z);
  acc.y -= vel.y * (1.0 + 0.02 * abs(vel.y)) * wetV * (1.0 - powered);        // heave damping, afloat and drifting
  acc.y -= 3.0 * s11.z;                                                       // its weight on the seabed, once it lies there
  vel += acc * dt;
  // In the air the wings turn the flight path to where the nose points.
  float sp = length(vel);
  if (sp > 0.5) {
    vec3 dir = vel / sp;
    dir = normalize(mix(dir, fwd, 1.0 - exp(-dt * 2.5 * flyF * (1.0 - sub))));
    vel = dir * sp;
  }
  // what the water takes from it: this is what throws the spray and drives the waves in Buffer B
  float force = min(speed * speed * dragK, 400.0);
  float impact = s9.y + (force - s9.y) * (1.0 - exp(-dt / 0.08));

  pos += vel * dt;
  if (pos.y > OC_CEILING && vel.y > 0.0) vel.y *= exp(-dt * 2.0);
  // ---- the seabed ----
  // It does not go through: whichever part of it hangs lowest stops at the sand. A hard arrival drives
  // it some way in, where it lies until the engines are run: then it works itself free, and can be
  // driven along the bed (nose down) or lifted off it (nose up).
  float bury = s11.x, silt = s11.y, onBed = s11.z, stuck = s11.w;
  float blow = 0.0;                                      // set on the frame it strikes
  float gearDown = smoothstep(0.12, 0.88, s0.x);
  float lowest = ocLowest(pitch, bank, gearDown);
  float bedY = -OC_FLOOR + 2.6 * ocN2(iChannel2, pos.xz / 240.0) - 0.15;     // the plain's broad swells
  float lowY = pos.y - lowest;                           // its lowest point
  if (lowY < bedY) {
    if (onBed < 0.5) {
      // the arrival: the harder it comes down, the deeper it digs in (1.1 m at the gentlest), and the
      // more silt it throws up
      float hitV = max(-vel.y, 0.0), hitH = length(vel.xz);
      bury = max(bury, 1.1 + clamp((hitV - 5.0) * 0.11, 0.0, 5.0));
      if (bury > 1.4) stuck = 1.5;                       // (the engines cannot shift it at once)
      silt = 1.5;
      // the blow itself, for the sand's reaction (Buffer B) and the picture: how hard, and where
      // (the nose, if it came in nose first)
      blow = clamp(hitV / 65.0 + hitH / 220.0, 0.06, 1.0);
      s12 = vec4(blow, 0.0, pos.xz + fwdH * (pitch < -0.26 ? 33.5 * cos(pitch) : 0.0));
    }
    onBed = 1.0;
  }
  float pen = bedY - bury - lowY;                        // how far past where the sand stops it
  if (lowY < bedY && pen < 0.0) vel *= exp(-dt * 9.0);   // ploughing in: the sand takes its speed
  if (pen > 0.0) {
    pos.y += pen;
    vel.y = max(vel.y, 0.0);
  }
  if (onBed > 0.5) {
    // on the sand: it drags, it tips down flat on its belly, and it cannot be held nose down into the bed
    float hs = length(vel.xz);
    float held = smoothstep(1.3, 2.1, bury);             // dug in: the sand holds it fast
    vel.xz *= exp(-dt * (mix(2.4, 0.45, thr) + 6.0 * held));
    vel.y *= exp(-dt * 6.0 * held);
    if (pitch < -3.0 * DEG) pitch = min(-3.0 * DEG, pitch + 35.0 * DEG * dt);
    else if (abs(pitchIn) < 0.5) pitch -= pitch * (1.0 - exp(-dt * 1.2));
    bank -= bank * (1.0 - exp(-dt * 2.5));
    // the roll keys steer it along the bed
    psi -= s1.z * 0.42 * smoothstep(1.0, 6.0, hs) * dt;
    // the engines work it free of the sand
    stuck = max(stuck - dt * thr, 0.0);                  // (it takes a second and a half of running them)
    if (stuck <= 0.0) bury = max(bury - 1.6 * thr * dt, 1.1);          // (it always ploughs a little)
    silt = min(silt + (hs * 0.02 + thr * 0.3) * dt, 1.5);
    // It lies on the sand, turning about whatever part touches as it tips over, unless the engines are
    // lifting it: nose up, and free of the sand.
    float lowNow = ocLowest(pitch, bank, gearDown);
    if (thr * OC_THRUST_WATER * sin(pitch) < 3.5 || bury > 1.3) {
      pos.y = bedY - bury + lowNow;
      vel.y = 0.0;
    }
    if (pos.y - lowNow > bedY + 1.2) { onBed = 0.0; bury = 0.0; }      // lifted clear
  }
  silt = max(silt - dt / 45.0, 0.0);                     // (while any is left the picture looks for silt)
  s12.y = min(s12.y + dt, 1000.0);

  // ---- the cube follows the aircraft: a little late, so a sudden stop throws it forward in the cube ----
  vec3 cam = s5.xyz, camVel = s6.xyz;
  camVel.y -= 42.0 * blow;                               // a blow on the seabed jolts the cube too
  camVel += (vel - camVel) * (1.0 - exp(-dt * max(fast, speed / 60.0) / 0.25));
  cam += camVel * dt;
  vec3 target = pos;
  target.y -= 12.0 * exp(-pos.y * pos.y / 2000.0);       // at the surface the cube sits a little low: more water in view
  target.y = max(target.y, -OC_FLOOR + 38.0);            // and stops above the seabed
  cam += (target - cam) * (1.0 - exp(-dt / 0.7));
  vec3 off = cam - target;
  float ol = length(off);
  if (ol > 40.0) cam = target + off * (40.0 / ol);

  // ---- the wave window follows the cube in whole texels ----
  vec2 want = floor(cam.xz / SIM_DX + 0.5) * SIM_DX;
  vec2 scroll = fresh ? vec2(0.0) : (want - s7.xy) / SIM_DX;

  // ---- the world repeats far out, to keep the numbers small ----
  vec2 wrap = step(vec2(OC_WRAP), abs(pos.xz)) * sign(pos.xz) * 2.0 * OC_WRAP;
  pos.xz -= wrap;
  cam.xz -= wrap;
  want -= wrap;
  s12.zw -= wrap;
  s10.zw += wrap;
  vec3 cloudPos = vec3(pos.x + s10.z, pos.y, pos.z + s10.w);     // where it is in the cloud field

  // ---- rocking on the waves it floats on ----
  float floatF = smoothstep(0.08, 0.2, sub) * (1.0 - smoothstep(0.5, 0.9, sub));
  float kr = 1.0 - exp(-dt / 0.8);
  s8.x += (atan((hN - hT) / 56.0) * floatF - s8.x) * kr;
  s8.y += (atan((hL - hR) / 44.0) * floatF - s8.y) * kr;

  // ---- gravity frame: a yaw that pins the scene to the cube's own axes (the frame's yaw drifts as it tumbles) ----
  mat3 Q = iCubeGravityFrame;
  vec3 upC = normalize(vec3(Q[0][1], Q[1][1], Q[2][1]));
  vec3 ax = vec3(1.0, 0.0, 0.0) - upC * upC.x;
  vec3 bz = cross(upC, vec3(0.0, 0.0, 1.0) - upC * upC.z);
  vec3 ref = ax + bz;
  if (dot(ref, ref) < 0.04) ref = dot(ax, ax) > dot(bz, bz) ? ax : bz;
  vec3 xg = Q * normalize(ref);
  vec2 yf = vec2(xg.x, xg.z);
  yf = dot(yf, yf) > 1e-6 ? normalize(yf) : vec2(1.0, 0.0);

  float fog = s6.w + (cloudDensity(iChannel2, cloudPos, t) - s6.w) * (1.0 - exp(-dt / 0.3));
  // sunlight at the aircraft: the shadow of a cloud between it and the sun (which sits high, a little
  // off to one side; the Image pass turns it with the view, so straight up is close enough here)
  float shade = pos.y < CL_BASE + 200.0 && pos.y > 0.0 ? 1.0 - 0.62 * smoothstep(0.0, 0.5, cloudCover(iChannel2, cloudPos.xz, t)) : 1.0;
  s10.x += (shade - s10.x) * (1.0 - exp(-dt / 0.4));
  // recent splashing: while it lasts the Image pass looks for spray and bubbles
  s10.y = max(s10.y - dt / 12.0, clamp(max(force * 0.2, thr * wetV), 0.0, 1.0) > 0.03 ? 1.0 : 0.0);

  s1.x = bank;
  s1.y = pitch;
  // Auto-trim: the THS slowly takes over from the elevators, then relaxes.
  s2.y += (s1.w * 2.5 * DEG - s2.y) * (1.0 - exp(-dt / 2.5));
  // Rudder: automatic turn coordination into the roll, a little held in the turn.
  s2.z += (0.6 * s1.z + 0.3 * sin(s1.x) - s2.z) * (1.0 - exp(-dt / 0.35));
  s3 = vec4(pos, psi);
  s4 = vec4(vel, sub);
  s5 = vec4(cam, thr);
  s6 = vec4(camVel, fog);
  s7 = vec4(want, scroll);
  s8.zw = yf;
  s9 = vec4(1.0, impact, length(vel), touch);
  s11 = vec4(bury, silt, onBed, stuck);

  fragColor = px.x == 0 ? s0 : px.x == 1 ? s1 : px.x == 2 ? s2 : px.x == 3 ? s3 : px.x == 4 ? s4
            : px.x == 5 ? s5 : px.x == 6 ? s6 : px.x == 7 ? s7 : px.x == 8 ? s8 : px.x == 9 ? s9
            : px.x == 10 ? s10 : px.x == 11 ? s11 : s12;
}
`;

export const A380_OCEAN_BUFFER_B = `// a380 ocean: how the water reacts. A height-field wave simulation in a window that follows the cube.
// Wherever the aircraft's hull meets the surface it pushes the water aside: skimming draws a wake,
// a crash or a dive throws up a ring and spray, surfacing lifts a mound. Rides on top of Seascape's waves.
//   x height offset (m), y its rate (m/s), z foam (0..2), w airborne spray (0..3)
// Near the seabed the same window holds the sand's reaction instead (sandSim).
// iChannel0: this buffer (previous frame), iChannel1: Buffer A (state), iChannel2: noise.

vec4 simPrev(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= SIM_N || p.y >= SIM_N) return vec4(0.0);
  return texelFetch(iChannel0, p, 0);
}

// ---- The seabed's reaction: this buffer's other use, when the aircraft is deep (see OC_SAND_ZONE) ----
// The sand in the same window: x its height over the undisturbed bed (m), y how far it has been turned
// over (0..1: its ripples are gone), z silt hanging in the water over it (0..12), w loose sand on the
// move (m). The hull pushes sand out of its way wherever it meets the bed, and what it moved piles up
// alongside; a hard blow throws out a crater with a rim and rays; the engines scour it. Sand stays as
// it was left. Silt spreads and slowly settles.
vec4 sandSim(ivec2 px, float dt, vec4 s1, vec4 s3, vec4 s4, vec4 s5, vec4 s7, vec4 s12) {
  ivec2 src = px + ivec2(floor(s7.zw + 0.5));
  vec4 c = simPrev(src);
  vec4 around = 0.25 * (simPrev(src - ivec2(1, 0)) + simPrev(src + ivec2(1, 0)) + simPrev(src - ivec2(0, 1)) + simPrev(src + ivec2(0, 1)));
  float h = c.x, turned = c.y, silt = c.z, loose = c.w;

  vec3 pos = s3.xyz;
  vec2 xz = s7.xy + (vec2(px) + 0.5 - 0.5 * float(SIM_N)) * SIM_DX;
  float bedY = -OC_FLOOR + 2.6 * ocN2(iChannel2, xz / 240.0) - 0.15;
  float rag = max(0.55 + 0.45 * seaNoise(xz * 0.21 + 3.0) + 0.35 * seaNoise(xz * 0.57), 0.0);   // ragged, not ruled
  float sd = 1e3;                                    // metres from the hull, at the sand's surface

  vec2 rel = xz - pos.xz;
  if (dot(rel, rel) < 130.0 * 130.0 && pos.y < bedY + 90.0) {
    mat3 R = ocAttitude(s3.w, s1.y, s1.x);
    vec3 qb = (vec3(xz.x, bedY + h, xz.y) - pos) * R + OC_PIVOT;
    sd = hullProxy(qb);
    // the hull pushes the sand out of its way: down, here; what it moved is loose sand, and silt
    float push = clamp(0.25 - sd, 0.0, 6.0) * (1.0 - exp(-dt * 14.0));
    h -= push;
    loose += push;
    silt += push * (0.8 + 0.10 * length(s4.xyz)) * rag;
    turned = max(turned, 1.0 - smoothstep(0.3, 2.5, sd));
    // the engines scour it: sand blown out from behind them, down to about a metre and a half
    float power = s5.w;
    if (power > 0.02) {
      vec3 m = vec3(abs(qb.x), qb.y, qb.z);
      float wash = 0.0;
      for (int e = 0; e < 2; e++) {
        vec3 a = e == 0 ? vec3(15.0, -3.35, 30.0) : vec3(25.3, -2.45, 38.5);
        float u = clamp(m.z - a.z, 0.0, 80.0);
        vec3 dj = m - vec3(a.x, a.y, a.z + u);
        float wj = 2.6 + 0.12 * u;
        wash += exp(-dot(dj, dj) / (wj * wj)) * (1.0 - u / 80.0) * step(a.z, m.z);
      }
      wash *= power * rag;
      float dig = wash * dt * 1.4 * smoothstep(-1.6, -0.6, h);
      h -= dig;
      loose += dig;
      silt += wash * dt * 8.0;
      turned = max(turned, smoothstep(0.02, 0.25, wash));
    }
  }

  // a hard blow: a crater thrown out over the first third of a second, with a rim and rays of sand flung
  // from it; then a ring that runs out across the bed, flattening its ripples and lifting silt
  float k = s12.x, age = s12.y;
  if (age < 3.0 && k > 0.0) {
    vec2 d = xz - s12.zw;
    float r = length(d);
    float Rc = 9.0 + 17.0 * k;                       // the crater's radius
    if (age < 0.34) {
      float f = dt / 0.34;
      float depth = 0.3 + 7.7 * k;                   // (a gentle touch leaves a dent, a dive a pit)
      float rays = 0.5 + 0.5 * cos(atan(d.y, d.x) * 9.0 + 4.0 * seaNoise(d * 0.05)) ;
      float dig = depth * exp(-r * r / (Rc * Rc * 0.55));
      float rim = 0.55 * depth * exp(-(r - 1.15 * Rc) * (r - 1.15 * Rc) / (0.07 * Rc * Rc));
      float flung = 0.40 * depth * rays * rays * exp(-max(r - 1.15 * Rc, 0.0) / (1.6 * Rc)) * step(1.0 * Rc, r) * rag;
      h += (rim + flung - dig) * f;
      silt += (16.0 * exp(-r * r / (Rc * Rc * 3.0)) + 1.5 * flung) * k * f;
      turned = max(turned, 1.0 - smoothstep(1.2 * Rc, 3.2 * Rc, r));
    }
    float ring = exp(-(r - (Rc + 75.0 * age)) * (r - (Rc + 75.0 * age)) / 40.0) * (1.0 - age / 3.0) * exp(-r / 150.0);
    turned = max(turned, ring * k * 1.6);
    silt += ring * k * dt * 14.0 * rag;
  }

  // loose sand spreads a little way and settles (not on the hull); slopes too steep to stand slump
  loose = mix(loose, around.w, 1.0 - exp(-dt * 60.0));
  float settle = loose * (1.0 - exp(-dt * 4.0)) * smoothstep(0.3, 1.0, sd);
  h += settle;
  loose -= settle;
  float steep = abs(h - around.x);
  if (sd > 0.6) h = mix(h, around.x, smoothstep(0.35, 0.9, steep) * (1.0 - exp(-dt * 25.0)));

  // silt spreads (the thicker, the faster) and slowly settles
  float wide = 0.25 * (simPrev(src - ivec2(3, 0)).z + simPrev(src + ivec2(3, 0)).z + simPrev(src - ivec2(0, 3)).z + simPrev(src + ivec2(0, 3)).z);
  silt = mix(silt, around.z, 1.0 - exp(-dt * 25.0));
  silt = mix(silt, wide, (1.0 - exp(-dt * 20.0)) * min(silt, 1.0));
  silt -= silt * (1.0 - exp(-dt / 24.0));

  return vec4(clamp(h, -10.0, 7.0), clamp(turned, 0.0, 1.0), clamp(silt, 0.0, 12.0), clamp(loose, 0.0, 8.0));
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  ivec2 px = ivec2(fragCoord);
  if (px.x >= SIM_N || px.y >= SIM_N) { fragColor = vec4(0.0); return; }
  vec4 s1 = texelFetch(iChannel1, ivec2(1, 0), 0);
  vec4 s3 = texelFetch(iChannel1, ivec2(3, 0), 0);
  vec4 s4 = texelFetch(iChannel1, ivec2(4, 0), 0);
  vec4 s5 = texelFetch(iChannel1, ivec2(5, 0), 0);
  vec4 s7 = texelFetch(iChannel1, ivec2(7, 0), 0);
  vec4 s9 = texelFetch(iChannel1, ivec2(9, 0), 0);
  if (iFrame == 0 || s9.x < 0.5) { fragColor = vec4(0.0); return; }
  float dt = clamp(iTimeDelta, 0.0, 1.0 / 30.0);

  // deep down the window is the seabed's (and is wiped clean on the way between the two)
  if (s3.y < -OC_FLOOR + OC_SAND_ZONE) {
    fragColor = sandSim(px, dt, s1, s3, s4, s5, s7, texelFetch(iChannel1, ivec2(12, 0), 0));
    return;
  }
  if (s3.y < -OC_FLOOR + OC_SAND_ZONE + 200.0) { fragColor = vec4(0.0); return; }

  // the window moved with the cube: read the old field where this texel was
  ivec2 src = px + ivec2(floor(s7.zw + 0.5));
  vec4 c = simPrev(src);
  vec4 l = simPrev(src - ivec2(1, 0)), r = simPrev(src + ivec2(1, 0));
  vec4 b = simPrev(src - ivec2(0, 1)), u = simPrev(src + ivec2(0, 1));
  float h = c.x, v = c.y, foam = c.z, spray = c.w;

  // waves
  float around = 0.25 * (l.x + r.x + b.x + u.x);
  v += SIM_C * SIM_C * 4.0 * (around - h) / (SIM_DX * SIM_DX) * dt;
  v *= exp(-0.30 * dt);
  h += v * dt;
  h = mix(h, around, 0.02);                          // takes the edge off the shortest ripples

  // the hull, where it meets the surface
  vec3 pos = s3.xyz;
  vec3 vel = s4.xyz;
  vec2 xz = s7.xy + (vec2(px) + 0.5 - 0.5 * float(SIM_N)) * SIM_DX;
  vec2 rel = xz - pos.xz;
  if (dot(rel, rel) < 110.0 * 110.0 && pos.y < 45.0 && pos.y > -45.0) {
    mat3 R = ocAttitude(s3.w, s1.y, s1.x);
    vec3 ws = vec3(xz.x, seaHeightM(xz, iTime), xz.y);
    vec3 qb = (ws - pos) * R + OC_PIVOT;
    float sd = hullProxy(qb);                        // metres from the hull, at the surface
    // how far the hull reaches below the surface here, now and a frame ago
    float pen = clamp(0.4 - sd, 0.0, 3.0);
    float was = clamp(0.4 - hullProxy((ws - pos + vel * dt) * R + OC_PIVOT), 0.0, 3.0);
    float dp = pen - was;
    h -= 0.85 * dp;                                  // water pushed down where the hull arrives, heaped where it leaves
    float rate = abs(dp) / max(dt, 1e-3);            // m/s
    foam += rate * dt * 0.40;
    spray += max(rate - 4.0, 0.0) * dt * 0.15;

    // the splash: the harder the water is braking the aircraft, the more of it is thrown up, the wider
    // around the hull, and the harder the surface is punched down (which comes back as rings)
    float force = s9.y;
    float rag = 0.55 + 0.45 * seaNoise(xz * 0.21 + 3.0) + 0.35 * seaNoise(xz * 0.57);
    float reach = 3.0 + min(force, 320.0) * 0.045;
    float nearHull = exp(-max(sd, 0.0) / reach) * max(rag, 0.0);
    spray += force * nearHull * dt * 0.045;
    foam += force * nearHull * dt * 0.030;
    v -= min(force, 320.0) * nearHull * dt * 0.13;

    // jet wash: the engines blowing along the surface, afloat under power or skimming
    float power = max(s5.w, 1.0 - smoothstep(0.03, 0.15, s4.w)) * (1.0 - smoothstep(0.75, 1.0, s4.w));
    if (power > 0.02) {
      vec3 m = vec3(abs(qb.x), qb.y, qb.z);
      float wash = 0.0;
      for (int e = 0; e < 2; e++) {
        vec3 a = e == 0 ? vec3(15.0, -3.35, 30.0) : vec3(25.3, -2.45, 38.5);
        float u = clamp(m.z - a.z, 0.0, 70.0);
        vec3 dj = m - vec3(a.x, a.y, a.z + u);
        float wj = 2.2 + 0.10 * u;
        wash += exp(-dot(dj, dj) / (wj * wj)) * (1.0 - u / 70.0) * step(a.z, m.z);
      }
      wash *= power * max(rag, 0.0);
      spray += wash * dt * 2.2;
      foam += wash * dt * 1.6;
      v -= wash * dt * 6.0;
    }
  }

  // foam spreads a little and fades; spray falls back as foam; steep heaps break
  foam = mix(foam, 0.25 * (l.z + r.z + b.z + u.z), 0.05);
  foam -= dt * (0.05 + 0.30 * foam * foam);       // thick foam thins fast, the last of it lingers
  // spray flies outward: a wide blur, and wherever there is a lot of it the foam spreads with it
  float wide = 0.25 * (simPrev(src - ivec2(3, 0)).w + simPrev(src + ivec2(3, 0)).w + simPrev(src - ivec2(0, 3)).w + simPrev(src + ivec2(0, 3)).w);
  spray = mix(spray, wide, 0.30);
  float fall = spray * (1.0 - exp(-dt / 1.1));
  spray -= fall;
  foam += fall * 0.3;
  foam += smoothstep(1.8, 3.6, abs(h)) * dt * 0.5;

  // absorb at the window's edge
  float edge = float(min(min(px.x, px.y), min(SIM_N - 1 - px.x, SIM_N - 1 - px.y)));
  float keep = exp(-dt * 9.0 * (1.0 - smoothstep(0.0, 24.0, edge)));
  h *= keep;
  v *= keep;

  fragColor = vec4(clamp(h, -8.0, 8.0), clamp(v, -80.0, 80.0), clamp(foam, 0.0, 1.5), clamp(spray, 0.0, 3.0));
}
`;

export const A380_OCEAN_BUFFER_C = `// a380 ocean: the clouds, drawn once a frame as the cube's camera sees them.
// Every face (and every piece of a scrambled cube) looks at the scene from the one camera, so the image
// pass does not march the clouds itself: it looks each sight line up in this picture. That is a third
// to a fifth of the pixels, which pays for clouds that are soft volumes with their own light and shade.
//
// Row 0 holds the picture's frame for the image pass: texel 0 the centre and half-size of the view
// (as tangents), texels 1..3 the camera's right, up and back axes in scene coordinates, texel 4 the
// size in pixels of the part of the buffer the picture takes up.
// Elsewhere: rgb the cloud beyond the aircraft (premultiplied) and a what is left of the light behind it,
// with the cloud in front of the aircraft packed into b (its brightness) and a (what it leaves).
//
// iChannel0: Buffer A (state), iChannel1: noise.

const float CL_H = CL_TOP - CL_BASE;
float cT, cDay, cPx;
vec2 cOff;
vec3 cSunW, cSunB, cPosW, cHazeCol;
vec3 cDrift;          // add to a world point for the billows' noise (wind, a slow boil upward)
mat3 cRbw;

vec2 cRaw(vec2 xz) { return cloudCoverRaw(iChannel1, xz + cOff, cT); }

// Two independent smooth noises in space (0..1), from two channels of the white-noise texture.
vec2 cN3(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 uv = (i.xy + f.xy + i.z * vec2(37.0, 17.0) + 0.5) / 256.0;
  return mix(textureLod(iChannel1, uv, 0.0).rg, textureLod(iChannel1, uv + vec2(37.0, 17.0) / 256.0, 0.0).rg, f.z);
}
// Billows: 0 in the crease between two and 1 on a crown. A crease runs wherever either noise crosses
// its middle value, which cuts space into small rounded cells; each is domed (steep at the crease,
// level on top), so they crowd together like the top of a cauliflower.
float cLobe(vec2 n) {
  vec2 m = abs(2.0 * n - 1.0);
  float x = min(min(m.x, m.y) * 2.5, 1.0);
  return x * (2.0 - x);
}

// The hull at a point. x: how far inside its top surface the point is, measured square to that surface
// (m; below 0 outside). y: metres under its top, straight down (at or below 0: outside).
vec2 cHull(vec3 q) {
  vec2 rb = cRaw(q.xz);
  if (rb.x <= 0.0) return vec2(rb.x / CL_LIP);
  float dTop = CL_H * cloudHull(rb.x) - (q.y - CL_BASE);
  float slope = 0.683 * inversesqrt(max(rb.x, 0.03));           // how steeply the hull's top slopes there
  return vec2(dTop * inversesqrt(1.0 + slope * slope) - 8.0, dTop);     // (less a little: no thin skirts)
}

// The cloud's surface is the hull with billows of two sizes eaten into it. For a point d metres inside
// the hull, dBase over its base, where the hull stands hgt tall: how far inside the cloud it is (m, above
// 0 inside). crown: 0 down in the creases between billows .. 1 on their crowns. fp: metres a pixel
// covers there (the smaller billows are left out where they could not be made out).
float cEat(vec3 q, float d, float dBase, float hgt, float fp, out float crown) {
  crown = 1.0;
  if (d <= 0.0) return d;
  // (a thick cloud keeps its flat base nearly whole; a thin one, with no body over it, does not, or
  // the edges of every cloud would be flat plates)
  float eat = mix(mix(1.0, 0.3, smoothstep(50.0, 140.0, hgt)), 1.0, smoothstep(0.0, 60.0, dBase));
  vec3 qn = q + cDrift;
  float l1 = cLobe(cN3(qn / 110.0));
  crown = l1;
  float g = d - 20.0 * eat * (1.0 - l1);
  float w2 = 1.0 - smoothstep(2.5, 6.0, fp);
  if (g <= -0.5 || w2 <= 0.0) return g;                         // (the smaller billows only eat further in)
  float l2 = cLobe(cN3(qn / 40.0 + 7.3));
  crown = 0.6 * l1 + 0.4 * mix(1.0, l2, w2);
  return g - 8.0 * eat * w2 * (1.0 - l2);
}
// The same from scratch, for one point.
float cField(vec3 q, float fp) {
  float dBase = q.y - CL_BASE, crown;
  vec2 h = cHull(q);
  return cEat(q, min(h.x, dBase), dBase, h.y + dBase, fp, crown);
}
// Light on the cloud at q, which lies g0 metres inside its surface.
vec3 cLight(vec3 q, float g0, float dBase, float crown, float fp) {
  // Which way the cloud's surface faces here, from how fast the cloud thins toward the sun: over a few
  // metres for the small billows, over a longer stretch for the heap they sit on. Light spreads inside
  // a cloud, so it is the heap's slope that counts for most: soft shading, not every dimple picked out.
  float L1 = 7.0 + 1.5 * fp;
  float gS = cField(q + cSunW * L1, fp);
  float gB = cField(q + cSunW * 26.0, 20.0);
  float facing = clamp((mix((g0 - gB) / 26.0, (g0 - gS) / L1, 0.3) + 0.03) / 0.82, 0.0, 1.0);
  // The shade thrown on it by cloud further off toward the sun (the bigger billows, then the hull
  // alone). Being only just inside a billow counts for little.
  float open = (1.0 - 0.85 * smoothstep(4.0, 18.0, gB)) * (1.0 - 0.90 * smoothstep(0.0, 24.0, cHull(q + cSunW * 80.0).x));
  float hf = clamp(dBase / CL_H, 0.0, 1.0);
  float sun = facing * open * mix(0.85, 1.0, crown);
  // (deepen the half-lit slopes, and the cloud's lower part, which has the most cloud between it and the
  // light: bright crowns over a dark body)
  sun *= sqrt(sun) * mix(0.55, 1.0, smoothstep(0.0, 0.45, hf));
  if (sun > 0.05) sun *= ocPlaneShade((q - cPosW) * cRbw + OC_PIVOT, cSunB);
  // the sky lights the outside of the cloud, less down in the creases; the sea lights its underside a little
  vec3 amb = vec3(0.045, 0.110, 0.30) * (0.45 + 0.55 * hf) * mix(0.50, 1.0, crown)
           + vec3(0.010, 0.030, 0.075) * exp(-dBase / 50.0);
  // (white where the sun strikes square on; a level top, under this low sun, a shade greyer)
  // (at night the same shape, by a faint cold light)
  return (vec3(1.0, 0.975, 0.94) * 1.6 * sun + amb) * (cDay + (1.0 - cDay) * vec3(0.020, 0.026, 0.038))
       + vec3(0.004, 0.005, 0.010);
}

// The clouds along a sight line. Each cloud's hull is reached in steps known not to pass through one;
// inside it the cloud's own surface is found and the cloud sampled at even depths from there, so
// neighbouring pixels agree and nothing needs dithering. Cloud nearer than tThin (between the eye and
// the aircraft) is thinned so the aircraft stays in view, and kept apart: front.x its brightness,
// front.y what it leaves of the light behind. back: the rest (rgb premultiplied, a what is left).
void cMarch(vec3 ro, vec3 rd, float tThin, out vec4 back, out vec2 front) {
  back = vec4(0.0, 0.0, 0.0, 1.0);
  front = vec2(0.0, 1.0);
  float c = length(rd.xz);
  float ta = 0.0, tb = CL_FAR / max(c, 0.03);
  if (abs(rd.y) > 1e-4) {
    float a = (CL_BASE - ro.y) / rd.y, b = (CL_TOP + 1.0 - ro.y) / rd.y;
    ta = max(ta, min(a, b));
    tb = min(tb, max(a, b));
  } else if (ro.y < CL_BASE || ro.y > CL_TOP) {
    return;
  }
  if (tb <= ta) return;
  // a shallow sight line runs a long way through the layer and could slip past a thin part of a cloud:
  // near the eye it takes more careful (shorter) steps
  float careful = 1.4 * (1.0 - smoothstep(0.18, 0.48, abs(rd.y)));
  float t = ta + 0.02, tPrev = ta;
  bool wasOut = false;
  int budget = 24;                                 // samples of cloud this sight line may take
  int nLit = 0;
  vec3 litLast = vec3(0.0);
  for (int i = 0; i < 90; i++) {
    if (t > tb) break;
    vec3 p = ro + rd * t;
    float lip = CL_LIP * (1.0 + careful * exp(-t / 1500.0));
    vec2 rb = cRaw(p.xz);
    float fp = t * cPx;                            // metres a pixel covers there
    if (rb.x <= 0.0) {
      // clear sky: no cloud nearer than the cover says
      tPrev = t;
      wasOut = true;
      t += max(-rb.x / lip, 8.0 + 4.0 * fp) / max(c, 0.08);
      continue;
    }
    float h0 = cloudHull(rb.x);
    float top = CL_BASE + CL_H * h0;
    if (p.y >= top) {
      // over a cloud: the longest step that still clears the hull, however it rises on the way
      // (the hull is CL_H * sqrt(r / 1.2) and r grows by at most lc a metre: where the two could meet
      // is the root of a quadratic in u = sqrt(r / 1.2))
      float v = p.y - top, m = max(-rd.y, 0.0), lc = lip * max(c, 0.05);
      float qa = 1.2 * m / lc;
      float u = qa < 1e-4 ? h0 + v / CL_H
                          : (sqrt(CL_H * CL_H + 4.0 * qa * (v + m * rb.x / lc + CL_H * h0)) - CL_H) / (2.0 * qa);
      float sClear = u < 1.0 ? (1.2 * u * u - rb.x) / lc : (m > 1e-4 ? (v - CL_H * (1.0 - h0)) / m : 400.0);
      tPrev = t;
      wasOut = true;
      t += clamp(sClear * 0.98, 6.0 + fp, 400.0);
      continue;
    }
    // inside a hull: close in on where the ray came in (a: the last point known to be outside)
    float te = t, a = wasOut ? tPrev : t;
    if (te - a > 4.0 + fp) {
      for (int k = 0; k < 6; k++) {
        if (te - a < 3.0 + 0.5 * fp) break;
        float m = 0.5 * (a + te);
        vec3 pm = ro + rd * m;
        vec2 rm = cRaw(pm.xz);
        if (rm.x > 0.0 && pm.y < CL_BASE + CL_H * cloudHull(rm.x)) te = m; else a = m;
      }
    }
    float soft = max(6.0, 2.5 * fp);               // how far in from the surface the cloud takes to thicken
    float ds0 = 0.5 * soft;
    float sig = 2.2 / soft;
    float fade = 1.0 - smoothstep(CL_NEAR, CL_FAR, te * c);
    float hz = (1.0 - exp(-te / 26000.0)) * 0.85;  // haze over the distance
    float s = te + 0.3, sPrev = a, gPrev = min(cHull(ro + rd * a).x, -0.05);
    bool left = false, done = false;
    // through the hull: where the billows have eaten it away, on by as much as they allow
    for (int k = 0; k < 28; k++) {
      if (s > tb || budget <= 0) { done = true; break; }
      vec3 q = ro + rd * s;
      vec2 h = cHull(q);
      float dB = q.y - CL_BASE, cr;
      if (h.y <= 0.0 || dB <= 0.0) { left = true; break; }
      float g = cEat(q, min(h.x, dB), dB, h.y + dB, fp, cr);
      if (g <= 0.0) {
        gPrev = g;
        sPrev = s;
        s += max(-g * 0.8, 1.5 * ds0);
        continue;
      }
      // met the cloud: back to its surface, then through it at even depths from there
      float ds = ds0;
      float sj = mix(sPrev, s, clamp(-gPrev / (g - gPrev), 0.0, 1.0)) + 0.5 * ds;
      float wB = 0.0, wF = 0.0, seen = 0.0;
      float sL = s, gL = g, crL = cr;                 // where the light is taken, and the cloud there
      float sP = sj, gP = 0.0, crP = cr;              // the sample before
      bool haveL = false;
      for (int j = 0; j < 24; j++) {
        if (sj > tb || budget <= 0) { done = true; break; }
        vec3 qj = ro + rd * sj;
        h = cHull(qj);
        dB = qj.y - CL_BASE;
        budget--;
        if (h.y <= 0.0 || dB <= 0.0) { left = true; break; }
        float gj = cEat(qj, min(h.x, dB), dB, h.y + dB, fp, cr);
        if (gj <= 0.0) {
          if (j == 0) { sj += ds; continue; }      // (the surface was a little further on)
          break;                                   // out of the cloud, still in the hull
        }
        float rho = min(gj / soft, 1.0);
        bool near = sj < tThin;
        float al = (1.0 - exp(-rho * sig * ds * (near ? 0.2 : 1.0))) * fade;
        if (near) { wF += front.y * al; front.y *= 1.0 - al; }
        else { wB += back.a * al; back.a *= 1.0 - al; }
        float seenP = seen;
        seen += (1.0 - seen) * al;
        if (!haveL) {
          // the depth at which 30% of the light is stopped, read off between this sample and the last
          float u = seen > 0.3 ? clamp((0.3 - seenP) / max(seen - seenP, 1e-4), 0.0, 1.0) : 1.0;
          sL = mix(sP, sj, u);
          gL = mix(gP, gj, u);
          crL = mix(crP, cr, u);
          haveL = seen > 0.3;
        }
        sP = sj;
        gP = gj;
        crP = cr;
        if (back.a < 0.03 || front.y < 0.03) { done = true; break; }
        sj += 0.5 * ds;
        ds = min(ds * 1.5, 14.0 + fp);
        sj += 0.5 * ds;
      }
      // one light for this stretch of cloud, taken where most of what shows of it lies
      if (wB + wF > 0.002) {
        // (at most two to a sight line: what shows through gaps further on takes the last one's)
        if (nLit < 2) {
          vec3 qL = ro + rd * sL;
          litLast = cLight(qL, max(gL, 0.5), qL.y - CL_BASE, crL, fp);
          nLit++;
        }
        vec3 lit = mix(litLast, cHazeCol, hz);
        back.rgb += wB * lit;
        front.x += wF * dot(lit, vec3(0.30, 0.55, 0.15));
      }
      if (done || left) break;
      sPrev = sj;
      gPrev = -0.3;
      s = sj + ds0;
    }
    if (!left || done) break;
    // out of this cloud: on to the next
    tPrev = s;
    t = s;
    wasOut = true;
  }
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec4 s0 = texelFetch(iChannel0, ivec2(0, 0), 0);
  vec4 s1 = texelFetch(iChannel0, ivec2(1, 0), 0);
  vec4 s3 = texelFetch(iChannel0, ivec2(3, 0), 0);
  vec4 s4 = texelFetch(iChannel0, ivec2(4, 0), 0);
  vec4 s5 = texelFetch(iChannel0, ivec2(5, 0), 0);
  vec4 s8 = texelFetch(iChannel0, ivec2(8, 0), 0);
  vec4 s9 = texelFetch(iChannel0, ivec2(9, 0), 0);
  vec4 s10 = texelFetch(iChannel0, ivec2(10, 0), 0);
  if (s9.x < 0.5) {      // before Buffer A's first frame
    s10 = vec4(1.0, 0.0, 0.0, 0.0);
    s3 = vec4(0.0, OC_START_ALT, 0.0, 0.0);
    s5 = vec4(s3.xyz, 0.0);
    s8 = vec4(0.0, 0.0, 1.0, 0.0);
  }

  // ---- the camera and the scene frame, as the image pass has them ----
  bool lab = iCubeMapping.w < 0.5;
  mat3 viewM = iCubeView;
  if (lab) viewM = ocRotX(31.0 * DEG) * ocRotY(-34.0 * DEG) * viewM;
  mat3 invV = transpose(viewM);
  mat3 G = iCubeGravityFrame;
  vec2 yf = dot(s8.zw, s8.zw) > 0.25 ? s8.zw : vec2(1.0, 0.0);
  mat3 S = mat3(yf.x, 0.0, -yf.y, 0.0, 1.0, 0.0, yf.y, 0.0, yf.x) * G;
  if (lab) S = ocLabFrame(viewM, iCubeView, G);

  // ---- the picture's frame: the cube's outline as the camera sees it ----
  vec2 lo = vec2(1e9), hi = vec2(-1e9);
  for (int i = 0; i < 8; i++) {
    vec3 v = viewM * (vec3(float(i & 1), float((i >> 1) & 1), float(i >> 2)) * 2.0 - 1.0);
    vec2 q = v.xy / (9.667 - v.z);
    lo = min(lo, q);
    hi = max(hi, q);
  }
  vec2 ctr = 0.5 * (lo + hi), ext = 0.5 * (hi - lo) * 1.03 + 0.002;
  vec3 camS = S * (invV * vec3(0.0, 0.0, 1.0));
  // A view that looks along the cloud layer has far more cloud to get through on every sight line than
  // one that looks down on it, so its picture is drawn smaller (down to 0.4 of the pixels), in the corner
  // of the buffer, to hold the frame rate. Looking down at the usual angle it has the whole buffer.
  vec2 used = floor(iResolution.xy * mix(0.64, 1.0, smoothstep(0.26, 0.47, abs(camS.y))));
  ivec2 ip = ivec2(fragCoord);
  if (ip.y == 0) {
    if (ip.x == 0) fragColor = vec4(ctr, ext);
    else if (ip.x == 1) fragColor = vec4(S * (invV * vec3(1.0, 0.0, 0.0)), 0.0);
    else if (ip.x == 2) fragColor = vec4(S * (invV * vec3(0.0, 1.0, 0.0)), 0.0);
    else if (ip.x == 3) fragColor = vec4(camS, 0.0);
    else fragColor = vec4(used, 0.0, 0.0);
    return;
  }
  fragColor = vec4(0.0, 0.0, 0.0, ocPack(1.0, 1.0));       // no cloud
  vec3 camW0 = s5.xyz;
  if (camW0.y < -130.0) return;                            // the whole cube is under water
  if (fragCoord.x > used.x || fragCoord.y > used.y) return;

  vec2 uv = (fragCoord - 0.5 * used) / (0.5 * used - 2.0);
  vec3 rdC = normalize(invV * vec3(ctr + ext * uv, -1.0));
  vec3 roC = invV * vec3(0.0, 0.0, 9.667);
  // into the cube (taken a little oversize, so pixels just off its outline hold something to blend with)
  vec3 inv = 1.0 / (abs(rdC) + vec3(1e-5)) * sign(rdC + vec3(1e-6));
  vec3 ta3 = (vec3(-1.06) - roC) * inv, tb3 = (vec3(1.06) - roC) * inv;
  vec3 l3 = min(ta3, tb3), h3 = max(ta3, tb3);
  float tn = max(max(l3.x, l3.y), l3.z), tf = min(min(h3.x, h3.y), h3.z);
  if (tf <= tn) return;
  vec3 posC = roC + rdC * tn;

  mat3 Rvw = ocRotY(s3.w - OC_HEADING);
  vec3 ro = camW0 + Rvw * (S * posC * OC_CUBE_M);
  vec3 rd = Rvw * normalize(S * rdC);

  // ---- what the light needs ----
  cT = iTime;
  cOff = s10.zw;
  cDrift = vec3(cOff.x + CL_WIND.x * cT, -0.5 * cT, cOff.y + CL_WIND.y * cT);
  float night = smoothstep(0.0, 1.0, s0.z);
  cDay = 1.0 - night;
  cPosW = s3.xyz;
  float air = 1.0 - smoothstep(0.0, 0.3, s4.w);
  float bank = s1.x + 0.6 * DEG * sin(cT * 0.37) * air + s8.y;
  float pitch = s1.y + 0.4 * DEG * sin(cT * 0.53 + 1.3) * air + s8.x;
  cRbw = ocRotY(s3.w) * ocRotX(pitch) * ocRotZ(-bank);
  cPosW.y += 0.35 * sin(cT * 0.41) * air;
  cSunW = Rvw * (ocRotY(atan(camS.x, camS.z)) * normalize(OC_SUN_DIR));
  cSunB = cSunW * cRbw;
  cHazeCol = ocHorizonCol(1.0 - exp(-max(camW0.y, 0.0) / 9000.0), night);
  cPx = max(ext.x, ext.y) * 2.0 / (used.y - 4.0);

  vec4 back;
  vec2 front;
  cMarch(ro, rd, min((tf - tn) * OC_CUBE_M, dot(cPosW - ro, rd) + 25.0), back, front);
  fragColor = vec4(back.rg, ocPack(back.b, front.x), ocPack(back.a, front.y));
}
`;

const OCEAN_SCENE = `// =============================================================================================
// a380 ocean: the scene around the aircraft above.
//   Space   landing gear        Click   day / night
//   Arrows  Left/Right roll and turn; Up/Down pitch. In the water a held pitch key runs the engines:
//           nose down dives (the cube follows it under, down to the seabed), nose up takes off.
// World frame (metres): y up, mean sea level at y = 0. Body frame as above.
// iChannel0: Buffer A (state), iChannel1: Buffer B (wave simulation), iChannel2: noise,
// iChannel3: Buffer C (the clouds).

float gSkyNight;       // 0 day .. 1 night (the click). gNight also rises in the dark of the deep.
float gDay;            // 1 - gSkyNight
vec3 gPosW;            // the aircraft's pivot, world
vec3 gCamW;            // the point the cube is centred on, world
mat3 gRbw;             // body -> world rotation
vec3 gSunW, gSunB;     // toward the sun: world, body
vec3 gFloodB, gUpB;
vec3 gRdS;             // this pixel's sight line in scene coordinates (for looking the clouds up)
vec2 gSimOrg;
float gSub, gSpeed, gThr, gImpact, gFog, gTouch;
float gBury, gSilt;     // on the seabed: how far it has dug in (m); silt it has thrown up (0..1.5)
bool gSand;             // deep down: the simulation window (Buffer B) is the seabed's, not the water's
float gHit, gHitAge;    // its last blow on the seabed: how hard (0..1), seconds since
vec2 gHitXZ;            // and where
float gPx;             // radians per pixel
float gPlaneSun;       // sunlight reaching the aircraft through the clouds (0..1)
float gSplash;         // recent splashing (0 none): spray and bubbles are only looked for while it lasts
vec2 gCloudOff;        // add to world xz for the cloud field (the world wraps to keep precision; the clouds must not jump)
float gAlt;            // height of the cube's centre over the sea (m); 0 under water
float gAltF;           // 0 at sea level .. 1 at the edge of space
float gK;              // how fast the far sea falls away along this sight line (curvature, 1/m)
float gDipA;           // how far below level the horizon sits along this sight line (rad)

const float OC_DIP_MAX = 33.0 * DEG;   // the horizon's dip at the ceiling: it then crosses the starting view

float gLanes;          // the cloud field's lanes for the sight line in hand (set by whoever looks clouds up)
void cloudLanesAt(vec2 xz) { gLanes = cloudLanes(iChannel2, xz + gCloudOff, gT); }
vec2 cloudRaw(vec2 xz) { return cloudCoverRaw(iChannel2, xz + gCloudOff, gT, gLanes); }
float cloudCov(vec2 xz) { return clamp(cloudRaw(xz).x, 0.0, 1.0); }
// world height of a cloud's hull over a point of its footprint (rb: the signed cover and bulk there)
float cloudTopY(vec2 rb) { return CL_BASE + (CL_TOP - CL_BASE) * cloudHull(rb.x); }

vec3 toBody(vec3 pw) { return (pw - gPosW) * gRbw + OC_PIVOT; }
vec3 dirToBody(vec3 dw) { return dw * gRbw; }

float ocHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec3 ocHash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

// ---------------- sky ----------------
// By the angle above the horizon. Low down: a pale horizon under a blue sky. High up the air thins to a
// bright cyan line on the horizon, deep blue over it, then near black.
vec3 ocHorizon() { return ocHorizonCol(gAltF, gSkyNight); }
vec3 ocSky(vec3 d) {
  float e = max(atan(d.y, length(d.xz)) + gDipA, 0.0);
  vec3 zen = mix(vec3(0.010, 0.085, 0.42), vec3(0.0003, 0.0012, 0.008), gAltF);
  vec3 mid = mix(vec3(0.035, 0.20, 0.62), vec3(0.006, 0.05, 0.36), gAltF);
  vec3 band = mix(vec3(0.30, 0.52, 0.80), vec3(0.16, 0.66, 0.92), gAltF);
  vec3 day = mix(zen, mid, exp(-e / mix(0.42, 0.075, gAltF)));
  day = mix(day, band, exp(-e / mix(0.085, 0.016, gAltF)));
  day += vec3(1.0, 0.9, 0.7) * pow(max(dot(d, gSunW), 0.0), 600.0) * 4.0;
  vec3 night = mix(vec3(0.0065, 0.0085, 0.022), vec3(0.0025, 0.0035, 0.012), smoothstep(0.0, 0.6, d.y));
  return mix(day, night, gSkyNight);
}
vec3 ocHaze() { return ocHorizon(); }
// What the aircraft's paint reflects in the air: the sky above, the sea below.
vec3 ocEnv(vec3 d) {
  vec3 sea = mix(vec3(0.004, 0.045, 0.19), vec3(0.002, 0.003, 0.008), gSkyNight);
  return mix(ocSky(d), sea, smoothstep(0.0, 0.25, -d.y));
}

// ---------------- water optics ----------------
// Daylight scattered toward the eye along a sight line of length len that starts at depth dep and
// climbs dy per metre: brighter looking up, darker looking down, dying away with depth.
vec3 waterGlow(float dep, float dy, float len) {
  // (a sight line that climbs leaves the water at the surface: nothing is gathered beyond it. Left to
  // run on, the sum grows without limit, fastest in red.)
  if (dy > 1e-3) len = min(len, max(dep, 0.0) / dy);
  vec3 k = W_ABS - W_KD * dy;
  k = mix(k, vec3(1e-4), step(abs(k), vec3(1e-4)));
  vec3 g = W_SCAT * exp(-W_KD * max(dep, 0.0)) * (1.0 - exp(-k * len)) / k;
  return g * (gDay + 0.03) + W_ABYSS * (1.0 - exp(-0.0035 * len)) * (0.3 + 0.7 * gDay);
}

// ---------------- the wave simulation ----------------
vec4 simFetch(ivec2 p) { return texelFetch(iChannel1, clamp(p, ivec2(0), ivec2(SIM_N - 1)), 0); }
// Height offset, rate, foam and spray at world xz (bilinear); zero outside the window.
vec4 simAt(vec2 xz) {
  vec2 u = (xz - gSimOrg) / SIM_DX + 0.5 * float(SIM_N) - 0.5;
  if (u.x < 0.5 || u.y < 0.5 || u.x > float(SIM_N) - 1.5 || u.y > float(SIM_N) - 1.5) return vec4(0.0);
  vec2 i = floor(u), f = u - i;
  ivec2 ip = ivec2(i);
  return mix(mix(simFetch(ip), simFetch(ip + ivec2(1, 0)), f.x),
             mix(simFetch(ip + ivec2(0, 1)), simFetch(ip + ivec2(1, 1)), f.x), f.y);
}

// ---------------- sea surface ----------------
const float SEA_HI = 4.5;      // the surface stays between these: Seascape's waves plus a splash
const float SEA_LO = -3.5;

float seaSurf(vec2 xz) { return seaHeightM(xz, gT) + (gSplash > 0.0 ? simAt(xz).x : 0.0); }

// Seascape's detailed height (map_detailed: two crossing trains per octave). Octaves shorter than
// the pixel footprint fp (sea units) fade out, so the far sea stays calm instead of sparkling.
float seaDetail(vec2 uv, float t, float fp) {
  float freq = SEA_FREQ;
  float amp = SEA_HEIGHT;
  float choppy = SEA_CHOPPY;
  float lam = 13.1;                        // this octave's wavelength, sea units
  uv.x *= 0.75;
  float h = 0.0;
  for (int i = 0; i < 5; i++) {
    float w = 1.0 - smoothstep(0.12, 0.42, fp / lam);
    if (w <= 0.0) break;
    float d = seaOctave((uv + t * SEA_SPEED) * freq, choppy);
    d += seaOctave((uv - t * SEA_SPEED) * freq, choppy);
    h += d * amp * w;
    uv *= SEA_OCTAVE_M / 1.2;
    freq *= 1.9;
    amp *= 0.22;
    lam /= 3.1;
    choppy = mix(choppy, 1.0, 0.2);
  }
  return h;
}

// Surface normal (Seascape's getNormal) with the simulated ripples added. fp: metres under one pixel.
vec3 seaNormal(vec2 xz, float fp) {
  float e = max(fp * 0.9, 0.12) / SEA_M;
  float fs = fp / SEA_M;
  vec2 uv = xz / SEA_M;
  float h0 = seaDetail(uv, gT, fs);
  vec3 n = vec3(h0 - seaDetail(uv + vec2(e, 0.0), gT, fs), e, h0 - seaDetail(uv + vec2(0.0, e), gT, fs));
  n.xz /= e;
  n.y = 1.0;
  vec2 rel = abs(xz - gSimOrg);
  if (gSplash > 0.0 && max(rel.x, rel.y) < 0.5 * float(SIM_N) * SIM_DX) {
    float w = 1.0 - smoothstep(1.0, 4.0, fp);
    n.x -= (simAt(xz + vec2(SIM_DX, 0.0)).x - simAt(xz - vec2(SIM_DX, 0.0)).x) / (2.0 * SIM_DX) * w;
    n.z -= (simAt(xz + vec2(0.0, SIM_DX)).x - simAt(xz - vec2(0.0, SIM_DX)).x) / (2.0 * SIM_DX) * w;
  }
  return normalize(n);
}

// Far off, the sea falls away from under the cube like the surface of a (small) planet, so there is a
// horizon and, from high up, it curves. Distance along a ray to the level y0 over that sea, or -1.
float curvedHit(vec3 ro, vec3 rd, float y0) {
  vec2 o = ro.xz - gCamW.xz;
  float A = 0.5 * gK * dot(rd.xz, rd.xz);
  float B = rd.y + gK * dot(o, rd.xz);
  float C = ro.y - y0 + 0.5 * gK * dot(o, o);
  float disc = B * B - 4.0 * A * C;
  if (disc < 0.0) return -1.0;
  float den = C > 0.0 ? -B + sqrt(disc) : -B - sqrt(disc);
  if (abs(den) < 1e-9) return -1.0;
  float t = 2.0 * C / den;
  return t > 0.0 ? t : -1.0;
}

// Where a ray in the air first meets the sea, or -1. Close by it follows the waves; far off the mean level.
float traceSea(vec3 ro, vec3 rd, float tMax) {
  if (rd.y > -1e-4) return -1.0;
  float t0 = max((SEA_HI - ro.y) / rd.y, 0.0);
  float t1 = (SEA_LO - ro.y) / rd.y;
  if (t0 >= tMax) return -1.0;
  float tm = curvedHit(ro, rd, 0.0);
  if (tm < 0.0) return -1.0;                       // over the horizon: the sky
  if (tm > 1500.0) return tm < tMax ? tm : -1.0;
  vec3 p = ro + rd * t0;
  float ph = p.y - seaSurf(p.xz);
  if (ph <= 0.0) return t0;
  float pt = t0;
  float n = clamp(ceil((t1 - t0) / 2.2), 6.0, 20.0);
  float dtt = (t1 - t0) / n;
  for (int i = 1; i <= 20; i++) {
    if (float(i) > n) break;
    float t = t0 + dtt * float(i);
    p = ro + rd * t;
    float h = p.y - seaSurf(p.xz);
    if (h <= 0.0) {
      float ta = pt, tb = t, ha = ph, hb = h;
      for (int k = 0; k < 4; k++) {
        float tmid = mix(ta, tb, ha / (ha - hb));
        p = ro + rd * tmid;
        float hm = p.y - seaSurf(p.xz);
        if (hm > 0.0) { ta = tmid; ha = hm; } else { tb = tmid; hb = hm; }
      }
      float tr = mix(ta, tb, ha / (ha - hb));
      return tr < tMax ? tr : -1.0;
    }
    pt = t;
    ph = h;
  }
  return t1 < tMax ? t1 : -1.0;
}

// ---------------- sunlight through the waves: caustics and rays (the Ocean preset's, in metres) ----------------
const float WATER_IOR = 1.33;
const float CAUSTIC_FOCUS = 0.16;

vec3 sunInWater() { return refract(-gSunW, vec3(0.0, 1.0, 0.0), 1.0 / WATER_IOR); }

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

// How much the waves around sea-space uv gather light that has travelled c below them:
// 1 / det(I + c * Hessian(h)); 1 for flat water, above 1 in the bright lines.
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

// Sunlight at a point under water against flat water: above 1 in the caustic lines, below between them.
float causticLight(vec3 pw) {
  vec3 lw = sunInWater();
  float path = max(-pw.y, 0.0) / -lw.y;
  vec2 xz = pw.xz - lw.xz * path;
  float c = min(path, 60.0) / SEA_M * (1.0 - 1.0 / WATER_IOR) * CAUSTIC_FOCUS;
  return causticFocus(xz / SEA_M, c, gT, 2, 0.30);
}

// ---------------- the aircraft's outline, for its shadow ----------------
// Top view in the body's wing plane (x right, z aft): negative inside.
float planformD(vec2 q) {
  float x = abs(q.x);
  float d = sdSeg(vec2(x, q.y), vec2(0.0, 4.5), vec2(0.0, 66.0)) - 3.5;
  d = min(d, max(max(wLE(x) - q.y, q.y - wTE(x)), x - WING_TIP));
  d = min(d, max(max(hLE(x) - q.y, q.y - hTE(x)), x - H_TIP));
  d = min(d, sdSeg(vec2(x, q.y), vec2(15.0, 23.0), vec2(15.0, 29.5)) - 1.9);
  d = min(d, sdSeg(vec2(x, q.y), vec2(25.3, 31.5), vec2(25.3, 38.0)) - 1.9);
  return d;
}

// 0 in the aircraft's shadow, 1 in the sun, for a point given in body coordinates. The outline is
// thrown along the sun's direction; the edge softens with distance as the sun's disc does.
float planeShade(vec3 q) {
  if (gSunB.y < 0.12) return 1.0;
  float lam = (-1.2 - q.y) / gSunB.y;
  if (lam <= 0.0 || lam > 2500.0) return 1.0;
  float soft = 0.5 + 0.0093 * lam;
  vec2 pp = (q + gSunB * lam).xz;
  vec2 c = pp - vec2(0.0, 36.0);
  if (dot(c, c) > (46.0 + soft) * (46.0 + soft)) return 1.0;      // well clear of the outline
  float s = smoothstep(-soft, soft, planformD(pp));
  return mix(s, 1.0, smoothstep(600.0, 2500.0, lam));
}

float cloudShadow(vec3 pw) {
  if (pw.y > CL_BASE + 200.0 || gSunW.y < 0.05) return 1.0;
  vec3 q = pw + gSunW * ((CL_BASE + 0.3 * (CL_TOP - CL_BASE) - pw.y) / gSunW.y);
  // (no shadows where the clouds themselves are left out: far off, seen from low down)
  float there = 1.0 - smoothstep(CL_NEAR, CL_FAR, distance(q.xz, gCamW.xz)) * (1.0 - smoothstep(1800.0, 3000.0, gAlt));
  if (there <= 0.0) return 1.0;
  cloudLanesAt(q.xz);
  return 1.0 - 0.90 * smoothstep(0.0, 0.42, cloudCov(q.xz)) * there;
}

// ---------------- the aircraft ----------------
float tracePlane(vec3 ro, vec3 rd, float tMax, out float mat) {
  mat = 0.0;
  vec3 bmin = vec3(-41.8, -8.6, -0.6), bmax = vec3(41.8, 18.2, 74.2);
  vec3 rdSafe = vec3(abs(rd.x) < 1e-6 ? 1e-6 : rd.x, abs(rd.y) < 1e-6 ? 1e-6 : rd.y, abs(rd.z) < 1e-6 ? 1e-6 : rd.z);
  vec3 ta = (bmin - ro) / rdSafe, tb = (bmax - ro) / rdSafe;
  vec3 tmn = min(ta, tb), tmx = max(ta, tb);
  float tn = max(max(max(tmn.x, tmn.y), tmn.z), 0.0);
  float tf = min(min(min(tmx.x, tmx.y), tmx.z), tMax);
  if (tf <= tn) return -1.0;
  float t = tn;
  for (int i = 0; i < 140; i++) {
    vec2 h = map(ro + rd * t);
    if (h.x < 0.0004 * t + 0.003) { mat = h.y; return t; }
    t += h.x * 0.9;
    if (t > tf) break;
  }
  return -1.0;
}

// The aircraft's lamps on the scene around it (body frame): landing and taxi lights, strobes,
// navigation lights, beacons and the glow of the cabin windows.
void sceneLamps(vec3 p, vec3 n, vec3 rd, out vec3 dif, out vec3 spe) {
  dif = vec3(0.0);
  spe = vec3(0.0);
  vec3 W = vec3(1.0, 0.96, 0.90);
  for (int sgn = -1; sgn <= 1; sgn += 2) {
    float sx = float(sgn);
    spotLight(dif, spe, p, n, rd, vec3(4.35 * sx, -1.95, 19.2), normalize(vec3(0.11 * sx, -0.08, -1.0)), 0.74, 0.985, W * 420.0);
    pointLight(dif, p, n, vec3(39.75 * sx, 1.65, 52.2), vec3(60.0) * flashStrobe());
    pointLight(dif, p, n, vec3(39.75 * sx, 1.65, 45.9), (sx < 0.0 ? vec3(1.2, 0.04, 0.03) : vec3(0.05, 1.1, 0.3)) * 6.0);
    // cabin windows along each side
    vec3 a = vec3(3.6 * sx, 1.0, 10.0), b = vec3(3.6 * sx, 1.0, 54.0);
    vec3 pa = p - a, ba = b - a;
    vec3 c = a + ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    vec3 l = c - p;
    float d2 = dot(l, l);
    dif += vec3(1.0, 0.86, 0.64) * 22.0 * max(dot(n, l * inversesqrt(d2)), 0.0) * max(-l.x * sx, 0.0) * inversesqrt(d2) / (30.0 + d2);
  }
  if (gLeg > 0.95) spotLight(dif, spe, p, n, rd, taxiLightPos(), normalize(vec3(0.0, -0.08, -1.0)), 0.76, 0.95, W * 420.0);
  pointLight(dif, p, n, vec3(0.0, 4.36, 33.0), vec3(3.0, 0.05, 0.03) * 10.0 * flashBeacon(0.0));
  pointLight(dif, p, n, vec3(0.0, -4.72, 31.0), vec3(3.0, 0.05, 0.03) * 10.0 * flashBeacon(0.5));
  pointLight(dif, p, n, vec3(0.0, 1.75, 71.0), vec3(8.0) + vec3(60.0) * flashStrobe());
}

// Shade a point of the aircraft (body frame), t along the sight line. dep > 0: that deep under water.
vec3 shadePlane(vec3 p, vec3 rd, float t, float mat, float dep) {
  vec3 n = calcNormal(p, t);
  Paint P = paintAt(p, n, mat);
  float nUp = dot(n, gUpB);
  float ao = ambOcc(p, n);
  float ndv = max(dot(n, -rd), 0.0);
  float F = 0.04 + 0.96 * pow(1.0 - ndv, 5.0);
  vec3 refl = reflect(rd, n);
  bool under = dep > 0.0;
  float reflUp = (gRbw * refl).y;
  // (under water it mirrors the glow of the water round it and, looking up, the bright surface overhead)
  vec3 envS = under ? waterGlow(dep, reflUp, 400.0)
                      + vec3(0.16, 0.36, 0.50) * smoothstep(0.0, 0.6, reflUp) * exp(-W_KD * dep / max(reflUp, 0.25)) * gDay
                    : ocEnv(gRbw * refl);
  vec3 specCol = mix(vec3(1.0), P.alb, P.metal);
  vec3 col = vec3(0.0);
  if (gNight < 0.999) {
    float ndl = max(dot(n, gSunB), 0.0);
    float sh = ndl > 0.0 ? softShadow(p + n * 0.05, gSunB) : 0.0;
    vec3 sunCol = vec3(1.0, 0.96, 0.90) * 2.4 * gPlaneSun * gDay;
    vec3 sky, bounce;
    if (under) {
      // daylight filtered by the water above, gathered into caustic lines by the waves
      vec3 pw = gPosW + gRbw * (p - OC_PIVOT);
      float cau = dep < 90.0 ? mix(causticLight(pw), 1.0, smoothstep(40.0, 90.0, dep)) : 1.0;
      sunCol *= exp(-W_KD * dep) * mix(1.0, min(cau, 2.0), 0.6) * smoothstep(0.0, 1.5, dep);
      vec3 amb = waterGlow(dep, 0.0, 400.0);
      sky = amb * 1.7 * (0.5 + 0.5 * nUp);
      bounce = amb * 0.7 * (0.5 - 0.5 * nUp);
    } else {
      sky = vec3(0.20, 0.42, 0.85) * 0.75 * (0.5 + 0.5 * nUp) * mix(1.0, 1.5, gFog) * gDay;
      bounce = vec3(0.03, 0.17, 0.42) * 0.55 * (0.5 - 0.5 * nUp) * gDay;   // the sea below
      // the sun stands off to the side: light thrown back by the bright haze and clouds fills the side
      // of the aircraft that faces the viewer, so it does not go dull
      sky += vec3(0.50, 0.53, 0.58) * (0.25 + 0.75 * max(dot(n, -rd), 0.0)) * gPlaneSun * gDay;
    }
    vec3 dif = P.alb * (sunCol * ndl * sh + (sky + bounce) * ao);
    float hl = pow(max(dot(refl, gSunB), 0.0), 90.0) * 1.4 * sh;
    vec3 spc = specCol * (envS * mix(F, 0.8, P.metal) * ao + sunCol * hl * mix(0.05, 1.0, F)) * P.gloss;
    col += (1.0 - gNight) * (dif + spc);
  }
  if (gNight > 0.001) col += gNight * nightLights(p, n, rd, P, ao, nUp, gFloodB, envS, F);
  col += P.emit;
  return col;
}

// ---------------- sea surface from the air ----------------
// pw: the point on the surface, dist along the sight line, lip: 1 right at the cut face.
vec3 shadeSea(vec3 pw, vec3 rd, float dist, float lip, vec3 faceOut) {
  float fp = max(dist * gPx / max(-rd.y, 0.08), 0.05);
  vec3 n = seaNormal(pw.xz, fp);
  if (lip > 0.0) n = normalize(mix(n, normalize(n + faceOut * 1.6), lip));   // the surface curls over the cut edge
  vec4 sm = gSplash > 0.0 ? simAt(pw.xz) : vec4(0.0);
  vec3 qB = toBody(pw);

  float cs = mix(cloudShadow(pw), 0.8, smoothstep(150.0, 600.0, fp));   // too far to make out: their average
  float sun = cs * planeShade(qB) * gDay;
  float ndv = max(dot(n, -rd), 0.0);
  float F = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
  F = mix(F, max(F, 0.035), smoothstep(2.0, 30.0, fp));     // a far, rough sea mirrors a little more sky
  vec3 refl = ocSky(reflect(rd, n));

  // the water itself: daylight scattered back up from the depths, brighter on the faces turned to the sun
  vec3 rr = refract(rd, n, 1.0 / WATER_IOR);
  float light = 0.17 + 0.83 * sun;                          // deep shade under the clouds
  vec3 body = waterGlow(0.0, rr.y, 2000.0) * 1.15 * light;
  float hRel = pw.y / SEA_M + SEA_MID;
  float face = pow(clamp(dot(n, gSunW) * 0.4 + 0.6, 0.0, 1.0), 40.0);
  body += vec3(0.0, 0.16, 0.30) * (face * 0.9 + max(hRel - 0.15, 0.0) * 0.30) * sun * (1.0 - smoothstep(4.0, 40.0, fp));
  // wind patches, seen from high up
  body *= (0.92 + 0.16 * ocN2(iChannel2, (pw.xz + gCloudOff) / 700.0)) * (0.93 + 0.14 * ocN2(iChannel2, (pw.xz + gCloudOff) / 5200.0 + 3.0));

  // the aircraft seen down through the water
  if (gPosW.y < 30.0 && gPosW.y > -260.0 && distance(pw.xz, gPosW.xz) < 260.0) {
    float m;
    // (seen through a calmer surface than the real one, or it breaks up into glitter)
    vec3 rdB = dirToBody(refract(rd, normalize(mix(n, vec3(0.0, 1.0, 0.0), 0.65)), 1.0 / WATER_IOR));
    float tp = tracePlane(qB, rdB, 420.0, m);
    if (tp > 0.0) {
      float dep = -(pw.y + rr.y * tp) + pw.y;
      vec3 c = shadePlane(qB + rdB * tp, rdB, tp, m, max(dep, 0.05));
      vec3 T = exp(-W_ABS * tp * 3.0);
      body = c * T + body * (1.0 - T);
    }
  }

  vec3 col = mix(body, refl, F);
  col += vec3(1.0, 0.95, 0.85) * pow(max(dot(reflect(rd, n), gSunW), 0.0), 500.0) * 9.0 * sun;

  // foam: the wake and splashes from the simulation, and a few whitecaps on the highest crests
  float foam = 0.0;
  vec3 foamCol = vec3(0.86, 0.92, 0.96) * (0.30 + 0.70 * sun) * (gDay + 0.035);
  if (fp < 6.0) {
    float fn = 0.45 * ocN2(iChannel2, pw.xz * 0.31) + 0.35 * ocN2(iChannel2, pw.xz * 1.17 + 7.0) + 0.20 * ocN2(iChannel2, pw.xz * 3.9 + 2.0);
    // thick foam is a solid sheet; as it thins it breaks into lace, then flecks
    float fThr = 1.0 - min(sm.z, 1.4) * 0.85;
    foam = smoothstep(fThr, fThr + 0.22, fn) * smoothstep(0.02, 0.15, sm.z);
    foam = max(foam, smoothstep(0.50, 0.62, hRel) * smoothstep(0.55, 0.80, fn) * 0.55 * (1.0 - smoothstep(1.5, 6.0, fp)));
    col = mix(col, foamCol, foam);
  }

  // the aircraft's lamps on the water
  if (gNight > 0.01 && dist < 900.0) {
    vec3 dif, spe;
    sceneLamps(qB, dirToBody(n), dirToBody(rd), dif, spe);
    col += gNight * ((vec3(0.05, 0.15, 0.22) + vec3(0.8) * foam) * dif + spe * 1.5);
  }

  // a bright line right on the cut edge
  col = mix(col, vec3(0.74, 0.86, 0.94) * (0.25 + 0.75 * gDay), lip * lip * 0.5);
  // toward the horizon the sea pales into the haze it meets the sky in
  float eb = max(-(atan(rd.y, length(rd.xz)) + gDipA), 0.0);
  return mix(col, ocHorizon(), exp(-eb / mix(0.020, 0.045, gAltF)) * 0.92);
}

// ---------------- spray above the surface, bubbles under it (from the simulation) ----------------
// side = 1: spray in the air; side = -1: the plume of bubbles under the foam. Returns colour (premultiplied)
// and what is left of the light behind it in w.
vec4 marchSpray(vec3 ro, vec3 rd, float tMax, float side, float jitter) {
  float y0 = side > 0.0 ? -2.0 : -30.0, y1 = side > 0.0 ? 34.0 : 3.0;
  float ta = 0.0, tb = tMax;
  if (abs(rd.y) > 1e-4) {
    float a = (y0 - ro.y) / rd.y, b = (y1 - ro.y) / rd.y;
    ta = max(ta, min(a, b));
    tb = min(tb, max(a, b));
  } else if (ro.y < y0 || ro.y > y1) {
    return vec4(0.0, 0.0, 0.0, 1.0);
  }
  // and inside the simulation window
  float halfW = 0.5 * float(SIM_N) * SIM_DX - 2.0;
  vec2 o = ro.xz - gSimOrg;
  for (int i = 0; i < 2; i++) {
    float od = i == 0 ? o.x : o.y, dd = i == 0 ? rd.x : rd.z;
    if (abs(dd) > 1e-4) {
      float a = (-halfW - od) / dd, b = (halfW - od) / dd;
      ta = max(ta, min(a, b));
      tb = min(tb, max(a, b));
    } else if (abs(od) > halfW) {
      return vec4(0.0, 0.0, 0.0, 1.0);
    }
  }
  if (tb <= ta) return vec4(0.0, 0.0, 0.0, 1.0);
  const int N = 12;
  float ds = (tb - ta) / float(N);
  vec3 acc = vec3(0.0);
  float T = 1.0;
  for (int i = 0; i < N; i++) {
    vec3 p = ro + rd * (ta + (float(i) + jitter) * ds);
    vec4 s = simAt(p.xz);
    float amt = side > 0.0 ? s.w : s.z * 0.55;
    if (amt < 0.02) continue;
    float hgt = (p.y - s.x) * side;
    if (hgt < -0.5) continue;
    float H = side > 0.0 ? 2.5 + 11.0 * min(amt, 2.2) : 2.0 + 7.0 * min(amt, 1.5);
    float tex = 0.55 + 0.9 * ocN3(iChannel2, p * 0.21 + vec3(0.0, -gT * 0.8 * side, 0.0));
    float dens = min(amt, 1.6) * exp(-max(hgt, 0.0) / H) * tex * (side > 0.0 ? 0.20 : 0.07);
    float a = 1.0 - exp(-dens * ds);
    vec3 lit;
    if (side > 0.0) {
      lit = vec3(0.95, 0.97, 1.0) * (0.38 + 0.62 * gDay * gPlaneSun) * (gDay + 0.04);
    } else {
      float dep = max(-p.y, 0.0);
      lit = (vec3(0.55, 0.80, 0.95) * exp(-W_KD * dep) * 0.9 + waterGlow(dep, 0.0, 300.0) * 2.0) * (gDay + 0.04);
    }
    acc += T * a * lit;
    T *= 1.0 - a;
    if (T < 0.03) break;
  }
  return vec4(acc, T);
}

// ---------------- clouds ----------------
// The clouds near the cube are drawn by the cloud pass (Buffer C), once a frame, as the cube's camera
// sees them. This looks a sight line (scene coordinates) up in that picture. back: the cloud beyond the
// aircraft (rgb premultiplied, a what is left of the light behind it). front: the thinned cloud in front
// of the aircraft (x its brightness, y what it leaves).
void cloudLookup(vec3 rdS, out vec4 back, out vec2 front) {
  vec4 fr = texelFetch(iChannel3, ivec2(0, 0), 0);
  vec3 rightS = texelFetch(iChannel3, ivec2(1, 0), 0).xyz;
  vec3 upS = texelFetch(iChannel3, ivec2(2, 0), 0).xyz;
  vec3 backS = texelFetch(iChannel3, ivec2(3, 0), 0).xyz;
  vec2 res = texelFetch(iChannel3, ivec2(4, 0), 0).xy;      // (the picture's size: see Buffer C)
  vec2 tq = vec2(dot(rdS, rightS), dot(rdS, upS)) / max(dot(rdS, -backS), 1e-4);
  vec2 px = (tq - fr.xy) / max(fr.zw, vec2(1e-5)) * (0.5 * res - 2.0) + 0.5 * res - 0.5;
  px = clamp(px, vec2(1.0), res - 2.0);                 // (row 0 is the frame, not picture)
  ivec2 i = ivec2(floor(px));
  vec2 f = px - vec2(i);
  back = vec4(0.0);
  front = vec2(0.0);
  for (int k = 0; k < 4; k++) {
    ivec2 o = ivec2(k & 1, k >> 1);
    vec4 v = texelFetch(iChannel3, i + o, 0);
    vec2 b = ocUnpack(v.b), a = ocUnpack(v.a);
    float w = (o.x == 1 ? f.x : 1.0 - f.x) * (o.y == 1 ? f.y : 1.0 - f.y);
    back += vec4(v.rg, b.x, a.x) * w;
    front += vec2(b.y, a.y) * w;
  }
}

// High, thin streaks of ice cloud far above the cumulus, for a sight line that ends in the sky.
vec3 cirrus(vec3 ro, vec3 rd, vec3 sky) {
  if (rd.y < 0.015 || ro.y > 8500.0) return sky;
  float t = (9000.0 - ro.y) / rd.y;
  vec2 p = ro.xz + rd.xz * t + gCloudOff + CL_WIND * 4.0 * gT;
  p = vec2(0.82 * p.x + 0.57 * p.y, -0.57 * p.x + 0.82 * p.y);          // (the streaks run across the wind)
  float n = 0.60 * ocN2(iChannel2, p / vec2(8000.0, 2600.0)) + 0.40 * ocN2(iChannel2, p / vec2(2900.0, 900.0) + 3.7);
  float a = smoothstep(0.45, 0.85, n) * smoothstep(0.35, 0.75, ocN2(iChannel2, p / 16000.0 + 5.0));
  a *= 0.42 * exp(-t / 160000.0) * (1.0 - smoothstep(6000.0, 8500.0, ro.y));
  return mix(sky, vec3(0.90, 0.94, 1.0) * gDay + vec3(0.012, 0.016, 0.03), a);
}

// The cloud field far below, seen from high up: its tops as a flat layer over the curved sea, lit by
// the slope of their height field. eb: how far the sight line points below the horizon (rad).
// Colour, and its weight in w.
vec4 farClouds(vec3 ro, vec3 rd, float tMax, float eb) {
  float w = smoothstep(1800.0, 3000.0, gAlt) * smoothstep(0.04, 0.12, eb);
  if (w <= 0.0) return vec4(0.0);
  float tL = curvedHit(ro, rd, CL_BASE + 0.4 * (CL_TOP - CL_BASE));
  if (tL < 0.0 || tL > tMax) return vec4(0.0);
  w *= smoothstep(CL_NEAR, CL_FAR, tL * length(rd.xz));       // it takes over where the clouds in the round leave off
  if (w <= 0.0) return vec4(0.0);
  vec3 p = ro + rd * tL;
  cloudLanesAt(p.xz);
  float fp = tL * gPx / max(-rd.y, 0.06);                       // metres under one pixel
  float blur = smoothstep(90.0, 400.0, fp);                     // too far to make out the clouds: their average
  vec2 rb = cloudRaw(p.xz);
  float a = mix(smoothstep(0.0, 0.07, rb.x), 0.22, blur);
  if (a <= 0.0) return vec4(0.0);
  // the side of each heap that faces the sun is the brighter one
  float e = max(14.0, fp * 1.5);
  vec2 ps = p.xz + normalize(gSunW.xz + vec2(1e-4, 0.0)) * e;
  float slope = (cloudTopY(rb) - cloudTopY(cloudRaw(ps))) / e;
  float relief = clamp(slope * 0.8, -1.0, 1.0) * (1.0 - blur);
  float rimShade = mix(0.72, 1.0, smoothstep(0.0, 0.35, rb.x));      // thin at the rim: greyer
  vec3 lit = (vec3(1.0, 0.97, 0.92) * (0.60 + 0.34 * relief) * rimShade + vec3(0.05, 0.08, 0.14)) * gDay
           + vec3(0.020, 0.026, 0.045);
  lit = mix(lit, ocHorizon(), exp(-eb / mix(0.020, 0.045, gAltF)) * 0.92);
  return vec4(lit, a * w);
}

// ---------------- under water ----------------
// Light shafts: sheets of sunlight gathered under the crests of the main swell, running down the
// refracted sun and stopped where the aircraft shades them.
vec3 lightShafts(vec3 ro, vec3 rd, float tLen, float jitter) {
  if (gDay < 0.02 || ro.y < -260.0) return vec3(0.0);
  vec3 lw = sunInWater();
  float span = min(tLen, 300.0);
  float stepLen = span / 8.0;
  float acc = 0.0;
  for (int i = 0; i < 8; i++) {
    vec3 p = ro + rd * ((float(i) + jitter) * stepLen);
    float depth = -p.y;
    if (depth < 0.0 || depth > 220.0) continue;
    vec2 uv = (p.xz - lw.xz * (depth / -lw.y)) / SEA_M;     // where this point's sunlight came in
    uv.x *= 0.75;
    float crest = seaOctave((uv + gT * SEA_SPEED) * SEA_FREQ, SEA_CHOPPY)
                + seaOctave((uv - gT * SEA_SPEED) * SEA_FREQ, SEA_CHOPPY);
    float beam = smoothstep(0.55, 1.35, crest) * planeShade(toBody(p));
    acc += beam * exp(-depth * 0.016) * smoothstep(0.0, 14.0, depth) * stepLen;
  }
  return vec3(0.16, 0.52, 0.72) * acc * 0.0034 * gDay * mix(0.45, 1.0, smoothstep(-0.75, -0.2, rd.y));
}

// Marine snow: flakes fixed in the water that stream past as the aircraft moves, lit by what daylight
// is left and by the aircraft's lamps.
vec3 marineSnow(vec3 ro, vec3 rd, float tMax, float fpx) {
  const float CELL = 13.0;
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 9; i++) {
    float t = (float(i) + 0.5) * 24.0;
    if (t > tMax) break;
    vec3 c = floor((ro + rd * t) / CELL);
    vec3 h = ocHash33(c);
    if (h.z > 0.22) continue;
    vec3 q = (c + 0.2 + 0.6 * h) * CELL;
    q.y += sin(gT * 0.5 + h.x * 40.0) * 0.8;
    vec3 w = q - ro;
    float tc = dot(w, rd);
    if (tc < 0.0 || tc > tMax) continue;
    float r = max(0.10 + 0.14 * h.y, fpx * tc * 0.8);
    float a = exp(-max(dot(w, w) - tc * tc, 0.0) / (r * r));
    if (a < 0.01) continue;
    float dep = max(-q.y, 0.0);
    vec3 light = waterGlow(dep, 0.3, 300.0) * 1.6 + vec3(0.10, 0.22, 0.28) * exp(-W_KD * dep) * gDay;
    if (gNight > 0.01) {
      vec3 dif, spe;
      vec3 qb = toBody(q);
      sceneLamps(qb, normalize(gPosW - q) * gRbw, dirToBody(rd), dif, spe);
      light += gNight * dif * 0.9;
    }
    acc += a * light * exp(-W_ABS * tc);
  }
  return acc;
}

// Streams of bubbles from the engines and wingtips when it drives through the water (body frame).
vec3 bubbleTrails(vec3 ro, vec3 rd, float tMax) {
  float power = gSub * clamp(max(gThr, gSpeed / 30.0), 0.0, 1.0) * smoothstep(1.0, 6.0, gSpeed + gThr * 6.0);
  if (power < 0.02) return vec3(0.0);
  // (its length and its drift stop growing with speed past 28 m/s: in a fast dive it would otherwise
  // be hundreds of metres of strobing bars)
  float sp = min(gSpeed, 28.0);
  float len = 18.0 + 2.4 * sp;
  vec3 dirT = normalize(vec3(0.0, 0.0, 1.0) + gUpB * 0.10);
  float acc = 0.0;
  for (int i = 0; i < 6; i++) {
    float sx = (i & 1) == 0 ? -1.0 : 1.0;
    vec3 a = i < 2 ? vec3(15.0 * sx, -3.35, 30.0) : (i < 4 ? vec3(25.3 * sx, -2.45, 38.5) : vec3(39.6 * sx, 1.9, 51.0));
    float wide = i < 4 ? 1.0 : 0.45;
    // closest approach of the sight line and the stream
    vec3 w0 = ro - a;
    float b = dot(rd, dirT), d0 = dot(rd, w0), e0 = dot(dirT, w0);
    float den = max(1.0 - b * b, 1e-4);
    float u = clamp((e0 - b * d0) / den, 0.0, len);
    float tc = dot(a + dirT * u - ro, rd);
    if (tc < 0.0 || tc > tMax) continue;
    vec3 diff = ro + rd * tc - (a + dirT * u);
    float r = (0.9 + 0.075 * u) * wide;
    float g = exp(-dot(diff, diff) / (r * r));
    // soft threads running along the stream (not bars across it), drifting slowly aft
    float across = dot(diff, vec3(1.0, 0.0, 0.0)) / r;
    float tex = 0.45 + 0.75 * ocN2(iChannel2, vec2(across * 1.3 + float(i) * 7.3, u * 0.045 - gT * (0.5 + sp * 0.03)));
    float tail = 1.0 - u / len;
    acc += g * tex * tail * tail * wide;
  }
  float dep = max(-gPosW.y, 0.0);
  vec3 light = vec3(0.60, 0.82, 0.95) * exp(-W_KD * dep) * gDay + waterGlow(dep, 0.0, 300.0) * 3.0 + gNight * vec3(0.10, 0.13, 0.15);
  return light * acc * power * 0.42;
}

// A lamp's glow in the water: its light scattered toward the eye, summed along the sight line (body frame).
float lampGlow(vec3 ro, vec3 rd, float tEnd, vec3 lp) {
  vec3 w = lp - ro;
  float tc = dot(w, rd);
  float h = sqrt(max(dot(w, w) - tc * tc, 0.16));
  return (atan((tEnd - tc) / h) - atan(-tc / h)) / h * exp(-h / 36.0);
}

// The blue haze the aircraft's lamps light around it under water.
vec3 deepGlow(vec3 ro, vec3 rd, float tEnd) {
  vec3 blue = vec3(0.05, 0.36, 1.0);
  vec3 col = vec3(0.0);
  for (int sgn = -1; sgn <= 1; sgn += 2) {
    float sx = float(sgn);
    col += blue * 2.0 * lampGlow(ro, rd, tEnd, vec3(4.35 * sx, -1.95, 17.5));                       // landing lights
    col += blue * 0.55 * lampGlow(ro, rd, tEnd, vec3(5.6 * sx, hY(5.6) + 0.28, 65.2));              // logo lights
    col += blue * 0.45 * lampGlow(ro, rd, tEnd, vec3(3.9 * sx, 1.0, 30.0));                         // cabin windows
    col += vec3(0.5, 0.75, 1.0) * 3.0 * flashStrobe() * lampGlow(ro, rd, tEnd, vec3(39.75 * sx, 1.65, 52.2));
    col += (sx < 0.0 ? vec3(1.0, 0.04, 0.03) : vec3(0.03, 1.0, 0.3)) * 0.35 * lampGlow(ro, rd, tEnd, vec3(39.75 * sx, 1.65, 45.9));
  }
  if (gLeg > 0.95) col += blue * 1.6 * lampGlow(ro, rd, tEnd, taxiLightPos());
  col += vec3(1.0, 0.05, 0.03) * 1.3 * (flashBeacon(0.0) * lampGlow(ro, rd, tEnd, vec3(0.0, 4.4, 33.0))
                                       + flashBeacon(0.5) * lampGlow(ro, rd, tEnd, vec3(0.0, -4.76, 31.0)));
  return col;
}

// The seabed: a plain of pale rippled sand with coarse dark grit lying in the troughs. Gentle rises, no rocks.
// 1 in the bottom of a ripple: ripples that wander, fork and fade out into flat sand.
float sandTrough(vec2 xz) {
  vec2 w = vec2(ocN2(iChannel2, xz / 41.0), ocN2(iChannel2, xz / 41.0 + 17.0)) - 0.5;
  vec2 q = xz + w * 38.0;
  float ph = (q.x * 0.86 + q.y * 0.50) * 0.50 + (ocN2(iChannel2, xz / 8.0 + 3.0) - 0.5) * 2.4;
  float s = 0.5 - 0.5 * sin(ph);
  float rippled = smoothstep(0.22, 0.62, ocN2(iChannel2, xz / 63.0 + 9.0));
  return s * s * s * (0.18 + 0.82 * rippled);
}

// The seabed's reaction round the aircraft, from the simulation (Buffer B while the aircraft is deep):
// x the sand's height over the undisturbed bed (m), y how far it has been turned over (0..1), z silt in
// the water over it (0..12). Nothing away from the aircraft.
vec4 sandAt(vec2 xz) {
  if (!gSand) return vec4(0.0);
  vec2 u = (xz - gSimOrg) / SIM_DX + 0.5 * float(SIM_N) - 0.5;
  float edge = min(min(u.x, u.y), float(SIM_N) - 1.0 - max(u.x, u.y));
  if (edge < 0.5) return vec4(0.0);
  return simAt(xz) * smoothstep(0.5, 14.0, edge);           // (eased out at the window's edge)
}

float sandHeight(vec2 xz) {
  vec4 sim = sandAt(xz);
  // broad swells of the plain, then the ripples (gone where the sand has been turned over), then
  // whatever the aircraft has done to it
  float h = 2.6 * ocN2(iChannel2, xz / 240.0) - 0.42 * sandTrough(xz) * (1.0 - 0.9 * sim.y) + sim.x;
  // the ring that runs out from a hard blow
  if (gHitAge < 3.0 && gHit > 0.0) {
    float r = distance(xz, gHitXZ);
    float rr = 9.0 + 17.0 * gHit + 75.0 * gHitAge;
    h += 2.6 * gHit * exp(-(r - rr) * (r - rr) / 30.0) * (1.0 - gHitAge / 3.0) * exp(-r / 150.0);
  }
  return h;
}

// Silt thrown up from the seabed where the aircraft struck it, drags along it or blows on it: a low
// cloud (taller after a hard blow) lit by the aircraft's lamps. Laid over what the sight line (length
// tEnd) has shown so far.
vec3 siltCloud(vec3 ro, vec3 rd, float tEnd, vec3 col) {
  float bed = -OC_FLOOR;
  // how tall it stands: a hard blow throws it high, then it sinks back
  float H = 7.0 + 60.0 * gHit * exp(-gHitAge / 9.0) * smoothstep(0.0, 1.2, gHitAge);
  float top = bed + 3.2 * H + 4.0;
  float t0 = 0.0, t1 = min(tEnd, 560.0);
  if (abs(rd.y) > 1e-4) {
    float a = (top - ro.y) / rd.y;
    if (rd.y < 0.0) t0 = max(t0, a); else t1 = min(t1, a);
  } else if (ro.y > top) {
    return col;
  }
  // (only inside the simulation's window: the stretch of the line within 185 m of its middle)
  vec3 mid = vec3(gSimOrg.x, bed, gSimOrg.y);
  float tm = dot(mid - ro, rd);
  float off2 = dot(mid - ro, mid - ro) - tm * tm;
  if (off2 > 185.0 * 185.0) return col;
  float halfLen = sqrt(185.0 * 185.0 - off2);
  t0 = max(t0, tm - halfLen);
  t1 = min(t1, tm + halfLen);
  if (t1 <= t0) return col;
  float ds = (t1 - t0) / 8.0, tau = 0.0;
  vec3 lit = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    vec3 p = ro + rd * (t0 + (float(i) + 0.5) * ds);
    float sz = sandAt(p.xz).z;
    if (sz < 0.004) continue;
    float h = max(p.y - bed, 0.0);
    // billows of it, thick near the sand, thinning upward
    float puff = 0.35 + 1.3 * ocN3(iChannel2, p / 21.0 + vec3(0.0, -gT * 0.06, gT * 0.03));
    float a = sz * puff * exp(-h / H) * sqrt(9.0 / H) * ds * 0.030;
    // lit by the lamps: brightest close in
    float dL = distance(p, gPosW);
    vec3 lamp = vec3(0.42, 0.62, 0.95) * 900.0 * exp(-dL / 90.0) / (200.0 + dL * dL) * gNight
              + vec3(0.6, 0.8, 0.95) * exp(-W_KD * max(-p.y, 0.0)) * gDay;
    lit += exp(-tau) * a * lamp;
    tau += a;
  }
  return col * exp(-tau) + vec3(0.82, 0.76, 0.66) * lit;
}

vec3 shadeSeabed(vec3 pw, vec3 rd, float dist) {
  vec2 xz = pw.xz;
  float e = max(0.3, dist * gPx * 2.0);
  float h0 = sandHeight(xz);
  vec3 n = normalize(vec3(h0 - sandHeight(xz + vec2(e, 0.0)), e, h0 - sandHeight(xz + vec2(0.0, e))));
  float turned = sandAt(xz).y;                    // (turned over by the aircraft: no ripples, mixed and duller)
  float trough = sandTrough(xz) * (1.0 - 0.9 * turned);
  // grit: shell hash and small stones, thick in the troughs and scattered thinly over the crests
  float g = 0.6 * ocN2(iChannel2, xz * 0.9) + 0.4 * ocN2(iChannel2, xz * 2.3 + 5.0);
  float thr = mix(0.74, 0.40, trough);
  float grit = mix(smoothstep(thr, thr + 0.10, g), clamp((0.60 - thr) * 2.2, 0.0, 1.0), smoothstep(1.0, 4.0, e));
  vec3 sand = mix(vec3(0.76, 0.78, 0.76), vec3(0.92, 0.93, 0.90), ocN2(iChannel2, xz / 4.1));
  vec3 alb = mix(sand, vec3(0.34, 0.37, 0.37), grit * 0.85);
  alb *= 1.0 - 0.16 * trough;
  alb = mix(alb, vec3(0.60, 0.61, 0.57) * (0.80 + 0.35 * g), 0.75 * turned);
  // The seabed lies in darkness: all that lights it is the aircraft's lamps (and, were it shallower,
  // what daylight the water lets through).
  float dep = max(-pw.y, 0.0);
  float soft = 0.80 + 0.20 * clamp(dot(n, normalize(vec3(0.3, 0.8, 0.5))) * 1.25, 0.0, 1.0);
  vec3 light = vec3(0.9, 0.95, 1.0) * exp(-W_KD * dep) * gDay * soft;
  vec3 dif, spe;
  vec3 qb = toBody(pw);
  sceneLamps(qb, dirToBody(n), dirToBody(rd), dif, spe);
  // the lamps' light turns green, then blue, with the water it crosses; a little of it, scattered,
  // reaches the sand all round the aircraft
  float dL = distance(qb, vec3(0.0, -2.0, 19.0));
  // (that scattered light comes in low, from the aircraft: slopes that face it catch it and those that
  // face away lose it, which is what shows up every ridge, furrow and crater round it)
  vec3 toLamp = normalize(gPosW + vec3(0.0, 7.0, 0.0) - pw);
  float rake = 0.25 + 0.75 * clamp(dot(n, toLamp) / max(toLamp.y, 0.07), 0.0, 3.0);
  light += gNight * (dif * 14.0 * exp(-vec3(0.030, 0.010, 0.0035) * dL)
                     + vec3(0.05, 0.38, 1.0) * 1100.0 * exp(-dL / 70.0) / (120.0 + dL * dL) * rake);
  // its own soft shadow, straight down, when it sits low over the sand
  float hov = max((gPosW.y + OC_FLOOR) - 4.0, 0.0);
  vec3 qd = toBody(vec3(pw.x, gPosW.y, pw.z));
  light *= 1.0 - 0.5 * (1.0 - smoothstep(-1.0, 3.0 + hov * 0.6, planformD(qd.xz))) * (1.0 - smoothstep(10.0, 60.0, hov));
  return alb * light;
}

// Layered sediment on the cut faces below the seabed.
vec3 shadeStrata(vec3 pw, vec3 nW) {
  float depth = -OC_FLOOR - pw.y;
  float along = pw.x - pw.z;
  float warp = (ocN2(iChannel2, vec2(along / 60.0, pw.y / 30.0)) - 0.5) * 9.0;
  float band = ocN2(iChannel2, vec2(along / 90.0, (pw.y + warp) / 7.0));
  float fine = ocN2(iChannel2, vec2(along / 9.0, (pw.y + warp) / 1.6));
  vec3 col = mix(vec3(0.62, 0.63, 0.60), vec3(0.42, 0.40, 0.36), smoothstep(1.5, 9.0, depth));
  col = mix(col, vec3(0.26, 0.23, 0.20), smoothstep(18.0, 60.0, depth + warp));
  col *= 0.72 + 0.40 * band + 0.16 * fine;
  col *= 1.0 - 0.35 * smoothstep(0.60, 0.72, band) * smoothstep(6.0, 14.0, depth);
  float diff = max(dot(nW, normalize(vec3(0.5, 0.6, 0.6))), 0.0);
  return col * (0.22 + 0.30 * diff) * 0.05;      // in the dark, like the seabed above it
}

// The view into the water through a cut face: the aircraft, the underside of the waves, the seabed.
vec3 shadeUnderwater(vec3 ro, vec3 rd, float jitter) {
  float dep0 = max(-ro.y, 0.0);
  float tEnd = 2000.0;
  int kind = 0;
  if (rd.y > 1e-3) {
    // the underside of the surface
    float ts = -ro.y / rd.y;
    vec3 p = ro + rd * ts;
    ts = (seaSurf(p.xz) - ro.y) / rd.y;
    p = ro + rd * ts;
    ts = max((seaSurf(p.xz) - ro.y) / rd.y, 0.0);
    if (ts < tEnd) { tEnd = ts; kind = 1; }
  } else if (rd.y < -1e-3) {
    float tf = (-OC_FLOOR + 1.5 - ro.y) / rd.y;
    if (tf < 900.0) {
      vec3 p = ro + rd * tf;
      tf = (-OC_FLOOR + sandHeight(p.xz) - ro.y) / rd.y;
      if (tf < tEnd) { tEnd = max(tf, 0.0); kind = 2; }
      // (sandHeight is the height above the plain's level)
    }
  }
  vec3 roB = toBody(ro), rdB = dirToBody(rd);
  float m;
  float tp = tracePlane(roB, rdB, min(tEnd, 480.0), m);
  if (tp > 0.0) { tEnd = tp; kind = 3; }

  vec3 hit = vec3(0.0);
  vec3 pw = ro + rd * tEnd;
  if (kind == 3) {
    hit = shadePlane(roB + rdB * tp, rdB, tp, m, max(-pw.y, 0.05));
  } else if (kind == 2) {
    hit = shadeSeabed(pw, rd, tEnd) * (1.0 - smoothstep(450.0, 880.0, tEnd));   // it comes into view gradually
  } else if (kind == 1) {
    // Snell's window: the sky through the surface overhead, the dark water mirrored beyond it
    vec3 n = seaNormal(pw.xz, max(tEnd * gPx * 2.0, 0.3));
    vec3 ro2 = refract(rd, -n, WATER_IOR);
    vec3 mirror = waterGlow(0.0, -abs(reflect(rd, -n).y), 2000.0);
    if (dot(ro2, ro2) > 0.5) {
      float Fw = 0.02 + 0.98 * pow(1.0 - max(dot(ro2, n), 0.0), 5.0);
      hit = mix(ocSky(ro2) * 1.1 + vec3(1.0, 0.95, 0.85) * pow(max(dot(ro2, gSunW), 0.0), 60.0) * 2.0 * gDay, mirror, Fw);
    } else {
      hit = mirror + vec3(0.02, 0.07, 0.10) * pow(clamp(1.0 - abs(dot(n, rd)), 0.0, 1.0), 3.0) * gDay;
    }
    float foam = gSplash > 0.0 ? smoothstep(0.3, 1.0, simAt(pw.xz).z) : 0.0;
    hit = mix(hit, vec3(0.55, 0.72, 0.80) * (gDay + 0.03), foam * 0.8);
  }

  // (the sand is seen through clearer water than the rest, so it keeps its pale colour up close)
  vec3 col = hit * exp(-(kind == 2 ? vec3(0.0060, 0.0042, 0.0026) : W_ABS) * tEnd) + waterGlow(dep0, rd.y, tEnd);
  // bubbles under the foam, then the rays, the snow and the engines' streams, all in front of what was hit
  if (gSplash > 0.0 && dep0 < 60.0) {
    vec4 pl = marchSpray(ro, rd, min(tEnd, 400.0), -1.0, jitter);
    col = col * pl.a + pl.rgb;
  }
  col += lightShafts(ro, rd, tEnd, 0.5);
  // (thinned in a fast dive, where flakes streaming past at 100 m/s only flicker)
  col += marineSnow(ro, rd, min(tEnd, 230.0), gPx) * smoothstep(8.0, 40.0, dep0) * (1.0 - 0.7 * smoothstep(35.0, 80.0, gSpeed));
  col += bubbleTrails(roB, rdB, tEnd);
  // the aircraft's own lights: blue beams, and the haze of blue light they scatter all round it
  col += airLights(roB, rdB, kind == 0 ? -1.0 : tEnd) * mix(vec3(1.0), vec3(0.30, 0.85, 1.9) * 2.4, gNight);
  if (gNight > 0.01) col += deepGlow(roB, rdB, tEnd) * gNight * 0.75;
  if (gSilt > 0.01 && gPosW.y < -OC_FLOOR + 200.0) col = siltCloud(ro, rd, tEnd, col);
  return col;
}

// The view through the air: the aircraft, the sea, the clouds, the sky.
vec3 shadeAir(vec3 ro, vec3 rd, float tCube, vec3 faceOut, float jitter) {
  vec3 roB = toBody(ro), rdB = dirToBody(rd);
  float m;
  float tp = tracePlane(roB, rdB, 520.0, m);
  float ts = traceSea(ro, rd, tp > 0.0 ? tp : 1e6);
  vec3 col;
  float tEnd = 1e6;
  if (ts >= 0.0) {
    tEnd = ts;
    float lip = 1.0 - smoothstep(0.0, 2.6, ts * max(dot(rd, -faceOut), 0.0));
    col = shadeSea(ro + rd * ts, rd, ts, lip, faceOut);
  } else if (tp > 0.0) {
    tEnd = tp;
    col = shadePlane(roB + rdB * tp, rdB, tp, m, -1.0);
  } else {
    col = cirrus(ro, rd, ocSky(rd));
  }
  // the cloud field far below, from high up
  float eb = max(-(atan(rd.y, length(rd.xz)) + gDipA), 0.0);
  if (gAlt > 1800.0 && eb > 0.04) {
    vec4 fc = farClouds(ro, rd, tEnd, eb);
    col = mix(col, fc.rgb, fc.a);
  }
  // spray thrown up by the aircraft
  if (gSplash > 0.0 && ro.y + min(rd.y, 0.0) * min(tEnd, 600.0) < 40.0) {
    vec4 sp = marchSpray(ro, rd, min(tEnd, 600.0), 1.0, jitter);
    col = col * sp.a + sp.rgb;
  }
  // its lights: glare and beams, brighter where cloud scatters them
  col += airLights(roB, rdB, tEnd < 1e5 ? tEnd : -1.0) * (1.0 + 5.0 * gFog * gNight);
  // strobes and beacons flash the mist around it
  if (gFog > 0.01) {
    vec3 flash = vec3(1.0) * flashStrobe() * 0.5 + vec3(1.0, 0.05, 0.03) * (flashBeacon(0.0) + flashBeacon(0.5)) * 0.12;
    col += flash * gFog * (0.25 + 0.75 * gNight) * exp(-min(tEnd, 400.0) / 500.0);
  }
  // the clouds, from the cloud pass: those beyond the aircraft are hidden by it; those in front of it
  // (thinned there, so it stays in view) veil it
  vec4 back;
  vec2 front;
  cloudLookup(gRdS, back, front);
  if (ts >= 0.0 || tp <= 0.0) col = col * back.a + back.rgb;
  return col * front.y + vec3(0.93, 0.97, 1.05) * front.x;
}

// Warm cream studio backdrop with a soft cast shadow on the floor under the block (the Ocean preset's).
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

vec3 ocSoftClip(vec3 c) {
  return mix(c, 0.8 + 0.2 * (1.0 - exp(-(c - 0.8) / 0.2)), step(0.8, c));
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec4 s0 = texelFetch(iChannel0, ivec2(0, 0), 0);
  vec4 s1 = texelFetch(iChannel0, ivec2(1, 0), 0);
  vec4 s2 = texelFetch(iChannel0, ivec2(2, 0), 0);
  vec4 s3 = texelFetch(iChannel0, ivec2(3, 0), 0);
  vec4 s4 = texelFetch(iChannel0, ivec2(4, 0), 0);
  vec4 s5 = texelFetch(iChannel0, ivec2(5, 0), 0);
  vec4 s6 = texelFetch(iChannel0, ivec2(6, 0), 0);
  vec4 s7 = texelFetch(iChannel0, ivec2(7, 0), 0);
  vec4 s8 = texelFetch(iChannel0, ivec2(8, 0), 0);
  vec4 s9 = texelFetch(iChannel0, ivec2(9, 0), 0);
  vec4 s10 = texelFetch(iChannel0, ivec2(10, 0), 0);
  vec4 s11 = texelFetch(iChannel0, ivec2(11, 0), 0);
  vec4 s12 = texelFetch(iChannel0, ivec2(12, 0), 0);
  if (s9.x < 0.5) {      // before Buffer A's first frame
    s10 = vec4(1.0, 0.0, 0.0, 0.0);
    s11 = vec4(0.0);
    s12 = vec4(0.0, 1000.0, 0.0, 0.0);
    s3 = vec4(0.0, OC_START_ALT, 0.0, 0.0);
    s5 = vec4(s3.xyz, 0.0);
    s8 = vec4(0.0, 0.0, 1.0, 0.0);
  }

  // ---- the aircraft's state (as the a380 preset) ----
  gT = iTime;
  gLeg = smoothstep(0.12, 0.88, s0.x);
  gDoor = smoothstep(0.0, 0.12, s0.x) * (1.0 - smoothstep(0.88, 1.0, s0.x));
  gFlap = smoothstep(0.0, 1.0, s2.x);
  float roll = clamp(s1.z, -1.0, 1.0);
  gAilR = -roll * AIL_MAX;
  gAilL = roll * AIL_MAX;
  gSplR = max(roll, 0.0) * SPL_MAX;
  gSplL = max(-roll, 0.0) * SPL_MAX;
  gElev = -clamp(s1.w, -1.0, 1.0) * ELEV_MAX;
  gThs = s2.y;
  gRud = clamp(s2.z, -1.0, 1.0) * RUD_MAX;

  gPosW = s3.xyz;
  gCamW = s5.xyz;
  gSub = s4.w;
  gSpeed = s9.z;
  gThr = s5.w;
  gImpact = s9.y;
  gTouch = s9.w;
  gFog = s6.w;
  gSimOrg = s7.xy;
  gSkyNight = smoothstep(0.0, 1.0, s0.z);
  gDay = 1.0 - gSkyNight;
  // in the dark of the deep the aircraft's lights come on by themselves
  gNight = max(gSkyNight, smoothstep(130.0, 400.0, -gPosW.y));

  // ---- the ray through the cube: the live cube's face, or the lab preview's own isometric block ----
  vec3 posC, rdC, nFaceC, camC;
  mat3 labV = mat3(1.0);
  bool lab = false;
  if (iCubeMapping.y > 0.5) {
    posC = ghostCubePos(fragCoord);
    rdC = ghostCubeRayDir(fragCoord);
    nFaceC = iCubeFaceNormal;
    camC = transpose(iCubeView) * vec3(0.0, 0.0, 1.0);
  } else {
    vec2 uv = (fragCoord - 0.5 * iResolution.xy) / iResolution.y;
    mat3 viewM = iCubeView;
    if (iCubeMapping.w < 0.5) {
      viewM = rotX(31.0 * DEG) * rotY(-34.0 * DEG) * viewM;   // the live cube's starting view
      labV = viewM;
      lab = true;
    }
    mat3 invV = transpose(viewM);
    vec3 ro = invV * vec3(0.0, 0.0, 9.667);
    vec3 rd = normalize(invV * vec3(uv * 0.80, -2.0));
    camC = invV * vec3(0.0, 0.0, 1.0);
    vec3 inv = 1.0 / (abs(rd) + vec3(1e-5)) * sign(rd + vec3(1e-6));
    vec3 ta = (vec3(-1.0) - ro) * inv, tb = (vec3(1.0) - ro) * inv;
    vec3 lo = min(ta, tb), hi = max(ta, tb);
    float tn = max(max(lo.x, lo.y), lo.z), tf = min(min(hi.x, hi.y), hi.z);
    if (tf <= max(tn, 0.0)) {
      fragColor = vec4(studioBackdrop(uv, ro, rd), 1.0);
      return;
    }
    posC = ro + rd * tn;
    rdC = rd;
    vec3 a = abs(posC);
    nFaceC = a.x >= a.y && a.x >= a.z ? vec3(sign(posC.x), 0.0, 0.0)
           : (a.y >= a.z ? vec3(0.0, sign(posC.y), 0.0) : vec3(0.0, 0.0, sign(posC.z)));
  }
  gPx = clamp(length(fwidth(rdC)), 2e-4, 4e-3);

  // ---- cube -> scene (world-upright, metres, centred on the cube) -> world ----
  mat3 G = iCubeGravityFrame;
  vec2 yf = dot(s8.zw, s8.zw) > 0.25 ? s8.zw : vec2(1.0, 0.0);
  mat3 Y = mat3(yf.x, 0.0, -yf.y, 0.0, 1.0, 0.0, yf.y, 0.0, yf.x);     // pins the yaw to the cube's axes
  mat3 S = Y * G;
  if (lab) S = ocLabFrame(labV, iCubeView, G);
  vec3 roS = S * posC * OC_CUBE_M;
  vec3 rdS = normalize(S * rdC);
  gRdS = rdS;
  vec3 camS = S * camC;
  vec3 nS = S * nFaceC;
  // the cube keeps the aircraft's heading fixed in view; the world turns under it
  mat3 Rvw = rotY(s3.w - OC_HEADING);
  vec3 roW = gCamW + Rvw * roS;
  vec3 rdW = Rvw * rdS;
  vec3 nW = Rvw * nS;

  // attitude, with a little life in the air and the rocking of the waves afloat
  float air = 1.0 - smoothstep(0.0, 0.3, gSub);
  float bank = s1.x + 0.6 * DEG * sin(gT * 0.37) * air + s8.y;
  float pitch = s1.y + 0.4 * DEG * sin(gT * 0.53 + 1.3) * air + s8.x;
  gRbw = rotY(s3.w) * rotX(pitch) * rotZ(-bank);
  gPosW.y += 0.35 * sin(gT * 0.41) * air;
  // Sun and night fill stay where they are relative to the viewer, so the side facing you is lit.
  mat3 Rsun = rotY(atan(camS.x, camS.z));
  gSunW = Rvw * (Rsun * normalize(OC_SUN_DIR));
  gSunB = gSunW * gRbw;
  gFloodB = (Rvw * (Rsun * normalize(FLOOD_DIR))) * gRbw;
  gUpB = vec3(0.0, 1.0, 0.0) * gRbw;
  gPlaneSun = s10.x * mix(1.0, 0.45, gFog);
  gSplash = s10.y;
  gCloudOff = s10.zw;
  gBury = s11.x;
  gSilt = s11.y;
  gSand = s3.y < -OC_FLOOR + OC_SAND_ZONE;
  if (gSand) gSplash = 0.0;       // (the window holds sand, not waves: nothing up here reads it as water)
  gHit = s12.x;
  gHitAge = s12.y;
  gHitXZ = s12.zw;

  // ---- how the far world looks from this height ----
  gAlt = max(gCamW.y, 0.0);
  gAltF = 1.0 - exp(-gAlt / 9000.0);
  float dip0 = OC_DIP_MAX * pow(clamp(gAlt / OC_CEILING, 0.0, 1.0), 0.8);
  // Through so narrow a window a real horizon would look straight however high you were. So the horizon
  // dips further to either side of the view's centre line: that is what makes the earth look curved.
  vec2 fwdH = -camS.xz / max(length(camS.xz), 1e-4);
  vec2 rdH = rdS.xz / max(length(rdS.xz), 1e-4);
  float lat = fwdH.x * rdH.y - fwdH.y * rdH.x;
  float tanDip = tan(dip0) + 0.9 * lat * lat * (dip0 / OC_DIP_MAX);
  gDipA = atan(tanDip);
  gK = tanDip * tanDip / (2.0 * max(gAlt, 1.0));

  float jitter = ocHash(fragCoord + 0.37);
  // how far the sight line stays inside the cube
  vec3 invC = 1.0 / (abs(rdC) + vec3(1e-5)) * sign(rdC + vec3(1e-6));
  vec3 exitC = max((vec3(-1.0) - posC) * invC, (vec3(1.0) - posC) * invC);
  float tCube = min(min(exitC.x, exitC.y), exitC.z) * OC_CUBE_M;

  // ---- which part of the cut is this: sediment, water or air ----
  float surfY = abs(roW.y) < 12.0 ? seaSurf(roW.xz) : 0.0;
  float bedY = -OC_FLOOR + (roW.y < -OC_FLOOR + 12.0 ? sandHeight(roW.xz) : 0.0);
  float side = 1.0 - smoothstep(0.80, 0.96, abs(nW.y));          // 1 on the cube's side faces
  float below = surfY - roW.y;
  float pxM = gPx * 1100.0;                                       // metres per pixel on the cube's faces
  vec3 col;
  if (roW.y < bedY) {
    col = shadeStrata(roW, nW);
    col = mix(col, vec3(0.70, 0.72, 0.70) * 0.02, exp(-(bedY - roW.y) / (0.25 + pxM)) * 0.6);
  } else if (below > 0.0) {
    col = shadeUnderwater(roW, rdW, jitter);
    // the glassy skin of the cut: lit along the cube's edges, a faint sheen across the face
    vec3 ac = abs(posC);
    float a1 = max(ac.x, max(ac.y, ac.z));
    float a3 = min(ac.x, min(ac.y, ac.z));
    float edgeD = 1.0 - (ac.x + ac.y + ac.z - a1 - a3);
    float lightHere = exp(-0.006 * max(-roW.y, 0.0)) * gDay + 0.035 * exp(-0.004 * max(-roW.y, 0.0));
    float glass = exp(-edgeD / 0.0035) * 0.45 + (1.0 - smoothstep(0.0, 0.035, edgeD)) * 0.07;
    col += vec3(0.42, 0.66, 0.80) * glass * lightHere;
    col += vec3(0.02, 0.04, 0.06) * pow(1.0 - abs(dot(rdC, nFaceC)), 3.0) * lightHere;
    // a slightly darker band just under the waterline
    col *= 1.0 - 0.22 * smoothstep(0.0, 0.8, below) * (1.0 - smoothstep(1.5, 5.0, below)) * side;
  } else {
    col = shadeAir(roW, rdW, tCube, nW, jitter);
  }
  // the meniscus: a crisp bright line where the surface meets the cut
  col += vec3(0.62, 0.80, 0.90) * exp(-abs(below) / (0.22 + pxM * 0.7)) * 0.5 * side * (gDay + 0.05)
       * step(-12.0, roW.y);

  col = pow(ocSoftClip(max(col, 0.0)), vec3(1.0 / 2.2));
  fragColor = vec4(col, 1.0);
}
`;

export const A380_OCEAN_IMAGE = `// a380 ocean: the a380 preset's aircraft over a vast sea, in the Ocean preset's cutaway cube.
// The first part is the a380 preset's aircraft; the scene and the controls follow it (search "a380 ocean: the scene").
${A380_MODEL}${OCEAN_SCENE}`;
