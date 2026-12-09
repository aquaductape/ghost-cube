/// <reference lib="webworker" />

import { prepareSolverTables, solveGhostCube } from './solver';
import type { ResetSolverRequest, ResetSolverResult } from './reset-solver-client';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = ({ data }: MessageEvent<ResetSolverRequest>) => {
  if (data.kind === 'prepare') {
    prepareSolverTables();
    return;
  }
  const result: ResetSolverResult = { id: data.id, moves: solveGhostCube(data.puzzle) };
  worker.postMessage(result);
};
