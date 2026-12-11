// Lightweight detection/normalization helpers and on-demand async loader for
// the heavy CSS→SVG compiler (`./css-to-svg`). Keeps default sessions free of
// the ~79 KB compiler until custom CSS/SVG patterns are actually used.

import type { CssToSvgOptions, CssToSvgResult, ImageSize, LayerSummary } from './css-to-svg';

export type { CssToSvgOptions, CssToSvgResult, ImageSize, LayerSummary };

export type CssToSvgFn = (cssText: string, options: CssToSvgOptions) => CssToSvgResult;

const CSS_DECL_RE = /(?:^|[;{\s])(?:--[a-z0-9_-]+|(?:-webkit-)?background(?:-(?:image|color|size|position|position-x|position-y|repeat|blend-mode))?|opacity)\s*:/i;
const CSS_IMAGE_FN_RE = /(?:-(?:webkit|moz|o)-)?(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(|\burl\s*\(/i;
export const SVG_PROLOG_RE = /^(?:\s*(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->))*\s*/i;
export const SVG_ROOT_RE = /^<svg\b([^>]*)>([\s\S]*)<\/svg\s*>$/i;
export const SVG_FOREIGN_OBJECT_RE = /<foreignObject\b/i;
const HTML_LEADING_COMMENTS_RE = /^(?:\s*<!--[\s\S]*?-->)*\s*/;
const HTML_START_RE = /^<(?:!doctype\s+html\b|[a-z][a-z0-9-]*(?=[\s/>]))/i;

// True when a string is standalone `<svg ...>...</svg>` markup.
export function isSvgMarkup(raw: string): boolean {
  const body = raw.replace(SVG_PROLOG_RE, '').trim();
  return SVG_ROOT_RE.test(body);
}

// True when a string is standalone `<svg ...>...</svg>` containing `<foreignObject>`,
// which renders via HTML-in-Canvas instead of SVG `<use>`.
export function isSvgForeignObjectMarkup(raw: string): boolean {
  const body = raw.replace(SVG_PROLOG_RE, '').trim();
  return SVG_ROOT_RE.test(body) && SVG_FOREIGN_OBJECT_RE.test(body);
}

// True when a string is HTML markup (or `<svg>` containing `<foreignObject>`)
// rather than pure SVG or CSS.
export function isHtmlMarkup(raw: string): boolean {
  if (isSvgMarkup(raw)) return SVG_FOREIGN_OBJECT_RE.test(raw);
  const body = raw.replace(HTML_LEADING_COMMENTS_RE, '').trim();
  if (!body || !HTML_START_RE.test(body)) return false;
  return body.includes('>');
}

// True when a string looks like CSS background/gradient/image declarations or values.
export function isCssBackgroundInput(raw: string): boolean {
  if (isSvgMarkup(raw) || isHtmlMarkup(raw)) return false;
  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!clean) return false;
  return CSS_DECL_RE.test(clean) || CSS_IMAGE_FN_RE.test(clean);
}

// Wrap bare CSS values (e.g. `linear-gradient(...)` or `center / contain url(...)`)
// as a `background:` declaration while leaving full declaration blocks untouched.
export function normalizeCssBackground(raw: string): string {
  const trimmed = raw.trim();
  const clean = trimmed.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!clean) return trimmed;
  if (clean.includes('{') || CSS_DECL_RE.test(clean)) return trimmed;
  return `background: ${trimmed.replace(/;+$/, '')};`;
}

let cached: CssToSvgFn | null = null;
let loading: Promise<CssToSvgFn> | null = null;
const loadedListeners = new Set<() => void>();

export function getCssToSvg(): CssToSvgFn | null {
  return cached;
}

export function onCssToSvgLoaded(fn: () => void): void {
  if (cached) return;
  loadedListeners.add(fn);
}

export function loadCssToSvg(): Promise<CssToSvgFn> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./css-to-svg')
      .then((mod) => {
        cached = mod.cssToSvg;
        for (const fn of loadedListeners) fn();
        loadedListeners.clear();
        return cached;
      })
      .catch((err) => {
        loading = null;
        throw err;
      });
  }
  return loading;
}
