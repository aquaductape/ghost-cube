// The cube you play with: puzzle state + renderer + a queue of animated
// twists. Structured after Cuber (the engine behind iamthecu.be): moves are
// queued in notation, played one at a time, and kept in a history for undo.
//
// Every twist is described the same way, whether typed or dragged:
//   { axis, signs: [bottom, top], viewSign, angle }
// The outer layers turn by signs[i] · angle about the mechanism axis and the
// whole puzzle turns by viewSign · angle. A face turn moves one outer layer; a
// middle-slice turn moves both outer layers backwards and the view forwards.

import { AXES, DEG, QUARTER, ease, clamp, mat3 } from './math.js';
import { Puzzle } from './puzzle.js';
import { Renderer } from './renderer.js';

const rotX = (a) => mat3.rotation(AXES[0], a);
const rotY = (a) => mat3.rotation(AXES[1], a);
const THREE_QUARTER = mat3.mul(rotX(31 * DEG), rotY(-34 * DEG));
const PERMUTATIONS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const MOVE = /([RLUDFBMESxyz])(2|'|’)?/g;

export class GhostCube extends EventTarget {
  constructor(svg) {
    super();
    this.puzzle = new Puzzle();
    this.renderer = new Renderer(svg, this.puzzle);
    this.views = {
      cube: THREE_QUARTER,                                                  // shell square to you
      mechanism: mat3.mul(THREE_QUARTER, mat3.transpose(this.puzzle.frame)), // turning axes square to you
    };
    this.view = this.views.cube;
    this.explode = 0;
    this.speed = 260;        // milliseconds per quarter turn
    this.queue = [];
    this.history = [];
    this.active = null;       // the twist being dragged or animated
    this.motion = null;      // its animation, if any
    this.viewMotion = null;
    this.dragging = false;
    this.dirty = true;
    this.wasSolved = true;

    new ResizeObserver(() => { this.renderer.resize(); this.dirty = true; }).observe(svg);
    const frame = (now) => { this.#tick(now); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  }

  get busy() { return !!(this.active || this.queue.length); }
  get moveCount() { return this.history.filter((item) => item.signs.some(Boolean)).length; }
  #emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // ───── Public API ─────

  // cube.twist("R U R' U'")   Letters are relative to how the puzzle is
  // facing you when each move starts; x y z turn the whole thing.
  twist(notation, { fast = false } = {}) {
    for (const [, letter, suffix] of notation.matchAll(MOVE)) {
      this.queue.push({ letter, turns: suffix === '2' ? 2 : suffix ? -1 : 1, fast });
    }
    return this;
  }

  // Slide the outer layers between aligned (everything turns) and the ghost
  // offset (the only position in which the puzzle can be a cube).
  shift() {
    this.queue.push({ shift: true });
    return this;
  }

  shuffle(count = 24) {
    const faces = 'RLUDFB';
    let last = -1;
    const moves = Array.from({ length: count }, () => {
      let face;
      do { face = Math.floor(Math.random() * 6); } while (face === last);
      last = face;
      return faces[face] + ['', "'", '2'][Math.floor(Math.random() * 3)];
    });
    return this.twist(moves.join(' '), { fast: true });
  }

  // Undo waits its turn in the queue like any other move, so it reverses
  // whatever was played last by the time it runs.
  undo() {
    this.queue.push({ undoLast: 1 });
    return this;
  }

  // Play the whole history backwards.
  rewind() {
    this.queue.push({ undoLast: Infinity });
    return this;
  }

  reset() {
    this.queue = [];
    this.history = [];
    this.active = this.motion = null;
    this.puzzle.reset();
    this.wasSolved = true;
    this.setView('cube');
    this.#changed();
  }

  setView(name, duration = 700) {
    const { axis, angle } = mat3.axisAngle(mat3.mul(this.views[name], mat3.transpose(this.view)));
    this.viewMotion = { from: this.view, axis, angle, start: performance.now(), duration };
  }

  orbit(dx, dy) {
    this.viewMotion = null;
    this.view = mat3.orthonormalize(mat3.mul(mat3.mul(rotX(dy), rotY(dx)), this.view));
    this.dirty = true;
  }

  // Quarter turn of the whole view about a screen axis (arrow keys).
  roll(axis, quarters) {
    const from = this.viewMotion ? this.#viewAt(1) : this.view;
    this.viewMotion = { from, axis: AXES[axis], angle: quarters * QUARTER, start: performance.now(), duration: 350 };
  }

  setTheme(name) { this.renderer.theme = name; this.dirty = true; }
  setExplode(amount) { this.explode = clamp(amount, 0, 1.5); this.dirty = true; }
  zoomBy(factor) { this.renderer.setZoom(this.renderer.zoom * factor); this.dirty = true; }

  // ───── Dragging a layer ─────

  // `piece` and `point` come from the renderer's hit test; `drag` is the
  // pointer's travel so far in pixels. Returns false if nothing can turn.
  beginDrag(piece, point, drag) {
    if (this.busy) return false;
    const travel = Math.hypot(...drag);
    const options = [0, 1, 2].map((axis) => {
      const speed = this.renderer.screenVelocity(point, axis);
      const size = Math.hypot(...speed);
      return { axis, speed, size, match: size ? Math.abs(drag[0] * speed[0] + drag[1] * speed[1]) / (size * travel) : 0 };
    });
    const reach = Math.max(...options.map((o) => o.size)) * 0.2;
    const usable = options.filter((o) => o.size > reach).sort((a, b) => b.match - a.match);
    let pick = usable[0];
    if (!this.puzzle.canTurn(pick.axis)) {
      // The layers are offset, so only the Y axis is free. Take it if the
      // drag plausibly meant that, otherwise say why nothing moved.
      pick = usable.find((o) => o.axis === 1 && o.match > 0.5);
      if (!pick) { this.#emit('blocked'); return false; }
    }
    const layer = this.puzzle.pieces[piece].pos[pick.axis];
    this.active = {
      axis: pick.axis,
      signs: layer ? [layer < 0 ? 1 : 0, layer > 0 ? 1 : 0] : [-1, -1],
      viewSign: layer ? 0 : 1,
      angle: 0,
      perPixel: pick.speed.map((v) => v / (pick.size * pick.size)),
    };
    this.dragging = true;
    this.moveDrag(drag);
    return true;
  }

  moveDrag(drag) {
    const { perPixel } = this.active;
    this.active.angle = drag[0] * perPixel[0] + drag[1] * perPixel[1];
    this.dirty = true;
  }

  endDrag() {
    if (!this.dragging) return;
    this.dragging = false;
    const { axis, signs, angle } = this.active;
    const to = this.puzzle.nearestRest(axis, signs, angle);
    const duration = clamp(Math.abs(to - angle) / QUARTER * 300, 80, 300);
    this.motion = { from: angle, to, start: performance.now(), duration, easing: ease.out, record: Math.abs(to) > 1e-6 };
  }

  // ───── Internals ─────

  // Which mechanism axes currently read as right, up and front on screen.
  #facing() {
    const m = mat3.mul(this.view, this.puzzle.frame);   // columns: mechanism axes in view space
    const score = (p) => Math.abs(m[p[0]]) + Math.abs(m[3 + p[1]]) + Math.abs(m[6 + p[2]]);
    const best = PERMUTATIONS.reduce((a, b) => (score(b) > score(a) ? b : a));
    const face = (row) => ({ axis: best[row], sign: Math.sign(m[row * 3 + best[row]]) || 1 });
    return { R: face(0), U: face(1), F: face(2) };
  }

  // Turn a notation letter into a twist, using the current view.
  #resolve({ letter, turns }) {
    const facing = this.#facing();
    const angle = turns * QUARTER;
    const outer = (face, side) => {   // side: +1 for the named face, -1 for its opposite
      const sign = face.sign * side;
      return { axis: face.axis, signs: [sign < 0 ? 1 : 0, sign > 0 ? 1 : 0], viewSign: 0, angle: -sign * angle };
    };
    const slice = (face, direction) => ({ axis: face.axis, signs: [-1, -1], viewSign: 1, angle: direction * face.sign * angle });
    const whole = (face) => ({ axis: face.axis, signs: [0, 0], viewSign: 1, angle: -face.sign * angle });
    switch (letter) {
      case 'R': return outer(facing.R, 1);
      case 'L': return outer(facing.R, -1);
      case 'U': return outer(facing.U, 1);
      case 'D': return outer(facing.U, -1);
      case 'F': return outer(facing.F, 1);
      case 'B': return outer(facing.F, -1);
      case 'M': return slice(facing.R, 1);    // follows L
      case 'E': return slice(facing.U, 1);    // follows D
      case 'S': return slice(facing.F, -1);   // follows F
      case 'x': return whole(facing.R);
      case 'y': return whole(facing.U);
      default: return whole(facing.F);
    }
  }

  // The twist that brings offset layers back into line (or, from aligned,
  // puts both at the ghost offset). Seen on screen as the middle turning.
  #shiftTwist() {
    const [bottom, top] = this.puzzle.offset;
    const g = this.puzzle.ghost;
    if (bottom === top) return { axis: 1, signs: [-1, -1], viewSign: 1, angle: bottom ? g : -g, shift: true };
    return { axis: 1, signs: [-bottom, -top], viewSign: 0, angle: g, shift: true };
  }

  #next(now) {
    let item = this.queue.shift();
    if (item.undoLast) {
      const last = this.history.pop();
      if (!last) return this.#changed();
      const rewinding = item.undoLast > 1;
      if (rewinding) this.queue.unshift(item);
      item = { ...last, angle: -last.angle, undo: true, fast: rewinding };
    } else if (item.letter) {
      item = { ...this.#resolve(item), fast: item.fast };
    } else if (item.shift) {
      item = this.#shiftTwist();
    }
    if (item.signs.some(Boolean) && !this.puzzle.canTurn(item.axis)) {
      // Asked for a turn the offset layers block: line them up first.
      this.queue.unshift(item);
      item = { ...this.#shiftTwist(), fast: item.fast };
    }
    const quarters = Math.max(0.5, Math.abs(item.angle) / QUARTER);
    this.active = { ...item, target: item.angle, angle: 0 };
    this.motion = {
      from: 0, to: item.angle, start: now, easing: ease.inOut, record: !item.undo,
      duration: (item.fast ? 0.42 : 1) * this.speed * quarters ** 0.7,
    };
  }

  #finish() {
    const { axis, signs, viewSign, angle, shift } = this.active;
    this.puzzle.commit(axis, signs.map((s) => s * angle));
    if (viewSign) this.view = this.#turned(this.view, axis, viewSign * angle);
    if (this.motion.record) this.history.push({ axis, signs, viewSign, angle, shift });
    this.active = this.motion = null;
    this.#changed();
  }

  #changed() {
    this.dirty = true;
    const solved = this.puzzle.isSolved();
    if (!this.queue.length) {
      if (solved && !this.wasSolved) this.#emit('solved');
      this.wasSolved = solved;
    }
    this.#emit('change', { solved });
  }

  // `view` after the whole puzzle turns about one of its own axes.
  #turned(view, axis, angle) {
    const { frame } = this.puzzle;
    const turn = mat3.mul(mat3.mul(frame, mat3.rotation(AXES[axis], angle)), mat3.transpose(frame));
    return mat3.orthonormalize(mat3.mul(view, turn));
  }

  #viewAt(t) {
    const { from, axis, angle } = this.viewMotion;
    return mat3.mul(mat3.rotation(axis, angle * ease.inOut(t)), from);
  }

  #tick(now) {
    if (this.viewMotion) {
      const t = clamp((now - this.viewMotion.start) / this.viewMotion.duration, 0, 1);
      this.view = mat3.orthonormalize(this.#viewAt(t));
      if (t >= 1) this.viewMotion = null;
      this.dirty = true;
    }
    if (!this.active && this.queue.length) this.#next(now);
    if (this.motion) {
      const { from, to, start, duration, easing } = this.motion;
      const t = clamp((now - start) / duration, 0, 1);
      this.active.angle = t >= 1 ? to : from + (to - from) * easing(t);
      this.dirty = true;
      if (t >= 1) this.#finish();
    }
    // Nothing to draw yet if the page is hidden or not laid out (no size).
    if (!this.dirty || !this.renderer.focal) return;
    this.dirty = false;

    const tw = this.active;
    const axis = tw ? tw.axis : 1;
    this.renderer.render({
      axis,
      angles: [-1, 0, 1].map((layer) =>
        this.puzzle.baseAngle(axis, layer) + (tw && layer ? tw.signs[layer < 0 ? 0 : 1] * tw.angle : 0)),
      view: tw?.viewSign ? this.#turned(this.view, axis, tw.viewSign * tw.angle) : this.view,
      explode: this.explode,
    });
  }
}
