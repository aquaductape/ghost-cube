// Persistent reactive preferences for the Color Picker tooltip.
// Shared between the main Ghost Cube app and the dev Gradient Lab.

import { createSignal } from 'solid-js';

export type MobileTooltipPlacement = 'bottom' | 'above';

const OPACITY_SLIDER_KEY = 'ghost-cube-picker-opacity-slider';
const MOBILE_PLACEMENT_KEY = 'ghost-cube-picker-mobile-placement';

function readOpacitySlider(): boolean {
  try { return localStorage.getItem(OPACITY_SLIDER_KEY) === 'on'; } catch { return false; }
}

function readMobilePlacement(): MobileTooltipPlacement {
  try {
    const v = localStorage.getItem(MOBILE_PLACEMENT_KEY);
    if (v === 'above' || v === 'bottom') return v;
  } catch { /* storage unavailable */ }
  return 'bottom';
}

const [showOpacitySlider, setShowOpacitySliderSignal] = createSignal<boolean>(readOpacitySlider());
const [mobileTooltipPlacement, setMobileTooltipPlacementSignal] =
  createSignal<MobileTooltipPlacement>(readMobilePlacement());

const mobileQuery = typeof window !== 'undefined' ? window.matchMedia('(max-width: 639px)') : null;
const [isMobileViewport, setIsMobileViewport] = createSignal<boolean>(mobileQuery?.matches ?? false);
mobileQuery?.addEventListener('change', (e) => setIsMobileViewport(e.matches));

export { isMobileViewport, mobileTooltipPlacement, showOpacitySlider };

export function setShowOpacitySlider(on: boolean): void {
  setShowOpacitySliderSignal(on);
  try { localStorage.setItem(OPACITY_SLIDER_KEY, on ? 'on' : 'off'); } catch { /* ignore */ }
}

export function setMobileTooltipPlacement(placement: MobileTooltipPlacement): void {
  setMobileTooltipPlacementSignal(placement);
  try { localStorage.setItem(MOBILE_PLACEMENT_KEY, placement); } catch { /* ignore */ }
}
