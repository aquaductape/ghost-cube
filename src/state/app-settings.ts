// Persistent reactive user preferences exposed in Help -> Settings.

import { createSignal } from 'solid-js';

const CUSTOM_FAVICON_KEY = 'ghost-cube-setting-custom-favicon';
const ROUNDED_BEVELS_KEY = 'ghost-cube-setting-rounded-bevels';
const HTML_IN_CANVAS_KEY = 'ghost-cube-setting-html-in-canvas';
const SHOW_LIVE_TAB_KEY = 'ghost-cube-setting-show-live-tab';

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === 'on' || raw === 'true' || raw === '1') return true;
    if (raw === 'off' || raw === 'false' || raw === '0') return false;
  } catch { /* storage unavailable */ }
  return fallback;
}

function writeBoolPref(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? 'on' : 'off');
  } catch { /* storage unavailable */ }
}

// Synchronous backing mirrors alongside Solid signals so imperative code
// (engine bootstrap, timers, event handlers, effect callbacks) can read the
// current setting without triggering Solid 2.0 STRICT_READ_UNTRACKED warnings.
let customFaviconNow = readBoolPref(CUSTOM_FAVICON_KEY, true);
let roundedBevelsNow = readBoolPref(ROUNDED_BEVELS_KEY, false);
let htmlInCanvasNow = readBoolPref(HTML_IN_CANVAS_KEY, true);
let showLiveTabButtonsNow = readBoolPref(SHOW_LIVE_TAB_KEY, false);

const [customFavicon, setCustomFaviconSignal] = createSignal<boolean>(customFaviconNow);
const [roundedBevels, setRoundedBevelsSignal] = createSignal<boolean>(roundedBevelsNow);
const [htmlInCanvasEnabled, setHtmlInCanvasEnabledSignal] = createSignal<boolean>(htmlInCanvasNow);
const [showLiveTabButtons, setShowLiveTabButtonsSignal] = createSignal<boolean>(showLiveTabButtonsNow);

export type StickerInteractMode = 'sticker' | 'cube' | 'both';

let stickerInteractModeNow: StickerInteractMode = 'sticker';
const [stickerInteractMode, setStickerInteractModeSignal] = createSignal<StickerInteractMode>(stickerInteractModeNow);
const stickerInteractListeners = new Set<(mode: StickerInteractMode) => void>();
let remoteKeyboardOpenNow = false;
const [remoteKeyboardOpen, setRemoteKeyboardOpenSignal] = createSignal<boolean>(remoteKeyboardOpenNow);

export {
  customFavicon,
  htmlInCanvasEnabled,
  remoteKeyboardOpen,
  roundedBevels,
  showLiveTabButtons,
  stickerInteractMode,
};

export function getCustomFavicon(): boolean {
  return customFaviconNow;
}

export function getRoundedBevelsPref(): boolean {
  return roundedBevelsNow;
}

export function getHtmlInCanvasPref(): boolean {
  return htmlInCanvasNow;
}

export function getShowLiveTabButtons(): boolean {
  return showLiveTabButtonsNow;
}

export function getRemoteKeyboardOpen(): boolean {
  return remoteKeyboardOpenNow;
}

export function setRemoteKeyboardOpen(open: boolean): void {
  if (remoteKeyboardOpenNow === open) return;
  remoteKeyboardOpenNow = open;
  setRemoteKeyboardOpenSignal(open);
}

export function getStickerInteractMode(): StickerInteractMode {
  return stickerInteractModeNow;
}

export function setStickerInteractMode(mode: StickerInteractMode): void {
  if (stickerInteractModeNow === mode) return;
  stickerInteractModeNow = mode;
  setStickerInteractModeSignal(mode);
  for (const fn of stickerInteractListeners) {
    try { fn(mode); } catch { /* ignore */ }
  }
}

export function onStickerInteractModeChange(listener: (mode: StickerInteractMode) => void): () => void {
  stickerInteractListeners.add(listener);
  return () => { stickerInteractListeners.delete(listener); };
}

export function setCustomFavicon(on: boolean): void {
  customFaviconNow = on;
  setCustomFaviconSignal(on);
  writeBoolPref(CUSTOM_FAVICON_KEY, on);
}

export function setRoundedBevelsPref(on: boolean, persist = true): void {
  roundedBevelsNow = on;
  setRoundedBevelsSignal(on);
  if (persist) writeBoolPref(ROUNDED_BEVELS_KEY, on);
}

export function setHtmlInCanvasPref(on: boolean, persist = true): void {
  htmlInCanvasNow = on;
  setHtmlInCanvasEnabledSignal(on);
  if (persist) writeBoolPref(HTML_IN_CANVAS_KEY, on);
}

export function setShowLiveTabButtons(on: boolean): void {
  showLiveTabButtonsNow = on;
  setShowLiveTabButtonsSignal(on);
  writeBoolPref(SHOW_LIVE_TAB_KEY, on);
}
