// Shared CodePen / HTML-sticker compatibility engine used by both the live
// HTML-in-Canvas cube renderer (`src/html-in-canvas.ts`) and the dev-only
// HTML Sticker Lab (`src/dev/HtmlStickerLab.tsx`).
//
// Handles:
// - Parsing & serializing `<meta name="ghost-sticker" content="...">` settings
// - Virtual viewport scaling (e.g. 480 / 720 / 960px scaled cleanly into 240x240)
// - Shadow DOM selector aliasing (`:root`, `html`, `body` -> shadow root wrappers)
// - Viewport unit mapping (`vw`/`vh`/`dvh`/`vmin`/`vmax` to the virtual viewport size)
// - Optional scrolling, color-scheme selection, base reset toggle, and external CSS links
// - Scoped `document` & `window` proxies for CodePen scripts (`document.body`, `innerWidth`, etc.)

import { SVG_PROLOG_RE, isSvgMarkup } from './css-svg-loader';
import { mirrorHtmlStickerProperties } from './html-sticker-properties';
import type { GhostCubeStickerApi } from './sticker-cube-api';

// Must match `STICKER_TEX_SIZE` in `src/renderer.ts` (kept local to avoid circular imports).
const STICKER_TEX_SIZE = 240;
const DRAG_HANDLE_ATTR = 'data-ghost-sticker-drag-handle';

export type HtmlStickerScheme = 'light' | 'dark' | 'auto';
export type HtmlStickerFit = 'sticker' | 'body';

export interface HtmlStickerSettings {
  /** Virtual layout viewport width & height in CSS px, scaled into 240x240. */
  viewport: number;
  /** Fit HTML viewport to the outer sticker edge of each face or full cube body edge. */
  fit: HtmlStickerFit;
  /** Alias `:root`, `html`, `body` CSS selectors & `document.body`/`documentElement`. */
  aliasRoot: boolean;
  /** Map viewport units and `window.innerWidth`/`innerHeight` to the virtual viewport. */
  mapViewportUnits: boolean;
  /** Allow scrolling overflowing content inside the sticker viewport. */
  scroll: boolean;
  /** Base color scheme & fallback background/text colors. */
  scheme: HtmlStickerScheme;
  /** Apply default `box-sizing: border-box` and root margin reset. */
  reset: boolean;
}

export const HTML_STICKER_VIEWPORT_MIN = 120;
export const HTML_STICKER_VIEWPORT_MAX = 2400;
export const HTML_STICKER_VIEWPORT_PRESETS = [240, 360, 480, 720, 960, 1200] as const;

export const DEFAULT_HTML_STICKER_SETTINGS: Readonly<HtmlStickerSettings> = {
  viewport: STICKER_TEX_SIZE,
  fit: 'sticker',
  aliasRoot: true,
  mapViewportUnits: true,
  scroll: false,
  scheme: 'light',
  reset: true,
};

const META_TAG_RE = /<meta\b[^>]*\bname\s*=\s*(?:"ghost-sticker"|'ghost-sticker'|ghost-sticker)(?=[\s/>])[^>]*>/gi;
const META_CONTENT_RE = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

function clampViewport(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_HTML_STICKER_SETTINGS.viewport;
  return Math.round(Math.min(HTML_STICKER_VIEWPORT_MAX, Math.max(HTML_STICKER_VIEWPORT_MIN, value)));
}

function parseBoolToken(raw: string, fallback: boolean): boolean {
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return fallback;
}

export function normalizeHtmlStickerSettings(
  partial?: Partial<HtmlStickerSettings> | null,
): HtmlStickerSettings {
  const scheme = partial?.scheme === 'dark' || partial?.scheme === 'auto' || partial?.scheme === 'light'
    ? partial.scheme
    : DEFAULT_HTML_STICKER_SETTINGS.scheme;
  const fit: HtmlStickerFit = partial?.fit === 'body' || partial?.fit === 'sticker'
    ? partial.fit
    : DEFAULT_HTML_STICKER_SETTINGS.fit;
  return {
    viewport: clampViewport(partial?.viewport ?? DEFAULT_HTML_STICKER_SETTINGS.viewport),
    fit,
    aliasRoot: partial?.aliasRoot ?? DEFAULT_HTML_STICKER_SETTINGS.aliasRoot,
    mapViewportUnits: partial?.mapViewportUnits ?? DEFAULT_HTML_STICKER_SETTINGS.mapViewportUnits,
    scroll: partial?.scroll ?? DEFAULT_HTML_STICKER_SETTINGS.scroll,
    scheme,
    reset: partial?.reset ?? DEFAULT_HTML_STICKER_SETTINGS.reset,
  };
}

/** Parse `<meta name="ghost-sticker" content="...">` settings embedded in HTML markup. */
export function parseHtmlStickerSettings(html: string): HtmlStickerSettings {
  const settings: HtmlStickerSettings = { ...DEFAULT_HTML_STICKER_SETTINGS };
  META_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = META_TAG_RE.exec(html)) !== null) {
    const contentMatch = META_CONTENT_RE.exec(match[0]);
    const content = contentMatch ? (contentMatch[1] ?? contentMatch[2] ?? contentMatch[3] ?? '') : '';
    for (const part of content.split(/[;,]+/)) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const val = part.slice(eq + 1).trim();
      if (!val) continue;
      if (key === 'viewport' || key === 'vp' || key === 'width') {
        const n = Number(val);
        if (Number.isFinite(n)) settings.viewport = clampViewport(n);
      } else if (key === 'fit') {
        const f = val.toLowerCase();
        if (f === 'body' || f === 'face' || f === 'full') settings.fit = 'body';
        else if (f === 'sticker' || f === 'stickers' || f === 'edge') settings.fit = 'sticker';
      } else if (key === 'alias' || key === 'aliasroot') {
        settings.aliasRoot = parseBoolToken(val, settings.aliasRoot);
      } else if (key === 'vunits' || key === 'vw' || key === 'mapviewportunits') {
        settings.mapViewportUnits = parseBoolToken(val, settings.mapViewportUnits);
      } else if (key === 'scroll') {
        settings.scroll = parseBoolToken(val, settings.scroll);
      } else if (key === 'scheme' && (val === 'light' || val === 'dark' || val === 'auto')) {
        settings.scheme = val;
      } else if (key === 'reset') {
        settings.reset = parseBoolToken(val, settings.reset);
      }
    }
  }
  return settings;
}

/** Serialize non-default settings into a `<meta name="ghost-sticker" ...>` tag (or `''` if all defaults). */
export function formatHtmlStickerMeta(settings: HtmlStickerSettings): string {
  const s = normalizeHtmlStickerSettings(settings);
  const parts: string[] = [];
  if (s.viewport !== DEFAULT_HTML_STICKER_SETTINGS.viewport) parts.push(`viewport=${s.viewport}`);
  if (s.fit !== DEFAULT_HTML_STICKER_SETTINGS.fit) parts.push(`fit=${s.fit}`);
  if (s.aliasRoot !== DEFAULT_HTML_STICKER_SETTINGS.aliasRoot) parts.push(`alias=${s.aliasRoot ? 1 : 0}`);
  if (s.mapViewportUnits !== DEFAULT_HTML_STICKER_SETTINGS.mapViewportUnits) parts.push(`vunits=${s.mapViewportUnits ? 1 : 0}`);
  if (s.scroll !== DEFAULT_HTML_STICKER_SETTINGS.scroll) parts.push(`scroll=${s.scroll ? 1 : 0}`);
  if (s.scheme !== DEFAULT_HTML_STICKER_SETTINGS.scheme) parts.push(`scheme=${s.scheme}`);
  if (s.reset !== DEFAULT_HTML_STICKER_SETTINGS.reset) parts.push(`reset=${s.reset ? 1 : 0}`);
  if (!parts.length) return '';
  return `<meta name="ghost-sticker" content="${parts.join('; ')}">`;
}

export function stripHtmlStickerMeta(html: string): string {
  return html.replace(META_TAG_RE, '').replace(/^\s*\n/, '').trim();
}

/** Update or insert `<meta name="ghost-sticker" ...>` in-place inside an HTML sticker string. */
export function upsertHtmlStickerMeta(html: string, patch: Partial<HtmlStickerSettings>): string {
  const merged = normalizeHtmlStickerSettings({ ...parseHtmlStickerSettings(html), ...patch });
  const body = stripHtmlStickerMeta(html);
  const meta = formatHtmlStickerMeta(merged);
  if (!meta) return body;
  return body ? `${meta}\n${body}` : meta;
}

// ---------------------------------------------------------------------------
// CSS Rewriting (comments/strings/url-safe block tokenizer)
// ---------------------------------------------------------------------------

const NON_SELECTOR_AT_RULES = new Set([
  'keyframes',
  '-webkit-keyframes',
  '-moz-keyframes',
  'font-face',
  'property',
  'counter-style',
  'page',
  'font-palette-values',
  'font-feature-values',
  'position-try',
  'view-transition',
]);

const VIEWPORT_DIM_RE = /(?<![\w.-])([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)[dsl]?v(?:w|h|min|max|i|b)(?![\w-])/gi;
// A named timeline follows DOM ancestry even when fixed content uses the
// outer viewport wrapper as its containing block.
const ROOT_SCROLL_RE = /(?<![\w-])scroll\(\s*(?:root(?:\s+(block|inline|x|y))?|(block|inline|x|y)\s+root)\s*\)/gi;
const ROOT_SCROLL_AXES = ['block', 'inline', 'x', 'y'];
const ROOT_SCROLL_TIMELINE_PREFIX = '--ghost-sticker-root-scroll-';

type CssRewriteSettings = Pick<HtmlStickerSettings, 'aliasRoot' | 'mapViewportUnits' | 'viewport'> & {
  /** Selector target for `body` when `aliasRoot` is enabled (defaults to `#html-sticker-root`). */
  readonly bodyTarget?: string;
};

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9_-]/.test(ch);
}

/** Find closing index (inclusive) of comment/string/url starting at `i`, or -1 if not one. */
function skipCssAtomic(css: string, i: number): number {
  const ch = css[i];
  if (ch === '/' && css[i + 1] === '*') {
    const end = css.indexOf('*/', i + 2);
    return end === -1 ? css.length - 1 : end + 1;
  }
  if (ch === '"' || ch === "'") {
    let j = i + 1;
    while (j < css.length) {
      if (css[j] === '\\') { j += 2; continue; }
      if (css[j] === ch) return j;
      j++;
    }
    return css.length - 1;
  }
  if (
    (ch === 'u' || ch === 'U')
    && /^url\s*\(/i.test(css.slice(i, i + 8))
    && !isIdentChar(css[i - 1])
  ) {
    let j = css.indexOf('(', i) + 1;
    while (j < css.length) {
      const c = css[j];
      if (c === '"' || c === "'") {
        j = skipCssAtomic(css, j) + 1;
        continue;
      }
      if (c === '\\') { j += 2; continue; }
      if (c === ')') return j;
      j++;
    }
    return css.length - 1;
  }
  return -1;
}

function rewriteDeclarationChunk(chunk: string, options: CssRewriteSettings, mapRootScroll = options.aliasRoot): string {
  const rewrite = (value: string): string => {
    // The virtual viewport is square and fixed at mount. Resolve its lengths
    // here so signed values and keyframes use the same size as normal styles.
    if (options.mapViewportUnits) {
      value = value.replace(VIEWPORT_DIM_RE, (_, number: string) => `${Number(number) * options.viewport / 100}px`);
    }
    if (mapRootScroll) {
      value = value.replace(ROOT_SCROLL_RE, (_, trailingAxis?: string, leadingAxis?: string) =>
        ROOT_SCROLL_TIMELINE_PREFIX + (trailingAxis ?? leadingAxis ?? 'block').toLowerCase());
    }
    return value;
  };
  let out = '';
  let start = 0;
  for (let i = 0; i < chunk.length; i++) {
    const atomEnd = skipCssAtomic(chunk, i);
    if (atomEnd !== -1) {
      out += rewrite(chunk.slice(start, i)) + chunk.slice(i, atomEnd + 1);
      i = atomEnd;
      start = i + 1;
    }
  }
  return out + rewrite(chunk.slice(start));
}

function rewriteSelectorList(sel: string, bodyTarget = '#html-sticker-root'): string {
  let out = '';
  let i = 0;
  let bracketDepth = 0;

  while (i < sel.length) {
    const atomEnd = skipCssAtomic(sel, i);
    if (atomEnd !== -1) {
      out += sel.slice(i, atomEnd + 1);
      i = atomEnd + 1;
      continue;
    }
    const ch = sel[i];
    if (ch === '[') {
      bracketDepth++;
      out += ch;
      i++;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      out += ch;
      i++;
      continue;
    }
    if (bracketDepth === 0) {
      // Match `:root` (not `::root`, not `:root-foo`)
      if (
        ch === ':'
        && sel[i - 1] !== ':'
        && sel.slice(i, i + 5).toLowerCase() === ':root'
        && !isIdentChar(sel[i + 5])
      ) {
        out += ':where(#html-sticker-html)';
        i += 5;
        continue;
      }
      // Match type selectors `html` and `body` (not `.body`, `#body`, `:body`, `--body`, `card-body`)
      const prev = sel[i - 1];
      const validBefore = prev === undefined || !(/[.#:\-_a-zA-Z0-9]/.test(prev));
      if (validBefore) {
        const next4 = sel.slice(i, i + 4).toLowerCase();
        if (next4 === 'html' && !isIdentChar(sel[i + 4])) {
          out += ':where(#html-sticker-html)';
          i += 4;
          continue;
        }
        if (next4 === 'body' && !isIdentChar(sel[i + 4])) {
          out += `:where(${bodyTarget})`;
          i += 4;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite user CSS for Shadow DOM & virtual viewport compatibility:
 * - When `aliasRoot` is enabled, rewrites `:root`/`html` -> `:where(#html-sticker-html)`
 *   and `body` -> `:where(#html-sticker-root)` in selector positions only.
 * - When `mapViewportUnits` is enabled, resolves viewport lengths in declarations
 *   and keyframes against the square virtual viewport.
 */
export function rewriteHtmlStickerCss(
  css: string,
  options: CssRewriteSettings,
): string {
  if (!css || (!options.aliasRoot && !options.mapViewportUnits)) return css;

  const transformBlock = (src: string, start: number, end: number, allowSelectors: boolean): string => {
    let out = '';
    let stmtStart = start;
    let i = start;

    while (i < end) {
      const atomEnd = skipCssAtomic(src, i);
      if (atomEnd !== -1) {
        i = atomEnd + 1;
        continue;
      }
      const ch = src[i];
      if (ch === ';') {
        const stmt = src.slice(stmtStart, i + 1);
        out += rewriteDeclarationChunk(stmt, options);
        i++;
        stmtStart = i;
        continue;
      }
      if (ch === '{') {
        // Find matching `}`
        let depth = 1;
        let j = i + 1;
        while (j < end && depth > 0) {
          const aEnd = skipCssAtomic(src, j);
          if (aEnd !== -1) { j = aEnd + 1; continue; }
          if (src[j] === '{') depth++;
          else if (src[j] === '}') depth--;
          j++;
        }
        const bodyEnd = depth === 0 ? j - 1 : end;
        const prelude = src.slice(stmtStart, i);
        const strippedPrelude = prelude.replace(/\/\*[\s\S]*?\*\//g, '').trimStart();
        const isAtRule = strippedPrelude.startsWith('@');

        if (isAtRule) {
          const atName = (/^@([a-zA-Z0-9_-]+)/.exec(strippedPrelude)?.[1] ?? '').toLowerCase();
          const nextAllowSelectors = allowSelectors && !NON_SELECTOR_AT_RULES.has(atName);
          const nextPrelude = options.mapViewportUnits && atName !== 'media'
            ? rewriteDeclarationChunk(prelude, options, false)
            : prelude;
          out += nextPrelude + '{' + transformBlock(src, i + 1, bodyEnd, nextAllowSelectors) + (depth === 0 ? '}' : '');
        } else {
          const nextPrelude = allowSelectors && options.aliasRoot
            ? rewriteSelectorList(prelude, options.bodyTarget)
            : prelude;
          // Inside a rule block, nested rules can contain selectors too (CSS Nesting).
          out += nextPrelude + '{' + transformBlock(src, i + 1, bodyEnd, allowSelectors) + (depth === 0 ? '}' : '');
        }
        i = j;
        stmtStart = i;
        continue;
      }
      i++;
    }

    if (stmtStart < end) {
      const tail = src.slice(stmtStart, end);
      out += rewriteDeclarationChunk(tail, options);
    }
    return out;
  };

  return transformBlock(css, 0, css.length, true);
}

// ---------------------------------------------------------------------------
// Shadow DOM Base CSS & Mounting Helper
// ---------------------------------------------------------------------------

export function buildHtmlStickerBaseCss(
  settings: HtmlStickerSettings,
  options?: { interactiveScrollSurface?: boolean },
): string {
  const s = normalizeHtmlStickerSettings(settings);
  const scale = STICKER_TEX_SIZE / s.viewport;
  const surfaceInteractive = Boolean(s.scroll && options?.interactiveScrollSurface);

  const schemeCss = s.scheme === 'dark'
    ? 'color-scheme: dark;\n  background: #11131a;\n  color: #f1f5f9;'
    : s.scheme === 'auto'
      ? 'color-scheme: light dark;\n  background: light-dark(#f5f6f8, #11131a);\n  color: light-dark(#14161b, #f1f5f9);'
      : 'color-scheme: light;\n  background: #f5f6f8;\n  color: #14161b;';

  const baseFontSize = s.viewport > STICKER_TEX_SIZE ? '16px' : '13px';

  return `
:host {
  display: block;
  width: ${STICKER_TEX_SIZE}px;
  height: ${STICKER_TEX_SIZE}px;
  overflow: hidden;
  box-sizing: border-box;
  ${schemeCss}
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: ${baseFontSize};
  line-height: 1.35;
  pointer-events: none;
}
${s.reset ? ':where(*, *::before, *::after) { box-sizing: border-box; }' : ''}
#html-sticker-head {
  display: none;
}
#html-sticker-viewport {
  display: block;
  position: relative;
  width: ${s.viewport}px;
  height: ${s.viewport}px;
  transform: scale(${scale});
  transform-origin: top left;
  container-type: size;
  overflow: hidden;
  pointer-events: none;
}
:where(#html-sticker-html) {
  position: relative;
  display: block;
  width: 100%;
  height: 100%;
  overflow: ${s.scroll ? 'auto' : 'hidden'};
  pointer-events: ${surfaceInteractive ? 'auto' : 'none'};
  scrollbar-width: thin;
  ${s.aliasRoot ? `scroll-timeline: ${ROOT_SCROLL_AXES.map(axis => `${ROOT_SCROLL_TIMELINE_PREFIX}${axis} ${axis}`).join(', ')};` : ''}
}
:where(#html-sticker-root) {
  position: relative;
  display: block;
  /* Keep negative-z body decorations above its background. */
  isolation: isolate;
  width: 100%;
  min-height: 100%;
  ${s.scroll ? '' : 'height: 100%;'}
  ${s.reset ? 'margin: 0;' : ''}
  pointer-events: ${surfaceInteractive ? 'auto' : 'none'};
}
:where(ghost-sticker-fo-body) {
  display: block;
  width: 100%;
  height: 100%;
  margin: 0;
}
:where(#html-sticker-root > svg[data-ghost-svg-sticker]) {
  display: block;
  width: 100%;
  height: 100%;
}
button, input, textarea, select, option, a, label, summary, details,
[role="button"], [tabindex], [contenteditable], video[controls], audio[controls] {
  pointer-events: auto;
}
@layer {
  :where([${DRAG_HANDLE_ATTR}]) { pointer-events: auto; }
}
`;
}

// Preserve class/data-*/style attributes if the user pasted a full `<html>` / `<body>` document.
function extractRootTagAttrs(html: string, tag: 'html' | 'body'): Record<string, string> {
  const re = new RegExp(`<${tag}\\b([^>]*)>`, 'i');
  const m = re.exec(html);
  if (!m) return {};
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(m[1])) !== null) {
    const name = am[1].toLowerCase();
    if (/^on/i.test(name) || name === 'id' || name === 'drawable') continue;
    attrs[name] = am[2] ?? am[3] ?? am[4] ?? '';
  }
  return attrs;
}

function stripScriptsAndHandlers(container: ParentNode): void {
  for (const sc of [...container.querySelectorAll('script')]) sc.remove();
  for (const el of container.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
    }
  }
}

export interface ExternalStickerScript {
  readonly src: string;
  readonly isModule: boolean;
}

export function parseExternalJsUrls(raw: string): ExternalStickerScript[] {
  const out: ExternalStickerScript[] = [];
  const seen = new Set<string>();
  const add = (src: string, isModule: boolean): void => {
    const clean = src.trim().replace(/&amp;/gi, '&');
    if (!/^(?:https?:\/\/|\/\/|\/|\.)/i.test(clean)) return;
    if (/^\/\//.test(clean) && !/^\/\/[^\s/]+\./.test(clean)) return;
    const key = `${isModule ? 'm' : 'c'}:${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ src: clean, isModule });
  };

  // Preserve declaration order across bare URL lines and single-/multi-line <script> tags.
  const tokenRe = /<script\b([^>]*)>(?:[\s\S]*?<\/script\s*>)?|([^\r\n<]+)/gi;
  for (const m of raw.matchAll(tokenRe)) {
    if (m[1] !== undefined) {
      const attrs = m[1];
      const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
      const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
      if (!src) continue;
      const isModule = /\btype\s*=\s*(?:"module"|'module'|module\b)/i.test(attrs);
      add(src, isModule);
    } else if (m[2] !== undefined) {
      const line = m[2].trim();
      if (!line) continue;
      if (/^module:\s*/i.test(line)) {
        add(line.replace(/^module:\s*/i, ''), true);
      } else {
        add(line, false);
      }
    }
  }
  return out;
}

export interface HtmlStickerScriptSummary {
  readonly hasScripts: boolean;
  readonly externalScripts: readonly ExternalStickerScript[];
  readonly inlineScripts: readonly string[];
  readonly inlineHandlers: number;
}

const FO_BLOCK_RE = /(<foreignObject\b[^>]*>)([\s\S]*?)(<\/foreignObject\s*>)/gi;
const FO_INNER_TOKEN_RE = /(<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>)|<body(?=[\s/>])([^>]*)>|<\/body\s*>/gi;

// Preserve `<body xmlns="http://www.w3.org/1999/xhtml">` wrappers inside SVG `<foreignObject>`
// when parsing through an HTML `<template>` (which would otherwise drop `<body>` and its style/attrs).
function rewriteForeignObjectBodies(svgHtml: string): string {
  return svgHtml.replace(FO_BLOCK_RE, (_full, open: string, inner: string, close: string) => {
    const nextInner = inner.replace(FO_INNER_TOKEN_RE, (_token, preserved?: string, attrs?: string) => {
      if (preserved) return preserved;
      if (attrs !== undefined) return `<ghost-sticker-fo-body${attrs}>`;
      return '</ghost-sticker-fo-body>';
    });
    return `${open}${nextInner}${close}`;
  });
}

function parseSvgPixelDim(raw: string | null): number | null {
  if (!raw) return null;
  const m = /^\s*([+-]?(?:\d*\.\d+|\d+))\s*(px)?\s*$/i.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readScriptExternalSrc(sc: Element): string | null {
  const rawSrc = (
    sc.getAttribute('src')
    ?? sc.getAttribute('href')
    ?? sc.getAttribute('xlink:href')
  )?.trim();
  if (!rawSrc) return null;
  if (!/^(?:https?:\/\/|\/\/|\/|\.)/i.test(rawSrc)) return null;
  if (/^\/\//.test(rawSrc) && !/^\/\/[^\s/]+\./.test(rawSrc)) return null;
  return rawSrc;
}

/**
 * Inspect HTML sticker markup in an inert `<template>` without executing anything
 * to determine whether it includes external `<script src>`, inline `<script>`, or
 * inline `on*` event handler attributes (e.g. before approving a shared link).
 */
export function inspectHtmlStickerScripts(html: string): HtmlStickerScriptSummary {
  const template = document.createElement('template');
  template.innerHTML = html;
  const externalScripts: ExternalStickerScript[] = [];
  const inlineScripts: string[] = [];
  for (const sc of template.content.querySelectorAll('script')) {
    const rawSrc = readScriptExternalSrc(sc);
    if (rawSrc) {
      const type = (sc.getAttribute('type') ?? '').trim().toLowerCase();
      externalScripts.push({ src: rawSrc, isModule: type === 'module' });
    } else if (sc.textContent?.trim()) {
      inlineScripts.push(sc.textContent.trim());
    }
  }
  let inlineHandlers = 0;
  for (const el of template.content.querySelectorAll('*')) {
    for (const attr of el.attributes) {
      if (/^on/i.test(attr.name)) inlineHandlers++;
    }
  }
  return {
    hasScripts: externalScripts.length > 0 || inlineScripts.length > 0 || inlineHandlers > 0,
    externalScripts,
    inlineScripts,
    inlineHandlers,
  };
}

export interface MountedHtmlSticker {
  readonly settings: HtmlStickerSettings;
  readonly scripts: readonly string[];
  readonly externalScripts: readonly ExternalStickerScript[];
  readonly headEl: HTMLElement;
  readonly viewportEl: HTMLElement;
  readonly htmlEl: HTMLElement;
  readonly rootEl: HTMLElement;
  readonly disposeProperties: (() => void) | null;
}

export interface MountHtmlStickerOptions {
  readonly allowScripts: boolean;
  /** Mirror a trusted sticker's typed custom properties at document scope. */
  readonly mirrorRegisteredProperties?: boolean;
  /** Optional settings override (if omitted, parsed from `<meta name="ghost-sticker">` in `html`). */
  readonly settingsOverride?: HtmlStickerSettings;
  /** Allow direct pointer/wheel scrolling on `#html-sticker-html` (true in Lab preview). */
  readonly interactiveScrollSurface?: boolean;
  /** Called if stylesheet rewriting or property registration changes the mounted sticker. */
  readonly onAsyncUpdate?: () => void;
}

const externalCssCache = new Map<string, Promise<string | null>>();

function fetchExternalCss(href: string): Promise<string | null> {
  const existing = externalCssCache.get(href);
  if (existing) return existing;
  const req = fetch(href, { mode: 'cors' })
    .then((res) => (res.ok ? res.text() : null))
    .catch(() => null);
  externalCssCache.set(href, req);
  return req;
}

function resolveCssRelativeUrls(css: string, baseHref: string): string {
  return css.replace(/url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi, (full, quote: string, rawUrl: string) => {
    if (/^(?:data:|blob:|https?:|\/\/|#)/i.test(rawUrl)) return full;
    try {
      const resolved = new URL(rawUrl, baseHref).href;
      return `url(${quote || '"'}${resolved}${quote || '"'})`;
    } catch {
      return full;
    }
  });
}

function forwardFixedOverlayWheel(scroller: HTMLElement, event: WheelEvent): void {
  if (!event.cancelable || event.defaultPrevented || event.ctrlKey || event.metaKey) return;
  const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? scroller.clientHeight : 1;
  const left = event.deltaX * unit;
  const top = event.deltaY * unit;
  const canMove = (delta: number, offset: number, range: number, overflow: string): boolean =>
    /^(auto|scroll|overlay)$/.test(overflow) && (delta > 0 ? offset < range - 0.5 : delta < 0 && offset > 0.5);
  let fixed = false;
  for (let el = event.target instanceof Element ? event.target : null; el && el !== scroller; el = el.parentElement) {
    const css = getComputedStyle(el);
    if (canMove(top, el.scrollTop, el.scrollHeight - el.clientHeight, css.overflowY)
      || canMove(left, el.scrollLeft, el.scrollWidth - el.clientWidth, css.overflowX)) return;
    if (css.position === 'fixed') {
      fixed = true;
      break;
    }
  }
  if (!fixed) return;
  // Fixed content attached to the viewport is outside the native scroll chain.
  const x = scroller.scrollLeft, y = scroller.scrollTop;
  scroller.scrollBy({ left, top, behavior: 'instant' });
  if (scroller.scrollLeft !== x || scroller.scrollTop !== y) event.preventDefault();
}

/**
 * Mount combined HTML markup into an open ShadowRoot using the shared CodePen
 * compatibility pipeline (virtual viewport, selector aliasing, vw/vh mapping,
 * head `<style>`/`<link>` hoisting, and script extraction/sanitization).
 */
export function mountHtmlStickerIntoShadow(
  shadow: ShadowRoot,
  html: string,
  options: MountHtmlStickerOptions,
): MountedHtmlSticker {
  const settings = options.settingsOverride
    ? normalizeHtmlStickerSettings(options.settingsOverride)
    : parseHtmlStickerSettings(html);

  const strippedMeta = stripHtmlStickerMeta(html);
  const svgCandidate = strippedMeta.replace(SVG_PROLOG_RE, '').trim();
  const isSvgRoot = isSvgMarkup(svgCandidate);

  const htmlAttrs = isSvgRoot ? {} : extractRootTagAttrs(html, 'html');
  const bodyAttrs = isSvgRoot ? {} : extractRootTagAttrs(html, 'body');

  const template = document.createElement('template');
  template.innerHTML = isSvgRoot ? rewriteForeignObjectBodies(svgCandidate) : html;

  // For standalone `<svg>` stickers (using `<foreignObject>`), fit the SVG cleanly to
  // the sticker viewport while preserving its intrinsic `viewBox` coordinate system.
  if (isSvgRoot) {
    const rootSvg = [...template.content.children].find((el) => el.localName === 'svg');
    if (rootSvg) {
      rootSvg.setAttribute('data-ghost-svg-sticker', '');
      const wPx = parseSvgPixelDim(rootSvg.getAttribute('width'));
      const hPx = parseSvgPixelDim(rootSvg.getAttribute('height'));
      if (!rootSvg.hasAttribute('viewBox') && wPx && hPx) {
        rootSvg.setAttribute('viewBox', `0 0 ${wPx} ${hPx}`);
      }
      if (wPx) rootSvg.removeAttribute('width');
      if (hPx) rootSvg.removeAttribute('height');
    }
  }

  // Strip document-level metadata tags (`<meta>`, `<title>`, `<base>`) so full
  // `<!DOCTYPE html>` pages mount cleanly without leaking head metadata into the body.
  for (const el of [...template.content.querySelectorAll('meta, title, base')]) {
    el.remove();
  }

  const scripts: string[] = [];
  const externalScripts: ExternalStickerScript[] = [];
  if (options.allowScripts) {
    for (const sc of [...template.content.querySelectorAll('script')]) {
      const rawSrc = readScriptExternalSrc(sc);
      if (rawSrc) {
        const type = (sc.getAttribute('type') ?? '').trim().toLowerCase();
        externalScripts.push({ src: rawSrc, isModule: type === 'module' });
      } else if (sc.textContent?.trim()) {
        scripts.push(sc.textContent);
      }
      sc.remove();
    }
  } else {
    stripScriptsAndHandlers(template.content);
  }

  // Strip nested `drawable` attributes so only the host is the drawable root.
  for (const d of template.content.querySelectorAll('[drawable]')) d.removeAttribute('drawable');

  // Eagerly load images inside the sticker so `loading="lazy"` doesn't stall inside <canvas>.
  for (const img of template.content.querySelectorAll('img[loading="lazy"]')) {
    img.setAttribute('loading', 'eager');
  }

  // Hoist `<style>` (both HTML and SVG namespace) and `<link rel="stylesheet">` in document
  // order out of `#html-sticker-root` so they don't interfere with layout, and apply CSS rewrites.
  const cssRewriteOpts: CssRewriteSettings = isSvgRoot
    ? { ...settings, bodyTarget: 'ghost-sticker-fo-body' }
    : settings;
  const hoistedNodes: Node[] = [];
  const rewriteLinks: { link: HTMLLinkElement; href: string }[] = [];
  for (const el of [...template.content.querySelectorAll('style, link')]) {
    if (el.localName === 'style') {
      const rawCss = el.textContent ?? '';
      const rewritten = rewriteHtmlStickerCss(rawCss, cssRewriteOpts);
      if (el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
        el.textContent = rewritten;
        hoistedNodes.push(el);
      } else {
        const htmlStyle = document.createElement('style');
        htmlStyle.textContent = rewritten;
        el.remove();
        hoistedNodes.push(htmlStyle);
      }
    } else {
      const link = el as HTMLLinkElement;
      const rel = (link.getAttribute('rel') ?? '').toLowerCase();
      if (rel === 'stylesheet' || rel === 'preconnect') {
        hoistedNodes.push(link);
        const href = link.getAttribute('href')?.trim();
        if (rel === 'stylesheet' && href && (settings.aliasRoot || settings.mapViewportUnits)) {
          rewriteLinks.push({ link, href });
        }
      } else {
        link.remove();
      }
    }
  }

  const baseStyle = document.createElement('style');
  baseStyle.textContent = buildHtmlStickerBaseCss(settings, {
    interactiveScrollSurface: options.interactiveScrollSurface,
  });

  // Use custom non-div wrapper tags so user `div` CSS rules and `document.querySelector('div')`
  // never collide with our internal head/viewport/html/body scaffolding.
  const headEl = document.createElement('ghost-sticker-head');
  headEl.id = 'html-sticker-head';
  for (const node of hoistedNodes) headEl.append(node);

  const viewportEl = document.createElement('ghost-sticker-viewport');
  viewportEl.id = 'html-sticker-viewport';

  const htmlEl = document.createElement('ghost-sticker-html');
  htmlEl.id = 'html-sticker-html';
  if (settings.scroll && options.interactiveScrollSurface) {
    htmlEl.addEventListener('wheel', (event) => forwardFixedOverlayWheel(htmlEl, event), { passive: false });
  }
  for (const [k, v] of Object.entries(htmlAttrs)) {
    try { htmlEl.setAttribute(k, v); } catch { /* ignore invalid attr */ }
  }

  const rootEl = document.createElement('ghost-sticker-body');
  rootEl.id = 'html-sticker-root';
  for (const [k, v] of Object.entries(bodyAttrs)) {
    try { rootEl.setAttribute(k, v); } catch { /* ignore invalid attr */ }
  }
  rootEl.append(template.content);

  htmlEl.append(rootEl);
  viewportEl.append(htmlEl);
  shadow.replaceChildren(baseStyle, headEl, viewportEl);
  const disposeProperties = options.mirrorRegisteredProperties
    ? mirrorHtmlStickerProperties(shadow, options.onAsyncUpdate)
    : null;

  // If CORS permits, fetch external stylesheets and rewrite `:root`/`html`/`body`/`vw`/`vh` in place.
  for (const { link, href } of rewriteLinks) {
    let absHref = href;
    try { absHref = new URL(href, window.location.href).href; } catch { /* keep raw */ }
    void fetchExternalCss(absHref).then((rawCss) => {
      if (!rawCss || !link.isConnected) return;
      const resolved = resolveCssRelativeUrls(rawCss, absHref);
      const rewritten = rewriteHtmlStickerCss(resolved, cssRewriteOpts);
      if (rewritten === resolved) return;
      const inlined = document.createElement('style');
      inlined.dataset.fromHref = absHref;
      inlined.textContent = rewritten;
      link.replaceWith(inlined);
      options.onAsyncUpdate?.();
    });
  }

  return { settings, scripts, externalScripts, headEl, viewportEl, htmlEl, rootEl, disposeProperties };
}

/**
 * Create a ShadowRoot-scoped `document` Proxy that redirects queries and
 * (when `aliasRoot` is enabled) `body`, `documentElement`, `head`, and `scrollingElement`.
 */
export function createScopedStickerDocument(
  shadow: ShadowRoot,
  mounted: MountedHtmlSticker,
): Document {
  const { settings, headEl, htmlEl, rootEl } = mounted;
  return new Proxy(document, {
    get(target, prop) {
      if (prop === 'getElementById') {
        return (id: string) => shadow.getElementById(id) ?? target.getElementById(id);
      }
      if (prop === 'querySelector') {
        return (sel: string) => {
          const rewritten = settings.aliasRoot ? rewriteSelectorList(sel) : sel;
          return shadow.querySelector(rewritten) ?? target.querySelector(sel);
        };
      }
      if (prop === 'querySelectorAll') {
        return (sel: string) => {
          const rewritten = settings.aliasRoot ? rewriteSelectorList(sel) : sel;
          return shadow.querySelectorAll(rewritten);
        };
      }
      if (prop === 'activeElement') return shadow.activeElement ?? target.activeElement;
      if (settings.aliasRoot) {
        if (prop === 'body') return rootEl;
        if (prop === 'documentElement') return htmlEl;
        if (prop === 'head') return headEl;
        if (prop === 'scrollingElement') return htmlEl;
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

/**
 * Create a `window` Proxy for CodePen scripts so `window.innerWidth` / `innerHeight`
 * report the virtual viewport size and `window.document` points to `scopedDoc`.
 */
export function createScopedStickerWindow(
  scopedDoc: Document,
  settings: HtmlStickerSettings,
  overrides?: Record<string, unknown>,
): Window {
  return new Proxy(window, {
    get(target, prop) {
      if (overrides && typeof prop === 'string' && prop in overrides) {
        return overrides[prop];
      }
      if (prop === 'document') return scopedDoc;
      if (settings.mapViewportUnits || settings.viewport !== STICKER_TEX_SIZE) {
        if (prop === 'innerWidth' || prop === 'outerWidth') return settings.viewport;
        if (prop === 'innerHeight' || prop === 'outerHeight') return settings.viewport;
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

// ---------------------------------------------------------------------------
// ES Module `import` Rewriter & Async Shadow-Scoped Script Runner
// ---------------------------------------------------------------------------

const AsyncFunctionCtor = Object.getPrototypeOf(async function () { /* noop */ }).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

function skipJsString(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === quote) return i;
    i++;
  }
  return src.length - 1;
}

function skipJsTemplate(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') return i;
    if (ch === '$' && src[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < src.length && depth > 0) {
        const c = src[i];
        if (c === "'" || c === '"') { i = skipJsString(src, i) + 1; continue; }
        if (c === '`') { i = skipJsTemplate(src, i) + 1; continue; }
        if (c === '/' && src[i + 1] === '/') {
          const nl = src.indexOf('\n', i + 2);
          i = nl === -1 ? src.length : nl + 1;
          continue;
        }
        if (c === '/' && src[i + 1] === '*') {
          const end = src.indexOf('*/', i + 2);
          i = end === -1 ? src.length : end + 2;
          continue;
        }
        if (c === '{') depth++;
        else if (c === '}') depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return src.length - 1;
}

function skipJsSpacesAndComments(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function convertNamedBindings(inner: string): string {
  // Rewrite `foo as bar` -> `foo: bar` inside `{ ... }` while preserving commas and comments.
  return inner.replace(/((?:['"][^'"]+['"]|[A-Za-z_$][\w$]*))\s+as\s+([A-Za-z_$][\w$]*)/g, '$1: $2');
}

interface ParsedImport {
  readonly end: number;
  readonly replacement: string;
}

function tryParseStaticImport(src: string, start: number): ParsedImport | null {
  // Ensure `import` keyword is not part of a longer identifier or member access (`obj.import`).
  const prev = src[start - 1];
  if (prev !== undefined && (/[A-Za-z0-9_$.]/.test(prev))) return null;
  if (src.slice(start, start + 6) !== 'import') return null;
  const afterKw = src[start + 6];
  if (afterKw !== undefined && /[A-Za-z0-9_$]/.test(afterKw)) return null;

  let i = skipJsSpacesAndComments(src, start + 6);
  // Dynamic `import(...)` or `import.meta` -> leave untouched.
  if (src[i] === '(' || src[i] === '.') return null;

  const consumeSpecAndSemi = (pos: number): { specLiteral: string; end: number } | null => {
    const p = skipJsSpacesAndComments(src, pos);
    if (src[p] !== "'" && src[p] !== '"') return null;
    const strEnd = skipJsString(src, p);
    const specLiteral = src.slice(p, strEnd + 1);
    let end = strEnd + 1;
    const afterStr = skipJsSpacesAndComments(src, end);
    if (src[afterStr] === ';') end = afterStr + 1;
    return { specLiteral, end };
  };

  // Side-effect import: `import 'url'`
  if (src[i] === "'" || src[i] === '"') {
    const s = consumeSpecAndSemi(i);
    if (!s) return null;
    return { end: s.end, replacement: `await __import(${s.specLiteral});` };
  }

  // Optional `type` modifier (ignore TypeScript type-only imports if pasted)
  if (src.slice(i, i + 4) === 'type' && /[\s{*']/.test(src[i + 4] ?? '')) {
    const afterType = skipJsSpacesAndComments(src, i + 4);
    if (src[afterType] === '{' || src[afterType] === '*' || /[A-Za-z_$]/.test(src[afterType] ?? '')) {
      // Check it's not `import type from '...'`
      if (!/^from\b/.test(src.slice(afterType))) {
        const fromIdx = src.indexOf('from', afterType);
        if (fromIdx !== -1) {
          const s = consumeSpecAndSemi(fromIdx + 4);
          if (s) return { end: s.end, replacement: '' };
        }
      }
    }
  }

  let defaultIdent: string | null = null;
  let namespaceIdent: string | null = null;
  let namedInner: string | null = null;

  const readIdent = (pos: number): { name: string; next: number } | null => {
    const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(pos));
    return m ? { name: m[0], next: pos + m[0].length } : null;
  };

  // Parse default identifier if present before `*` or `{`
  if (src[i] !== '*' && src[i] !== '{') {
    const id = readIdent(i);
    if (!id) return null;
    defaultIdent = id.name;
    i = skipJsSpacesAndComments(src, id.next);
    if (src[i] === ',') {
      i = skipJsSpacesAndComments(src, i + 1);
    }
  }

  if (src[i] === '*') {
    i = skipJsSpacesAndComments(src, i + 1);
    if (src.slice(i, i + 2) !== 'as' || /[A-Za-z0-9_$]/.test(src[i + 2] ?? '')) return null;
    i = skipJsSpacesAndComments(src, i + 2);
    const id = readIdent(i);
    if (!id) return null;
    namespaceIdent = id.name;
    i = skipJsSpacesAndComments(src, id.next);
  } else if (src[i] === '{') {
    const closeBrace = src.indexOf('}', i + 1);
    if (closeBrace === -1) return null;
    namedInner = src.slice(i + 1, closeBrace);
    i = skipJsSpacesAndComments(src, closeBrace + 1);
  }

  // Expect `from`
  if (src.slice(i, i + 4) !== 'from' || /[A-Za-z0-9_$]/.test(src[i + 4] ?? '')) return null;
  const spec = consumeSpecAndSemi(i + 4);
  if (!spec) return null;

  if (namespaceIdent && defaultIdent) {
    return {
      end: spec.end,
      replacement: `const ${namespaceIdent} = await __import(${spec.specLiteral}); const ${defaultIdent} = ${namespaceIdent}.default;`,
    };
  }
  if (namespaceIdent) {
    return {
      end: spec.end,
      replacement: `const ${namespaceIdent} = await __import(${spec.specLiteral});`,
    };
  }
  if (defaultIdent && namedInner !== null) {
    const bindings = convertNamedBindings(namedInner).trim();
    const joined = bindings ? `default: ${defaultIdent}, ${bindings}` : `default: ${defaultIdent}`;
    return {
      end: spec.end,
      replacement: `const { ${joined} } = await __import(${spec.specLiteral});`,
    };
  }
  if (namedInner !== null) {
    const bindings = convertNamedBindings(namedInner).trim();
    return {
      end: spec.end,
      replacement: `const { ${bindings} } = await __import(${spec.specLiteral});`,
    };
  }
  if (defaultIdent) {
    return {
      end: spec.end,
      replacement: `const { default: ${defaultIdent} } = await __import(${spec.specLiteral});`,
    };
  }
  return null;
}

const CLIENT_RECT_QUERY = /document\s*\.\s*(querySelector|getElementById)\s*\(\s*("(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*')\s*\)\s*\.\s*getBoundingClientRect\s*\(\s*\)/y;

/** True when `code` contains one or more static ES `import` statements. */
export function hasModuleImports(code: string): boolean {
  return rewriteModuleImports(code).hasImports;
}

/**
 * Rewrite static ES module `import` declarations into `await __import(...)` calls
 * so scripts can execute inside a ShadowRoot-scoped async function while keeping
 * custom `document` / `window` / timer proxies intact.
 */
export function rewriteModuleImports(code: string, mapClientRects = false): { code: string; hasImports: boolean } {
  const mapRects = mapClientRects && code.includes('getBoundingClientRect');
  if (!code.includes('import') && !mapRects) return { code, hasImports: false };
  let out = '';
  let hasImports = false;
  let i = 0;

  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"') {
      const end = skipJsString(code, i);
      out += code.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '`') {
      const end = skipJsTemplate(code, i);
      out += code.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      const end = nl === -1 ? code.length : nl + 1;
      out += code.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? code.length : end + 2;
      out += code.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === 'i' && code.slice(i, i + 6) === 'import') {
      const parsed = tryParseStaticImport(code, i);
      if (parsed) {
        hasImports = true;
        out += parsed.replacement;
        i = parsed.end;
        continue;
      }
    }
    if (mapRects && code.startsWith('document', i) && !/[\w$]/.test(code[i - 1] ?? '')) {
      // Only redirect direct reads from the scoped document with a literal
      // selector. Native Elements and imported libraries keep their geometry.
      CLIENT_RECT_QUERY.lastIndex = i;
      const query = CLIENT_RECT_QUERY.exec(code);
      let previous = i - 1;
      while (previous >= 0 && /\s/.test(code[previous])) previous--;
      if (query && code[previous] !== '.') {
        out += `__stickerClientRect(document.${query[1]}(${query[2]}))`;
        i = CLIENT_RECT_QUERY.lastIndex;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return { code: out, hasImports };
}

function resolveImportSpecifier(specifier: string): string {
  const s = specifier.trim();
  if (/^(?:https?:\/\/|\/\/|\/|\.\.?\/|data:|blob:)/i.test(s)) return s;
  return `https://esm.sh/${s}`;
}

const RAW_PLUGIN = Symbol('ghost-raw-plugin');
const ABORT_SENTINEL = Symbol('ghost-script-aborted');

function syncInjectedHeadStyles(
  beforeHeadStyles: Set<HTMLStyleElement>,
  mounted: MountedHtmlSticker,
): void {
  for (const el of document.head.querySelectorAll('style')) {
    const isTpStyle = el.hasAttribute('data-tp-style');
    if (!isTpStyle && beforeHeadStyles.has(el)) continue;
    const text = el.textContent ?? '';
    if (!text.trim()) continue;
    // Mirror styles injected by imported UI libs (e.g. Tweakpane's `.tp-*` rules) into ShadowRoot.
    const key = el.getAttribute('data-tp-style') ?? text.slice(0, 80);
    const already = [...mounted.headEl.querySelectorAll<HTMLStyleElement>('style[data-mirrored-style]')]
      .some((s) => s.dataset.mirroredStyle === key);
    if (!already) {
      const clone = document.createElement('style');
      clone.dataset.mirroredStyle = key;
      clone.textContent = rewriteHtmlStickerCss(text, mounted.settings);
      mounted.headEl.append(clone);
    }
  }
}

function resolveShadowTargets(
  targets: unknown,
  shadow: ShadowRoot,
  aliasRoot: boolean,
): unknown {
  if (typeof targets === 'string') {
    const rewritten = aliasRoot ? rewriteSelectorList(targets) : targets;
    const list = shadow.querySelectorAll(rewritten);
    if (list.length > 0) return Array.from(list);
  }
  return targets;
}

function patchScrollTriggerVars(
  vars: Record<string, unknown>,
  shadow: ShadowRoot,
  mounted: MountedHtmlSticker,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...vars };
  if (!next.scroller) next.scroller = mounted.htmlEl;
  for (const key of ['scroller', 'trigger', 'endTrigger', 'pin'] as const) {
    const v = next[key];
    if (typeof v === 'string') {
      const rewritten = mounted.settings.aliasRoot ? rewriteSelectorList(v) : v;
      const el = shadow.querySelector(rewritten);
      if (el) next[key] = el;
    }
  }
  return next;
}

type MeasureLayout = <T>(measure: () => T) => T;
type StickerScrollTrigger = { scroller?: unknown; refresh?: (...args: unknown[]) => unknown; kill?: () => void };
type StickerAnimation = { scrollTrigger?: StickerScrollTrigger; kill?: () => void };

function adaptImportedModule(
  mod: Record<string, unknown>,
  shadow: ShadowRoot,
  mounted: MountedHtmlSticker,
  cleanups: (() => void)[],
  onMutate: () => void,
  beforeHeadStyles: Set<HTMLStyleElement>,
  measureLayout: MeasureLayout,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...mod };
  const wrappedTriggers = new WeakSet<StickerScrollTrigger>();
  const isStickerScroller = (el: unknown): boolean => el instanceof Element && mounted.viewportEl.contains(el);
  const wrapRefresh = (trigger: StickerScrollTrigger | undefined): void => {
    const refresh = trigger?.refresh;
    if (!trigger || !refresh || !isStickerScroller(trigger.scroller) || wrappedTriggers.has(trigger)) return;
    wrappedTriggers.add(trigger);
    trigger.refresh = (...args) => measureLayout(() => refresh.apply(trigger, args));
  };

  // 1. Tweakpane (`Pane`): mount inside ShadowRoot when no container is passed, mirror styles, auto-dispose.
  if (typeof mod.Pane === 'function') {
    const OrigPane = mod.Pane as new (config?: Record<string, unknown>) => { dispose?: () => void };
    class ScopedPane extends OrigPane {
      constructor(config?: Record<string, unknown>) {
        const cfg = { ...(config ?? {}) };
        let autoHost: HTMLDivElement | null = null;
        if (!cfg.container) {
          autoHost = document.createElement('div');
          autoHost.className = 'ghost-tp-host tp-dfwv';
          autoHost.style.cssText = 'max-width:calc(100% - 16px);pointer-events:auto;';
          mounted.rootEl.append(autoHost);
          cfg.container = autoHost;
        }
        super(cfg);
        syncInjectedHeadStyles(beforeHeadStyles, mounted);
        onMutate();
        cleanups.push(() => {
          try { this.dispose?.(); } catch { /* ignore */ }
          autoHost?.remove();
        });
      }
    }
    out.Pane = ScopedPane;
  }

  // 2. ScrollTrigger (`default` or named `ScrollTrigger`): default `scroller` to sticker scroll container & resolve triggers in ShadowRoot.
  const wrapScrollTrigger = (stObj: unknown): unknown => {
    if (!stObj || (typeof stObj !== 'object' && typeof stObj !== 'function')) return stObj;
    const st = stObj as Record<string, unknown>;
    if (typeof st.create !== 'function' || typeof st.getAll !== 'function') return stObj;
    const created: StickerScrollTrigger[] = [];
    cleanups.push(() => {
      for (const t of created) {
        try { t.kill?.(); } catch { /* ignore */ }
      }
    });
    return new Proxy(st, {
      get(target, prop, receiver) {
        if (prop === RAW_PLUGIN) return target;
        if (prop === 'create') {
          return (vars: Record<string, unknown>) => {
            const patched = vars && typeof vars === 'object' ? patchScrollTriggerVars(vars, shadow, mounted) : vars;
            const create = () => (target.create as (v: unknown) => StickerScrollTrigger)(patched);
            const inst = isStickerScroller(patched?.scroller) ? measureLayout(create) : create();
            if (inst) created.push(inst);
            wrapRefresh(inst);
            return inst;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };

  if (mod.ScrollTrigger) out.ScrollTrigger = wrapScrollTrigger(mod.ScrollTrigger);
  if (mod.default && typeof (mod.default as Record<string, unknown>).create === 'function'
    && typeof (mod.default as Record<string, unknown>).getAll === 'function') {
    out.default = wrapScrollTrigger(mod.default);
  }

  // Draggable's own selector lookups run against the page outside the sticker.
  type StickerDrag = { target?: Element; kill(): void };
  const draggable = (mod.Draggable ?? mod.default) as {
    create?: (targets: unknown, vars?: unknown) => StickerDrag[];
    get?: unknown;
    hitTest?: unknown;
  } | undefined;
  const createDrag = draggable?.create;
  if (draggable && typeof createDrag === 'function'
    && typeof draggable.get === 'function' && typeof draggable.hitTest === 'function') {
    const created: StickerDrag[] = [];
    const handles = new Set<Element>();
    cleanups.push(() => {
      for (const instance of created) instance.kill();
      for (const handle of handles) handle.removeAttribute(DRAG_HANDLE_ATTR);
    });
    const scoped = new Proxy(draggable, {
      get(target, prop, receiver) {
        if (prop === RAW_PLUGIN) return target;
        if (prop === 'create') {
          return (targets: unknown, vars?: unknown) => {
            const instances = createDrag.call(target, resolveShadowTargets(targets, shadow, mounted.settings.aliasRoot), vars);
            created.push(...instances);
            const options = vars as { trigger?: unknown; handle?: unknown } | undefined;
            if (!options?.trigger && !options?.handle) {
              for (const { target: handle } of instances) {
                if (handle && shadow.contains(handle) && !handle.hasAttribute(DRAG_HANDLE_ATTR)) {
                  handle.setAttribute(DRAG_HANDLE_ATTR, '');
                  handles.add(handle);
                }
              }
            }
            return instances;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    if (mod.Draggable === draggable) out.Draggable = scoped;
    if (mod.default === draggable) out.default = scoped;
  }

  // 3. GSAP (`default` or named `gsap`): resolve string selectors inside ShadowRoot, unwrap plugins, auto-kill on cleanup.
  const wrapGsap = (gsapObj: unknown): unknown => {
    if (!gsapObj || typeof gsapObj !== 'object') return gsapObj;
    const g = gsapObj as Record<string, unknown>;
    if (typeof g.to !== 'function' || typeof g.registerPlugin !== 'function') return gsapObj;
    const tracked: { kill?: () => void }[] = [];
    cleanups.push(() => {
      for (const anim of tracked) {
        try { anim.kill?.(); } catch { /* ignore */ }
      }
    });

    const patchVars = (vars: unknown): unknown => {
      if (!vars || typeof vars !== 'object') return vars;
      const v = vars as Record<string, unknown>;
      if (v.scrollTrigger && typeof v.scrollTrigger === 'object') {
        return {
          ...v,
          scrollTrigger: patchScrollTriggerVars(v.scrollTrigger as Record<string, unknown>, shadow, mounted),
        };
      }
      if (typeof v.scrollTrigger === 'string') {
        const rewritten = mounted.settings.aliasRoot ? rewriteSelectorList(v.scrollTrigger) : v.scrollTrigger;
        const el = shadow.querySelector(rewritten);
        return {
          ...v,
          scrollTrigger: { trigger: el ?? v.scrollTrigger, scroller: mounted.htmlEl },
        };
      }
      return vars;
    };

    const scopedTargets = (targets: unknown, vars: unknown): unknown => {
      if (mounted.settings.scroll && vars && typeof vars === 'object' && 'scrollTo' in vars
        && targets instanceof Window && targets.window === window) return mounted.htmlEl;
      return resolveShadowTargets(targets, shadow, mounted.settings.aliasRoot);
    };

    const createAnimation = <T extends StickerAnimation>(vars: unknown, create: (patched: unknown) => T): T => {
      const patched = patchVars(vars);
      const trigger = (patched as { scrollTrigger?: { scroller?: unknown } } | undefined)?.scrollTrigger;
      const animation = isStickerScroller(trigger?.scroller)
        ? measureLayout(() => create(patched))
        : create(patched);
      wrapRefresh(animation?.scrollTrigger);
      return animation;
    };

    const wrapTimeline = (tl: Record<string, unknown>): Record<string, unknown> => new Proxy(tl, {
      get(target, prop, receiver) {
        if (prop === 'to' || prop === 'from' || prop === 'set') {
          return (targets: unknown, vars: unknown, position?: unknown) => {
            const res = (target[prop] as (...a: unknown[]) => unknown).call(
              target,
              scopedTargets(targets, vars),
              patchVars(vars),
              ...(position !== undefined ? [position] : []),
            );
            return res === target ? receiver : res;
          };
        }
        if (prop === 'fromTo') {
          return (targets: unknown, fromVars: unknown, toVars: unknown, position?: unknown) => {
            const res = (target.fromTo as (...a: unknown[]) => unknown).call(
              target,
              scopedTargets(targets, toVars),
              fromVars,
              patchVars(toVars),
              ...(position !== undefined ? [position] : []),
            );
            return res === target ? receiver : res;
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    return new Proxy(g, {
      get(target, prop, receiver) {
        if (prop === RAW_PLUGIN) return target;
        if (prop === 'registerPlugin') {
          return (...plugins: unknown[]) => (target.registerPlugin as (...p: unknown[]) => unknown)(
            ...plugins.map((p) => (
              p && (typeof p === 'object' || typeof p === 'function')
                ? (p as Record<symbol, unknown>)[RAW_PLUGIN] ?? p
                : p
            )),
          );
        }
        if (prop === 'to' || prop === 'from' || prop === 'set') {
          return (targets: unknown, vars: unknown) => {
            const anim = createAnimation(vars, (patched) => (target[prop] as (...a: unknown[]) => StickerAnimation)(
              scopedTargets(targets, vars), patched,
            ));
            if (anim) tracked.push(anim);
            return anim;
          };
        }
        if (prop === 'fromTo') {
          return (targets: unknown, fromVars: unknown, toVars: unknown) => {
            const anim = createAnimation(toVars, (patched) => (target.fromTo as (...a: unknown[]) => StickerAnimation)(
              scopedTargets(targets, toVars), fromVars, patched,
            ));
            if (anim) tracked.push(anim);
            return anim;
          };
        }
        if (prop === 'timeline') {
          return (vars?: unknown) => {
            const tl = createAnimation(vars, (patched) => (
              target.timeline as (v?: unknown) => Record<string, unknown> & StickerAnimation
            )(patched));
            if (tl) tracked.push(tl);
            return tl ? wrapTimeline(tl) : tl;
          };
        }
        if (prop === 'utils') {
          const u = target.utils as Record<string, unknown> | undefined;
          if (!u || typeof u.toArray !== 'function') return u;
          return new Proxy(u, {
            get(uTarget, uProp, uReceiver) {
              if (uProp === 'toArray') {
                return (value: unknown, scope?: unknown, leaveStrings?: boolean) => {
                  if (typeof value === 'string' && !scope) {
                    const rewritten = mounted.settings.aliasRoot ? rewriteSelectorList(value) : value;
                    const list = shadow.querySelectorAll(rewritten);
                    if (list.length > 0) return Array.from(list);
                  }
                  return (uTarget.toArray as (...a: unknown[]) => unknown)(value, scope, leaveStrings);
                };
              }
              return Reflect.get(uTarget, uProp, uReceiver);
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };

  if (mod.gsap) out.gsap = wrapGsap(mod.gsap);
  if (mod.default && typeof (mod.default as Record<string, unknown>).to === 'function'
    && typeof (mod.default as Record<string, unknown>).registerPlugin === 'function') {
    out.default = wrapGsap(mod.default);
  }

  // 4. MapLibre GL / Mapbox GL (`Map`): resolve string `container` IDs inside ShadowRoot,
  //    preserve the WebGL drawing buffer for HTML-in-Canvas capture, trigger sticker repaints
  //    on map WebGL render frames, and auto-remove the map/WebGL context on teardown.
  type GlMapInstance = {
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    remove?: () => void;
    resize?: () => void;
  };
  type GlMapCtor = new (options: Record<string, unknown>) => GlMapInstance;

  const isGlMapCtor = (ctor: unknown): ctor is GlMapCtor => {
    if (typeof ctor !== 'function' || ctor === globalThis.Map) return false;
    const proto = (ctor as { prototype?: Record<string, unknown> }).prototype;
    return Boolean(
      proto
      && typeof proto.addLayer === 'function'
      && typeof proto.addSource === 'function'
      && typeof proto.remove === 'function',
    );
  };

  const wrapGlMapCtor = (OrigMap: GlMapCtor): GlMapCtor => class ScopedGlMap extends OrigMap {
    constructor(opts?: Record<string, unknown>) {
      const nextOpts: Record<string, unknown> = { ...(opts ?? {}) };
      if (typeof nextOpts.container === 'string') {
        const el = shadow.getElementById(nextOpts.container);
        if (el) nextOpts.container = el;
      }
      const existingAttrs = nextOpts.canvasContextAttributes && typeof nextOpts.canvasContextAttributes === 'object'
        ? (nextOpts.canvasContextAttributes as Record<string, unknown>)
        : {};
      nextOpts.canvasContextAttributes = { ...existingAttrs, preserveDrawingBuffer: true };
      nextOpts.preserveDrawingBuffer = true;

      super(nextOpts);

      let removed = false;
      let paintQueued = false;
      const notify = (): void => {
        if (removed || paintQueued) return;
        paintQueued = true;
        window.requestAnimationFrame(() => {
          paintQueued = false;
          if (!removed) onMutate();
        });
      };
      try {
        this.on?.('render', notify);
        this.on?.('load', notify);
        this.on?.('idle', notify);
      } catch { /* ignore */ }
      const resizeId = window.setTimeout(() => {
        if (!removed) {
          try { this.resize?.(); } catch { /* ignore */ }
          notify();
        }
      }, 60);
      cleanups.push(() => {
        removed = true;
        window.clearTimeout(resizeId);
        try { this.remove?.(); } catch { /* ignore */ }
      });
    }
  };

  if (isGlMapCtor(mod.Map)) {
    out.Map = wrapGlMapCtor(mod.Map);
  }
  if (mod.default && typeof mod.default === 'object') {
    const defObj = mod.default as Record<string, unknown>;
    if (isGlMapCtor(defObj.Map)) {
      const wrappedMap = wrapGlMapCtor(defObj.Map);
      out.default = new Proxy(defObj, {
        get(target, prop, receiver) {
          if (prop === 'Map') return wrappedMap;
          return Reflect.get(target, prop, receiver);
        },
      });
    }
  }

  return out;
}

const externalScriptCache = new Map<string, Promise<void>>();

function loadExternalScript(ext: ExternalStickerScript): Promise<void> {
  let absUrl = ext.src;
  try {
    absUrl = new URL(ext.src, window.location.href).href;
  } catch {
    return Promise.reject(new Error(`Invalid external script URL: ${ext.src}`));
  }

  if (ext.isModule) {
    return import(/* @vite-ignore */ absUrl).then(() => undefined);
  }

  const existing = externalScriptCache.get(absUrl);
  if (existing) return existing;

  const req = new Promise<void>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = absUrl;
    el.async = false;
    el.dataset.ghostStickerExtJs = absUrl;
    el.addEventListener('load', () => resolve(), { once: true });
    el.addEventListener('error', () => {
      externalScriptCache.delete(absUrl);
      el.remove();
      reject(new Error(`Failed to load external script: ${ext.src}`));
    }, { once: true });
    document.head.append(el);
  });
  externalScriptCache.set(absUrl, req);
  return req;
}

function stripJsStringsAndComments(code: string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"') { i = skipJsString(code, i) + 1; out += ' '; continue; }
    if (ch === '`') { i = skipJsTemplate(code, i) + 1; out += ' '; continue; }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      i = nl === -1 ? code.length : nl + 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function declaresIdentifier(strippedCode: string, ident: string): boolean {
  return new RegExp(
    `\\b(?:const|let|var|function|class)\\s+(?:\\{[^}]*\\b${ident}\\b|\\[[^\\]]*\\b${ident}\\b|${ident}\\b)`,
  ).test(strippedCode);
}

function buildAdaptedGlobalOverrides(
  shadow: ShadowRoot,
  mounted: MountedHtmlSticker,
  cleanups: (() => void)[],
  onMutate: () => void,
  beforeHeadStyles: Set<HTMLStyleElement>,
  measureLayout: MeasureLayout,
): Record<string, unknown> {
  const win = window as unknown as Record<string, unknown>;
  const globals: Record<string, unknown> = {};
  const adapted = adaptImportedModule(
    {
      gsap: win.gsap,
      ScrollTrigger: win.ScrollTrigger,
      Draggable: win.Draggable,
      Pane: win.Pane,
    },
    shadow,
    mounted,
    cleanups,
    onMutate,
    beforeHeadStyles,
    measureLayout,
  );
  if (adapted.gsap && adapted.gsap !== win.gsap) globals.gsap = adapted.gsap;
  if (adapted.ScrollTrigger && adapted.ScrollTrigger !== win.ScrollTrigger) {
    globals.ScrollTrigger = adapted.ScrollTrigger;
  }
  if (adapted.Draggable && adapted.Draggable !== win.Draggable) {
    globals.Draggable = adapted.Draggable;
  }
  if (adapted.Pane && adapted.Pane !== win.Pane) {
    globals.Pane = adapted.Pane;
  }
  // Also adapt Tweakpane v3 UMD namespace (`window.Tweakpane.Pane`).
  const tp = win.Tweakpane as Record<string, unknown> | undefined;
  if (tp && typeof tp === 'object' && typeof tp.Pane === 'function') {
    const adaptedTp = adaptImportedModule({ Pane: tp.Pane }, shadow, mounted, cleanups, onMutate, beforeHeadStyles, measureLayout);
    if (adaptedTp.Pane && adaptedTp.Pane !== tp.Pane) {
      globals.Tweakpane = new Proxy(tp, {
        get(target, prop, receiver) {
          if (prop === 'Pane') return adaptedTp.Pane;
          return Reflect.get(target, prop, receiver);
        },
      });
    }
  }
  // Also adapt MapLibre GL / Mapbox GL UMD globals (`window.maplibregl`, `window.mapboxgl`).
  for (const nsName of ['maplibregl', 'mapboxgl'] as const) {
    const ns = win[nsName] as Record<string, unknown> | undefined;
    if (ns && typeof ns === 'object' && typeof ns.Map === 'function') {
      const adaptedNs = adaptImportedModule({ Map: ns.Map }, shadow, mounted, cleanups, onMutate, beforeHeadStyles, measureLayout);
      if (adaptedNs.Map && adaptedNs.Map !== ns.Map) {
        globals[nsName] = new Proxy(ns, {
          get(target, prop, receiver) {
            if (prop === 'Map') return adaptedNs.Map;
            return Reflect.get(target, prop, receiver);
          },
        });
      }
    }
  }
  return globals;
}

export interface RunStickerScriptsOptions {
  readonly onRequestPaint: () => void;
  readonly onError?: (err: unknown) => void;
  /** Measure the sticker with its canvas projection temporarily removed. */
  readonly measureFlat?: MeasureLayout;
  /** External scripts to load sequentially before running inline scripts (defaults to `mounted.externalScripts`). */
  readonly externalScripts?: readonly ExternalStickerScript[];
  /** Optional read-only Ghost Cube state & event API exposed as `ghostCube` / `window.ghostCube`. */
  readonly cubeApi?: GhostCubeStickerApi;
}

function readStickerClientRect(element: Element, viewport: HTMLElement): DOMRect {
  const rect = element.getBoundingClientRect();
  const origin = viewport.getBoundingClientRect();
  const scaleX = origin.width / viewport.offsetWidth;
  const scaleY = origin.height / viewport.offsetHeight;
  if (!(scaleX > 0 && scaleY > 0)) return rect;
  return new DOMRect(
    (rect.x - origin.x) / scaleX,
    (rect.y - origin.y) / scaleY,
    rect.width / scaleX,
    rect.height / scaleY,
  );
}

/**
 * Execute extracted HTML sticker scripts (supporting external `<script src>`,
 * static ES `import` statements, and top-level `await`) scoped to the ShadowRoot
 * with tracked timers, library adapters (Tweakpane, GSAP, ScrollTrigger, Draggable),
 * and full abort/cleanup on teardown.
 */
export function runHtmlStickerScripts(
  shadow: ShadowRoot,
  mounted: MountedHtmlSticker,
  scripts: readonly string[],
  options: RunStickerScriptsOptions,
): () => void {
  const externalScripts = options.externalScripts ?? mounted.externalScripts;
  if (scripts.length === 0 && externalScripts.length === 0) return () => {};

  let disposed = false;
  const intervals = new Set<number>();
  const timeouts = new Set<number>();
  const rafs = new Set<number>();
  const cleanups: (() => void)[] = [];

  const reportError = (err: unknown): void => {
    if (disposed || err === ABORT_SENTINEL) return;
    if (options.onError) options.onError(err);
    else console.warn('[html-sticker] script error:', err);
  };

  const wrapTimerCb = <T extends unknown[]>(fn: (...args: T) => void) => (...args: T) => {
    if (disposed) return;
    try {
      fn(...args);
    } catch (err) {
      reportError(err);
    }
  };

  const trackedSetInterval = (handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
    if (disposed) return 0;
    const wrapped: TimerHandler = typeof handler === 'function'
      ? wrapTimerCb(handler as (...a: unknown[]) => void)
      : handler;
    const id = window.setInterval(wrapped, timeout, ...args);
    intervals.add(id);
    return id;
  };
  const trackedClearInterval = (id?: number): void => {
    if (id !== undefined) {
      intervals.delete(id);
      window.clearInterval(id);
    }
  };
  const trackedSetTimeout = (handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
    if (disposed) return 0;
    let id = 0;
    const wrapped: TimerHandler = typeof handler === 'function'
      ? (...a: unknown[]) => {
        timeouts.delete(id);
        wrapTimerCb(handler as (...b: unknown[]) => void)(...a);
      }
      : handler;
    id = window.setTimeout(wrapped, timeout, ...args);
    timeouts.add(id);
    return id;
  };
  const trackedClearTimeout = (id?: number): void => {
    if (id !== undefined) {
      timeouts.delete(id);
      window.clearTimeout(id);
    }
  };
  const trackedRaf = (cb: FrameRequestCallback): number => {
    if (disposed) return 0;
    let id = 0;
    id = window.requestAnimationFrame((ts) => {
      rafs.delete(id);
      if (disposed) return;
      wrapTimerCb(cb)(ts);
      if (!disposed && document.visibilityState !== 'hidden') options.onRequestPaint();
    });
    rafs.add(id);
    return id;
  };
  const trackedCancelRaf = (id: number): void => {
    rafs.delete(id);
    window.cancelAnimationFrame(id);
  };

  const scopedDoc = createScopedStickerDocument(shadow, mounted);
  const windowOverrides: Record<string, unknown> = {
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    requestAnimationFrame: trackedRaf,
    cancelAnimationFrame: trackedCancelRaf,
    ...(options.cubeApi ? { ghostCube: options.cubeApi } : {}),
  };
  const scopedWin = createScopedStickerWindow(scopedDoc, mounted.settings, windowOverrides);
  const { viewportEl } = mounted;
  let measuring = false;
  const measureLayout: MeasureLayout = (measure) => {
    if (measuring) return measure();
    const unscale = () => {
      const { width, height } = viewportEl.getBoundingClientRect();
      if (!(width > 0 && height > 0)) return measure();
      const scale = STICKER_TEX_SIZE / mounted.settings.viewport;
      const original = viewportEl.style.transform;
      // ScrollTrigger combines native clientHeight with transformed client
      // rects. Measure at one screen pixel per virtual pixel during refresh.
      viewportEl.style.transform = `scale(${scale * viewportEl.offsetWidth / width}, ${scale * viewportEl.offsetHeight / height})`;
      measuring = true;
      try {
        return measure();
      } finally {
        viewportEl.style.transform = original;
        measuring = false;
      }
    };
    return options.measureFlat ? options.measureFlat(unscale) : unscale();
  };

  const beforeHeadStyles = new Set<HTMLStyleElement>(document.head.querySelectorAll('style'));

  const dynamicImport = async (specifier: string): Promise<Record<string, unknown>> => {
    if (disposed) throw ABORT_SENTINEL;
    const url = resolveImportSpecifier(specifier);
    const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
    if (disposed) throw ABORT_SENTINEL;
    syncInjectedHeadStyles(beforeHeadStyles, mounted);
    return adaptImportedModule(mod, shadow, mounted, cleanups, options.onRequestPaint, beforeHeadStyles, measureLayout);
  };

  const readClientRect = (element: Element): DOMRect => {
    if (!(element instanceof Element) || !mounted.viewportEl.contains(element)) return element.getBoundingClientRect();
    const measure = () => readStickerClientRect(element, mounted.viewportEl);
    return options.measureFlat ? options.measureFlat(measure) : measure();
  };

  const runInlineScripts = (adaptedGlobals?: Record<string, unknown>): void => {
    for (const rawCode of scripts) {
      if (disposed) return;
      try {
        const { code, hasImports } = rewriteModuleImports(rawCode, mounted.settings.mapViewportUnits);
        const needsAsync = hasImports || /\bawait\b/.test(code);
        const Ctor = needsAsync ? AsyncFunctionCtor : Function;
        const paramNames = [
          'document',
          'window',
          'self',
          'root',
          'requestPaint',
          '__import',
          '__stickerClientRect',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
          'requestAnimationFrame',
          'cancelAnimationFrame',
        ];
        const paramValues: unknown[] = [
          scopedDoc,
          scopedWin,
          scopedWin,
          shadow,
          options.onRequestPaint,
          dynamicImport,
          readClientRect,
          trackedSetInterval,
          trackedClearInterval,
          trackedSetTimeout,
          trackedClearTimeout,
          trackedRaf,
          trackedCancelRaf,
        ];
        const globals: Record<string, unknown> = { ...adaptedGlobals };
        if (options.cubeApi) globals.ghostCube = options.cubeApi;
        if (code.includes('innerWidth')) globals.innerWidth = scopedWin.innerWidth;
        if (code.includes('innerHeight')) globals.innerHeight = scopedWin.innerHeight;
        const globalEntries = Object.entries(globals);
        if (globalEntries.length > 0) {
          const stripped = stripJsStringsAndComments(code);
          for (const [name, value] of globalEntries) {
            if (!declaresIdentifier(stripped, name)) {
              paramNames.push(name);
              paramValues.push(value);
            }
          }
        }
        const fn = new Ctor(...paramNames, code) as (...args: unknown[]) => unknown;
        const res = fn(...paramValues);
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          void (res as Promise<unknown>).then(
            () => {
              if (!disposed) {
                syncInjectedHeadStyles(beforeHeadStyles, mounted);
                options.onRequestPaint();
              }
            },
            reportError,
          );
        }
      } catch (err) {
        reportError(err);
      }
    }
  };

  if (externalScripts.length === 0) {
    runInlineScripts();
  } else {
    void (async () => {
      try {
        for (const ext of externalScripts) {
          if (disposed) return;
          await loadExternalScript(ext);
        }
        if (disposed) return;
        syncInjectedHeadStyles(beforeHeadStyles, mounted);
        const adaptedGlobals = buildAdaptedGlobalOverrides(
          shadow,
          mounted,
          cleanups,
          options.onRequestPaint,
          beforeHeadStyles,
          measureLayout,
        );
        Object.assign(windowOverrides, adaptedGlobals);
        runInlineScripts(adaptedGlobals);
        if (!disposed) options.onRequestPaint();
      } catch (err) {
        reportError(err);
      }
    })();
  }

  return () => {
    disposed = true;
    for (const id of intervals) window.clearInterval(id);
    for (const id of timeouts) window.clearTimeout(id);
    for (const id of rafs) window.cancelAnimationFrame(id);
    intervals.clear();
    timeouts.clear();
    rafs.clear();
    for (const fn of cleanups) {
      try { fn(); } catch { /* ignore */ }
    }
    cleanups.length = 0;
  };
}
