/// <reference lib="webworker" />

import type { RepairPlanInput } from './repair-plan';
import { planRepair } from './repair-planner';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = ({ data }: MessageEvent<RepairPlanInput>) => {
  worker.postMessage(planRepair(data));
};
