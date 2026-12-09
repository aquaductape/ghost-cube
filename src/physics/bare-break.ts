// Bare-minimum lightweight analytic break & repair simulation shared by the
// lazy-loaded 4×4 and 5×5 Ghost Cubes (zero Rapier WASM overhead; piece
// clipping is acceptable).

import { AXES, DEG, add, clamp, ease, mat3, normalize, scale, sub } from '../math';
import type { Mat3, Vec2, Vec3 } from '../math';
import type { Puzzle } from '../puzzles/puzzle';
import type { Staged } from '../renderer';
import { CAMERA, FLOOR_Y } from '../renderer';
import type { BreakController, BreakInit, BreakStepResult } from './break-loader';

type MutVec3 = [number, number, number];

interface SimplePiece {
  pos: MutVec3;       // piece centroid in studio-floor coordinates (unrotated by turntable)
  vel: MutVec3;
  rot: Mat3;          // piece rotation in studio-floor coordinates
  angAxis: Vec3;
  angSpeed: number;
  radius: number;
  resting: boolean;
  // Saved pre-break pose in studio-floor coordinates for smooth repair return
  homePos: Vec3;
  homeRot: Mat3;
  // Snapshot taken at repair start
  repPos: Vec3;
  repRot: Mat3;
  repDelay: number;
  repDur: number;
}

function rotateAboutY(v: Vec3, a: number): MutVec3 {
  const c = Math.cos(a), s = Math.sin(a);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
}

function slerpMat3(from: Mat3, to: Mat3, t: number): Mat3 {
  const delta = mat3.mul(to, mat3.transpose(from));
  const { axis, angle } = mat3.axisAngle(delta);
  if (angle < 1e-5) return to;
  return mat3.orthonormalize(mat3.mul(mat3.rotation(axis, angle * t), from));
}

class BareMinimumBreak implements BreakController {
  readonly #puzzle: Puzzle;
  readonly #middles: readonly Vec3[];
  readonly #explode: number;
  readonly #pieces: SimplePiece[];
  readonly #floorY = FLOOR_Y;
  readonly #pitch: number;
  readonly #pitchMat: Mat3;
  readonly #invPitchMat: Mat3;
  readonly #studioUpView: Vec3;
  #yaw = 0;
  #repairing = false;
  #repairStart = 0;
  #repairTotalMs = 2200;
  #shadowMorph = 1;
  #grab: { piece: number; depthZ: number; offset: Vec3; lastPos: Vec3 } | null = null;
  #staged: Staged[];

  constructor(init: BreakInit) {
    this.#puzzle = init.puzzle;
    this.#middles = init.middles;
    this.#explode = init.explode;

    // Gentle non-negative studio pitch so fallen pieces rest on a visible tabletop.
    this.#pitch = 12 * DEG;
    this.#pitchMat = mat3.rotation(AXES[0], -this.#pitch);
    this.#invPitchMat = mat3.transpose(this.#pitchMat);
    this.#studioUpView = mat3.apply(this.#pitchMat, AXES[1]);

    const toView = mat3.mul(init.view, init.puzzle.frame);
    const n = init.puzzle.pieces.length;

    // Deterministic lightweight PRNG seeded from piece count & strain angle.
    let seed = Math.floor(Math.abs(init.strainAngle) * 1e6 + 1337 + n * 17) >>> 0;
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    this.#pieces = init.puzzle.pieces.map((piece, p): SimplePiece => {
      const layerRot = mat3.rotation(AXES[1], init.puzzle.baseAngle(1, piece.pos[1]));
      const layerView = mat3.mul(toView, layerRot);
      let world = mat3.mul(layerView, piece.rot);
      let shift: Vec3 = init.explode
        ? mat3.apply(layerView, [
            init.puzzle.radii[0] ? (piece.pos[0] * init.explode) / init.puzzle.radii[0] : 0,
            init.puzzle.radii[1] ? (piece.pos[1] * init.explode) / init.puzzle.radii[1] : 0,
            init.puzzle.radii[2] ? (piece.pos[2] * init.explode) / init.puzzle.radii[2] : 0,
          ])
        : [0, 0, 0];

      const w = init.strainWeights[p] ?? 0;
      if (w > 0 && Math.abs(init.strainAngle) > 1e-5) {
        const turn = mat3.rotation(AXES[init.strainAxis], init.strainAngle * w);
        const turnView = mat3.mul(mat3.mul(toView, turn), mat3.transpose(toView));
        world = mat3.mul(turnView, world);
        shift = mat3.apply(turnView, shift);
      }

      const mid = init.middles[p];
      const worldCenterView = add(mat3.apply(world, mid), shift);
      const posStudio = mat3.apply(this.#invPitchMat, worldCenterView);
      const rotStudio = mat3.orthonormalize(mat3.mul(this.#invPitchMat, world));

      // Approximate bounding radius for floor contact (clipping is okay).
      let r = 0.25;
      for (const c of init.corners[p]) {
        const d = Math.hypot(c[0] - mid[0], c[1] - mid[1], c[2] - mid[2]);
        if (d > r) r = d;
      }
      const radius = r * 0.62;

      // Clean burst velocity outward + slight upward pop so pieces scatter naturally.
      const radialLen = Math.hypot(posStudio[0], posStudio[1], posStudio[2]);
      const radial: Vec3 = radialLen > 1e-4
        ? [posStudio[0] / radialLen, posStudio[1] / radialLen, posStudio[2] / radialLen]
        : [rand() - 0.5, 0.5, rand() - 0.5];
      const kick = 1.1 + 1.8 * rand() + 1.1 * w;
      const vel: MutVec3 = [
        radial[0] * kick + (rand() - 0.5) * 1.1,
        Math.max(0.35, radial[1] * kick * 0.7 + 1.3 * rand()),
        radial[2] * kick + (rand() - 0.5) * 1.1,
      ];
      const angAxis = normalize([rand() - 0.5, rand() - 0.5, rand() - 0.5]);
      const angSpeed = (2.5 + 5.5 * rand()) * (rand() < 0.5 ? -1 : 1);

      return {
        pos: [...posStudio],
        vel,
        rot: [...rotStudio],
        angAxis,
        angSpeed,
        radius,
        resting: false,
        homePos: [...posStudio],
        homeRot: [...rotStudio],
        repPos: [...posStudio],
        repRot: [...rotStudio],
        repDelay: 0,
        repDur: 900,
      };
    });

    this.#staged = Array.from({ length: n }, () => ({
      spread: 0,
      tumble: null,
      opacity: 1,
      world: mat3.identity(),
      shift: [0, 0, 0],
    }));
  }

  get repairing(): boolean { return this.#repairing; }
  get turntableYaw(): number { return this.#yaw; }
  get studioUpView(): Vec3 { return this.#studioUpView; }
  get floor(): { pitch: number; y: number; morph: number } {
    return { pitch: this.#pitch, y: this.#floorY, morph: this.#shadowMorph };
  }

  addTurntableYaw(deltaYaw: number): void { this.#yaw += deltaYaw; }
  setTurntableYaw(yaw: number): void { this.#yaw = yaw; }

  #toViewPose(posStudio: Vec3, rotStudio: Mat3, mid: Vec3): { world: Mat3; shift: Vec3 } {
    const yawRot = mat3.rotation(AXES[1], this.#yaw);
    const totalRot = mat3.mul(this.#pitchMat, yawRot);
    const world = mat3.orthonormalize(mat3.mul(totalRot, rotStudio));
    const centerView = mat3.apply(totalRot, posStudio);
    const shift = sub(centerView, mat3.apply(world, mid));
    return { world, shift };
  }

  #buildStaged(): Staged[] {
    const yawRot = mat3.rotation(AXES[1], this.#yaw);
    const totalRot = mat3.mul(this.#pitchMat, yawRot);
    for (let p = 0; p < this.#pieces.length; p++) {
      const piece = this.#pieces[p];
      const world = mat3.orthonormalize(mat3.mul(totalRot, piece.rot));
      const centerView = mat3.apply(totalRot, piece.pos);
      const shift = sub(centerView, mat3.apply(world, this.#middles[p]));
      const s = this.#staged[p];
      s.world = world;
      s.shift = shift;
      s.noninteractive = this.#repairing;
    }
    return this.#staged;
  }

  step(dt: number, _view: Mat3): BreakStepResult {
    const h = clamp(dt, 0, 0.04);
    const g = -22;
    const minYBase = this.#floorY;
    const maxRadius = 4.2;

    for (let p = 0; p < this.#pieces.length; p++) {
      const piece = this.#pieces[p];
      if (this.#grab?.piece === p || piece.resting) continue;

      piece.vel[1] += g * h;
      piece.pos[0] += piece.vel[0] * h;
      piece.pos[1] += piece.vel[1] * h;
      piece.pos[2] += piece.vel[2] * h;

      // Soft horizontal fence so pieces stay on screen.
      const horiz = Math.hypot(piece.pos[0], piece.pos[2]);
      if (horiz > maxRadius) {
        const s = maxRadius / horiz;
        piece.pos[0] *= s;
        piece.pos[2] *= s;
        piece.vel[0] *= -0.35;
        piece.vel[2] *= -0.35;
      }

      const floorContact = minYBase + piece.radius;
      if (piece.pos[1] <= floorContact) {
        piece.pos[1] = floorContact;
        if (piece.vel[1] < -0.55) {
          piece.vel[1] = -piece.vel[1] * 0.26;
        } else {
          piece.vel[1] = 0;
        }
        const damp = Math.exp(-8.5 * h);
        piece.vel[0] *= damp;
        piece.vel[2] *= damp;
        piece.angSpeed *= Math.exp(-10 * h);
        const speed = Math.hypot(piece.vel[0], piece.vel[1], piece.vel[2]);
        if (speed < 0.04 && Math.abs(piece.angSpeed) < 0.08 && piece.vel[1] === 0) {
          piece.vel[0] = piece.vel[1] = piece.vel[2] = 0;
          piece.angSpeed = 0;
          piece.resting = true;
        }
      }

      if (Math.abs(piece.angSpeed) > 1e-3) {
        piece.rot = mat3.orthonormalize(mat3.mul(mat3.rotation(piece.angAxis, piece.angSpeed * h), piece.rot));
      }
    }

    let restingCount = 0;
    for (let p = 0; p < this.#pieces.length; p++) {
      if (this.#pieces[p].resting) restingCount++;
    }
    return { staged: this.#buildStaged(), fallenCount: this.#pieces.length, restingCount };
  }

  beginGrab(pieceIdx: number, screenXY: Vec2, focal: number): boolean {
    if (this.#repairing || pieceIdx < 0 || pieceIdx >= this.#pieces.length) return false;
    const piece = this.#pieces[pieceIdx];
    const { world, shift } = this.#toViewPose(piece.pos, piece.rot, this.#middles[pieceIdx]);
    const centerView = add(mat3.apply(world, this.#middles[pieceIdx]), shift);
    const depthZ = Math.min(CAMERA - 2.5, centerView[2]);
    const scaleZ = (CAMERA - depthZ) / focal;
    const rayPt: Vec3 = [screenXY[0] * scaleZ, -screenXY[1] * scaleZ, depthZ];
    piece.resting = false;
    piece.vel = [0, 0, 0];
    this.#grab = {
      piece: pieceIdx,
      depthZ,
      offset: sub(centerView, rayPt),
      lastPos: [...piece.pos],
    };
    return true;
  }

  moveGrab(screenXY: Vec2, focal: number): void {
    const grab = this.#grab;
    if (!grab || this.#repairing) return;
    const piece = this.#pieces[grab.piece];
    const scaleZ = (CAMERA - grab.depthZ) / focal;
    const targetView = add([screenXY[0] * scaleZ, -screenXY[1] * scaleZ, grab.depthZ], grab.offset);
    const unpitched = mat3.apply(this.#invPitchMat, targetView);
    const nextStudio = rotateAboutY(unpitched, -this.#yaw);
    nextStudio[1] = Math.max(this.#floorY + piece.radius, nextStudio[1]);
    const v = scale(sub(nextStudio, grab.lastPos), 18);
    piece.vel = [v[0], v[1], v[2]];
    grab.lastPos = [...nextStudio];
    piece.pos = nextStudio;
  }

  endGrab(): void {
    if (!this.#grab) return;
    const piece = this.#pieces[this.#grab.piece];
    // Cap release toss velocity so grabbed pieces stay neatly in view.
    const speed = Math.hypot(piece.vel[0], piece.vel[1], piece.vel[2]);
    if (speed > 8) {
      const k = 8 / speed;
      piece.vel = [piece.vel[0] * k, piece.vel[1] * k, piece.vel[2] * k];
    }
    this.#grab = null;
  }

  startRepair(now: number, reducedMotion: boolean): void {
    this.#grab = null;
    this.#repairing = true;
    this.#repairStart = now;

    // Order return gently from lowest home height to highest home height.
    let minY = Infinity, maxY = -Infinity;
    for (const piece of this.#pieces) {
      if (piece.homePos[1] < minY) minY = piece.homePos[1];
      if (piece.homePos[1] > maxY) maxY = piece.homePos[1];
    }
    const spanY = Math.max(1e-4, maxY - minY);
    const maxDelay = reducedMotion ? 160 : 1050;
    const dur = reducedMotion ? 320 : 950;
    this.#repairTotalMs = maxDelay + dur + 60;

    for (const piece of this.#pieces) {
      piece.repPos = [...piece.pos];
      piece.repRot = [...piece.rot];
      const tier = (piece.homePos[1] - minY) / spanY;
      piece.repDelay = tier * maxDelay;
      piece.repDur = dur;
    }
  }

  stepRepair(now: number, view: Mat3): { staged: Staged[]; done: boolean } {
    const elapsed = now - this.#repairStart;
    const overall = clamp(elapsed / this.#repairTotalMs, 0, 1);
    // Smoothly blend per-piece floor shadows back to the unified shadow near the end.
    this.#shadowMorph = 1 - ease.smooth(clamp((overall - 0.55) / 0.45, 0, 1));

    // Recompute exact live home targets from current `view` (accounting for any
    // turntable spin the user performed during broken/repair phases).
    const toView = mat3.mul(view, this.#puzzle.frame);
    const invTotal = mat3.transpose(mat3.mul(this.#pitchMat, mat3.rotation(AXES[1], this.#yaw)));

    let allDone = true;
    for (let p = 0; p < this.#pieces.length; p++) {
      const piece = this.#pieces[p];
      const puz = this.#puzzle.pieces[p];
      const layerRot = mat3.rotation(AXES[1], this.#puzzle.baseAngle(1, puz.pos[1]));
      const layerView = mat3.mul(toView, layerRot);
      const targetWorldView = mat3.mul(layerView, puz.rot);
      const targetShiftView: Vec3 = this.#explode
        ? mat3.apply(layerView, [
            this.#puzzle.radii[0] ? (puz.pos[0] * this.#explode) / this.#puzzle.radii[0] : 0,
            this.#puzzle.radii[1] ? (puz.pos[1] * this.#explode) / this.#puzzle.radii[1] : 0,
            this.#puzzle.radii[2] ? (puz.pos[2] * this.#explode) / this.#puzzle.radii[2] : 0,
          ])
        : [0, 0, 0];
      const targetCenterView = add(mat3.apply(targetWorldView, this.#middles[p]), targetShiftView);
      const homePos = mat3.apply(invTotal, targetCenterView);
      const homeRot = mat3.orthonormalize(mat3.mul(invTotal, targetWorldView));

      const u = clamp((elapsed - piece.repDelay) / piece.repDur, 0, 1);
      if (u < 1) allDone = false;
      const t = ease.inOut(u);
      const arc = Math.sin(Math.PI * u) * 0.45;
      piece.pos = [
        piece.repPos[0] + (homePos[0] - piece.repPos[0]) * t,
        piece.repPos[1] + (homePos[1] - piece.repPos[1]) * t + arc,
        piece.repPos[2] + (homePos[2] - piece.repPos[2]) * t,
      ];
      piece.rot = slerpMat3(piece.repRot, homeRot, t);
    }

    const done = allDone && overall >= 1;
    if (done) {
      this.#repairing = false;
      this.#shadowMorph = 0;
    }
    return { staged: this.#buildStaged(), done };
  }

  dispose(): void {
    this.#grab = null;
  }
}

export function createBareMinimumBreak(init: BreakInit): BreakController {
  return new BareMinimumBreak(init);
}
