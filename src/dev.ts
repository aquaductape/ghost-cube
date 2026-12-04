// Settings for trying things out, shown in the top left only while the site
// is served by `npm run dev`. main.ts loads this only then, so the built site
// leaves it out entirely.

import '../styles/dev.css';
import { ORBIT_MODES } from './controls';
import type { OrbitMode } from './controls';

const ORBIT_KEY = 'ghost-cube-dev-orbit';

export function devPanel(settings: { orbitMode: OrbitMode }): void {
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

  panel.append(head, choices, about);
  document.body.append(panel);
}
