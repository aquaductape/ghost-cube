// Lightweight HTML sticker `<meta name="ghost-sticker">` settings parser and
// inert script-inspection helpers. Kept separate from the full Shadow DOM / CSS
// rewriter / JS sandbox runtime (`./html-sticker-compat.ts`) so the entry bundle
// stays free of the heavy runtime until an HTML sticker is actually mounted.

// Must match `STICKER_TEX_SIZE` in `src/renderer.ts` (kept local to avoid circular imports).
const STICKER_TEX_SIZE = 240;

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

export interface ExternalStickerScript {
  readonly src: string;
  readonly isModule: boolean;
}

export interface HtmlStickerScriptSummary {
  readonly hasScripts: boolean;
  readonly externalScripts: readonly ExternalStickerScript[];
  readonly inlineScripts: readonly string[];
  readonly inlineHandlers: number;
}

export function readScriptExternalSrc(sc: Element): string | null {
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
