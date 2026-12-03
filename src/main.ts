import { GhostCube } from './cube';
import type { ViewName } from './cube';
import { welcome } from './console';
import { attachControls } from './controls';
import { setFavicon } from './favicon';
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
attachControls(cube, svg);

// Hackable from the console, as on iamthecu.be:
//   cube.twist("R U R' U'")   cube.shuffle()   cube.shift()   cube.rewind()
window.cube = cube;
welcome(cube);

// ───── Status ─────

const toast = $('#toast');
let toastTimer: number | undefined;
function say(text: string): void {
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove('show'), 2600);
}

const state = $('#state');
const undoButton = $<HTMLButtonElement>('#undo');
const rewindButton = $<HTMLButtonElement>('#rewind');

function refresh(): void {
  const { puzzle } = cube;
  const solved = puzzle.isSolved();
  state.textContent = solved ? 'Solved' : puzzle.aligned ? 'Layers aligned' : 'Layers offset';
  state.dataset.state = solved ? 'solved' : puzzle.aligned ? 'aligned' : 'offset';
  $('#hint').textContent = puzzle.aligned
    ? 'Every layer turns. Shift the layers back to see if it makes a cube.'
    : 'Only the offset axis turns. Shift the layers to line up the cuts.';
  $('#shift').textContent = puzzle.aligned ? 'Offset layers' : 'Align layers';
  $('#moves').textContent = `${cube.moveCount} ${cube.moveCount === 1 ? 'move' : 'moves'}`;
  undoButton.disabled = !cube.history.length;
  rewindButton.disabled = !cube.canRewind;
}

cube.addEventListener('change', refresh);
cube.addEventListener('solved', () => { if (!story.playing) say('Solved — a cube again.'); });
cube.addEventListener('blocked', () => say('That layer is blocked. Align the layers first (G).'));
refresh();

// ───── The opening ─────

// The puzzle makes an entrance and then tells its story, and the page's text
// and controls wait both out (index.html holds them back before the first
// paint). They come in when the story has been told, or at once if either is
// cut short: any key or press does that.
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
  story.stop();
  delete page.dataset.story;
  hold(true);
});
cube.addEventListener('opened', (event) => {
  // An entrance played to the end leads into the story; one cut short goes straight to the puzzle.
  if (event instanceof CustomEvent && event.detail?.finished) void tell();
  else hold(false);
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

// ───── Buttons ─────

$('#shuffle').addEventListener('click', () => cube.shuffle());
undoButton.addEventListener('click', () => cube.undo());
rewindButton.addEventListener('click', () => cube.rewind());
$('#reset').addEventListener('click', () => cube.reset());
$('#shift').addEventListener('click', () => cube.shift());

const explode = $<HTMLInputElement>('#explode');
explode.addEventListener('input', () => cube.setExplode(explode.valueAsNumber / 100));

const isView = (name: string | undefined): name is ViewName => name === 'cube' || name === 'mechanism';
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-view]')) {
  const { view } = button.dataset;
  if (isView(view)) button.addEventListener('click', () => cube.setView(view));
}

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
