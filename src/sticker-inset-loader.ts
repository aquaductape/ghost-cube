// Lightweight constants/helpers and on-demand async loader for per-sticker
// concentric inset geometry and CSS linear-gradient contours (`./sticker-inset`).
// Keeps default sessions free of the inset polygon engine until Inset is used.

import { hexAlpha, parseHex, stripHexAlpha } from './color';
import type { Edge2d, LinearGradientSpec, StickerInsetArt, StickerInsetGeometry } from './sticker-inset';

export type { Edge2d, LinearGradientSpec, StickerInsetArt, StickerInsetGeometry };

export type StickerInsetModule = typeof import('./sticker-inset');

export const INSET_SVG_SCALE = 100;

function formatCssStopHex(hex: string): string {
  const a = hexAlpha(hex);
  if (a <= 0.004) return 'transparent';
  if (a >= 0.996) return stripHexAlpha(hex);
  const [r, g, b] = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${Math.round(a * 100) / 100})`;
}

export function defaultInsetCss(outerHex: string, innerHex: string): string {
  const outer = outerHex.toLowerCase();
  const inner = innerHex.toLowerCase() === outer ? '#1a1c20' : innerHex.toLowerCase();
  const oStr = formatCssStopHex(outer);
  const iStr = formatCssStopHex(inner);
  return `linear-gradient(${oStr} 0px, ${oStr} 10px, ${iStr} 10px, ${iStr} 48px)`;
}

let cached: StickerInsetModule | null = null;
let loading: Promise<StickerInsetModule> | null = null;
const loadedListeners = new Set<() => void>();

export function getStickerInset(): StickerInsetModule | null {
  return cached;
}

export function onStickerInsetLoaded(fn: () => void): void {
  if (cached) return;
  loadedListeners.add(fn);
}

export function loadStickerInset(): Promise<StickerInsetModule> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./sticker-inset')
      .then((mod) => {
        cached = mod;
        for (const fn of loadedListeners) fn();
        loadedListeners.clear();
        return mod;
      })
      .catch((err) => {
        loading = null;
        throw err;
      });
  }
  return loading;
}
