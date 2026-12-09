import { add, clamp, dot, ease, length, scale, sub } from '../math';
import type { Vec3 } from '../math';

interface Flight {
  poses: Vec3[];
  start: number;
}

const GAP = 0.06;

function spreadApart(centers: readonly Vec3[], radii: readonly number[], pivot: Vec3): Vec3[] {
  const distinct: Vec3[] = [];
  for (const center of centers) {
    let next = center;
    // Resolve near-coincident centers inherited from an overlapped pose
    // before calculating a scale from the smallest center-to-center gap.
    while (distinct.some((other) => length(sub(next, other)) < 0.12)) {
      next = add(next, [0, 0.30, 0]);
    }
    distinct.push(next);
  }
  let factor = 1;
  for (let i = 0; i < distinct.length; i++) {
    for (let j = 0; j < i; j++) {
      factor = Math.max(factor, (radii[i] + radii[j] + GAP) / length(sub(distinct[i], distinct[j])));
    }
  }
  const spaced = distinct.map((center) => add(pivot, scale(sub(center, pivot), factor)));
  const lift = Math.max(0, ...spaced.map((center, i) => pivot[1] + radii[i] - center[1]));
  return spaced.map(([x, y, z]) => [x, y + lift, z]);
}

function positionAt(flight: Flight, frame: number): Vec3 {
  return flight.poses[clamp(frame - flight.start, 0, flight.poses.length - 1)];
}

function flightsOverlap(a: Flight, b: Flight, minDistance: number): boolean {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.start + a.poses.length - 1, b.start + b.poses.length - 1);
  const limit = minDistance * minDistance;
  for (let frame = start; frame < end; frame++) {
    const offset = sub(positionAt(a, frame), positionAt(b, frame));
    const next = sub(positionAt(a, frame + 1), positionAt(b, frame + 1));
    const delta = sub(next, offset);
    const travel = dot(delta, delta);
    const t = travel > 0 ? clamp(-dot(offset, delta) / travel, 0, 1) : 0;
    const closest = add(offset, scale(delta, t));
    if (dot(closest, closest) < limit) return true;
  }
  return false;
}

function flyToParking(centers: readonly Vec3[], parking: readonly Vec3[], height: number, radii: readonly number[]) {
  // Lift the highest cubies first. Rising vertically can only move them away
  // from the lower ones, and the parking columns sit clear of the pile.
  const order = centers.map((_, i) => i).sort((a, b) => centers[b][1] - centers[a][1]);
  const flights: Flight[] = new Array(centers.length);
  let end = 0;
  let nextStart = 0;
  for (const i of order) {
    const from = centers[i];
    const to = parking[i];
    const waypoints: Vec3[] = [from, [from[0], height, from[2]], [to[0], height, to[2]], to];
    const poses = [from];
    for (let leg = 1; leg < waypoints.length; leg++) {
      const base = waypoints[leg - 1];
      const delta = sub(waypoints[leg], base);
      const frames = Math.max(4, Math.ceil(length(delta) / 0.38));
      for (let frame = 1; frame <= frames; frame++) {
        poses.push(add(base, scale(delta, ease.smooth(frame / frames))));
      }
    }
    const flight: Flight = { poses, start: nextStart };
    // Overlap flights only if their swept bounding spheres clear each other,
    // including between the ticks used to render the positions.
    while (flight.start < end && flights.some((other, j) => flightsOverlap(flight, other, radii[i] + radii[j] + GAP / 2))) {
      flight.start += 2;
    }
    flights[i] = flight;
    nextStart = flight.start + 1;
    end = Math.max(end, flight.start + poses.length - 1);
  }
  return { flights, end };
}

export function appendClearanceRecovery(
  trajectories: Vec3[][],
  rotations: number[][],
  targets: readonly Vec3[],
  radii: readonly number[],
  floorY: number,
): void {
  const starts = trajectories.map((poses) => poses[poses.length - 1]);
  const startRotations = rotations.map((poses) => poses[poses.length - 1]);
  const pivot: Vec3 = [0, floorY, 0];
  const spacedStarts = spreadApart(starts, radii, pivot);
  const spacedTargets = spreadApart(targets, radii, pivot);
  const radius = Math.max(...radii);
  const spacing = 2 * radius + GAP;
  const rows = Math.ceil(Math.sqrt(starts.length));
  const back = Math.min(...spacedStarts.map((p) => p[2]), ...spacedTargets.map((p) => p[2])) - spacing;
  const parking = starts.map((_, i): Vec3 => [
    (i % rows - (rows - 1) / 2) * spacing,
    floorY + radius,
    back - Math.floor(i / rows) * spacing,
  ]);
  const flightY = Math.max(...spacedStarts.map((p) => p[1]), ...spacedTargets.map((p) => p[1])) + spacing;
  const outgoing = flyToParking(spacedStarts, parking, flightY, radii);
  const incoming = flyToParking(spacedTargets, parking, flightY, radii);

  const interpolate = (from: readonly Vec3[], to: readonly Vec3[], turns: readonly number[]): void => {
    const deltas = from.map((center, i) => sub(to[i], center));
    const frames = Math.max(12, Math.ceil(Math.max(...deltas.map(length)) / 0.32));
    for (let frame = 1; frame <= frames; frame++) {
      const u = ease.smooth(frame / frames);
      for (let i = 0; i < from.length; i++) {
        trajectories[i].push(add(from[i], scale(deltas[i], u)));
        rotations[i].push(turns[i]);
      }
    }
  };

  // Uniformly spacing centers at fixed rotations preserves each pair's
  // separating axes. Turn only once bounding spheres have space to move.
  interpolate(starts, spacedStarts, startRotations);
  for (let frame = 1; frame <= outgoing.end; frame++) {
    const u = ease.smooth(Math.min(1, frame / 30));
    for (let i = 0; i < starts.length; i++) {
      trajectories[i].push(positionAt(outgoing.flights[i], frame));
      rotations[i].push(startRotations[i] + (1 - startRotations[i]) * u);
    }
  }
  for (let frame = incoming.end - 1; frame >= 0; frame--) {
    for (let i = 0; i < starts.length; i++) {
      trajectories[i].push(positionAt(incoming.flights[i], frame));
      rotations[i].push(1);
    }
  }
  interpolate(spacedTargets, targets, targets.map(() => 1));
}
