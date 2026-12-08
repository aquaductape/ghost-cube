// On-demand async loader for the Rapier3D break/gravity/platform physics
// simulation (`./break-physics`). Initializes Rapier WASM lazily only once the
// user intentionally strains a misaligned layer — zero bytes on initial load.

import type { Mat3, Vec2, Vec3 } from './math';
import type { Staged } from './renderer';
import type { BreakInit, BreakSimulation, BreakStepResult } from './break-physics';

export type { BreakInit, BreakSimulation, BreakStepResult };
export type BreakPhysicsModule = typeof import('./break-physics');

// Shared structural contract satisfied by both the Rapier3D 3×3 break physics
// and the lazy-loaded bare-minimum 5×5 break simulation.
export interface BreakController {
  readonly repairing: boolean;
  readonly turntableYaw: number;
  readonly studioUpView: Vec3;
  readonly floor: { pitch: number; y: number; morph?: number };
  addTurntableYaw(deltaYaw: number): void;
  setTurntableYaw(yaw: number): void;
  step(dt: number, view: Mat3): BreakStepResult;
  beginGrab(piece: number, screenXY: Vec2, focal: number): boolean;
  moveGrab(screenXY: Vec2, focal: number): void;
  endGrab(): void;
  startRepair(now: number, reducedMotion: boolean): void;
  stepRepair(now: number, view: Mat3): { staged: Staged[]; done: boolean };
  dispose(): void;
}

let cached: BreakPhysicsModule | null = null;
let loading: Promise<BreakPhysicsModule> | null = null;

export function getBreakPhysics(): BreakPhysicsModule | null {
  return cached;
}

export function loadBreakPhysics(): Promise<BreakPhysicsModule> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./break-physics')
      .then(async (mod) => {
        await mod.initBreakPhysics();
        cached = mod;
        return mod;
      })
      .catch((err) => {
        loading = null;
        throw err;
      });
  }
  return loading;
}
