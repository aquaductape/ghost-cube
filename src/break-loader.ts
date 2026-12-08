// On-demand async loader for the Rapier3D break/gravity/platform physics
// simulation (`./break-physics`). Its module import waits for Rapier WASM to
// initialize when the user strains a misaligned layer.

import type { BreakInit, BreakSimulation, BreakStepResult } from './break-physics';

export type { BreakInit, BreakSimulation, BreakStepResult };
export type BreakPhysicsModule = typeof import('./break-physics');

let cached: BreakPhysicsModule | null = null;
let loading: Promise<BreakPhysicsModule> | null = null;

export function getBreakPhysics(): BreakPhysicsModule | null {
  return cached;
}

export function loadBreakPhysics(): Promise<BreakPhysicsModule> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./break-physics')
      .then((mod) => {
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
