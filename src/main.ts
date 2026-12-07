import { GhostCube } from './cube';
import { CSS_COLOR_SUPPORT, hexAlpha, isHexColor, parseColorInput, stripHexAlpha, withHexAlpha } from './color';
import { welcome } from './console';
import { createColorConsole } from './color-console';
import type { ColorCommand, ColorConsoleApi, MenuView } from './color-console';
import { attachControls } from './controls';
import { setFavicon } from './favicon';
import type { Piece } from './puzzle';
import { Story } from './story';
import { BUILTIN_CUSTOM_BASES, DEFAULT_CUSTOM_THEME, STICKER_TEX_SIZE, THEMES, autoLogoColorForCustom, decodeCustomTheme, encodeCustomTheme, normalizeFaceRot, normalizeLogoOutline } from './renderer';
import type { CustomTheme, ThemeName } from './renderer';
import {
  getCssToSvg,
  isCssBackgroundInput,
  isSvgMarkup,
  loadCssToSvg,
  normalizeCssBackground,
  onCssToSvgLoaded,
} from './css-svg-loader';
import {
  getStickerInset,
  loadStickerInset,
  onStickerInsetLoaded,
} from './sticker-inset-loader';
import type { Edge2d, LinearGradientSpec, StickerInsetModule } from './sticker-inset-loader';
import type { InsetGradientFormHandle } from './inset-gradient-form';
import { ghostOrbSvg } from './swatch';

type ConsoleCube = GhostCube & {
  color: ColorCommand;
  colors: ColorConsoleApi;
};

declare global {
  interface Window {
    cube: ConsoleCube;
  }
}

// The page's own elements are known to exist, so a missing one is a bug.
function $<T extends Element = HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing element: ${selector}`);
  return node;
}

// Check browser CSS colour support on load so cube shading, swatches, and
// UI tokens generate automatic fallbacks when oklch() or light-dark() are absent.
document.documentElement.dataset.colorMode = CSS_COLOR_SUPPORT.cubeMode;
if (!CSS_COLOR_SUPPORT.lightDark) {
  document.documentElement.dataset.noLightDark = 'true';
}

const svg = $<SVGSVGElement>('#cube');
const cube = new GhostCube(svg);
const input = attachControls(cube, svg);
// Settings to try things out with, in the top left, while served by `npm run dev`.
if (import.meta.env.DEV) void import('./dev').then(({ devPanel }) => devPanel(input, cube));

// Hackable from the console, as on iamthecu.be:
//   cube.twist("R U R' U'")   cube.shuffle()   cube.color('oklch(0.75 0.16 85)')
const consoleCube = cube as ConsoleCube;
window.cube = consoleCube;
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
  if (event.target instanceof Element && event.target.closest('input, textarea, select, dialog, .color-popover')) return;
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
  setMenuView('main', false);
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

// ───── Colors & customization menu ─────

const THEME_KEY = 'ghost-cube-theme';
const CUSTOM_THEME_KEY = 'ghost-cube-custom-theme';
const SAVED_COLORS_KEY = 'ghost-cube-saved-colors';
const MAIN_COLORS_KEY = 'ghost-cube-main-colors';
const MAX_MAIN_COLORS = 3;
type BuiltinTheme = keyof typeof THEMES;
const BUILTIN_THEMES: readonly BuiltinTheme[] = ['black', 'white', 'silver'];
const BUILTIN_LABELS: Record<BuiltinTheme, string> = { black: 'Black', white: 'White', silver: 'Silver' };
const isBuiltinTheme = (name: string): name is BuiltinTheme => name in THEMES;
const isTheme = (name: string): name is ThemeName => name === 'custom' || isBuiltinTheme(name);
const isHex = isHexColor;

type MainSlots = [string, string, string];
type SurfaceTarget = 'stickers' | 'plastic';

interface SavedColor extends CustomTheme {
  code: string;
}

const nav = $<HTMLElement>('nav');
const mainMenu = $<HTMLElement>('.menu-main');
const colorsMenu = $<HTMLElement>('.menu-colors');
const surfaceMenu = $<HTMLElement>('.menu-surface');
const logoMenu = $<HTMLElement>('.menu-logo');
const pinsMenu = $<HTMLElement>('.menu-pins');
const colorsBack = $<HTMLButtonElement>('#colors-back');
const colorsShare = $<HTMLButtonElement>('#colors-share');
const colorsSave = $<HTMLButtonElement>('#colors-save');
const colorsPins = $<HTMLButtonElement>('#colors-pins');
const surfaceBack = $<HTMLButtonElement>('#surface-back');
const surfaceTitle = $<HTMLElement>('#surface-title');
const surfaceColorBtn = $<HTMLButtonElement>('#surface-color-btn');
const surfaceDot = $<HTMLElement>('#surface-dot');
const surfaceInsetBtn = $<HTMLButtonElement>('#surface-inset');
const surfaceAlignBtn = $<HTMLButtonElement>('#surface-align');
const surfaceGradForm = $<HTMLElement>('#surface-grad-form');
const surfaceInputWrap = $<HTMLElement>('#surface-input-wrap');
const surfacePaste = $<HTMLTextAreaElement>('#surface-paste');
const surfaceTag = $<HTMLElement>('#surface-tag');
const surfaceClear = $<HTMLButtonElement>('#surface-clear');
const pinsBack = $<HTMLButtonElement>('#pins-back');
const pinMainRow = $<HTMLElement>('.pin-main-row');
const pinSlotsEl = $<HTMLElement>('#pin-slots');
const pinShelfEl = $<HTMLElement>('#pin-shelf');
const pinHintEl = $<HTMLElement>('#pin-hint');
const mirrorWheel = $<HTMLElement>('.mirror-wheel');
const savedList = $<HTMLElement>('#saved-list');
const mainSwatches = $<HTMLElement>('#main-swatches');
const customSwatch = $<HTMLButtonElement>('[data-choice="theme"] button[value="custom"]');
const stickersPick = $<HTMLButtonElement>('#stickers-pick');
const bodyPick = $<HTMLButtonElement>('#body-pick');
const logoNav = $<HTMLButtonElement>('#logo-nav');
const logoNavDot = $<HTMLElement>('#logo-nav-dot');
const logoBack = $<HTMLButtonElement>('#logo-back');
const logoPick = $<HTMLButtonElement>('#logo-pick');
const logoFilmPick = $<HTMLButtonElement>('#logo-film-pick');
const logoFilmDot = $<HTMLElement>('#logo-film-dot');
const logoFilmClear = $<HTMLButtonElement>('#logo-film-clear');
const logoOutlineField = $<HTMLElement>('#logo-outline-field');
const logoOutlineSlider = $<HTMLInputElement>('#logo-outline');
const logoOutlineVal = $<HTMLElement>('#logo-outline-val');
const stickersDot = $<HTMLElement>('#stickers-dot');
const plasticDot = $<HTMLElement>('#plastic-dot');
const logoDot = $<HTMLElement>('#logo-dot');
const stickersLabel = $<HTMLElement>('#stickers-label');
const metallicButton = $<HTMLButtonElement>('#custom-metallic');
const logoButton = $<HTMLButtonElement>('#custom-logo');
const logoAutoButton = $<HTMLButtonElement>('#logo-color-auto');

type PickerTarget = 'stickers' | 'plastic' | 'logo' | 'logo-film' | 'finish';
type PickerModule = typeof import('./color-picker');
let pickerModule: PickerModule | null = null;
let pickerLoadPromise: Promise<PickerModule> | null = null;
let pickerRequestSeq = 0;

function loadColorPicker(): Promise<PickerModule> {
  if (!pickerLoadPromise) {
    pickerLoadPromise = import('./color-picker').then((mod) => {
      pickerModule = mod;
      return mod;
    });
  }
  return pickerLoadPromise;
}

type FaceAlignModule = typeof import('./face-align-popover');
let faceAlignModule: FaceAlignModule | null = null;
let faceAlignLoadPromise: Promise<FaceAlignModule> | null = null;
let faceAlignRequestSeq = 0;

function loadFaceAlignPopover(): Promise<FaceAlignModule> {
  if (!faceAlignLoadPromise) {
    faceAlignLoadPromise = import('./face-align-popover').then((mod) => {
      faceAlignModule = mod;
      return mod;
    });
  }
  return faceAlignLoadPromise;
}

function closeOpenFaceAlign(): void {
  faceAlignRequestSeq++;
  faceAlignModule?.closeFaceAlignPopover();
}

function closeOpenPicker(): void {
  pickerRequestSeq++;
  pickerModule?.closeColorPicker();
}

let lastLogoFilmRgb = '#ffffff';

function pickerMeta(target: PickerTarget): { anchor: HTMLButtonElement; label: string; hex: string; alphaValue: number; alpha: boolean } {
  if (target === 'finish') {
    return {
      anchor: stickersPick,
      label: 'Finish',
      hex: stripHexAlpha(custom.stickers),
      alphaValue: 1,
      alpha: false,
    };
  }
  if (target === 'stickers') {
    return {
      anchor: surfaceColorBtn,
      label: custom.metallic ? 'Finish' : 'Stickers',
      hex: stripHexAlpha(custom.stickers),
      alphaValue: hexAlpha(custom.stickers),
      alpha: !custom.metallic,
    };
  }
  if (target === 'plastic') {
    return {
      anchor: surfaceColorBtn,
      label: 'Body',
      hex: stripHexAlpha(custom.plastic),
      alphaValue: hexAlpha(custom.plastic),
      alpha: true,
    };
  }
  if (target === 'logo-film') {
    const filmHex = custom.logoFilmColor;
    return {
      anchor: logoFilmPick,
      label: 'Transparent area',
      hex: filmHex ? stripHexAlpha(filmHex) : lastLogoFilmRgb,
      alphaValue: filmHex ? hexAlpha(filmHex) : 0,
      alpha: true,
    };
  }
  const logoHex = custom.logoColor ?? autoLogoColorForCustom(custom);
  return {
    anchor: logoPick,
    label: 'Solid logo',
    hex: stripHexAlpha(logoHex),
    alphaValue: hexAlpha(logoHex),
    alpha: true,
  };
}

function syncOpenPicker(): void {
  const active = pickerModule?.getActivePickerTarget();
  if (!active || !pickerModule || active === 'inset-stop') return;
  const target = active as PickerTarget;
  if (
    (target === 'plastic' && custom.metallic)
    || (target === 'finish' && !custom.metallic)
    || ((target === 'logo' || target === 'logo-film') && !custom.logo)
  ) {
    pickerModule.closeColorPicker();
    return;
  }
  const meta = pickerMeta(target);
  pickerModule.syncColorPicker(meta.hex, meta.label, meta.alphaValue);
}

function toggleColorPicker(target: PickerTarget): void {
  if (target === 'plastic' && custom.metallic) return;
  if (target === 'finish' && !custom.metallic) return;
  if ((target === 'logo' || target === 'logo-film') && !custom.logo) return;
  closeOpenFaceAlign();
  if (pickerModule?.getActivePickerTarget() === target) {
    pickerModule.closeColorPicker();
    return;
  }
  const requiredView: MenuView = target === 'finish'
    ? 'colors'
    : (target === 'logo' || target === 'logo-film')
      ? 'logo'
      : 'surface';
  const seq = ++pickerRequestSeq;
  void loadColorPicker().then((mod) => {
    if (seq !== pickerRequestSeq || currentView !== requiredView) return;
    if (
      (target === 'plastic' && custom.metallic)
      || (target === 'finish' && !custom.metallic)
      || ((target === 'logo' || target === 'logo-film') && !custom.logo)
    ) return;
    const meta = pickerMeta(target);
    let filmAutoOpaque = target === 'logo-film' && !custom.logoFilmColor;
    let filmPrevHex = meta.hex.toLowerCase();
    let filmPrevAlpha = meta.alphaValue;
    mod.openColorPicker({
      target,
      anchor: meta.anchor,
      label: meta.label,
      hex: meta.hex,
      alpha: meta.alpha,
      alphaValue: meta.alphaValue,
      onChange: (hex, alpha) => {
        if (cube.renderer.theme !== 'custom') applyTheme('custom');
        const value = meta.alpha ? withHexAlpha(hex, alpha) : stripHexAlpha(hex);
        if (target === 'finish') {
          applyCustom({ stickers: value }, { immediateFavicon: false });
        } else if (target === 'stickers') {
          clearSurfaceInvalid();
          surfacePaste.value = '';
          applyCustom({ stickers: value, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }, { immediateFavicon: false });
        } else if (target === 'plastic') {
          clearSurfaceInvalid();
          surfacePaste.value = '';
          applyCustom({ plastic: value, plasticCss: null, plasticAlign: false, plasticFaceRot: null }, { immediateFavicon: false });
        } else if (target === 'logo-film') {
          const lowerHex = stripHexAlpha(hex);
          lastLogoFilmRgb = lowerHex;
          let effectiveAlpha = alpha;
          if (filmAutoOpaque) {
            if (Math.abs(alpha - filmPrevAlpha) > 0.002) {
              filmAutoOpaque = false;
            } else if (lowerHex !== filmPrevHex && alpha <= 0.004) {
              filmAutoOpaque = false;
              effectiveAlpha = 1;
            }
          }
          filmPrevHex = lowerHex;
          filmPrevAlpha = effectiveAlpha;
          applyCustom(
            { logoFilmColor: effectiveAlpha <= 0.004 ? null : withHexAlpha(lowerHex, effectiveAlpha) },
            { immediateFavicon: false },
          );
        } else {
          applyCustom({ logoColor: value }, { immediateFavicon: false });
        }
      },
      onCommit: () => refreshFavicon(true),
    });
  });
}

const VIEW_ORDER: Record<MenuView, number> = { main: 0, colors: 1, surface: 2, logo: 2, pins: 2 };
let currentView: MenuView = 'main';
let surfaceTarget: SurfaceTarget = 'stickers';
let surfaceCodeTimer: number | undefined;
let selectedSlotIndex: number | null = null;
let selectedShelfId: string | null = null;

function clearPinSelection(): void {
  selectedSlotIndex = null;
  selectedShelfId = null;
}

function syncScrollFade(el: HTMLElement): void {
  const max = el.scrollWidth - el.clientWidth;
  if (max <= 2) {
    delete el.dataset.fade;
    return;
  }
  const left = el.scrollLeft > 2;
  const right = el.scrollLeft < max - 2;
  if (left && right) el.dataset.fade = 'both';
  else if (left) el.dataset.fade = 'left';
  else if (right) el.dataset.fade = 'right';
  else delete el.dataset.fade;
}

function enableHorizontalScroll(el: HTMLElement): void {
  el.addEventListener('wheel', (event) => {
    if (el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
      event.preventDefault();
    }
  }, { passive: false });
  el.addEventListener('scroll', () => syncScrollFade(el), { passive: true });
  new ResizeObserver(() => syncScrollFade(el)).observe(el);
}

function syncPinHint(): void {
  if (pinsMenu.hidden) return;
  pinHintEl.hidden = false;
  // Compare layout widths (unaffected by CSS slide-in `translate` animations).
  const overflows = pinHintEl.scrollWidth > pinHintEl.clientWidth + 1
    || pinMainRow.scrollWidth > pinMainRow.clientWidth + 1;
  if (overflows) pinHintEl.hidden = true;
}

enableHorizontalScroll(savedList);
enableHorizontalScroll(pinShelfEl);
new ResizeObserver(() => syncPinHint()).observe(document.documentElement);

let colorChunksPrefetched = false;
function prefetchColorEditorChunks(): void {
  if (colorChunksPrefetched) return;
  colorChunksPrefetched = true;
  void loadColorPicker();
  void loadCssToSvg();
  void loadStickerInset();
  void loadInsetGradientForm();
  void loadFaceAlignPopover();
}

function setMenuView(view: MenuView, animate = true): void {
  const dir = VIEW_ORDER[view] >= VIEW_ORDER[currentView] ? 'forward' : 'back';
  currentView = view;
  closeOpenPicker();
  closeOpenFaceAlign();
  if (view !== 'pins') clearPinSelection();
  if (view !== 'surface') {
    clearTimeout(surfaceCodeTimer);
    surfaceCodeTimer = undefined;
    clearSurfaceInvalid();
  }
  nav.dataset.view = view;
  if (animate) nav.dataset.navigated = dir;
  else delete nav.dataset.navigated;
  const views: [MenuView, HTMLElement][] = [
    ['main', mainMenu],
    ['colors', colorsMenu],
    ['surface', surfaceMenu],
    ['logo', logoMenu],
    ['pins', pinsMenu],
  ];
  for (const [name, el] of views) {
    const active = name === view;
    el.hidden = !active;
    el.inert = !active;
  }
  if (view === 'colors') {
    requestAnimationFrame(() => prefetchColorEditorChunks());
  }
  if (view === 'surface') syncSurfaceUI({ forceInput: true });
  if (view === 'pins') renderPinsMenu();
  requestAnimationFrame(() => {
    syncScrollFade(savedList);
    syncScrollFade(pinShelfEl);
    syncPinHint();
  });
}

function sanitizeCustom(raw: unknown): CustomTheme | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (!isHex(rec.stickers) || !isHex(rec.plastic)) return null;
  const stickerCss = typeof rec.stickerCss === 'string' && rec.stickerCss.trim() ? rec.stickerCss.trim() : null;
  const plasticCss = typeof rec.plasticCss === 'string' && rec.plasticCss.trim() ? rec.plasticCss.trim() : null;
  const stickerInset = Boolean(stickerCss && rec.stickerInset === true);
  return {
    stickers: rec.stickers.toLowerCase(),
    plastic: rec.plastic.toLowerCase(),
    metallic: typeof rec.metallic === 'boolean' ? rec.metallic : false,
    logo: typeof rec.logo === 'boolean' ? rec.logo : true,
    logoColor: isHex(rec.logoColor) ? rec.logoColor.toLowerCase() : null,
    logoFilmColor: isHex(rec.logoFilmColor) ? rec.logoFilmColor.toLowerCase() : null,
    logoOutline: normalizeLogoOutline(rec.logoOutline as number | null | undefined),
    stickerCss,
    stickerAlign: Boolean(stickerCss && !stickerInset && rec.stickerAlign === true),
    stickerFaceRot: stickerCss && !stickerInset ? normalizeFaceRot(rec.stickerFaceRot as number[] | null | undefined) : null,
    stickerInset,
    plasticCss,
    plasticAlign: Boolean(plasticCss && rec.plasticAlign === true),
    plasticFaceRot: plasticCss ? normalizeFaceRot(rec.plasticFaceRot as number[] | null | undefined) : null,
  };
}

let custom: CustomTheme = { ...DEFAULT_CUSTOM_THEME };
try {
  const savedCustom = localStorage.getItem(CUSTOM_THEME_KEY);
  const parsed = savedCustom ? sanitizeCustom(JSON.parse(savedCustom)) : null;
  if (parsed) custom = parsed;
} catch { /* storage unavailable or unreadable */ }

let savedColors: SavedColor[] = [];
const legacyPinned: string[] = [];
try {
  const rawList = localStorage.getItem(SAVED_COLORS_KEY);
  if (rawList) {
    const parsed: unknown = JSON.parse(rawList);
    if (Array.isArray(parsed)) {
      const seen = new Set<string>();
      for (const entry of parsed) {
        const clean = sanitizeCustom(entry);
        if (!clean) continue;
        const code = encodeCustomTheme(clean);
        if (seen.has(code)) continue;
        seen.add(code);
        savedColors.push({ ...clean, code });
        if (Boolean((entry as Record<string, unknown>).pinned) && legacyPinned.length < MAX_MAIN_COLORS) {
          legacyPinned.push(code);
        }
      }
    }
  }
} catch { /* storage unavailable or unreadable */ }

const validMainId = (id: string): boolean =>
  isBuiltinTheme(id) || savedColors.some((item) => item.code === id);

function normalizeMainSlots(raw: readonly unknown[]): MainSlots {
  const out: string[] = [];
  for (const id of raw) {
    if (typeof id === 'string' && validMainId(id) && !out.includes(id)) {
      out.push(id);
      if (out.length === MAX_MAIN_COLORS) break;
    }
  }
  for (const fallback of BUILTIN_THEMES) {
    if (out.length === MAX_MAIN_COLORS) break;
    if (!out.includes(fallback)) out.push(fallback);
  }
  return [out[0], out[1], out[2]];
}

let mainSlots: MainSlots = ['black', 'white', 'silver'];
try {
  const rawMain = localStorage.getItem(MAIN_COLORS_KEY);
  if (rawMain !== null) {
    const parsed: unknown = JSON.parse(rawMain);
    if (Array.isArray(parsed)) mainSlots = normalizeMainSlots(parsed);
  } else if (legacyPinned.length) {
    mainSlots = normalizeMainSlots(legacyPinned);
  }
} catch { /* storage unavailable or unreadable */ }

function persistSavedColors(): void {
  try { localStorage.setItem(SAVED_COLORS_KEY, JSON.stringify(savedColors)); } catch { /* not remembered */ }
}

function persistMainColors(): void {
  try { localStorage.setItem(MAIN_COLORS_KEY, JSON.stringify(mainSlots)); } catch { /* not remembered */ }
}

let faviconTimer: number | undefined;
function refreshFavicon(immediate = true): void {
  clearTimeout(faviconTimer);
  const sizes = cube.renderer.customImageSizes;
  if (immediate) setFavicon(cube.puzzle, cube.renderer.theme, custom, sizes);
  else faviconTimer = window.setTimeout(() => setFavicon(cube.puzzle, cube.renderer.theme, custom, sizes), 120);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function makeSvg(viewBox: string, paths: readonly string[], filled = false): SVGSVGElement {
  const icon = document.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('viewBox', viewBox);
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('fill', filled ? 'currentColor' : 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', filled ? '1.3' : '1.6');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    icon.append(p);
  }
  return icon;
}

function orbSpecFor(id: string): BuiltinTheme | CustomTheme | null {
  if (isBuiltinTheme(id)) return id;
  return savedColors.find((item) => item.code === id) ?? null;
}

function shortCode(code: string): string {
  const tilde = code.indexOf('~');
  return tilde === -1 ? code : code.slice(0, tilde);
}

function labelForId(id: string): string {
  if (isBuiltinTheme(id)) return BUILTIN_LABELS[id];
  const item = savedColors.find((c) => c.code === id);
  if (!item) return shortCode(id);
  const kind = item.metallic ? 'Metallic' : (item.stickerCss || item.plasticCss) ? 'Pattern' : 'Custom';
  return `${kind} (${shortCode(item.code)})`;
}

function syncThemeButtons(): void {
  const active = cube.renderer.theme;
  const activeCode = encodeCustomTheme(custom);
  const dot = active === 'custom' ? custom.stickers : BUILTIN_CUSTOM_BASES[active].stickers;
  customSwatch.style.setProperty('--custom-dot', dot);
  mirrorWheel.style.setProperty('--custom-dot', dot);
  let matchedMain = false;
  for (const btn of mainSwatches.querySelectorAll<HTMLButtonElement>('button')) {
    const match = btn.dataset.builtin
      ? active === btn.dataset.builtin
      : active === 'custom' && btn.dataset.code === activeCode;
    if (match) matchedMain = true;
    btn.setAttribute('aria-pressed', String(match));
  }
  customSwatch.setAttribute('aria-pressed', String(!matchedMain));
}

function syncSavedActive(): void {
  const active = cube.renderer.theme;
  const currentCode = encodeCustomTheme(custom);
  const alreadySaved = active !== 'custom' || savedColors.some((item) => item.code === currentCode);
  colorsSave.disabled = alreadySaved;
  const saveText = colorsSave.querySelector('span');
  if (saveText) saveText.textContent = alreadySaved ? 'Saved' : 'Save';
  colorsSave.title = active !== 'custom'
    ? 'Built-in finish (edit any option to save a custom color)'
    : alreadySaved
      ? 'Current color is already saved'
      : 'Save current custom color';
  for (const chip of savedList.querySelectorAll<HTMLElement>('.saved-chip')) {
    chip.dataset.active = String(active === 'custom' && chip.dataset.code === currentCode);
  }
  syncThemeButtons();
}

function placeInSlot(slotIndex: number, id: string): void {
  if (!validMainId(id)) return;
  const existing = mainSlots.indexOf(id);
  if (existing === slotIndex) return;
  const next: MainSlots = [...mainSlots];
  if (existing !== -1) {
    // Move existing pinned color into the target slot (preserving 3 unique slots).
    const [moved] = next.splice(existing, 1);
    next.splice(slotIndex, 0, moved);
  } else {
    next[slotIndex] = id;
  }
  mainSlots = next;
  persistMainColors();
  renderMainSwatches();
  renderPinsMenu();
}

function reorderMainSlots(fromIndex: number, toIndex: number): void {
  if (fromIndex === toIndex) return;
  const next: MainSlots = [...mainSlots];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  mainSlots = next;
  persistMainColors();
  renderMainSwatches();
  renderPinsMenu();
}

function startPinDrag(
  event: PointerEvent,
  source: { kind: 'slot'; index: number; id: string } | { kind: 'shelf'; id: string },
  originEl: HTMLElement,
): void {
  if (event.button !== 0) return;
  const spec = orbSpecFor(source.id);
  if (!spec) return;
  const startX = event.clientX;
  const startY = event.clientY;
  let dragging = false;
  let ghost: HTMLDivElement | null = null;
  let currentSlotIndex = source.kind === 'slot' ? source.index : -1;
  let dropTargetIndex: number | null = null;

  const setDropHighlight = (index: number | null): void => {
    dropTargetIndex = index;
    pinSlotsEl.querySelectorAll<HTMLElement>('.pin-slot').forEach((el, i) => {
      if (index === i) el.dataset.dropTarget = 'true';
      else delete el.dataset.dropTarget;
    });
  };

  const hitSlot = (x: number, y: number): number | null => {
    const slots = pinSlotsEl.querySelectorAll<HTMLElement>('.pin-slot');
    let best: number | null = null;
    let bestDist = Infinity;
    slots.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const pad = 10;
      if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) {
        const dist = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
    });
    return best;
  };

  const onMove = (e: PointerEvent): void => {
    if (!dragging) {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.hypot(dx, dy) < 4) return;
      // On touchscreens, let horizontal swipes on the swatch shelf scroll natively.
      if (source.kind === 'shelf' && e.pointerType === 'touch' && Math.abs(dx) > Math.abs(dy) * 1.1) {
        finish(false);
        return;
      }
      dragging = true;
      clearPinSelection();
      originEl.dataset.dragging = 'true';
      if (source.kind === 'shelf') {
        pinSlotsEl.querySelectorAll<HTMLElement>('.pin-slot').forEach((el) => { el.dataset.accepting = 'true'; });
      }
      ghost = document.createElement('div');
      ghost.className = 'drag-ghost';
      ghost.append(ghostOrbSvg(cube.puzzle, spec, cube.renderer.customImageSizes));
      document.body.append(ghost);
    }
    e.preventDefault();
    if (ghost) {
      ghost.style.left = `${e.clientX}px`;
      ghost.style.top = `${e.clientY}px`;
    }
    const hit = hitSlot(e.clientX, e.clientY);
    if (source.kind === 'slot') {
      if (hit !== null && hit !== currentSlotIndex) {
        const next: MainSlots = [...mainSlots];
        const [moved] = next.splice(currentSlotIndex, 1);
        next.splice(hit, 0, moved);
        mainSlots = next;
        currentSlotIndex = hit;
        persistMainColors();
        renderMainSwatches();
        renderPinsMenu();
        const activeSlot = pinSlotsEl.querySelectorAll<HTMLElement>('.pin-slot')[currentSlotIndex];
        if (activeSlot) activeSlot.dataset.dragging = 'true';
      }
    } else {
      setDropHighlight(hit);
    }
  };

  const finish = (commit: boolean): void => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    ghost?.remove();
    if (!dragging) return;
    // Swallow the trailing click fired right after pointerup on drag end.
    const swallow = (clickEvent: MouseEvent) => {
      clickEvent.stopPropagation();
      clickEvent.preventDefault();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 50);

    if (commit && source.kind === 'shelf' && dropTargetIndex !== null) {
      placeInSlot(dropTargetIndex, source.id);
    } else {
      renderPinsMenu();
    }
  };

  const onUp = () => finish(true);
  const onCancel = () => finish(false);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
}

function renderMainSwatches(): void {
  mainSwatches.replaceChildren();
  for (const id of mainSlots) {
    const spec = orbSpecFor(id);
    if (!spec) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch';
    if (isBuiltinTheme(id)) {
      btn.dataset.builtin = id;
      btn.setAttribute('aria-label', BUILTIN_LABELS[id]);
      btn.title = BUILTIN_LABELS[id];
      btn.addEventListener('click', () => applyTheme(id));
    } else {
      const item = spec as CustomTheme;
      btn.dataset.code = id;
      btn.setAttribute('aria-label', `Saved custom color ${shortCode(id)}`);
      btn.title = `${item.metallic ? 'Metallic' : (item.stickerCss || item.plasticCss) ? 'Pattern' : 'Custom'} (${shortCode(id)})`;
      btn.addEventListener('click', () => {
        applyCustom(item);
        applyTheme('custom');
      });
    }
    btn.append(ghostOrbSvg(cube.puzzle, spec, cube.renderer.customImageSizes));
    btn.setAttribute('aria-pressed', 'false');
    mainSwatches.append(btn);
  }
  syncThemeButtons();
}

function renderPinsMenu(): void {
  pinHintEl.textContent = selectedSlotIndex !== null
    ? `Pick a swatch for slot ${selectedSlotIndex + 1}`
    : selectedShelfId !== null
      ? 'Click a slot above to pin'
      : 'Drag to arrange';

  pinSlotsEl.replaceChildren();
  mainSlots.forEach((id, index) => {
    const spec = orbSpecFor(id);
    if (!spec) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pin-slot';
    btn.draggable = false;
    btn.dataset.slot = String(index);
    btn.dataset.id = id;
    if (selectedSlotIndex === index) btn.dataset.selected = 'true';
    if (selectedShelfId !== null && selectedSlotIndex === null) btn.dataset.accepting = 'true';
    btn.setAttribute('aria-label', `Main menu slot ${index + 1}: ${labelForId(id)}`);
    btn.title = `Slot ${index + 1}: ${labelForId(id)} (drag to rearrange)`;
    btn.append(ghostOrbSvg(cube.puzzle, spec, cube.renderer.customImageSizes));
    btn.addEventListener('pointerdown', (e) => startPinDrag(e, { kind: 'slot', index, id }, btn));
    btn.addEventListener('click', () => {
      if (selectedShelfId !== null) {
        const picked = selectedShelfId;
        clearPinSelection();
        placeInSlot(index, picked);
        return;
      }
      selectedSlotIndex = selectedSlotIndex === index ? null : index;
      renderPinsMenu();
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' && index > 0) {
        e.preventDefault();
        reorderMainSlots(index, index - 1);
        pinSlotsEl.querySelectorAll<HTMLElement>('.pin-slot')[index - 1]?.focus();
      } else if (e.key === 'ArrowRight' && index < MAX_MAIN_COLORS - 1) {
        e.preventDefault();
        reorderMainSlots(index, index + 1);
        pinSlotsEl.querySelectorAll<HTMLElement>('.pin-slot')[index + 1]?.focus();
      }
    });
    pinSlotsEl.append(btn);
  });

  pinShelfEl.replaceChildren();
  const makeShelfButton = (id: string, spec: BuiltinTheme | CustomTheme): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'shelf-swatch';
    btn.draggable = false;
    btn.dataset.id = id;
    if (selectedShelfId === id) btn.dataset.selected = 'true';
    const slotIdx = mainSlots.indexOf(id);
    const label = labelForId(id);
    btn.setAttribute('aria-label', slotIdx !== -1 ? `${label} (pinned in slot ${slotIdx + 1})` : `${label} (drag or click to pin)`);
    btn.title = slotIdx !== -1 ? `${label} — Main slot ${slotIdx + 1}` : `${label} — drag onto a slot above`;
    btn.append(ghostOrbSvg(cube.puzzle, spec, cube.renderer.customImageSizes));
    if (slotIdx !== -1) {
      const badge = document.createElement('span');
      badge.className = 'slot-badge';
      badge.textContent = String(slotIdx + 1);
      badge.setAttribute('aria-hidden', 'true');
      btn.append(badge);
    }
    btn.addEventListener('pointerdown', (e) => startPinDrag(e, { kind: 'shelf', id }, btn));
    btn.addEventListener('click', () => {
      if (selectedSlotIndex !== null) {
        const target = selectedSlotIndex;
        clearPinSelection();
        placeInSlot(target, id);
        return;
      }
      selectedShelfId = selectedShelfId === id ? null : id;
      renderPinsMenu();
    });
    return btn;
  };

  for (const name of BUILTIN_THEMES) {
    pinShelfEl.append(makeShelfButton(name, name));
  }
  if (savedColors.length) {
    const sep = document.createElement('span');
    sep.className = 'saved-sep';
    sep.setAttribute('aria-hidden', 'true');
    pinShelfEl.append(sep);
    for (const item of savedColors) {
      pinShelfEl.append(makeShelfButton(item.code, item));
    }
  }
  requestAnimationFrame(() => {
    syncScrollFade(pinShelfEl);
    syncPinHint();
  });
}

function deleteSavedColor(code: string): boolean {
  const before = savedColors.length;
  savedColors = savedColors.filter((c) => c.code !== code);
  if (savedColors.length === before) return false;
  const removedSlot = mainSlots.indexOf(code);
  if (removedSlot !== -1) {
    const fallback = BUILTIN_THEMES.find((b) => !mainSlots.includes(b)) ?? 'black';
    const next: MainSlots = [...mainSlots];
    next[removedSlot] = fallback;
    mainSlots = normalizeMainSlots(next);
    persistMainColors();
  }
  persistSavedColors();
  renderSavedColors();
  return true;
}

function saveCustomEntry(entry: CustomTheme): string {
  const code = encodeCustomTheme(entry);
  if (!savedColors.some((item) => item.code === code)) {
    savedColors.push({ ...entry, code });
    persistSavedColors();
    renderSavedColors();
    requestAnimationFrame(() => savedList.scrollTo({ left: savedList.scrollWidth, behavior: 'smooth' }));
  }
  return code;
}

function renderSavedColors(): void {
  // Show ONLY saved custom colors in the customization bar (no built-ins, no stars).
  savedList.replaceChildren();
  if (!savedColors.length) {
    const empty = document.createElement('span');
    empty.className = 'saved-empty';
    empty.textContent = 'None yet';
    savedList.append(empty);
  } else {
    for (const item of savedColors) {
      const chip = document.createElement('div');
      chip.className = 'saved-chip';
      chip.dataset.code = item.code;

      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'chip-swatch';
      swatch.append(ghostOrbSvg(cube.puzzle, item, cube.renderer.customImageSizes));
      swatch.setAttribute('aria-label', `Apply saved color ${shortCode(item.code)}`);
      swatch.title = `${item.metallic ? 'Metallic' : (item.stickerCss || item.plasticCss) ? 'Pattern' : 'Painted'} (${shortCode(item.code)})`;
      swatch.addEventListener('click', () => {
        applyCustom(item);
        if (cube.renderer.theme !== 'custom') applyTheme('custom');
        else syncSavedActive();
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'chip-del';
      del.setAttribute('aria-label', `Delete saved color ${item.code}`);
      del.title = 'Delete saved color';
      del.append(makeSvg('0 0 16 16', ['M4.5 4.5l7 7', 'M11.5 4.5l-7 7']));
      del.addEventListener('click', () => { deleteSavedColor(item.code); });

      chip.append(swatch, del);
      savedList.append(chip);
    }
  }

  renderMainSwatches();
  if (currentView === 'pins') renderPinsMenu();
  syncSavedActive();
  requestAnimationFrame(() => syncScrollFade(savedList));
}

function renderPatternDotSvg(cssPattern: string, idPrefix: string): { svg: SVGSVGElement; opaque: boolean } | null {
  const compile = getCssToSvg();
  if (!compile) {
    void loadCssToSvg();
    return null;
  }
  const res = compile(cssPattern, {
    width: STICKER_TEX_SIZE,
    height: STICKER_TEX_SIZE,
    idPrefix,
    imageSizes: cube.renderer.customImageSizes,
    quality: 'preview',
  });
  const doc = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.querySelector('parsererror')) return null;
  const imported = document.importNode(root, true) as unknown as SVGSVGElement;
  imported.classList.add('dot-svg');
  imported.setAttribute('aria-hidden', 'true');
  imported.removeAttribute('width');
  imported.removeAttribute('height');
  return { svg: imported, opaque: res.opaque };
}

let dotSquareEdges: readonly Edge2d[] | null = null;

function renderInsetDotSvg(spec: LinearGradientSpec, backingHex: string, insetMod: StickerInsetModule, idPrefix: string): SVGSVGElement {
  dotSquareEdges ??= insetMod.edgesFromPoly2d([[-1, -1], [1, -1], [1, 1], [-1, 1]]);
  const icon = document.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('viewBox', '-1 -1 2 2');
  icon.setAttribute('aria-hidden', 'true');
  icon.classList.add('dot-svg');
  const defs = document.createElementNS(SVG_NS, 'defs');
  icon.append(defs);
  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('x', '-1');
  bg.setAttribute('y', '-1');
  bg.setAttribute('width', '2');
  bg.setAttribute('height', '2');
  bg.setAttribute('fill', backingHex);
  icon.append(bg);
  const art = insetMod.buildInsetArtFromEdges(dotSquareEdges, 0.2, 1, spec, {
    scale: 1,
    pxToUnits: 1 / 48,
    bleed: 0.04,
    idPrefix: `${idPrefix}-ig`,
  });
  insetMod.appendInsetArtDom(defs, icon, art);
  return icon;
}

function setDotPreview(
  dot: HTMLElement,
  hex: string,
  cssPattern: string | null,
  idPrefix: string,
  inset = false,
  isPlastic = false,
): void {
  dot.removeAttribute('style');
  dot.style.setProperty('--dot-bg', hex);
  dot.querySelector('.dot-svg')?.remove();
  if (cssPattern) {
    if (inset) {
      const insetMod = getStickerInset();
      if (!insetMod) {
        void loadStickerInset();
        return;
      }
      const insetSpec = insetMod.parseLinearGradientSpec(cssPattern);
      if (insetSpec) {
        dot.prepend(renderInsetDotSvg(insetSpec, custom.plastic, insetMod, idPrefix));
        return;
      }
    }
    const rendered = renderPatternDotSvg(cssPattern, idPrefix);
    if (rendered) {
      if (!rendered.opaque && !isPlastic) dot.style.setProperty('--dot-bg', 'transparent');
      dot.prepend(rendered.svg);
    }
  }
}

let updatingFromInsetForm = false;
let insetFormHandle: InsetGradientFormHandle | null = null;
let insetFormPromise: Promise<InsetGradientFormHandle> | null = null;

function loadInsetGradientForm(): Promise<InsetGradientFormHandle> {
  if (insetFormHandle) return Promise.resolve(insetFormHandle);
  if (!insetFormPromise) {
    insetFormPromise = import('./inset-gradient-form')
      .then((mod) => {
        insetFormHandle = mod.mountInsetGradientForm({
          container: surfaceGradForm,
          openColorPicker: (opts) => {
            if (pickerModule?.getActivePickerTarget() === opts.target) {
              pickerModule.closeColorPicker();
              return;
            }
            const seq = ++pickerRequestSeq;
            void loadColorPicker().then((pMod) => {
              if (seq !== pickerRequestSeq || currentView !== 'surface' || surfaceTarget !== 'stickers' || !custom.stickerInset) return;
              pMod.openColorPicker({
                target: opts.target,
                anchor: opts.anchor,
                label: opts.label,
                hex: opts.hex,
                alpha: true,
                alphaValue: opts.alphaValue,
                onChange: opts.onChange,
                onCommit: opts.onCommit,
              });
            });
          },
          syncColorPicker: (target, hex, alphaValue) => {
            if (pickerModule?.getActivePickerTarget() === target) {
              pickerModule.syncColorPicker(hex, undefined, alphaValue);
            }
          },
          onChange: (spec, css, commit) => {
            updatingFromInsetForm = true;
            clearSurfaceInvalid();
            if (cube.renderer.theme !== 'custom') applyTheme('custom');
            const outerHex = spec.stops[0]?.color ?? custom.stickers;
            applyCustom(
              { stickers: outerHex, stickerCss: css, stickerInset: true, stickerAlign: false, metallic: false },
              { immediateFavicon: commit },
            );
            updatingFromInsetForm = false;
          },
        });
        return insetFormHandle;
      })
      .catch((err) => {
        insetFormPromise = null;
        throw err;
      });
  }
  return insetFormPromise;
}

function clearSurfaceInvalid(): void {
  delete surfaceInputWrap.dataset.invalid;
  if (surfaceTag.dataset.kind === 'invalid') {
    delete surfaceTag.dataset.kind;
    surfaceTag.hidden = true;
  }
}

function syncSurfaceUI({ forceInput = false } = {}): void {
  const isStickers = surfaceTarget === 'stickers';
  const title = isStickers ? (custom.metallic ? 'Finish' : 'Stickers') : 'Body';
  const hex = isStickers ? custom.stickers : custom.plastic;
  const activeCss = !custom.metallic
    ? ((isStickers ? custom.stickerCss : custom.plasticCss)?.trim() || null)
    : null;
  const showInsetToggle = isStickers && !custom.metallic;
  const insetOn = showInsetToggle && Boolean(custom.stickerInset);
  const insetMod = insetOn && activeCss ? getStickerInset() : null;
  if (insetOn && activeCss && !insetMod) void loadStickerInset();
  const parsedInsetGrad = insetMod && activeCss ? insetMod.parseLinearGradientSpec(activeCss) : null;
  const showGradForm = Boolean(insetOn && parsedInsetGrad);
  const hideAlign = !activeCss || insetOn;

  surfaceTitle.textContent = title;
  setDotPreview(surfaceDot, hex, activeCss, 'dot-sf', insetOn, !isStickers);
  surfaceColorBtn.title = `Choose ${title.toLowerCase()} color`;
  surfaceInsetBtn.hidden = !showInsetToggle;
  surfaceInsetBtn.setAttribute('aria-pressed', String(insetOn));
  surfaceGradForm.hidden = !showGradForm;
  surfaceAlignBtn.hidden = hideAlign;
  if (hideAlign) {
    closeOpenFaceAlign();
  } else if (faceAlignModule?.isFaceAlignPopoverOpen()) {
    faceAlignModule.syncFaceAlignPopover(surfaceTarget, custom, cube.renderer.customImageSizes);
  }

  if (!showGradForm && pickerModule?.getActivePickerTarget() === 'inset-stop') {
    pickerModule.closeColorPicker();
  }
  if (parsedInsetGrad && !updatingFromInsetForm) {
    if (insetFormHandle) {
      insetFormHandle.setSpec(parsedInsetGrad);
    } else {
      void loadInsetGradientForm().then((handle) => {
        if (surfaceTarget !== 'stickers' || custom.metallic || !custom.stickerInset) return;
        const cssNow = custom.stickerCss?.trim();
        const modNow = getStickerInset();
        const specNow = cssNow && modNow ? modNow.parseLinearGradientSpec(cssNow) : null;
        if (specNow && !updatingFromInsetForm) handle.setSpec(specNow);
      });
    }
  }

  if (forceInput || document.activeElement !== surfacePaste) {
    if (activeCss) {
      surfacePaste.value = activeCss.replace(/\s+/g, ' ').trim();
    } else if (forceInput) {
      surfacePaste.value = '';
    }
  }

  if (surfaceInputWrap.dataset.invalid !== 'true') {
    if (activeCss) {
      surfaceTag.hidden = false;
      surfaceTag.textContent = isSvgMarkup(activeCss) ? 'SVG' : 'CSS';
      delete surfaceTag.dataset.kind;
    } else if (surfacePaste.value.trim()) {
      surfaceTag.hidden = false;
      surfaceTag.textContent = hex;
      delete surfaceTag.dataset.kind;
    } else {
      surfaceTag.hidden = true;
      delete surfaceTag.dataset.kind;
    }
  }
  surfaceClear.hidden = !activeCss && !surfacePaste.value.trim();
}

function openSurfaceMenu(target: SurfaceTarget): void {
  if (target === 'plastic' && custom.metallic) return;
  surfaceTarget = target;
  clearSurfaceInvalid();
  if (target === 'stickers' && custom.stickerInset) {
    void loadStickerInset();
    void loadInsetGradientForm();
  }
  setMenuView('surface');
}

let surfaceApplySeq = 0;

function applySurfaceCode(raw: string, { commit = false } = {}): void {
  const seq = ++surfaceApplySeq;
  const trimmed = raw.trim();
  clearSurfaceInvalid();
  const isStickers = surfaceTarget === 'stickers';

  if (!trimmed) {
    const hadCss = isStickers ? Boolean(custom.stickerCss) : Boolean(custom.plasticCss);
    if (hadCss) {
      if (cube.renderer.theme !== 'custom') applyTheme('custom');
      applyCustom(
        isStickers
          ? { stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }
          : { plasticCss: null, plasticAlign: false, plasticFaceRot: null },
        { immediateFavicon: commit },
      );
    } else {
      syncSurfaceUI();
    }
    return;
  }

  if (isSvgMarkup(trimmed) || isCssBackgroundInput(trimmed)) {
    const rawSvg = isSvgMarkup(trimmed);
    const normalized = rawSvg ? trimmed : normalizeCssBackground(trimmed);
    if (isStickers && custom.stickerInset && !rawSvg) {
      const insetMod = getStickerInset();
      if (!insetMod) {
        void loadStickerInset().then(() => {
          if (seq === surfaceApplySeq && surfacePaste.value.trim() === trimmed) {
            applySurfaceCode(trimmed, { commit });
          }
        });
        return;
      }
      const insetSpec = insetMod.parseLinearGradientSpec(normalized);
      if (insetSpec) {
        if (cube.renderer.theme !== 'custom') applyTheme('custom');
        applyCustom({ stickers: insetSpec.stops[0].color, stickerCss: normalized, metallic: false }, { immediateFavicon: commit });
        return;
      }
    }
    const compile = getCssToSvg();
    if (!compile) {
      void loadCssToSvg().then(() => {
        if (seq === surfaceApplySeq && surfacePaste.value.trim() === trimmed) {
          applySurfaceCode(trimmed, { commit });
        }
      });
      return;
    }
    const res = compile(normalized, {
      width: STICKER_TEX_SIZE,
      height: STICKER_TEX_SIZE,
      idPrefix: isStickers ? 'cube-css' : 'cube-body-css',
      imageSizes: cube.renderer.customImageSizes,
    });
    let svgParseError = false;
    if (rawSvg) {
      const parsed = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
      svgParseError = Boolean(parsed.documentElement.querySelector('parsererror'));
    }
    if (!svgParseError && res.layers.length > 0) {
      if (cube.renderer.theme !== 'custom') applyTheme('custom');
      if (isStickers) {
        const insetSpec = custom.stickerInset ? getStickerInset()?.parseLinearGradientSpec(normalized) ?? null : null;
        const stickers = insetSpec
          ? insetSpec.stops[0].color
          : (res.opaque && res.representativeColor
            ? res.representativeColor
            : (res.representativeColor ? `${stripHexAlpha(res.representativeColor)}80` : '#00000000'));
        applyCustom({ stickers, stickerCss: normalized, metallic: false }, { immediateFavicon: commit });
      } else {
        const patch: Partial<CustomTheme> = { plasticCss: normalized, metallic: false };
        if (res.opaque && res.representativeColor) patch.plastic = res.representativeColor;
        applyCustom(patch, { immediateFavicon: commit });
      }
      return;
    }
    if (!svgParseError && res.backgroundColor) {
      const bgHex = parseColorInput(res.backgroundColor);
      if (bgHex) {
        if (cube.renderer.theme !== 'custom') applyTheme('custom');
        applyCustom(
          isStickers
            ? { stickers: bgHex, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }
            : { plastic: bgHex, plasticCss: null, plasticAlign: false, plasticFaceRot: null },
          { immediateFavicon: commit },
        );
        return;
      }
    }
  }

  const solidHex = parseColorInput(trimmed);
  if (solidHex) {
    if (cube.renderer.theme !== 'custom') applyTheme('custom');
    applyCustom(
      isStickers
        ? { stickers: solidHex, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }
        : { plastic: solidHex, plasticCss: null, plasticAlign: false, plasticFaceRot: null },
      { immediateFavicon: commit },
    );
    return;
  }

  if (commit) {
    surfaceInputWrap.dataset.invalid = 'true';
    surfaceTag.hidden = false;
    surfaceTag.textContent = 'Invalid';
    surfaceTag.dataset.kind = 'invalid';
  }
  surfaceClear.hidden = false;
}

function syncCustomUI(): void {
  const effectiveLogo = custom.logoColor ?? autoLogoColorForCustom(custom);
  const cssPattern = !custom.metallic ? (custom.stickerCss?.trim() || null) : null;
  const plasticPattern = !custom.metallic ? (custom.plasticCss?.trim() || null) : null;
  setDotPreview(stickersDot, custom.metallic ? stripHexAlpha(custom.stickers) : custom.stickers, cssPattern, 'dot-st', Boolean(custom.stickerInset), false);
  setDotPreview(plasticDot, custom.plastic, plasticPattern, 'dot-pl', false, true);
  logoNavDot.style.setProperty('--dot-bg', effectiveLogo);
  logoNav.dataset.off = String(!custom.logo);
  logoDot.style.setProperty('--dot-bg', effectiveLogo);
  logoFilmDot.style.setProperty('--dot-bg', custom.logoFilmColor ?? 'transparent');
  customSwatch.style.setProperty('--custom-dot', custom.stickers);
  stickersLabel.dataset.alt = String(custom.metallic);
  stickersLabel.querySelector('.swap-a')?.setAttribute('aria-hidden', String(custom.metallic));
  stickersLabel.querySelector('.swap-b')?.setAttribute('aria-hidden', String(!custom.metallic));
  stickersPick.classList.toggle('nav-pick', !custom.metallic);
  if (custom.metallic) {
    stickersPick.setAttribute('aria-haspopup', 'dialog');
    stickersPick.setAttribute('aria-expanded', String(pickerModule?.getActivePickerTarget() === 'finish'));
    stickersPick.title = 'Choose metallic finish color';
  } else {
    stickersPick.removeAttribute('aria-haspopup');
    stickersPick.removeAttribute('aria-expanded');
    stickersPick.title = 'Edit stickers color or pattern';
  }
  bodyPick.disabled = custom.metallic;
  bodyPick.dataset.disabled = String(custom.metallic);
  metallicButton.setAttribute('aria-pressed', String(custom.metallic));
  logoButton.setAttribute('aria-pressed', String(custom.logo));
  logoAutoButton.disabled = !custom.logo;
  logoAutoButton.setAttribute('aria-pressed', String(custom.logo && custom.logoColor === null));
  logoPick.disabled = !custom.logo;
  logoPick.dataset.disabled = String(!custom.logo);
  logoPick.title = custom.logoColor ? `Logo solid color (${custom.logoColor})` : 'Color on logo sticker solid mark (auto contrast)';
  logoFilmPick.disabled = !custom.logo;
  logoFilmPick.dataset.disabled = String(!custom.logo);
  logoFilmPick.title = custom.logoFilmColor
    ? `Logo transparent area color (${custom.logoFilmColor})`
    : 'Color on logo sticker transparent area (clear)';
  logoFilmClear.hidden = !custom.logo || !custom.logoFilmColor;
  const outlinePct = Math.round((custom.logoOutline ?? 1) * 100);
  logoOutlineField.dataset.disabled = String(!custom.logo);
  logoOutlineSlider.disabled = !custom.logo;
  if (document.activeElement !== logoOutlineSlider) logoOutlineSlider.value = String(outlinePct);
  logoOutlineVal.textContent = `${outlinePct}%`;
  if (currentView === 'surface') syncSurfaceUI();
  syncSavedActive();
  syncOpenPicker();
}

function applyCustom(next: Partial<CustomTheme>, { save = true, immediateFavicon = true } = {}): void {
  const stickerCss = 'stickerCss' in next
    ? (next.stickerCss?.trim() || null)
    : (custom.stickerCss ?? null);
  const plasticCss = 'plasticCss' in next
    ? (next.plasticCss?.trim() || null)
    : (custom.plasticCss ?? null);
  const stickerInset = Boolean(stickerCss && ('stickerInset' in next ? next.stickerInset : custom.stickerInset));
  custom = {
    stickers: next.stickers ? next.stickers.toLowerCase() : custom.stickers,
    plastic: next.plastic ? next.plastic.toLowerCase() : custom.plastic,
    metallic: next.metallic ?? custom.metallic,
    logo: next.logo ?? custom.logo,
    logoColor: 'logoColor' in next
      ? (next.logoColor ? next.logoColor.toLowerCase() : null)
      : custom.logoColor,
    logoFilmColor: 'logoFilmColor' in next
      ? (next.logoFilmColor ? next.logoFilmColor.toLowerCase() : null)
      : (custom.logoFilmColor ?? null),
    logoOutline: normalizeLogoOutline('logoOutline' in next ? next.logoOutline : custom.logoOutline),
    stickerCss,
    stickerAlign: Boolean(stickerCss && !stickerInset && ('stickerAlign' in next ? next.stickerAlign : custom.stickerAlign)),
    stickerFaceRot: stickerCss && !stickerInset
      ? normalizeFaceRot('stickerFaceRot' in next ? next.stickerFaceRot : custom.stickerFaceRot)
      : null,
    stickerInset,
    plasticCss,
    plasticAlign: Boolean(plasticCss && ('plasticAlign' in next ? next.plasticAlign : custom.plasticAlign)),
    plasticFaceRot: plasticCss
      ? normalizeFaceRot('plasticFaceRot' in next ? next.plasticFaceRot : custom.plasticFaceRot)
      : null,
  };
  if (custom.logoFilmColor) lastLogoFilmRgb = stripHexAlpha(custom.logoFilmColor);
  cube.setCustomTheme(custom);
  if (cube.renderer.theme === 'custom') cube.toggleLogo(custom.logo);
  syncCustomUI();
  if (save) {
    try { localStorage.setItem(CUSTOM_THEME_KEY, JSON.stringify(custom)); } catch { /* not remembered */ }
  }
  if (cube.renderer.theme === 'custom') refreshFavicon(immediateFavicon);
}

function applyTheme(name: ThemeName, save = true): void {
  cube.setTheme(name);
  cube.toggleLogo(name === 'custom' ? custom.logo : true);
  if (name === 'custom') syncCustomUI();
  else {
    closeOpenFaceAlign();
    stickersDot.querySelector('.dot-svg')?.remove();
    plasticDot.querySelector('.dot-svg')?.remove();
    surfaceDot.querySelector('.dot-svg')?.remove();
    syncSavedActive();
  }
  refreshFavicon(true);
  if (save) {
    try { localStorage.setItem(THEME_KEY, name); } catch { /* not remembered */ }
  }
}

// Render saved color list & pinned main-menu swatches before restoring active theme.
renderSavedColors();

// Check for a shared ?color=<code> link first; otherwise restore saved localStorage state.
const sharedParam = new URLSearchParams(location.search).get('color');
const sharedCustom = sharedParam ? decodeCustomTheme(sharedParam) : null;
let initialTheme: ThemeName = cube.renderer.theme;
if (sharedCustom) {
  initialTheme = 'custom';
  applyCustom(sharedCustom, { save: true });
  applyTheme('custom', true);
  // Strip ?color from the URL after importing so future edits survive reloads.
  try {
    const clean = new URL(location.href);
    clean.searchParams.delete('color');
    history.replaceState(null, '', clean.toString());
  } catch { /* ignore history restrictions */ }
} else {
  applyCustom(custom, { save: false });
  try {
    const savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme && isTheme(savedTheme)) initialTheme = savedTheme;
  } catch { /* storage unavailable */ }
  applyTheme(initialTheme, false);
}

// Capped boot gate: if the initial theme (e.g. a shared ?color= pattern URL or
// restored custom pattern) needs an async texture chunk, briefly hold the first
// cube paint (at most 250ms) so frame 1 arrives already textured with zero flash,
// while never stalling on slow/offline networks.
const BOOT_GATE_CAP_MS = 250;
if (initialTheme === 'custom' && !custom.metallic) {
  const sCss = custom.stickerCss?.trim() ?? '';
  const pCss = custom.plasticCss?.trim() ?? '';
  const needed: Promise<unknown>[] = [];
  if (sCss && custom.stickerInset) {
    needed.push(
      loadStickerInset().then((mod) => (
        mod.parseLinearGradientSpec(sCss) ? null : loadCssToSvg()
      )),
    );
  } else if (sCss) {
    needed.push(loadCssToSvg());
  }
  if (pCss) needed.push(loadCssToSvg());
  if (needed.length) {
    page.dataset.bootWait = '';
    cube.setBootHold(true);
    let capTimer: number | undefined;
    const cap = new Promise<void>((resolve) => {
      capTimer = window.setTimeout(resolve, BOOT_GATE_CAP_MS);
    });
    void Promise.race([Promise.allSettled(needed), cap]).then(() => {
      clearTimeout(capTimer);
      delete page.dataset.bootWait;
      cube.setBootHold(false);
    });
  }
}

customSwatch.addEventListener('click', () => {
  const active = cube.renderer.theme;
  if (active !== 'custom') applyCustom(BUILTIN_CUSTOM_BASES[active], { save: false });
  setMenuView('colors');
});

colorsSave.addEventListener('click', () => {
  if (cube.renderer.theme !== 'custom') return;
  const code = encodeCustomTheme(custom);
  if (savedColors.some((item) => item.code === code)) return;
  saveCustomEntry(custom);
  say('Custom color saved.');
});

colorsPins.addEventListener('click', () => setMenuView('pins'));
pinsBack.addEventListener('click', () => setMenuView('colors'));
surfaceBack.addEventListener('click', () => setMenuView('colors'));
logoBack.addEventListener('click', () => setMenuView('colors'));
colorsBack.addEventListener('click', () => setMenuView('main'));
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (currentView === 'pins' || currentView === 'surface' || currentView === 'logo') {
    event.preventDefault();
    setMenuView('colors');
  } else if (currentView === 'colors') {
    event.preventDefault();
    setMenuView('main');
  }
});

stickersPick.addEventListener('click', () => {
  if (custom.metallic) toggleColorPicker('finish');
  else openSurfaceMenu('stickers');
});
bodyPick.addEventListener('click', () => openSurfaceMenu('plastic'));
logoNav.addEventListener('click', () => setMenuView('logo'));

surfaceColorBtn.addEventListener('click', () => toggleColorPicker(surfaceTarget));

let insetToggleSeq = 0;

surfaceInsetBtn.addEventListener('click', () => {
  if (surfaceTarget !== 'stickers' || custom.metallic) return;
  if (cube.renderer.theme !== 'custom') applyTheme('custom');
  const seq = ++insetToggleSeq;
  if (custom.stickerInset) {
    applyCustom({ stickerInset: false });
    return;
  }
  clearSurfaceInvalid();
  const applyInsetOn = (insetMod: StickerInsetModule, form: InsetGradientFormHandle | null) => {
    if (seq !== insetToggleSeq || surfaceTarget !== 'stickers' || custom.metallic) return;
    const existing = custom.stickerCss?.trim() ?? '';
    if (existing) {
      const parsed = insetMod.parseLinearGradientSpec(existing);
      if (parsed) {
        form?.setSpec(parsed);
        applyCustom({ stickers: parsed.stops[0].color, stickerInset: true, stickerAlign: false, metallic: false });
      } else {
        applyCustom({ stickerInset: true, stickerAlign: false, metallic: false });
      }
      return;
    }
    const spec = insetMod.defaultInsetSpec(custom.stickers, custom.plastic);
    const css = insetMod.formatLinearGradientCss(spec);
    form?.setSpec(spec);
    applyCustom({ stickers: spec.stops[0].color, stickerCss: css, stickerInset: true, stickerAlign: false, metallic: false });
  };
  const insetMod = getStickerInset();
  if (insetMod && insetFormHandle) {
    applyInsetOn(insetMod, insetFormHandle);
    return;
  }
  void Promise.all([loadStickerInset(), loadInsetGradientForm()]).then(([mod, form]) => {
    applyInsetOn(mod, form);
  });
});

surfacePaste.addEventListener('focus', () => {
  void loadCssToSvg();
});

surfaceAlignBtn.addEventListener('click', () => {
  if (surfaceAlignBtn.hidden) return;
  closeOpenPicker();
  if (faceAlignModule?.isFaceAlignPopoverOpen()) {
    faceAlignModule.closeFaceAlignPopover();
    return;
  }
  const target = surfaceTarget;
  const seq = ++faceAlignRequestSeq;
  void loadFaceAlignPopover().then((mod) => {
    if (seq !== faceAlignRequestSeq || currentView !== 'surface' || surfaceAlignBtn.hidden) return;
    mod.openFaceAlignPopover({
      target,
      anchor: surfaceAlignBtn,
      puzzle: cube.puzzle,
      custom,
      imageSizes: cube.renderer.customImageSizes,
      onUpdate: (patch) => {
        if (cube.renderer.theme !== 'custom') applyTheme('custom');
        applyCustom(patch, { immediateFavicon: false });
      },
      onClose: () => refreshFavicon(true),
    });
  });
});

surfacePaste.addEventListener('paste', (event) => {
  const text = event.clipboardData?.getData('text/plain');
  if (text === undefined) return;
  event.preventDefault();
  clearTimeout(surfaceCodeTimer);
  surfaceCodeTimer = undefined;
  const compact = text.replace(/\r?\n\s*/g, ' ').trim();
  const start = surfacePaste.selectionStart ?? surfacePaste.value.length;
  const end = surfacePaste.selectionEnd ?? surfacePaste.value.length;
  const nextVal = surfacePaste.value.slice(0, start) + compact + surfacePaste.value.slice(end);
  surfacePaste.value = nextVal;
  const caret = start + compact.length;
  surfacePaste.setSelectionRange(caret, caret);
  applySurfaceCode(nextVal, { commit: true });
});

surfacePaste.addEventListener('input', () => {
  clearTimeout(surfaceCodeTimer);
  surfaceCodeTimer = undefined;
  if (/[\r\n]/.test(surfacePaste.value)) {
    const pos = surfacePaste.selectionStart ?? surfacePaste.value.length;
    const before = surfacePaste.value.slice(0, pos).replace(/\r?\n\s*/g, ' ');
    const full = surfacePaste.value.replace(/\r?\n\s*/g, ' ');
    surfacePaste.value = full;
    surfacePaste.setSelectionRange(before.length, before.length);
  }
  const raw = surfacePaste.value;
  clearSurfaceInvalid();
  surfaceClear.hidden = !raw.trim() && !(surfaceTarget === 'stickers' ? custom.stickerCss : custom.plasticCss);
  surfaceCodeTimer = window.setTimeout(() => {
    surfaceCodeTimer = undefined;
    applySurfaceCode(surfacePaste.value, { commit: !surfacePaste.value.trim() });
  }, 160);
});

surfacePaste.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    clearTimeout(surfaceCodeTimer);
    surfaceCodeTimer = undefined;
    applySurfaceCode(surfacePaste.value, { commit: true });
  }
});

surfacePaste.addEventListener('blur', () => {
  if (surfaceCodeTimer !== undefined) {
    clearTimeout(surfaceCodeTimer);
    surfaceCodeTimer = undefined;
    applySurfaceCode(surfacePaste.value, { commit: true });
  }
});

surfaceClear.addEventListener('pointerdown', (event) => {
  event.preventDefault();
});

surfaceClear.addEventListener('click', () => {
  clearTimeout(surfaceCodeTimer);
  surfaceCodeTimer = undefined;
  clearSurfaceInvalid();
  surfacePaste.value = '';
  applySurfaceCode('', { commit: true });
  surfacePaste.focus();
});

metallicButton.addEventListener('click', () => {
  if (cube.renderer.theme !== 'custom') applyTheme('custom');
  applyCustom({ metallic: !custom.metallic });
});

logoButton.addEventListener('click', () => {
  if (cube.renderer.theme !== 'custom') applyTheme('custom');
  applyCustom({ logo: !custom.logo });
});

logoPick.addEventListener('click', () => toggleColorPicker('logo'));
logoFilmPick.addEventListener('click', () => toggleColorPicker('logo-film'));

logoFilmClear.addEventListener('click', () => {
  if (cube.renderer.theme !== 'custom') applyTheme('custom');
  applyCustom({ logoFilmColor: null }, { immediateFavicon: false });
});

logoAutoButton.addEventListener('click', () => {
  if (!custom.logo) return;
  if (cube.renderer.theme !== 'custom') applyTheme('custom');
  if (custom.logoColor === null) {
    applyCustom({ logoColor: autoLogoColorForCustom(custom) }, { immediateFavicon: false });
  } else {
    applyCustom({ logoColor: null }, { immediateFavicon: false });
  }
});

logoOutlineSlider.addEventListener('input', () => {
  if (cube.renderer.theme !== 'custom') applyTheme('custom');
  const next = normalizeLogoOutline(Number(logoOutlineSlider.value) / 100);
  applyCustom({ logoOutline: next }, { immediateFavicon: false });
});

logoOutlineField.addEventListener('dblclick', () => {
  if (!custom.logo) return;
  if (cube.renderer.theme !== 'custom') applyTheme('custom');
  applyCustom({ logoOutline: null }, { immediateFavicon: false });
});

let shareResetTimer: number | undefined;
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

colorsShare.addEventListener('click', () => {
  const code = encodeCustomTheme(custom);
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('color', code);
  void copyText(url.toString()).then((copied) => {
    const label = custom.stickerCss || custom.plasticCss ? 'pattern' : shortCode(code);
    say(copied ? `Color link copied (${label})` : `Color code: ${shortCode(code)}`);
    if (copied) {
      colorsShare.dataset.copied = 'true';
      clearTimeout(shareResetTimer);
      shareResetTimer = window.setTimeout(() => delete colorsShare.dataset.copied, 1600);
    }
  });
});

cube.addEventListener('pattern', () => {
  if (cube.renderer.theme === 'custom') {
    syncCustomUI();
    refreshFavicon(true);
    renderSavedColors();
  }
});

onCssToSvgLoaded(() => {
  syncCustomUI();
  renderSavedColors();
  refreshFavicon(true);
});

onStickerInsetLoaded(() => {
  syncCustomUI();
  renderSavedColors();
  refreshFavicon(true);
});

// Expose full colour customization to the DevTools console (`cube.color(...)` & `cube.colors`).
Object.assign(consoleCube, createColorConsole({
  getTheme: () => cube.renderer.theme,
  getCustom: () => ({ ...custom }),
  getCssResult: () => cube.renderer.customCssResult,
  getPlasticCssResult: () => cube.renderer.customPlasticCssResult,
  getImageSizes: () => cube.renderer.customImageSizes,
  getSaved: () => savedColors,
  getMainSlots: () => mainSlots,
  applyTheme,
  applyCustom,
  saveCurrent: () => (cube.renderer.theme === 'custom' ? saveCustomEntry(custom) : null),
  saveCustom: saveCustomEntry,
  removeSaved: deleteSavedColor,
  placeInSlot,
  setMainSlots: (slots) => {
    mainSlots = normalizeMainSlots(slots);
    persistMainColors();
    renderMainSwatches();
    renderPinsMenu();
  },
  reorderMainSlots,
  setMenuView,
  copyText,
}));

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
  const scheme = currentScheme();
  document.documentElement.dataset.resolvedScheme = scheme;
  const label = `Switch to ${scheme === 'dark' ? 'light' : 'dark'} mode`;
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
