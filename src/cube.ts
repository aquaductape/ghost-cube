// The cube you play with: puzzle state + renderer + a queue of animated
// twists. Structured after Cuber (the engine behind iamthecu.be): moves are
// queued in notation, played one at a time, and kept in a history for undo.
//
// Every twist is described the same way, whether typed or dragged: the outer
// layers turn by signs[i] · angle about the mechanism axis and the whole
// puzzle turns by viewSign · angle. A face turn moves one outer layer; a
// middle-slice turn moves both outer layers backwards and the view forwards.

import { AXES, DEG, QUARTER, ease, clamp, mat3 } from './math';
import type { Easing, Mat3, Vec2, Vec3 } from './math';
import { Puzzle } from './puzzle';
import type { Pair, Piece } from './puzzle';
import { Renderer } from './renderer';
import type { ThemeName } from './renderer';
import { BURST, BURST_SECONDS, KICK, KICK_AXIS, OPENING_SECONDS, SNAP, burstAt, kickAt, openingAt } from './opening';
import { CubeletView, SliceView, inspectCube } from './console';
import type { InspectMode } from './console';
import type { Facing, FacingFrame } from './console';

export interface Twist {
  axis: number;       // the mechanism axis the layers turn about: 0, 1 or 2
  signs: Pair;        // how the [bottom, top] layers turn, as multiples of `angle`
  viewSign: number;   // how the whole puzzle turns, as a multiple of `angle`
  angle: number;      // radians
}

// Something waiting its turn to be played. A `scramble` move is part of a
// shuffle rather than one of the player's own.
type Queued =
  | { kind: 'move'; letter: string; turns: number; fast: boolean; scramble: boolean }   // notation, read against the view when played
  | { kind: 'twist'; twist: Twist; fast: boolean; scramble: boolean }
  | { kind: 'shift' }
  | { kind: 'undo'; count: number }   // Infinity rewinds everything
  | { kind: 'fresh' };                // a shuffle starts here: the move count restarts

// The twist being dragged or animated; `perPixel` maps a drag to an angle.
interface Active extends Twist {
  perPixel?: Vec2;
}

interface Motion {
  from: number;
  to: number;
  start: number;
  duration: number;
  easing: Easing;
  record: Twist[] | null;   // the list to add the finished twist to, if any
  flair: boolean;           // the pieces part as it turns, and clack shut as it lands
}

interface ViewMotion {
  from: Mat3;
  axis: Vec3;
  angle: number;
  start: number;
  duration: number;
  easing: Easing;
}

// A number on its way from one value to another.
interface Tween {
  from: number;
  to: number;
  start: number;
  duration: number;
}

const tweened = ({ from, to, start, duration }: Tween, now: number): number =>
  from + (to - from) * ease.inOut(clamp(duration ? (now - start) / duration : 1, 0, 1));

// How one piece is shown: how far out from the middle it stands, and how solid it is.
export interface Look {
  spread?: number;
  opacity?: number;
}

export type ViewName = 'cube' | 'mechanism';

const rotX = (a: number): Mat3 => mat3.rotation(AXES[0], a);
const rotY = (a: number): Mat3 => mat3.rotation(AXES[1], a);
const THREE_QUARTER = mat3.mul(rotX(31 * DEG), rotY(-34 * DEG));
// The shell's +Y face carries the printed marks. Tip it forward a quarter
// turn so that it is the front face, with the marks reading the right way up.
const MARKS_IN_FRONT = mat3.mul(THREE_QUARTER, rotX(90 * DEG));
const PERMUTATIONS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const MOVE = /([RLUDFBMESrludfbmesXYZxyz])(2|'|’)?/g;

// Events: 'change' (detail: { solved }), 'solved' and 'blocked'; and around the
// opening, 'opening' as it begins and 'opened' when it is over (detail:
// { finished }, false if it was cut short).
export class GhostCube extends EventTarget {
  readonly puzzle = new Puzzle();
  readonly renderer: Renderer;
  readonly views: Record<ViewName, Mat3>;
  view: Mat3;
  explode = 0;
  speed = 260;   // milliseconds per quarter turn
  // For showing off, as the story does. With `flair`, a turn is a whip: drawn
  // back before it goes and carried past before it settles, the pieces
  // parting to let it through and clacking shut after. With `lively`, the
  // puzzle is never quite still: it sways a little, and breathes.
  flair = false;
  lively = false;
  // The player's own moves since the last shuffle. Undo works through these.
  readonly history: Twist[] = [];

  // Cuber-style slice accessors for console inspection and scripting:
  //   cube.inspect()   cube.front.inspect()   cube.front.northEast.inspect()
  readonly front = new SliceView(this, 'front');
  readonly up = new SliceView(this, 'up');
  readonly right = new SliceView(this, 'right');
  readonly down = new SliceView(this, 'down');
  readonly left = new SliceView(this, 'left');
  readonly back = new SliceView(this, 'back');
  readonly standing = new SliceView(this, 'standing');
  readonly middle = new SliceView(this, 'middle');
  readonly equator = new SliceView(this, 'equator');

  // Everything played before that, shuffles included. Only rewinding goes back this far.
  readonly #earlier: Twist[] = [];
  #queue: Queued[] = [];
  #active: Active | null = null;
  #motion: Motion | null = null;
  #viewMotion: ViewMotion | null = null;
  #dragging = false;
  #dirty = true;
  #wasSolved = true;
  // The opening, while it plays: when it began, which is not known until
  // there is a frame to draw it in, and whether its ghosts have been sent out.
  #opening: { start: number | null; ghosted: boolean } | null = null;
  // Pieces shown other than as they are, one entry a piece, while any are; and a burst in progress.
  #looks: { spread: Tween; opacity: Tween }[] | null = null;
  #bursting: { start: number; strength: number; ghosted: boolean } | null = null;
  #zooming: Tween | null = null;

  // `opening` plays the puzzle's entrance before anything else. It is left
  // out for anyone who has asked their system for less motion.
  constructor(svg: SVGSVGElement, { opening = !window.matchMedia('(prefers-reduced-motion: reduce)').matches } = {}) {
    super();
    if (opening) this.#opening = { start: null, ghosted: false };
    this.renderer = new Renderer(svg, this.puzzle);
    this.views = {
      cube: MARKS_IN_FRONT,                                                                      // shell square to you
      mechanism: mat3.mul(THREE_QUARTER, mat3.mul(rotX(90 * DEG), mat3.transpose(this.puzzle.frame))),  // canonical Front (+Y) square to you
    };
    this.view = this.views.cube;

    new ResizeObserver(() => { this.renderer.resize(); this.#dirty = true; }).observe(svg);
    const frame = (now: number) => { this.#tick(now); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  }

  get busy(): boolean { return !!(this.#opening || this.#active || this.#queue.length); }
  get opening(): boolean { return !!this.#opening; }
  get moveCount(): number { return this.history.filter((twist) => twist.signs.some(Boolean)).length; }
  get canRewind(): boolean { return this.history.length + this.#earlier.length > 0; }
  get cubelets(): CubeletView[] {
    return this.puzzle.pieces.map((p) => new CubeletView(this, p)).sort((a, b) => a.id - b.id);
  }
  get corners(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'corner'); }
  get edges(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'edge'); }
  get centers(): CubeletView[] { return this.cubelets.filter((c) => c.type === 'center'); }
  #emit(type: string, detail?: unknown): void { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // ───── Public API ─────

  // Print the puzzle's state to the console: as text, or with 'svg' as drawings.
  inspect(mode?: InspectMode): void { inspectCube(this, mode); }

  // cube.twist("R U R' U'") or Cuber lowercase anticlockwise: cube.twist('rdRD'.multiply(6))
  // Letters are relative to how the puzzle is facing you when each move starts;
  // x y z turn the whole thing.
  twist(notation: string, { fast = false } = {}): this {
    return this.#enqueue(notation, fast, false);
  }

  twistSlice(axis: number, layer: -1 | 0 | 1, turns = 1, { fast = false } = {}): this {
    const twist: Twist = {
      axis,
      signs: layer ? [layer < 0 ? 1 : 0, layer > 0 ? 1 : 0] : [-1, -1],
      viewSign: layer ? 0 : 1,
      angle: turns * QUARTER,
    };
    this.#queue.push({ kind: 'twist', twist, fast, scramble: false });
    return this;
  }

  #enqueue(notation: string, fast: boolean, scramble: boolean): this {
    for (const [, raw, suffix] of notation.matchAll(MOVE)) {
      const whole = /^[xyz]$/i.test(raw);
      const letter = whole ? raw.toLowerCase() : raw.toUpperCase();
      const reverse = !whole && raw !== letter;
      const base = suffix === '2' ? 2 : suffix ? -1 : 1;
      const turns = base === 2 ? 2 : reverse ? -base : base;
      this.#queue.push({ kind: 'move', letter, turns, fast, scramble });
    }
    return this;
  }

  // Slide the outer layers between aligned (everything turns) and the ghost
  // offset (the only position in which the puzzle can be a cube).
  shift(): this {
    this.#queue.push({ kind: 'shift' });
    return this;
  }

  // Scramble with random face turns. This starts a fresh attempt: the move
  // count restarts at zero and undo cannot reach back into the shuffle.
  shuffle(count = 24): this {
    const faces = 'RLUDFB';
    let last = -1;
    const moves = Array.from({ length: count }, () => {
      let face;
      do { face = Math.floor(Math.random() * 6); } while (face === last);
      last = face;
      return faces[face] + ['', "'", '2'][Math.floor(Math.random() * 3)];
    });
    this.#queue.push({ kind: 'fresh' });
    return this.#enqueue(moves.join(' '), true, true);
  }

  // Undo waits its turn in the queue like any other move, so it reverses
  // whichever of your moves was played last by the time it runs.
  undo(): this {
    this.#queue.push({ kind: 'undo', count: 1 });
    return this;
  }

  // Play everything backwards: your moves, then any shuffle before them.
  rewind(): this {
    this.#queue.push({ kind: 'undo', count: Infinity });
    return this;
  }

  // Play the opening again, whatever is going on now.
  playOpening(): this {
    // An opening already under way is simply replaced: it does not end, so
    // nothing is told that it has.
    this.#opening = null;
    // Said before anything is touched, so that whoever is staging the puzzle
    // (the story, say) can let go of it while there is still no opening for
    // their tidying up to cut short.
    this.#emit('opening');
    this.reset();
    this.#looks = null;
    this.#bursting = null;
    this.#viewMotion = null;
    this.view = this.views.cube;
    this.#opening = { start: null, ghosted: false };
    return this;
  }

  // Cut the opening short, straight to the puzzle at rest. Says whether there was one to cut.
  skipOpening(): boolean {
    return this.#endOpening(false);
  }

  #endOpening(finished: boolean): boolean {
    if (!this.#opening) return false;
    this.#opening = null;
    this.#dirty = true;
    this.#emit('opened', { finished });
    return true;
  }

  // ───── Staging, for telling the puzzle's story ─────

  // Show pieces other than as they are: each as `look` has it, anything left
  // out going back to normal (as far apart as the explode setting, and
  // solid). They ease there over `duration` milliseconds.
  stage(look: (piece: Piece) => Look, duration = 600): void {
    const now = performance.now();
    const current = this.#looksAt(now);
    this.#looks = this.puzzle.pieces.map((piece, p) => {
      const { spread = this.explode, opacity = 1 } = look(piece);
      return {
        spread: { from: current?.[p].spread ?? this.explode, to: spread, start: now, duration },
        opacity: { from: current?.[p].opacity ?? 1, to: opacity, start: now, duration },
      };
    });
    this.#dirty = true;
  }

  // Turn the whole view about one of the screen's axes, by any angle.
  spin(axis: Vec3, angle: number, duration: number, easing: Easing = ease.inOut): void {
    const from = this.#viewMotion ? this.#viewAt(this.#viewMotion, 1) : this.view;
    this.#viewMotion = { from, axis, angle, start: performance.now(), duration, easing };
  }

  // A burst: the puzzle winds up, every piece is thrown out from the middle,
  // as far as `strength` on the explode setting, and they clack back together.
  // Ghosts of the pieces go out from it as they leave. See `burstAt`.
  burst(strength = BURST): void {
    this.#bursting = { start: performance.now(), strength, ghosted: false };
  }

  #looksAt(now: number): { spread: number; tumble: null; opacity: number }[] | null {
    return this.#looks && this.#looks.map(({ spread, opacity }) =>
      ({ spread: tweened(spread, now), tumble: null, opacity: tweened(opacity, now) }));
  }

  reset(): void {
    this.skipOpening();
    this.#queue = [];
    this.history.length = 0;
    this.#earlier.length = 0;
    this.#active = this.#motion = null;
    this.puzzle.reset();
    this.#wasSolved = true;
    this.setView('cube');
    this.#changed();
  }

  setView(name: ViewName, duration = 700): void {
    const { axis, angle } = mat3.axisAngle(mat3.mul(this.views[name], mat3.transpose(this.view)));
    this.#viewMotion = { from: this.view, axis, angle, start: performance.now(), duration, easing: ease.inOut };
  }

  orbit(dx: number, dy: number): void {
    this.#viewMotion = null;
    this.view = mat3.orthonormalize(mat3.mul(mat3.mul(rotX(dy), rotY(dx)), this.view));
    this.#dirty = true;
  }

  // Quarter turn of the whole view about a screen axis (arrow keys).
  roll(axis: number, quarters: number): void {
    const from = this.#viewMotion ? this.#viewAt(this.#viewMotion, 1) : this.view;
    this.#viewMotion = { from, axis: AXES[axis], angle: quarters * QUARTER, start: performance.now(), duration: 350, easing: ease.inOut };
  }

  setTheme(name: ThemeName): void { this.renderer.setTheme(name); this.#dirty = true; }
  setExplode(amount: number): void { this.explode = clamp(amount, 0, 1.5); this.#dirty = true; }
  zoomBy(factor: number): void {
    this.#zooming = null;
    this.renderer.setZoom(this.renderer.zoom * factor);
    this.#dirty = true;
  }
  // Ease to a zoom, rather than jump to it.
  zoomTo(zoom: number, duration = 600): void {
    this.#zooming = { from: this.renderer.zoom, to: zoom, start: performance.now(), duration };
  }

  // ───── Dragging a layer ─────

  // `piece` and `point` come from the renderer's hit test; `drag` is the
  // pointer's travel so far in pixels. Returns false if nothing can turn.
  beginDrag(piece: number, point: Vec3, drag: Vec2): boolean {
    if (this.busy) return false;
    const travel = Math.hypot(...drag);
    const options = [0, 1, 2].map((axis) => {
      const speed = this.renderer.screenVelocity(point, axis);
      const size = Math.hypot(...speed);
      return { axis, speed, size, match: size ? Math.abs(drag[0] * speed[0] + drag[1] * speed[1]) / (size * travel) : 0 };
    });
    const reach = Math.max(...options.map((o) => o.size)) * 0.2;
    const usable = options.filter((o) => o.size > reach).sort((a, b) => b.match - a.match);
    let pick = usable.at(0);
    if (pick && !this.puzzle.canTurn(pick.axis)) {
      // The layers are offset, so only the Y axis is free. Take it if the
      // drag plausibly meant that, otherwise say why nothing moved.
      pick = usable.find((o) => o.axis === 1 && o.match > 0.5);
      if (!pick) this.#emit('blocked');
    }
    if (!pick) return false;

    const { axis, speed, size } = pick;
    const layer = this.puzzle.pieces[piece].pos[axis];
    this.#active = {
      axis,
      signs: layer ? [layer < 0 ? 1 : 0, layer > 0 ? 1 : 0] : [-1, -1],
      viewSign: layer ? 0 : 1,
      angle: 0,
      perPixel: [speed[0] / (size * size), speed[1] / (size * size)],
    };
    this.#dragging = true;
    this.moveDrag(drag);
    return true;
  }

  moveDrag(drag: Vec2): void {
    const perPixel = this.#active?.perPixel;
    if (!this.#active || !perPixel) return;
    this.#active.angle = drag[0] * perPixel[0] + drag[1] * perPixel[1];
    this.#dirty = true;
  }

  endDrag(): void {
    if (!this.#dragging || !this.#active) return;
    this.#dragging = false;
    const { axis, signs, angle } = this.#active;
    const to = this.puzzle.nearestRest(axis, signs, angle);
    const duration = clamp(Math.abs(to - angle) / QUARTER * 300, 80, 300);
    const record = Math.abs(to) > 1e-6 ? this.history : null;
    this.#motion = { from: angle, to, start: performance.now(), duration, easing: ease.out, record, flair: false };
  }

  // ───── Internals ─────

  // Which mechanism axes currently read as right, up and front on screen.
  // While the view is gliding somewhere, that is how they will read when it
  // gets there: a letter pressed part-way is not read against a view that is
  // only passing through.
  facing(): FacingFrame {
    const view = this.#viewMotion ? this.#viewAt(this.#viewMotion, 1) : this.view;
    const m = mat3.mul(view, this.puzzle.frame);   // columns: mechanism axes in view space
    const score = (p: number[]) => Math.abs(m[p[0]]) + Math.abs(m[3 + p[1]]) + Math.abs(m[6 + p[2]]);
    const best = PERMUTATIONS.reduce((a, b) => (score(b) > score(a) ? b : a));
    const face = (row: number): Facing => ({ axis: best[row], sign: Math.sign(m[row * 3 + best[row]]) || 1 });
    return { R: face(0), U: face(1), F: face(2) };
  }

  // Turn a notation letter into a twist, using the current view.
  #resolve(letter: string, turns: number): Twist {
    const facing = this.facing();
    const angle = turns * QUARTER;
    const outer = (face: Facing, side: number): Twist => {   // side: +1 for the named face, -1 for its opposite
      const sign = face.sign * side;
      return { axis: face.axis, signs: [sign < 0 ? 1 : 0, sign > 0 ? 1 : 0], viewSign: 0, angle: -sign * angle };
    };
    const slice = (face: Facing, direction: number): Twist =>
      ({ axis: face.axis, signs: [-1, -1], viewSign: 1, angle: direction * face.sign * angle });
    const whole = (face: Facing): Twist =>
      ({ axis: face.axis, signs: [0, 0], viewSign: 1, angle: -face.sign * angle });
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
  #shiftTwist(): Twist {
    const [bottom, top] = this.puzzle.offset;
    const g = this.puzzle.ghost;
    if (bottom === top) return { axis: 1, signs: [-1, -1], viewSign: 1, angle: bottom ? g : -g };
    return { axis: 1, signs: [-bottom, -top], viewSign: 0, angle: g };
  }

  // Start playing the next thing in the queue.
  #next(now: number): void {
    const item = this.#queue.shift();
    if (!item) return;
    let twist: Twist, fast = false, scramble = false, undo = false;
    switch (item.kind) {
      case 'fresh':
        this.#earlier.push(...this.history.splice(0));
        this.#changed();
        return;
      case 'undo': {
        fast = item.count > 1;   // rewinding
        const last = this.history.pop() ?? (fast ? this.#earlier.pop() : undefined);
        if (!last) { this.#changed(); return; }
        if (fast) this.#queue.unshift(item);   // ...so keep going
        twist = { ...last, angle: -last.angle };
        undo = true;
        break;
      }
      case 'move':
        twist = this.#resolve(item.letter, item.turns);
        ({ fast, scramble } = item);
        break;
      case 'twist':
        ({ twist, fast, scramble } = item);
        break;
      case 'shift':
        twist = this.#shiftTwist();
        break;
    }
    if (!undo && twist.signs.some(Boolean) && !this.puzzle.canTurn(twist.axis)) {
      // Asked for a turn the offset layers block: line them up first. Lining
      // up turns the view, and with it which face reads as which, so a move
      // given as a letter waits as the letter, to be read against the puzzle
      // as it faces you once it is lined up. Otherwise the same letter twice
      // would turn one face before lining up and another after.
      this.#queue.unshift(item.kind === 'move' ? item : { kind: 'twist', twist, fast, scramble });
      twist = this.#shiftTwist();
    }
    const quarters = Math.max(0.5, Math.abs(twist.angle) / QUARTER);
    this.#active = { ...twist, angle: 0 };
    this.#motion = {
      from: 0, to: twist.angle, start: now, easing: this.flair ? ease.whip : ease.inOut,
      record: undo ? null : scramble ? this.#earlier : this.history,
      duration: (fast ? 0.42 : 1) * this.speed * quarters ** 0.7,
      flair: this.flair,
    };
  }

  #finish(active: Active, record: Twist[] | null): void {
    const { axis, signs, viewSign, angle } = active;
    this.puzzle.commit(axis, [signs[0] * angle, signs[1] * angle]);
    if (viewSign) {
      this.view = this.#turned(this.view, axis, viewSign * angle);
      // A glide of the view that is under way carries the turn along with it.
      if (this.#viewMotion) this.#viewMotion.from = this.#turned(this.#viewMotion.from, axis, viewSign * angle);
    }
    record?.push({ axis, signs, viewSign, angle });
    this.#active = this.#motion = null;
    this.#changed();
  }

  #changed(): void {
    this.#dirty = true;
    const solved = this.puzzle.isSolved();
    if (!this.#queue.length) {
      if (solved && !this.#wasSolved) this.#emit('solved');
      this.#wasSolved = solved;
    }
    this.#emit('change', { solved });
  }

  // `view` after the whole puzzle turns about one of its own axes.
  #turned(view: Mat3, axis: number, angle: number): Mat3 {
    const { frame } = this.puzzle;
    const turn = mat3.mul(mat3.mul(frame, mat3.rotation(AXES[axis], angle)), mat3.transpose(frame));
    return mat3.orthonormalize(mat3.mul(view, turn));
  }

  #viewAt({ from, axis, angle, easing }: ViewMotion, t: number): Mat3 {
    return mat3.mul(mat3.rotation(axis, angle * easing(t)), from);
  }

  // Draw the opening as it stands at `now`, and end it when its time is up.
  // Returns false once there is no opening left to draw.
  #playOpening(now: number): boolean {
    const opening = this.#opening;
    if (!opening) return false;
    if (!this.renderer.focal) return true;   // nothing to draw in yet, so the clock has not started
    opening.start ??= now;
    const seconds = (now - opening.start) / 1000;
    if (seconds >= OPENING_SECONDS) {
      this.#endOpening(true);
      return false;
    }
    const { view, angles, staged, offset, shadow, snapped } = openingAt(seconds, this.puzzle, this.views.cube);
    this.renderer.render({ view, axis: 1, angles, explode: 0, staged, offset, shadow });
    // As the layers lock and the pieces go, their ghosts go out ahead of them.
    if (snapped && !opening.ghosted) {
      opening.ghosted = true;
      this.renderer.ghosts();
    }
    return true;
  }

  #tick(now: number): void {
    // The zoom eases whatever else is going on, the opening included: a
    // story cut short by a new opening hands the zoom back while that plays.
    if (this.#zooming) {
      this.renderer.setZoom(tweened(this.#zooming, now));
      if (now >= this.#zooming.start + this.#zooming.duration) this.#zooming = null;
      this.#dirty = true;
    }
    // Until the opening is over nothing else moves: what is queued waits.
    if (this.#playOpening(now)) return;
    if (this.#viewMotion) {
      const t = clamp((now - this.#viewMotion.start) / this.#viewMotion.duration, 0, 1);
      this.view = mat3.orthonormalize(this.#viewAt(this.#viewMotion, t));
      if (t >= 1) this.#viewMotion = null;
      this.#dirty = true;
    }
    if (!this.#active && this.#queue.length) this.#next(now);
    // How far the pieces part for a turn made with flair: most half-way round.
    let parted = 0;
    if (this.#motion && this.#active) {
      const { from, to, start, duration, easing, record, flair } = this.#motion;
      const t = clamp((now - start) / duration, 0, 1);
      this.#active.angle = t >= 1 ? to : from + (to - from) * easing(t);
      this.#dirty = true;
      if (flair) parted = 0.11 * Math.sin(Math.PI * t) ** 2;
      if (t >= 1) {
        this.#finish(this.#active, record);
        // Landed: the pieces clack shut. A small burst, taken up from where its pieces go.
        if (flair && !this.#bursting) this.#bursting = { start: now - SNAP * 1000, strength: 0.07, ghosted: true };
      }
    }
    // Pieces being staged, a burst, and a puzzle that is lively all move on their own, frame by frame.
    let staged = this.#looksAt(now);
    if (staged && this.#looks) {
      this.#dirty = true;
      const settled = this.#looks.every(({ spread, opacity }) =>
        now >= spread.start + spread.duration && now >= opacity.start + opacity.duration);
      // Once everything is back to normal there is nothing left to stage.
      if (settled && this.#looks.every(({ spread, opacity }) => spread.to === this.explode && opacity.to === 1)) this.#looks = null;
    }
    let turned: Mat3 | null = null;   // a turn of the whole picture, on top of the view
    let ghosts = false;
    const burst = this.#bursting;
    const seconds = burst ? (now - burst.start) / 1000 : 0;
    if (burst && seconds >= BURST_SECONDS) this.#bursting = null;
    // Breathing: a lively puzzle's pieces part by a hair and close again, slowly.
    const breath = this.lively ? 0.012 * (1 + Math.sin(now / 520)) : 0;
    if (burst || parted || breath) {
      // All of these are added to wherever the pieces are, staged or not.
      const from = staged;
      staged = this.puzzle.pieces.map((piece, p) => ({
        spread: (from?.[p].spread ?? this.explode) + parted + breath + (burst ? burst.strength * burstAt(seconds, piece) : 0),
        tumble: null,
        opacity: from?.[p].opacity ?? 1,
      }));
      this.#dirty = true;
    }
    if (burst) {
      // The whole puzzle is knocked round by a burst, as far as the burst is strong.
      turned = mat3.rotation(KICK_AXIS, KICK * kickAt(seconds) * (burst.strength / BURST));
      if (seconds >= SNAP && !burst.ghosted) {
        burst.ghosted = true;
        ghosts = true;
      }
    }
    if (this.lively) {
      // Swaying: a degree or two about the screen's axes, each in its own time.
      const sway = mat3.mul(mat3.rotation(AXES[1], 2.1 * DEG * Math.sin(now / 760)), mat3.rotation(AXES[0], 1.2 * DEG * Math.sin(now / 1130 + 1)));
      turned = turned ? mat3.mul(turned, sway) : sway;
      this.#dirty = true;
    }

    // Nothing to draw yet if the page is hidden or not laid out (no size).
    if (!this.#dirty || !this.renderer.focal) return;
    this.#dirty = false;

    const tw = this.#active;
    // The layers are drawn split along the axis of whatever is turning them.
    // A turn of the whole puzzle turns none: the layers stay as they rest,
    // split along Y, which is where an offset shows, and only the view moves.
    const turning = tw?.signs.some(Boolean) ? tw : null;
    const axis = turning ? turning.axis : 1;
    const view = tw?.viewSign ? this.#turned(this.view, tw.axis, tw.viewSign * tw.angle) : this.view;
    this.renderer.render({
      axis,
      angles: [-1, 0, 1].map((layer) =>
        this.puzzle.baseAngle(axis, layer) + (turning && layer ? turning.signs[layer < 0 ? 0 : 1] * turning.angle : 0)),
      view: turned ? mat3.mul(turned, view) : view,
      explode: this.explode,
      staged: staged ?? undefined,
    });
    // Ghosts of the pieces go out as a burst throws them, drawn from where they have just been put.
    if (ghosts) this.renderer.ghosts();
  }
}
