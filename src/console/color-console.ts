// DevTools console API for colour customization (`cube.color(...)` & `cube.colors`).
// Accepts #rrggbb/#rgb hex, oklch(...) strings, { l, c, h } objects, CSS named
// colours, CSS background/gradient/image code, raw <svg>...</svg> markup,
// built-in finish names, and share codes, staying fully synced with the UI,
// favicon, saved swatches, and 3 pinned main-menu slots.

import { formatOklch, getCssColorSupport, hexAlpha, hexToOklch, oklchToHex, parseColorInput, stripHexAlpha } from '../textures/color';
import type { ColorInput, CssColorSupport, Oklch } from '../textures/color';
import { getCssToSvg, isCssBackgroundInput, isHtmlMarkup, isSvgMarkup, loadCssToSvg, normalizeCssBackground } from '../textures/css-svg-loader';
import type { CssToSvgResult, ImageSize } from '../textures/css-svg-loader';
import { BUILTIN_CUSTOM_BASES, STICKER_TEX_SIZE, THEMES, autoLogoColorForCustom, decodeCustomTheme, encodeCustomTheme, normalizeFaceRot, normalizeLogoOutline } from '../renderer';
import type { CubeSize } from '../cube';
import type { CustomTheme, FaceRotations, ThemeName } from '../renderer';
import { defaultInsetCss } from '../textures/sticker-inset-loader';
import { stripHtmlStickerMeta } from '../textures/html-sticker-compat';
import { isShaderMarkup } from '../textures/shader-sticker';
import {
  buildThemeShareUrl,
  buildThemeShareUrlSync,
  decodeShareableTheme,
  extractSharedThemeParam,
  isCompressedThemeCode,
} from '../textures/theme-share';

type BuiltinTheme = keyof typeof THEMES;
export type MainSlots = [string, string, string];
export type MenuView = 'main' | 'colors' | 'surface' | 'logo' | 'pins';

export interface SavedColorSnapshot extends CustomTheme {
  readonly index: number;
  readonly code: string;
  readonly body: string;
  readonly pinnedSlot: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastUsedAt: number;
  readonly name?: string;
}

export interface ColorPatch {
  stickers?: ColorInput;
  finish?: ColorInput;
  css?: string | null;
  svg?: string | null;
  html?: string | null;
  shader?: string | null;
  pattern?: string | null;
  align?: boolean;
  stickerAlign?: boolean;
  stickerFaceRot?: FaceRotations | null;
  inset?: boolean;
  stickerInset?: boolean;
  body?: ColorInput;
  plastic?: ColorInput;
  bodyCss?: string | null;
  bodySvg?: string | null;
  plasticCss?: string | null;
  bodyAlign?: boolean;
  plasticAlign?: boolean;
  plasticFaceRot?: FaceRotations | null;
  metallic?: boolean;
  logo?: boolean;
  logoColor?: ColorInput | 'auto' | null;
  logoFilmColor?: ColorInput | 'clear' | null;
  logoOutline?: number | null;
}

export interface ColorStateSnapshot {
  readonly theme: ThemeName;
  readonly code: string;
  readonly url: string;
  readonly stickers: string;
  readonly stickerCss: string | null;
  readonly stickerAlign: boolean;
  readonly stickerFaceRot: FaceRotations | null;
  readonly stickerInset: boolean;
  readonly svg: string | null;
  readonly body: string;
  readonly plastic: string;
  readonly bodyCss: string | null;
  readonly plasticCss: string | null;
  readonly plasticAlign: boolean;
  readonly plasticFaceRot: FaceRotations | null;
  readonly bodySvg: string | null;
  readonly metallic: boolean;
  readonly logo: boolean;
  readonly logoColor: string | null;
  readonly logoFilmColor: string | null;
  readonly logoOutline: number;
  readonly effectiveLogoColor: string;
  readonly oklch: {
    readonly stickers: Oklch;
    readonly body: Oklch;
    readonly logo: Oklch;
  };
}

export type ColorCommand = (
  input?: ThemeName | ColorInput | ColorPatch,
  body?: ColorInput,
) => ColorStateSnapshot | Promise<ColorStateSnapshot>;

export interface ColorConsoleApi {
  readonly current: ColorStateSnapshot;
  readonly code: string;
  readonly url: string;
  readonly saved: SavedColorSnapshot[];
  readonly pinned: MainSlots;
  readonly support: CssColorSupport;
  inspect(): ColorStateSnapshot;
  set(input: ThemeName | ColorInput | ColorPatch, body?: ColorInput): ColorStateSnapshot | Promise<ColorStateSnapshot>;
  stickers(color: ColorInput): ColorStateSnapshot;
  css(cssText: string | null): ColorStateSnapshot;
  svg(svgMarkup: string | null): ColorStateSnapshot;
  align(on?: boolean): ColorStateSnapshot;
  inset(on?: boolean): ColorStateSnapshot;
  body(color: ColorInput): ColorStateSnapshot;
  plastic(color: ColorInput): ColorStateSnapshot;
  bodyAlign(on?: boolean): ColorStateSnapshot;
  metallic(on?: boolean): ColorStateSnapshot;
  logo(value?: boolean | ColorInput | 'auto' | null): ColorStateSnapshot;
  logoColor(color: ColorInput | 'auto' | null): ColorStateSnapshot;
  random(options?: { metallic?: boolean }): ColorStateSnapshot;
  import(codeOrUrl: string): ColorStateSnapshot | Promise<ColorStateSnapshot>;
  share(): string;
  save(): string | null;
  remove(codeOrIndex: string | number): boolean;
  delete(codeOrIndex: string | number): boolean;
  use(idOrIndex: string | number): ColorStateSnapshot | Promise<ColorStateSnapshot>;
  pin(slotOrList: number | readonly [string, string, string], idOrIndex?: string | number): MainSlots;
  reorder(fromSlot: number, toSlot: number): MainSlots;
  resetPins(): MainSlots;
  open(view?: MenuView): MenuView;
  close(): MenuView;
}

export interface ColorConsoleBridge {
  getSize(): CubeSize;
  getTheme(): ThemeName;
  getCustom(): CustomTheme;
  getCssResult(): CssToSvgResult | null;
  getPlasticCssResult(): CssToSvgResult | null;
  getImageSizes(): Readonly<Record<string, ImageSize>>;
  getSaved(): readonly (CustomTheme & { code: string; createdAt: number; updatedAt: number; lastUsedAt: number; name?: string })[];
  getMainSlots(): MainSlots;
  applyTheme(name: ThemeName, save?: boolean): void;
  applyCustom(next: Partial<CustomTheme>, opts?: { save?: boolean; immediateFavicon?: boolean }): void;
  saveCurrent(): string | null;
  saveCustom(item: CustomTheme): string;
  touchSaved?(code: string): void;
  removeSaved(code: string): boolean;
  placeInSlot(slotIndex: number, id: string): void;
  setMainSlots(slots: MainSlots): void;
  reorderMainSlots(fromIndex: number, toIndex: number): void;
  setMenuView(view: MenuView, animate?: boolean): void;
  copyText(text: string): Promise<boolean>;
}

const isBuiltin = (name: string): name is BuiltinTheme => name in THEMES;

// Transparent sticker patterns show the cube body underneath; keep a translucent
// fallback colour for accurate auto-logo contrast and placeholder rendering.
const TRANSPARENT_STICKER_FALLBACK = '#00000000';

function stickerBackingForArt(res: { opaque: boolean; representativeColor: string | null }): string {
  if (res.opaque && res.representativeColor) return res.representativeColor;
  if (res.representativeColor) return `${stripHexAlpha(res.representativeColor)}80`;
  return TRANSPARENT_STICKER_FALLBACK;
}

function resolveColor(input: ColorInput, field: string): string {
  const hex = parseColorInput(input);
  if (!hex) throw new Error(`Invalid ${field} colour: ${JSON.stringify(input)}`);
  return hex;
}

function resolveLogoColor(input: ColorInput | 'auto' | null): string | null {
  if (input === null || input === 'auto') return null;
  return resolveColor(input, 'logo');
}

function fmtOklch(o: Oklch, alpha = 1): string {
  return formatOklch(o.l, o.c, o.h, alpha);
}

function swatchStyle(hex: string): string {
  return `background:${hex};border:1px solid rgba(128,128,128,0.45);border-radius:3px;padding:0 6px;margin-right:4px;`;
}

export function createColorConsole(bridge: ColorConsoleBridge): {
  color: ColorCommand;
  colors: ColorConsoleApi;
} {
  const effectiveCustom = (): CustomTheme => {
    const theme = bridge.getTheme();
    return theme === 'custom' ? bridge.getCustom() : BUILTIN_CUSTOM_BASES[theme];
  };

  const shareUrlFor = (spec: CustomTheme): string =>
    buildThemeShareUrlSync(spec, bridge.getSize());

  const snapshot = (): ColorStateSnapshot => {
    const theme = bridge.getTheme();
    const eff = effectiveCustom();
    const code = encodeCustomTheme(eff);
    const effectiveLogoColor = eff.logoColor ?? autoLogoColorForCustom(eff);
    const stickerCss = theme === 'custom' && !eff.metallic ? (eff.stickerCss?.trim() || null) : null;
    const plasticCss = theme === 'custom' && !eff.metallic ? (eff.plasticCss?.trim() || null) : null;
    const svg = stickerCss ? (bridge.getCssResult()?.svg ?? null) : null;
    const bodySvg = plasticCss ? (bridge.getPlasticCssResult()?.svg ?? null) : null;
    return {
      theme,
      code,
      url: shareUrlFor(eff),
      stickers: eff.stickers,
      stickerCss,
      stickerAlign: Boolean(stickerCss && eff.stickerAlign && !eff.stickerInset),
      stickerFaceRot: stickerCss && !eff.stickerInset ? normalizeFaceRot(eff.stickerFaceRot) : null,
      stickerInset: Boolean(stickerCss && eff.stickerInset),
      svg,
      body: eff.plastic,
      plastic: eff.plastic,
      bodyCss: plasticCss,
      plasticCss,
      plasticAlign: Boolean(plasticCss && eff.plasticAlign),
      plasticFaceRot: plasticCss ? normalizeFaceRot(eff.plasticFaceRot) : null,
      bodySvg,
      metallic: eff.metallic,
      logo: eff.logo,
      logoColor: eff.logoColor,
      logoFilmColor: eff.logoFilmColor ?? null,
      logoOutline: eff.logoOutline ?? 1,
      effectiveLogoColor,
      oklch: {
        stickers: hexToOklch(eff.stickers),
        body: hexToOklch(eff.plastic),
        logo: hexToOklch(effectiveLogoColor),
      },
    };
  };

  const isSurfaceArt = (value: string, target: 'stickers' | 'plastic' = 'stickers'): boolean =>
    isSvgMarkup(value)
    || isCssBackgroundInput(value)
    || (target === 'stickers' && (isHtmlMarkup(value) || isShaderMarkup(value)));

  // Parse a pasted CSS background/gradient/image string, raw <svg>, live HTML, or GLSL shader into a CustomTheme patch.
  const patchFromArt = (raw: string, target: 'stickers' | 'plastic' = 'stickers'): Partial<CustomTheme> => {
    const trimmed = raw.trim();
    if (target === 'stickers' && isHtmlMarkup(trimmed)) {
      if (typeof window !== 'undefined') window.__ghostEngine?.htmlInCanvas.allowHtmlScripts(trimmed);
      return { stickers: '#f5f6f8', stickerCss: trimmed, metallic: false };
    }
    if (target === 'stickers' && isShaderMarkup(trimmed)) {
      return { stickers: '#16181f', stickerCss: trimmed, stickerInset: false, metallic: false };
    }
    const rawSvg = isSvgMarkup(trimmed);
    const normalized = rawSvg ? trimmed : normalizeCssBackground(trimmed);
    const compile = getCssToSvg();
    if (!compile) {
      if (rawSvg && typeof DOMParser !== 'undefined') {
        const parsed = new DOMParser().parseFromString(normalized, 'image/svg+xml');
        if (parsed.documentElement.querySelector('parsererror')) {
          throw new Error('Invalid SVG markup: XML parser reported a syntax error.');
        }
      }
      // Compiler chunk loads asynchronously; apply the raw pattern now so Renderer
      // compiles it as soon as the chunk resolves, then refine representative colour.
      void loadCssToSvg().then((fn) => {
        const current = bridge.getCustom();
        const activeText = target === 'stickers' ? current.stickerCss : current.plasticCss;
        if (activeText !== normalized) return;
        const res = fn(normalized, {
          width: STICKER_TEX_SIZE,
          height: STICKER_TEX_SIZE,
          idPrefix: target === 'stickers' ? 'cube-css' : 'cube-body-css',
          imageSizes: bridge.getImageSizes(),
        });
        if (target === 'stickers') {
          bridge.applyCustom({ stickers: stickerBackingForArt(res) });
        } else if (res.opaque && res.representativeColor) {
          bridge.applyCustom({ plastic: res.representativeColor });
        }
      });
      return target === 'stickers'
        ? { stickers: TRANSPARENT_STICKER_FALLBACK, stickerCss: normalized, metallic: false }
        : { plasticCss: normalized, metallic: false };
    }
    const res = compile(normalized, {
      width: STICKER_TEX_SIZE,
      height: STICKER_TEX_SIZE,
      idPrefix: target === 'stickers' ? 'cube-css' : 'cube-body-css',
      imageSizes: bridge.getImageSizes(),
    });
    if (rawSvg && typeof DOMParser !== 'undefined') {
      const parsed = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
      if (parsed.documentElement.querySelector('parsererror')) {
        throw new Error('Invalid SVG markup: XML parser reported a syntax error.');
      }
    }
    if (res.layers.length === 0) {
      if (res.backgroundColor) {
        const hex = resolveColor(res.backgroundColor, target === 'stickers' ? 'sticker' : 'body');
        return target === 'stickers'
          ? { stickers: hex, stickerCss: null, stickerAlign: false, metallic: false }
          : { plastic: hex, plasticCss: null, plasticAlign: false, metallic: false };
      }
      throw new Error(`Could not render ${rawSvg ? 'SVG markup' : 'CSS background'}: ${JSON.stringify(raw.slice(0, 80))}`);
    }
    if (res.warnings.length) {
      console.warn(`[Ghost Cube CSS→SVG] ${res.warnings.join(' · ')}`);
    }
    if (target === 'stickers') {
      return { stickers: stickerBackingForArt(res), stickerCss: normalized, metallic: false };
    }
    const patch: Partial<CustomTheme> = { plasticCss: normalized, metallic: false };
    if (res.opaque && res.representativeColor) patch.plastic = res.representativeColor;
    return patch;
  };

  // Seed custom state from the active built-in before applying a partial edit.
  const editCustom = (patch: Partial<CustomTheme>): ColorStateSnapshot => {
    const active = bridge.getTheme();
    const base = active === 'custom' ? {} : BUILTIN_CUSTOM_BASES[active];
    bridge.applyCustom({ ...base, ...patch });
    if (active !== 'custom') bridge.applyTheme('custom');
    return snapshot();
  };

  const applyBodyArg = (patch: Partial<CustomTheme>, body: ColorInput): void => {
    if (typeof body === 'string' && isSurfaceArt(body)) {
      Object.assign(patch, { plasticAlign: false }, patchFromArt(body, 'plastic'));
    } else {
      patch.plastic = resolveColor(body, 'body');
      patch.plasticCss = null;
      patch.plasticAlign = false;
      patch.metallic = false;
    }
  };

  const extractCode = (codeOrUrl: string): CustomTheme | null => {
    const param = extractSharedThemeParam(codeOrUrl);
    return param ? decodeCustomTheme(param) : null;
  };

  const applyImportedTheme = (decoded: CustomTheme): ColorStateSnapshot => {
    const stickerCss = decoded.stickerCss?.trim() ?? '';
    if (stickerCss && isHtmlMarkup(stickerCss) && typeof window !== 'undefined') {
      // Explicit console import by the user trusts the sticker's scripts.
      window.__ghostEngine?.htmlInCanvas.allowHtmlScripts(stickerCss);
    }
    bridge.applyCustom(decoded);
    bridge.applyTheme('custom');
    return snapshot();
  };

  const set = (input: ThemeName | ColorInput | ColorPatch, body?: ColorInput): ColorStateSnapshot | Promise<ColorStateSnapshot> => {
    if (typeof input === 'string') {
      const lower = input.trim().toLowerCase();
      if (isBuiltin(lower)) {
        bridge.applyTheme(lower);
        return snapshot();
      }
      if (lower === 'custom') {
        bridge.applyTheme('custom');
        return snapshot();
      }
      const rawParam = extractSharedThemeParam(input);
      if (rawParam && isCompressedThemeCode(rawParam)) {
        return decodeShareableTheme(rawParam).then((decoded) => {
          if (!decoded) throw new Error(`Invalid Ghost Cube colour code or URL: ${JSON.stringify(input)}`);
          return applyImportedTheme(decoded);
        });
      }
      const decoded = rawParam ? decodeCustomTheme(rawParam) : null;
      if (decoded) return applyImportedTheme(decoded);
      if (isSurfaceArt(input)) {
        const patch: Partial<CustomTheme> = {
          stickerAlign: false,
          stickerFaceRot: null,
          stickerInset: false,
          ...patchFromArt(input, 'stickers'),
        };
        if (body !== undefined) applyBodyArg(patch, body);
        return editCustom(patch);
      }
      const patch: Partial<CustomTheme> = {
        stickers: resolveColor(input, 'sticker'),
        stickerCss: null,
        stickerAlign: false,
        stickerFaceRot: null,
        stickerInset: false,
        metallic: false,
      };
      if (body !== undefined) applyBodyArg(patch, body);
      return editCustom(patch);
    }

    if (typeof input === 'object' && input !== null) {
      if ('l' in input && 'c' in input && 'h' in input) {
        const patch: Partial<CustomTheme> = {
          stickers: resolveColor(input as Oklch, 'sticker'),
          stickerCss: null,
          stickerAlign: false,
          stickerFaceRot: null,
          stickerInset: false,
          metallic: false,
        };
        if (body !== undefined) applyBodyArg(patch, body);
        return editCustom(patch);
      }
      const rec = input as ColorPatch;
      const patch: Partial<CustomTheme> = {};
      const artInput = 'shader' in rec
        ? rec.shader
        : ('html' in rec ? rec.html : ('svg' in rec ? rec.svg : ('css' in rec ? rec.css : ('pattern' in rec ? rec.pattern : undefined))));
      const bodyArtInput = 'bodySvg' in rec ? rec.bodySvg : ('bodyCss' in rec ? rec.bodyCss : ('plasticCss' in rec ? rec.plasticCss : undefined));
      const stickerInput = rec.stickers ?? rec.finish;
      const bodyInput = rec.body ?? rec.plastic;
      if (artInput !== undefined) {
        if (artInput === null || !artInput.trim()) {
          patch.stickerCss = null;
          patch.stickerAlign = false;
          patch.stickerFaceRot = null;
          patch.stickerInset = false;
        } else {
          Object.assign(patch, patchFromArt(artInput, 'stickers'));
        }
      }
      if (stickerInput !== undefined) {
        if (typeof stickerInput === 'string' && isSurfaceArt(stickerInput)) {
          Object.assign(patch, patchFromArt(stickerInput, 'stickers'));
        } else {
          patch.stickers = resolveColor(stickerInput, 'sticker');
          if (artInput === undefined) {
            patch.stickerCss = null;
            patch.stickerAlign = false;
            patch.stickerFaceRot = null;
            patch.stickerInset = false;
          }
        }
      }
      if (bodyArtInput !== undefined) {
        if (bodyArtInput === null || !bodyArtInput.trim()) {
          patch.plasticCss = null;
          patch.plasticAlign = false;
          patch.plasticFaceRot = null;
        } else {
          Object.assign(patch, patchFromArt(bodyArtInput, 'plastic'));
        }
      }
      if (bodyInput !== undefined) {
        if (typeof bodyInput === 'string' && isSurfaceArt(bodyInput, 'plastic')) {
          Object.assign(patch, patchFromArt(bodyInput, 'plastic'));
        } else {
          patch.plastic = resolveColor(bodyInput, 'body');
          if (bodyArtInput === undefined) {
            patch.plasticCss = null;
            patch.plasticAlign = false;
            patch.plasticFaceRot = null;
          }
        }
      }
      const sAlign = rec.stickerAlign ?? rec.align;
      if (typeof sAlign === 'boolean') patch.stickerAlign = sAlign;
      if ('stickerFaceRot' in rec && rec.stickerFaceRot !== undefined) {
        patch.stickerFaceRot = normalizeFaceRot(rec.stickerFaceRot);
      }
      const sInset = rec.stickerInset ?? rec.inset;
      if (typeof sInset === 'boolean') {
        patch.stickerInset = sInset;
        if (sInset) {
          patch.stickerAlign = false;
          patch.stickerFaceRot = null;
          patch.metallic = false;
          if (!patch.stickerCss && !effectiveCustom().stickerCss) {
            const cur = effectiveCustom();
            patch.stickerCss = defaultInsetCss(patch.stickers ?? cur.stickers, patch.plastic ?? cur.plastic);
          }
        }
      }
      const pAlign = rec.plasticAlign ?? rec.bodyAlign;
      if (typeof pAlign === 'boolean') patch.plasticAlign = pAlign;
      if ('plasticFaceRot' in rec && rec.plasticFaceRot !== undefined) {
        patch.plasticFaceRot = normalizeFaceRot(rec.plasticFaceRot);
      }
      if (typeof rec.metallic === 'boolean') patch.metallic = rec.metallic;
      else if ((bodyInput !== undefined || bodyArtInput !== undefined) && bridge.getTheme() === 'silver') patch.metallic = false;
      if (typeof rec.logo === 'boolean') patch.logo = rec.logo;
      if ('logoColor' in rec && rec.logoColor !== undefined) {
        patch.logoColor = resolveLogoColor(rec.logoColor);
      }
      if ('logoFilmColor' in rec && rec.logoFilmColor !== undefined) {
        patch.logoFilmColor = rec.logoFilmColor === null || rec.logoFilmColor === 'clear'
          ? null
          : resolveColor(rec.logoFilmColor, 'logo film');
      }
      if ('logoOutline' in rec && rec.logoOutline !== undefined) {
        patch.logoOutline = normalizeLogoOutline(rec.logoOutline);
      }
      return editCustom(patch);
    }

    throw new Error('Expected a theme name, colour string/OKLCH object, share code, or options object.');
  };

  const resolveSlotTarget = (idOrIndex?: string | number): string => {
    if (idOrIndex === undefined) {
      const theme = bridge.getTheme();
      if (theme !== 'custom') return theme;
      const current = bridge.getCustom();
      return bridge.saveCustom(current);
    }
    if (typeof idOrIndex === 'number') {
      const saved = bridge.getSaved();
      const item = saved[idOrIndex];
      if (!item) throw new Error(`No saved custom colour at index ${idOrIndex}.`);
      return item.code;
    }
    const trimmed = idOrIndex.trim();
    const lower = trimmed.toLowerCase();
    if (isBuiltin(lower)) return lower;
    const saved = bridge.getSaved().find((item) => item.code === trimmed || item.code === lower);
    if (saved) return saved.code;
    const decoded = extractCode(idOrIndex);
    if (decoded) return bridge.saveCustom(decoded);
    throw new Error(`Unknown colour id or share code: ${JSON.stringify(idOrIndex)}`);
  };

  const inspect = (): ColorStateSnapshot => {
    const snap = snapshot();
    const slots = bridge.getMainSlots();
    const saved = bridge.getSaved();
    const slotHex = (id: string): string => {
      if (isBuiltin(id)) return BUILTIN_CUSTOM_BASES[id].stickers;
      return saved.find((s) => s.code === id)?.stickers ?? '#888888';
    };

    const parts: string[] = [];
    const styles: string[] = [];
    const line = (text: string, style = '') => {
      parts.push(`%c${text}\n`);
      styles.push(style);
    };

    parts.push('\n');
    line('  GHOST CUBE COLORS', 'font-weight:700;letter-spacing:0.1em;');
    const sup = getCssColorSupport();
    line(`  Theme      ${snap.theme === 'custom' ? `custom (${snap.code})` : `${snap.theme} (built-in · ${snap.code})`}`, 'opacity:0.85;');
    if (sup.fallbackActive) {
      line(`  Colour API fallback active (${sup.cubeMode.toUpperCase()})`, 'opacity:0.75;');
    }

    parts.push(`%c  ${snap.metallic ? 'Finish  ' : 'Stickers'}   %c %c ${snap.stickers}   ${fmtOklch(snap.oklch.stickers, hexAlpha(snap.stickers))}\n`);
    styles.push('opacity:0.75;', swatchStyle(snap.stickers), '');

    if (snap.stickerCss) {
      const res = bridge.getCssResult();
      const count = res?.layers.length ?? 0;
      const compact = snap.stickerCss.replace(/\s+/g, ' ').trim();
      const preview = compact.length > 64 ? `${compact.slice(0, 61)}...` : compact;
      const label = isShaderMarkup(snap.stickerCss)
        ? 'GLSL'
        : isHtmlMarkup(snap.stickerCss)
          ? (isSvgMarkup(stripHtmlStickerMeta(snap.stickerCss)) ? 'SVG (HTML-in-Canvas)' : 'HTML')
          : isSvgMarkup(snap.stickerCss)
            ? `SVG (${res?.layers[0]?.detail ?? 'custom'})`
            : `CSS → SVG (${count} layer${count === 1 ? '' : 's'})`;
      const modeTag = snap.stickerInset ? ' · inset' : snap.stickerAlign ? ' · aligned' : '';
      line(`  Pattern    ${label}${modeTag} · ${preview}`, 'opacity:0.85;');
    }

    if (!snap.metallic) {
      parts.push(`%c  Body       %c %c ${snap.body}   ${fmtOklch(snap.oklch.body, hexAlpha(snap.body))}\n`);
      styles.push('opacity:0.75;', swatchStyle(snap.body), '');
      if (snap.plasticCss) {
        const res = bridge.getPlasticCssResult();
        const count = res?.layers.length ?? 0;
        const compact = snap.plasticCss.replace(/\s+/g, ' ').trim();
        const preview = compact.length > 64 ? `${compact.slice(0, 61)}...` : compact;
        const label = isSvgMarkup(snap.plasticCss)
          ? `SVG (${res?.layers[0]?.detail ?? 'custom'})`
          : `CSS → SVG (${count} layer${count === 1 ? '' : 's'})`;
        const aligned = snap.plasticAlign ? ' · aligned' : '';
        line(`  Body art   ${label}${aligned} · ${preview}`, 'opacity:0.85;');
      }
    }

    line(`  Metallic   ${snap.metallic ? 'on' : 'off'}`, 'opacity:0.85;');

    const logoParts = snap.logo
      ? [
        snap.logoColor ? `on · ${snap.logoColor}` : `on · auto (${snap.effectiveLogoColor})`,
        ...(snap.logoFilmColor ? [`film ${snap.logoFilmColor}`] : []),
        ...(Math.abs(snap.logoOutline - 1) > 0.005 ? [`outline ${Math.round(snap.logoOutline * 100)}%`] : []),
      ].join(' · ')
      : 'off';
    parts.push(`%c  Logo       %c %c ${logoParts}\n`);
    styles.push('opacity:0.75;', swatchStyle(snap.effectiveLogoColor), '');

    parts.push('\n%c  Main slots ');
    styles.push('opacity:0.75;');
    slots.forEach((id, i) => {
      parts.push(`%c${i + 1}:%c %c ${id}  `);
      styles.push('opacity:0.65;', swatchStyle(slotHex(id)), '');
    });
    parts.push('\n');

    if (saved.length) {
      parts.push(`%c  Saved (${saved.length})  `);
      styles.push('opacity:0.75;');
      saved.forEach((item, i) => {
        parts.push(`%c${i}:%c %c ${item.code}  `);
        styles.push('opacity:0.65;', swatchStyle(item.stickers), '');
      });
      parts.push('\n');
    } else {
      line('  Saved      none yet', 'opacity:0.6;');
    }

    parts.push('\n');
    line("  cube.color('black' | 'white' | 'silver' | '#hex' | 'oklch(...)' | 'background: ...' | '<svg>...</svg>' | { ... })", 'opacity:0.68;');
    line('  cube.colors.stickers(c)  .css(css|null)  .svg(svg|null)  .align(bool?)  .body(c)  .bodyAlign(bool?)  .metallic(bool?)', 'opacity:0.68;');
    line('  cube.colors.logo(bool|c|"auto")  .random()  .save()  .pin(1..3, id?)  .share()  .open("colors"|"surface"|"logo"|"pins")', 'opacity:0.68;');

    console.log(parts.join(''), ...styles);
    return snap;
  };

  const colors: ColorConsoleApi = {
    get current() { return snapshot(); },
    get code() { return encodeCustomTheme(effectiveCustom()); },
    get url() { return shareUrlFor(effectiveCustom()); },
    get saved() {
      const slots = bridge.getMainSlots();
      return bridge.getSaved().map((item, index) => {
        const idx = slots.indexOf(item.code);
        return { ...item, index, body: item.plastic, pinnedSlot: idx === -1 ? null : idx + 1 };
      });
    },
    get pinned() { return [...bridge.getMainSlots()] as MainSlots; },
    get support() { return getCssColorSupport(); },

    inspect,
    set,
    stickers(color) {
      if (typeof color === 'string' && isSurfaceArt(color)) {
        return editCustom(patchFromArt(color, 'stickers'));
      }
      return editCustom({ stickers: resolveColor(color, 'sticker'), stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false });
    },
    css(cssText) {
      if (cssText === null || !cssText.trim()) return editCustom({ stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false });
      return editCustom(patchFromArt(cssText, 'stickers'));
    },
    svg(svgMarkup) {
      if (svgMarkup === null || !svgMarkup.trim()) return editCustom({ stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false });
      return editCustom(patchFromArt(svgMarkup, 'stickers'));
    },
    align(on) {
      const current = Boolean(effectiveCustom().stickerAlign);
      const next = on ?? !current;
      return editCustom({ stickerAlign: next, stickerFaceRot: null, ...(next ? { stickerInset: false } : {}) });
    },
    inset(on) {
      const cur = effectiveCustom();
      const next = on ?? !cur.stickerInset;
      if (!next) return editCustom({ stickerInset: false });
      const css = cur.stickerCss?.trim()
        ? cur.stickerCss
        : defaultInsetCss(cur.stickers, cur.plastic);
      return editCustom({ stickerInset: true, stickerAlign: false, stickerFaceRot: null, metallic: false, stickerCss: css });
    },
    body(color) {
      if (typeof color === 'string' && isSurfaceArt(color)) {
        return editCustom(patchFromArt(color, 'plastic'));
      }
      return editCustom({ plastic: resolveColor(color, 'body'), plasticCss: null, plasticAlign: false, plasticFaceRot: null, metallic: false });
    },
    plastic(color) {
      return colors.body(color);
    },
    bodyAlign(on) {
      const current = Boolean(effectiveCustom().plasticAlign);
      return editCustom({ plasticAlign: on ?? !current, plasticFaceRot: null });
    },
    metallic(on) {
      const current = effectiveCustom().metallic;
      return editCustom({ metallic: on ?? !current });
    },
    logo(value) {
      if (value === undefined) return editCustom({ logo: !effectiveCustom().logo });
      if (typeof value === 'boolean') return editCustom({ logo: value });
      return editCustom({ logo: true, logoColor: resolveLogoColor(value) });
    },
    logoColor(color) {
      return editCustom({ logoColor: resolveLogoColor(color) });
    },
    random(options = {}) {
      const metallic = options.metallic ?? Math.random() < 0.28;
      const hue = Math.random() * 360;
      const stickerL = metallic ? 0.56 + Math.random() * 0.32 : 0.34 + Math.random() * 0.52;
      const stickerC = metallic ? 0.06 + Math.random() * 0.14 : 0.10 + Math.random() * 0.16;
      const stickers = oklchToHex(stickerL, stickerC, hue);
      const contrastDark = stickerL >= 0.58 || Math.random() < 0.7;
      const bodyHue = (hue + (Math.random() < 0.5 ? 0 : 180) + 360) % 360;
      const bodyL = contrastDark ? 0.18 + Math.random() * 0.08 : 0.91 + Math.random() * 0.06;
      const bodyC = contrastDark ? 0.01 + Math.random() * 0.025 : 0.01 + Math.random() * 0.02;
      const plastic = oklchToHex(bodyL, bodyC, bodyHue);
      return editCustom({
        stickers,
        stickerCss: null,
        stickerAlign: false,
        stickerInset: false,
        stickerEdge: null,
        plastic,
        plasticCss: null,
        plasticAlign: false,
        plasticEdge: null,
        metallic,
        logo: true,
        logoColor: null,
        logoFilmColor: null,
        logoOutline: null,
      });
    },
    import(codeOrUrl) {
      const rawParam = extractSharedThemeParam(codeOrUrl);
      if (rawParam && isCompressedThemeCode(rawParam)) {
        return decodeShareableTheme(rawParam).then((decoded) => {
          if (!decoded) throw new Error(`Invalid Ghost Cube colour code or URL: ${JSON.stringify(codeOrUrl)}`);
          return applyImportedTheme(decoded);
        });
      }
      const decoded = rawParam ? decodeCustomTheme(rawParam) : null;
      if (!decoded) throw new Error(`Invalid Ghost Cube colour code or URL: ${JSON.stringify(codeOrUrl)}`);
      return applyImportedTheme(decoded);
    },
    share() {
      const eff = effectiveCustom();
      const syncUrl = shareUrlFor(eff);
      void buildThemeShareUrl(eff, bridge.getSize()).then(({ url }) => bridge.copyText(url));
      return syncUrl;
    },
    save() {
      if (bridge.getTheme() !== 'custom') return null;
      return bridge.saveCurrent();
    },
    remove(codeOrIndex) {
      if (typeof codeOrIndex === 'number') {
        const item = bridge.getSaved()[codeOrIndex];
        return item ? bridge.removeSaved(item.code) : false;
      }
      const trimmed = codeOrIndex.trim();
      return bridge.removeSaved(trimmed) || bridge.removeSaved(trimmed.toLowerCase());
    },
    delete(codeOrIndex) {
      return colors.remove(codeOrIndex);
    },
    use(idOrIndex) {
      if (typeof idOrIndex === 'number') {
        const item = bridge.getSaved()[idOrIndex];
        if (!item) throw new Error(`No saved custom colour at index ${idOrIndex}.`);
        bridge.touchSaved?.(item.code);
        bridge.applyCustom(item);
        bridge.applyTheme('custom');
        return snapshot();
      }
      const trimmed = idOrIndex.trim();
      const lower = trimmed.toLowerCase();
      if (isBuiltin(lower)) {
        bridge.applyTheme(lower);
        return snapshot();
      }
      const saved = bridge.getSaved().find((item) => item.code === trimmed || item.code === lower);
      if (saved) {
        bridge.touchSaved?.(saved.code);
        bridge.applyCustom(saved);
        bridge.applyTheme('custom');
        return snapshot();
      }
      return colors.import(idOrIndex);
    },
    pin(slotOrList, idOrIndex) {
      if (Array.isArray(slotOrList)) {
        if (slotOrList.length !== 3) throw new Error('Main menu must have exactly 3 colours.');
        const resolved = slotOrList.map((entry) => resolveSlotTarget(entry));
        if (new Set(resolved).size !== 3) throw new Error('Main menu slots must be 3 distinct colours.');
        bridge.setMainSlots([resolved[0], resolved[1], resolved[2]]);
        return [...bridge.getMainSlots()] as MainSlots;
      }
      const slot = Number(slotOrList);
      if (!Number.isInteger(slot) || slot < 1 || slot > 3) {
        throw new Error('Slot must be 1, 2, or 3.');
      }
      const target = resolveSlotTarget(idOrIndex);
      bridge.placeInSlot(slot - 1, target);
      return [...bridge.getMainSlots()] as MainSlots;
    },
    reorder(fromSlot, toSlot) {
      if (![1, 2, 3].includes(fromSlot) || ![1, 2, 3].includes(toSlot)) {
        throw new Error('Slots must be 1, 2, or 3.');
      }
      bridge.reorderMainSlots(fromSlot - 1, toSlot - 1);
      return [...bridge.getMainSlots()] as MainSlots;
    },
    resetPins() {
      bridge.setMainSlots(['black', 'white', 'silver']);
      return [...bridge.getMainSlots()] as MainSlots;
    },
    open(view = 'colors') {
      if (view === 'colors' || view === 'surface' || view === 'logo') {
        const active = bridge.getTheme();
        if (active !== 'custom') bridge.applyCustom(BUILTIN_CUSTOM_BASES[active], { save: false });
      }
      bridge.setMenuView(view, true);
      return view;
    },
    close() {
      bridge.setMenuView('main', true);
      return 'main';
    },
  };

  const color: ColorCommand = (input, body) => {
    if (input === undefined) return inspect();
    return set(input, body);
  };

  return { color, colors };
}
