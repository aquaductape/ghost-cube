// Lazy-loaded Rapier3D convex-hull rigid-body physics for the broken Ghost Cube:
//   • Exact 3D convex hull collider per cubie (zero interpenetration, real 3×3
//     inertia tensor, true Coulomb static/dynamic friction, and clean sleeping).
//   • Studio world frame pitch-matched at break time to the viewer's camera
//     elevation (e.g. 0° straight-on or 31° 3/4 view) so any flat-bottom cube
//     sits squarely on the invisible bottom tray while tilted or shuffled cubes
//     naturally spill overhanging/unbalanced pieces onto the open shadow floor.
//   • One kinematic invisible bottom tray generated once at break; rolling 180°
//     flips the tray above the cube and releases every cubie onto the floor.
//   • Open floor plane with zero invisible side walls so fallen cubies land and
//     settle naturally. Horizontal turntable spin (Y-axis yaw) rotates the whole
//     scene including fallen cubies; vertical pitch and flat-on-screen Z-roll
//     only tilt/roll the main cube and platform, leaving fallen cubies untouched.

import { ColliderDesc, CoefficientCombineRule, RigidBodyDesc, World } from '@dimforge/rapier3d';
import type { Collider, RigidBody } from '@dimforge/rapier3d';
import { AXES, DEG, add, clamp, dot, ease, length, mat3, normalize, scale, sub } from './math';
import type { Mat3, Vec2, Vec3 } from './math';
import type { Puzzle } from './puzzle';
import { appendClearanceRecovery } from './repair-clearance';
import { CAMERA } from './renderer';
import type { Staged } from './renderer';

const GRAVITY = 15.5;
const FIXED_DT = 1 / 120;
const MAX_SUBSTEPS = 4;

// Invisible platform tray generated once under the bottom contact patch.
// Matches the shallow bottom tray in the reference diagrams: a flat slab under
// the lowest vertices plus a low outer perimeter lip that stops a solved flat
// base from splaying outward under internal oblique-cut pressure, while still
// letting tilted/overhanging shuffled pieces spill straight over the edge.
const PLATFORM_SLICE_H = 0.34;     // bottom vertex band defining the tray footprint
const PLATFORM_MARGIN = 0.03;      // tight margin around bottom contact vertices
const PLATFORM_THICKNESS = 0.18;
const PLATFORM_RIM_H = 0.28;       // shallow tray lip around the bottom perimeter
const PLATFORM_RIM_T = 0.14;
const PLATFORM_UP_CUTOFF = 0.08;   // cos(~85°): inverted/vertical platform releases all pieces

const REPAIR_DOCK_OFFSET = 0.24;    // tight approach standoff right outside each slot (no exploded cloud)
const REPAIR_FPS = 60;              // 60Hz exact-SAT sequential rollout & space-time scheduling grid
const REPAIR_DOCK_FRAMES = 5;       // smooth 83ms final seat-in glide from tight dock offset into slot
const REPAIR_STILL_FRAMES = 24;     // let short pauses resolve before recovering a blocked assembly
const REPAIR_CLEARANCE_MAX_SEC = 5.5;
const REPAIR_COMPACT_MS = 380;      // quick settle when 0 pieces fell off the platform
const SHADOW_MORPH_BREAK_SEC = 0.45;

// Rapier 16-bit collision group bitmasks: (membership << 16) | filter.
const GRP_PLATFORM = 0x0001;
const GRP_HELD = 0x0002;
const GRP_FLOOR = 0x0004;
const GRP_FALLEN = 0x0008;

const MASK_PLATFORM = (GRP_PLATFORM << 16) | GRP_HELD;
const MASK_HELD = (GRP_HELD << 16) | (GRP_PLATFORM | GRP_HELD | GRP_FLOOR | GRP_FALLEN);
const MASK_FLOOR = (GRP_FLOOR << 16) | (GRP_HELD | GRP_FALLEN);
const MASK_FALLEN = (GRP_FALLEN << 16) | (GRP_FLOOR | GRP_FALLEN | GRP_HELD);

// Derive the studio table's camera elevation from the cube's view orientation
// at break time: straight-on (0°) stays 0°, default 3/4 view stays 31°, while
// sideways, steep, or upward-looking views blend smoothly into a positive
// downward-looking tabletop angle so the camera NEVER sits below the floor
// plane looking at the underside of fallen cubies.
function computeStudioPitch(view: Mat3): number {
  let bestY = Infinity;
  let nx = 0, ny = -1, nz = 0;
  for (let col = 0; col < 3; col++) {
    const x = view[col], y = view[3 + col], z = view[6 + col];
    if (y < bestY) { bestY = y; nx = x; ny = y; nz = z; }
    if (-y < bestY) { bestY = -y; nx = -x; ny = -y; nz = -z; }
  }
  const rawAngle = Math.atan2(-nz, -ny);
  const rawPitch = clamp(rawAngle, 0, 38 * DEG);
  const sideBlend = clamp((Math.abs(nx) - 0.22) / 0.28, 0, 1);
  const steepBlend = clamp((ny + 0.84) / 0.14, 0, 1);
  const negBlend = clamp(-rawAngle / (18 * DEG), 0, 1);
  const blend = Math.max(sideBlend, steepBlend, negBlend);
  const s = blend * blend * (3 - 2 * blend);
  return Math.max(0, rawPitch * (1 - s) + 28 * DEG * s);
}

type Quat = { x: number; y: number; z: number; w: number };

function quatToMat3(q: Quat): Mat3 {
  const { x, y, z, w } = q;
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
    2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
  ];
}

function mat3ToQuat(m: Mat3): Quat {
  const tr = m[0] + m[4] + m[8];
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1.0) * 2;
    w = 0.25 * s;
    x = (m[7] - m[5]) / s;
    y = (m[2] - m[6]) / s;
    z = (m[3] - m[1]) / s;
  } else if (m[0] > m[4] && m[0] > m[8]) {
    const s = Math.sqrt(1.0 + m[0] - m[4] - m[8]) * 2;
    w = (m[7] - m[5]) / s;
    x = 0.25 * s;
    y = (m[1] + m[3]) / s;
    z = (m[2] + m[6]) / s;
  } else if (m[4] > m[8]) {
    const s = Math.sqrt(1.0 + m[4] - m[0] - m[8]) * 2;
    w = (m[2] - m[6]) / s;
    x = (m[1] + m[3]) / s;
    y = 0.25 * s;
    z = (m[5] + m[7]) / s;
  } else {
    const s = Math.sqrt(1.0 + m[8] - m[0] - m[4]) * 2;
    w = (m[3] - m[1]) / s;
    x = (m[2] + m[6]) / s;
    y = (m[5] + m[7]) / s;
    z = 0.25 * s;
  }
  const inv = 1 / (Math.hypot(x, y, z, w) || 1);
  return { x: x * inv, y: y * inv, z: z * inv, w: w * inv };
}

// 2D monotone-chain convex hull in (x, z) for the invisible platform footprint.
function convexHull2D(pts: Vec2[]): Vec2[] {
  if (pts.length <= 3) return pts;
  const sorted = [...pts].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const cross2 = (o: Vec2, a: Vec2, b: Vec2) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Vec2[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross2(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross2(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function expandHull2D(hull: Vec2[], margin: number): Vec2[] {
  if (hull.length < 3 || margin <= 0) return hull;
  let cx = 0, cz = 0;
  for (const [x, z] of hull) { cx += x; cz += z; }
  cx /= hull.length;
  cz /= hull.length;
  return hull.map(([x, z]) => {
    const dx = x - cx, dz = z - cz;
    const d = Math.hypot(dx, dz) || 1;
    return [x + (dx / d) * margin, z + (dz / d) * margin] as const;
  });
}

function pointInConvex2D(x: number, z: number, hull: readonly Vec2[]): boolean {
  const n = hull.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i++) {
    const [ax, az] = hull[i];
    const [bx, bz] = hull[(i + 1) % n];
    if ((bx - ax) * (z - az) - (bz - az) * (x - ax) < -1e-4) return false;
  }
  return true;
}

function hash(i: number, salt: number): number {
  const s = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
}

interface PieceBody {
  rb: RigidBody;
  collider: Collider;
  middle: Vec3;
  localVerts: readonly Vec3[];
  localNormals: readonly Vec3[];
  localEdges: readonly Vec3[];
  radius: number;
  tier: 0 | 1 | 2;
  fallen: boolean;
  // 60Hz coupled layer-by-layer climbing trajectory (Studio Space).
  repairOrder: number;
  repairStartPosS: Vec3;
  repairStartRotS: Mat3;
  repairTargetPosS: Vec3;
  repairTargetRotS: Mat3;
  repairRotAxis: Vec3;
  repairRotAngle: number;
  repairFramesPos: Vec3[];
  repairFramesRotU: number[];
  repairLaunchFrame: number;
  repairEndFrame: number;
  repairSwirlSign: number;
}

// Exact 3D Separating Axis Theorem (faces + unique edge cross products) for two
// convex polyhedra in Studio World Space, taking centered local vertices + world
// centers so callers never allocate translated world-vertex arrays. Returns the
// minimum translation vector pushing `A` away from `B`, or `null` if separated.
function satSeparation(
  vertsA: readonly Vec3[], normalsA: readonly Vec3[], edgesA: readonly Vec3[], centerA: Vec3,
  vertsB: readonly Vec3[], normalsB: readonly Vec3[], edgesB: readonly Vec3[], centerB: Vec3,
  margin: number,
): Vec3 | null {
  const cdx = centerB[0] - centerA[0];
  const cdy = centerB[1] - centerA[1];
  const cdz = centerB[2] - centerA[2];
  const cLenSq = cdx * cdx + cdy * cdy + cdz * cdz;
  const nA = vertsA.length;
  const nB = vertsB.length;

  // Fast 1-axis early-out along center-to-center vector (pure separating test;
  // never used as MTV since polyhedron MTVs lie on face normals or edge crosses).
  if (cLenSq > 1e-8) {
    const inv = 1 / Math.sqrt(cLenSq);
    const nx = cdx * inv, ny = cdy * inv, nz = cdz * inv;
    let minA = Infinity, maxA = -Infinity;
    for (let i = 0; i < nA; i++) {
      const v = vertsA[i];
      const p = v[0] * nx + v[1] * ny + v[2] * nz;
      if (p < minA) minA = p;
      if (p > maxA) maxA = p;
    }
    let minB = Infinity, maxB = -Infinity;
    for (let i = 0; i < nB; i++) {
      const v = vertsB[i];
      const p = v[0] * nx + v[1] * ny + v[2] * nz;
      if (p < minB) minB = p;
      if (p > maxB) maxB = p;
    }
    const dOff = cdx * nx + cdy * ny + cdz * nz;
    if (maxB - minA + dOff + margin <= 0 || maxA - minB - dOff + margin <= 0) return null;
  }

  let minOv = Infinity;
  let bx = 0, by = 0, bz = 0;
  let hasBest = false;

  const testUnitAxis = (nx: number, ny: number, nz: number): boolean => {
    let minA = Infinity, maxA = -Infinity;
    for (let i = 0; i < nA; i++) {
      const v = vertsA[i];
      const p = v[0] * nx + v[1] * ny + v[2] * nz;
      if (p < minA) minA = p;
      if (p > maxA) maxA = p;
    }
    let minB = Infinity, maxB = -Infinity;
    for (let i = 0; i < nB; i++) {
      const v = vertsB[i];
      const p = v[0] * nx + v[1] * ny + v[2] * nz;
      if (p < minB) minB = p;
      if (p > maxB) maxB = p;
    }
    const dOff = cdx * nx + cdy * ny + cdz * nz;
    const pushPos = maxB - minA + dOff + margin;
    const pushNeg = maxA - minB - dOff + margin;
    if (pushPos <= 0 || pushNeg <= 0) return false;
    const ov = pushPos <= pushNeg ? pushPos : pushNeg;
    if (ov < minOv) {
      minOv = ov;
      const sign = pushPos <= pushNeg ? 1 : -1;
      bx = nx * sign;
      by = ny * sign;
      bz = nz * sign;
      hasBest = true;
    }
    return true;
  };

  for (let i = 0; i < normalsA.length; i++) {
    const n = normalsA[i];
    if (!testUnitAxis(n[0], n[1], n[2])) return null;
  }
  for (let i = 0; i < normalsB.length; i++) {
    const n = normalsB[i];
    if (!testUnitAxis(n[0], n[1], n[2])) return null;
  }
  for (let i = 0; i < edgesA.length; i++) {
    const a = edgesA[i];
    for (let j = 0; j < edgesB.length; j++) {
      const b = edgesB[j];
      const ax = a[1] * b[2] - a[2] * b[1];
      const ay = a[2] * b[0] - a[0] * b[2];
      const az = a[0] * b[1] - a[1] * b[0];
      const lenSq = ax * ax + ay * ay + az * az;
      if (lenSq < 1e-10) continue;
      const inv = 1 / Math.sqrt(lenSq);
      if (!testUnitAxis(ax * inv, ay * inv, az * inv)) return null;
    }
  }
  return hasBest ? [bx * minOv, by * minOv, bz * minOv] : null;
}

function distSq3(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

// Deduplicate unit direction vectors (treating +d and -d as the same SAT axis).
function uniqueDirections(raw: Vec3[]): Vec3[] {
  const out: Vec3[] = [];
  for (const v of raw) {
    const l = length(v);
    if (l < 1e-4) continue;
    const u = scale(v, 1 / l);
    if (!out.some((o) => Math.abs(dot(o, u)) > 0.996)) out.push(u);
  }
  return out;
}

export interface BreakInit {
  puzzle: Puzzle;
  view: Mat3;
  explode: number;
  strainAxis: number;
  strainAngle: number;
  strainWeights: readonly number[];
  strainDirs: readonly Vec3[];
  middles: readonly Vec3[];
  corners: readonly (readonly Vec3[])[];
}

export interface BreakStepResult {
  staged: Staged[];
  fallenCount: number;
  restingCount: number;
}

export class BreakSimulation {
  readonly #puzzle: Puzzle;
  readonly #explode: number;
  readonly #viewBreakT: Mat3;
  readonly #studioPitch: number;
  readonly #studioToView: Mat3;
  readonly #viewToStudio: Mat3;
  readonly #studioUpView: Vec3;
  readonly #floorY: number;
  readonly #world: World;
  readonly #platform: RigidBody;
  readonly #platformY: number;
  readonly #platformHull: Vec2[];
  readonly #pieces: PieceBody[];

  #turntableYaw = 0;
  #accum = 0;
  #breakAge = 0;
  #shadowMorph = 0;
  #disposed = false;
  #repairing = false;
  #repairReduced = false;
  #repairPlanned = false;
  #repairPrecise = false;
  #repairClearance: { startSec: number; speed: number } | null = null;
  #repairLastNow = 0;
  #repairElapsedSec = 0;
  #repairTotalSec = 0;
  #repairMorphStart = 1;
  #repairCompact = false;
  #grab: {
    piece: number;
    viewZ: number;
    offsetV: Vec3;
    targetS: Vec3;
    active: boolean;
  } | null = null;

  constructor(init: BreakInit) {
    this.#puzzle = init.puzzle;
    this.#explode = init.explode;
    this.#viewBreakT = mat3.transpose(init.view);

    const studioPitch = computeStudioPitch(init.view);
    const studioToView = mat3.rotation(AXES[0], studioPitch);
    const viewToStudio = mat3.transpose(studioToView);
    this.#studioPitch = studioPitch;
    this.#studioToView = studioToView;
    this.#viewToStudio = viewToStudio;
    this.#studioUpView = [0, Math.cos(studioPitch), Math.sin(studioPitch)];

    const world = new World({ x: 0, y: -GRAVITY, z: 0 });
    world.timestep = FIXED_DT;
    world.numSolverIterations = 8;
    world.numInternalPgsIterations = 2;
    this.#world = world;

    const toBreakView = mat3.mul(init.view, init.puzzle.frame);
    const toBreakStudio = mat3.mul(viewToStudio, toBreakView);
    const strainSign = Math.sign(init.strainAngle) || 1;

    // 1. Create exact convex-hull dynamic rigid bodies for all 26 cubies in Studio Space.
    const pieces: PieceBody[] = [];
    const allVertsStudio: Vec3[] = [];
    let minStudioY = Infinity;

    init.puzzle.pieces.forEach((piece, p) => {
      const layerRot = mat3.rotation(AXES[1], init.puzzle.baseAngle(1, piece.pos[1]));
      const layerToStudio = mat3.mul(toBreakStudio, layerRot);
      let rotS = mat3.mul(layerToStudio, piece.rot);
      let shiftS = init.explode ? mat3.apply(layerToStudio, scale(piece.pos, init.explode)) : ([0, 0, 0] as Vec3);

      const middle = init.middles[p];
      const w = init.strainWeights[p] ?? 0;
      // Spawn every convex hull at its exact non-overlapping puzzle pose (never
      // baked into the interpenetrating jammed strain rotation, which would cause
      // Rapier's depenetration solver to explosively blast adjacent layers apart).
      const centerS = add(mat3.apply(rotS, middle), shiftS);
      // Tiny clean separation outward so adjacent faces start 100% disjoint & crisp.
      const outDir = length(centerS) > 1e-4 ? normalize(centerS) : ([0, 1, 0] as Vec3);
      const nudgeDir = w > 0 && init.strainDirs[p]
        ? mat3.apply(toBreakStudio, init.strainDirs[p])
        : outDir;
      const startPos = add(centerS, add(scale(outDir, 0.010), scale(nudgeDir, w * 0.012)));

      const localVerts = init.corners[p].map((v) => sub(v, middle));
      // Near-exact convex hull collider (0.6% inset) keeps visual faces flush
      // with zero interpenetration and rock-solid flat resting stability.
      const hullVerts = new Float32Array(localVerts.length * 3);
      let radius = 0;
      for (let i = 0; i < localVerts.length; i++) {
        const lv = localVerts[i];
        const r = length(lv);
        if (r > radius) radius = r;
        hullVerts[i * 3] = lv[0] * 0.994;
        hullVerts[i * 3 + 1] = lv[1] * 0.994;
        hullVerts[i * 3 + 2] = lv[2] * 0.994;
        const vs = add(mat3.apply(rotS, lv), startPos);
        allVertsStudio.push(vs);
        if (vs[1] < minStudioY) minStudioY = vs[1];
      }

      const rbDesc = RigidBodyDesc.dynamic()
        .setTranslation(startPos[0], startPos[1], startPos[2])
        .setRotation(mat3ToQuat(rotS))
        .setLinearDamping(0.14)
        .setAngularDamping(0.28)
        .setCanSleep(true)
        .setCcdEnabled(true);
      const rb = world.createRigidBody(rbDesc);

      // Gentle snap impulse on the forced strained cut so the break feels tactile
      // without launching stable stacked pieces off a flat base.
      if (w > 0.5) {
        const kick = 0.08 + w * 0.14;
        rb.setLinvel({
          x: nudgeDir[0] * kick + hash(p, 2) * 0.04,
          y: Math.max(-0.04, nudgeDir[1] * kick * 0.25),
          z: nudgeDir[2] * kick + hash(p, 3) * 0.04,
        }, true);
        rb.setAngvel({
          x: hash(p, 5) * 0.20 * w * strainSign,
          y: hash(p, 6) * 0.14 * w * strainSign,
          z: hash(p, 7) * 0.20 * w * strainSign,
        }, true);
      }

      const hullDesc = ColliderDesc.convexHull(hullVerts) ?? ColliderDesc.cuboid(0.4, 0.4, 0.4);
      hullDesc
        .setFriction(clamp(0.92 + hash(p, 1) * 0.05, 0.85, 1.0))
        .setFrictionCombineRule(CoefficientCombineRule.Average)
        .setRestitution(0.10)
        .setRestitutionCombineRule(CoefficientCombineRule.Min)
        .setDensity(1.0)
        .setCollisionGroups(MASK_HELD);
      const collider = world.createCollider(hullDesc, rb);

      const tier: 0 | 1 | 2 = piece.type === 'center' ? 0 : piece.type === 'edge' ? 1 : 2;
      const localNormals = uniqueDirections(piece.faces.map((f) => f.normal));
      const rawEdges: Vec3[] = [];
      for (const f of piece.faces) {
        const fv = f.verts;
        for (let k = 0; k < fv.length; k++) {
          rawEdges.push(sub(fv[(k + 1) % fv.length], fv[k]));
        }
      }
      const localEdges = uniqueDirections(rawEdges);
      pieces.push({
        rb,
        collider,
        middle,
        localVerts,
        localNormals,
        localEdges,
        radius,
        tier,
        fallen: false,
        repairOrder: p,
        repairStartPosS: startPos,
        repairStartRotS: rotS,
        repairTargetPosS: startPos,
        repairTargetRotS: rotS,
        repairRotAxis: [0, 1, 0],
        repairRotAngle: 0,
        repairFramesPos: [startPos],
        repairFramesRotU: [0],
        repairLaunchFrame: 0,
        repairEndFrame: 1,
        repairSwirlSign: hash(p, 19) >= 0 ? 1 : -1,
      });
    });

    const baseFloorY = -2.85 + 0.15 * clamp(studioPitch / (31 * DEG), 0, 1);
    const floorY = Math.min(baseFloorY, minStudioY - 0.85);
    this.#floorY = floorY;

    // 2. Generate the ONE kinematic invisible supporting platform in Studio Space
    //    directly beneath the cube's actual bottom contact slice.
    this.#platformY = minStudioY;
    const bottomPts: Vec2[] = [];
    for (const v of allVertsStudio) {
      if (v[1] <= minStudioY + PLATFORM_SLICE_H) bottomPts.push([v[0], v[2]]);
    }
    const hull2D = expandHull2D(
      convexHull2D(bottomPts.length >= 3 ? bottomPts : allVertsStudio.map((v) => [v[0], v[2]] as const)),
      PLATFORM_MARGIN,
    );
    this.#platformHull = hull2D;

    // Extrude the 2D bottom footprint into a thin 3D rigid slab right below minStudioY.
    const platVerts = new Float32Array(hull2D.length * 2 * 3);
    const topY = minStudioY - 0.004;
    const botY = topY - PLATFORM_THICKNESS;
    for (let i = 0; i < hull2D.length; i++) {
      const [x, z] = hull2D[i];
      platVerts[i * 3] = x;
      platVerts[i * 3 + 1] = topY;
      platVerts[i * 3 + 2] = z;
      const j = (hull2D.length + i) * 3;
      platVerts[j] = x;
      platVerts[j + 1] = botY;
      platVerts[j + 2] = z;
    }

    const platformRb = world.createRigidBody(
      RigidBodyDesc.kinematicPositionBased()
        .setTranslation(0, 0, 0)
        .setRotation({ x: 0, y: 0, z: 0, w: 1 }),
    );
    const platCol = ColliderDesc.convexHull(platVerts) ?? ColliderDesc.cuboid(1.2, 0.08, 1.2);
    platCol
      .setFriction(1.05)
      .setFrictionCombineRule(CoefficientCombineRule.Average)
      .setRestitution(0.04)
      .setCollisionGroups(MASK_PLATFORM);
    world.createCollider(platCol, platformRb);

    // Attach shallow perimeter lip walls strictly OUTSIDE hull2D so a solved
    // upright cube's bottom layer cannot splay sideways under internal 46° cuts,
    // while tilted/shuffled overhanging pieces still tumble right over the lip.
    const rimHalfY = PLATFORM_RIM_H * 0.5;
    const rimCenterY = topY + rimHalfY;
    for (let i = 0; i < hull2D.length; i++) {
      const [ax, az] = hull2D[i];
      const [bx, bz] = hull2D[(i + 1) % hull2D.length];
      const dx = bx - ax, dz = bz - az;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 0.05) continue;
      // CCW hull in (x, z) => outward unit normal is (+dz / len, -dx / len).
      const nx = dz / edgeLen;
      const nz = -dx / edgeLen;
      const mx = (ax + bx) * 0.5 + nx * (PLATFORM_RIM_T * 0.5 + 0.008);
      const mz = (az + bz) * 0.5 + nz * (PLATFORM_RIM_T * 0.5 + 0.008);
      const yaw = Math.atan2(-dz, dx);
      const rimCol = ColliderDesc.cuboid(edgeLen * 0.5 + 0.04, rimHalfY, PLATFORM_RIM_T * 0.5)
        .setTranslation(mx, rimCenterY, mz)
        .setRotation({ x: 0, y: Math.sin(yaw * 0.5), z: 0, w: Math.cos(yaw * 0.5) })
        .setFriction(0.90)
        .setFrictionCombineRule(CoefficientCombineRule.Average)
        .setRestitution(0.04)
        .setCollisionGroups(MASK_PLATFORM);
      world.createCollider(rimCol, platformRb);
    }
    this.#platform = platformRb;

    // 3. Wide open Studio Shadow Floor (`y_studio = floorY`) with ZERO side walls
    //    so fallen cubies tumble, slide, and rest naturally on the floor.
    const floorRb = world.createRigidBody(RigidBodyDesc.fixed());
    const floorCol = ColliderDesc.cuboid(100, 0.5, 100)
      .setTranslation(0, floorY - 0.5, 0)
      .setFriction(0.94)
      .setFrictionCombineRule(CoefficientCombineRule.Average)
      .setRestitution(0.10)
      .setCollisionGroups(MASK_FLOOR);
    world.createCollider(floorCol, floorRb);

    this.#pieces = pieces;
  }

  get repairing(): boolean { return this.#repairing; }
  get studioUpView(): Vec3 { return this.#studioUpView; }
  get turntableYaw(): number { return this.#turntableYaw; }
  get floor(): { pitch: number; y: number; morph: number } {
    return { pitch: this.#studioPitch, y: this.#floorY, morph: this.#shadowMorph };
  }

  addTurntableYaw(delta: number): void {
    this.#turntableYaw += delta;
  }

  setTurntableYaw(yaw: number): void {
    this.#turntableYaw = yaw;
  }

  get fallenCount(): number {
    let n = 0;
    for (const p of this.#pieces) if (p.fallen) n++;
    return n;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#grab = null;
    this.#disposed = true;
    this.#world.free();
  }

  beginGrab(pieceIndex: number, screenXY: Vec2, focal: number): boolean {
    if (this.#disposed || this.#repairing || focal <= 0) return false;
    const p = this.#pieces[pieceIndex];
    if (!p) return false;
    this.endGrab();
    const camFromStudio = mat3.mul(this.#studioToView, mat3.rotation(AXES[1], this.#turntableYaw));
    const t = p.rb.translation();
    const posS: Vec3 = [t.x, t.y, t.z];
    const centerV = mat3.apply(camFromStudio, posS);
    const viewZ = clamp(centerV[2], -6.5, CAMERA - 4.0);
    const s = (CAMERA - viewZ) / focal;
    const cursorV: Vec3 = [screenXY[0] * s, -screenXY[1] * s, viewZ];
    this.#grab = {
      piece: pieceIndex,
      viewZ,
      offsetV: sub(centerV, cursorV),
      targetS: posS,
      active: false,
    };
    return true;
  }

  moveGrab(screenXY: Vec2, focal: number): void {
    const g = this.#grab;
    if (!g || this.#disposed || this.#repairing || focal <= 0) return;
    const p = this.#pieces[g.piece];
    const camFromStudio = mat3.mul(this.#studioToView, mat3.rotation(AXES[1], this.#turntableYaw));
    const studioFromCam = mat3.transpose(camFromStudio);
    const s = (CAMERA - g.viewZ) / focal;
    const cursorV: Vec3 = [screenXY[0] * s, -screenXY[1] * s, g.viewZ];
    const targetV = add(cursorV, g.offsetV);
    const rawS = mat3.apply(studioFromCam, targetV);

    const rotS = quatToMat3(p.rb.rotation());
    let minLocY = Infinity;
    for (let k = 0; k < p.localVerts.length; k++) {
      const y = mat3.apply(rotS, p.localVerts[k])[1];
      if (y < minLocY) minLocY = y;
    }
    const minTargetY = this.#floorY - minLocY + 0.01;
    g.targetS = [
      clamp(rawS[0], -8.5, 8.5),
      clamp(rawS[1], minTargetY, 4.8),
      clamp(rawS[2], -8.5, 8.5),
    ];

    if (!g.active) {
      g.active = true;
      const t = p.rb.translation();
      const posS: Vec3 = [t.x, t.y, t.z];
      // Detach grabbed piece from the invisible tray so any cubie can be pulled
      // freely out of a broken stack, waking neighbors to react under gravity.
      this.#markFallen(p);
      p.rb.setGravityScale(0, true);
      p.rb.wakeUp();
      for (let j = 0; j < this.#pieces.length; j++) {
        if (j === g.piece) continue;
        const other = this.#pieces[j];
        const ot = other.rb.translation();
        const lim = p.radius + other.radius + 0.35;
        if (distSq3(posS, [ot.x, ot.y, ot.z]) <= lim * lim) {
          other.rb.wakeUp();
        }
      }
    }
  }

  endGrab(): void {
    const g = this.#grab;
    if (!g) return;
    this.#grab = null;
    if (this.#disposed) return;
    const p = this.#pieces[g.piece];
    if (g.active) {
      p.rb.setGravityScale(1, true);
      const lv = p.rb.linvel();
      const spd = Math.hypot(lv.x, lv.y, lv.z);
      if (spd > 9.0) {
        const k = 9.0 / spd;
        p.rb.setLinvel({ x: lv.x * k, y: lv.y * k, z: lv.z * k }, true);
      }
      p.rb.wakeUp();
    }
  }

  #markFallen(p: PieceBody): void {
    if (p.fallen) return;
    p.fallen = true;
    p.collider.setCollisionGroups(MASK_FALLEN);
    p.collider.setFriction(0.82);
    p.rb.setLinearDamping(0.32);
    p.rb.setAngularDamping(0.45);
    // Clamp excessive horizontal fling velocity so fast 180° rolls release
    // cubies cleanly onto the floor instead of catapulting them off-screen.
    const lv = p.rb.linvel();
    const hSpeed = Math.hypot(lv.x, lv.z);
    const maxHoriz = 2.4;
    if (hSpeed > maxHoriz) {
      const k = maxHoriz / hSpeed;
      p.rb.setLinvel({ x: lv.x * k, y: clamp(lv.y, -8, 1.8), z: lv.z * k }, true);
    }
    p.rb.wakeUp();
  }

  step(dt: number, currentView: Mat3): BreakStepResult {
    if (this.#disposed) return { staged: [], fallenCount: 0, restingCount: 0 };

    const safeDt = clamp(dt, 1 / 240, 0.033);
    this.#breakAge += safeDt;
    this.#shadowMorph = ease.smooth(clamp(this.#breakAge / SHADOW_MORPH_BREAK_SEC, 0, 1));
    const yawMat = mat3.rotation(AXES[1], this.#turntableYaw);
    const yawMatT = mat3.transpose(yawMat);
    const camFromStudio = mat3.mul(this.#studioToView, yawMat);

    // Relative platform rotation inside the turntable-fixed Studio World Space:
    //   Q_studio = YAW^T · S^T · currentView · V_break^T · S
    // Pure horizontal turntable spin cancels identically (Q_studio = I), while
    // vertical pitch and flat-on-screen Z-roll rotate only the platform.
    const qView = mat3.mul(currentView, this.#viewBreakT);
    const qStudio = mat3.mul(yawMatT, mat3.mul(this.#viewToStudio, mat3.mul(qView, this.#studioToView)));
    const qStudioT = mat3.transpose(qStudio);
    const qQuat = mat3ToQuat(qStudio);

    // Platform's live studio-up normal (`Q_studio · [0, 1, 0]`).
    const platUpY = qStudio[4];

    // If platform is vertical or inverted (including a 180° roll!), release ALL
    // remaining cubies immediately into MASK_FALLEN so they drop straight onto
    // the shadow floor and can never be smacked or re-caught by the platform.
    if (platUpY <= PLATFORM_UP_CUTOFF) {
      for (const p of this.#pieces) this.#markFallen(p);
    }

    // Wake held bodies when the platform rotates noticeably so Rapier immediately
    // evaluates friction & sliding even for previously sleeping pieces.
    const prevRot = this.#platform.rotation();
    const rotDot = Math.abs(
      prevRot.x * qQuat.x + prevRot.y * qQuat.y + prevRot.z * qQuat.z + prevRot.w * qQuat.w,
    );
    if (rotDot < 0.999995) {
      for (const p of this.#pieces) {
        if (!p.fallen) p.rb.wakeUp();
      }
    }

    // Fixed-timestep stepping with smooth kinematic platform rotation.
    // Use direct setRotation (rather than setNextKinematicRotation) so fast
    // 180° rolls tilt the supporting tray smoothly without imparting huge
    // catapult velocity spikes to cubies sitting against the outer lip.
    this.#accum = Math.min(this.#accum + safeDt, FIXED_DT * MAX_SUBSTEPS);
    while (this.#accum >= FIXED_DT) {
      this.#platform.setRotation(qQuat, true);
      if (this.#grab?.active) {
        const gp = this.#pieces[this.#grab.piece];
        const gt = gp.rb.translation();
        let vx = (this.#grab.targetS[0] - gt.x) * 22.0;
        let vy = (this.#grab.targetS[1] - gt.y) * 22.0;
        let vz = (this.#grab.targetS[2] - gt.z) * 22.0;
        const vSpd = Math.hypot(vx, vy, vz);
        if (vSpd > 16.0) {
          const k = 16.0 / vSpd;
          vx *= k; vy *= k; vz *= k;
        }
        const curV = gp.rb.linvel();
        gp.rb.setLinvel({
          x: curV.x + (vx - curV.x) * 0.55,
          y: curV.y + (vy - curV.y) * 0.55,
          z: curV.z + (vz - curV.z) * 0.55,
        }, true);
        const av = gp.rb.angvel();
        gp.rb.setAngvel({ x: av.x * 0.88, y: av.y * 0.88, z: av.z * 0.88 }, true);
        gp.rb.wakeUp();
      }
      this.#world.step();
      this.#accum -= FIXED_DT;

      // Detect newly detached cubies and permanently decouple them from the platform.
      for (const p of this.#pieces) {
        if (p.fallen) continue;
        const t = p.rb.translation();
        const posS: Vec3 = [t.x, t.y, t.z];
        // Express piece center in platform-local coordinates.
        const local = mat3.apply(qStudioT, posS);
        const over = pointInConvex2D(local[0], local[2], this.#platformHull);
        const droppedBelowPlatform = local[1] < this.#platformY - 0.12;
        const farFromCluster = length(posS) > 2.55;
        const hitFloor = posS[1] < this.#floorY + 0.35 && local[1] < this.#platformY + 0.15;
        const slidPastEdge = !over && local[1] < this.#platformY + 0.45;
        if (droppedBelowPlatform || farFromCluster || hitFloor || slidPastEdge) {
          this.#markFallen(p);
        }
      }
    }

    // Emit exact view-space poses for Renderer (including turntable yaw).
    let fallenCount = 0;
    let restingCount = 0;
    const staged: Staged[] = this.#pieces.map((p) => {
      if (p.fallen) fallenCount++;
      else restingCount++;
      const t = p.rb.translation();
      const rotS = quatToMat3(p.rb.rotation());
      const world = mat3.mul(camFromStudio, rotS);
      const centerView = mat3.apply(camFromStudio, [t.x, t.y, t.z]);
      const shift = sub(centerView, mat3.apply(world, p.middle));
      return {
        spread: this.#explode,
        tumble: null,
        opacity: 1,
        world,
        shift,
        noninteractive: false,
      };
    });

    return { staged, fallenCount, restingCount };
  }

  startRepair(now: number, reducedMotion: boolean): void {
    this.endGrab();
    this.#repairing = true;
    this.#repairReduced = reducedMotion;
    this.#repairPlanned = false;
    this.#repairPrecise = false;
    this.#repairClearance = null;
    this.#repairLastNow = now;
    this.#repairElapsedSec = 0;
    this.#repairTotalSec = 0;
    this.#repairMorphStart = this.#shadowMorph;
    this.#repairCompact = this.fallenCount === 0;
    this.#accum = 0;

    this.#pieces.forEach((p, i) => {
      const t = p.rb.translation();
      const posS: Vec3 = [t.x, t.y, t.z];
      const rotS = quatToMat3(p.rb.rotation());
      p.repairOrder = i;
      p.repairStartPosS = posS;
      p.repairStartRotS = rotS;
      p.repairTargetPosS = posS;
      p.repairTargetRotS = rotS;
      p.repairRotAxis = [0, 1, 0];
      p.repairRotAngle = 0;
      p.repairFramesPos = [posS];
      p.repairFramesRotU = [0];
      p.repairLaunchFrame = 0;
      p.repairEndFrame = 1;
      p.repairSwirlSign = i % 2 === 0 ? 1 : -1;
    });
  }

  #evalPieceRot(p: PieceBody, u: number): Mat3 {
    if (u <= 0) return p.repairStartRotS;
    if (u >= 1 || p.repairRotAngle <= 1e-5) return p.repairTargetRotS;
    return mat3.orthonormalize(
      mat3.mul(mat3.rotation(p.repairRotAxis, p.repairRotAngle * u), p.repairStartRotS),
    );
  }

  #evalPiecePose(p: PieceBody, sec: number): { pos: Vec3; rot: Mat3; progress: number } {
    const f = sec * REPAIR_FPS;
    if (f >= p.repairEndFrame || p.repairFramesPos.length <= 1) {
      return {
        pos: f >= p.repairEndFrame ? p.repairTargetPosS : p.repairStartPosS,
        rot: f >= p.repairEndFrame ? p.repairTargetRotS : p.repairStartRotS,
        progress: f >= p.repairEndFrame ? 1 : 0,
      };
    }
    const clampedF = clamp(f, 0, p.repairFramesPos.length - 1);
    const idx = Math.min(p.repairFramesPos.length - 2, Math.floor(clampedF));
    const frac = clampedF - idx;
    const pos = add(p.repairFramesPos[idx], scale(sub(p.repairFramesPos[idx + 1], p.repairFramesPos[idx]), frac));
    const rotU = p.repairFramesRotU[idx] + (p.repairFramesRotU[idx + 1] - p.repairFramesRotU[idx]) * frac;
    const rot = this.#evalPieceRot(p, rotU);
    const progress = f <= p.repairLaunchFrame
      ? 0
      : clamp((f - p.repairLaunchFrame) / Math.max(1, p.repairEndFrame - p.repairLaunchFrame), 0, 1);
    return { pos, rot, progress };
  }

  // Plan a provably collision-free bottom-to-top assembly order via reverse
  // disassembly peeling: at each reverse step (rank 25 → 0), pick the highest
  // remaining piece that can slide straight out of all remaining lower pieces
  // with zero SAT overlap. Reversing that peel sequence yields a strictly
  // bottom-to-top assembly order where every piece's entry vector `repairEntryDir`
  // is mathematically guaranteed unobstructed against every oblique Ghost Cube cut.
  #planSequentialRepair(
    targetCentersS: readonly Vec3[],
    targetRotsS: readonly Mat3[],
    mechDirsS: readonly Vec3[],
    layerAxesS: readonly (readonly [Vec3, Vec3, Vec3])[],
  ): void {
    const n = this.#pieces.length;

    // Precompute target-pose centered hulls to verify exact unobstructed entry vectors.
    const tLocalVerts: Vec3[][] = new Array(n);
    const tNormals: Vec3[][] = new Array(n);
    const tEdges: Vec3[][] = new Array(n);
    const tMinLocY = new Float64Array(n);
    // Rolling an exploded cube can put its destination below the break-time
    // floor. Give the repair paths room to reach the new pose.
    let repairFloorY = this.#floorY;
    for (let i = 0; i < n; i++) {
      const p = this.#pieces[i];
      const r = targetRotsS[i];
      const lv = p.localVerts.map((v) => mat3.apply(r, v));
      tLocalVerts[i] = lv;
      tNormals[i] = p.localNormals.map((u) => mat3.apply(r, u));
      tEdges[i] = p.localEdges.map((u) => mat3.apply(r, u));
      let my = Infinity;
      for (let k = 0; k < lv.length; k++) if (lv[k][1] < my) my = lv[k][1];
      tMinLocY[i] = my;
      repairFloorY = Math.min(repairFloorY, targetCentersS[i][1] + my - 0.015);
    }

    // Exact SAT adjacency table (only real touching neighbors in the assembled cube).
    const adj: number[][] = Array.from({ length: n }, () => []);
    for (let a = 0; a < n; a++) {
      for (let b = a + 1; b < n; b++) {
        const lim = this.#pieces[a].radius + this.#pieces[b].radius + 0.08;
        if (distSq3(targetCentersS[a], targetCentersS[b]) > lim * lim) continue;
        if (satSeparation(tLocalVerts[a], tNormals[a], tEdges[a], targetCentersS[a], tLocalVerts[b], tNormals[b], tEdges[b], targetCentersS[b], 0.045)) {
          adj[a].push(b);
          adj[b].push(a);
        }
      }
    }

    // Precompute initial rotation deltas and identify pieces already sitting
    // near their target placements (`nearCand`) so partially-broken cubes shift
    // those pieces smoothly straight back in situ instead of exploding outward!
    const nearCand = new Uint8Array(n);
    let nearCandCount = 0;
    for (let i = 0; i < n; i++) {
      const p = this.#pieces[i];
      p.repairTargetPosS = targetCentersS[i];
      p.repairTargetRotS = targetRotsS[i];
      const rel = mat3.mul(targetRotsS[i], mat3.transpose(p.repairStartRotS));
      const { axis, angle } = mat3.axisAngle(rel);
      p.repairRotAxis = axis;
      p.repairRotAngle = angle;
      const posErr = length(sub(p.repairStartPosS, targetCentersS[i]));
      if ((!p.fallen && posErr < 0.55 && angle < 0.62) || (posErr < 0.35 && angle < 0.45)) {
        nearCand[i] = 1;
        nearCandCount++;
      }
    }
    const hasNearCore = nearCandCount >= 1;

    // Build priority-ordered candidate entry directions per piece: upward + outward
    // mechanism axes first, then exact mechanism-grid cuts, then sparse Fibonacci fallback.
    const fibDirs: Vec3[] = [];
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let k = 0; k < 14; k++) {
      const y = 0.96 - (k / 13) * 1.35;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const th = golden * k;
      fibDirs.push(normalize([Math.cos(th) * r, y, Math.sin(th) * r]));
    }
    const pieceCandidates: Vec3[][] = new Array(n);
    const peelScores = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const c = targetCentersS[i];
      // When a near-in-place core exists, prioritize peeling displaced/fallen
      // pieces FIRST (assigning them higher assembly ranks) so the intact core
      // stays seated in place and only displaced pieces slide back into their pockets!
      peelScores[i] = c[1] + 0.16 * Math.hypot(c[0], c[2]) + (hasNearCore && !nearCand[i] ? 100 : 0);
      const mechLen = length(mechDirsS[i]);
      const mechOut: Vec3 = mechLen > 1e-4 ? scale(mechDirsS[i], 1 / mechLen) : [0, 1, 0];

      const [ax, ay, az] = layerAxesS[i];
      const toStart = sub(this.#pieces[i].repairStartPosS, c);
      const toStartLen = length(toStart);
      const startDir: Vec3 = toStartLen > 1e-4 ? scale(toStart, 1 / toStartLen) : mechOut;
      const raw: Vec3[] = hasNearCore && !nearCand[i]
        ? [startDir, mechOut, [0, 1, 0], normalize(add(startDir, mechOut))]
        : [[0, 1, 0], mechOut, normalize(add(mechOut, [0, 0.7, 0]))];
      for (const sx of [-1, 0, 1]) {
        for (const sy of [-1, 0, 1]) {
          for (const sz of [-1, 0, 1]) {
            if (!sx && !sy && !sz) continue;
            raw.push(normalize(add(add(scale(ax, sx), scale(ay, sy)), scale(az, sz))));
          }
        }
      }
      raw.push(...fibDirs);
      if (hasNearCore && !nearCand[i]) {
        raw.sort((a, b) => (dot(b, startDir) * 0.95 + dot(b, mechOut) * 0.55) - (dot(a, startDir) * 0.95 + dot(a, mechOut) * 0.55));
      } else {
        raw.sort((a, b) => (b[1] * 0.95 + dot(b, mechOut) * 0.55) - (a[1] * 0.95 + dot(a, mechOut) * 0.55));
      }
      pieceCandidates[i] = raw;
    }

    // Sort all piece indices by peelScore descending once: at each peel step,
    // the VERY FIRST remaining piece with a clean exit is mathematically the
    // optimal top-most peel (10-15× faster than testing every lower piece!).
    const byPeelDesc = Array.from({ length: n }, (_, i) => i).sort((a, b) => peelScores[b] - peelScores[a]);
    const testDist = [0.04, 0.14, 0.28, 0.48, 0.74, 1.05];
    const remaining = new Uint8Array(n).fill(1);
    const reverseOrder: number[] = [];
    const chosenDir: Vec3[] = new Array(n);

    for (let step = 0; step < n; step++) {
      let bestPiece = -1;
      let bestPieceDir: Vec3 = [0, 1, 0];
      let bestPieceMinPen = Infinity;

      for (const i of byPeelDesc) {
        if (!remaining[i]) continue;
        const p = this.#pieces[i];
        const c = targetCentersS[i];
        const nearRem: number[] = [];
        for (let j = 0; j < n; j++) {
          if (j === i || !remaining[j]) continue;
          const maxD = p.radius + this.#pieces[j].radius + 1.12;
          if (length(sub(c, targetCentersS[j])) <= maxD) nearRem.push(j);
        }

        let pBestDir: Vec3 = [0, 1, 0];
        let pBestPen = Infinity;
        let pBestClearDist = Infinity;
        const minVertY = c[1] + tMinLocY[i];
        for (const dir of pieceCandidates[i]) {
          // Ensure the entry direction stays cleanly above the studio floor.
          if (minVertY + dir[1] * REPAIR_DOCK_OFFSET < repairFloorY + 0.01) continue;
          if (!(hasNearCore && !nearCand[i]) && minVertY + dir[1] * 0.74 < repairFloorY - 0.02) continue;

          let maxPen = 0;
          for (const dist of testDist) {
            const sc: Vec3 = [c[0] + dir[0] * dist, c[1] + dir[1] * dist, c[2] + dir[2] * dist];
            for (const j of nearRem) {
              const lim = p.radius + this.#pieces[j].radius + 0.01;
              if (distSq3(sc, targetCentersS[j]) > lim * lim) continue;
              const mtv = satSeparation(tLocalVerts[i], tNormals[i], tEdges[i], sc, tLocalVerts[j], tNormals[j], tEdges[j], targetCentersS[j], 0);
              if (mtv) {
                const pen = length(mtv);
                if (pen > maxPen) maxPen = pen;
                if (maxPen > 0.006 && pBestPen <= 0.006) break;
              }
            }
            if (maxPen > 0.006 && pBestPen <= 0.006) break;
          }
          // Prefer a peel direction that separates cleanly (`>= 0.020`) from flush
          // neighbor walls at the tightest possible pocket-mouth distance!
          let clearDist = Infinity;
          if (maxPen <= 0.006) {
            for (const cd of [0.24, 0.36, 0.56, 0.84, 1.15]) {
              if (minVertY + dir[1] * cd < repairFloorY + 0.005) continue;
              const scd: Vec3 = [c[0] + dir[0] * cd, c[1] + dir[1] * cd, c[2] + dir[2] * cd];
              let ok = true;
              for (const j of nearRem) {
                const lim = p.radius + this.#pieces[j].radius + 0.03;
                if (distSq3(scd, targetCentersS[j]) > lim * lim) continue;
                if (satSeparation(tLocalVerts[i], tNormals[i], tEdges[i], scd, tLocalVerts[j], tNormals[j], tEdges[j], targetCentersS[j], 0.020)) {
                  ok = false;
                  break;
                }
              }
              if (ok) { clearDist = cd; break; }
            }
          }
          const better =
            (maxPen <= 0.006 && pBestPen > 0.006) ||
            (maxPen <= 0.006 && pBestPen <= 0.006 && clearDist < pBestClearDist - 0.05) ||
            (maxPen > 0.006 && maxPen < pBestPen);
          if (better) {
            pBestPen = maxPen;
            pBestDir = dir;
            pBestClearDist = clearDist;
            if (maxPen <= 0.006 && clearDist <= 0.36) break;
          }
        }

        if (pBestPen <= 0.006) {
          bestPiece = i;
          bestPieceDir = pBestDir;
          break;
        }
        if (pBestPen < bestPieceMinPen - 0.005) {
          bestPieceMinPen = pBestPen;
          bestPiece = i;
          bestPieceDir = pBestDir;
        }
      }

      remaining[bestPiece] = 0;
      reverseOrder.push(bestPiece);
      chosenDir[bestPiece] = bestPieceDir;
    }

    // Reverse peel sequence → strict bottom-to-top assembly order (rank 0 .. 25)!
    const forwardOrder = reverseOrder.reverse();
    const rankOf = new Int32Array(n);
    forwardOrder.forEach((i, rank) => {
      rankOf[i] = rank;
      const p = this.#pieces[i];
      p.repairOrder = rank;
      p.repairSwirlSign = rank % 2 === 0 ? 1 : -1;
    });

    if (this.#repairCompact) return;

    // Compute per-piece exact pocket-mouth dock distance (`dockDist[i]`):
    // the SMALLEST standoff >= REPAIR_DOCK_OFFSET along `chosenDir[i]` where the
    // piece clears every flush seated cut wall by >= 0.022 (so exposed corners dock
    // tightly at 0.24 while deep pocketed centers dock right at the lip of their
    // pocket and then slide straight down the proven-clean flush chute!).
    const dockDist = new Float64Array(n);
    const dockCentersS: Vec3[] = new Array(n);
    const dockCandDists = [REPAIR_DOCK_OFFSET, 0.34, 0.46, 0.60, 0.76, 0.94, 1.14, 1.38, 1.65];
    for (let rank = 0; rank < n; rank++) {
      const i = forwardOrder[rank];
      const p = this.#pieces[i];
      const ci = targetCentersS[i];
      const dir = chosenDir[i];
      let chosenD = REPAIR_DOCK_OFFSET;
      for (const d of dockCandDists) {
        const dc: Vec3 = [ci[0] + dir[0] * d, ci[1] + dir[1] * d, ci[2] + dir[2] * d];
        if (dc[1] + tMinLocY[i] < repairFloorY + 0.005) continue;
        let clear = true;
        for (let r = 0; r < rank; r++) {
          const j = forwardOrder[r];
          const lim = p.radius + this.#pieces[j].radius + 0.05;
          if (distSq3(dc, targetCentersS[j]) > lim * lim) continue;
          if (satSeparation(tLocalVerts[i], tNormals[i], tEdges[i], dc, tLocalVerts[j], tNormals[j], tEdges[j], targetCentersS[j], 0.022)) {
            clear = false;
            break;
          }
        }
        chosenD = d;
        if (clear) break;
      }
      dockDist[i] = chosenD;
      dockCentersS[i] = add(ci, scale(dir, chosenD));
    }

    // Build exact prerequisites: piece `i` must seat after every lower-rank
    // neighbor in `adj[i]` AND any lower-rank piece `j` whose entry corridor
    // (`target[j] + t * chosenDir[j]`) piece `i`'s final slot would block.
    const prereqs: number[][] = new Array(n);
    for (let i = 0; i < n; i++) {
      const prereqSet = new Set<number>(adj[i].filter((j) => rankOf[j] < rankOf[i]));
      const ci = targetCentersS[i];
      const ri = this.#pieces[i].radius;
      for (let j = 0; j < n; j++) {
        if (rankOf[j] >= rankOf[i] || prereqSet.has(j)) continue;
        const pj = this.#pieces[j];
        const cj = targetCentersS[j];
        const djLen = dockDist[j];
        const lim = ri + pj.radius + djLen + 0.14;
        if (distSq3(ci, cj) > lim * lim) continue;
        const dj = chosenDir[j];
        for (const frac of [0.20, 0.45, 0.70, 1.0]) {
          const dist = djLen * frac;
          const sc: Vec3 = [cj[0] + dj[0] * dist, cj[1] + dj[1] * dist, cj[2] + dj[2] * dist];
          if (satSeparation(tLocalVerts[j], tNormals[j], tEdges[j], sc, tLocalVerts[i], tNormals[i], tEdges[i], ci, 0.05)) {
            prereqSet.add(j);
            break;
          }
        }
      }
      prereqs[i] = [...prereqSet];
    }

    // Identify near-in-place pieces that can smoothly shift straight back into
    // their slots in situ (without backing out to a dock standoff or exploding
    // an intact cluster!), verified via exact 3D SAT along their straight glide.
    const inPlace = new Uint8Array(n);
    let maxInPlaceErr = 0;
    const sampleHulls = (i: number, u: number) => {
      const p = this.#pieces[i];
      const rm = this.#evalPieceRot(p, u);
      const posU = add(p.repairStartPosS, scale(sub(targetCentersS[i], p.repairStartPosS), u));
      return {
        c: posU,
        lv: p.localVerts.map((v) => mat3.apply(rm, v)),
        n: p.localNormals.map((v) => mat3.apply(rm, v)),
        e: p.localEdges.map((v) => mat3.apply(rm, v)),
      };
    };
    const inPlaceSamples = new Map<number, ReturnType<typeof sampleHulls>[]>();
    for (const i of forwardOrder) {
      const p = this.#pieces[i];
      if (hasNearCore) {
        if (!nearCand[i]) continue;
      } else {
        const posErr = length(sub(p.repairStartPosS, targetCentersS[i]));
        if (p.fallen || posErr >= 0.08 || p.repairRotAngle >= 0.10) continue;
      }
      if (!prereqs[i].every((j) => inPlace[j] === 1)) continue;
      const hList = [0, 0.33, 0.67].map((u) => sampleHulls(i, u));
      let conflict = false;
      for (const [j, jList] of inPlaceSamples) {
        const lim = p.radius + this.#pieces[j].radius + 0.02;
        if (distSq3(hList[0].c, jList[0].c) > lim * lim && distSq3(targetCentersS[i], targetCentersS[j]) > lim * lim) continue;
        const initMtv = satSeparation(hList[0].lv, hList[0].n, hList[0].e, hList[0].c, jList[0].lv, jList[0].n, jList[0].e, jList[0].c, 0);
        const allowPen = Math.max(0.065, (initMtv ? length(initMtv) : 0) + 0.035);
        for (let sIdx = 1; sIdx < hList.length; sIdx++) {
          const ha = hList[sIdx], hb = jList[sIdx];
          if (distSq3(ha.c, hb.c) > lim * lim) continue;
          const mtv = satSeparation(ha.lv, ha.n, ha.e, ha.c, hb.lv, hb.n, hb.e, hb.c, 0);
          if (mtv && length(mtv) > allowPen) {
            conflict = true;
            break;
          }
        }
        if (conflict) break;
      }
      if (!conflict) {
        inPlace[i] = 1;
        inPlaceSamples.set(i, hList);
        const err = length(sub(p.repairStartPosS, targetCentersS[i])) + p.repairRotAngle * 0.5;
        if (err > maxInPlaceErr) maxInPlaceErr = err;
      }
    }
    const inPlaceFrames = clamp(Math.ceil(12 + maxInPlaceErr * 22), 14, 24);

    // Stage 2: Unified Coupled 60Hz Layer-by-Layer Climber + Pushable-Rubble Rollout!
    //   • NO pre-scoot donut ring: untouched rubble stays 100% still where it fell.
    //   • Layer-by-layer concurrent waves (bottom → middle → top): multiple pieces
    //     of each layer rise together while strictly respecting lower `prereqs` so
    //     no floating pieces are ever placed.
    //   • Climbers physically push obstructing rubble out of their way via exact
    //     3D SAT priority resolution; displaced rubble slides naturally across the
    //     floor and settles under gravity while untouched rubble stays asleep.
    //   • Organic continuous rotation: each climber lifts out in its tumbled pose
    //     and smoothly turns across the entire climb, finishing alignment right as
    //     it enters its tight pocket-mouth dock.
    const DT = 1 / REPAIR_FPS;
    const MAX_SIM_FRAMES = 320;
    const MAX_RECOVERY_FRAMES = 420;

    // Partition pieces into 3 physical bottom-to-top support layers by target Y.
    let minTY = Infinity, maxTY = -Infinity;
    for (let i = 0; i < n; i++) {
      const ty = targetCentersS[i][1];
      if (ty < minTY) minTY = ty;
      if (ty > maxTY) maxTY = ty;
    }
    const spanTY = Math.max(0.5, maxTY - minTY);
    const layerOf = new Int32Array(n);
    const waveIdxOf = new Int32Array(n);
    const layerTotals = [0, 0, 0];
    for (let rank = 0; rank < n; rank++) {
      const i = forwardOrder[rank];
      const fracY = (targetCentersS[i][1] - minTY) / spanTY;
      let lay = fracY <= 0.34 ? 0 : fracY <= 0.67 ? 1 : 2;
      for (const j of prereqs[i]) {
        if (layerOf[j] > lay) lay = layerOf[j];
      }
      layerOf[i] = lay;
      waveIdxOf[i] = layerTotals[lay]++;
    }

    const sLocalVerts: Vec3[][] = new Array(n);
    const sNormals: Vec3[][] = new Array(n);
    const sEdges: Vec3[][] = new Array(n);
    const sMinLocY = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const p = this.#pieces[i];
      const sv = p.localVerts.map((v) => mat3.apply(p.repairStartRotS, v));
      sLocalVerts[i] = sv;
      sNormals[i] = p.localNormals.map((u) => mat3.apply(p.repairStartRotS, u));
      sEdges[i] = p.localEdges.map((u) => mat3.apply(p.repairStartRotS, u));
      let my = Infinity;
      for (let k = 0; k < sv.length; k++) if (sv[k][1] < my) my = sv[k][1];
      sMinLocY[i] = my;
    }

    const clampToFloor = (pt: Vec3, minLocY: number): Vec3 => {
      const minY = pt[1] + minLocY;
      return minY < repairFloorY ? [pt[0], repairFloorY - minLocY, pt[2]] : pt;
    };

    // Live simulation state per piece (`0=rubble, 1=climbing, 2=docking, 3=seated`).
    const ST_RUBBLE = 0;
    const ST_CLIMBING = 1;
    const ST_DOCKING = 2;
    const ST_SEATED = 3;
    const state = new Uint8Array(n);
    const woke = new Uint8Array(n);
    const pos: Vec3[] = new Array(n);
    const vel: [number, number, number][] = new Array(n);
    const rotU = new Float64Array(n);
    const framesPos: Vec3[][] = new Array(n);
    const framesRotU: number[][] = new Array(n);
    const launchFrame = new Int32Array(n).fill(-1);
    const endFrame = new Int32Array(n).fill(-1);

    const waypoints: Vec3[][] = new Array(n);
    const wpIdx = new Int32Array(n);
    const climbStartDist = new Float64Array(n);
    const climbFrames = new Int32Array(n);
    const bestRemDist = new Float64Array(n);
    const stallFrames = new Int32Array(n);
    const replanCount = new Int32Array(n);
    const lastReplanFrame = new Int32Array(n).fill(-99);
    const lastReplanSeated = new Int32Array(n).fill(-1);
    const lastReplanPos: (Vec3 | undefined)[] = new Array(n);
    const preciseReplan = new Uint8Array(n);

    const dockFromPos: Vec3[] = new Array(n);
    const dockFromRotU = new Float64Array(n);
    const dockStep = new Int32Array(n);
    const dockTotal = new Int32Array(n);

    // Reusable per-frame centered hull caches (no world-vertex array allocations!).
    const curLocV: Vec3[][] = new Array(n);
    const curWNorms: Vec3[][] = new Array(n);
    const curWEdges: Vec3[][] = new Array(n);
    const curMinLocY = new Float64Array(n);

    const refreshHull = (i: number) => {
      const p = this.#pieces[i];
      const u = rotU[i];
      if (u <= 0) {
        curLocV[i] = sLocalVerts[i];
        curWNorms[i] = sNormals[i];
        curWEdges[i] = sEdges[i];
        curMinLocY[i] = sMinLocY[i];
      } else if (u >= 1) {
        curLocV[i] = tLocalVerts[i];
        curWNorms[i] = tNormals[i];
        curWEdges[i] = tEdges[i];
        curMinLocY[i] = tMinLocY[i];
      } else {
        const rm = this.#evalPieceRot(p, u);
        const lv = p.localVerts.map((v) => mat3.apply(rm, v));
        curLocV[i] = lv;
        curWNorms[i] = p.localNormals.map((v) => mat3.apply(rm, v));
        curWEdges[i] = p.localEdges.map((v) => mat3.apply(rm, v));
        let my = Infinity;
        for (let k = 0; k < lv.length; k++) if (lv[k][1] < my) my = lv[k][1];
        curMinLocY[i] = my;
      }
    };

    for (let i = 0; i < n; i++) {
      const p = this.#pieces[i];
      pos[i] = p.repairStartPosS;
      vel[i] = [0, 0, 0];
      rotU[i] = 0;
      waypoints[i] = [pos[i], dockCentersS[i]];
      wpIdx[i] = 1;
      if (inPlace[i]) {
        state[i] = ST_DOCKING;
        launchFrame[i] = 0;
        dockFromPos[i] = pos[i];
        dockFromRotU[i] = 0;
        dockStep[i] = 0;
        dockTotal[i] = inPlaceFrames;
      } else {
        state[i] = ST_RUBBLE;
      }
      framesPos[i] = [pos[i]];
      framesRotU[i] = [0];
      refreshHull(i);
    }

    // Fast exact-SAT contour pathfinder around ONLY `SEATED` pieces (plus
    // optionally lower-rank active climbers on stall re-plan) — NEVER blocked
    // by pushable rubble!
    const planContourPath = (
      i: number,
      fromPos: Vec3,
      goalPos: Vec3,
      avoidLowerClimbers: boolean,
    ): Vec3[] => {
      const p = this.#pieces[i];
      const obs: { c: Vec3; r: number; v: Vec3[]; n: Vec3[]; e: Vec3[] }[] = [];
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const st = state[j];
        if (st === ST_SEATED || (st === ST_DOCKING && inPlace[j])) {
          obs.push({ c: targetCentersS[j], r: this.#pieces[j].radius, v: tLocalVerts[j], n: tNormals[j], e: tEdges[j] });
        } else if (avoidLowerClimbers && (st === ST_DOCKING || (st === ST_CLIMBING && rankOf[j] < rankOf[i]))) {
          obs.push({ c: pos[j], r: this.#pieces[j].radius, v: curLocV[j], n: curWNorms[j], e: curWEdges[j] });
        }
      }
      if (obs.length === 0) return [fromPos, goalPos];

      // Use target orientation for path geometry so the contour always curves
      // cleanly around seated shoulders into `dock`.
      const rV = tLocalVerts[i];
      const rN = tNormals[i];
      const rE = tEdges[i];
      const rMinY = tMinLocY[i];

      const isFree = (pt: Vec3, margin: number): boolean => {
        if (pt[1] + rMinY < repairFloorY - 0.015) return false;
        for (let o = 0; o < obs.length; o++) {
          const ob = obs[o];
          const lim = p.radius + ob.r + margin + 0.02;
          if (distSq3(pt, ob.c) > lim * lim) continue;
          if (satSeparation(rV, rN, rE, pt, ob.v, ob.n, ob.e, ob.c, margin)) return false;
        }
        return true;
      };

      const isSegFree = (a: Vec3, b: Vec3, margin: number): boolean => {
        const d = length(sub(b, a));
        const steps = Math.max(2, Math.ceil(d / 0.18));
        for (let k = 1; k <= steps; k++) {
          const t = k / steps;
          const pt: Vec3 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
          if (!isFree(pt, margin)) return false;
        }
        return true;
      };

      if (isSegFree(fromPos, goalPos, 0.014)) return [fromPos, goalPos];

      // If `fromPos` is tucked tightly against a seated wall (in target orientation),
      // seed A* from the nearest clear radial-upward escape point too so A* never dead-ends.
      let startPos = fromPos;
      if (!isFree(fromPos, 0.004)) {
        const hLen = Math.hypot(fromPos[0], fromPos[2]);
        const ox = hLen > 0.1 ? fromPos[0] / hLen : Math.cos(i * 2.39996);
        const oz = hLen > 0.1 ? fromPos[2] / hLen : Math.sin(i * 2.39996);
        const escDirs: Vec3[] = [
          normalize([ox, 0.75, oz]),
          [0, 1, 0],
          normalize([ox, 0.15, oz]),
          normalize([goalPos[0] - fromPos[0], Math.max(0.4, goalPos[1] - fromPos[1] + 0.5), goalPos[2] - fromPos[2]]),
        ];
        outerEsc: for (const ed of escDirs) {
          for (const dist of [0.28, 0.56, 0.90, 1.30]) {
            const ep: Vec3 = [fromPos[0] + ed[0] * dist, fromPos[1] + ed[1] * dist, fromPos[2] + ed[2] * dist];
            if (isFree(ep, 0.012)) { startPos = ep; break outerEsc; }
          }
        }
      }

      // Fast 18-direction 3D A* around the compact `SEATED` cube with skin-tight bias.
      const precise = !!preciseReplan[i];
      const STEP = 0.36;
      const dirs: Vec3[] = [
        [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0],
        [0.707, 0.707, 0], [-0.707, 0.707, 0], [0, 0.707, 0.707], [0, 0.707, -0.707],
        [0.707, 0, 0.707], [0.707, 0, -0.707], [-0.707, 0, 0.707], [-0.707, 0, -0.707],
        [0.707, -0.707, 0], [-0.707, -0.707, 0], [0, -0.707, 0.707], [0, -0.707, -0.707],
      ];
      type ANode = { pos: Vec3; g: number; f: number; parent: number };
      const startH = length(sub(goalPos, startPos));
      const nodes: ANode[] = [{ pos: startPos, g: 0, f: startH, parent: -1 }];
      const open: number[] = [0];
      const vis = new Set<string>(['0,0,0']);
      let bestIdx = 0;
      let bestH = startH;
      let goalIdx = -1;

      const maxX = Math.max(7.2, Math.abs(fromPos[0]) + 1.8);
      const maxZ = Math.max(7.2, Math.abs(fromPos[2]) + 1.8);
      const maxY = Math.max(4.4, fromPos[1] + 1.6);

      for (let exp = 0; exp < (precise ? 1500 : 220) && open.length > 0; exp++) {
        let minK = 0;
        for (let k = 1; k < open.length; k++) {
          if (nodes[open[k]].f < nodes[open[minK]].f) minK = k;
        }
        const ci = open[minK];
        open[minK] = open[open.length - 1];
        open.pop();
        const cur = nodes[ci];
        const hCur = length(sub(goalPos, cur.pos));
        if (hCur < bestH) { bestH = hCur; bestIdx = ci; }
        if (hCur < 0.85 && isSegFree(cur.pos, goalPos, 0.008)) {
          goalIdx = ci;
          break;
        }
        const sList = (exp < 2 || hCur < 0.90) ? [STEP, 0.18] : [STEP];
        let pushed = false;
        for (const ss of sList) {
          for (const d of dirs) {
            const np: Vec3 = [cur.pos[0] + d[0] * ss, cur.pos[1] + d[1] * ss, cur.pos[2] + d[2] * ss];
            if (np[1] > maxY || Math.abs(np[0]) > maxX || Math.abs(np[2]) > maxZ) continue;
            const key = ss === STEP
              ? `${Math.round((np[0] - startPos[0]) / STEP)},${Math.round((np[1] - startPos[1]) / STEP)},${Math.round((np[2] - startPos[2]) / STEP)}`
              : `f:${Math.round(np[0] * 8)},${Math.round(np[1] * 8)},${Math.round(np[2] * 8)}`;
            if (vis.has(key)) continue;
            if (!precise) vis.add(key);
            const h = length(sub(goalPos, np));
            const mrg = h < 0.45 ? 0.005 : 0.015;
            if (!isFree(np, mrg) || (precise && !isSegFree(cur.pos, np, mrg))) continue;
            if (precise) vis.add(key);
            const tightBias = Math.max(0, length(np) - 2.15) * 0.10;
            const g = cur.g + ss + tightBias;
            nodes.push({ pos: np, g, f: g + h * 1.45, parent: ci });
            open.push(nodes.length - 1);
            pushed = true;
          }
          if (pushed && ss === STEP && hCur >= 0.90) break;
        }
      }

      const endIdx = goalIdx >= 0 ? goalIdx : bestIdx;
      const raw: Vec3[] = [];
      let k = endIdx;
      while (k >= 0) { raw.push(nodes[k].pos); k = nodes[k].parent; }
      raw.reverse();
      if (startPos !== fromPos) raw.unshift(fromPos);
      if (raw.length <= 1) return [fromPos, goalPos];
      if (goalIdx >= 0) raw.push(goalPos);
      else if (!precise && length(sub(raw[raw.length - 1], goalPos)) > 0.10) raw.push(goalPos);

      // String-pull waypoints tightly over the seated cube's shoulders.
      const pulled: Vec3[] = [raw[0]];
      let a = 0;
      while (a < raw.length - 1) {
        let far = a + 1;
        for (let b = raw.length - 1; b > a + 1; b--) {
          if (isSegFree(raw[a], raw[b], 0.012)) {
            far = b;
            break;
          }
        }
        pulled.push(raw[far]);
        a = far;
      }
      return pulled;
    };

    const polylineRemDist = (curP: Vec3, pts: readonly Vec3[], idx: number): number => {
      if (idx >= pts.length) return 0;
      let d = length(sub(pts[idx], curP));
      for (let k = idx; k < pts.length - 1; k++) {
        d += length(sub(pts[k + 1], pts[k]));
      }
      return d;
    };

    const layerWaveStart = [1, -1, -1];
    let totalFrames = 1;
    let stillFrames = 0;
    let frameLimit = MAX_SIM_FRAMES;

    for (let f = 1; f <= frameLimit; f++) {
      // 1. Check layer wave gates so each layer launches as a cohesive wave
      //    once the supporting layer beneath it is mostly seated (no floating!).
      const layerSeated = [0, 0, 0];
      const layerDockOrSeat = [0, 0, 0];
      let allSeated = true;
      for (let i = 0; i < n; i++) {
        const lay = layerOf[i];
        if (state[i] === ST_SEATED) {
          layerSeated[lay]++;
          layerDockOrSeat[lay]++;
        } else {
          allSeated = false;
          if (state[i] === ST_DOCKING) layerDockOrSeat[lay]++;
        }
      }
      if (allSeated) {
        totalFrames = f - 1;
        break;
      }

      if (layerWaveStart[1] < 0) {
        if (
          layerTotals[0] === 0 ||
          layerSeated[0] >= Math.ceil(layerTotals[0] * 0.40) ||
          layerDockOrSeat[0] >= layerTotals[0]
        ) {
          layerWaveStart[1] = f;
        }
      }
      if (layerWaveStart[2] < 0 && layerWaveStart[1] >= 0) {
        if (
          layerTotals[1] === 0 ||
          layerSeated[1] >= Math.ceil(layerTotals[1] * 0.40) ||
          layerDockOrSeat[1] >= layerTotals[1]
        ) {
          layerWaveStart[2] = f;
        }
      }

      // 2. Activate ready climbers in the current layer waves (`waveIdx` 1-frame ripple).
      for (let rank = 0; rank < n; rank++) {
        const i = forwardOrder[rank];
        if (state[i] !== ST_RUBBLE) continue;
        const lay = layerOf[i];
        const wStart = layerWaveStart[lay];
        if (wStart < 0 || f < wStart + waveIdxOf[i]) continue;

        state[i] = ST_CLIMBING;
        woke[i] = 1;
        launchFrame[i] = f;
        climbFrames[i] = 0;
        stallFrames[i] = 0;
        replanCount[i] = 0;

        // Wake only sleeping rubble genuinely perched directly above this
        // launching piece so it settles naturally under gravity without disturbing
        // neighboring rubble!
        const pi = this.#pieces[i];
        for (let r = 0; r < n; r++) {
          if (r === i || state[r] !== ST_RUBBLE || woke[r]) continue;
          const dy = pos[r][1] - pos[i][1];
          const sumR = pi.radius + this.#pieces[r].radius;
          if (dy <= 0.08 || dy > sumR) continue;
          const hDist = Math.hypot(pos[r][0] - pos[i][0], pos[r][2] - pos[i][2]);
          if (hDist < sumR * 0.52) {
            woke[r] = 1;
          }
        }

        const path = planContourPath(i, pos[i], dockCentersS[i], false);
        waypoints[i] = path;
        wpIdx[i] = Math.min(1, path.length - 1);
        const pLen = Math.max(0.65, polylineRemDist(pos[i], path, wpIdx[i]));
        climbStartDist[i] = pLen;
        bestRemDist[i] = pLen;
      }

      // 3. Advance kinematics for all 26 pieces (remember `prevPos` for smooth vel update).
      const prevPos: Vec3[] = pos.slice();
      const prevRotU = rotU.slice();

      for (let rank = 0; rank < n; rank++) {
        const i = forwardOrder[rank];
        const st = state[i];

        if (st === ST_SEATED) {
          pos[i] = targetCentersS[i];
          rotU[i] = 1;
          vel[i] = [0, 0, 0];
          continue;
        }

        if (st === ST_DOCKING) {
          dockStep[i]++;
          const u = ease.smooth(clamp(dockStep[i] / Math.max(1, dockTotal[i]), 0, 1));
          pos[i] = add(dockFromPos[i], scale(sub(targetCentersS[i], dockFromPos[i]), u));
          rotU[i] = dockFromRotU[i] + (1 - dockFromRotU[i]) * u;
          vel[i] = [0, 0, 0];
          if (dockStep[i] >= dockTotal[i]) {
            state[i] = ST_SEATED;
            pos[i] = targetCentersS[i];
            rotU[i] = 1;
            endFrame[i] = f;
          }
          refreshHull(i);
          continue;
        }

        if (st === ST_RUBBLE) {
          if (!woke[i]) continue; // Sleeping rubble stays 100% frozen in place!
          // Floor friction & natural gravity settle for displaced/uncovered rubble.
          vel[i][0] *= 0.78;
          vel[i][2] *= 0.78;
          const mY = pos[i][1] + sMinLocY[i];
          if (mY > repairFloorY + 0.02) {
            vel[i][1] = clamp(vel[i][1] - 16.0 * DT, -6.5, 4.0);
          } else {
            vel[i][1] = Math.max(0, vel[i][1] * 0.45);
          }
          const stepV = scale(vel[i], DT);
          const sLen = length(stepV);
          const cappedStep = sLen > 0.22 ? scale(stepV, 0.22 / sLen) : stepV;
          pos[i] = clampToFloor(add(pos[i], cappedStep), sMinLocY[i]);
          continue;
        }

        // ST_CLIMBING:
        climbFrames[i]++;
        const dock = dockCentersS[i];
        const dockD = length(sub(dock, pos[i]));
        const prereqsSeated = prereqs[i].every((j) => state[j] === ST_SEATED);

        // After repeated stalls at the mouth, check the chute from the current
        // pose even if the piece could not reach its exact dock.
        const stalledNearDock = dockD < 0.14 && replanCount[i] >= 2 && stallFrames[i] >= 8;
        if ((dockD < 0.05 || stalledNearDock) && rotU[i] >= 0.995 && prereqsSeated) {
          let chuteClear = true;
          const tc = targetCentersS[i];
          for (const frac of [0.30, 0.62]) {
            const sp: Vec3 = [
              pos[i][0] + (tc[0] - pos[i][0]) * frac,
              pos[i][1] + (tc[1] - pos[i][1]) * frac,
              pos[i][2] + (tc[2] - pos[i][2]) * frac,
            ];
            for (let j = 0; j < n; j++) {
              if (j === i || state[j] !== ST_SEATED) continue;
              const lim = this.#pieces[i].radius + this.#pieces[j].radius;
              if (distSq3(sp, targetCentersS[j]) > lim * lim) continue;
              if (satSeparation(tLocalVerts[i], tNormals[i], tEdges[i], sp, tLocalVerts[j], tNormals[j], tEdges[j], targetCentersS[j], -0.008)) {
                chuteClear = false;
                break;
              }
            }
            if (!chuteClear) break;
          }
          if (chuteClear || (dockD < 0.015 && stallFrames[i] >= 6)) {
            state[i] = ST_DOCKING;
            dockFromPos[i] = pos[i];
            dockFromRotU[i] = 1;
            rotU[i] = 1;
            dockStep[i] = 0;
            const glideD = length(sub(tc, pos[i]));
            dockTotal[i] = Math.max(REPAIR_DOCK_FRAMES, Math.ceil(glideD / 0.17));
            vel[i] = [0, 0, 0];
            refreshHull(i);
            continue;
          }
        }

        // Advance active waypoint along tight contour path.
        const pts = waypoints[i];
        while (wpIdx[i] < pts.length - 1 && length(sub(pts[wpIdx[i]], pos[i])) < (preciseReplan[i] ? 0.12 : 0.40)) {
          wpIdx[i]++;
        }

        // Track remaining distance & detect stalls against newly-seated overhangs.
        const remDist = polylineRemDist(pos[i], pts, wpIdx[i]);
        if (remDist < bestRemDist[i] - 0.025) {
          bestRemDist[i] = remDist;
          stallFrames[i] = Math.max(0, stallFrames[i] - 2);
        } else if (prereqsSeated || dockD > 0.55) {
          stallFrames[i]++;
        }

        const totalSeated = layerSeated[0] + layerSeated[1] + layerSeated[2];
        if (
          stallFrames[i] >= 10 &&
          dockD > 0.06 &&
          replanCount[i] < 10 &&
          (f - lastReplanFrame[i] >= 12 || totalSeated > lastReplanSeated[i])
        ) {
          replanCount[i]++;
          const lastPos = lastReplanPos[i];
          // A ready cubie can be pinned in its current orientation even
          // when the same route looks clear with the target orientation.
          if (prereqsSeated && replanCount[i] >= 3 && lastPos && distSq3(lastPos, pos[i]) < 0.12 ** 2) {
            preciseReplan[i] = 1;
            frameLimit = MAX_RECOVERY_FRAMES;
          }
          lastReplanPos[i] = pos[i];
          lastReplanFrame[i] = f;
          lastReplanSeated[i] = totalSeated;
          stallFrames[i] = 0;
          const newPath = planContourPath(i, pos[i], dock, replanCount[i] >= 2);
          waypoints[i] = newPath;
          wpIdx[i] = Math.min(1, newPath.length - 1);
          bestRemDist[i] = polylineRemDist(pos[i], newPath, wpIdx[i]);
        }

        // Steer target: if waiting for lower prereqs right outside dock, hover
        // cleanly back along `chosenDir` so lower pieces can dock unobstructed!
        const goal = !prereqsSeated && dockD < 0.50
          ? add(dock, scale(chosenDir[i], 0.36))
          : (prereqsSeated && dockD < 0.16 ? dock : waypoints[i][wpIdx[i]]);

        const toG = sub(goal, pos[i]);
        const gDist = length(toG);
        const launchRamp = ease.smooth(clamp(climbFrames[i] / 8, 0.12, 1));
        const maxSpd = 19.6 * launchRamp;
        const speed = clamp(gDist * (dockD < 0.16 && prereqsSeated ? 24.0 : 17.5), 0, maxSpd);
        let dvx = gDist > 1e-4 ? (toG[0] / gDist) * speed : 0;
        let dvy = gDist > 1e-4 ? (toG[1] / gDist) * speed : 0;
        let dvz = gDist > 1e-4 ? (toG[2] / gDist) * speed : 0;

        // Smooth surface-hugging tangent glide around `SEATED` pieces so climbers
        // snake gracefully around sharp oblique corners instead of sticking!
        const pi = this.#pieces[i];
        const skin = 0.045 * clamp((dockD - 0.12) / 0.30, 0, 1);
        if (skin > 0.005) {
          for (let j = 0; j < n; j++) {
            if (j === i || state[j] !== ST_SEATED) continue;
            const lim = pi.radius + this.#pieces[j].radius + skin + 0.02;
            if (distSq3(pos[i], targetCentersS[j]) > lim * lim) continue;
            const mtv = satSeparation(curLocV[i], curWNorms[i], curWEdges[i], pos[i], tLocalVerts[j], tNormals[j], tEdges[j], targetCentersS[j], skin);
            if (!mtv) continue;
            const ml = length(mtv);
            if (ml < 1e-5) continue;
            const ox = mtv[0] / ml, oy = mtv[1] / ml, oz = mtv[2] / ml;
            const vn = dvx * ox + dvy * oy + dvz * oz;
            if (vn < 0) {
              dvx -= ox * vn; dvy -= oy * vn; dvz -= oz * vn;
              const proj = toG[0] * ox + toG[1] * oy + toG[2] * oz;
              let tx = toG[0] - ox * proj, ty = toG[1] - oy * proj, tz = toG[2] - oz * proj;
              const tL = Math.hypot(tx, ty, tz);
              if (tL < 0.2 * (gDist || 1)) {
                tx = -ox * oy + -oz * pi.repairSwirlSign * 0.45;
                ty = 1 - oy * oy + 0.25;
                tz = -oz * oy + ox * pi.repairSwirlSign * 0.45;
              }
              const tn = Math.hypot(tx, ty, tz) || 1;
              const boost = -vn * 1.05 + 1.8;
              dvx += (tx / tn) * boost + ox * 0.6;
              dvy += (ty / tn) * boost + oy * 0.6;
              dvz += (tz / tn) * boost + oz * 0.6;
            }
          }
        }

        const dSpd = Math.hypot(dvx, dvy, dvz);
        if (dSpd > maxSpd && dSpd > 1e-4) {
          const k = maxSpd / dSpd;
          dvx *= k; dvy *= k; dvz *= k;
        }
        const blend = 1 - Math.exp(-(dockD < 0.16 && prereqsSeated ? 36 : 24) * DT);
        vel[i] = [
          vel[i][0] + (dvx - vel[i][0]) * blend,
          vel[i][1] + (dvy - vel[i][1]) * blend,
          vel[i][2] + (dvz - vel[i][2]) * blend,
        ];
        pos[i] = add(pos[i], scale(vel[i], DT));

        // Organic continuous rotation driven by climb progress (`0 → 1`):
        // lifts out of the rubble keeping its tumbled pose, turns smoothly
        // throughout the climb, and finishes lining up right as it approaches
        // the tight pocket mouth (zero robotic early pre-alignment, zero deadlock!).
        const spatialFrac = clamp(1 - remDist / Math.max(0.85, climbStartDist[i]), 0, 1);
        const nearDock = dockD < 0.44 ? clamp(1 - (dockD - 0.10) / 0.34, 0, 1) : 0;
        const stallAssist = dockD < 0.55 && stallFrames[i] >= 4
          ? clamp((stallFrames[i] - 3) / 14, 0, 1)
          : 0;
        const rotDriver = Math.max(spatialFrac, nearDock, stallAssist);
        const desiredRotU = ease.inOut(clamp((rotDriver - 0.12) / 0.80, 0, 1));
        const maxRotStep = dockD < 0.16 ? 0.12 : dockD < 0.32 ? 0.075 : 0.032;
        const targetU = dockD < 0.15 || preciseReplan[i] ? 1 : desiredRotU;
        if (targetU > rotU[i]) {
          rotU[i] = Math.min(1, rotU[i] + Math.min(targetU - rotU[i], maxRotStep));
        }

        // Gently push any rubble sitting right inside an imminent dock slot
        // radially outward via velocity (never a sudden teleport!) so the closing
        // cube never traps a floor piece inside its hollow center.
        if (dockD < 0.85) {
          const tc = targetCentersS[i];
          for (let r = 0; r < n; r++) {
            if (state[r] !== ST_RUBBLE) continue;
            const lim = pi.radius + this.#pieces[r].radius + 0.08;
            if (distSq3(pos[r], tc) > lim * lim) continue;
            if (satSeparation(curLocV[r], curWNorms[r], curWEdges[r], pos[r], tLocalVerts[i], tNormals[i], tEdges[i], tc, 0.04)) {
              woke[r] = 1;
              const hx = pos[r][0], hz = pos[r][2];
              const hLen = Math.hypot(hx, hz);
              const ang = (r * 2.39996) % (Math.PI * 2);
              const rx = hLen > 0.12 ? hx / hLen : Math.cos(ang);
              const rz = hLen > 0.12 ? hz / hLen : Math.sin(ang);
              vel[r][0] = clamp(vel[r][0] + rx * 3.8, -6.0, 6.0);
              vel[r][2] = clamp(vel[r][2] + rz * 3.8, -6.0, 6.0);
            }
          }
        }

        refreshHull(i);
        pos[i] = clampToFloor(pos[i], curMinLocY[i]);
      }

      // 4. Exact 20-pass 3D SAT Priority Resolution with per-pass dirty tracking
      //    (strictly positive-dot SAT MTVs with floor-safe horizontal sliding so
      //    neither rubble nor climbers can ever be pinned between a seated piece
      //    and the floor; sleeping rubble stays 100% frozen!).
      const resolveSatPasses = (maxPasses: number) => {
        let dirty = new Uint8Array(n).fill(1);
        for (let pass = 0; pass < maxPasses; pass++) {
          let anyHit = false;
          const nextDirty = new Uint8Array(n);
          for (let ra = 0; ra < n; ra++) {
            const a = forwardOrder[ra];
            const stA = state[a];
            const pa = this.#pieces[a];
            const dA = dirty[a];
            for (let rb = ra + 1; rb < n; rb++) {
              const b = forwardOrder[rb];
              if (!dA && !dirty[b]) continue;
              const stB = state[b];
              // Skip fixed-vs-fixed, proven-clean dock-vs-seated, and untouched sleeping rubble pairs!
              if (stA === ST_SEATED && stB === ST_SEATED) continue;
              if ((stA === ST_SEATED && stB === ST_DOCKING) || (stB === ST_SEATED && stA === ST_DOCKING)) continue;
              if (stA === ST_DOCKING && stB === ST_DOCKING && !(inPlace[a] && inPlace[b])) continue;
              if (stA === ST_RUBBLE && stB === ST_RUBBLE && !woke[a] && !woke[b]) continue;

              const pb = this.#pieces[b];
              const isDockSeat = (stA === ST_CLIMBING && stB === ST_SEATED) || (stB === ST_CLIMBING && stA === ST_SEATED);
              let margin = 0.010;
              if (isDockSeat) {
                const climberIdx = stA === ST_CLIMBING ? a : b;
                margin = distSq3(dockCentersS[climberIdx], pos[climberIdx]) < 0.34 * 0.34 ? 0.003 : 0.010;
              } else if ((stA === ST_RUBBLE && stB === ST_RUBBLE) || (stA === ST_DOCKING && stB === ST_DOCKING)) {
                // Zero artificial expansion gap between resting rubble or shifting-back
                // near-placement pieces so flush clusters never expand outward!
                margin = 0.0;
              } else if (stA === ST_RUBBLE || stB === ST_RUBBLE) {
                margin = 0.004;
              }
              const lim = pa.radius + pb.radius + margin + 0.025;
              if (distSq3(pos[a], pos[b]) > lim * lim) continue;

              const mtv = satSeparation(
                curLocV[a], curWNorms[a], curWEdges[a], pos[a],
                curLocV[b], curWNorms[b], curWEdges[b], pos[b],
                margin,
              );
              if (!mtv) continue;
              anyHit = true;
              const ml = length(mtv);

              // Push any piece (`RUBBLE` or `CLIMBING`) strictly along a positive-dot
              // separation vector, converting a steep downward push on a floor-pinned
              // piece into a clean horizontal slide instead of jamming into the floor!
              const pushFloorSafe = (idx: number, otherIdx: number, pushVec: Vec3, isRubble: boolean) => {
                if (isRubble) woke[idx] = 1;
                nextDirty[idx] = 1;
                let px = pushVec[0], py = pushVec[1], pz = pushVec[2];
                const pLen = Math.hypot(px, py, pz);
                const onFloor = pos[idx][1] + curMinLocY[idx] <= repairFloorY + 0.045;
                if (onFloor && py < -0.35 * pLen) {
                  const hLen = Math.hypot(px, pz);
                  if (hLen > 0.20 * pLen) {
                    const slide = Math.min(pLen * 1.35, pLen / (hLen / pLen));
                    px = (px / hLen) * slide;
                    py = 0;
                    pz = (pz / hLen) * slide;
                  } else {
                    let hx = pos[idx][0];
                    let hz = pos[idx][2];
                    let hd = Math.hypot(hx, hz);
                    if (hd < 0.12) {
                      hx = pos[idx][0] - pos[otherIdx][0];
                      hz = pos[idx][2] - pos[otherIdx][2];
                      hd = Math.hypot(hx, hz);
                    }
                    const ang = (idx * 2.39996) % (Math.PI * 2);
                    const outX = hd > 0.10 ? hx / hd : Math.cos(ang);
                    const outZ = hd > 0.10 ? hz / hd : Math.sin(ang);
                    px = outX * pLen * 1.25;
                    py = 0;
                    pz = outZ * pLen * 1.25;
                  }
                }
                pos[idx] = clampToFloor([pos[idx][0] + px, pos[idx][1] + py, pos[idx][2] + pz], curMinLocY[idx]);
                if (isRubble && pass === 0) {
                  vel[idx][0] = clamp(vel[idx][0] + px * 10, -6.0, 6.0);
                  vel[idx][2] = clamp(vel[idx][2] + pz * 10, -6.0, 6.0);
                  if (py > 0) vel[idx][1] = clamp(vel[idx][1] + py * 8, -4.0, 4.0);
                }
              };

              if (stA === ST_SEATED) {
                pushFloorSafe(b, a, scale(mtv, -1), stB === ST_RUBBLE);
              } else if (stB === ST_SEATED) {
                pushFloorSafe(a, b, mtv, stA === ST_RUBBLE);
              } else if (stA === ST_DOCKING && stB === ST_DOCKING) {
                // Keep synchronized in-place shift-back pieces strictly non-overlapping
                // via hairline 50/50 separation without expanding them outward.
                pos[a] = clampToFloor(add(pos[a], scale(mtv, 0.5)), curMinLocY[a]);
                pos[b] = clampToFloor(add(pos[b], scale(mtv, -0.5)), curMinLocY[b]);
                nextDirty[a] = 1;
                nextDirty[b] = 1;
              } else if (stA === ST_DOCKING && stB !== ST_DOCKING) {
                pushFloorSafe(b, a, scale(mtv, -1), stB === ST_RUBBLE);
              } else if (stB === ST_DOCKING && stA !== ST_DOCKING) {
                pushFloorSafe(a, b, mtv, stA === ST_RUBBLE);
              } else if (stA === ST_CLIMBING && stB === ST_RUBBLE) {
                const onFloorB = pos[b][1] + curMinLocY[b] <= repairFloorY + 0.045;
                const downIntoFloor = onFloorB && -mtv[1] < -0.35 * ml;
                pushFloorSafe(b, a, scale(mtv, -0.92), true);
                const climbNudge: Vec3 = downIntoFloor
                  ? [mtv[0] * 0.15, Math.max(mtv[1], ml * 0.45), mtv[2] * 0.15]
                  : scale(mtv, 0.08);
                pos[a] = clampToFloor(add(pos[a], climbNudge), curMinLocY[a]);
                nextDirty[a] = 1;
              } else if (stB === ST_CLIMBING && stA === ST_RUBBLE) {
                const onFloorA = pos[a][1] + curMinLocY[a] <= repairFloorY + 0.045;
                const downIntoFloor = onFloorA && mtv[1] < -0.35 * ml;
                pushFloorSafe(a, b, scale(mtv, 0.92), true);
                const climbNudge: Vec3 = downIntoFloor
                  ? [-mtv[0] * 0.15, Math.max(-mtv[1], ml * 0.45), -mtv[2] * 0.15]
                  : scale(mtv, -0.08);
                pos[b] = clampToFloor(add(pos[b], climbNudge), curMinLocY[b]);
                nextDirty[b] = 1;
              } else if (stA === ST_CLIMBING && stB === ST_CLIMBING) {
                const bWaiting = !prereqs[b].every((j) => state[j] === ST_SEATED);
                const wa = bWaiting ? 0.05 : 0.22;
                const wb = 1 - wa;
                pos[a] = clampToFloor(add(pos[a], scale(mtv, wa)), curMinLocY[a]);
                pos[b] = clampToFloor(add(pos[b], scale(mtv, -wb)), curMinLocY[b]);
                nextDirty[a] = 1;
                nextDirty[b] = 1;
              } else {
                woke[a] = 1;
                woke[b] = 1;
                const dyAB = pos[a][1] - pos[b][1];
                const wa = Math.abs(dyAB) > 0.22 ? (dyAB > 0 ? 0.78 : 0.22) : 0.50;
                const wb = 1 - wa;
                pos[a] = clampToFloor(add(pos[a], [mtv[0] * wa, Math.max(0, mtv[1] * wa), mtv[2] * wa]), curMinLocY[a]);
                pos[b] = clampToFloor(add(pos[b], [-mtv[0] * wb, Math.max(0, -mtv[1] * wb), -mtv[2] * wb]), curMinLocY[b]);
                nextDirty[a] = 1;
                nextDirty[b] = 1;
              }
            }
          }
          if (!anyHit) break;
          dirty = nextDirty;
        }
      };

      resolveSatPasses(20);

      // 4b. Rare wedged-under-seated escape: only triggers if a floor-pinned piece
      //     is still overlapping a `ST_SEATED` piece after all 20 SAT passes,
      //     followed by a quick SAT cleanup so escaped pieces never clip neighbors!
      let anyEscaped = false;
      for (let esc = 0; esc < 6; esc++) {
        let stillWedged = false;
        for (let i = 0; i < n; i++) {
          if (state[i] === ST_SEATED || state[i] === ST_DOCKING) continue;
          if (state[i] === ST_RUBBLE && !woke[i]) continue;
          const pi = this.#pieces[i];
          let worstPen = 0;
          for (let j = 0; j < n; j++) {
            if (j === i || state[j] !== ST_SEATED) continue;
            const lim = pi.radius + this.#pieces[j].radius + 0.01;
            if (distSq3(pos[i], targetCentersS[j]) > lim * lim) continue;
            const mtv = satSeparation(curLocV[i], curWNorms[i], curWEdges[i], pos[i], tLocalVerts[j], tNormals[j], tEdges[j], targetCentersS[j], 0);
            if (mtv) {
              const pen = length(mtv);
              if (pen > worstPen) worstPen = pen;
            }
          }
          if (worstPen > 0.012) {
            stillWedged = true;
            anyEscaped = true;
            const hx = pos[i][0], hz = pos[i][2];
            const hd = Math.hypot(hx, hz);
            const ang = (i * 2.39996) % (Math.PI * 2);
            const outX = hd > 0.10 ? hx / hd : Math.cos(ang);
            const outZ = hd > 0.10 ? hz / hd : Math.sin(ang);
            const stepOut = Math.min(0.18, worstPen + 0.025);
            pos[i] = clampToFloor([pos[i][0] + outX * stepOut, pos[i][1], pos[i][2] + outZ * stepOut], curMinLocY[i]);
          }
        }
        if (!stillWedged) break;
      }
      if (anyEscaped) resolveSatPasses(10);

      // 5. Keep climber velocities aligned with resolved displacement (smoothness)
      //    and record exact 60Hz pose for every piece!
      let moving = false;
      for (let i = 0; i < n; i++) {
        if (state[i] === ST_CLIMBING) {
          const moved = sub(pos[i], prevPos[i]);
          vel[i] = [
            clamp(moved[0] / DT, -18, 18),
            clamp(moved[1] / DT, -18, 18),
            clamp(moved[2] / DT, -18, 18),
          ];
        }
        if (
          endFrame[i] === f ||
          distSq3(pos[i], prevPos[i]) > 0.005 ** 2 ||
          Math.abs(rotU[i] - prevRotU[i]) * this.#pieces[i].repairRotAngle > 0.005
        ) moving = true;
        framesPos[i].push(pos[i]);
        framesRotU[i].push(rotU[i]);
      }
      totalFrames = f;
      stillFrames = moving ? 0 : stillFrames + 1;
      if (stillFrames >= REPAIR_STILL_FRAMES) break;
    }

    if (endFrame.some((frame) => frame < 0)) {
      // The rollout could not clear the pile. Give the cubies room to pass
      // each other before returning them to the assembly.
      const recoveryFrame = totalFrames - stillFrames;
      for (let i = 0; i < n; i++) {
        framesPos[i].length = recoveryFrame + 1;
        framesRotU[i].length = recoveryFrame + 1;
        if (launchFrame[i] < 0 || launchFrame[i] > recoveryFrame) launchFrame[i] = recoveryFrame;
      }
      appendClearanceRecovery(framesPos, framesRotU, targetCentersS, this.#pieces.map((p) => p.radius), repairFloorY);
      totalFrames = framesPos[0].length - 1;
      endFrame.fill(totalFrames);
      this.#repairClearance = {
        startSec: recoveryFrame / REPAIR_FPS,
        speed: Math.max(1, (totalFrames - recoveryFrame) / REPAIR_FPS / REPAIR_CLEARANCE_MAX_SEC),
      };
    }
    this.#repairPrecise = preciseReplan.some((value) => value !== 0);
    for (let i = 0; i < n; i++) {
      const p = this.#pieces[i];
      p.repairFramesPos = framesPos[i];
      p.repairFramesRotU = framesRotU[i];
      p.repairLaunchFrame = Math.max(0, launchFrame[i]);
      p.repairEndFrame = endFrame[i] >= 0 ? endFrame[i] : totalFrames;
    }

    this.#repairTotalSec = this.#repairClearance
      ? this.#repairClearance.startSec + (totalFrames / REPAIR_FPS - this.#repairClearance.startSec) / this.#repairClearance.speed
      : totalFrames / REPAIR_FPS;
  }

  stepRepair(now: number, currentView: Mat3): { staged: Staged[]; done: boolean } {
    const toView = mat3.mul(currentView, this.#puzzle.frame);

    const yawMat = mat3.rotation(AXES[1], this.#turntableYaw);
    const camFromStudio = mat3.mul(this.#studioToView, yawMat);
    const studioFromCam = mat3.transpose(camFromStudio);

    const n = this.#puzzle.pieces.length;
    const targetWorldsView: Mat3[] = new Array(n);
    const targetShiftsView: Vec3[] = new Array(n);
    const targetCentersS: Vec3[] = new Array(n);
    const targetRotsS: Mat3[] = new Array(n);
    const mechDirsS: Vec3[] = new Array(n);
    const layerAxesS: [Vec3, Vec3, Vec3][] = new Array(n);

    for (let i = 0; i < n; i++) {
      const piece = this.#puzzle.pieces[i];
      const p = this.#pieces[i];
      const layerRot = mat3.rotation(AXES[1], this.#puzzle.baseAngle(1, piece.pos[1]));
      const layerView = mat3.mul(toView, layerRot);
      const layerStudio = mat3.mul(studioFromCam, layerView);
      const targetWorld = mat3.mul(layerView, piece.rot);
      const baseShift = this.#explode ? mat3.apply(layerView, scale(piece.pos, this.#explode)) : ([0, 0, 0] as Vec3);
      const targetCenterView = add(mat3.apply(targetWorld, p.middle), baseShift);
      const mechDirView = mat3.apply(layerView, piece.pos);
      targetWorldsView[i] = targetWorld;
      targetShiftsView[i] = baseShift;
      targetCentersS[i] = mat3.apply(studioFromCam, targetCenterView);
      targetRotsS[i] = mat3.mul(studioFromCam, targetWorld);
      mechDirsS[i] = mat3.apply(studioFromCam, mechDirView);
      layerAxesS[i] = [
        [layerStudio[0], layerStudio[3], layerStudio[6]],
        [layerStudio[1], layerStudio[4], layerStudio[7]],
        [layerStudio[2], layerStudio[5], layerStudio[8]],
      ];
    }

    if (this.#repairReduced) {
      this.#shadowMorph = 0;
      const staged: Staged[] = this.#puzzle.pieces.map((_, i) => ({
        spread: this.#explode,
        tumble: null,
        opacity: 1,
        world: targetWorldsView[i],
        shift: targetShiftsView[i],
        noninteractive: true,
      }));
      this.#repairing = false;
      this.dispose();
      return { staged, done: true };
    }

    if (!this.#repairPlanned) {
      this.#repairPlanned = true;
      this.#planSequentialRepair(targetCentersS, targetRotsS, mechDirsS, layerAxesS);
      // Start repair playback cleanly at t = 0 AFTER one-time planning completes
      // so planning latency NEVER skips frames or teleports pieces on click!
      this.#repairLastNow = now;
      this.#repairElapsedSec = 0;
    } else {
      // Limit the first advance after planning and large gaps when a tab sleeps.
      // Regular playback should still run at full speed on low-refresh displays.
      const maxDt = this.#repairElapsedSec === 0 ? 1 / 60 : 0.1;
      const dtSec = clamp((now - this.#repairLastNow) / 1000, 0, maxDt);
      this.#repairLastNow = now;
      this.#repairElapsedSec += dtSec;
    }

    const elapsedSec = this.#repairElapsedSec;
    const elapsed = elapsedSec * 1000;

    // Fast smooth settle when 0 pieces fell off the platform (still bottom-to-top!).
    if (this.#repairCompact) {
      const done = elapsed >= REPAIR_COMPACT_MS;
      const uAll = clamp(elapsed / REPAIR_COMPACT_MS, 0, 1);
      this.#shadowMorph = done ? 0 : this.#repairMorphStart * (1 - ease.smooth(uAll));
      const staged: Staged[] = this.#pieces.map((p, i) => {
        const delay = p.repairOrder * 6;
        const u = done ? 1 : ease.smooth(clamp((elapsed - delay) / (REPAIR_COMPACT_MS - 150), 0, 1));
        const pos = add(p.repairStartPosS, scale(sub(targetCentersS[i], p.repairStartPosS), u));
        const rot = this.#evalPieceRot(p, u);
        const world = mat3.mul(camFromStudio, rot);
        const centerView = mat3.apply(camFromStudio, pos);
        const shift = sub(centerView, mat3.apply(world, p.middle));
        return { spread: this.#explode, tumble: null, opacity: 1, world, shift, noninteractive: true };
      });
      if (done) {
        this.#repairing = false;
        this.dispose();
      }
      return { staged, done };
    }

    const done = elapsedSec >= this.#repairTotalSec;
    // Contact corrections at the solver ticks need not be collision-free
    // along the straight line between them. Use the resolved poses on detours.
    let sampleSec = elapsedSec;
    if (this.#repairClearance && elapsedSec >= this.#repairClearance.startSec) {
      const { startSec, speed } = this.#repairClearance;
      sampleSec = startSec + (elapsedSec - startSec) * speed;
    } else if (this.#repairPrecise) {
      const tick = elapsedSec * REPAIR_FPS;
      if (Math.abs(tick - Math.round(tick)) > 1e-7) sampleSec = Math.floor(tick) / REPAIR_FPS;
    }

    // Evaluate every piece along its smooth pre-relaxed elastic-band trajectory.
    let progressSum = 0;
    const staged: Staged[] = this.#pieces.map((p, i) => {
      if (done) {
        progressSum += 1;
        return {
          spread: this.#explode,
          tumble: null,
          opacity: 1,
          world: targetWorldsView[i],
          shift: targetShiftsView[i],
          noninteractive: true,
        };
      }
      const { pos, rot, progress } = this.#evalPiecePose(p, sampleSec);
      progressSum += progress;
      const world = mat3.mul(camFromStudio, rot);
      const centerView = mat3.apply(camFromStudio, pos);
      const shift = sub(centerView, mat3.apply(world, p.middle));
      return {
        spread: this.#explode,
        tumble: null,
        opacity: 1,
        world,
        shift,
        noninteractive: true,
      };
    });

    const progressFrac = clamp(progressSum / n, 0, 1);
    this.#shadowMorph = done
      ? 0
      : this.#repairMorphStart * (1 - ease.smooth(clamp((progressFrac - 0.12) / 0.88, 0, 1)));

    if (done) {
      this.#repairing = false;
      this.dispose();
    }
    return { staged, done };
  }
}

export function createBreakSimulation(init: BreakInit): BreakSimulation {
  return new BreakSimulation(init);
}
