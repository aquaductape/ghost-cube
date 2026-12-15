// Live HTML / CSS / JS -> Combined HTML Sticker Lab (dev-only page).
// Outputs a single HTML snippet with <style>, <script>, optional <link rel="stylesheet">,
// optional external <script src>, and optional <meta name="ghost-sticker"> settings
// ready to paste into Ghost Cube -> Colors -> Stickers (Chrome HTML-in-Canvas).

import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { isHtmlInCanvasSupported } from '../textures/html-in-canvas-loader';
import { dot, mat3 } from '../math';
import { Puzzle } from '../puzzles/puzzle';
import { DEFAULT_CUSTOM_THEME, SHELL_UV_UPRIGHT, STICKER_TEX_SIZE } from '../renderer';
import { isHtmlMarkup } from '../textures/css-svg-loader';
import { buildThemeShareUrl } from '../textures/theme-share';
import {
  DEFAULT_HTML_STICKER_SETTINGS,
  HTML_STICKER_VIEWPORT_MAX,
  HTML_STICKER_VIEWPORT_MIN,
  HTML_STICKER_VIEWPORT_PRESETS,
  formatHtmlStickerMeta,
  hasModuleImports,
  inspectHtmlStickerScripts,
  mountHtmlStickerIntoShadow,
  normalizeHtmlStickerSettings,
  parseExternalJsUrls,
  parseHtmlStickerSettings,
  runHtmlStickerScripts,
} from '../textures/html-sticker-compat';
import type { HtmlStickerFit, HtmlStickerScheme, HtmlStickerSettings } from '../textures/html-sticker-compat';
import { ariaBool } from '../ui/styles';
import {
  createHtmlCubeStateBinder,
  createMockStickerCubeController,
  detectContinuousCubeCssVars,
} from '../textures/sticker-cube-api';
import type { HtmlCubeStateBinder } from '../textures/sticker-cube-api';
import { CubeStateSimulator } from './CubeStateSimulator';
import { attachStickerPreviewCanvas } from './sticker-preview-canvas';

const STORAGE_KEY = 'ghost-cube-dev-html-lab-v2';
const COLLECTION_STORAGE_KEY = 'ghost-cube-dev-html-lab-collection-v1';
const COLLECTION_SORT_STORAGE_KEY = 'ghost-cube-dev-html-lab-sort-v1';
const COLLECTION_FILTER_STORAGE_KEY = 'ghost-cube-dev-html-lab-filter-v1';

// Front-face Ghost Cube sticker polygons mapped into the exact 240x240 UV space
// used by `renderer.ts` (`SHELL_UV_UPRIGHT[2]` + `puzzle.shellHalf`).
const FRONT = 2;
const puzzle = new Puzzle();
const uvFront = SHELL_UV_UPRIGHT[FRONT];
const halfU = Math.abs(dot(uvFront.across, puzzle.shellHalf));
const halfV = Math.abs(dot(uvFront.down, puzzle.shellHalf));
const faceSpan = Math.max(halfU, halfV) * 2;
const pxPerCubie = STICKER_TEX_SIZE / faceSpan;

let ghostStickerMinU = Infinity, ghostStickerMaxU = -Infinity;
let ghostStickerMinV = Infinity, ghostStickerMaxV = -Infinity;

const GHOST_POLYS: readonly { points: string; path: string }[] = puzzle.pieces.flatMap((piece) => {
  const solved = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], piece.home[1] ? puzzle.ghost : 0));
  return piece.faces.filter((face) => face.shell === FRONT).flatMap((face) => {
    const outline = face.sticker?.top ?? face.bevelled.top;
    if (!outline || outline.length < 3) return [];
    const pts = outline.map((v) => mat3.apply(solved, v)).map((p) => [
      (dot(p, uvFront.across) + faceSpan / 2) * pxPerCubie,
      (dot(p, uvFront.down) + faceSpan / 2) * pxPerCubie,
    ] as const);
    if (face.sticker) {
      for (const [x, y] of pts) {
        if (x < ghostStickerMinU) ghostStickerMinU = x;
        if (x > ghostStickerMaxU) ghostStickerMaxU = x;
        if (y < ghostStickerMinV) ghostStickerMinV = y;
        if (y > ghostStickerMaxV) ghostStickerMaxV = y;
      }
    }
    const points = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const path = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)} `
      + pts.slice(1).map(([x, y]) => `L ${x.toFixed(1)} ${y.toFixed(1)}`).join(' ')
      + ' Z';
    return [{ points, path }];
  });
});

const ghostStickerSpan = ghostStickerMinU < ghostStickerMaxU && ghostStickerMinV < ghostStickerMaxV
  ? Math.max(ghostStickerMaxU - ghostStickerMinU, ghostStickerMaxV - ghostStickerMinV)
  : STICKER_TEX_SIZE;
const GHOST_STICKER_FIT = {
  scale: ghostStickerSpan / STICKER_TEX_SIZE,
  offsetX: ghostStickerMinU < ghostStickerMaxU
    ? (ghostStickerMinU + ghostStickerMaxU - ghostStickerSpan) * 0.5
    : 0,
  offsetY: ghostStickerMinV < ghostStickerMaxV
    ? (ghostStickerMinV + ghostStickerMaxV - ghostStickerSpan) * 0.5
    : 0,
} as const;

const GHOST_MASK_PATH =
  `M 0 0 H ${STICKER_TEX_SIZE} V ${STICKER_TEX_SIZE} H 0 Z `
  + GHOST_POLYS.map((p) => p.path).join(' ');

interface StickerPreset {
  readonly id: string;
  readonly name: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  readonly externalCss?: string;
  readonly externalJs?: string;
  readonly settings?: Partial<HtmlStickerSettings>;
}

const PRESETS: readonly StickerPreset[] = [
  {
    id: 'controls',
    name: 'Controls',
    html: `<div class="panel">
  <div class="head">
    <h3>Controls</h3>
    <span id="status" class="pill">Ready</span>
  </div>
  <div class="toolbar">
    <button id="saveButton" type="button" class="primary">Save</button>
    <button id="resetButton" type="button">Reset</button>
  </div>
  <label class="field">
    <span>Name</span>
    <input id="nameInput" type="text" placeholder="Ghost Cube" value="Ghost Cube">
  </label>
  <p id="output" class="note">Type a name and click Save.</p>
</div>`,
    css: `.panel {
  width: 240px;
  height: 240px;
  padding: 16px;
  background: linear-gradient(155deg, #ffffff 0%, #e9eef8 100%);
  color: #161a24;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
h3 {
  margin: 0;
  font-size: 17px;
  letter-spacing: -0.02em;
}
.pill {
  font-size: 11px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 999px;
  background: #dbe6ff;
  color: #2149a8;
}
.toolbar {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
button {
  padding: 8px 10px;
  border: 1px solid #c5cede;
  border-radius: 8px;
  background: #ffffff;
  color: #161a24;
  font: 600 13px/1 inherit;
  cursor: pointer;
}
button.primary {
  background: #2563eb;
  border-color: #1d4ed8;
  color: #ffffff;
}
button:active { transform: translateY(1px); }
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  color: #465066;
}
input {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid #bec8da;
  border-radius: 8px;
  background: #ffffff;
  color: #161a24;
  font: 500 13px/1.2 inherit;
}
.note {
  margin: auto 0 0;
  font-size: 12px;
  color: #525d73;
}`,
    js: `const input = document.getElementById('nameInput');
const status = document.getElementById('status');
const output = document.getElementById('output');
const saveBtn = document.getElementById('saveButton');
const resetBtn = document.getElementById('resetButton');

saveBtn?.addEventListener('click', () => {
  const val = (input?.value || '').trim() || 'Untitled';
  if (status) status.textContent = 'Saved';
  if (output) output.textContent = 'Saved "' + val + '"';
});

resetBtn?.addEventListener('click', () => {
  if (input) input.value = '';
  if (status) status.textContent = 'Cleared';
  if (output) output.textContent = 'Reset complete.';
});`,
  },
  {
    id: 'codepen-demo',
    name: 'CodePen Page',
    settings: { viewport: 560, aliasRoot: true, mapViewportUnits: true, scroll: true, scheme: 'dark' },
    html: `<header class="hero">
  <span class="badge">CODEPEN COMPAT</span>
  <h1>Viewport <span class="accent">560px</span> &amp; <code>:root</code></h1>
  <p>Uses <code>:root</code> tokens, <code>body</code> layout, <code>100vh</code>, and wheel scrolling.</p>
  <button id="themeBtn" type="button">Toggle accent</button>
</header>
<section class="grid">
  <article class="card"><h3>01 · Alias</h3><p><code>:root</code>, <code>html</code> &amp; <code>body</code> work natively.</p></article>
  <article class="card"><h3>02 · Scaling</h3><p>Virtual viewport scales smoothly to 240×240.</p></article>
  <article class="card"><h3>03 · Units</h3><p><code>vw</code> / <code>vh</code> map to container units.</p></article>
  <article class="card"><h3>04 · Scroll</h3><p>Scroll wheel works on the preview &amp; 3D cube.</p></article>
  <article class="card"><h3>05 · JS Scope</h3><p><code>document.body</code> &amp; <code>innerWidth</code> are mapped.</p></article>
  <article class="card"><h3>06 · External</h3><p>Supports <code>&lt;link rel="stylesheet"&gt;</code> URLs.</p></article>
  <article class="card"><h3>07 · Live</h3><p>Toggle settings live in Colors → Stickers.</p></article>
  <article class="card"><h3>08 · Meta</h3><p>Settings travel in <code>&lt;meta name="ghost-sticker"&gt;</code>.</p></article>
</section>`,
    css: `:root {
  --bg: #0f1320;
  --card: #192136;
  --accent: #38bdf8;
  --text: #eef4ff;
  --muted: #93a4c7;
}
body.warm {
  --accent: #fb923c;
}
body {
  min-height: 100vh;
  padding: 28px;
  background: radial-gradient(circle at 20% 0%, #1d2846, var(--bg) 70%);
  color: var(--text);
  display: flex;
  flex-direction: column;
  gap: 24px;
}
.hero {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
}
.badge {
  font-size: 12px;
  font-weight: 800;
  letter-spacing: 0.12em;
  color: var(--accent);
}
h1 {
  margin: 0;
  font-size: 8vw;
  line-height: 1.05;
  letter-spacing: -0.03em;
}
.accent { color: var(--accent); }
p { margin: 0; color: var(--muted); font-size: 16px; line-height: 1.45; }
code {
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--text);
  font-size: 0.9em;
}
button {
  padding: 10px 18px;
  border-radius: 10px;
  border: 0;
  background: var(--accent);
  color: #09111f;
  font: 700 15px/1 inherit;
  cursor: pointer;
}
.grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 14px;
}
.card {
  padding: 18px;
  border-radius: 14px;
  background: var(--card);
  border: 1px solid rgba(255, 255, 255, 0.08);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.card h3 { margin: 0; font-size: 17px; color: var(--accent); }`,
    js: `document.getElementById('themeBtn')?.addEventListener('click', () => {
  document.body.classList.toggle('warm');
});`,
  },
  {
    id: 'cube-telemetry',
    name: 'Cube HUD (API)',
    settings: { viewport: 240, scheme: 'dark' },
    html: `<div class="hud">
  <div class="top">
    <span id="stateBadge" class="badge">SOLVED</span>
    <span id="moves" class="mono">0 moves</span>
  </div>
  <div class="level">
    <div class="bubble"></div>
    <span class="cross"></span>
  </div>
  <div class="meters">
    <div class="row"><span>Progress</span><span id="progPct" class="mono">100%</span></div>
    <div class="track"><div class="fill prog"></div></div>
    <div class="row"><span>Strain</span><span id="strainPct" class="mono">0%</span></div>
    <div class="track"><div class="fill strain"></div></div>
  </div>
  <div id="eventLine" class="evt">Ready · Tilt or twist cube</div>
</div>`,
    css: `.hud {
  width: 240px;
  height: 240px;
  padding: 14px;
  background: radial-gradient(circle at 20% 0%, #1c2438, #0e121c 72%);
  color: #e2ecff;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 8px;
  transition: background 180ms ease;
}
:host([data-cube-broken]) .hud,
html[data-cube-broken] .hud {
  background: radial-gradient(circle at 50% 20%, #4b1220, #16090e 75%);
}
:host([data-cube-repairing]) .hud,
html[data-cube-repairing] .hud {
  background: radial-gradient(circle at 50% 20%, #0d3a4b, #08141c 75%);
}
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.badge {
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.08em;
  background: rgba(16, 185, 129, 0.22);
  color: #34d399;
}
html[data-cube-broken] .badge { background: rgba(244, 63, 94, 0.25); color: #fb7185; }
html[data-cube-repairing] .badge { background: rgba(56, 189, 248, 0.25); color: #38bdf8; }
html[data-cube-straining] .badge { background: rgba(251, 146, 60, 0.28); color: #fb923c; }
.mono { font-family: ui-monospace, monospace; font-size: 11px; color: #94a3b8; }
.level {
  position: relative;
  height: 62px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(0, 0, 0, 0.28);
  overflow: hidden;
}
.cross {
  position: absolute;
  inset: 50% auto auto 50%;
  width: 10px;
  height: 10px;
  transform: translate(-50%, -50%);
  border: 1px solid rgba(255, 255, 255, 0.25);
  border-radius: 999px;
}
.bubble {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  background: radial-gradient(circle at 35% 35%, #bae6fd, #0284c7);
  box-shadow: 0 0 12px rgba(56, 189, 248, 0.6);
  transform: translate(
    calc(-50% + var(--cube-grav-x, 0) * 68px),
    calc(-50% + var(--cube-grav-z, 0) * 20px)
  );
}
.meters { display: grid; gap: 4px; font-size: 11px; }
.row { display: flex; justify-content: space-between; }
.track { height: 6px; border-radius: 999px; background: rgba(255,255,255,0.1); overflow: hidden; }
.fill { height: 100%; border-radius: inherit; transition: width 80ms linear; }
.fill.prog { width: calc(var(--cube-progress, 1) * 100%); background: #34d399; }
.fill.strain { width: calc(var(--cube-strain, 0) * 100%); background: #fb923c; }
.evt { font-size: 11px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }`,
    js: `const badge = document.getElementById('stateBadge');
const moves = document.getElementById('moves');
const prog = document.getElementById('progPct');
const strain = document.getElementById('strainPct');
const evt = document.getElementById('eventLine');

const sync = (label) => {
  badge.textContent = ghostCube.repairing ? 'REPAIRING'
    : ghostCube.broken ? 'BROKEN'
    : ghostCube.straining ? 'STRAINING'
    : ghostCube.solved ? 'SOLVED'
    : ghostCube.aligned ? 'ALIGNED' : 'GHOSTED';
  moves.textContent = ghostCube.moveCount + (ghostCube.moveCount === 1 ? ' move' : ' moves');
  prog.textContent = Math.round(ghostCube.solvedRatio * 100) + '%';
  strain.textContent = Math.round(ghostCube.strain * 100) + '%';
  if (label) evt.textContent = label + ' · speed ' + ghostCube.speed.toFixed(1);
};

sync();
for (const name of ['change', 'turn', 'solved', 'broken', 'repairing', 'repaired', 'strain', 'blocked']) {
  ghostCube.on(name, () => sync('event: ' + name));
}`,
  },
  {
    id: 'counter',
    name: 'Counter',
    html: `<div class="card">
  <span class="kicker">TAP COUNTER</span>
  <div id="count" class="num">0</div>
  <div class="bar"><div id="fill" class="fill"></div></div>
  <div class="row">
    <button id="dec" type="button">−1</button>
    <button id="inc" type="button" class="accent">+1</button>
  </div>
  <button id="zero" type="button" class="ghost">Reset</button>
</div>`,
    css: `.card {
  width: 240px;
  height: 240px;
  padding: 18px;
  background: radial-gradient(circle at 20% 0%, #24304a, #101521 75%);
  color: #f4f7ff;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
}
.kicker {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: #8ea2cf;
}
.num {
  font-size: 58px;
  font-weight: 800;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.bar {
  width: 100%;
  height: 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}
.fill {
  height: 100%;
  width: 0%;
  background: linear-gradient(90deg, #38bdf8, #818cf8);
  transition: width 120ms ease;
}
.row {
  width: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
button {
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(255, 255, 255, 0.08);
  color: #ffffff;
  font: 700 14px/1 inherit;
  cursor: pointer;
}
button.accent {
  background: #38bdf8;
  border-color: #38bdf8;
  color: #081320;
}
button.ghost {
  width: 100%;
  padding: 6px;
  font-size: 12px;
  color: #9fb0d6;
}`,
    js: `let n = 0;
const countEl = document.getElementById('count');
const fillEl = document.getElementById('fill');

function render() {
  if (countEl) countEl.textContent = String(n);
  if (fillEl) fillEl.style.width = Math.min(100, Math.abs(n) * 10) + '%';
}

document.getElementById('inc')?.addEventListener('click', () => { n += 1; render(); });
document.getElementById('dec')?.addEventListener('click', () => { n -= 1; render(); });
document.getElementById('zero')?.addEventListener('click', () => { n = 0; render(); });
render();`,
  },
  {
    id: 'clock',
    name: 'Digital Clock',
    html: `<div class="clock">
  <div class="top">
    <span class="dot"></span>
    <span id="date">---</span>
  </div>
  <div id="time" class="time">00:00:00</div>
  <button id="fmt" type="button">24H MODE</button>
</div>`,
    css: `.clock {
  width: 240px;
  height: 240px;
  padding: 20px 16px;
  background: #0d1118;
  color: #e8fff5;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
}
.top {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 600;
  color: #84a89d;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #34d399;
  box-shadow: 0 0 10px #34d399;
}
.time {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 38px;
  font-weight: 800;
  letter-spacing: 0.03em;
  color: #6ee7b7;
  text-shadow: 0 0 16px rgba(52, 211, 153, 0.35);
  font-variant-numeric: tabular-nums;
}
button {
  padding: 7px 14px;
  border-radius: 999px;
  border: 1px solid #264139;
  background: #14221e;
  color: #a7f3d0;
  font: 700 11px/1 inherit;
  letter-spacing: 0.08em;
  cursor: pointer;
}`,
    js: `let use24h = true;
const timeEl = document.getElementById('time');
const dateEl = document.getElementById('date');
const fmtBtn = document.getElementById('fmt');

function pad(v) { return String(v).padStart(2, '0'); }

function tick() {
  const now = new Date();
  let h = now.getHours();
  const suffix = use24h ? '' : (h >= 12 ? ' PM' : ' AM');
  if (!use24h) h = h % 12 || 12;
  if (timeEl) {
    timeEl.textContent = pad(h) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds()) + suffix;
    timeEl.style.fontSize = use24h ? '38px' : '29px';
  }
  if (dateEl) {
    dateEl.textContent = now.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }
}

fmtBtn?.addEventListener('click', () => {
  use24h = !use24h;
  if (fmtBtn) fmtBtn.textContent = use24h ? '24H MODE' : '12H MODE';
  tick();
});

tick();
setInterval(tick, 1000);`,
  },
  {
    id: 'pad',
    name: 'Beat Pad',
    html: `<div class="deck">
  <div class="bar">
    <strong>PAD 3×3</strong>
    <span id="lit">0 active</span>
    <button id="clear" type="button" class="clr">Clear</button>
  </div>
  <div id="grid" class="grid">
    <button type="button" class="pad" data-c="#f43f5e">1</button>
    <button type="button" class="pad" data-c="#fb923c">2</button>
    <button type="button" class="pad" data-c="#facc15">3</button>
    <button type="button" class="pad" data-c="#4ade80">4</button>
    <button type="button" class="pad" data-c="#2dd4bf">5</button>
    <button type="button" class="pad" data-c="#38bdf8">6</button>
    <button type="button" class="pad" data-c="#818cf8">7</button>
    <button type="button" class="pad" data-c="#c084fc">8</button>
    <button type="button" class="pad" data-c="#f472b6">9</button>
  </div>
</div>`,
    css: `.deck {
  width: 240px;
  height: 240px;
  padding: 12px;
  background: #171923;
  color: #edf2f7;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.bar {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.bar span {
  margin-left: auto;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
}
.clr {
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid #334155;
  background: #1e293b;
  color: #e2e8f0;
  font: 600 11px/1 inherit;
  cursor: pointer;
}
.grid {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 7px;
}
.pad {
  border-radius: 10px;
  border: 1px solid #2d3748;
  background: #232838;
  color: #94a3b8;
  font: 700 15px/1 inherit;
  cursor: pointer;
  transition: transform 90ms ease, background 120ms ease;
}
.pad.on {
  color: #0b0f17;
  border-color: transparent;
  transform: scale(0.95);
}`,
    js: `const pads = Array.from(document.querySelectorAll('.pad'));
const litEl = document.getElementById('lit');

function sync() {
  let count = 0;
  for (const pad of pads) {
    const on = pad.classList.contains('on');
    if (on) count += 1;
    const c = pad.getAttribute('data-c') || '#38bdf8';
    pad.style.background = on ? c : '';
    pad.style.boxShadow = on ? '0 0 14px ' + c + '88' : '';
  }
  if (litEl) litEl.textContent = count + ' active';
}

for (const pad of pads) {
  pad.addEventListener('click', () => {
    pad.classList.toggle('on');
    sync();
  });
}

document.getElementById('clear')?.addEventListener('click', () => {
  for (const pad of pads) pad.classList.remove('on');
  sync();
});
sync();`,
  },
];

type OverlayMode = 'off' | 'lines' | 'mask';
type PreviewScale = 1 | 1.5;

const SCHEME_OPTIONS: readonly { key: HtmlStickerScheme; label: string }[] = [
  { key: 'light', label: 'Light' },
  { key: 'dark', label: 'Dark' },
  { key: 'auto', label: 'Auto' },
];

const FIT_OPTIONS: readonly { key: HtmlStickerFit; label: string; title: string }[] = [
  { key: 'sticker', label: 'Sticker edge', title: 'Zoom HTML sticker to fit the outer sticker edges of each cube face' },
  { key: 'body', label: 'Body', title: 'Span HTML sticker edge-to-edge across the full cube body face' },
];

const PILL_BTN_CLS =
  'px-[10px] py-[4px] border border-line rounded-full bg-transparent text-muted text-[0.78rem] font-[550] cursor-pointer transition-colors duration-150 hover:text-ink hover:border-line-strong aria-[pressed=true]:bg-ink aria-[pressed=true]:border-ink aria-[pressed=true]:text-ink-inverse';

const ACTION_BTN_CLS =
  'px-[11px] py-[5px] border border-line rounded-[8px] bg-well text-ink text-[0.8rem] font-[550] cursor-pointer transition-colors duration-150 hover:border-line-strong data-[copied=true]:text-good data-[copied=true]:border-good';

const EDITOR_TEXTAREA_CLS =
  'w-full h-[240px] p-[11px] rounded-[10px] border border-line bg-well text-ink font-mono text-[12px] leading-[1.48] resize-y outline-none focus:border-accent focus:bg-surface [tab-size:2]';

function escapeClosingTag(code: string, tag: 'style' | 'script'): string {
  const re = tag === 'style' ? /<\/style/gi : /<\/script/gi;
  return code.replace(re, `<\\/${tag}`);
}

function escapeAttr(val: string): string {
  return val.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function parseExternalCssUrls(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:https?:\/\/|\/\/|\/|\.)/i.test(line));
}

export function combineStickerHtml(
  html: string,
  css: string,
  js: string,
  settings: HtmlStickerSettings = DEFAULT_HTML_STICKER_SETTINGS,
  externalCss = '',
  externalJs = '',
): string {
  const parts: string[] = [];
  const metaTag = formatHtmlStickerMeta(settings);
  if (metaTag) parts.push(metaTag);

  for (const href of parseExternalCssUrls(externalCss)) {
    parts.push(`<link rel="stylesheet" href="${escapeAttr(href)}">`);
  }

  const trimmedCss = css.trim();
  const trimmedHtml = html.trim();
  const trimmedJs = js.trim();

  if (trimmedCss) {
    parts.push(`<style>\n${escapeClosingTag(trimmedCss, 'style')}\n</style>`);
  }
  if (trimmedHtml) {
    parts.push(trimmedHtml);
  }
  for (const ext of parseExternalJsUrls(externalJs)) {
    const typeAttr = ext.isModule ? ' type="module"' : '';
    parts.push(`<script${typeAttr} src="${escapeAttr(ext.src)}"></script>`);
  }
  if (trimmedJs) {
    const tag = hasModuleImports(trimmedJs) ? '<script type="module">' : '<script>';
    parts.push(`${tag}\n${escapeClosingTag(trimmedJs, 'script')}\n</script>`);
  }
  return parts.join('\n');
}

function dedentBlock(text: string): string {
  const lines = text.replace(/^\r?\n+|\s+$/g, '').split(/\r?\n/);
  let minIndent = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) return lines.join('\n').trim();
  return lines.map((line) => line.slice(minIndent)).join('\n').trim();
}

function isFullHtmlDocument(raw: string): boolean {
  return /<(?:!doctype\s+html|html|head|body)\b/i.test(raw);
}

function splitCombinedHtml(raw: string): {
  html: string;
  css: string;
  js: string;
  externalCss: string;
  externalJs: string;
  title: string;
  settings: HtmlStickerSettings;
} {
  const settings = parseHtmlStickerSettings(raw);
  const styles: string[] = [];
  const scripts: string[] = [];
  const links: string[] = [];
  const extScripts: string[] = [];
  let title = '';

  const extractFromRoot = (root: ParentNode): void => {
    const titleEl = root.querySelector('title');
    if (titleEl) {
      const t = titleEl.textContent?.trim();
      if (t) title = t;
    }
    for (const el of [...root.querySelectorAll('link[rel="stylesheet"]')]) {
      const href = el.getAttribute('href')?.trim();
      if (href) links.push(href);
      el.remove();
    }
    for (const el of [...root.querySelectorAll('style')]) {
      const text = dedentBlock(el.textContent ?? '');
      if (text) styles.push(text);
      el.remove();
    }
    for (const el of [...root.querySelectorAll('script')]) {
      const rawSrc = el.getAttribute('src')?.trim();
      if (rawSrc) {
        const type = (el.getAttribute('type') ?? '').trim().toLowerCase();
        extScripts.push(type === 'module' ? `<script type="module" src="${escapeAttr(rawSrc)}"></script>` : rawSrc);
      } else {
        const text = dedentBlock(el.textContent ?? '');
        if (text) scripts.push(text);
      }
      el.remove();
    }
    for (const el of [...root.querySelectorAll('meta, title, base, link')]) {
      el.remove();
    }
  };

  let bodyHtml = '';
  if (isFullHtmlDocument(raw)) {
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    title = doc.title?.trim() ?? '';
    extractFromRoot(doc);
    bodyHtml = dedentBlock(doc.body?.innerHTML ?? '');
  } else {
    const tpl = document.createElement('template');
    tpl.innerHTML = raw;
    extractFromRoot(tpl.content);
    bodyHtml = tpl.innerHTML.trim();
  }

  return {
    html: bodyHtml,
    css: styles.join('\n\n'),
    js: scripts.join('\n\n'),
    externalCss: links.join('\n'),
    externalJs: extScripts.join('\n'),
    title,
    settings,
  };
}

interface SavedStickerItem {
  readonly id: string;
  readonly name: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  readonly externalCss: string;
  readonly externalJs: string;
  readonly settings: HtmlStickerSettings;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface SavedLabDraft {
  html: string;
  css: string;
  js: string;
  externalCss: string;
  externalJs: string;
  presetId: string | null;
  savedId: string | null;
  settings: HtmlStickerSettings;
}

function makeStickerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeCollectionItem(raw: unknown): SavedStickerItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<SavedStickerItem>;
  if (typeof r.html !== 'string' && typeof r.css !== 'string' && typeof r.js !== 'string') return null;
  const now = Date.now();
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now;
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt;
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : makeStickerId(),
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : 'Untitled Sticker',
    html: typeof r.html === 'string' ? r.html : '',
    css: typeof r.css === 'string' ? r.css : '',
    js: typeof r.js === 'string' ? r.js : '',
    externalCss: typeof r.externalCss === 'string' ? r.externalCss : '',
    externalJs: typeof r.externalJs === 'string' ? r.externalJs : '',
    settings: normalizeHtmlStickerSettings(r.settings),
    createdAt,
    updatedAt,
  };
}

type CollectionSortMode = 'newest' | 'oldest' | 'name';
type CollectionFilterMode = 'all' | 'html-css' | 'html-css-js';

const COLLECTION_SORT_OPTIONS: readonly {
  readonly key: CollectionSortMode;
  readonly label: string;
  readonly title: string;
}[] = [
  { key: 'newest', label: 'Newest', title: 'Most recently updated first' },
  { key: 'oldest', label: 'Oldest', title: 'Oldest updated first' },
  { key: 'name', label: 'Name', title: 'Alphabetical by name (A–Z)' },
];

const COLLECTION_FILTER_OPTIONS: readonly {
  readonly key: CollectionFilterMode;
  readonly label: string;
  readonly title: string;
}[] = [
  { key: 'all', label: 'All', title: 'Show all saved stickers' },
  { key: 'html-css', label: 'HTML/CSS', title: 'Show only HTML/CSS stickers (no JS)' },
  { key: 'html-css-js', label: 'HTML/CSS/JS', title: 'Show only HTML/CSS/JS stickers' },
];

function isCollectionSortMode(value: unknown): value is CollectionSortMode {
  return value === 'newest' || value === 'oldest' || value === 'name';
}

function isCollectionFilterMode(value: unknown): value is CollectionFilterMode {
  return value === 'all' || value === 'html-css' || value === 'html-css-js';
}

function loadCollectionSort(): CollectionSortMode {
  try {
    const raw = localStorage.getItem(COLLECTION_SORT_STORAGE_KEY);
    if (isCollectionSortMode(raw)) return raw;
  } catch { /* ignore storage errors */ }
  return 'newest';
}

function loadCollectionFilter(): CollectionFilterMode {
  try {
    const raw = localStorage.getItem(COLLECTION_FILTER_STORAGE_KEY);
    if (isCollectionFilterMode(raw)) return raw;
  } catch { /* ignore storage errors */ }
  return 'all';
}

function itemHasJs(item: SavedStickerItem): boolean {
  if (item.js.trim() || item.externalJs.trim()) return true;
  if (!/<script\b|\bon[a-z]+\s*=/i.test(item.html)) return false;
  return inspectHtmlStickerScripts(item.html).hasScripts;
}

function matchesCollectionFilter(item: SavedStickerItem, filter: CollectionFilterMode): boolean {
  if (filter === 'all') return true;
  const hasJs = itemHasJs(item);
  return filter === 'html-css-js' ? hasJs : !hasJs;
}

function sortCollection(
  items: readonly SavedStickerItem[],
  mode: CollectionSortMode = 'newest',
): SavedStickerItem[] {
  const compareName = (a: SavedStickerItem, b: SavedStickerItem): number =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const compareNewest = (a: SavedStickerItem, b: SavedStickerItem): number =>
    b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || compareName(a, b);

  return [...items].sort((a, b) => {
    if (mode === 'oldest') {
      return a.updatedAt - b.updatedAt || a.createdAt - b.createdAt || compareName(a, b);
    }
    if (mode === 'name') {
      return compareName(a, b) || compareNewest(a, b);
    }
    return compareNewest(a, b);
  });
}

function loadCollection(): SavedStickerItem[] {
  try {
    const raw = localStorage.getItem(COLLECTION_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: SavedStickerItem[] = [];
    for (const entry of parsed) {
      const item = normalizeCollectionItem(entry);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    return sortCollection(out);
  } catch {
    return [];
  }
}

function persistCollection(items: readonly SavedStickerItem[]): boolean {
  try {
    localStorage.setItem(COLLECTION_STORAGE_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

function inferStickerName(html: string, count: number): string {
  const heading = /<(?:h[1-3]|title|strong)\b[^>]*>([\s\S]*?)<\/(?:h[1-3]|title|strong)>/i.exec(html)?.[1];
  if (heading) {
    const clean = heading.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (clean) return clean.length > 28 ? `${clean.slice(0, 27)}…` : clean;
  }
  return `Sticker #${count + 1}`;
}

function loadDraft(): SavedLabDraft {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SavedLabDraft>;
      if (typeof parsed.html === 'string' && typeof parsed.css === 'string' && typeof parsed.js === 'string') {
        return {
          html: parsed.html,
          css: parsed.css,
          js: parsed.js,
          externalCss: typeof parsed.externalCss === 'string' ? parsed.externalCss : '',
          externalJs: typeof parsed.externalJs === 'string' ? parsed.externalJs : '',
          presetId: typeof parsed.presetId === 'string' ? parsed.presetId : null,
          savedId: typeof parsed.savedId === 'string' ? parsed.savedId : null,
          settings: normalizeHtmlStickerSettings(parsed.settings),
        };
      }
    }
  } catch { /* ignore storage errors */ }
  const first = PRESETS[0];
  return {
    html: first.html,
    css: first.css,
    js: first.js,
    externalCss: first.externalCss ?? '',
    externalJs: first.externalJs ?? '',
    presetId: first.id,
    savedId: null,
    settings: normalizeHtmlStickerSettings(first.settings),
  };
}

function formatBytes(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function handleEditorTab(
  event: KeyboardEvent & { currentTarget: HTMLTextAreaElement },
  setter: (value: string) => void,
): void {
  if (event.key !== 'Tab') return;
  event.preventDefault();
  const el = event.currentTarget;
  const start = el.selectionStart ?? 0;
  const end = el.selectionEnd ?? 0;
  const next = `${el.value.slice(0, start)}  ${el.value.slice(end)}`;
  el.value = next;
  el.setSelectionRange(start + 2, start + 2);
  setter(next);
}

export const HtmlStickerLab: VoidComponent = () => {
  const initial = loadDraft();
  const initialCollection = loadCollection();
  const initialSaved = initial.savedId
    ? initialCollection.find((item) => item.id === initial.savedId) ?? null
    : null;

  const [html, setHtml] = createSignal(initial.html);
  const [css, setCss] = createSignal(initial.css);
  const [js, setJs] = createSignal(initial.js);
  const [externalCss, setExternalCss] = createSignal(initial.externalCss);
  const [externalJs, setExternalJs] = createSignal(initial.externalJs);
  const [debouncedJs, setDebouncedJs] = createSignal(initial.js);
  const [debouncedExternalJs, setDebouncedExternalJs] = createSignal(initial.externalJs);
  const [activePresetId, setActivePresetId] = createSignal<string | null>(initial.presetId);
  const [settings, setSettings] = createSignal<HtmlStickerSettings>(initial.settings);

  // Saved collection stored in localStorage on localhost
  const [collection, setCollection] = createSignal<SavedStickerItem[]>(initialCollection);
  const [collectionSort, setCollectionSortSignal] = createSignal<CollectionSortMode>(loadCollectionSort());
  const setCollectionSort = (mode: CollectionSortMode): void => {
    setCollectionSortSignal(mode);
    try { localStorage.setItem(COLLECTION_SORT_STORAGE_KEY, mode); } catch { /* ignore storage errors */ }
  };
  const [collectionFilter, setCollectionFilterSignal] = createSignal<CollectionFilterMode>(loadCollectionFilter());
  const setCollectionFilter = (mode: CollectionFilterMode): void => {
    setCollectionFilterSignal(mode);
    try { localStorage.setItem(COLLECTION_FILTER_STORAGE_KEY, mode); } catch { /* ignore storage errors */ }
  };
  const collectionCounts = createMemo(() => {
    const items = collection();
    let htmlCssJs = 0;
    for (const item of items) {
      if (itemHasJs(item)) htmlCssJs++;
    }
    return {
      all: items.length,
      'html-css': items.length - htmlCssJs,
      'html-css-js': htmlCssJs,
    };
  });
  const sortedCollection = createMemo(() => sortCollection(collection(), collectionSort()));
  const visibleCollection = createMemo(() => {
    const filter = collectionFilter();
    const items = sortedCollection();
    return filter === 'all' ? items : items.filter((item) => matchesCollectionFilter(item, filter));
  });
  const [activeSavedId, setActiveSavedId] = createSignal<string | null>(initialSaved?.id ?? null);
  const [saveName, setSaveName] = createSignal(initialSaved?.name ?? '');
  const [saveFeedback, setSaveFeedback] = createSignal<string | null>(null);
  const [storageWarning, setStorageWarning] = createSignal<string | null>(null);
  const [menuOpenId, setMenuOpenId] = createSignal<string | null>(null);
  const [renamingId, setRenamingId] = createSignal<string | null>(null);
  const [renameDraft, setRenameDraft] = createSignal('');
  let saveFeedbackTimer: number | undefined;
  let importFileEl: HTMLInputElement | undefined;
  const savedItemEls = new Map<string, HTMLElement>();

  const flashSaveFeedback = (msg: string): void => {
    setSaveFeedback(msg);
    clearTimeout(saveFeedbackTimer);
    saveFeedbackTimer = window.setTimeout(() => setSaveFeedback(null), 1600);
  };

  const commitCollection = (next: SavedStickerItem[], scrollToId?: string): void => {
    const sorted = sortCollection(next);
    setCollection(sorted);
    if (!persistCollection(sorted)) {
      setStorageWarning('Could not save to localStorage (storage quota may be full).');
    } else {
      setStorageWarning(null);
    }
    if (scrollToId) {
      const target = sorted.find((entry) => entry.id === scrollToId);
      if (target && !matchesCollectionFilter(target, collectionFilter())) {
        setCollectionFilter('all');
      }
      requestAnimationFrame(() => {
        savedItemEls.get(scrollToId)?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      });
    }
  };

  const activeSavedItem = createMemo(() => {
    const id = activeSavedId();
    return id ? collection().find((item) => item.id === id) ?? null : null;
  });

  const saveToCollection = (forceNew = false): void => {
    const hasContent = Boolean(
      html().trim() || css().trim() || js().trim() || externalCss().trim() || externalJs().trim(),
    );
    if (!hasContent) return;
    const now = Date.now();
    const existing = forceNew ? null : activeSavedItem();
    const chosenName = saveName().trim() || existing?.name || inferStickerName(html(), collection().length);
    const id = existing ? existing.id : makeStickerId();
    const item: SavedStickerItem = {
      id,
      name: chosenName,
      html: html(),
      css: css(),
      js: js(),
      externalCss: externalCss(),
      externalJs: externalJs(),
      settings: normalizeHtmlStickerSettings(settings()),
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    const next = existing
      ? collection().map((entry) => (entry.id === existing.id ? item : entry))
      : [item, ...collection()];
    setActivePresetId(null);
    setActiveSavedId(id);
    setSaveName(chosenName);
    commitCollection(next, id);
    flashSaveFeedback(existing ? 'Updated' : 'Saved');
  };

  const loadSavedItem = (item: SavedStickerItem): void => {
    clearTimeout(jsDebounceTimer);
    clearTimeout(extJsDebounceTimer);
    setMenuOpenId(null);
    setRenamingId(null);
    setActivePresetId(null);
    setActiveSavedId(item.id);
    setSaveName(item.name);
    setHtml(item.html);
    setCss(item.css);
    setJs(item.js);
    setExternalCss(item.externalCss);
    setExternalJs(item.externalJs);
    if (item.externalCss.trim()) setExtCssOpen(true);
    if (item.externalJs.trim()) setExtJsOpen(true);
    setSettings(normalizeHtmlStickerSettings(item.settings));
    setDebouncedJs(item.js);
    setDebouncedExternalJs(item.externalJs);
    setRunRev((r) => r + 1);
  };

  const overwriteSavedItem = (item: SavedStickerItem): void => {
    const now = Date.now();
    const updated: SavedStickerItem = {
      ...item,
      html: html(),
      css: css(),
      js: js(),
      externalCss: externalCss(),
      externalJs: externalJs(),
      settings: normalizeHtmlStickerSettings(settings()),
      updatedAt: now,
    };
    setMenuOpenId(null);
    setActivePresetId(null);
    setActiveSavedId(updated.id);
    setSaveName(updated.name);
    commitCollection(
      collection().map((entry) => (entry.id === updated.id ? updated : entry)),
      updated.id,
    );
    flashSaveFeedback('Updated');
  };

  const duplicateSavedItem = (item: SavedStickerItem): void => {
    const now = Date.now();
    const copy: SavedStickerItem = {
      ...item,
      id: makeStickerId(),
      name: `${item.name} copy`,
      createdAt: now,
      updatedAt: now,
    };
    setMenuOpenId(null);
    commitCollection([copy, ...collection()], copy.id);
    flashSaveFeedback('Duplicated');
  };

  const deleteSavedItem = (id: string): void => {
    setMenuOpenId(null);
    if (renamingId() === id) setRenamingId(null);
    if (activeSavedId() === id) {
      setActiveSavedId(null);
      setSaveName('');
    }
    commitCollection(collection().filter((entry) => entry.id !== id));
  };

  const commitRename = (id: string, value?: string): void => {
    if (renamingId() !== id) return;
    const nextName = (value ?? renameDraft()).trim();
    setRenamingId(null);
    if (!nextName) return;
    const now = Date.now();
    if (activeSavedId() === id) setSaveName(nextName);
    commitCollection(
      collection().map((entry) => (entry.id === id ? { ...entry, name: nextName, updatedAt: now } : entry)),
      id,
    );
  };

  const exportCollectionJson = (): void => {
    const payload = JSON.stringify({ version: 1, items: sortedCollection() }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ghost-cube-html-stickers.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const [jsonDragActive, setJsonDragActive] = createSignal(false);

  const isJsonFile = (file: File): boolean => (
    file.name.toLowerCase().endsWith('.json')
    || file.type === 'application/json'
    || file.type === 'text/json'
  );

  const extractCollectionItems = (parsed: unknown): unknown[] | null => {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as { items?: unknown };
      if (Array.isArray(rec.items)) return rec.items;
      if (normalizeCollectionItem(parsed)) return [parsed];
    }
    return null;
  };

  const importCollectionJsonFiles = async (files: FileList | readonly File[]): Promise<void> => {
    const all = Array.from(files);
    if (all.length === 0) return;
    const jsonFiles = all.filter(isJsonFile);
    if (jsonFiles.length === 0) {
      setStorageWarning('Drop a .json collection file to import.');
      return;
    }
    const byId = new Map(collection().map((item) => [item.id, item]));
    let added = 0;
    let invalidCount = 0;
    for (const file of jsonFiles) {
      try {
        const text = await file.text();
        const parsed = JSON.parse(text) as unknown;
        const list = extractCollectionItems(parsed);
        if (!list) {
          invalidCount++;
          continue;
        }
        for (const raw of list) {
          const item = normalizeCollectionItem(raw);
          if (item) {
            byId.set(item.id, item);
            added++;
          }
        }
      } catch {
        invalidCount++;
      }
    }
    if (added > 0) {
      commitCollection([...byId.values()]);
      flashSaveFeedback(`Imported ${added}`);
      if (invalidCount > 0) {
        setStorageWarning(`Imported ${added}; skipped ${invalidCount} invalid JSON ${invalidCount === 1 ? 'file' : 'files'}.`);
      }
    } else if (invalidCount > 0) {
      setStorageWarning(
        jsonFiles.length === 1
          ? 'Could not parse collection JSON file.'
          : 'Could not parse any dropped collection JSON files.',
      );
    } else {
      setStorageWarning('Collection JSON file contained no valid stickers.');
    }
  };

  const [autoRun, setAutoRun] = createSignal(true);
  const [runRev, setRunRev] = createSignal(0);
  const [overlay, setOverlay] = createSignal<OverlayMode>('lines');
  const [previewScale, setPreviewScale] = createSignal<PreviewScale>(1);
  const [canvasPreviewActive, setCanvasPreviewActive] = createSignal(false);
  const [canvasPreviewError, setCanvasPreviewError] = createSignal(false);
  const [canvasPreviewHas3d, setCanvasPreviewHas3d] = createSignal(false);
  const [runtimeError, setRuntimeError] = createSignal<string | null>(null);
  const [paintCount, setPaintCount] = createSignal(0);

  const [importOpen, setImportOpen] = createSignal(false);
  const [importText, setImportText] = createSignal('');
  const [importError, setImportError] = createSignal<string | null>(null);
  const [extCssOpen, setExtCssOpen] = createSignal(Boolean(initial.externalCss.trim()));
  const [extJsOpen, setExtJsOpen] = createSignal(Boolean(initial.externalJs.trim()));

  const htmlInCanvasSupported = isHtmlInCanvasSupported();

  const patchSettings = (patch: Partial<HtmlStickerSettings>): void => {
    setSettings((cur) => normalizeHtmlStickerSettings({ ...cur, ...patch }));
  };

  // Copy feedback
  const [copiedId, setCopiedId] = createSignal<string | null>(null);
  let copyTimer: number | undefined;
  const copyText = async (id: string, text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => setCopiedId(null), 1500);
    } catch { /* clipboard restricted */ }
  };

  // Theme synced with Ghost Cube's localStorage scheme
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const readScheme = (): 'light' | 'dark' => {
    const s = document.documentElement.dataset.scheme;
    return s === 'light' || s === 'dark' ? s : (systemDark.matches ? 'dark' : 'light');
  };
  const [scheme, setScheme] = createSignal<'light' | 'dark'>(readScheme());
  const toggleScheme = (): void => {
    const next = scheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.scheme = next;
    try { localStorage.setItem('ghost-cube-scheme', next); } catch { /* ignore */ }
    mockCube.state.scheme = next;
    previewCubeBinder?.sync(mockCube.state);
    mockCube.emit('scheme', { scheme: next });
    setScheme(next);
  };

  // Combined output HTML with <meta>, <link>, <style>, HTML, external <script src>, and inline <script>
  const combinedOutput = createMemo(() =>
    combineStickerHtml(html(), css(), js(), settings(), externalCss(), externalJs()),
  );
  const recognizedAsHtml = createMemo(() => {
    const out = combinedOutput();
    return !out || isHtmlMarkup(out);
  });
  const externalCssCount = createMemo(() => parseExternalCssUrls(externalCss()).length);
  const externalJsCount = createMemo(() => parseExternalJsUrls(externalJs()).length);
  const scaleRatioLabel = createMemo(() => {
    const vp = settings().viewport;
    return `${vp}×${vp} → ${STICKER_TEX_SIZE}px (${(STICKER_TEX_SIZE / vp).toFixed(2)}×)`;
  });

  // Persist draft to localStorage
  createEffect(
    () => ({
      html: html(),
      css: css(),
      js: js(),
      externalCss: externalCss(),
      externalJs: externalJs(),
      presetId: activePresetId(),
      savedId: activeSavedId(),
      settings: settings(),
    }),
    (draft) => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(draft));
      } catch { /* ignore */ }
    },
  );

  // Debounce JS execution while typing when autoRun is enabled
  let jsDebounceTimer: number | undefined;
  let extJsDebounceTimer: number | undefined;
  createEffect(
    () => ({ code: js(), auto: autoRun() }),
    ({ code, auto }) => {
      clearTimeout(jsDebounceTimer);
      if (!auto) return;
      jsDebounceTimer = window.setTimeout(() => {
        setDebouncedJs(code);
      }, 280);
    },
  );
  createEffect(
    () => ({ urls: externalJs(), auto: autoRun() }),
    ({ urls, auto }) => {
      clearTimeout(extJsDebounceTimer);
      if (!auto) return;
      extJsDebounceTimer = window.setTimeout(() => {
        setDebouncedExternalJs(urls);
      }, 450);
    },
  );

  // Isolated ShadowRoot live preview using the shared CodePen compatibility pipeline
  let previewHostEl: HTMLDivElement | undefined;
  let previewShadow: ShadowRoot | null = null;
  let previewMo: MutationObserver | null = null;
  let disposePreviewProperties: (() => void) | null = null;
  let disposePreviewScripts: (() => void) | null = null;
  let disposePreviewCubeApi: (() => void) | null = null;
  let previewCubeBinder: HtmlCubeStateBinder | null = null;
  let previewCanvas: ReturnType<typeof attachStickerPreviewCanvas> = null;
  const [usesContinuousCss, setUsesContinuousCss] = createSignal(false);
  const mockCube = createMockStickerCubeController({ scheme: readScheme() });

  const checkCanvasPreviewDepth = (): void => {
    const root = previewShadow?.getElementById('html-sticker-root');
    if (!previewCanvas || !root) {
      setCanvasPreviewHas3d(false);
      return;
    }
    const preservesDepth = (element: Element): boolean => getComputedStyle(element).transformStyle === 'preserve-3d';
    setCanvasPreviewHas3d(preservesDepth(root) || Array.from(root.querySelectorAll('*')).some(preservesDepth));
  };

  const countPaint = (): void => {
    setPaintCount((n) => n + 1);
  };
  const selectPreviewCanvas = (enabled: boolean): void => {
    if (enabled === canvasPreviewActive() || !previewHostEl) return;
    setCanvasPreviewError(false);
    setPaintCount(0);
    if (enabled) {
      previewCanvas = attachStickerPreviewCanvas(previewHostEl, countPaint, () => {
        selectPreviewCanvas(false);
        setCanvasPreviewError(true);
      });
      if (!previewCanvas) setCanvasPreviewError(true);
    } else {
      previewCanvas?.dispose();
      previewCanvas = null;
    }
    setCanvasPreviewActive(!!previewCanvas);
    checkCanvasPreviewDepth();
  };

  const cleanupPreviewRuntime = (): void => {
    previewMo?.disconnect();
    previewMo = null;
    disposePreviewScripts?.();
    disposePreviewScripts = null;
    disposePreviewCubeApi?.();
    disposePreviewCubeApi = null;
    previewCubeBinder = null;
    disposePreviewProperties?.();
    disposePreviewProperties = null;
  };

  const renderPreview = (
    htmlCode: string,
    cssCode: string,
    jsCode: string,
    extCss: string,
    extJs: string,
    cfg: HtmlStickerSettings,
  ): void => {
    if (!previewHostEl) return;
    if (!previewShadow) {
      previewShadow = previewHostEl.attachShadow({ mode: 'open' });
    }
    const shadow = previewShadow;
    cleanupPreviewRuntime();
    setRuntimeError(null);

    const bumpPaint = (): void => {
      if (previewCanvas) previewCanvas.requestPaint();
      else countPaint();
    };

    const previewMarkup = combineStickerHtml(htmlCode, cssCode, '', cfg, extCss);
    const mounted = mountHtmlStickerIntoShadow(shadow, previewMarkup, {
      allowScripts: false,
      mirrorRegisteredProperties: true,
      settingsOverride: cfg,
      interactiveScrollSurface: true,
      onAsyncUpdate: () => {
        bumpPaint();
        if (previewCanvas) checkCanvasPreviewDepth();
      },
    });
    disposePreviewProperties = mounted.disposeProperties;
    if (previewCanvas) checkCanvasPreviewDepth();

    const usedCont = detectContinuousCubeCssVars(previewMarkup);
    setUsesContinuousCss(usedCont.size > 0);
    previewCubeBinder = createHtmlCubeStateBinder(
      [previewHostEl, mounted.htmlEl, mounted.rootEl],
      mounted.htmlEl,
      usedCont,
    );
    previewCubeBinder.sync(mockCube.state);

    previewMo = new MutationObserver(() => bumpPaint());
    previewMo.observe(shadow, { subtree: true, childList: true, attributes: true, characterData: true });

    const extScripts = parseExternalJsUrls(extJs);
    const trimmedJs = jsCode.trim();
    const inlineScripts = trimmedJs ? [trimmedJs] : [];
    if (extScripts.length === 0 && inlineScripts.length === 0) return;

    const scopedCube = mockCube.createScopedApi();
    disposePreviewCubeApi = scopedCube.dispose;
    disposePreviewScripts = runHtmlStickerScripts(shadow, mounted, inlineScripts, {
      externalScripts: extScripts,
      onRequestPaint: bumpPaint,
      cubeApi: scopedCube.api,
      onError: (err) => {
        setRuntimeError(err instanceof Error ? err.message : String(err));
      },
    });
  };

  // Only remount the Shadow DOM when DOM-affecting settings change (toggling `fit` only scales the frame).
  const previewSettingsKey = createMemo(() => {
    const s = settings();
    return `${s.viewport}|${s.aliasRoot}|${s.mapViewportUnits}|${s.scroll}|${s.scheme}|${s.reset}`;
  });

  createEffect(
    () => ({
      h: html(),
      c: css(),
      j: debouncedJs(),
      e: externalCss(),
      ej: debouncedExternalJs(),
      sk: previewSettingsKey(),
      rev: runRev(),
    }),
    ({ h, c, j, e, ej }) => {
      renderPreview(h, c, j, e, ej, settings());
    },
  );

  onSettled(() => {
    const onDocPointerDown = (event: PointerEvent): void => {
      if (!menuOpenId()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-saved-menu]')) return;
      setMenuOpenId(null);
    };
    const onDocKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && menuOpenId()) setMenuOpenId(null);
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === COLLECTION_STORAGE_KEY) setCollection(loadCollection());
    };
    const hasDraggedFiles = (dt: DataTransfer | null): boolean => (
      Boolean(dt && Array.from(dt.types).includes('Files'))
    );
    let dragDepth = 0;
    const onWinDragEnter = (event: DragEvent): void => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth++;
      setJsonDragActive(true);
    };
    const onWinDragOver = (event: DragEvent): void => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      if (!jsonDragActive()) setJsonDragActive(true);
    };
    const onWinDragLeave = (event: DragEvent): void => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setJsonDragActive(false);
    };
    const onWinDrop = (event: DragEvent): void => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth = 0;
      setJsonDragActive(false);
      const files = event.dataTransfer?.files;
      if (files && files.length > 0) {
        void importCollectionJsonFiles(files);
      }
    };
    const resetFileDrag = (): void => {
      dragDepth = 0;
      setJsonDragActive(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    document.addEventListener('keydown', onDocKeyDown);
    window.addEventListener('storage', onStorage);
    window.addEventListener('dragenter', onWinDragEnter);
    window.addEventListener('dragover', onWinDragOver);
    window.addEventListener('dragleave', onWinDragLeave);
    window.addEventListener('drop', onWinDrop);
    window.addEventListener('dragend', resetFileDrag);
    window.addEventListener('blur', resetFileDrag);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('keydown', onDocKeyDown);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('dragenter', onWinDragEnter);
      window.removeEventListener('dragover', onWinDragOver);
      window.removeEventListener('dragleave', onWinDragLeave);
      window.removeEventListener('drop', onWinDrop);
      window.removeEventListener('dragend', resetFileDrag);
      window.removeEventListener('blur', resetFileDrag);
      clearTimeout(copyTimer);
      clearTimeout(saveFeedbackTimer);
      clearTimeout(jsDebounceTimer);
      clearTimeout(extJsDebounceTimer);
      cleanupPreviewRuntime();
      previewCanvas?.dispose();
    };
  });

  const applyPreset = (preset: StickerPreset): void => {
    clearTimeout(jsDebounceTimer);
    clearTimeout(extJsDebounceTimer);
    setActivePresetId(preset.id);
    setActiveSavedId(null);
    setSaveName('');
    setHtml(preset.html);
    setCss(preset.css);
    setJs(preset.js);
    const extCss = preset.externalCss ?? '';
    const extJs = preset.externalJs ?? '';
    setExternalCss(extCss);
    setExternalJs(extJs);
    if (extCss.trim()) setExtCssOpen(true);
    if (extJs.trim()) setExtJsOpen(true);
    setSettings(normalizeHtmlStickerSettings(preset.settings));
    setDebouncedJs(preset.js);
    setDebouncedExternalJs(extJs);
    setRunRev((r) => r + 1);
  };

  const triggerManualRun = (): void => {
    clearTimeout(jsDebounceTimer);
    clearTimeout(extJsDebounceTimer);
    setDebouncedJs(js());
    setDebouncedExternalJs(externalJs());
    setRunRev((r) => r + 1);
  };

  const applyImportSplit = (rawOverride?: string): void => {
    const raw = (rawOverride ?? importText()).trim();
    if (!raw) return;
    const parts = splitCombinedHtml(raw);
    clearTimeout(jsDebounceTimer);
    clearTimeout(extJsDebounceTimer);
    setActivePresetId(null);
    setActiveSavedId(null);
    if (parts.title) setSaveName(parts.title);
    setHtml(parts.html);
    setCss(parts.css);
    setJs(parts.js);
    setExternalCss(parts.externalCss);
    setExternalJs(parts.externalJs);
    if (parts.externalCss) setExtCssOpen(true);
    if (parts.externalJs) setExtJsOpen(true);
    setSettings(parts.settings);
    setDebouncedJs(parts.js);
    setDebouncedExternalJs(parts.externalJs);
    setRunRev((r) => r + 1);
    setImportOpen(false);
    setImportText('');
    setImportError(null);
  };

  const pasteFromClipboard = async (): Promise<void> => {
    setImportError(null);
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setImportError('Clipboard is empty — copy an HTML page first or paste into the box below.');
        return;
      }
      applyImportSplit(text);
    } catch {
      setImportError('Clipboard read was blocked — press Cmd/Ctrl+V into the box below instead.');
    }
  };

  const htmlHasFullDoc = createMemo(() => isFullHtmlDocument(html()));

  const stagePx = createMemo(() => Math.round(STICKER_TEX_SIZE * previewScale()));

  return (
    <div class="min-h-screen text-ink text-[14px] leading-[1.45]">
      <header class="flex flex-wrap items-center justify-between gap-[12px] px-[20px] py-[14px] border-b border-line bg-raised">
        <div class="flex flex-wrap items-center gap-[10px]">
          <span class="px-[6px] py-[2px] rounded-[5px] bg-[#d9822b] text-white text-[0.68rem] font-bold tracking-[0.06em] uppercase">
            Dev
          </span>
          <h1 class="m-0 text-[1rem] font-[650]">HTML Sticker Lab</h1>
          <span
            class={[
              'px-[8px] py-[2px] rounded-full text-[0.72rem] font-[600] border',
              htmlInCanvasSupported
                ? 'border-[color-mix(in_oklab,var(--good)_45%,transparent)] bg-[color-mix(in_oklab,var(--good)_10%,transparent)] text-good'
                : 'border-[color-mix(in_oklab,var(--warn)_45%,transparent)] bg-[color-mix(in_oklab,var(--warn)_10%,transparent)] text-[var(--warn)]',
            ]}
          >
            {htmlInCanvasSupported ? 'HTML-in-Canvas ready' : 'HTML-in-Canvas flag off'}
          </span>
        </div>
        <div class="flex flex-wrap items-center gap-[12px]">
          <a href="./" class="text-muted no-underline font-[550] hover:text-ink">
            ← Ghost Cube
          </a>
          <a href="./dev-gradients.html" class="text-muted no-underline font-[550] hover:text-ink">
            Gradient Lab
          </a>
          <a href="./dev-shader-stickers.html" class="text-muted no-underline font-[550] hover:text-ink">
            Shader Lab
          </a>
          <button type="button" class={ACTION_BTN_CLS} onClick={toggleScheme}>
            {scheme() === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
        </div>
      </header>

      <main class="max-w-[1260px] mx-auto px-[20px] pt-[18px] pb-[36px] grid gap-[16px]">
        {/* Presets, CodePen Compat Settings & 3-Pane Code Inputs */}
        <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-[10px] mb-[12px] pb-[10px] border-b border-line">
            <div class="flex flex-wrap items-center gap-x-[8px] gap-y-[6px]">
              <span class="text-[0.78rem] text-muted mr-[2px]">Presets</span>
              <div class="flex flex-wrap items-center gap-[6px]" role="group" aria-label="HTML sticker presets">
                <For each={PRESETS}>
                  {(preset) => (
                    <button
                      type="button"
                      aria-pressed={ariaBool(activePresetId() === preset.id)}
                      class={PILL_BTN_CLS}
                      onClick={() => applyPreset(preset)}
                    >
                      {preset.name}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-[6px]">
              <button
                type="button"
                id="lab-ext-css-btn"
                aria-pressed={ariaBool(extCssOpen())}
                class={ACTION_BTN_CLS}
                onClick={() => setExtCssOpen((v) => !v)}
              >
                External CSS{externalCssCount() > 0 ? ` (${externalCssCount()})` : ''}
              </button>
              <button
                type="button"
                id="lab-ext-js-btn"
                aria-pressed={ariaBool(extJsOpen())}
                class={ACTION_BTN_CLS}
                onClick={() => setExtJsOpen((v) => !v)}
              >
                External JS{externalJsCount() > 0 ? ` (${externalJsCount()})` : ''}
              </button>
              <button
                type="button"
                id="lab-paste-html-btn"
                aria-pressed={ariaBool(importOpen())}
                class={ACTION_BTN_CLS}
                onClick={() => {
                  setImportError(null);
                  setImportOpen((v) => !v);
                }}
              >
                {importOpen() ? 'Close Paste' : 'Paste HTML'}
              </button>
              <button
                type="button"
                class={ACTION_BTN_CLS}
                onClick={() => {
                  clearTimeout(jsDebounceTimer);
                  clearTimeout(extJsDebounceTimer);
                  setActivePresetId(null);
                  setActiveSavedId(null);
                  setSaveName('');
                  setHtml('');
                  setCss('');
                  setJs('');
                  setExternalCss('');
                  setExternalJs('');
                  setSettings({ ...DEFAULT_HTML_STICKER_SETTINGS });
                  setDebouncedJs('');
                  setDebouncedExternalJs('');
                  setRunRev((r) => r + 1);
                }}
              >
                Clear All
              </button>
            </div>
          </div>

          {/* Localhost Saved Collection Bar */}
          <div
            id="lab-collection-bar"
            class="grid gap-[8px] mb-[12px] pb-[12px] border-b border-line"
          >
            <div class="flex flex-wrap items-center justify-between gap-[8px]">
              <div class="flex flex-wrap items-center gap-[6px] min-w-0">
                <span class="text-[0.76rem] font-semibold text-muted mr-[2px]">
                  Collection{collection().length > 0 ? ` (${collection().length})` : ''}
                </span>
                <input
                  id="lab-save-name"
                  type="text"
                  placeholder="Sticker name…"
                  aria-label="Sticker collection item name"
                  value={saveName()}
                  onInput={(e) => setSaveName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      saveToCollection(false);
                    }
                  }}
                  class="w-[190px] max-w-full px-[9px] py-[4px] rounded-[8px] border border-line bg-well text-ink text-[0.78rem] outline-none focus:border-accent focus:bg-surface placeholder:text-muted"
                />
                <button
                  type="button"
                  id="lab-save-btn"
                  data-copied={saveFeedback() ? 'true' : undefined}
                  class={ACTION_BTN_CLS}
                  disabled={!html().trim() && !css().trim() && !js().trim() && !externalCss().trim() && !externalJs().trim()}
                  onClick={() => saveToCollection(false)}
                >
                  {saveFeedback() ?? (activeSavedItem() ? 'Update' : 'Save')}
                </button>
                <Show when={activeSavedItem()}>
                  <button
                    type="button"
                    id="lab-save-new-btn"
                    class={ACTION_BTN_CLS}
                    onClick={() => saveToCollection(true)}
                  >
                    Save as New
                  </button>
                </Show>
              </div>

              <div class="flex flex-wrap items-center gap-[6px]">
                <input
                  ref={(el) => { importFileEl = el; }}
                  type="file"
                  accept="application/json,.json"
                  multiple
                  class="hidden"
                  onChange={(e) => {
                    const files = e.currentTarget.files;
                    if (files && files.length > 0) void importCollectionJsonFiles(files);
                    e.currentTarget.value = '';
                  }}
                />
                <button
                  type="button"
                  class={ACTION_BTN_CLS}
                  disabled={collection().length === 0}
                  onClick={exportCollectionJson}
                >
                  Export JSON
                </button>
                <button
                  type="button"
                  id="lab-import-json-btn"
                  title="Click or drag & drop a .json collection file anywhere on the page"
                  class={ACTION_BTN_CLS}
                  onClick={() => importFileEl?.click()}
                >
                  Import JSON
                </button>
              </div>
            </div>

            <Show when={storageWarning()}>
              {(msg) => (
                <div class="px-[10px] py-[6px] rounded-[8px] border border-[color-mix(in_oklab,var(--warn)_45%,transparent)] bg-[color-mix(in_oklab,var(--warn)_10%,transparent)] text-[var(--warn)] text-[0.76rem]">
                  {msg()}
                </div>
              )}
            </Show>

            <Show
              when={collection().length > 0}
              fallback={
                <p class="m-0 text-[0.75rem] text-muted">
                  No saved stickers yet — click <strong>Save</strong> to store your HTML, CSS, JS &amp; settings in localhost storage, or drag &amp; drop an exported <code>.json</code> file anywhere here to import.
                </p>
              }
            >
              <div class="flex flex-wrap items-center gap-x-[16px] gap-y-[6px]">
                <div
                  id="lab-collection-filter"
                  class="flex flex-wrap items-center gap-[5px]"
                  role="group"
                  aria-label="Filter saved collection"
                >
                  <span class="text-[0.74rem] font-semibold text-muted mr-[2px]">Filter</span>
                  <For each={COLLECTION_FILTER_OPTIONS}>
                    {(opt) => (
                      <button
                        type="button"
                        id={`lab-filter-${opt.key}`}
                        aria-pressed={ariaBool(collectionFilter() === opt.key)}
                        title={opt.title}
                        class={PILL_BTN_CLS}
                        onClick={() => setCollectionFilter(opt.key)}
                      >
                        {opt.label} ({collectionCounts()[opt.key]})
                      </button>
                    )}
                  </For>
                </div>

                <div
                  id="lab-collection-sort"
                  class="flex flex-wrap items-center gap-[5px]"
                  role="group"
                  aria-label="Sort saved collection"
                >
                  <span class="text-[0.74rem] font-semibold text-muted mr-[2px]">Sort</span>
                  <For each={COLLECTION_SORT_OPTIONS}>
                    {(opt) => (
                      <button
                        type="button"
                        id={`lab-sort-${opt.key}`}
                        aria-pressed={ariaBool(collectionSort() === opt.key)}
                        title={opt.title}
                        class={PILL_BTN_CLS}
                        onClick={() => setCollectionSort(opt.key)}
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <Show
                when={visibleCollection().length > 0}
                fallback={
                  <div class="flex flex-wrap items-center gap-[8px] text-[0.75rem] text-muted">
                    <span>
                      No {collectionFilter() === 'html-css' ? 'HTML/CSS' : 'HTML/CSS/JS'} stickers in collection.
                    </span>
                    <button
                      type="button"
                      class={PILL_BTN_CLS}
                      onClick={() => setCollectionFilter('all')}
                    >
                      Show all
                    </button>
                  </div>
                }
              >
                <div
                  id="lab-collection-list"
                  class="flex flex-wrap items-center gap-[6px]"
                  role="list"
                  aria-label="Saved HTML sticker collection"
                >
                  <For each={visibleCollection()}>
                  {(item) => {
                    const isActive = () => activeSavedId() === item.id;
                    const isMenuOpen = () => menuOpenId() === item.id;
                    const isRenaming = () => renamingId() === item.id;
                    const hasJs = () => itemHasJs(item);
                    const itemOutput = () => combineStickerHtml(
                      item.html,
                      item.css,
                      item.js,
                      item.settings,
                      item.externalCss,
                      item.externalJs,
                    );
                    const metaLabel = () => {
                      const tags: string[] = [hasJs() ? 'HTML/CSS/JS' : 'HTML/CSS', `${item.settings.viewport}px`];
                      if (item.settings.fit === 'body') tags.push('body');
                      if (item.settings.scroll) tags.push('scroll');
                      return tags.join(' · ');
                    };
                    return (
                      <div
                        ref={(el) => {
                          savedItemEls.set(item.id, el);
                        }}
                        role="listitem"
                        data-saved-id={item.id}
                        data-kind={hasJs() ? 'html-css-js' : 'html-css'}
                        class={[
                          'relative inline-flex items-center rounded-full border transition-colors duration-150',
                          isActive()
                            ? 'bg-ink border-ink text-ink-inverse'
                            : 'bg-well border-line text-ink hover:border-line-strong',
                        ]}
                      >
                        <Show
                          when={!isRenaming()}
                          fallback={
                            <input
                              type="text"
                              aria-label="Rename saved sticker"
                              value={renameDraft()}
                              ref={(el) => {
                                requestAnimationFrame(() => {
                                  el.focus();
                                  el.select();
                                });
                              }}
                              onInput={(e) => setRenameDraft(e.currentTarget.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitRename(item.id, e.currentTarget.value);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  setRenamingId(null);
                                }
                              }}
                              onBlur={(e) => commitRename(item.id, e.currentTarget.value)}
                              class="w-[140px] px-[10px] py-[3px] rounded-full bg-surface text-ink text-[0.76rem] outline-none"
                            />
                          }
                        >
                          <button
                            type="button"
                            aria-pressed={ariaBool(isActive())}
                            title={`Load "${item.name}" · Updated ${new Date(item.updatedAt).toLocaleString()}`}
                            class="inline-flex items-center gap-[6px] pl-[11px] pr-[6px] py-[4px] border-0 bg-transparent text-inherit text-[0.78rem] font-[550] cursor-pointer"
                            onClick={() => loadSavedItem(item)}
                          >
                            <span class="max-w-[180px] truncate">{item.name}</span>
                            <span class={isActive() ? 'text-[0.68rem] font-mono opacity-75' : 'text-[0.68rem] font-mono text-muted'}>
                              {metaLabel()}
                            </span>
                          </button>

                          <div class="relative inline-flex" data-saved-menu="true">
                            <button
                              type="button"
                              aria-label={`Actions for ${item.name}`}
                              aria-haspopup="menu"
                              aria-expanded={ariaBool(isMenuOpen())}
                              class={[
                                'w-[24px] h-[24px] mr-[2px] rounded-full border-0 bg-transparent text-inherit inline-grid place-items-center cursor-pointer text-[0.9rem] leading-none',
                                isActive() ? 'hover:bg-white/15' : 'text-muted hover:text-ink hover:bg-black/5',
                              ]}
                              onClick={(e) => {
                                e.stopPropagation();
                                setMenuOpenId((cur) => (cur === item.id ? null : item.id));
                              }}
                            >
                              ⋯
                            </button>

                            <Show when={isMenuOpen()}>
                              <div
                                role="menu"
                                data-saved-menu="true"
                                class="absolute right-0 top-[calc(100%+5px)] z-30 min-w-[155px] p-[4px] rounded-[10px] border border-line bg-surface text-ink shadow-[0_10px_28px_rgba(0,0,0,0.22)] grid gap-[2px]"
                              >
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="w-full text-left px-[10px] py-[6px] rounded-[7px] border-0 bg-transparent text-ink text-[0.78rem] cursor-pointer hover:bg-well"
                                  onClick={() => {
                                    void copyText(`saved-${item.id}`, itemOutput());
                                    setMenuOpenId(null);
                                    flashSaveFeedback('Copied HTML');
                                  }}
                                >
                                  Copy HTML
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="w-full text-left px-[10px] py-[6px] rounded-[7px] border-0 bg-transparent text-ink text-[0.78rem] cursor-pointer hover:bg-well"
                                  onClick={() => overwriteSavedItem(item)}
                                >
                                  Overwrite with current
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="w-full text-left px-[10px] py-[6px] rounded-[7px] border-0 bg-transparent text-ink text-[0.78rem] cursor-pointer hover:bg-well"
                                  onClick={() => {
                                    setMenuOpenId(null);
                                    setRenameDraft(item.name);
                                    setRenamingId(item.id);
                                  }}
                                >
                                  Rename
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="w-full text-left px-[10px] py-[6px] rounded-[7px] border-0 bg-transparent text-ink text-[0.78rem] cursor-pointer hover:bg-well"
                                  onClick={() => duplicateSavedItem(item)}
                                >
                                  Duplicate
                                </button>
                                <div class="my-[2px] border-t border-line" />
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="w-full text-left px-[10px] py-[6px] rounded-[7px] border-0 bg-transparent text-danger text-[0.78rem] cursor-pointer hover:bg-[color-mix(in_oklab,var(--danger)_10%,transparent)]"
                                  onClick={() => deleteSavedItem(item.id)}
                                >
                                  Delete
                                </button>
                              </div>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                  </For>
                </div>
              </Show>
            </Show>
          </div>

          {/* CodePen / Viewport Compatibility Settings */}
          <div
            id="lab-compat-bar"
            class="flex flex-wrap items-center gap-x-[16px] gap-y-[10px] mb-[12px] pb-[12px] border-b border-line"
          >
            <div class="flex flex-wrap items-center gap-[6px]" role="group" aria-label="Virtual viewport scaling">
              <span class="text-[0.76rem] font-semibold text-muted mr-[2px]">Viewport</span>
              <For each={HTML_STICKER_VIEWPORT_PRESETS}>
                {(vp) => (
                  <button
                    type="button"
                    aria-pressed={ariaBool(settings().viewport === vp)}
                    class={PILL_BTN_CLS}
                    onClick={() => patchSettings({ viewport: vp })}
                  >
                    {vp}
                  </button>
                )}
              </For>
              <label class="inline-flex items-center gap-[4px] ml-[2px] text-[0.74rem] text-muted">
                <input
                  id="lab-viewport-input"
                  type="number"
                  min={HTML_STICKER_VIEWPORT_MIN}
                  max={HTML_STICKER_VIEWPORT_MAX}
                  step="20"
                  aria-label="Custom viewport width in pixels"
                  value={settings().viewport}
                  onInput={(e) => {
                    const n = Number(e.currentTarget.value);
                    if (Number.isFinite(n) && n >= HTML_STICKER_VIEWPORT_MIN) {
                      patchSettings({ viewport: n });
                    }
                  }}
                  onBlur={(e) => {
                    const n = Number(e.currentTarget.value);
                    patchSettings({ viewport: Number.isFinite(n) ? n : DEFAULT_HTML_STICKER_SETTINGS.viewport });
                  }}
                  class="pe-num w-[62px] px-[7px] py-[3px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.76rem] outline-none focus:border-accent"
                />
                <span class="font-mono text-[0.72rem]">px</span>
              </label>
              <span class="text-[0.72rem] font-mono text-muted ml-[2px]">{scaleRatioLabel()}</span>
            </div>

            <div class="flex flex-wrap items-center gap-[5px]" role="group" aria-label="HTML sticker edge fit">
              <span class="text-[0.76rem] font-semibold text-muted mr-[2px]">Fit</span>
              <For each={FIT_OPTIONS}>
                {(opt) => (
                  <button
                    type="button"
                    id={`lab-fit-${opt.key}`}
                    aria-pressed={ariaBool(settings().fit === opt.key)}
                    title={opt.title}
                    class={PILL_BTN_CLS}
                    onClick={() => patchSettings({ fit: opt.key })}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>

            <div class="flex flex-wrap items-center gap-[6px]" role="group" aria-label="CodePen compatibility toggles">
              <span class="text-[0.76rem] font-semibold text-muted mr-[2px]">Compat</span>
              <button
                type="button"
                id="lab-toggle-alias"
                aria-pressed={ariaBool(settings().aliasRoot)}
                title="Alias :root, html, and body CSS selectors plus document.body / documentElement in JS"
                class={PILL_BTN_CLS}
                onClick={() => patchSettings({ aliasRoot: !settings().aliasRoot })}
              >
                Alias :root/body
              </button>
              <button
                type="button"
                id="lab-toggle-vunits"
                aria-pressed={ariaBool(settings().mapViewportUnits)}
                title="Resolve CSS viewport units and window.innerWidth/innerHeight against the virtual viewport"
                class={PILL_BTN_CLS}
                onClick={() => patchSettings({ mapViewportUnits: !settings().mapViewportUnits })}
              >
                Map vw/vh
              </button>
              <button
                type="button"
                id="lab-toggle-scroll"
                aria-pressed={ariaBool(settings().scroll)}
                title="Allow scrolling overflowing content inside the sticker (mouse wheel works on preview & 3D cube)"
                class={PILL_BTN_CLS}
                onClick={() => patchSettings({ scroll: !settings().scroll })}
              >
                Scroll
              </button>
              <button
                type="button"
                id="lab-toggle-reset"
                aria-pressed={ariaBool(settings().reset)}
                title="Apply default box-sizing: border-box and root margin: 0"
                class={PILL_BTN_CLS}
                onClick={() => patchSettings({ reset: !settings().reset })}
              >
                Reset CSS
              </button>
            </div>

            <div class="flex flex-wrap items-center gap-[5px]" role="group" aria-label="Sticker base color scheme">
              <span class="text-[0.76rem] font-semibold text-muted mr-[2px]">Scheme</span>
              <For each={SCHEME_OPTIONS}>
                {(opt) => (
                  <button
                    type="button"
                    aria-pressed={ariaBool(settings().scheme === opt.key)}
                    class={PILL_BTN_CLS}
                    onClick={() => patchSettings({ scheme: opt.key })}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
          </div>

          <Show when={extCssOpen()}>
            <div class="mb-[12px] p-[12px] rounded-[10px] border border-line bg-well grid gap-[6px]">
              <div class="flex flex-wrap items-center justify-between gap-[8px]">
                <label for="lab-ext-css-input" class="text-[0.78rem] font-semibold text-muted">
                  External Stylesheet URLs (one per line — emitted as <code>&lt;link rel=&quot;stylesheet&quot;&gt;</code>)
                </label>
                <Show when={externalCss().trim().length > 0}>
                  <button
                    type="button"
                    class="border-0 bg-transparent p-0 text-muted hover:text-ink cursor-pointer text-[0.74rem]"
                    onClick={() => setExternalCss('')}
                  >
                    Clear URLs
                  </button>
                </Show>
              </div>
              <textarea
                id="lab-ext-css-input"
                rows="2"
                spellcheck="false"
                placeholder="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap"
                value={externalCss()}
                onInput={(e) => setExternalCss(e.currentTarget.value)}
                class="w-full p-[9px] rounded-[8px] border border-line bg-surface text-ink font-mono text-[12px] leading-[1.45] resize-y outline-none focus:border-accent"
              />
            </div>
          </Show>

          <Show when={extJsOpen()}>
            <div class="mb-[12px] p-[12px] rounded-[10px] border border-line bg-well grid gap-[6px]">
              <div class="flex flex-wrap items-center justify-between gap-[8px]">
                <label for="lab-ext-js-input" class="text-[0.78rem] font-semibold text-muted">
                  External Script URLs (one per line — emitted as <code>&lt;script src=&quot;...&quot;&gt;</code>; accepts URLs or <code>&lt;script&gt;</code> tags)
                </label>
                <Show when={externalJs().trim().length > 0}>
                  <button
                    type="button"
                    class="border-0 bg-transparent p-0 text-muted hover:text-ink cursor-pointer text-[0.74rem]"
                    onClick={() => {
                      clearTimeout(extJsDebounceTimer);
                      setActivePresetId(null);
                      setExternalJs('');
                      setDebouncedExternalJs('');
                    }}
                  >
                    Clear URLs
                  </button>
                </Show>
              </div>
              <textarea
                id="lab-ext-js-input"
                rows="2"
                spellcheck="false"
                placeholder={'https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js\nhttps://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/ScrollTrigger.min.js'}
                value={externalJs()}
                onInput={(e) => {
                  setActivePresetId(null);
                  setExternalJs(e.currentTarget.value);
                }}
                onBlur={() => {
                  if (autoRun() && debouncedExternalJs() !== externalJs()) {
                    clearTimeout(extJsDebounceTimer);
                    setDebouncedExternalJs(externalJs());
                  }
                }}
                class="w-full p-[9px] rounded-[8px] border border-line bg-surface text-ink font-mono text-[12px] leading-[1.45] resize-y outline-none focus:border-accent"
              />
            </div>
          </Show>

          <Show when={importOpen()}>
            <div class="mb-[12px] p-[12px] rounded-[10px] border border-dashed border-line-strong bg-well grid gap-[8px]">
              <div class="flex flex-wrap items-center justify-between gap-[8px]">
                <span class="text-[0.8rem] font-semibold">
                  Paste full HTML page or sticker HTML (extracts <code>&lt;link&gt;</code>, <code>&lt;style&gt;</code>, <code>&lt;body&gt;</code>, <code>&lt;script src&gt;</code> &amp; <code>&lt;script&gt;</code>)
                </span>
                <div class="flex flex-wrap items-center gap-[6px]">
                  <button
                    type="button"
                    id="lab-paste-clipboard-btn"
                    class={ACTION_BTN_CLS}
                    onClick={() => void pasteFromClipboard()}
                  >
                    Paste from Clipboard
                  </button>
                  <button
                    type="button"
                    id="lab-import-split-btn"
                    class={ACTION_BTN_CLS}
                    disabled={!importText().trim()}
                    onClick={() => applyImportSplit()}
                  >
                    Split into Editors
                  </button>
                </div>
              </div>
              <Show when={importError()}>
                {(msg) => (
                  <div class="px-[10px] py-[6px] rounded-[8px] border border-[color-mix(in_oklab,var(--warn)_45%,transparent)] bg-[color-mix(in_oklab,var(--warn)_10%,transparent)] text-[var(--warn)] text-[0.76rem]">
                    {msg()}
                  </div>
                )}
              </Show>
              <textarea
                id="lab-import-input"
                rows="6"
                spellcheck="false"
                ref={(el) => {
                  requestAnimationFrame(() => el.focus());
                }}
                placeholder={'<!DOCTYPE html>\n<html>\n<head>\n  <link rel="stylesheet" href="...">\n  <style>...</style>\n</head>\n<body>\n  <div>...</div>\n  <script src="..."></script>\n  <script type="module">...</script>\n</body>\n</html>'}
                value={importText()}
                onInput={(e) => {
                  setImportError(null);
                  setImportText(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && importText().trim()) {
                    e.preventDefault();
                    applyImportSplit();
                  }
                }}
                class="w-full p-[10px] rounded-[8px] border border-line bg-surface text-ink font-mono text-[12px] leading-[1.45] resize-y outline-none focus:border-accent"
              />
            </div>
          </Show>

          <Show when={htmlHasFullDoc()}>
            <div class="mb-[12px] px-[12px] py-[8px] rounded-[10px] border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] flex flex-wrap items-center justify-between gap-[8px] text-[0.78rem]">
              <span>
                Full HTML document detected in the HTML pane — split <code>&lt;link&gt;</code>, <code>&lt;style&gt;</code>, and <code>&lt;script&gt;</code> into their editors?
              </span>
              <button
                type="button"
                class={ACTION_BTN_CLS}
                onClick={() => applyImportSplit(html())}
              >
                Split Document
              </button>
            </div>
          </Show>

          {/* 3-pane HTML / CSS / JS editor grid */}
          <div class="grid grid-cols-3 max-[960px]:grid-cols-1 gap-[12px]">
            <div class="flex flex-col gap-[6px] min-w-0">
              <div class="flex items-center justify-between gap-[8px]">
                <label for="lab-html-input" class="text-[0.8rem] font-[650] tracking-[0.04em] uppercase text-muted">
                  HTML
                </label>
                <div class="flex items-center gap-[8px] text-[0.72rem] text-muted font-mono">
                  <span>{formatBytes(html())}</span>
                  <Show when={html().length > 0}>
                    <button
                      type="button"
                      class="border-0 bg-transparent p-0 text-muted hover:text-ink cursor-pointer font-sans text-[0.72rem]"
                      onClick={() => { setActivePresetId(null); setHtml(''); }}
                    >
                      Clear
                    </button>
                  </Show>
                </div>
              </div>
              <textarea
                id="lab-html-input"
                spellcheck="false"
                placeholder="<div class=&quot;card&quot;>...</div>"
                value={html()}
                class={EDITOR_TEXTAREA_CLS}
                onKeyDown={(e) => handleEditorTab(e, (v) => { setActivePresetId(null); setHtml(v); })}
                onInput={(e) => { setActivePresetId(null); setHtml(e.currentTarget.value); }}
              />
            </div>

            <div class="flex flex-col gap-[6px] min-w-0">
              <div class="flex items-center justify-between gap-[8px]">
                <label for="lab-css-input" class="text-[0.8rem] font-[650] tracking-[0.04em] uppercase text-muted">
                  CSS
                </label>
                <div class="flex items-center gap-[8px] text-[0.72rem] text-muted font-mono">
                  <span>{formatBytes(css())}</span>
                  <Show when={css().length > 0}>
                    <button
                      type="button"
                      class="border-0 bg-transparent p-0 text-muted hover:text-ink cursor-pointer font-sans text-[0.72rem]"
                      onClick={() => { setActivePresetId(null); setCss(''); }}
                    >
                      Clear
                    </button>
                  </Show>
                </div>
              </div>
              <textarea
                id="lab-css-input"
                spellcheck="false"
                placeholder=":root { --accent: #38bdf8; }&#10;body { min-height: 100vh; display: grid; place-items: center; }"
                value={css()}
                class={EDITOR_TEXTAREA_CLS}
                onKeyDown={(e) => handleEditorTab(e, (v) => { setActivePresetId(null); setCss(v); })}
                onInput={(e) => { setActivePresetId(null); setCss(e.currentTarget.value); }}
              />
            </div>

            <div class="flex flex-col gap-[6px] min-w-0">
              <div class="flex items-center justify-between gap-[8px]">
                <label for="lab-js-input" class="text-[0.8rem] font-[650] tracking-[0.04em] uppercase text-muted">
                  JS
                </label>
                <div class="flex items-center gap-[8px] text-[0.72rem] text-muted font-mono">
                  <span>{formatBytes(js())}</span>
                  <Show when={js().length > 0}>
                    <button
                      type="button"
                      class="border-0 bg-transparent p-0 text-muted hover:text-ink cursor-pointer font-sans text-[0.72rem]"
                      onClick={() => {
                        clearTimeout(jsDebounceTimer);
                        setActivePresetId(null);
                        setJs('');
                        setDebouncedJs('');
                      }}
                    >
                      Clear
                    </button>
                  </Show>
                </div>
              </div>
              <textarea
                id="lab-js-input"
                spellcheck="false"
                placeholder="document.getElementById('btn')?.addEventListener('click', () => { ... });"
                value={js()}
                class={EDITOR_TEXTAREA_CLS}
                onKeyDown={(e) => handleEditorTab(e, (v) => { setActivePresetId(null); setJs(v); })}
                onInput={(e) => { setActivePresetId(null); setJs(e.currentTarget.value); }}
              />
            </div>
          </div>
        </section>

        {/* Bottom 2-column stage: Live 240x240 Preview + Combined Output HTML */}
        <div class="grid grid-cols-[minmax(320px,420px)_1fr] max-[920px]:grid-cols-1 gap-[16px] items-start">
          {/* Live sticker preview */}
          <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-[8px] mb-[10px]">
              <div class="flex items-center gap-[8px]">
                <h2 class="m-0 text-[0.86rem] font-[650] text-muted uppercase tracking-[0.05em]">
                  Live Preview
                </h2>
                <span class="text-[0.72rem] font-mono text-muted">
                  {settings().viewport}px → {STICKER_TEX_SIZE}px · {settings().fit === 'sticker' ? 'Sticker edge' : 'Body'}
                </span>
              </div>
              <div class="flex items-center gap-[6px]">
                <label class="inline-flex items-center gap-[5px] text-[0.76rem] text-muted cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoRun()}
                    onChange={(e) => {
                      const on = e.currentTarget.checked;
                      setAutoRun(on);
                      if (on) triggerManualRun();
                    }}
                  />
                  Auto-run
                </label>
                <button type="button" class={ACTION_BTN_CLS} onClick={triggerManualRun}>
                  Run / Reset
                </button>
              </div>
            </div>

            <div class="flex items-center gap-[5px] mb-[8px]" role="group" aria-label="Preview renderer">
              <span class="text-[0.74rem] text-muted mr-[2px]">Renderer</span>
              <button
                type="button"
                aria-pressed={ariaBool(!canvasPreviewActive())}
                class={PILL_BTN_CLS}
                onClick={() => selectPreviewCanvas(false)}
              >
                Default
              </button>
              <button
                type="button"
                aria-pressed={ariaBool(canvasPreviewActive())}
                class={`${PILL_BTN_CLS} disabled:opacity-50 disabled:cursor-default`}
                disabled={!htmlInCanvasSupported}
                title={htmlInCanvasSupported ? undefined : 'Requires HTML-in-Canvas support'}
                onClick={() => selectPreviewCanvas(true)}
              >
                Cube canvas
              </button>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-[8px] mb-[12px]">
              <div class="flex items-center gap-[5px]" role="group" aria-label="Ghost Cube cut overlay">
                <span class="text-[0.74rem] text-muted mr-[2px]">Ghost cuts</span>
                <For each={[
                  { key: 'off' as const, label: 'Off' },
                  { key: 'lines' as const, label: 'Lines' },
                  { key: 'mask' as const, label: 'Mask' },
                ]}>
                  {(opt) => (
                    <button
                      type="button"
                      aria-pressed={ariaBool(overlay() === opt.key)}
                      class={PILL_BTN_CLS}
                      onClick={() => setOverlay(opt.key)}
                    >
                      {opt.label}
                    </button>
                  )}
                </For>
              </div>
              <div class="flex items-center gap-[5px]" role="group" aria-label="Preview zoom">
                <For each={[1, 1.5] as const}>
                  {(s) => (
                    <button
                      type="button"
                      aria-pressed={ariaBool(previewScale() === s)}
                      class={PILL_BTN_CLS}
                      onClick={() => setPreviewScale(s)}
                    >
                      {s}×
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="flex justify-center py-[14px] px-[10px] rounded-[12px] border border-line lab-checker-14 overflow-auto">
              <div
                class="relative shrink-0 shadow-[0_6px_24px_rgba(0,0,0,0.22)] rounded-[4px] overflow-hidden ring-1 ring-black/15"
                style={{ width: `${stagePx()}px`, height: `${stagePx()}px` }}
              >
                <div
                  class="relative origin-top-left"
                  style={{
                    width: `${STICKER_TEX_SIZE}px`,
                    height: `${STICKER_TEX_SIZE}px`,
                    transform: previewScale() === 1 ? undefined : `scale(${previewScale()})`,
                  }}
                >
                  <div
                    class="w-[240px] h-[240px] origin-top-left"
                    style={settings().fit === 'sticker' ? {
                      transform: `translate(${GHOST_STICKER_FIT.offsetX.toFixed(2)}px, ${GHOST_STICKER_FIT.offsetY.toFixed(2)}px) scale(${GHOST_STICKER_FIT.scale.toFixed(6)})`,
                    } : undefined}
                  >
                    <div ref={(el) => { previewHostEl = el; }} id="lab-html-sticker-preview" class="w-[240px] h-[240px]" />
                  </div>

                  <Show when={overlay() !== 'off'}>
                    <svg
                      viewBox={`0 0 ${STICKER_TEX_SIZE} ${STICKER_TEX_SIZE}`}
                      aria-hidden="true"
                      class="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <Show when={overlay() === 'mask'}>
                        <path d={GHOST_MASK_PATH} fill="rgba(12, 14, 20, 0.72)" fill-rule="evenodd" />
                      </Show>
                      <For each={GHOST_POLYS}>
                        {(poly) => (
                          <polygon
                            points={poly.points}
                            fill="none"
                            stroke={overlay() === 'mask' ? 'rgba(255, 255, 255, 0.45)' : 'rgba(245, 158, 11, 0.85)'}
                            stroke-width="1.25"
                            stroke-dasharray={overlay() === 'lines' ? '4 2.5' : undefined}
                          />
                        )}
                      </For>
                    </svg>
                  </Show>
                </div>
              </div>
            </div>

            <Show when={runtimeError()}>
              {(msg) => (
                <div class="mt-[10px] px-[10px] py-[8px] rounded-[8px] border border-danger-line bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] text-danger font-mono text-[0.76rem] break-words">
                  JS error: {msg()}
                </div>
              )}
            </Show>

            <div class="mt-[10px] flex flex-wrap items-center justify-between gap-[8px] text-[0.75rem] text-muted">
              <Show when={canvasPreviewError()}>
                <span role="status">Cube canvas unavailable. Showing the default preview.</span>
              </Show>
              <Show when={canvasPreviewHas3d()}>
                <span role="status">Chrome’s canvas capture can lose CSS 3D depth. Switch to Default to see the full scene.</span>
              </Show>
              <span class="font-mono">{canvasPreviewActive() ? 'Canvas paints' : 'DOM updates'}: {paintCount()}</span>
            </div>
            <p class="m-0 mt-[5px] text-[0.73rem] text-muted">
              Use <code>&lt;button&gt;</code>, <code>&lt;input&gt;</code>, <code>role=&quot;button&quot;</code>, or{' '}
              <code>pointer-events: auto</code> on clickable elements so blank areas still drag-rotate the cube.
            </p>

            <div class="mt-[10px]">
              <CubeStateSimulator
                mode="html"
                controller={mockCube}
                statusNote={usesContinuousCss() ? 'continuous --cube-* opt-in' : 'discrete attrs only (0 idle cost)'}
                onChange={() => {
                  if (previewCubeBinder?.sync(mockCube.state)) {
                    if (previewCanvas) previewCanvas.requestPaint();
                    else countPaint();
                  }
                }}
              />
            </div>
          </section>

          {/* Combined Output HTML panel */}
          <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-[10px] mb-[10px]">
              <div class="flex flex-wrap items-center gap-[8px]">
                <h2 class="m-0 text-[0.86rem] font-[650] text-muted uppercase tracking-[0.05em]">
                  Output HTML
                </h2>
                <span class="text-[0.74rem] font-mono text-muted">
                  {formatBytes(combinedOutput())}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-[6px]">
                <button
                  type="button"
                  data-copied={copiedId() === 'html' ? 'true' : undefined}
                  class={ACTION_BTN_CLS}
                  disabled={!combinedOutput()}
                  onClick={() => void copyText('html', combinedOutput())}
                >
                  {copiedId() === 'html' ? 'Copied' : 'Copy HTML'}
                </button>
                <button
                  type="button"
                  id="lab-copy-share-btn"
                  data-copied={copiedId() === 'share' ? 'true' : undefined}
                  title="Copy a compressed shareable Ghost Cube link with this HTML sticker"
                  class={ACTION_BTN_CLS}
                  disabled={!combinedOutput() || !recognizedAsHtml()}
                  onClick={() => {
                    const out = combinedOutput();
                    if (!out) return;
                    const cubeBase = new URL('./', location.href).href;
                    void buildThemeShareUrl(
                      { ...DEFAULT_CUSTOM_THEME, stickers: '#f5f6f8', stickerCss: out, metallic: false },
                      '3x3',
                      cubeBase,
                    ).then(({ url }) => copyText('share', url));
                  }}
                >
                  {copiedId() === 'share' ? 'Link Copied' : 'Copy Share Link'}
                </button>
                <button
                  type="button"
                  data-copied={copiedId() === 'cube' ? 'true' : undefined}
                  title="Copy a cube.color(...) console command for Ghost Cube"
                  class={ACTION_BTN_CLS}
                  disabled={!combinedOutput()}
                  onClick={() => {
                    const body = combinedOutput().replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
                    void copyText('cube', `cube.color(\`\n${body}\n\`)`);
                  }}
                >
                  {copiedId() === 'cube' ? 'Copied' : 'Copy cube.color()'}
                </button>
              </div>
            </div>

            <Show when={!recognizedAsHtml()}>
              <div class="mb-[10px] px-[10px] py-[7px] rounded-[8px] border border-[color-mix(in_oklab,var(--warn)_45%,transparent)] bg-[color-mix(in_oklab,var(--warn)_10%,transparent)] text-[var(--warn)] text-[0.78rem]">
                Output doesn&apos;t start with an HTML tag — wrap plain text in an element (e.g. <code>&lt;div&gt;...&lt;/div&gt;</code>) or add CSS so Colors → Stickers detects it as HTML.
              </div>
            </Show>

            <pre
              id="lab-output-html"
              class="m-0 px-[14px] py-[12px] min-h-[260px] max-h-[460px] overflow-auto rounded-[10px] border border-line bg-well text-ink font-mono text-[12px] leading-[1.5] whitespace-pre select-all"
            >
              {combinedOutput() || '<!-- Enter HTML, CSS, or JS above to generate combined sticker HTML -->'}
            </pre>

            <p class="m-0 mt-[10px] text-[0.76rem] text-muted">
              Paste directly into <strong>Colors → Stickers</strong> on Ghost Cube. Non-default Viewport / Compat settings
              are embedded via <code>&lt;meta name=&quot;ghost-sticker&quot;&gt;</code> and remain editable live on the cube.
            </p>
          </section>
        </div>
      </main>

      <Show when={jsonDragActive()}>
        <div
          id="lab-json-drop-overlay"
          aria-live="polite"
          class="fixed inset-0 z-50 pointer-events-none flex items-center justify-center p-[24px] bg-[color-mix(in_oklab,var(--bg)_72%,transparent)] backdrop-blur-[3px]"
        >
          <div class="grid gap-[6px] justify-items-center text-center max-w-[420px] w-full px-[28px] py-[26px] rounded-[16px] border-2 border-dashed border-accent bg-raised shadow-[0_18px_48px_rgba(0,0,0,0.35)]">
            <span class="text-[0.98rem] font-[650] text-ink">Drop JSON file to import collection</span>
            <span class="text-[0.78rem] text-muted">
              Merges stickers from exported <code>.json</code> files into your localhost collection
            </span>
          </div>
        </div>
      </Show>
    </div>
  );
};
