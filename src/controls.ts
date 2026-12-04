// Pointer and keyboard input.
//   drag a piece        twist the layer you grabbed (snaps to the nearest rest)
//   drag the background spin the whole puzzle
//   two fingers         pinch to zoom, turn to turn the puzzle on the screen, drag to spin it
//   R L U D F B M E S   turn a layer clockwise, Shift for anticlockwise
//   x y z, arrow keys   turn the whole puzzle
//   G                   shift the layers in or out of alignment

import { Gesture } from '@use-gesture/vanilla';
import type { GhostCube } from './cube';
import type { Vec2, Vec3 } from './math';

const DRAG_THRESHOLD = 6;        // pixels before a press becomes a drag
const ORBIT_SPEED = 0.0075;      // radians per pixel

// Arrow keys: the screen axis to roll about, and which way.
const ROLLS: Record<string, Vec2> = {
  ArrowLeft: [1, -1], ArrowRight: [1, 1], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

// What a press grabbed and what its movement means. A press that a pinch
// takes over is 'pinched' until the pinch ends, and if its finger is still
// down after that it spins the puzzle.
type Press = { start: Vec2 } & (
  | { mode: 'orbit' | 'twist' | 'idle' | 'pinched' }
  | { mode: 'pending'; piece: number; point: Vec3 }
);

// How a pinch stood at its last step: its scale and angle (in degrees) as
// the gesture library keeps them, and the point between the two fingers.
type Pinch = { scale: number; angle: number; middle: Vec2 };

export function attachControls(cube: GhostCube, svg: SVGSVGElement): void {
  let press: Press | null = null;

  // A position on the page relative to the middle of the drawing.
  const local = ([x, y]: Vec2): Vec2 => {
    const box = svg.getBoundingClientRect();
    return [x - box.left - box.width / 2, y - box.top - box.height / 2];
  };

  const release = () => {
    press = null;
    svg.classList.remove('grabbing');
  };

  // Touches go through touch events, not pointer events: the renderer moves
  // polygons about in the drawing to keep them in painting order, and a
  // pointer captured by a polygon that moves is let go of, which would end a
  // pinch part way.
  new Gesture(svg, {
    onDrag: ({ first, last, xy, movement, delta, pinching, event }) => {
      if (first) {
        if (cube.skipOpening()) return;   // a press during the opening only ends it
        if (cube.celebrating) return;     // celebration plays uninterrupted
        const at = local(xy);
        press = { start: at, mode: 'orbit' };
        const target = event.target instanceof Element ? event.target.closest<SVGElement>('[data-p]') : null;
        if (target && !cube.busy) {
          const piece = Number(target.dataset.p);
          const point = cube.renderer.hitPoint(piece, Number(target.dataset.f), at[0], at[1]);
          press = { ...press, mode: 'pending', piece, point };
        }
        svg.classList.add('grabbing');
        return;
      }
      if (!press) return;
      if (last) {
        if (press.mode === 'twist') cube.endDrag();
        release();
        return;
      }
      if (pinching || press.mode === 'pinched') return;
      if (press.mode === 'pending') {
        if (Math.hypot(...movement) > DRAG_THRESHOLD) {
          press = { start: press.start, mode: cube.beginDrag(press.piece, press.point, movement) ? 'twist' : 'idle' };
        }
      } else if (press.mode === 'twist') {
        cube.moveDrag(movement);
      } else if (press.mode === 'orbit') {
        cube.orbit(delta[0] * ORBIT_SPEED, delta[1] * ORBIT_SPEED);
      }
    },

    // Two fingers zoom, turn and spin the whole puzzle; so does a trackpad
    // pinch. Whatever the first finger was doing ends, a layer it was
    // turning coming to rest.
    onPinch: ({ first, last, offset: [scale, angle], lastOffset, origin, type, memo }) => {
      const middle = local(origin);
      let was = memo as Pinch | undefined;
      if (first) {
        if (cube.celebrating) return undefined;
        if (type !== 'wheel') {
          if (press?.mode === 'twist') cube.endDrag();
          if (press) press = { start: press.start, mode: 'pinched' };
        }
        // Where it stood before this first step, which for the wheel has
        // already moved it.
        was = { scale: lastOffset[0], angle: lastOffset[1], middle };
      }
      if (!was) return undefined;
      if (was.scale > 0 && scale > 0) cube.zoomBy(scale / was.scale);
      if (type !== 'wheel') {
        cube.turnView((angle - was.angle) * Math.PI / 180);
        cube.orbit((middle[0] - was.middle[0]) * ORBIT_SPEED, (middle[1] - was.middle[1]) * ORBIT_SPEED);
      }
      // The finger left down, if it is the first one, spins the puzzle from
      // where it is now.
      if (last && press?.mode === 'pinched') press = { start: press.start, mode: 'orbit' };
      return { scale, angle, middle } satisfies Pinch;
    },

    // A trackpad pinch comes as the wheel with Ctrl held, and is the pinch's.
    // The call that ends a run of wheel events brings no movement of its
    // own, only the last event over again.
    onWheel: ({ event, last }) => {
      if (last || event.ctrlKey) return;
      event.preventDefault();
      if (cube.skipOpening()) return;
      cube.zoomBy(Math.exp(-event.deltaY * 0.0012));
    },
  }, {
    eventOptions: { passive: false },
    drag: { pointer: { touch: true, capture: false, keys: false } },
    pinch: { pointer: { touch: true }, scaleBounds: { min: 1e-3, max: 1e3 } },
  });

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
