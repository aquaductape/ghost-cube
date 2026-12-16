/// <reference lib="webworker" />

import { prepareParallelSolverTables, randomStateScrambleParallel, solveGhostCubeParallel } from './parallel-solver';
import type { ResetSolverRequest, ResetSolverResult } from './reset-solver-client';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = ({ data }: MessageEvent<ResetSolverRequest>) => {
  if (data.kind === 'prepare') {
    prepareParallelSolverTables();
    return;
  }
  const moves = data.kind === 'scramble'
    ? randomStateScrambleParallel(data.puzzle)
    : solveGhostCubeParallel(data.puzzle);
  const result: ResetSolverResult = { id: data.id, moves };
  worker.postMessage(result);
};
