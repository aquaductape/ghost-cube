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

import { ColliderDesc, CoefficientCombineRule, RigidBodyDesc, World } from './rapier';
import type { Collider, RigidBody } from './rapier';
import { AXES, DEG, add, clamp, distSq3, dot, ease, length, mat3, normalize, scale, sub } from '../math';
import type { Mat3, Vec2, Vec3 } from '../math';
import type { Puzzle } from '../puzzles/puzzle';
import { REPAIR_FPS, evalPieceRot } from './repair-plan';
import type { RepairPiecePlan, RepairPlan, RepairPlanInput } from './repair-plan';
import { requestRepairPlan } from './repair-worker-client';
import { CAMERA } from '../renderer';
import type { Staged } from '../renderer';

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

const REPAIR_COMPACT_MS = 380;      // quick settle when 0 pieces fell off the platform
const REPAIR_COMPACT_STAGGER_MS = 150;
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

interface PieceBody extends RepairPiecePlan {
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
  repairStartPosS: Vec3;
  repairStartRotS: Mat3;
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
  #repairPlanRequest: AbortController | null = null;
  #pendingRepairPlan: RepairPlan | null = null;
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

    // 1. Create exact convex-hull dynamic rigid bodies for all cubies in Studio Space.
    const pieces: PieceBody[] = [];
    const allVertsStudio: Vec3[] = [];
    let minStudioY = Infinity;

    init.puzzle.pieces.forEach((piece, p) => {
      const layerRot = mat3.rotation(AXES[1], init.puzzle.baseAngle(1, piece.pos[1]));
      const layerToStudio = mat3.mul(toBreakStudio, layerRot);
      const rotS = mat3.mul(layerToStudio, piece.rot);
      const shiftS: Vec3 = init.explode
        ? mat3.apply(layerToStudio, init.puzzle.spreadOffset(piece.pos, init.explode))
        : [0, 0, 0];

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
  get repairPlanning(): boolean { return this.#repairPlanRequest !== null && this.#pendingRepairPlan === null; }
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
    this.#repairPlanRequest?.abort();
    this.#repairPlanRequest = null;
    this.#pendingRepairPlan = null;
    this.#repairing = false;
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
    if (this.#disposed) return;
    this.endGrab();
    this.#repairPlanRequest?.abort();
    this.#repairPlanRequest = null;
    this.#pendingRepairPlan = null;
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
    });
  }

  #requestRepairPaths(input: RepairPlanInput): void {
    const request = new AbortController();
    this.#repairPlanRequest = request;
    void requestRepairPlan(input, request.signal).then(
      (plan) => {
        if (this.#repairPlanRequest === request) this.#pendingRepairPlan = plan;
      },
      (error: unknown) => {
        if (this.#repairPlanRequest !== request) return;
        console.warn('Could not plan cube repair. Restoring the assembled pose.', error);
        this.#repairPlanRequest = null;
        this.#repairReduced = true;
      },
    );
  }

  #stageRepairPiece(p: PieceBody, camFromStudio: Mat3, pos: Vec3, rot: Mat3): Staged {
    const world = mat3.mul(camFromStudio, rot);
    const centerView = mat3.apply(camFromStudio, pos);
    const shift = sub(centerView, mat3.apply(world, p.middle));
    return { spread: this.#explode, tumble: null, opacity: 1, world, shift, noninteractive: true };
  }

  #holdRepairFrame(camFromStudio: Mat3): { staged: Staged[]; done: false } {
    const staged = this.#pieces.map((p) => this.#stageRepairPiece(p, camFromStudio, p.repairStartPosS, p.repairStartRotS));
    return { staged, done: false };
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
    const rot = evalPieceRot(p, rotU);
    const progress = f <= p.repairLaunchFrame
      ? 0
      : clamp((f - p.repairLaunchFrame) / Math.max(1, p.repairEndFrame - p.repairLaunchFrame), 0, 1);
    return { pos, rot, progress };
  }

  stepRepair(now: number, currentView: Mat3): { staged: Staged[]; done: boolean } {
    if (this.#disposed) return { staged: [], done: true };

    const yawMat = mat3.rotation(AXES[1], this.#turntableYaw);
    const camFromStudio = mat3.mul(this.#studioToView, yawMat);
    if (this.repairPlanning) return this.#holdRepairFrame(camFromStudio);

    const toView = mat3.mul(currentView, this.#puzzle.frame);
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
      const baseShift: Vec3 = this.#explode
        ? mat3.apply(layerView, this.#puzzle.spreadOffset(piece.pos, this.#explode))
        : [0, 0, 0];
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
      this.dispose();
      return { staged, done: true };
    }

    if (!this.#repairPlanned) {
      if (!this.#repairPlanRequest) {
        this.#requestRepairPaths({
          pieces: this.#pieces.map(({ localVerts, localNormals, localEdges, radius, fallen, repairStartPosS, repairStartRotS }) => ({
            localVerts, localNormals, localEdges, radius, fallen, repairStartPosS, repairStartRotS,
          })),
          targetCentersS, targetRotsS, mechDirsS, layerAxesS,
          floorY: this.#floorY,
          compact: this.#repairCompact,
        });
      }
      const plan = this.#pendingRepairPlan;
      if (!plan) return this.#holdRepairFrame(camFromStudio);

      this.#repairPlanRequest = null;
      this.#pendingRepairPlan = null;
      plan.pieces.forEach((piece, i) => Object.assign(this.#pieces[i], piece));
      this.#repairTotalSec = plan.totalSec;
      this.#repairPrecise = plan.precise;
      this.#repairClearance = plan.clearance;
      this.#repairPlanned = true;
      // The worker's planning time does not count toward animation playback.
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
      // Fit every cubie into the fixed stagger window, including the last one.
      const stagger = Math.min(6, REPAIR_COMPACT_STAGGER_MS / Math.max(1, n - 1));
      this.#shadowMorph = done ? 0 : this.#repairMorphStart * (1 - ease.smooth(uAll));
      const staged: Staged[] = this.#pieces.map((p, i) => {
        const delay = p.repairOrder * stagger;
        const u = done ? 1 : ease.smooth(clamp((elapsed - delay) / (REPAIR_COMPACT_MS - REPAIR_COMPACT_STAGGER_MS), 0, 1));
        const pos = add(p.repairStartPosS, scale(sub(targetCentersS[i], p.repairStartPosS), u));
        return this.#stageRepairPiece(p, camFromStudio, pos, evalPieceRot(p, u));
      });
      if (done) this.dispose();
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
      return this.#stageRepairPiece(p, camFromStudio, pos, rot);
    });

    const progressFrac = clamp(progressSum / n, 0, 1);
    this.#shadowMorph = done
      ? 0
      : this.#repairMorphStart * (1 - ease.smooth(clamp((progressFrac - 0.12) / 0.88, 0, 1)));

    if (done) this.dispose();
    return { staged, done };
  }
}

export function createBreakSimulation(init: BreakInit): BreakSimulation {
  return new BreakSimulation(init);
}
