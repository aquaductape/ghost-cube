import { GhostCube } from './cube';
import { welcome } from './console';
import { attachControls } from './controls';
import { setFavicon } from './favicon';
import type { Piece } from './puzzle';
import { Story } from './story';
import { THEMES } from './renderer';
import type { ThemeName } from './renderer';

declare global {
  interface Window {
    cube: GhostCube;
  }
}

// The page's own elements are known to exist, so a missing one is a bug.
function $<T extends Element = HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing element: ${selector}`);
  return node;
}

const svg = $<SVGSVGElement>('#cube');
const cube = new GhostCube(svg);
const input = attachControls(cube, svg);
// Settings to try things out with, in the top left, while served by `npm run dev`.
if (import.meta.env.DEV) void import('./dev').then(({ devPanel }) => devPanel(input, cube));

// Hackable from the console, as on iamthecu.be:
//   cube.twist("R U R' U'")   cube.shuffle()   cube.shift()   cube.rewind()
window.cube = cube;
welcome();

// ───── Focus ring ─────

// Which way the page was last used, kept on <html> as `data-modality`: a key,
// or the mouse (a trackpad too), or a finger. Using the puzzle leaves the
// focus where it was, on the button a key last reached, say, and with the
// mouse or a finger the stylesheet hides that button's ring until a key is
// pressed again. Watched on the way down, before anything can stop them, and
// by `pointerdown` rather than `mousedown`: a press on the puzzle is cancelled,
// to keep it from selecting the page's text, and so brings no `mousedown`.
const usedBy = (modality: 'keyboard' | 'mouse' | 'touch') => { document.documentElement.dataset.modality = modality; };
const HELD_KEYS = ['Shift', 'Meta', 'Control', 'Alt', 'CapsLock'];
document.addEventListener('keydown', (event) => {
  // Not a key held for the mouse's sake (Shift to turn the puzzle on the
  // screen, ⌘ to zoom), nor a shortcut such as ⌘Z.
  if (HELD_KEYS.includes(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
  usedBy('keyboard');
}, { capture: true });
document.addEventListener('pointerdown', (event) => usedBy(event.pointerType === 'touch' ? 'touch' : 'mouse'), { capture: true });
document.addEventListener('wheel', () => usedBy('mouse'), { capture: true, passive: true });

// ───── Status ─────

const toast = $('#toast');
let toastTimer: number | undefined;
function say(text: string): void {
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove('show'), 2600);
}

const actionsGroup = $('.actions');
const shiftButton = $<HTMLButtonElement>('#shift');
const undoButton = $<HTMLButtonElement>('#undo');
const realignButton = $<HTMLButtonElement>('#realign');
const resetButton = $<HTMLButtonElement>('#reset');
const secondaryButtons = [undoButton, resetButton, realignButton];

let engaged = false;
function setEngaged(next: boolean, force = false): void {
  if (!force && engaged === next) return;
  engaged = next;
  if (next) actionsGroup.dataset.engaged = 'true';
  else delete actionsGroup.dataset.engaged;
  for (const button of secondaryButtons) {
    button.inert = !next;
    button.setAttribute('aria-hidden', String(!next));
  }
}
setEngaged(false, true);

let shiftHighlightTimer: number | undefined;
function highlightShift(mode: 'on' | 'linger' | 'off'): void {
  clearTimeout(shiftHighlightTimer);
  shiftHighlightTimer = undefined;
  if (mode === 'off') {
    delete shiftButton.dataset.highlight;
    return;
  }
  shiftButton.dataset.highlight = 'true';
  if (mode === 'linger') {
    shiftHighlightTimer = window.setTimeout(() => delete shiftButton.dataset.highlight, 2200);
  }
}

function refresh(): void {
  const { puzzle } = cube;
  const solved = puzzle.isSolved();
  const shiftLabel = puzzle.aligned ? 'Offset layers' : 'Align layers';
  shiftButton.dataset.aligned = String(puzzle.aligned);
  shiftButton.setAttribute('aria-label', shiftLabel);
  shiftButton.title = `${shiftLabel} (G)`;
  if (puzzle.aligned) highlightShift('off');
  undoButton.disabled = solved || !cube.history.length;
  resetButton.disabled = solved;
  realignButton.disabled = cube.atHome;
}

// Whether there is a move to take back, as Undo and Rewind need.
const moved = () => !cube.puzzle.isSolved() && cube.canRewind;
cube.addEventListener('change', () => {
  refresh();
  // A layer let go of (or a move by key) leaves the puzzle somewhere: show
  // the compact bar once there is something there to undo.
  if (!cube.opening && !story.playing && moved()) setEngaged(true);
});
// Realign has nothing to do until the view or the size is changed.
cube.addEventListener('home', () => { realignButton.disabled = cube.atHome; });
cube.addEventListener('solved', () => { if (!story.playing) say('Solved — a cube again.'); });
// Point to the way of aligning that the player has to hand: a key, or the button.
let touching = false;
window.addEventListener('pointerdown', (event) => { touching = event.pointerType === 'touch'; }, { capture: true });
window.addEventListener('keydown', () => { touching = false; }, { capture: true });
cube.addEventListener('blocked', () => say(touching
  ? 'That layer is blocked. Align layers first.'
  : 'That layer is blocked. Align the layers first (G).'));
cube.addEventListener('strain', (event) => {
  const active = event instanceof CustomEvent && Boolean(event.detail?.active);
  highlightShift(active ? 'on' : 'linger');
});
refresh();

// Reveal the compact 5-icon action bar once the player is playing: when a
// layer they let go of leaves a move to undo (above), when they turn a layer
// or shift by key, or once they have finished looking the puzzle over by
// dragging it round (the background with one finger or the mouse, or two
// fingers on a trackpad or a screen): DRAG_PAUSE after the last such drag
// ends with nothing new begun, or at once on too many drags one after
// another: a press (mouse or fingers on the screen) once presses and
// trackpad drags together come to more than DRAGS_BEFORE_ENGAGING.press,
// trackpad drags counting only up to TRACKPAD_TOWARDS_PRESSES there; a
// trackpad drag once all of them come to more than .trackpad. Pulling
// against a blocked layer keeps "Align" labelled while highlighting it;
// zooming alone and arrow keys leave the bar as it is.
const DRAGS_BEFORE_ENGAGING = { press: 5, trackpad: 8 };
const TRACKPAD_TOWARDS_PRESSES = 4;
const DRAG_PAUSE = 4000;   // ms
const drags = { press: 0, trackpad: 0 };
const dragged = () => drags.press + drags.trackpad > 0;
const tooMany = (kind: 'press' | 'trackpad') => kind === 'press'
  ? drags.press + Math.min(drags.trackpad, TRACKPAD_TOWARDS_PRESSES) > DRAGS_BEFORE_ENGAGING.press
  : drags.press + drags.trackpad > DRAGS_BEFORE_ENGAGING.trackpad;
let dragPause: number | undefined;
const waitAfterDrag = () => {
  clearTimeout(dragPause);
  dragPause = window.setTimeout(() => { if (!cube.opening && !story.playing) setEngaged(true); }, DRAG_PAUSE);
};
// A new press or drag stops the wait; letting go starts it again, if it is running.
svg.addEventListener('pointerdown', () => clearTimeout(dragPause));
svg.addEventListener('spinstart', () => clearTimeout(dragPause));
svg.addEventListener('pointerup', () => { if (dragged() && !engaged) waitAfterDrag(); });
svg.addEventListener('spinend', (event) => {
  if (engaged || cube.opening || story.playing || !(event instanceof CustomEvent)) return;
  const kind = event.detail?.trackpad ? 'trackpad' : 'press';
  if (event.detail?.moved) drags[kind]++;
  if (tooMany(kind)) setEngaged(true);
  else if (dragged()) waitAfterDrag();
});
window.addEventListener('keydown', (event) => {
  if (engaged || cube.opening || story.playing) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target instanceof Element && event.target.closest('input, textarea, dialog')) return;
  if (/^[rludfbmesxyzg]$/i.test(event.key)) setEngaged(true);
});

// ───── Cubelets highlight ─────

const CUBELET_FAINT = 0.10;
const cubelets = $('[data-choice="cubelets"]');
type PieceKind = Piece['type'];
let activeCubelet: PieceKind | null = null;
const isPieceKind = (name: string): name is PieceKind =>
  name === 'center' || name === 'edge' || name === 'corner';

function setCubelet(type: PieceKind | null, animate = true): void {
  activeCubelet = type;
  for (const button of cubelets.querySelectorAll<HTMLButtonElement>('button')) {
    button.setAttribute('aria-pressed', String(button.value === type));
  }
  if (!animate) return;
  if (type) cube.stage((piece) => ({ opacity: piece.type === type ? 1 : CUBELET_FAINT }), 400);
  else cube.stage(() => ({}), 400);
}

cubelets.addEventListener('click', (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button') : null;
  if (!button || !isPieceKind(button.value)) return;
  setCubelet(activeCubelet === button.value ? null : button.value);
});

// ───── The opening ─────

// The puzzle makes an entrance and then tells its story, and the page's
// controls wait both out (index.html holds them back before the first paint).
// They come in when the story has been told, or at once if either is cut
// short: any key or press does that.
const page = document.documentElement;
const controls = [$('nav'), $('.tools')];
page.dataset.ready = '';
function hold(held: boolean): void {
  if (held) page.dataset.opening = '';
  else delete page.dataset.opening;
  // What cannot be seen should not be pressed either, by pointer or by keyboard.
  for (const node of controls) node.inert = held;
}

const story = new Story(cube, { root: $('#story'), left: $('#story .left'), right: $('#story .right') });

// A shuffle is kept over a reload. Until it is solved or reset, a new visit
// picks the puzzle up where it was left, looked at as it was, with no
// entrance, no story, and the controls simply there (index.html holds back
// every transition while that happens: see `data-resumed`).
const SAVED_KEY = 'ghost-cube-shuffle';
let resumed = false;
try {
  const kept = localStorage.getItem(SAVED_KEY);
  if (kept) {
    try { resumed = cube.restore(JSON.parse(kept)); } catch { /* not a shuffle this page can read */ }
    if (!resumed) localStorage.removeItem(SAVED_KEY);
  }
} catch { /* nothing kept, or nowhere to keep it */ }
function keep(): void {
  try {
    if (cube.shuffled && !cube.puzzle.isSolved()) localStorage.setItem(SAVED_KEY, JSON.stringify(cube.save()));
    else localStorage.removeItem(SAVED_KEY);
  } catch { /* not kept, but still played */ }
}
cube.addEventListener('change', keep);
// The view and the size change without a 'change': kept as the page goes.
window.addEventListener('pagehide', keep);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') keep(); });
// Transitions come back once the page has been drawn as it was left.
if ('resumed' in page.dataset) {
  requestAnimationFrame(() => requestAnimationFrame(() => { delete page.dataset.resumed; }));
}
// Once in: the bar is in its compact form, Undo and Reset to hand.
function resume(): void {
  if (resumed && moved()) setEngaged(true);
  resumed = false;
}
// Which telling is the latest. One that ends after another opening has begun
// must not let the page in while that opening is still playing.
let latest = 0;
async function tell(): Promise<void> {
  const telling = ++latest;
  page.dataset.story = '';
  await story.play();
  if (telling !== latest) return;
  delete page.dataset.story;
  hold(false);
}

cube.addEventListener('opening', () => {
  latest++;
  resumed = false;   // an entrance played again begins from solved
  story.stop();
  setCubelet(null, false);
  setEngaged(false);
  drags.press = drags.trackpad = 0;
  clearTimeout(dragPause);
  highlightShift('off');
  delete page.dataset.story;
  hold(true);
});
cube.addEventListener('opened', (event) => {
  // An entrance played to the end leads into the story; one cut short goes
  // straight to the puzzle.
  if (event instanceof CustomEvent && event.detail?.finished && !resumed) void tell();
  else hold(false);
  resume();
});
// Ahead of every other handler, so that the key or press that ends the story does nothing else.
for (const type of ['pointerdown', 'keydown'] as const) {
  window.addEventListener(type, (event) => {
    if (event instanceof KeyboardEvent && (event.metaKey || event.ctrlKey || event.altKey || ['Shift', 'Tab'].includes(event.key))) return;
    if (!story.stop()) return;
    event.stopImmediatePropagation();
    event.preventDefault();
  }, { capture: true });
}
hold(cube.opening);
if (!cube.opening) resume();

// ───── Buttons ─────

$('#shuffle').addEventListener('click', () => {
  if (cube.celebrating || cube.resetting) return;
  setEngaged(true);
  cube.shuffle();
});
undoButton.addEventListener('click', () => cube.undo());
realignButton.addEventListener('click', () => cube.realign());
resetButton.addEventListener('click', () => {
  if (cube.celebrating || cube.resetting) return;
  if (activeCubelet) setCubelet(null);
  highlightShift('off');
  cube.rewind({ resetView: true, interrupt: true });
});
shiftButton.addEventListener('click', () => {
  if (cube.celebrating || cube.resetting) return;
  highlightShift('off');
  setEngaged(true);
  cube.shift();
});

const explode = $<HTMLInputElement>('#explode');
explode.addEventListener('input', () => cube.setExplode(explode.valueAsNumber / 100));

const isTheme = (name: string): name is ThemeName => name in THEMES;
const themes = $('[data-choice="theme"]');
themes.addEventListener('click', (event) => {
  const button = event.target instanceof Element ? event.target.closest('button') : null;
  if (!button || !isTheme(button.value)) return;
  for (const other of themes.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button));
  cube.setTheme(button.value);
  setFavicon(cube.puzzle, button.value);
});
setFavicon(cube.puzzle, cube.renderer.theme);

// ───── Light and dark ─────

// The page follows the system setting until you pick a side with the toggle;
// after that your choice is remembered. (index.html applies it before first
// paint, using the same storage key.)
type Scheme = 'light' | 'dark';
const SCHEME_KEY = 'ghost-cube-scheme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const schemeButton = $('#scheme');

function currentScheme(): Scheme {
  const { scheme } = document.documentElement.dataset;
  if (scheme === 'light' || scheme === 'dark') return scheme;
  return systemDark.matches ? 'dark' : 'light';
}

function describeScheme(): void {
  const label = `Switch to ${currentScheme() === 'dark' ? 'light' : 'dark'} mode`;
  schemeButton.title = label;
  schemeButton.setAttribute('aria-label', label);
}

schemeButton.addEventListener('click', () => {
  const next: Scheme = currentScheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.scheme = next;
  try { localStorage.setItem(SCHEME_KEY, next); } catch { /* not remembered, but still applied */ }
  describeScheme();
});
systemDark.addEventListener('change', describeScheme);
describeScheme();

const about = $<HTMLDialogElement>('#about');
$('#help').addEventListener('click', () => about.showModal());
$('#replay').addEventListener('click', () => { about.close(); cube.playOpening(); });
about.addEventListener('click', (event) => { if (event.target === about) about.close(); });
