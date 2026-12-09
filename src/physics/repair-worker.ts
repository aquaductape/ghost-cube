/// <reference lib="webworker" />

import { loadRepairContacts } from './repair-contacts';
import type { RepairPlanInput } from './repair-plan';
import { planRepair } from './repair-planner';

const worker = self as unknown as DedicatedWorkerGlobalScope;

async function planInWorker(input: RepairPlanInput) {
  if (input.compact || input.pieces.length <= 26) return planRepair(input);

  try {
    return planRepair(input, await loadRepairContacts());
  } catch {
    return planRepair(input);
  }
}

worker.onmessage = ({ data }: MessageEvent<RepairPlanInput>) => {
  void planInWorker(data)
    .then((plan) => worker.postMessage(plan))
    .catch((error: unknown) => queueMicrotask(() => { throw error; }));
};
