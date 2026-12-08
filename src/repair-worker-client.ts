import type { RepairPlan, RepairPlanInput } from './repair-plan';

function planInWorker(input: RepairPlanInput, signal: AbortSignal): Promise<RepairPlan> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./repair-worker.ts', import.meta.url), { type: 'module' });
    const releaseWorker = (): void => {
      signal.removeEventListener('abort', abort);
      worker.onmessage = null;
      worker.onmessageerror = null;
      worker.onerror = null;
      worker.terminate();
    };
    const fail = (error: unknown): void => {
      releaseWorker();
      reject(error);
    };
    const abort = (): void => fail(signal.reason);

    worker.onmessage = ({ data }: MessageEvent<RepairPlan>) => {
      releaseWorker();
      resolve(data);
    };
    worker.onmessageerror = () => fail(new Error('Could not read the repair worker result.'));
    worker.onerror = (event) => {
      event.preventDefault();
      fail(event.error ?? new Error(event.message || 'Could not run the repair worker.'));
    };
    signal.addEventListener('abort', abort, { once: true });

    try {
      worker.postMessage(input);
    } catch (error) {
      fail(error);
    }
  });
}

export async function requestRepairPlan(input: RepairPlanInput, signal: AbortSignal): Promise<RepairPlan> {
  signal.throwIfAborted();
  try {
    const plan = await planInWorker(input, signal);
    signal.throwIfAborted();
    return plan;
  } catch {
    signal.throwIfAborted();
    // Blocked or unavailable workers can still run the same planner.
    const { planRepair } = await import('./repair-planner');
    signal.throwIfAborted();
    return planRepair(input);
  }
}
