// Pointer and keyboard input.
//   drag a piece        twist the layer you grabbed (snaps to the nearest rest)
//   drag the background spin the whole puzzle
//   two fingers         pinch to zoom, turn to turn the puzzle on the screen, drag to spin it
//   trackpad            drag two fingers to orbit the puzzle (in one of ORBIT_MODES), pinch to zoom
//   mouse wheel         zoom
//   R L U D F B M E S   turn a layer clockwise, Shift for anticlockwise
//   x y z, arrow keys   turn the whole puzzle
//   G                   shift the layers in or out of alignment

import { Gesture } from '@use-gesture/vanilla';
import type { GhostCube } from './cube';
import { AXES, mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';

const DRAG_THRESHOLD = 6;        // pixels before a press becomes a drag
const ORBIT_SPEED = 0.0075;      // radians per pixel
// Two fingers dragged together on a screen never keep quite the same gap or
// angle between them. They zoom only once the gap has changed this much,
// and turn the puzzle on the screen only once the angle has, both counted
// from where they first came down; from then on they follow the fingers.
const PINCH_AFTER = 20;          // pixels
const TWIST_AFTER = 10;          // degrees
const TURNTABLE_SPEED = 0.4 * Math.PI / 180;   // radians per pixel, as Blender's turntable

// Telling, from a trackpad's scroll steps alone, when the fingers leave the
// pad and when they come back. No browser says. Read off a Mac trackpad at
// 120 steps a second (ten flicks recorded 2026-12-04): lifting while moving
// sends one step a good deal bigger than the few before it, then one about
// half that, then the system's glide, every step close to the last and
// before long only falling; lifting while still, the steps simply stop.
// Coming back down shows as a step well up on the last, a steady climb, or
// a pause and a turn to another direction.
export const LIFT = {
  // A flick: a step `jump` times the largest of the three before and at
  // least `jumpMin` px, the next `halfway` of it, then `settle` steps each
  // within `steady` of the one before.
  jump: 2, jumpMin: 12, halfway: [0.4, 0.7], settle: 3, steady: [0.75, 1.3],
  // A glide with no flick: `fall` steps each within `easing` of the one
  // before, ending at most `fallBy` of the first, which is `fallFrom` px or more.
  fall: 8, easing: [0.8, 1.05], fallBy: 0.85, fallFrom: 6,
  // Back on the pad: a step `back` times the last and `backBy` px more; or
  // `climb` steps each bigger than the last, up to `climbBy` times and
  // `climbPx` px over the smallest lately; or a step `pause` ms after the
  // last that turns more than `turn` degrees from it.
  back: 1.6, backBy: 4, climb: 3, climbBy: 1.4, climbPx: 3, pause: 45, turn: 45,
} as const;

// The ways two fingers dragged on a trackpad can orbit the puzzle.
export const ORBIT_MODES = {
  // Blender's: across spins the puzzle about its own top as it first stood
  // (Blender's world Z), always that one; up and down tips it over. While
  // that top points down the screen, across turns the other way, so the
  // front still goes with the fingers. Looking straight down on the top,
  // across can only twist it flat, and the way it turns flips back and forth.
  turntable: { name: 'Turntable', about: 'As in Blender: spins about the puzzle\u2019s own top, always the same one' },
  // Every turn is about one of the puzzle's own three axes, as the x, y and
  // z keys turn it: across spins it about whichever of them stands most
  // nearly upright on the screen, up and down rolls it over whichever lies
  // most nearly level, face over face, all the way round. Which two those
  // are follows the puzzle as it turns, so there is no top to go strange at,
  // and every quarter turn from the opening view lands on that view again.
  own: { name: 'Cube axes', about: 'Spins about its most upright axis, rolls over its most level one, face over face' },
  // Just as dragging the background with one finger or the mouse: across
  // turns it about the screen's vertical, up and down about the screen's
  // horizontal, whatever way round it is.
  screen: { name: 'Screen axes', about: 'Just as dragging the background with one finger' },
} as const;
export type OrbitMode = keyof typeof ORBIT_MODES;

// For the puzzle's own axes: every choice of one to spin it about and
// another to roll it over, as places in AXES; and how well a choice fits a
// view, which is how nearly the first stands upright on the screen and the
// second lies level. (A view's columns are where the axes point: its top
// row how far to the right, its middle row how far up.)
type Grip = readonly [spin: number, roll: number];
const GRIPS: readonly Grip[] = [[0, 1], [0, 2], [1, 0], [1, 2], [2, 0], [2, 1]];
const GRIP_HOLDS = 0.15;         // how much better another two axes must fit before a drag changes to them
const fit = (view: Mat3, [spin, roll]: Grip): number => Math.abs(view[3 + spin]) + Math.abs(view[roll]);

// Arrow keys: the screen axis to roll about, and which way.
const ROLLS: Record<string, Vec2> = {
  ArrowLeft: [1, -1], ArrowRight: [1, 1], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

// What a press grabbed and what its movement means. A press that a pinch
// takes over is 'pinched' until the pinch ends, and if its finger is still
// down after that it spins the puzzle.
// `background` marks a press that spins the puzzle, by dragging the
// background, and has yet to say so when it ends (see `spun`).
type Press = { start: Vec2; background?: boolean } & (
  | { mode: 'orbit' | 'twist' | 'idle' | 'pinched' }
  | { mode: 'pending'; piece: number; point: Vec3 }
);

// Whether a wheel event looks like a trackpad's (or a mouse that scrolls as
// smoothly as one) rather than a mouse wheel's. Nothing says for sure.
// Moving sideways gives it away, as a wheel only turns up and down; and the
// browsers that still give the old `wheelDeltaY` give it as exactly three
// times the delta, the other way, for smooth scrolling, and not for a wheel.
function fromTrackpad(event: WheelEvent): boolean {
  if (event.deltaX) return true;
  if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return false;
  const old = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  if (old) return old === -3 * event.deltaY;
  return Math.abs(event.deltaY) < 50;   // without it: a wheel's steps are big
}

// How a pinch stood at its last step: its scale and angle (in degrees) as
// the gesture library keeps them, the point between the two fingers, and
// (for fingers on a screen) whether it has begun to zoom and to twist.
type Pinch = { scale: number; angle: number; middle: Vec2; zooming: boolean; twisting: boolean };

export function attachControls(cube: GhostCube, svg: SVGSVGElement, { orbitMode = 'screen' as OrbitMode } = {}): { orbitMode: OrbitMode } {
  let press: Press | null = null;
  let spinning = false;   // whether the wheel events coming now are a trackpad's
  const settings = { orbitMode };
  // For a two-finger drag on a trackpad about the puzzle's own axes: the two
  // it has hold of, to spin it about and to roll it over, as places in AXES.
  let grip: Grip | null = null;
  // And its steps since the fingers last came down, and whether they have
  // left the pad since, the puzzle gliding on.
  type Step = { t: number; dx: number; dy: number; size: number };
  let trail: Step[] = [];
  let gliding = false;

  // A position on the page relative to the middle of the drawing.
  const local = ([x, y]: Vec2): Vec2 => {
    const box = svg.getBoundingClientRect();
    return [x - box.left - box.width / 2, y - box.top - box.height / 2];
  };

  const release = () => {
    press = null;
    svg.classList.remove('grabbing');
  };

  // Tell main.ts that a drag spinning the whole puzzle (the background with
  // one finger or the mouse, two fingers on a trackpad or a screen) has
  // begun, or has ended and whether it moved it; and whether it was on a
  // trackpad (`why` then saying how its end was told: a flick off the pad, a
  // glide, or the steps stopping) or a press of the mouse or fingers.
  const spun = (type: 'spinstart' | 'spinend', moved = false, why?: 'flick' | 'glide' | 'stopped') => {
    svg.dispatchEvent(new CustomEvent(type, { detail: { moved, why, trackpad: !!why } }));
  };

  // A trackpad step: whether it shows the fingers coming back down (a new
  // drag) or leaving the pad (the drag ends there, though the glide goes on).
  const step = (t: number, dx: number, dy: number) => {
    const size = Math.hypot(dx, dy);
    if (gliding) {
      const last = trail[trail.length - 1];
      const recent = [...trail.slice(-6).map((s) => s.size), size], low = Math.min(...recent);
      const back = size >= LIFT.back * last.size && size >= last.size + LIFT.backBy;
      const climbing = recent.slice(-LIFT.climb - 1).every((m, i, a) => !i || m > a[i - 1])
        && size >= LIFT.climbBy * low && size >= low + LIFT.climbPx;
      const turned = t - last.t >= LIFT.pause && size > 0 && last.size > 0
        && (dx * last.dx + dy * last.dy) / (size * last.size) < Math.cos(LIFT.turn * Math.PI / 180);
      if (!back && !climbing && !turned) {
        trail.push({ t, dx, dy, size });
        return;
      }
      gliding = false;
      trail = [];
      spun('spinstart');
    }
    trail.push({ t, dx, dy, size });
    // A flick: the jump, then about half, then steady steps.
    const k = trail.length - (LIFT.settle + 2);
    let flick = false;
    if (k >= 3) {
      const jump = trail[k].size, before = Math.max(...trail.slice(k - 3, k).map((s) => s.size));
      const half = trail[k + 1].size / jump;
      flick = jump >= LIFT.jumpMin && jump >= LIFT.jump * before && half >= LIFT.halfway[0] && half <= LIFT.halfway[1]
        && trail.slice(k + 1).every((s, i, a) => !i || (s.size >= LIFT.steady[0] * a[i - 1].size && s.size <= LIFT.steady[1] * a[i - 1].size));
    }
    const run = trail.slice(-LIFT.fall);
    const glide = run.length === LIFT.fall && run[0].size >= LIFT.fallFrom && run[run.length - 1].size <= LIFT.fallBy * run[0].size
      && run.every((s, i) => !i || (s.size >= LIFT.easing[0] * run[i - 1].size && s.size <= LIFT.easing[1] * run[i - 1].size));
    if (flick || glide) {
      gliding = true;
      spun('spinend', true, flick ? 'flick' : 'glide');
    }
  };

  // Two fingers moved by `dx` and `dy` pixels on a trackpad (`dy` down).
  const orbit = (dx: number, dy: number) => {
    switch (settings.orbitMode) {
      case 'turntable': {
        const axis = cube.homeUp, upsideDown = mat3.apply(cube.view, axis)[1] < 0;
        cube.turnAbout(axis, (upsideDown ? -dx : dx) * TURNTABLE_SPEED);
        cube.orbit(0, dy * TURNTABLE_SPEED);
        break;
      }
      case 'own': {
        // Keep hold of the same two axes until another two fit clearly
        // better, so that a puzzle sitting between them does not dither.
        const best = GRIPS.reduce((a, b) => (fit(cube.view, b) > fit(cube.view, a) ? b : a));
        if (!grip || fit(cube.view, best) > fit(cube.view, grip) + GRIP_HOLDS) grip = best;
        const [spin, roll] = grip;
        // Each as it points now: the one up the screen, the other to the right.
        cube.turnAbout(AXES[spin], Math.sign(cube.view[3 + spin]) * dx * TURNTABLE_SPEED);
        cube.turnAbout(AXES[roll], Math.sign(cube.view[roll]) * dy * TURNTABLE_SPEED);
        break;
      }
      case 'screen':
        cube.orbit(dx * ORBIT_SPEED, dy * ORBIT_SPEED);   // as a one-finger drag on the background
        break;
    }
  };

  // Touches go through touch events, not pointer events: the renderer moves
  // polygons about in the drawing to keep them in painting order, and a
  // pointer captured by a polygon that moves is let go of, which would end a
  // pinch part way.
  new Gesture(svg, {
    onDrag: ({ first, last, xy, movement, delta, pinching, event }) => {
      if (first) {
        // A mouse press would otherwise start selecting the page's text,
        // which the drag then carries across the controls it passes over.
        if (event.type === 'pointerdown') event.preventDefault();
        if (cube.skipOpening()) return;   // a press during the opening only ends it
        if (cube.celebrating) return;     // celebration plays uninterrupted
        const at = local(xy);
        press = { start: at, mode: 'orbit', background: true };
        spun('spinstart');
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
        if (press.background && press.mode === 'orbit') spun('spinend', Math.hypot(...movement) > DRAG_THRESHOLD);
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
    onPinch: ({ first, last, offset: [scale, angle], lastOffset, origin, type, memo, da: [gap, turned], initial: [gap0, turned0] }) => {
      const middle = local(origin);
      const fingers = type.startsWith('touch') || type.startsWith('pointer');
      let was = memo as Pinch | undefined;
      if (first) {
        if (cube.celebrating) return undefined;
        if (type !== 'wheel') {
          if (press?.mode === 'twist') cube.endDrag();
          if (press) press = { start: press.start, mode: 'pinched' };
          else spun('spinstart');
        }
        // Where it stood before this first step, which for the wheel has
        // already moved it.
        was = { scale: lastOffset[0], angle: lastOffset[1], middle, zooming: !fingers, twisting: !fingers };
      }
      if (!was) return undefined;
      // Fingers on a screen: not until the gap or the angle has clearly
      // changed, and then only from that step on.
      const zooming = was.zooming || Math.abs(gap - gap0) >= PINCH_AFTER;
      const twisting = was.twisting || Math.abs(turned - turned0) >= TWIST_AFTER;
      if (was.zooming && was.scale > 0 && scale > 0) cube.zoomBy(scale / was.scale);
      if (type !== 'wheel') {
        if (was.twisting) cube.turnView((angle - was.angle) * Math.PI / 180);
        cube.orbit((middle[0] - was.middle[0]) * ORBIT_SPEED, (middle[1] - was.middle[1]) * ORBIT_SPEED);
      }
      // The finger left down, if it is the first one, spins the puzzle from
      // where it is now, and the drag ends when that one lifts too.
      if (last && type !== 'wheel') {
        if (press?.mode === 'pinched') press = { start: press.start, mode: 'orbit', background: true };
        else spun('spinend', true);
      }
      return { scale, angle, middle, zooming, twisting } satisfies Pinch;
    },

    // Two fingers dragged on a trackpad come as the wheel, and orbit the
    // puzzle as the orbit mode has it (see ORBIT_MODES), following the
    // fingers whichever way the system scrolls: Safari says, as
    // `webkitDirectionInvertedFromDevice`, and elsewhere it is taken to be
    // the Mac's own way, the content moving with the fingers. A mouse wheel
    // zooms. Which it is gets decided for each run of wheel events, and once
    // a run looks like a trackpad's it stays one. A trackpad pinch comes as
    // the wheel with Ctrl held, and is the pinch's, and so is the wheel with
    // Cmd held, for zooming the same way on purpose. The call that ends a run
    // brings no movement of its own, only the last event over again.
    onWheel: ({ event, first, last }) => {
      if (first) {
        spinning = false;
        grip = null;
      }
      if (last) {
        // The steps stopped: the fingers lifted still, or the glide ran out.
        if (spinning && !gliding) spun('spinend', true, 'stopped');
        return;
      }
      if (event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      if (cube.skipOpening()) return;
      if (!spinning && fromTrackpad(event)) {
        spinning = true;
        trail = [];
        gliding = false;
        spun('spinstart');
      }
      if (spinning) {
        step(event.timeStamp, event.deltaX, event.deltaY);
        const inverted = (event as WheelEvent & { webkitDirectionInvertedFromDevice?: boolean }).webkitDirectionInvertedFromDevice ?? true;
        const fingers = inverted ? -1 : 1;
        orbit(fingers * event.deltaX, fingers * event.deltaY);
      } else cube.zoomBy(Math.exp(-event.deltaY * 0.0012));
    },
  }, {
    eventOptions: { passive: false },
    drag: { pointer: { touch: true, capture: false, keys: false } },
    pinch: { pointer: { touch: true }, modifierKey: ['ctrlKey', 'metaKey'], scaleBounds: { min: 1e-3, max: 1e3 } },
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

  return settings;
}
