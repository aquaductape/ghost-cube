// Settings for trying things out, shown in the top left only while the site
// is served by `npm run dev`. main.ts loads this only then, so the built site
// leaves it out entirely.

import '../styles/dev.css';
import { ORBIT_MODES, PICK_MODES, wheelGuess } from './controls';
import type { ControlSettings } from './controls';
import type { GhostCube } from './cube';
import { add, mat3, scale, sub } from './math';
import type { Vec3 } from './math';
import { TEX_INSTANCE_MODES } from './renderer';

const ORBIT_KEY = 'ghost-cube-dev-orbit';
const PICK_KEY = 'ghost-cube-dev-pick';
const TEX_KEY = 'ghost-cube-dev-tex';
const AXES_KEY = 'ghost-cube-dev-axes';
const PAINT_KEY = 'ghost-cube-dev-paint';
const WHEEL_ID = 'ghost-cube-dev-wheel';
// The Scroll wheel section, kept for when a scroll needs looking into: set
// this to show it, and its log, again.
const SHOW_WHEEL = false;
const WHEEL_GAP = 250;     // ms without a step that ends a scroll, for the readout
const WHEEL_KEEP = 3000;   // steps kept for copying
const AXIS_REACH = 2.7;   // cubies from the centre each way, the puzzle being 1.5
// On a phone, or a window as narrow as one, the sections start closed.
const SMALL = '(pointer: coarse), (max-width: 600px)';

export function devPanel(settings: ControlSettings, cube: GhostCube): void {
  const panel = document.createElement('div');
  panel.className = 'dev-panel';
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Developer settings');

  // A part of the panel that folds away: its name, always shown, which opens
  // and closes the rest.
  const startOpen = !matchMedia(SMALL).matches;
  const section = (name: string, id: string, ...body: HTMLElement[]): HTMLDetailsElement => {
    const details = document.createElement('details');
    details.className = 'dev-section';
    details.open = startOpen;
    const head = document.createElement('summary');
    head.className = 'dev-head';
    const label = document.createElement('span');
    label.id = `${id}-label`;
    label.textContent = name;
    head.append(label);
    details.append(head, ...body);
    return details;
  };

  // One setting: the ways it can be set as a row of choices, and under them
  // what the way chosen does. It starts on the choice last made here, if
  // there is one.
  const picker = <K extends string>(
    id: string, key: string, modes: Readonly<Record<K, { name: string; about: string }>>,
    chosen: () => K, choose: (mode: K) => void,
  ): HTMLElement[] => {
    try {
      const kept = localStorage.getItem(key);
      if (kept && kept in modes) choose(kept as K);
    } catch { /* not remembered */ }

    const choices = document.createElement('div');
    choices.className = 'dev-choices';
    choices.setAttribute('role', 'radiogroup');
    choices.setAttribute('aria-labelledby', `${id}-label`);

    const about = document.createElement('p');
    about.className = 'dev-about';

    const buttons = (Object.keys(modes) as K[]).map((mode) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.dataset.mode = mode;
      button.textContent = modes[mode].name;
      button.title = modes[mode].about;
      button.addEventListener('click', () => {
        choose(mode);
        try { localStorage.setItem(key, mode); } catch { /* not remembered, but still applied */ }
        show();
      });
      return button;
    });
    choices.append(...buttons);

    const show = () => {
      for (const button of buttons) button.setAttribute('aria-checked', String(button.dataset.mode === chosen()));
      about.textContent = modes[chosen()].about;
    };
    show();
    return [choices, about];
  };

  // A setting that is on or off, remembered here.
  const checkbox = (text: string, key: string, about: string, changed: () => void): [HTMLLabelElement, HTMLInputElement] => {
    const toggle = document.createElement('label');
    toggle.className = 'dev-toggle';
    toggle.title = about;
    const box = document.createElement('input');
    box.type = 'checkbox';
    toggle.append(box, ` ${text}`);
    try { box.checked = localStorage.getItem(key) === 'on'; } catch { /* not remembered */ }
    box.addEventListener('change', () => {
      try { localStorage.setItem(key, box.checked ? 'on' : 'off'); } catch { /* not remembered */ }
      changed();
    });
    return [toggle, box];
  };

  // Show axes: lines through the puzzle for the two it turns about under the
  // orbit chosen here, spin (fingers across) and tip (fingers up and down).
  const [axesToggle, axesBox] = checkbox('Show axes', AXES_KEY,
    'Lines through the puzzle for the two axes a trackpad drag turns it about', () => drawAxes());
  // Show painted areas: with Far side, which part of each piece turns which face.
  const [paintToggle, paintBox] = checkbox('Show painted areas', PAINT_KEY,
    'With Far side: point at or hold a centre to paint the parts of its layer that turn it; '
    + 'while dragging, the part of the piece that chose the turn, and the centre of the layer turning',
    () => paint());

  const orbit = section('Trackpad orbit', ORBIT_KEY,
    ...picker(ORBIT_KEY, ORBIT_KEY, ORBIT_MODES, () => settings.orbitMode, (mode) => { settings.orbitMode = mode; }),
    axesToggle);
  const tag = document.createElement('span');
  tag.className = 'dev-tag';
  tag.textContent = 'Dev';
  orbit.querySelector('summary')!.prepend(tag);
  const pick = section('Selecting cubie', PICK_KEY,
    ...picker(PICK_KEY, PICK_KEY, PICK_MODES, () => settings.pickMode, (mode) => { settings.pickMode = mode; paint(); }),
    paintToggle);
  const tex = section('SVG textures', TEX_KEY,
    ...picker(TEX_KEY, TEX_KEY, TEX_INSTANCE_MODES, () => cube.renderer.texInstanceMode, (mode) => {
      cube.renderer.texInstanceMode = mode;
    }));

  // Scroll wheel: what the last scroll was taken for, a trackpad or a mouse
  // wheel, and why; and every step since Clear, to copy and send.
  const seen = document.createElement('p');
  seen.className = 'dev-about';
  seen.textContent = 'Scroll over the puzzle to see what it is taken for.';
  const actions = document.createElement('div');
  actions.className = 'dev-choices';
  const copy = document.createElement('button');
  copy.type = 'button';
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.textContent = 'Clear';
  actions.append(copy, clear);
  const wheel = section('Scroll wheel', WHEEL_ID, seen, actions);

  const labLink = document.createElement('a');
  labLink.className = 'dev-link';
  labLink.href = './dev-gradients.html';
  labLink.textContent = 'CSS → SVG Gradient Lab →';

  panel.append(orbit, pick, tex, ...(SHOW_WHEEL ? [wheel] : []), labLink);
  document.body.append(panel);

  const NS = 'http://www.w3.org/2000/svg';
  const overlay = document.createElementNS(NS, 'svg');
  overlay.classList.add('dev-axes');
  overlay.setAttribute('aria-hidden', 'true');
  const axis = (name: string) => {
    const g = document.createElementNS(NS, 'g');
    g.classList.add(`dev-axis-${name}`);
    // The half pointing away from the eye dashed, behind the puzzle.
    const back = document.createElementNS(NS, 'line');
    back.classList.add('back');
    const line = document.createElementNS(NS, 'line');
    const tip = document.createElementNS(NS, 'circle');
    tip.setAttribute('r', '4');
    const label = document.createElementNS(NS, 'text');
    label.textContent = name;
    g.append(back, line, tip, label);
    overlay.append(g);
    const put = (el: SVGLineElement, [x1, y1]: number[], [x2, y2]: number[]) => {
      el.setAttribute('x1', String(x1)); el.setAttribute('y1', String(y1));
      el.setAttribute('x2', String(x2)); el.setAttribute('y2', String(y2));
    };
    // Through the centre along `dir` (in view space), its + end marked.
    return (dir: Vec3) => {
      const [x0, y0] = cube.renderer.project([0, 0, 0]);
      const [x1, y1] = cube.renderer.project(scale(dir, -AXIS_REACH));
      const [x2, y2] = cube.renderer.project(scale(dir, AXIS_REACH));
      const plusNear = dir[2] >= 0;
      put(line, [x0, y0], plusNear ? [x2, y2] : [x1, y1]);
      put(back, [x0, y0], plusNear ? [x1, y1] : [x2, y2]);
      back.classList.toggle('back', Math.abs(dir[2]) > 0.05);   // lying across the screen, neither half is behind
      tip.setAttribute('cx', String(x2)); tip.setAttribute('cy', String(y2));
      label.setAttribute('x', String(x2 + 8)); label.setAttribute('y', String(y2 - 8));
    };
  };
  const spin = axis('spin');
  const tipOver = axis('tip');
  document.body.append(overlay);

  let frame = 0;
  function drawAxes(): void {
    cancelAnimationFrame(frame);
    overlay.style.display = axesBox.checked ? '' : 'none';
    if (!axesBox.checked) return;
    const { width, height } = overlay.getBoundingClientRect();
    overlay.setAttribute('viewBox', `${-width / 2} ${-height / 2} ${width} ${height}`);
    // Turntables spin about the puzzle's own top; Screen axes about the screen's vertical.
    spin(settings.orbitMode === 'screen' ? [0, 1, 0] : mat3.apply(cube.view, cube.spinUp));
    tipOver([1, 0, 0]);
    frame = requestAnimationFrame(drawAxes);
  }
  drawAxes();

  // ───── Painted areas ─────
  //
  // Drawn into each piece's own group, last, so that the pieces in front
  // hide them as they hide the piece, and on the face itself, where a press
  // is read, so that their edges are where the rule changes its mind.

  const svg = document.querySelector<SVGSVGElement>('svg#cube');
  const pieces = cube.puzzle.pieces;

  // The part of a convex polygon where an affine function is at least zero.
  const clip = (poly: readonly Vec3[], f: (v: Vec3) => number): Vec3[] => {
    const out: Vec3[] = [];
    poly.forEach((a, i) => {
      const b = poly[(i + 1) % poly.length];
      const fa = f(a), fb = f(b);
      if (fa >= 0) out.push(a);
      if ((fa >= 0) !== (fb >= 0)) out.push(add(a, scale(sub(b, a), fa / (fa - fb))));
    });
    return out.length >= 3 ? out : [];
  };

  // The parts of a polygon on piece `p` (in its own coordinates) that lie as
  // far out along the grid's axis `o` as along `t`, or further, as the piece
  // sits now: where Far side, between the faces across `o` and `t`, turns
  // the one across `t`. Each sign of the two is a straight cut of its own.
  const further = (p: number, poly: readonly Vec3[], o: number, t: number): Vec3[][] => {
    const { rot } = pieces[p];
    const at = (axis: number) => (v: Vec3) => mat3.apply(rot, v)[axis];
    const along = at(o), across = at(t);
    const parts: Vec3[][] = [];
    for (const so of [1, -1]) for (const st of [1, -1]) {
      const part = clip(clip(clip(poly, (v) => so * along(v)), (v) => st * across(v)), (v) => so * along(v) - st * across(v));
      if (part.length) parts.push(part);
    }
    return parts;
  };

  // What to paint this frame: for each piece, polygons of two strengths.
  type Kind = 'owner' | 'owned';
  const marks = new Map<number, Record<Kind, string[]>>();
  const mark = (p: number, kind: Kind, region: (verts: readonly Vec3[]) => Vec3[][]) => {
    const mine = marks.get(p) ?? { owner: [], owned: [] };
    marks.set(p, mine);
    pieces[p].faces.forEach((face, f) => {
      for (const part of region(face.verts)) {
        const points = cube.renderer.onFace(p, f, part);
        if (points) mine[kind].push(text(points));
      }
    });
  };
  const text = (points: readonly (readonly number[])[]) => points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const whole = (verts: readonly Vec3[]) => [[...verts]];
  const isCentre = (p: number) => pieces[p].type === 'center';
  // The axis a centre sits out along, and which way.
  const outAlong = (p: number) => {
    const axis = pieces[p].pos.findIndex((v) => v !== 0);
    return { axis, side: pieces[p].pos[axis] };
  };

  // The centre pointed at with nothing pressed, and the one held down.
  let pointed: number | null = null, held: number | null = null;
  const centreUnder = (event: Event): number | null => {
    const target = event.target instanceof Element ? event.target.closest<SVGElement>('[data-p]') : null;
    const p = target ? Number(target.dataset.p) : -1;
    return p >= 0 && isCentre(p) ? p : null;
  };
  svg?.addEventListener('pointermove', (event) => { if (event.pointerType !== 'touch' && !event.buttons) pointed = centreUnder(event); });
  svg?.addEventListener('pointerleave', () => { pointed = null; });
  svg?.addEventListener('pointerdown', (event) => { held = event.button === 0 ? centreUnder(event) : null; });
  window.addEventListener('pointerup', () => { held = null; });
  window.addEventListener('pointercancel', () => { held = null; });

  const layers = new Map<number, { g: SVGGElement; written: string }>();
  let paintFrame = 0;
  function paint(): void {
    cancelAnimationFrame(paintFrame);
    marks.clear();
    if (paintBox.checked) {
      const grab = cube.grab;
      if (grab) {
        // Dragging: the part of the piece that, along this row, chose this
        // layer (Far side only), and the centre of the layer, or the four
        // centres a middle layer carries.
        const { piece, axis, row } = grab;
        if (settings.pickMode === 'far' && row !== null && row !== axis) {
          mark(piece, 'owned', (verts) => further(piece, verts, 3 - row - axis, axis));
        }
        const layer = pieces[piece].pos[axis];
        pieces.forEach((other, p) => {
          if (isCentre(p) && other.pos[axis] === layer) mark(p, 'owner', whole);
        });
      } else {
        // A centre pointed at or held: every part of its layer that a drag
        // along one row or the other turns it by.
        const centre = held ?? pointed;
        if (centre !== null && settings.pickMode === 'far') {
          const { axis, side } = outAlong(centre);
          mark(centre, 'owner', whole);
          pieces.forEach((other, p) => {
            if (p === centre || other.pos[axis] !== side) return;
            mark(p, 'owned', (verts) => [0, 1, 2].filter((o) => o !== axis).flatMap((o) => further(p, verts, o, axis)));
          });
        }
      }
      paintFrame = requestAnimationFrame(paint);
    }
    // Write what changed, keeping each piece's paint the last thing in it.
    for (const p of new Set([...layers.keys(), ...marks.keys()])) {
      const mine = marks.get(p);
      const html = mine ? (['owned', 'owner'] as const).map((kind) =>
        mine[kind].length ? `<g class="${kind}">${mine[kind].map((points) => `<polygon points="${points}"/>`).join('')}</g>` : '').join('') : '';
      let layer = layers.get(p);
      if (!layer) {
        if (!html) continue;
        const g = document.createElementNS(NS, 'g');
        g.classList.add('dev-paint');
        layers.set(p, layer = { g, written: '' });
      }
      const group = cube.renderer.pieceGroup(p);
      if (group.lastChild !== layer.g) group.append(layer.g);
      if (layer.written !== html) layer.g.innerHTML = layer.written = html;
    }
  }
  paint();
  // ───── Scroll wheel ─────

  if (!SHOW_WHEEL) return;
  type Step = { t: number; dx: number; dy: number; mode: number; wx?: number; wy?: number; keys?: string; trackpad: boolean };
  let log: Step[] = [];
  let run: Step[] = [];
  let wheelWhy = '', padWhy = '';   // what the scroll's first step, and its first like a trackpad's, gave away
  const showCount = () => { copy.textContent = `Copy log (${log.length} steps)`; };
  showCount();
  svg?.addEventListener('wheel', (event) => {
    const old = event as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
    const keys = [event.ctrlKey && 'ctrl', event.metaKey && 'cmd', event.shiftKey && 'shift', event.altKey && 'alt'].filter(Boolean).join('+');
    const guess = wheelGuess(event);
    const step: Step = {
      t: Math.round(event.timeStamp * 10) / 10, dx: event.deltaX, dy: event.deltaY, mode: event.deltaMode,
      ...(old.wheelDeltaX !== undefined ? { wx: old.wheelDeltaX, wy: old.wheelDeltaY } : {}),
      ...(keys ? { keys } : {}),
      trackpad: guess.trackpad,
    };
    log.push(step);
    if (log.length > WHEEL_KEEP) log = log.slice(-WHEEL_KEEP);
    showCount();
    // A new scroll after a pause. As the controls do, a scroll counts as a
    // trackpad's from its first step that looks like one.
    const last = run[run.length - 1];
    if (!last || step.t - last.t > WHEEL_GAP) {
      run = [];
      wheelWhy = guess.why;
      padWhy = '';
    }
    run.push(step);
    if (guess.trackpad && !padWhy) padWhy = guess.why;
    if (keys === 'ctrl' || keys === 'cmd') {
      seen.textContent = `Last scroll: a pinch or ${keys}-scroll, which zooms (${run.length} steps)`;
      return;
    }
    const from = run.findIndex((s) => s.trackpad);
    seen.textContent = from < 0
      ? `Last scroll: a mouse wheel, which zooms, as ${wheelWhy} (${run.length} steps)`
      : `Last scroll: a trackpad, which spins it, as ${padWhy}${from ? ` from step ${from + 1}` : ''} (${run.length} steps)`;
  }, { passive: true });
  clear.addEventListener('click', () => { log = []; run = []; showCount(); });
  copy.addEventListener('click', async () => {
    const text = JSON.stringify({ browser: navigator.userAgent, pixelRatio: devicePixelRatio, steps: log.map(({ trackpad, ...rest }) => ({ ...rest, seenAs: trackpad ? 'trackpad' : 'wheel' })) });
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = `Copied ${log.length} steps`;
      setTimeout(showCount, 1500);
    } catch {
      // No clipboard here: hand it over in a box to copy by hand.
      const box = document.createElement('textarea');
      box.className = 'dev-log';
      box.value = text;
      box.readOnly = true;
      wheel.append(box);
      box.select();
    }
  });
}
