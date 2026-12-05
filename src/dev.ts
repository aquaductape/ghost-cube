// Settings for trying things out, shown in the top left only while the site
// is served by `npm run dev`. main.ts loads this only then, so the built site
// leaves it out entirely.

import '../styles/dev.css';
import { ORBIT_MODES } from './controls';
import type { OrbitMode } from './controls';
import type { GhostCube } from './cube';
import { mat3, scale } from './math';
import type { Vec3 } from './math';

const ORBIT_KEY = 'ghost-cube-dev-orbit';
const AXES_KEY = 'ghost-cube-dev-axes';
const AXIS_REACH = 2.7;   // cubies from the centre each way, the puzzle being 1.5

export function devPanel(settings: { orbitMode: OrbitMode }, cube: GhostCube): void {
  // The choice last made here, if there is one.
  try {
    const kept = localStorage.getItem(ORBIT_KEY);
    if (kept && kept in ORBIT_MODES) settings.orbitMode = kept as OrbitMode;
  } catch { /* not remembered */ }

  const panel = document.createElement('div');
  panel.className = 'dev-panel';
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Developer settings');

  const head = document.createElement('div');
  head.className = 'dev-head';
  const tag = document.createElement('span');
  tag.className = 'dev-tag';
  tag.textContent = 'Dev';
  const label = document.createElement('span');
  label.id = 'dev-orbit-label';
  label.textContent = 'Trackpad orbit';
  head.append(tag, label);

  const choices = document.createElement('div');
  choices.className = 'dev-choices';
  choices.setAttribute('role', 'radiogroup');
  choices.setAttribute('aria-labelledby', label.id);

  const about = document.createElement('p');
  about.className = 'dev-about';

  const buttons = (Object.keys(ORBIT_MODES) as OrbitMode[]).map((mode) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'radio');
    button.dataset.mode = mode;
    button.textContent = ORBIT_MODES[mode].name;
    button.title = ORBIT_MODES[mode].about;
    button.addEventListener('click', () => {
      settings.orbitMode = mode;
      try { localStorage.setItem(ORBIT_KEY, mode); } catch { /* not remembered, but still applied */ }
      show();
    });
    return button;
  });
  choices.append(...buttons);

  const show = () => {
    for (const button of buttons) button.setAttribute('aria-checked', String(button.dataset.mode === settings.orbitMode));
    about.textContent = ORBIT_MODES[settings.orbitMode].about;
  };
  show();

  // Show axes: lines through the puzzle for the two it turns about under the
  // orbit chosen here, spin (fingers across) and tip (fingers up and down).
  const toggle = document.createElement('label');
  toggle.className = 'dev-toggle';
  const box = document.createElement('input');
  box.type = 'checkbox';
  toggle.append(box, ' Show axes');
  try { box.checked = localStorage.getItem(AXES_KEY) === 'on'; } catch { /* not remembered */ }
  box.addEventListener('change', () => {
    try { localStorage.setItem(AXES_KEY, box.checked ? 'on' : 'off'); } catch { /* not remembered */ }
    drawAxes();
  });

  panel.append(head, choices, about, toggle);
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
    overlay.style.display = box.checked ? '' : 'none';
    if (!box.checked) return;
    const { width, height } = overlay.getBoundingClientRect();
    overlay.setAttribute('viewBox', `${-width / 2} ${-height / 2} ${width} ${height}`);
    // Turntables spin about the puzzle's own top; Screen axes about the screen's vertical.
    spin(settings.orbitMode === 'screen' ? [0, 1, 0] : mat3.apply(cube.view, cube.spinUp));
    tipOver([1, 0, 0]);
    frame = requestAnimationFrame(drawAxes);
  }
  drawAxes();
}
