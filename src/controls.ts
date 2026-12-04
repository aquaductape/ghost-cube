// Pointer and keyboard input.
//   drag a piece        twist the layer you grabbed (snaps to the nearest rest)
//   drag the background spin the whole puzzle
//   two fingers         pinch to zoom, turn to turn the puzzle on the screen, drag to spin it
//   R L U D F B M E S   turn a layer clockwise, Shift for anticlockwise
//   x y z, arrow keys   turn the whole puzzle
//   G                   shift the layers in or out of alignment

import type { GhostCube } from './cube';
import type { Vec2, Vec3 } from './math';

const DRAG_THRESHOLD = 6;        // pixels before a press becomes a drag
const ORBIT_SPEED = 0.0075;      // radians per pixel

// Arrow keys: the screen axis to roll about, and which way.
const ROLLS: Record<string, Vec2> = {
  ArrowLeft: [1, -1], ArrowRight: [1, 1], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

// A pointer that is down: what it grabbed and what its movement means.
type Press = { id: number; start: Vec2; last: Vec2 } & (
  | { mode: 'orbit' | 'twist' | 'idle' }
  | { mode: 'pending'; piece: number; point: Vec3 }
);

export function attachControls(cube: GhostCube, svg: SVGSVGElement): void {
  let press: Press | null = null;
  // Every finger or pointer that is down, where it is now; and while two are
  // down together, how they stood last: how far apart, at what angle, and
  // where between them.
  const down = new Map<number, Vec2>();
  let pinch: { ids: [number, number]; apart: number; angle: number; middle: Vec2 } | null = null;

  // Pointer position relative to the middle of the drawing.
  const local = (event: PointerEvent): Vec2 => {
    const box = svg.getBoundingClientRect();
    return [event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2];
  };

  const measure = (ids: [number, number]) => {
    const a = down.get(ids[0])!, b = down.get(ids[1])!;
    return {
      ids,
      apart: Math.hypot(b[0] - a[0], b[1] - a[1]),
      angle: Math.atan2(b[1] - a[1], b[0] - a[0]),
      middle: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as Vec2,
    };
  };

  svg.addEventListener('pointerdown', (event) => {
    if (event.button) return;
    if (cube.skipOpening()) return;   // a press during the opening only ends it
    if (cube.celebrating) return;     // celebration plays uninterrupted
    const at = local(event);

    // A second finger: the two of them zoom, turn and spin the whole puzzle.
    // Whatever the first was doing ends, a layer it was turning coming to rest.
    if (press || pinch) {
      if (pinch || event.pointerType !== 'touch' || !press || !down.has(press.id)) return;
      svg.setPointerCapture(event.pointerId);
      down.set(event.pointerId, at);
      if (press.mode === 'twist') cube.endDrag();
      pinch = measure([press.id, event.pointerId]);
      press = null;
      return;
    }

    svg.setPointerCapture(event.pointerId);
    down.set(event.pointerId, at);
    const target = event.target instanceof Element ? event.target.closest<SVGElement>('[data-p]') : null;
    press = { id: event.pointerId, start: at, last: at, mode: 'orbit' };
    if (target && !cube.busy) {
      const piece = Number(target.dataset.p);
      const point = cube.renderer.hitPoint(piece, Number(target.dataset.f), at[0], at[1]);
      press = { ...press, mode: 'pending', piece, point };
    }
    svg.classList.add('grabbing');
  });

  svg.addEventListener('pointermove', (event) => {
    if (!down.has(event.pointerId)) return;
    const at = local(event);
    down.set(event.pointerId, at);

    if (pinch) {
      const now = measure(pinch.ids);
      if (pinch.apart > 0 && now.apart > 0) cube.zoomBy(now.apart / pinch.apart);
      // The turn between the two, the short way round.
      let turn = now.angle - pinch.angle;
      if (turn > Math.PI) turn -= 2 * Math.PI;
      if (turn < -Math.PI) turn += 2 * Math.PI;
      cube.turnView(turn);
      cube.orbit((now.middle[0] - pinch.middle[0]) * ORBIT_SPEED, (now.middle[1] - pinch.middle[1]) * ORBIT_SPEED);
      pinch = now;
      return;
    }

    if (!press || event.pointerId !== press.id) return;
    const travel: Vec2 = [at[0] - press.start[0], at[1] - press.start[1]];
    if (press.mode === 'pending') {
      if (Math.hypot(...travel) > DRAG_THRESHOLD) {
        const turning = cube.beginDrag(press.piece, press.point, travel);
        press = { id: press.id, start: press.start, last: at, mode: turning ? 'twist' : 'idle' };
      }
    } else if (press.mode === 'twist') {
      cube.moveDrag(travel);
    } else if (press.mode === 'orbit') {
      cube.orbit((at[0] - press.last[0]) * ORBIT_SPEED, (at[1] - press.last[1]) * ORBIT_SPEED);
    }
    press.last = at;
  });

  const release = (event: PointerEvent) => {
    if (!down.delete(event.pointerId)) return;
    if (pinch) {
      // One of the two lifted: the one left spins the puzzle, from where it is.
      const left = pinch.ids.find((id) => id !== event.pointerId);
      pinch = null;
      const at = left !== undefined ? down.get(left) : undefined;
      if (left !== undefined && at) press = { id: left, start: at, last: at, mode: 'orbit' };
      else svg.classList.remove('grabbing');
      return;
    }
    if (!press || event.pointerId !== press.id) return;
    if (press.mode === 'twist') cube.endDrag();
    press = null;
    svg.classList.remove('grabbing');
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);

  svg.addEventListener('wheel', (event) => {
    event.preventDefault();
    if (cube.skipOpening()) return;
    cube.zoomBy(Math.exp(-event.deltaY * 0.0012));
  }, { passive: false });

  window.addEventListener('keydown', (event) => {
    if (event.target instanceof Element && event.target.closest('input, textarea, dialog')) return;
    const { key } = event;
    if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'z') {
      event.preventDefault();
      if (cube.busy || !cube.puzzle.isSolved()) cube.undo();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // A key during the opening only ends it; celebration plays uninterrupted.
    const typed = key.length === 1 || key in ROLLS || key === 'Escape' || key === 'Enter';
    if (typed && cube.skipOpening()) {
      event.preventDefault();
      return;
    }
    if (cube.celebrating) return;
    if (/^[rludfbmes]$/i.test(key)) {
      cube.twist(key.toUpperCase() + (event.shiftKey ? "'" : ''));
    } else if (/^[xyz]$/i.test(key)) {
      cube.twist(key.toLowerCase() + (event.shiftKey ? "'" : ''));
    } else if (key.toLowerCase() === 'g') {
      cube.shift();
    } else if (key in ROLLS) {
      event.preventDefault();
      cube.roll(...ROLLS[key]);
    }
  });
}
