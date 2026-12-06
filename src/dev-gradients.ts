// Live CSS -> SVG Gradient Comparison Lab (dev-only page).

import { cssToSvg } from './css-to-svg';
import type { ImageSize } from './css-to-svg';
import { PATTERN_PRESETS, createPatternEditor } from './pattern-editor';
import { Puzzle } from './puzzle';
import { mat3 } from './math';

function $<T extends Element = HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`Missing element: ${selector}`);
  return el;
}

const inputModes = $<HTMLElement>('#input-modes');
const patternEditorRoot = $<HTMLElement>('#pattern-editor');
const cssInput = $<HTMLTextAreaElement>('#css-input');
const copyCssBtn = $<HTMLButtonElement>('#copy-css');
const copyCubeBtn = $<HTMLButtonElement>('#copy-cube');
const samplesEl = $<HTMLElement>('#samples');
const statsEl = $<HTMLElement>('#layer-stats');
const warningsEl = $<HTMLElement>('#warnings');
const cssPreview = $<HTMLElement>('#css-preview');
const svgPreview = $<HTMLElement>('#svg-preview');
const swipeCss = $<HTMLElement>('#swipe-css');
const swipeSvg = $<HTMLElement>('#swipe-svg');
const swipeSvgClip = $<HTMLElement>('#swipe-svg-clip');
const swipeDivider = $<HTMLElement>('#swipe-divider');
const swipeRange = $<HTMLInputElement>('#swipe-range');
const ghostPreview = $<HTMLElement>('#ghost-preview');
const svgCode = $<HTMLElement>('#svg-code');
const copySvgBtn = $<HTMLButtonElement>('#copy-svg');
const viewModes = $<HTMLElement>('#view-modes');
const ratiosEl = $<HTMLElement>('#ratios');
const backdrops = $<HTMLElement>('#backdrops');
const stageSplit = $<HTMLElement>('#stage-split');
const stageSwipe = $<HTMLElement>('#stage-swipe');
const stageGhost = $<HTMLElement>('#stage-ghost');
const schemeToggle = $<HTMLButtonElement>('#scheme-toggle');

// Extract real front-face Ghost Cube sticker polygons once for the Ghost Face preview.
const FRONT = 2;
const puzzle = new Puzzle();
const GHOST_POLYS: string[] = puzzle.pieces.flatMap((piece) => {
  const solved = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], piece.home[1] ? puzzle.ghost : 0));
  return piece.faces.filter((face) => face.shell === FRONT).flatMap((face) => {
    const outline = face.sticker?.top ?? face.bevelled.top;
    if (!outline) return [];
    const pts = outline.map((v) => mat3.apply(solved, v)).map(([x, , z]) => {
      const px = ((x + 1.6) / 3.2) * 240;
      const py = ((z + 1.6) / 3.2) * 240;
      return `${px.toFixed(1)},${py.toFixed(1)}`;
    });
    return [pts.join(' ')];
  });
});

let lastSvg = '';
let activeMode: 'split' | 'swipe' | 'ghost' = 'split';
const imageSizes: Record<string, ImageSize> = {};
const imageFailed = new Set<string>();
const imageLoading = new Set<string>();

function ensureImagesLoaded(urls: readonly string[]): void {
  for (const url of urls) {
    if (url in imageSizes || imageFailed.has(url) || imageLoading.has(url)) continue;
    imageLoading.add(url);
    const img = new Image();
    img.onload = () => {
      imageLoading.delete(url);
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        imageSizes[url] = { width: img.naturalWidth, height: img.naturalHeight };
      }
      render();
    };
    img.onerror = () => {
      imageLoading.delete(url);
      imageFailed.add(url);
      render();
    };
    img.src = url;
  }
}

function applyCssToBox(el: HTMLElement, props: Record<string, string>): void {
  el.removeAttribute('style');
  for (const [prop, val] of Object.entries(props)) {
    el.style.setProperty(prop, val);
  }
}

function render(): void {
  const raw = cssInput.value;
  const splitRect = cssPreview.getBoundingClientRect();
  const swipeRect = swipeCss.getBoundingClientRect();
  // Match CSS 1:1 pixel rendering: size SVG to ceiling integer pixels inside
  // overflow:hidden so fractional grid widths never squish the SVG viewBox.
  const splitW = Math.max(1, Math.ceil(splitRect.width || 480));
  const splitH = Math.max(1, Math.ceil(splitRect.height || 280));
  const swipeW = Math.max(1, Math.ceil(swipeRect.width || splitW));
  const swipeH = Math.max(1, Math.ceil(swipeRect.height || splitH));
  const width = activeMode === 'swipe' && swipeRect.width > 0 ? swipeW : splitW;
  const height = activeMode === 'swipe' && swipeRect.height > 0 ? swipeH : splitH;

  const result = cssToSvg(raw, { width: splitW, height: splitH, idPrefix: 'main', imageSizes });
  ensureImagesLoaded(result.imageUrls);
  const swipeResult = cssToSvg(raw, { width: swipeW, height: swipeH, idPrefix: 'swipe', imageSizes });
  lastSvg = activeMode === 'swipe' ? swipeResult.svg : result.svg;

  // CSS reference boxes
  applyCssToBox(cssPreview, result.appliedCss);
  applyCssToBox(swipeCss, result.appliedCss);

  // SVG translated boxes (separate idPrefix so defs IDs never collide across stages)
  svgPreview.innerHTML = result.svg;
  swipeSvg.innerHTML = swipeResult.svg;

  // Ghost Cube front-face preview (pattern clipped onto the 9 real Ghost sticker polygons)
  const ghostResult = cssToSvg(raw, { width: 240, height: 240, idPrefix: 'ghost', imageSizes });
  const clipPolys = GHOST_POLYS.map((pts) => `      <polygon points="${pts}"/>`).join('\n');
  const outlinePolys = GHOST_POLYS.map((pts) => `    <polygon points="${pts}" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="0.6"/>`).join('\n');
  ghostPreview.innerHTML = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">',
    '  <defs>',
    '    <clipPath id="ghost-stickers-clip">',
    clipPolys,
    '    </clipPath>',
    ghostResult.defs.replace(/^ {2}<\/?defs>$/gm, ''),
    '  </defs>',
    '  <rect width="240" height="240" rx="18" fill="#16181f"/>',
    '  <g clip-path="url(#ghost-stickers-clip)">',
    ghostResult.body,
    '  </g>',
    outlinePolys,
    '</svg>',
  ].join('\n');

  svgCode.textContent = lastSvg;

  // Diagnostics bar
  statsEl.replaceChildren();
  const pills: string[] = [
    `${result.layers.length} layer${result.layers.length === 1 ? '' : 's'}`,
    `${width}×${height}px`,
  ];
  for (const l of result.layers) {
    const tileDesc = l.tiled ? `tile ${Math.round(l.tileWidth)}×${Math.round(l.tileHeight)}` : 'full box';
    pills.push(`#${l.index + 1} ${l.kind} (${l.detail}, ${tileDesc})`);
  }
  for (const text of pills) {
    const span = document.createElement('span');
    span.className = 'stat-pill';
    span.textContent = text;
    statsEl.append(span);
  }

  const allWarnings = [...result.warnings];
  for (const url of result.imageUrls) {
    if (imageFailed.has(url)) {
      allWarnings.push(`Image failed to load: "${url}" (use an accessible URL, data URI, or ./assets/favicon.svg).`);
    }
  }
  warningsEl.hidden = allWarnings.length === 0;
  warningsEl.textContent = allWarnings.join(' · ');
}

// Input mode tabs (Visual Pattern Editor vs Raw CSS)
function setInputMode(mode: 'editor' | 'raw'): void {
  if (mode === 'raw') editor.closePicker();
  inputModes.querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.input === mode));
  });
  patternEditorRoot.hidden = mode !== 'editor';
  cssInput.hidden = mode !== 'raw';
}

inputModes.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('button') : null;
  const mode = btn?.dataset.input;
  if (mode !== 'editor' && mode !== 'raw') return;
  setInputMode(mode);
});

const editor = createPatternEditor({
  root: patternEditorRoot,
  initial: PATTERN_PRESETS[0].model!,
  onChange(css) {
    cssInput.value = css;
    render();
  },
});

// Render sample selector pills (Lab originals + css-pattern.com classics)
PATTERN_PRESETS.forEach((preset, i) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = preset.name;
  if (preset.group === 'css-pattern') btn.dataset.group = 'css-pattern';
  btn.setAttribute('aria-pressed', String(i === 0));
  btn.addEventListener('click', () => {
    samplesEl.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    if (preset.model) {
      editor.loadModel(preset.model);
    } else if (preset.rawCss !== undefined) {
      setInputMode('raw');
      cssInput.value = preset.rawCss;
      render();
    }
  });
  samplesEl.append(btn);
});

cssInput.value = editor.getCss();
cssInput.addEventListener('input', () => {
  samplesEl.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', 'false'));
  render();
});

// Copy helpers with button feedback
function wireCopy(btn: HTMLButtonElement, defaultLabel: string, getText: () => string): void {
  let timer: number | undefined;
  btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(getText());
      btn.textContent = 'Copied';
      btn.dataset.copied = 'true';
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        btn.textContent = defaultLabel;
        delete btn.dataset.copied;
      }, 1500);
    } catch { /* clipboard restricted */ }
  });
}

wireCopy(copyCssBtn, 'Copy CSS', () => cssInput.value);
wireCopy(copyCubeBtn, 'Copy cube.color()', () => {
  const body = cssInput.value.replace(/`/g, '\\`');
  return `cube.color(\`\n${body}\n\`)`;
});

// Comparison view tabs
viewModes.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('button') : null;
  const mode = btn?.dataset.mode;
  if (mode !== 'split' && mode !== 'swipe' && mode !== 'ghost') return;
  activeMode = mode;
  viewModes.querySelectorAll('button').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
  stageSplit.hidden = mode !== 'split';
  stageSwipe.hidden = mode !== 'swipe';
  stageGhost.hidden = mode !== 'ghost';
  render();
});

// Aspect ratio selector
ratiosEl.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('button') : null;
  const ratio = btn?.dataset.ratio;
  if (!ratio) return;
  ratiosEl.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
  document.querySelectorAll<HTMLElement>('.canvas-wrap').forEach((el) => { el.dataset.ratio = ratio; });
  render();
});

// Backdrop selector
backdrops.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('button') : null;
  const bg = btn?.dataset.bg;
  if (!bg) return;
  backdrops.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
  document.querySelectorAll<HTMLElement>('.canvas-wrap').forEach((el) => { el.dataset.backdrop = bg; });
});

// Swipe slider
const updateSwipe = () => {
  const pct = Number(swipeRange.value);
  swipeSvgClip.style.clipPath = `inset(0 0 0 ${pct}%)`;
  swipeDivider.style.left = `${pct}%`;
};
swipeRange.addEventListener('input', updateSwipe);
updateSwipe();

// Copy generated SVG
let copyTimer: number | undefined;
copySvgBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(lastSvg);
    copySvgBtn.textContent = 'Copied';
    copySvgBtn.dataset.copied = 'true';
    clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copySvgBtn.textContent = 'Copy SVG';
      delete copySvgBtn.dataset.copied;
    }, 1500);
  } catch { /* clipboard restricted */ }
});

// Theme toggle synced with Ghost Cube's localStorage scheme
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const currentScheme = () => {
  const s = document.documentElement.dataset.scheme;
  return s === 'light' || s === 'dark' ? s : (systemDark.matches ? 'dark' : 'light');
};
const syncSchemeLabel = () => {
  schemeToggle.textContent = currentScheme() === 'dark' ? 'Light mode' : 'Dark mode';
};
schemeToggle.addEventListener('click', () => {
  const next = currentScheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.scheme = next;
  try { localStorage.setItem('ghost-cube-scheme', next); } catch { /* ignore */ }
  syncSchemeLabel();
});
syncSchemeLabel();

const ro = new ResizeObserver(() => render());
ro.observe(cssPreview);
ro.observe(swipeCss);
render();
