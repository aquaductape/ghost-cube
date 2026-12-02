import { GhostCube } from './cube.js';
import { attachControls } from './controls.js';

const $ = (selector) => document.querySelector(selector);
const svg = $('#cube');
const cube = new GhostCube(svg);
attachControls(cube, svg);

// Hackable from the console, as on iamthecu.be:
//   cube.twist("R U R' U'")   cube.shuffle()   cube.shift()   cube.rewind()
window.cube = cube;

// ───── Status ─────

const toast = $('#toast');
let toastTimer;
function say(text) {
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

function refresh() {
  const { puzzle } = cube;
  const solved = puzzle.isSolved();
  $('#state').textContent = solved ? 'Solved' : puzzle.aligned ? 'Layers aligned' : 'Layers offset';
  $('#state').dataset.state = solved ? 'solved' : puzzle.aligned ? 'aligned' : 'offset';
  $('#hint').textContent = puzzle.aligned
    ? 'Every layer turns. Shift the layers back to see if it makes a cube.'
    : 'Only the offset axis turns. Shift the layers to line up the cuts.';
  $('#shift').textContent = puzzle.aligned ? 'Offset layers' : 'Align layers';
  $('#moves').textContent = `${cube.moveCount} ${cube.moveCount === 1 ? 'move' : 'moves'}`;
  $('#undo').disabled = $('#rewind').disabled = !cube.history.length;
}

cube.addEventListener('change', refresh);
cube.addEventListener('solved', () => say('Solved — a cube again.'));
cube.addEventListener('blocked', () => say('That layer is blocked. Align the layers first (G).'));
refresh();

// ───── Buttons ─────

$('#shuffle').addEventListener('click', () => cube.shuffle());
$('#undo').addEventListener('click', () => cube.undo());
$('#rewind').addEventListener('click', () => cube.rewind());
$('#reset').addEventListener('click', () => cube.reset());
$('#shift').addEventListener('click', () => cube.shift());
$('#explode').addEventListener('input', (event) => cube.setExplode(event.target.value / 100));

for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => cube.setView(button.dataset.view));
}

const themes = $('[data-choice="theme"]');
themes.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  for (const other of themes.querySelectorAll('button')) other.setAttribute('aria-pressed', other === button);
  cube.setTheme(button.value);
});

const about = $('#about');
$('#help').addEventListener('click', () => about.showModal());
about.addEventListener('click', (event) => { if (event.target === about) about.close(); });
