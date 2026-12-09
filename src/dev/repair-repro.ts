import { loadBreakPhysics } from '../physics/break-loader';
import type { GhostCube } from '../cube';
import { AXES, mat3, normalize } from '../math';

async function waitFor(check: () => boolean, timeout: number, message: string): Promise<void> {
  const deadline = performance.now() + timeout;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(message);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 32));
  }
}

export async function replayRepairJam(cube: GhostCube, report: (status: string) => void): Promise<void> {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    throw new Error('Turn off Reduce Motion to replay the repair animation.');
  }
  if (!cube.puzzle.is3x3) throw new Error('Switch to 3×3 to replay this repair case.');
  if (!cube.puzzle.isSolved()) throw new Error('Start with a solved cube to replay this case.');
  cube.skipOpening();
  report('Loading break physics…');
  const { createBreakSimulation } = await loadBreakPhysics();
  if (cube.busy || cube.grab || !cube.puzzle.isSolved()) throw new Error('Wait until the solved cube is idle.');

  const { view, explode, puzzle, renderer } = cube;
  // Fixed steps reproduce the same pile of cubies regardless of refresh rate.
  const pitch = (angle: number) => mat3.rotation(AXES[0], angle);
  const roll = (angle: number) => mat3.rotation(AXES[2], angle);
  const breakView = mat3.mul(roll(-0.42167115956544876), mat3.mul(pitch(-0.20916692204773424), cube.views.cube));
  const tiltedView = (progress: number) => mat3.mul(
    pitch(-0.6292389199137687 * progress),
    mat3.mul(roll(2.719410569197498 * progress), breakView),
  );
  const simulation = createBreakSimulation({
    puzzle,
    view: breakView,
    explode: 0,
    strainAxis: 1,
    strainAngle: 0.10244163183961064,
    strainWeights: puzzle.pieces.map(({ pos }) => [0, 0.35, 1][pos[1] + 1]),
    strainDirs: puzzle.pieces.map(({ pos }) => normalize(pos)),
    middles: renderer.middles,
    corners: renderer.corners,
  });
  let started = false;
  try {
    for (let frame = 0; frame < 97; frame++) {
      simulation.step(1 / 60, tiltedView(Math.min(1, frame / 40)));
    }
    started = cube.devReplayRepair?.(simulation, tiltedView(1)) ?? false;
    if (!started) throw new Error('Wait until the solved cube is idle.');
    report('Repairing the fallen cubies…');
    await waitFor(() => !cube.broken, 12000, 'Repair did not finish. The cube is still broken.');
  } finally {
    if (!started) simulation.dispose();
    if (started && !cube.broken) {
      const { axis, angle } = mat3.axisAngle(mat3.mul(mat3.transpose(cube.view), view));
      cube.turnAbout(axis, angle);
      cube.setExplode(explode);
    }
  }
}
