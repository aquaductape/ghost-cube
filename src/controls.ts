// Pointer and keyboard input.
//   drag a piece        twist the layer you grabbed (snaps to the nearest rest), which layer
//                       being chosen in one of PICK_MODES
//   drag the background spin the whole puzzle (Steady turntable); on a touch screen,
//                       travel scales for one-thumb reach, brisk swipes accelerate
//                       smoothly, and flicking glides to a stop
//   wheel button        held down, drag anywhere to spin it the same way, pieces too
//   two fingers         pinch to zoom, turn to turn the puzzle on the screen, drag to spin it
//   double-tap / click & drag  hold second press and drag vertically to zoom, horizontally to turn on screen;
//                       on a touch screen, horizontal roll uses the same thumb scale & speed curve
//   trackpad            drag two fingers to orbit the puzzle (in one of ORBIT_MODES), with Shift
//                       to turn it on the screen; pinch to zoom, or two-finger tap & slide
//                       vertically to zoom and horizontally to turn on the screen
//   mouse wheel         zoom
//   R L U D F B M E S   turn a layer clockwise, Shift for anticlockwise
//   x y z, arrow keys   turn the whole puzzle
//   G                   shift the layers in or out of alignment

import { Gesture } from '@use-gesture/vanilla';
import type { GhostCube } from './cube';
import { mat3 } from './math';
import type { Mat3, Vec2, Vec3 } from './math';

const DRAG_THRESHOLD = 6;        // pixels before a press becomes a drag
const LINE = 40;                 // pixels a browser scrolls for a line of a mouse wheel
const WHEEL_BUTTON = 1;          // the wheel pressed, as a press's `button` says it
const WHEEL_BUTTONS = 4;         // ...and as `buttons`, the ones held down, does
const SECONDARY_BUTTON = 2;      // right-click / two-finger tap when Smart Zoom is off
const ORBIT_SPEED = 0.0075;      // radians per pixel
// Two fingers dragged together on a screen never keep quite the same gap or
// angle between them. They zoom only once the gap has changed this much,
// and turn the puzzle on the screen only once the angle has, both counted
// from where they first came down; from then on they follow the fingers.
const PINCH_AFTER = 20;          // pixels
const TWIST_AFTER = 10;          // degrees
const TURNTABLE_SPEED = 0.4 * Math.PI / 180;   // radians per pixel, as Blender's turntable
// One-finger / pointer zoom (double-tap or double-click, hold, and drag vertically, as in Google Maps).
const TAP_SLOP = 12;             // max finger travel (px) for touch tap 1 to count as a tap
const CLICK_SLOP = 6;            // max pointer travel (px) for mouse/trackpad click 1 to count as a click
const TAP_MAX_MS = 280;          // max duration (ms) of the first tap/click
const DOUBLE_TAP_MS = 320;       // max gap (ms) from tap 1 release to tap 2 press
const DOUBLE_TAP_DIST = 48;      // max distance (px) between touch tap 1 and tap 2
const DOUBLE_CLICK_DIST = 24;    // max distance (px) between mouse/trackpad click 1 and click 2
const ONE_FINGER_ZOOM_SPEED = 0.006;   // log-zoom per vertical pixel (down zooms in, up zooms out)
// One-finger touch (thumb) orbit & double-tap roll:
// 1. Generous starting travel scaled to the viewport's short side: on a phone
//    a thumb has far less room than a desktop mouse and the cube spans fewer
//    CSS pixels, so dragging one full short-side width slowly turns 360°
//    (half-screen = 180°, quarter-screen = 90°; ~2.3× desktop on a 390 px
//    phone, tapering to 1.4× on tablets).
// 2. Smooth velocity-based acceleration (stateless pointer acceleration): slow
//    drags stay at 1× base for fine alignment; brisk swipes ramp smoothly up
//    to TOUCH_ACCEL_MAX× base on the very first swipe, and fall back to 1× as
//    soon as the thumb slows or reverses so overshoots are easy to correct.
// 3. Crisp damped flick momentum (background spin only): lifting while moving
//    briskly lets the puzzle glide softly to rest; pausing before lift stops
//    it dead, and touching down catches it immediately (flicking again in the
//    same direction while still gliding carries part of the spin forward).
// Zoom, two fingers, mouse, and trackpad are unchanged.
const TOUCH_REF_PX = 900;              // short-side width where base scale = 1× (900 × 0.4° = 360°)
const TOUCH_BASE_MIN = 1.4;            // floor on tablets / large touchscreens (0.56°/px)
const TOUCH_BASE_MAX = 2.5;            // cap on compact phones (1.0°/px)
const TOUCH_BASE_FALLBACK = 2;         // fallback when viewport size is unavailable
const TOUCH_VEL_TAU_MS = 35;           // EMA time constant (ms) for instantaneous thumb velocity
const TOUCH_ACCEL_START = 0.22;        // px/ms (220 px/s): below this, pure 1× base precision
const TOUCH_ACCEL_FULL = 1.05;         // px/ms (1050 px/s): reaches full velocity acceleration
const TOUCH_ACCEL_MAX = 1.85;          // peak velocity multiplier on top of base travel
const TOUCH_FLICK_MIN = 0.32;          // px/ms (320 px/s): below this at lift, no momentum glide
const TOUCH_FLICK_FULL = 0.95;         // px/ms (950 px/s): reaches full flick carry-through
const TOUCH_FLICK_CARRY = 0.55;        // peak fraction of release angular speed carried into glide
const TOUCH_FLICK_GRACE_MS = 28;       // normal touchmove→touchend frame gap kept at full speed
const TOUCH_FLICK_IDLE_MS = 85;        // ms of pause before lift that fully cancels flick momentum
const TOUCH_COAST_TAU_MS = 95;         // exponential decay time constant (ms) for flick glide
const TOUCH_COAST_STOP = 0.04;         // desktop-eq px/ms (~0.27°/frame at 60 Hz) to settle to rest
const TOUCH_COAST_MAX = 4.2;           // desktop-eq px/ms cap so chained flicks stay controlled
const TOUCH_CATCH_MS = 260;            // ms window to chain a same-direction flick after catching a spin
const TOUCH_CATCH_KEEP = 0.55;         // fraction of caught glide velocity carried into a chained flick
// Continuous near-axis snap for simultaneous vertical zoom + horizontal
// screen-roll (single-finger double-tap/click & drag, two-finger tap & slide,
// double right-click & drag): moving within ±18° of X rolls only, within ±18°
// of Y zooms only, and diagonal motion (> 18°, ramping smoothly to full by 28°)
// zooms and rolls together. A travel- and time-decayed local direction vector
// smooths 120 Hz integer trackpad steps while turning crisply mid-gesture.
const ZOOM_ROLL_START_PX = 6;          // initial travel before direction is trusted
const ZOOM_ROLL_DIR_PX = 12;           // travel decay length (px) for local tangent
const ZOOM_ROLL_DIR_MS = 80;           // time decay (ms) so brief pauses reset old direction
const AXIS_LOCK_TAN = 0.325;           // tan(18°): strictly single-axis inside ±18°
const AXIS_FULL_TAN = 0.532;           // tan(28°): full simultaneous weight past ±28°
// Two-finger tap & slide zoom (with OS Smart Zoom disabled, a two-finger tap
// fires secondary button = 2): tapping with two fingers and then sliding two
// fingers (or holding on a second right-click and dragging) zooms vertically
// and rolls flat on screen horizontally. Plain tapping without dragging does not jump-zoom.
const TWO_FINGER_DOUBLE_TAP_MS = 380;
const TWO_FINGER_TAP_DRAG_MS = 450;
const TWO_FINGER_TAP_DIST = 32;
const WHEEL_ZOOM_IDLE_MS = 280;
const WHEEL_ZOOM_EXIT_MOVE_PX = 6;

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
  // Like Turntable, but locks the horizontal spin direction once when each
  // drag starts (as Blender itself does), so crossing or hovering at the top
  // never reverses direction mid-drag.
  latched: {
    name: 'Steady turntable',
    about: 'Turntable that locks its spin direction for each drag, so hovering at or crossing the top never flips mid-drag',
  },
  // Like Steady turntable during a drag, then resets the spin axis back to the
  // top of the screen once the drag ends so navigation stays predictable even
  // when the cube is shuffled and its own top is hard to tell.
  reset: {
    name: 'Steady (reset top)',
    about: 'Steady turntable that resets its spin axis back to screen top after each drag, keeping navigation predictable when shuffled',
  },
  // Across turns it about the screen's vertical, up and down about the
  // screen's horizontal, whatever way round it is.
  screen: { name: 'Screen axes', about: 'Turns about the screen\u2019s own axes, whatever way round the puzzle is' },
} as const;
export type OrbitMode = keyof typeof ORBIT_MODES;

// The ways a drag on a piece can choose which layer it turns (see
// GhostCube.turnFor).
export const PICK_MODES = {
  far: {
    name: 'Far side',
    about: 'Of the two faces sharing the row you drag along, turns the one further from the spot you pressed',
  },
  match: { name: 'Closest path', about: 'Turns the layer that would carry the spot you pressed most nearly along your drag' },
} as const;
export type PickMode = keyof typeof PICK_MODES;

// Arrow keys: the screen axis to roll about, and which way.
const ROLLS: Record<string, Vec2> = {
  ArrowLeft: [1, -1], ArrowRight: [1, 1], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

// Smoothed velocity state for a one-finger touch drag (background spin or
// double-tap roll). Vector smoothing makes acceleration collapse back to 1×
// automatically whenever the thumb slows down, pauses, or reverses mid-drag.
interface ThumbVel {
  base: number;
  vx: number;
  vy: number;
  lastAt: number;
  moveAt: number;
  gain: number;
}
const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};
const newThumbVel = (base: number, now: number): ThumbVel => (
  { base, vx: 0, vy: 0, lastAt: now, moveAt: 0, gain: 1 }
);
const sampleThumbVel = (vel: ThumbVel, dx: number, dy: number, now: number): number => {
  const rawDt = Math.max(0, now - vel.lastAt);
  vel.lastAt = now;
  if (dx || dy) vel.moveAt = now;
  const effDt = rawDt > 0 ? rawDt : 16;
  const dt = Math.max(4, Math.min(80, effDt));
  const decay = Math.exp(-Math.min(200, effDt) / TOUCH_VEL_TAU_MS);
  vel.vx = vel.vx * decay + (dx / dt) * (1 - decay);
  vel.vy = vel.vy * decay + (dy / dt) * (1 - decay);
  const speed = Math.hypot(vel.vx, vel.vy);
  vel.gain = 1 + (TOUCH_ACCEL_MAX - 1) * smoothstep(TOUCH_ACCEL_START, TOUCH_ACCEL_FULL, speed);
  return vel.gain;
};

interface ZoomTrack {
  zooming: boolean;
  rolling: boolean;
  vx: number;
  vy: number;
  travel: number;
  lastAt: number;
  // Present only for one-finger touch double-tap drag: scales horizontal roll
  // for thumb reach and smooth velocity acceleration (mouse/trackpad is null).
  rollVel: ThumbVel | null;
}
const newZoomTrack = (rollVel: ThumbVel | null = null): ZoomTrack => (
  { zooming: false, rolling: false, vx: 0, vy: 0, travel: 0, lastAt: 0, rollVel }
);
const axisWeight = (minor: number, major: number): number => {
  if (major <= 1e-6) return 1;
  const ratio = minor / major;
  if (ratio <= AXIS_LOCK_TAN) return 0;
  if (ratio >= AXIS_FULL_TAN) return 1;
  const t = (ratio - AXIS_LOCK_TAN) / (AXIS_FULL_TAN - AXIS_LOCK_TAN);
  return t * t * (3 - 2 * t);
};

// What a press grabbed and what its movement means. A press that a pinch
// takes over is 'pinched' until the pinch ends, and if its finger is still
// down after that it spins the puzzle.
// `background` marks a press that spins the puzzle, by dragging the
// background, and has yet to say so when it ends (see `spun`).
// `tap` marks a primary single-pointer press (touch or mouse/trackpad) that can
// still qualify as press 1 of a double-tap/click-and-drag zoom when lifted cleanly.
// `thumbVel` marks a one-finger touch press orbiting the background, providing
// viewport-scaled base travel, real-time velocity acceleration, and flick glide.
type Press = { start: Vec2; background?: boolean; tap?: { at: number; xy: Vec2; touch: boolean }; thumbVel?: ThumbVel } & (
  | { mode: 'orbit' | 'twist' | 'idle' | 'pinched' }
  | { mode: 'zoom'; track: ZoomTrack }
  | { mode: 'pending'; piece: number; face: number; point: Vec3 }
  | { mode: 'brokenGrab'; piece: number; moved: boolean }
);

// Whether a wheel event looks like a trackpad's (or a mouse that scrolls as
// smoothly as one) rather than a mouse wheel's. Nothing says for sure.
// Moving sideways gives it away, as a wheel only turns up and down; and the
// browsers that still give the old `wheelDeltaY` give it as exactly three
// times the delta, the other way, for smooth scrolling, and not for a wheel.
// Except for a wheel turned exactly one line or a few at a time, which comes
// as 40 pixels a line, `wheelDeltaY` 120: macOS's own wheel steps are
// fractions of a line, but a tool such as Scroll Reverser, with its step
// size set, sets each notch to whole lines. A trackpad's steps are rarely
// that, and never so first, before its fingers have got going.
// `wheelGuess` also says what gave it away, for the dev panel.
export function wheelGuess(event: WheelEvent): { trackpad: boolean; why: string } {
  if (event.deltaX) return { trackpad: true, why: 'it moved sideways' };
  if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return { trackpad: false, why: 'it came in lines or pages' };
  if (event.deltaY && event.deltaY % LINE === 0) return { trackpad: false, why: 'it came in whole lines of 40 pixels' };
  const old = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  if (old) {
    return old === -3 * event.deltaY
      ? { trackpad: true, why: 'wheelDeltaY was −3 × deltaY' }
      : { trackpad: false, why: 'wheelDeltaY was not −3 × deltaY' };
  }
  // Without it: a wheel's steps are big.
  return Math.abs(event.deltaY) < 50 ? { trackpad: true, why: 'a small step' } : { trackpad: false, why: 'a big step' };
}
const fromTrackpad = (event: WheelEvent): boolean => wheelGuess(event).trackpad;

// How a pinch stood at its last step: its scale and angle (in degrees) as
// the gesture library keeps them, the point between the two fingers, and
// (for fingers on a screen) whether it has begun to zoom and to twist.
type Pinch = { scale: number; angle: number; middle: Vec2; zooming: boolean; twisting: boolean };

export interface ControlSettings { orbitMode: OrbitMode; pickMode: PickMode }

export function attachControls(cube: GhostCube, svg: SVGSVGElement, { orbitMode = 'reset', pickMode = 'far' }: Partial<ControlSettings> = {}): ControlSettings {
  let press: Press | null = null;
  let lastTap: { at: number; xy: Vec2; touch: boolean } | null = null;
  let spinning = false;   // whether the wheel events coming now are a trackpad's
  const settings: ControlSettings = { orbitMode, pickMode };
  if (orbitMode === 'reset') cube.resetSpinUp();
  // For Steady turntable: horizontal spin direction locked at the start of
  // each trackpad drag (+1 upright, -1 upside down).
  let latchedSign: 1 | -1 = 1;
  // And its steps since the fingers last came down, and whether they have
  // left the pad since, the puzzle gliding on.
  type Step = { t: number; dx: number; dy: number; size: number };
  let trail: Step[] = [];
  let gliding = false;

  // A position on the page relative to the middle of the drawing.
  const local = ([x, y]: Vec2): Vec2 => {
    const box = svg.getBoundingClientRect();
    return [x - box.left - box.width / 2, y - box.top - box.height / 2 - cube.renderer.offsetY];
  };

  const release = () => {
    press = null;
    svg.classList.remove('grabbing', 'zooming', 'rolling');
  };

  // Tell main.ts that a drag spinning the whole puzzle (the background with
  // one finger or the mouse, two fingers on a trackpad or a screen) has
  // begun, or has ended and whether it moved it; and whether it was on a
  // trackpad (`why` then saying how its end was told: a flick off the pad, a
  // glide, or the steps stopping) or a press of the mouse or fingers.
  const spun = (type: 'spinstart' | 'spinend', moved = false, why?: 'flick' | 'glide' | 'stopped') => {
    svg.dispatchEvent(new CustomEvent(type, { detail: { moved, why, trackpad: !!why } }));
  };

  const latchTurntable = () => {
    if (settings.orbitMode === 'reset') {
      cube.resetSpinUp();
      latchedSign = 1;
      return;
    }
    const uy = mat3.apply(cube.view, cube.spinUp)[1];
    // Hold the previous sign when starting nearly dead-on at a pole (~±8.5°),
    // so pausing and resuming right on top does not flip on tiny drift.
    if (Math.abs(uy) >= 0.15) latchedSign = uy < 0 ? -1 : 1;
  };

  // A trackpad step: whether it shows the fingers coming back down (a new
  // drag) or leaving the pad (the drag ends there, though the glide goes on).
  const step = (t: number, dx: number, dy: number, notify = true): 'back' | 'flick' | 'glide' | null => {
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
        return null;
      }
      gliding = false;
      trail = [];
      if (notify) {
        latchTurntable();
        spun('spinstart');
      }
      trail.push({ t, dx, dy, size });
      return 'back';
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
      const why = flick ? 'flick' : 'glide';
      if (notify) spun('spinend', true, why);
      return why;
    }
    return null;
  };

  // Steady turntable, for a drag `dx` and `dy` pixels (`dy` down): across
  // spins the puzzle about its own top (`spinUp`, which a twist leaves
  // pointing where it was), the way latched when the drag began; up and down
  // tips it over. One finger or the mouse on the background and two fingers
  // on a screen always spin it so, and two fingers on a trackpad do by default.
  const steady = (dx: number, dy: number) => {
    if (cube.broken) {
      if (dx) cube.spinTurntable(dx * TURNTABLE_SPEED);
      if (dy && !cube.repairing) cube.orbit(0, dy * TURNTABLE_SPEED);
      return;
    }
    cube.turnAbout(cube.spinUp, latchedSign * dx * TURNTABLE_SPEED);
    cube.orbit(0, dy * TURNTABLE_SPEED);
  };

  // Two fingers moved by `dx` and `dy` pixels on a trackpad (`dy` down).
  const orbit = (dx: number, dy: number) => {
    if (cube.broken) {
      const speed = settings.orbitMode === 'screen' ? ORBIT_SPEED : TURNTABLE_SPEED;
      if (dx) cube.spinTurntable(dx * speed);
      if (dy && !cube.repairing) cube.orbit(0, dy * speed);
      return;
    }
    switch (settings.orbitMode) {
      case 'turntable': {
        const axis = cube.spinUp, upsideDown = mat3.apply(cube.view, axis)[1] < 0;
        cube.turnAbout(axis, (upsideDown ? -dx : dx) * TURNTABLE_SPEED);
        cube.orbit(0, dy * TURNTABLE_SPEED);
        break;
      }
      case 'latched':
      case 'reset':
        steady(dx, dy);
        break;
      case 'screen':
        cube.orbit(dx * ORBIT_SPEED, dy * ORBIT_SPEED);
        break;
    }
  };

  const isTouch = (event: Event): boolean =>
    event.type.startsWith('touch')
    || ('pointerType' in event && (event as PointerEvent).pointerType === 'touch');

  const syncZoomCursor = (track: ZoomTrack | null) => {
    if (!track) {
      svg.classList.remove('zooming', 'rolling');
      return;
    }
    const showZoom = track.zooming || !track.rolling;
    svg.classList.toggle('zooming', showZoom);
    svg.classList.toggle('rolling', track.rolling);
  };

  const applyZoomRoll = (track: ZoomTrack, dx: number, dy: number) => {
    const s = Math.hypot(dx, dy);
    if (!s) return;
    const now = performance.now();
    const dt = track.lastAt ? Math.max(0, now - track.lastAt) : 0;
    track.lastAt = now;
    const decay = Math.exp(-s / ZOOM_ROLL_DIR_PX - dt / ZOOM_ROLL_DIR_MS);
    track.vx = track.vx * decay + dx;
    track.vy = track.vy * decay + dy;
    track.travel += s;
    if (track.travel < ZOOM_ROLL_START_PX) return;

    const ax = Math.abs(track.vx);
    const ay = Math.abs(track.vy);
    const zoomW = cube.repairing ? (dy ? 1 : 0) : axisWeight(ay, ax);
    const rollW = cube.repairing ? 0 : axisWeight(ax, ay);
    track.zooming = zoomW > 0;
    track.rolling = rollW > 0;
    syncZoomCursor(track);
    if (zoomW > 0 && dy) cube.zoomBy(Math.exp(dy * zoomW * ONE_FINGER_ZOOM_SPEED));
    if (track.rollVel) {
      const accel = sampleThumbVel(track.rollVel, rollW > 0 ? dx * rollW : 0, 0, now);
      if (rollW > 0 && dx) cube.turnView(dx * rollW * track.rollVel.base * accel * TURNTABLE_SPEED);
    } else if (rollW > 0 && dx) {
      cube.turnView(dx * rollW * TURNTABLE_SPEED);
    }
  };

  // Starting one-finger touch travel scale from the viewport's short side:
  // ~2.3× desktop on a 390 px phone (half-screen = 180°), tapering to 1.4× on tablets.
  const touchBaseScale = (): number => {
    const box = svg.getBoundingClientRect();
    const shortSide = Math.min(box.width, box.height);
    if (shortSide <= 0) return TOUCH_BASE_FALLBACK;
    return Math.min(TOUCH_BASE_MAX, Math.max(TOUCH_BASE_MIN, TOUCH_REF_PX / shortSide));
  };

  const thumbOrbitStep = (vel: ThumbVel, dx: number, dy: number) => {
    const accel = sampleThumbVel(vel, dx, dy, performance.now());
    const scale = vel.base * accel;
    orbit(dx * scale, dy * scale);
  };

  // Damped flick momentum after a brisk one-finger touch background swipe.
  let coastRaf = 0;
  let coastVel: Vec2 | null = null;       // current glide velocity (desktop-eq px/ms)
  let coastLastAt = 0;
  let coastLastView: Mat3 | null = null;
  let coastNeedsResetUp = false;
  let caughtCoast: { vx: number; vy: number; at: number } | null = null;

  const stopCoast = (keepCatch = false) => {
    if (coastRaf) {
      cancelAnimationFrame(coastRaf);
      coastRaf = 0;
    }
    if (coastVel) {
      caughtCoast = keepCatch ? { vx: coastVel[0], vy: coastVel[1], at: performance.now() } : null;
      coastVel = null;
      coastLastView = null;
      if (coastNeedsResetUp) {
        coastNeedsResetUp = false;
        if (settings.orbitMode === 'reset') cube.resetSpinUp();
      }
    } else if (!keepCatch) {
      caughtCoast = null;
    }
  };

  const tickCoast = () => {
    coastRaf = 0;
    if (!coastVel) return;
    if (
      cube.view !== coastLastView
      || cube.celebrating
      || cube.resetting
      || cube.opening
      || (cube.busy && !cube.broken)
    ) {
      // Another animation or interaction took over the view: drop glide cleanly
      // without clobbering its spinUp axis.
      coastVel = null;
      coastLastView = null;
      coastNeedsResetUp = false;
      caughtCoast = null;
      return;
    }
    const now = performance.now();
    const dt = Math.min(48, Math.max(0, now - coastLastAt));
    coastLastAt = now;
    if (dt > 0) {
      // Exact integral of v0 * exp(-t / tau) over [0, dt] keeps total glide
      // distance identical across 60 Hz, 90 Hz, and 120 Hz screens.
      const decay = Math.exp(-dt / TOUCH_COAST_TAU_MS);
      const stepMs = TOUCH_COAST_TAU_MS * (1 - decay);
      orbit(coastVel[0] * stepMs, coastVel[1] * stepMs);
      coastLastView = cube.view;
      coastVel = [coastVel[0] * decay, coastVel[1] * decay];
    }
    if (Math.hypot(coastVel[0], coastVel[1]) < TOUCH_COAST_STOP) {
      stopCoast(false);
      return;
    }
    coastRaf = requestAnimationFrame(tickCoast);
  };

  const launchCoast = (vel: ThumbVel, dist: number, now: number): boolean => {
    const caught = caughtCoast;
    caughtCoast = null;
    if (dist < DRAG_THRESHOLD || !vel.moveAt) return false;
    const idle = Math.max(0, now - vel.moveAt);
    if (idle >= TOUCH_FLICK_IDLE_MS) return false;
    // Normal 60/120 Hz touchmove→touchend latency (<= 28 ms) keeps full release
    // speed; holding the thumb still before lifting smoothly cancels the flick.
    const idleFactor = 1 - smoothstep(TOUCH_FLICK_GRACE_MS, TOUCH_FLICK_IDLE_MS, idle);
    const fvx = vel.vx * idleFactor;
    const fvy = vel.vy * idleFactor;
    const fingerSpeed = Math.hypot(fvx, fvy);
    const carry = TOUCH_FLICK_CARRY * smoothstep(TOUCH_FLICK_MIN, TOUCH_FLICK_FULL, fingerSpeed);
    if (carry <= 1e-4) return false;
    const scale = vel.base * vel.gain * carry;
    let cvx = fvx * scale;
    let cvy = fvy * scale;
    // Flicking again in the same direction (within 60°) while the cube was
    // visibly still gliding carries part of that spin forward.
    if (caught && now - caught.at <= TOUCH_CATCH_MS) {
      const cMag = Math.hypot(caught.vx, caught.vy);
      const nMag = Math.hypot(cvx, cvy);
      if (cMag > 0 && nMag > 0 && (caught.vx * cvx + caught.vy * cvy) / (cMag * nMag) >= 0.5) {
        cvx += caught.vx * TOUCH_CATCH_KEEP;
        cvy += caught.vy * TOUCH_CATCH_KEEP;
      }
    }
    const speed = Math.hypot(cvx, cvy);
    if (speed < TOUCH_COAST_STOP) return false;
    if (speed > TOUCH_COAST_MAX) {
      const k = TOUCH_COAST_MAX / speed;
      cvx *= k;
      cvy *= k;
    }
    coastVel = [cvx, cvy];
    coastLastAt = now;
    coastLastView = cube.view;
    coastNeedsResetUp = settings.orbitMode === 'reset';
    coastRaf = requestAnimationFrame(tickCoast);
    return true;
  };

  // Trackpad two-finger tap & slide zoom/roll (when OS Smart Zoom is off, a
  // two-finger tap sends secondary button = 2). Tap followed by a two-finger
  // slide (wheel), or double right-click & hold drag, zooms vertically and
  // rolls flat on screen horizontally.
  let rightPress: { id: number; at: number; start: Vec2; last: Vec2; double: boolean; dragged: boolean; track: ZoomTrack } | null = null;
  let lastRightTap: { at: number; xy: Vec2 } | null = null;
  let wheelZoom: 'off' | 'active' | 'tail' = 'off';
  let wheelZoomTrack: ZoomTrack | null = null;
  let wheelZoomIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let wheelZoomOrigin: Vec2 | null = null;

  const endWheelZoom = () => {
    if (wheelZoomIdleTimer !== null) {
      clearTimeout(wheelZoomIdleTimer);
      wheelZoomIdleTimer = null;
    }
    if (wheelZoom !== 'off') {
      wheelZoom = 'off';
      wheelZoomTrack = null;
      wheelZoomOrigin = null;
      trail = [];
      gliding = false;
      if (press?.mode !== 'zoom' && !rightPress?.dragged) syncZoomCursor(null);
    }
  };

  const bumpWheelZoomIdle = () => {
    if (wheelZoomIdleTimer !== null) clearTimeout(wheelZoomIdleTimer);
    wheelZoomIdleTimer = setTimeout(endWheelZoom, WHEEL_ZOOM_IDLE_MS);
  };

  const clearTwoFingerZoomState = () => {
    rightPress = null;
    lastRightTap = null;
    endWheelZoom();
  };

  // Suppress the native context menu on the puzzle canvas so two-finger taps
  // (secondary click when Smart Zoom is off) drive tap & slide zoom without
  // popping up a menu. Shift+right-click still opens the browser context menu.
  svg.addEventListener('contextmenu', (event) => {
    if (event.shiftKey) return;
    event.preventDefault();
  });

  // Any press anywhere stops a touch flick glide immediately (preserving the
  // caught spin briefly only if it is a touch landing back on the puzzle).
  window.addEventListener('pointerdown', (event) => {
    if (!coastVel) return;
    const onSvg = event.target instanceof Node && svg.contains(event.target);
    stopCoast(onSvg && event.pointerType === 'touch');
  }, { capture: true });

  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== SECONDARY_BUTTON || event.pointerType === 'touch' || event.shiftKey) return;
    event.preventDefault();
    stopCoast(false);
    lastTap = null;
    endWheelZoom();
    if (spinning) {
      if (settings.orbitMode === 'reset') cube.resetSpinUp();
      if (!gliding) spun('spinend', true, 'stopped');
      spinning = false;
      gliding = false;
      trail = [];
    }
    if (cube.skipOpening()) { lastRightTap = null; rightPress = null; return; }
    if (cube.celebrating || cube.resetting) { lastRightTap = null; rightPress = null; return; }
    const now = performance.now();
    const xy: Vec2 = [event.clientX, event.clientY];
    const isDouble = !!(
      lastRightTap
      && now - lastRightTap.at <= TWO_FINGER_DOUBLE_TAP_MS
      && Math.hypot(xy[0] - lastRightTap.xy[0], xy[1] - lastRightTap.xy[1]) <= TWO_FINGER_TAP_DIST
    );
    rightPress = { id: event.pointerId, at: now, start: xy, last: xy, double: isDouble, dragged: false, track: newZoomTrack() };
  });

  window.addEventListener('pointermove', (event) => {
    if (wheelZoom !== 'off' && wheelZoomOrigin
      && Math.hypot(event.clientX - wheelZoomOrigin[0], event.clientY - wheelZoomOrigin[1]) > WHEEL_ZOOM_EXIT_MOVE_PX) {
      endWheelZoom();
    }
    if (!rightPress || event.pointerId !== rightPress.id) return;
    if (!rightPress.double) return;
    const dx = event.clientX - rightPress.last[0];
    const dy = event.clientY - rightPress.last[1];
    rightPress.last = [event.clientX, event.clientY];
    if (!rightPress.dragged
      && Math.hypot(event.clientX - rightPress.start[0], event.clientY - rightPress.start[1]) > CLICK_SLOP) {
      rightPress.dragged = true;
      lastRightTap = null;
    }
    if (rightPress.dragged) applyZoomRoll(rightPress.track, dx, dy);
  });

  const finishRightPress = (event: PointerEvent) => {
    if (!rightPress || event.pointerId !== rightPress.id) return;
    const rp = rightPress;
    rightPress = null;
    if (press?.mode !== 'zoom' && wheelZoom !== 'active') syncZoomCursor(null);
    if (event.type === 'pointercancel' || rp.dragged) { lastRightTap = null; return; }
    const dist = Math.hypot(event.clientX - rp.start[0], event.clientY - rp.start[1]);
    const now = performance.now();
    if (dist <= CLICK_SLOP && now - rp.at <= TAP_MAX_MS) {
      lastRightTap = { at: now, xy: [event.clientX, event.clientY] };
    } else {
      lastRightTap = null;
    }
  };
  window.addEventListener('pointerup', finishRightPress);
  window.addEventListener('pointercancel', finishRightPress);

  // Touches go through touch events, not pointer events: the renderer moves
  // polygons about in the drawing to keep them in painting order, and a
  // pointer captured by a polygon that moves is let go of, which would end a
  // pinch part way.
  new Gesture(svg, {
    onDrag: ({ first, last, xy, movement, delta, pinching, canceled, event }) => {
      if (first) {
        // A mouse press would otherwise start selecting the page's text,
        // which the drag then carries across the controls it passes over.
        if (event.type === 'pointerdown') event.preventDefault();
        lastRightTap = null;
        endWheelZoom();
        const now = performance.now();
        const touch = isTouch(event);
        const multiTouch = typeof TouchEvent !== 'undefined' && event instanceof TouchEvent && event.touches.length > 1;
        const wheelButton = 'button' in event && event.button === WHEEL_BUTTON;
        const caughtSpin = !!coastVel || !!(caughtCoast && now - caughtCoast.at <= 32);
        stopCoast(touch && !multiTouch && !wheelButton);
        if (cube.skipOpening()) { lastTap = null; caughtCoast = null; return; }   // a press during the opening only ends it
        if (cube.celebrating || cube.resetting) { lastTap = null; caughtCoast = null; return; }   // a celebration or reset plays uninterrupted
        const at = local(xy);
        const maxDist = touch ? DOUBLE_TAP_DIST : DOUBLE_CLICK_DIST;
        if (!multiTouch && !wheelButton && lastTap && lastTap.touch === touch
          && now - lastTap.at <= DOUBLE_TAP_MS
          && Math.hypot(xy[0] - lastTap.xy[0], xy[1] - lastTap.xy[1]) <= maxDist) {
          // Second press of a double-tap or double-click-and-drag: hold and slide
          // vertically to zoom, horizontally to roll flat on the screen.
          if (event.cancelable) event.preventDefault();
          lastTap = null;
          caughtCoast = null;
          const track = newZoomTrack(touch ? newThumbVel(touchBaseScale(), now) : null);
          press = { start: at, mode: 'zoom', track };
          syncZoomCursor(track);
          return;
        }
        if (multiTouch || wheelButton) lastTap = null;
        // A tap that catches a gliding spin is a brake, not tap 1 of a double-tap
        // zoom/roll, so swiping again right after braking still orbits cleanly.
        const tap = !multiTouch && !wheelButton && !caughtSpin ? { at: now, xy: [xy[0], xy[1]] as Vec2, touch } : undefined;
        // Pressed with the wheel, a piece spins the puzzle as the background does.
        const target = event.target instanceof Element && !wheelButton ? event.target.closest<SVGElement>('[data-p]') : null;
        if (target && cube.broken && !cube.repairing) {
          const piece = Number(target.dataset.p);
          if (cube.beginBrokenGrab(piece, at)) {
            caughtCoast = null;
            press = { start: at, mode: 'brokenGrab', piece, moved: false, tap };
            svg.classList.add('grabbing');
            return;
          }
        }
        const thumbVel = touch && !multiTouch && !wheelButton ? newThumbVel(touchBaseScale(), now) : undefined;
        press = { start: at, mode: 'orbit', background: true, tap, thumbVel };
        latchTurntable();
        spun('spinstart');
        if (target && !cube.busy) {
          caughtCoast = null;
          const piece = Number(target.dataset.p);
          const face = Number(target.dataset.f);
          const point = cube.renderer.hitPoint(piece, face, at[0], at[1]);
          press = { ...press, mode: 'pending', piece, face, point, thumbVel: undefined };
        }
        svg.classList.add('grabbing');
        return;
      }
      if (!press) return;
      if (last) {
        const dist = Math.hypot(...movement);
        if (press.mode === 'twist') cube.endDrag();
        else if (press.mode === 'brokenGrab') cube.endBrokenGrab();
        const now = performance.now();
        const coasted = !canceled && press.mode === 'orbit' && !!press.thumbVel
          && launchCoast(press.thumbVel, dist, now);
        if (!coasted) caughtCoast = null;
        if (press.background && press.mode === 'orbit') {
          if (!coasted && settings.orbitMode === 'reset') cube.resetSpinUp();
          spun('spinend', dist > DRAG_THRESHOLD);
        }
        const slop = press.tap?.touch ? TAP_SLOP : CLICK_SLOP;
        if (press.tap && !canceled && press.mode !== 'twist' && press.mode !== 'pinched' && press.mode !== 'zoom'
          && !(press.mode === 'brokenGrab' && press.moved)
          && dist <= slop && now - press.tap.at <= TAP_MAX_MS) {
          lastTap = { at: now, xy: [xy[0], xy[1]], touch: press.tap.touch };
        } else {
          lastTap = null;
        }
        release();
        return;
      }
      if (pinching || press.mode === 'pinched') return;
      if (press.mode === 'zoom') {
        applyZoomRoll(press.track, delta[0], delta[1]);
      } else if (press.mode === 'brokenGrab') {
        if (!cube.broken || cube.repairing) {
          cube.endBrokenGrab();
          press = { start: press.start, mode: 'idle' };
        } else if (press.moved || Math.hypot(...movement) > 4) {
          press.moved = true;
          cube.moveBrokenGrab(local(xy));
        }
      } else if (press.mode === 'pending') {
        if (Math.hypot(...movement) > DRAG_THRESHOLD) {
          press = { start: press.start, mode: cube.beginDrag(press.piece, press.point, movement, settings.pickMode, press.face) ? 'twist' : 'idle' };
        }
      } else if (press.mode === 'twist') {
        if (cube.broken) press = { start: press.start, mode: 'idle' };
        else cube.moveDrag(movement);
      } else if (press.mode === 'orbit') {
        if (press.thumbVel) thumbOrbitStep(press.thumbVel, delta[0], delta[1]);
        else orbit(delta[0], delta[1]);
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
        stopCoast(false);
        lastTap = null;
        lastRightTap = null;
        endWheelZoom();
        if (cube.celebrating || cube.resetting) return undefined;
        if (type !== 'wheel') {
          if (press?.mode === 'twist') cube.endDrag();
          else if (press?.mode === 'brokenGrab') cube.endBrokenGrab();
          if (press) press = { start: press.start, mode: 'pinched' };
          else spun('spinstart');
          latchTurntable();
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
        orbit(middle[0] - was.middle[0], middle[1] - was.middle[1]);
      }
      // The finger left down, if it is the first one, spins the puzzle from
      // where it is now, and the drag ends when that one lifts too.
      if (last && type !== 'wheel') {
        if (press?.mode === 'pinched') {
          press = {
            start: press.start,
            mode: 'orbit',
            background: true,
            thumbVel: fingers ? newThumbVel(touchBaseScale(), performance.now()) : undefined,
          };
          latchTurntable();
        } else {
          if (settings.orbitMode === 'reset') cube.resetSpinUp();
          spun('spinend', true);
        }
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
      }
      if (last) {
        // The steps stopped: the fingers lifted still, or the glide ran out.
        if (spinning) {
          if (settings.orbitMode === 'reset') cube.resetSpinUp();
          if (!gliding) spun('spinend', true, 'stopped');
        }
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        lastRightTap = null;
        endWheelZoom();
        return;
      }
      event.preventDefault();
      stopCoast(false);
      lastTap = null;
      if (cube.skipOpening()) { lastRightTap = null; endWheelZoom(); return; }
      const inverted = (event as WheelEvent & { webkitDirectionInvertedFromDevice?: boolean }).webkitDirectionInvertedFromDevice ?? true;
      const fingers = inverted ? -1 : 1;
      const [dx, dy] = [fingers * event.deltaX, fingers * event.deltaY];

      // Two-finger tap followed immediately by a two-finger slide: zoom continuously
      // instead of orbiting (down zooms in, up zooms out, matching mobile double-tap-drag).
      if (wheelZoom === 'off' && !spinning && lastRightTap && fromTrackpad(event)) {
        const now = performance.now();
        const fresh = now - lastRightTap.at <= TWO_FINGER_TAP_DRAG_MS
          && Math.hypot(event.clientX - lastRightTap.xy[0], event.clientY - lastRightTap.xy[1]) <= TWO_FINGER_TAP_DIST;
        lastRightTap = null;
        if (fresh && !cube.celebrating && !cube.resetting) {
          wheelZoom = 'active';
          wheelZoomTrack = newZoomTrack();
          wheelZoomOrigin = [event.clientX, event.clientY];
          trail = [];
          gliding = false;
          syncZoomCursor(wheelZoomTrack);
        }
      } else if (lastRightTap) {
        lastRightTap = null;
      }

      if (wheelZoom !== 'off') {
        bumpWheelZoomIdle();
        const transition = step(event.timeStamp, event.deltaX, event.deltaY, false);
        if (wheelZoom === 'active' && wheelZoomTrack) {
          if (transition === 'flick' || transition === 'glide') {
            wheelZoom = 'tail';
            syncZoomCursor(null);
            return;
          }
          applyZoomRoll(wheelZoomTrack, dx, dy);
          return;
        }
        // In 'tail': swallow post-flick inertia so it neither overshoots zoom nor
        // accidentally orbits. Fingers touching back down start a fresh orbit.
        if (transition !== 'back') return;
        endWheelZoom();
      }

      if (!spinning && fromTrackpad(event)) {
        spinning = true;
        trail = [];
        gliding = false;
        latchTurntable();
        spun('spinstart');
      }
      if (spinning) {
        step(event.timeStamp, event.deltaX, event.deltaY);
        // With Shift held they turn it on the screen instead, as turning two
        // fingers on a phone does: right or down clockwise, left or up
        // anticlockwise. (Some browsers hand a scroll with Shift held on as
        // sideways, which turns it the same way.)
        if (event.shiftKey) cube.turnView((dx + dy) * TURNTABLE_SPEED);
        else orbit(dx, dy);
      } else cube.zoomBy(Math.exp(-event.deltaY * 0.0012));
    },
  }, {
    eventOptions: { passive: false },
    drag: { pointer: { touch: true, capture: false, keys: false, buttons: [1, WHEEL_BUTTONS] } },
    pinch: { pointer: { touch: true }, modifierKey: ['ctrlKey', 'metaKey'], scaleBounds: { min: 1e-3, max: 1e3 } },
  });

  // Clear transient gesture state if the tab loses focus mid-drag or mid-glide.
  const clearTransient = () => {
    if (press?.mode === 'twist') cube.endDrag();
    else if (press?.mode === 'brokenGrab') cube.endBrokenGrab();
    if (press?.background && press.mode === 'orbit' && settings.orbitMode === 'reset') cube.resetSpinUp();
    if (press) release();
    if (spinning && settings.orbitMode === 'reset') cube.resetSpinUp();
    clearTwoFingerZoomState();
    stopCoast(false);
    lastTap = null;
    spinning = false;
    gliding = false;
    trail = [];
  };
  window.addEventListener('blur', clearTransient);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') clearTransient();
  });

  // Elsewhere than a Mac, pressing the wheel begins the browser's own scrolling.
  svg.addEventListener('mousedown', (event) => {
    if (event.button === WHEEL_BUTTON) event.preventDefault();
  });

  window.addEventListener('keydown', (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const pathTarget = path[0] ?? event.target;
    const activeTarget = pathTarget instanceof Element ? pathTarget : (event.target instanceof Element ? event.target : null);
    if (path.some((n) => n instanceof Element && n.id === 'cube-html-sticker')) return;
    if (activeTarget && activeTarget.closest('input, textarea, select, dialog, .color-popover, [contenteditable]')) return;
    if (
      document.documentElement.dataset.shaderFocused === 'true'
      || document.documentElement.dataset.htmlStickerFocused === 'true'
      || document.documentElement.dataset.liveTabFocused === 'true'
    ) return;
    const { key } = event;
    if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'z') {
      event.preventDefault();
      stopCoast(false);
      if (!cube.broken && (cube.busy || !cube.puzzle.isSolved())) cube.undo();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // A key during the opening only ends it; a celebration or reset plays uninterrupted.
    const typed = key.length === 1 || key in ROLLS || key === 'Escape' || key === 'Enter';
    if (typed && cube.skipOpening()) {
      event.preventDefault();
      return;
    }
    if (cube.celebrating || cube.resetting) return;
    if (key in ROLLS) {
      event.preventDefault();
      stopCoast(false);
      cube.roll(...ROLLS[key]);
      return;
    }
    if (cube.broken) return;
    if (/^[rludfbmes]$/i.test(key)) {
      stopCoast(false);
      cube.twist(key.toUpperCase() + (event.shiftKey ? "'" : ''));
    } else if (/^[xyz]$/i.test(key)) {
      stopCoast(false);
      cube.twist(key.toLowerCase() + (event.shiftKey ? "'" : ''));
    } else if (key.toLowerCase() === 'g') {
      stopCoast(false);
      cube.shift();
    }
  });

  return settings;
}
