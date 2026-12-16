import type { SolverPuzzle, SolverTwist } from './solver';

export type ResetSolverRequest =
  | { kind: 'prepare' }
  | { kind: 'solve'; id: number; puzzle: SolverPuzzle }
  | { kind: 'scramble'; id: number; puzzle: SolverPuzzle };

export interface ResetSolverResult {
  id: number;
  moves: SolverTwist[];
}

let solver: Worker | null = null;
let unavailable = false;
let nextId = 0;
const pending = new Map<number, {
  resolve(moves: SolverTwist[]): void;
  reject(reason: unknown): void;
}>();

function failWorker(worker: Worker, reason: unknown): void {
  if (solver !== worker) return;
  solver = null;
  unavailable = true;
  worker.terminate();
  for (const request of pending.values()) request.reject(reason);
  pending.clear();
}

function getSolver(): Worker | null {
  if (unavailable) return null;
  if (solver) return solver;
  try {
    const worker = new Worker(new URL('./reset-solver-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<ResetSolverResult>) => {
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      request.resolve(data.moves);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      failWorker(worker, event.error ?? new Error(event.message || 'Could not run the reset solver'));
    };
    worker.onmessageerror = () => failWorker(worker, new Error('Could not read the reset solution'));
    solver = worker;
    return worker;
  } catch {
    unavailable = true;
    return null;
  }
}

export function prepareResetSolver(): void {
  if (solver) return;
  const worker = getSolver();
  if (!worker) return;
  try {
    worker.postMessage({ kind: 'prepare' } satisfies ResetSolverRequest);
  } catch (error) {
    failWorker(worker, error);
  }
}

function requestWorkerMoves(kind: 'solve' | 'scramble', puzzle: SolverPuzzle): Promise<SolverTwist[]> | null {
  const worker = getSolver();
  if (!worker) return null;
  const id = ++nextId;
  // Only the solver coordinates cross the worker boundary, without face geometry.
  const pieces = puzzle.pieces.map(({ type, home, pos, rot }) => ({ type, home, pos, rot }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      worker.postMessage({ kind, id, puzzle: { pieces } } satisfies ResetSolverRequest);
    } catch (error) {
      failWorker(worker, error);
    }
  });
}

export function requestResetSolution(puzzle: SolverPuzzle): Promise<SolverTwist[]> | null {
  return requestWorkerMoves('solve', puzzle);
}

export function requestParallelScramble(puzzle: SolverPuzzle): Promise<SolverTwist[]> | null {
  return requestWorkerMoves('scramble', puzzle);
}
