// On-demand async loader for the Rapier3D break/gravity/platform physics
// simulation (`./break-physics`). Initializes Rapier WASM lazily only once the
// user intentionally strains a misaligned layer — zero bytes on initial load.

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
