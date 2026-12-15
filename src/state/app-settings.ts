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

const [customFavicon, setCustomFaviconSignal] = createSignal<boolean>(
  readBoolPref(CUSTOM_FAVICON_KEY, true),
);
const [roundedBevels, setRoundedBevelsSignal] = createSignal<boolean>(
  readBoolPref(ROUNDED_BEVELS_KEY, false),
);
const [htmlInCanvasEnabled, setHtmlInCanvasEnabledSignal] = createSignal<boolean>(
  readBoolPref(HTML_IN_CANVAS_KEY, true),
);
const [showLiveTabButtons, setShowLiveTabButtonsSignal] = createSignal<boolean>(
  readBoolPref(SHOW_LIVE_TAB_KEY, false),
);

export {
  customFavicon,
  htmlInCanvasEnabled,
  roundedBevels,
  showLiveTabButtons,
};

export function setCustomFavicon(on: boolean): void {
  setCustomFaviconSignal(on);
  writeBoolPref(CUSTOM_FAVICON_KEY, on);
}

export function setRoundedBevelsPref(on: boolean, persist = true): void {
  setRoundedBevelsSignal(on);
  if (persist) writeBoolPref(ROUNDED_BEVELS_KEY, on);
}

export function setHtmlInCanvasPref(on: boolean, persist = true): void {
  setHtmlInCanvasEnabledSignal(on);
  if (persist) writeBoolPref(HTML_IN_CANVAS_KEY, on);
}

export function setShowLiveTabButtons(on: boolean): void {
  setShowLiveTabButtonsSignal(on);
  writeBoolPref(SHOW_LIVE_TAB_KEY, on);
}
