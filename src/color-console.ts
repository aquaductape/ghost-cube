// DevTools console API for colour customization (`cube.color(...)` & `cube.colors`).
// Accepts #rrggbb/#rgb hex, oklch(...) strings, { l, c, h } objects, CSS named
// colours, CSS background/gradient/image code, raw <svg>...</svg> markup,
// built-in finish names, and share codes, staying fully synced with the UI,
// favicon, saved swatches, and 3 pinned main-menu slots.

import { formatOklch, getCssColorSupport, hexToOklch, oklchToHex, parseColorInput } from './color';
import type { ColorInput, CssColorSupport, Oklch } from './color';
import { cssToSvg, isCssBackgroundInput, isSvgMarkup, normalizeCssBackground } from './css-to-svg';
import type { CssToSvgResult, ImageSize } from './css-to-svg';
import { BUILTIN_CUSTOM_BASES, STICKER_TEX_SIZE, THEMES, autoLogoColor, decodeCustomTheme, encodeCustomTheme } from './renderer';
import type { CustomTheme, ThemeName } from './renderer';

type BuiltinTheme = keyof typeof THEMES;
export type MainSlots = [string, string, string];
export type MenuView = 'main' | 'colors' | 'pins';

export interface SavedColorSnapshot extends CustomTheme {
  readonly index: number;
  readonly code: string;
  readonly body: string;
  readonly pinnedSlot: number | null;
}

export interface ColorPatch {
  stickers?: ColorInput;
  finish?: ColorInput;
  css?: string | null;
  svg?: string | null;
  pattern?: string | null;
  body?: ColorInput;
  plastic?: ColorInput;
  metallic?: boolean;
  logo?: boolean;
  logoColor?: ColorInput | 'auto' | null;
}

export interface ColorStateSnapshot {
  readonly theme: ThemeName;
  readonly code: string;
  readonly url: string;
  readonly stickers: string;
  readonly stickerCss: string | null;
  readonly svg: string | null;
  readonly body: string;
  readonly plastic: string;
  readonly metallic: boolean;
  readonly logo: boolean;
  readonly logoColor: string | null;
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
) => ColorStateSnapshot;

export interface ColorConsoleApi {
  readonly current: ColorStateSnapshot;
  readonly code: string;
  readonly url: string;
  readonly saved: SavedColorSnapshot[];
  readonly pinned: MainSlots;
  readonly support: CssColorSupport;
  inspect(): ColorStateSnapshot;
  set(input: ThemeName | ColorInput | ColorPatch, body?: ColorInput): ColorStateSnapshot;
  stickers(color: ColorInput): ColorStateSnapshot;
  css(cssText: string | null): ColorStateSnapshot;
  svg(svgMarkup: string | null): ColorStateSnapshot;
  body(color: ColorInput): ColorStateSnapshot;
  plastic(color: ColorInput): ColorStateSnapshot;
  metallic(on?: boolean): ColorStateSnapshot;
  logo(value?: boolean | ColorInput | 'auto' | null): ColorStateSnapshot;
  logoColor(color: ColorInput | 'auto' | null): ColorStateSnapshot;
  random(options?: { metallic?: boolean }): ColorStateSnapshot;
  import(codeOrUrl: string): ColorStateSnapshot;
  share(): string;
  save(): string | null;
  remove(codeOrIndex: string | number): boolean;
  delete(codeOrIndex: string | number): boolean;
  use(idOrIndex: string | number): ColorStateSnapshot;
  pin(slotOrList: number | readonly [string, string, string], idOrIndex?: string | number): MainSlots;
  reorder(fromSlot: number, toSlot: number): MainSlots;
  resetPins(): MainSlots;
  open(view?: MenuView): MenuView;
  close(): MenuView;
}

export interface ColorConsoleBridge {
  getTheme(): ThemeName;
  getCustom(): CustomTheme;
  getCssResult(): CssToSvgResult | null;
  getImageSizes(): Readonly<Record<string, ImageSize>>;
  getSaved(): readonly (CustomTheme & { code: string })[];
  getMainSlots(): MainSlots;
  applyTheme(name: ThemeName, save?: boolean): void;
  applyCustom(next: Partial<CustomTheme>, opts?: { save?: boolean; immediateFavicon?: boolean }): void;
  saveCurrent(): string | null;
  saveCustom(item: CustomTheme): string;
  removeSaved(code: string): boolean;
  placeInSlot(slotIndex: number, id: string): void;
  setMainSlots(slots: MainSlots): void;
  reorderMainSlots(fromIndex: number, toIndex: number): void;
  setMenuView(view: MenuView, animate?: boolean): void;
  copyText(text: string): Promise<boolean>;
}

const isBuiltin = (name: string): name is BuiltinTheme => name in THEMES;

// Fresh baseline for every new `cube.color(...)` input so nothing leaks from previous calls.
const CLEAN_SLATE: CustomTheme = {
  stickers: '#ffffff',
  plastic: '#15171c',
  metallic: false,
  logo: true,
  logoColor: null,
  stickerCss: null,
};

function resolveColor(input: ColorInput, field: string): string {
  const hex = parseColorInput(input);
  if (!hex) throw new Error(`Invalid ${field} colour: ${JSON.stringify(input)}`);
  return hex;
}

function resolveLogoColor(input: ColorInput | 'auto' | null): string | null {
  if (input === null || input === 'auto') return null;
  return resolveColor(input, 'logo');
}

function fmtOklch(o: Oklch): string {
  return formatOklch(o.l, o.c, o.h);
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

  const shareUrlFor = (code: string): string => {
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('color', code);
    return url.toString();
  };

  const snapshot = (): ColorStateSnapshot => {
    const theme = bridge.getTheme();
    const eff = effectiveCustom();
    const code = encodeCustomTheme(eff);
    const effectiveLogoColor = eff.logoColor ?? autoLogoColor(eff.stickers);
    const stickerCss = theme === 'custom' && !eff.metallic ? (eff.stickerCss?.trim() || null) : null;
    const svg = stickerCss ? (bridge.getCssResult()?.svg ?? null) : null;
    return {
      theme,
      code,
      url: shareUrlFor(code),
      stickers: eff.stickers,
      stickerCss,
      svg,
      body: eff.plastic,
      plastic: eff.plastic,
      metallic: eff.metallic,
      logo: eff.logo,
      logoColor: eff.logoColor,
      effectiveLogoColor,
      oklch: {
        stickers: hexToOklch(eff.stickers),
        body: hexToOklch(eff.plastic),
        logo: hexToOklch(effectiveLogoColor),
      },
    };
  };

  const isStickerArt = (value: string): boolean => isSvgMarkup(value) || isCssBackgroundInput(value);

  // Parse a pasted CSS background/gradient/image string or raw <svg> markup into a CustomTheme patch.
  const patchFromArt = (raw: string): Partial<CustomTheme> => {
    const rawSvg = isSvgMarkup(raw);
    const normalized = rawSvg ? raw.trim() : normalizeCssBackground(raw);
    const res = cssToSvg(normalized, {
      width: STICKER_TEX_SIZE,
      height: STICKER_TEX_SIZE,
      idPrefix: 'cube-css',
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
        return { stickers: resolveColor(res.backgroundColor, 'sticker'), stickerCss: null, metallic: false };
      }
      throw new Error(`Could not render ${rawSvg ? 'SVG markup' : 'CSS background'}: ${JSON.stringify(raw.slice(0, 80))}`);
    }
    if (res.warnings.length) {
      console.warn(`[Ghost Cube CSS→SVG] ${res.warnings.join(' · ')}`);
    }
    // Always use a clean white canvas under transparent patterns rather than inheriting a prior sticker colour.
    const stickers = res.opaque && res.representativeColor ? res.representativeColor : CLEAN_SLATE.stickers;
    return { stickers, stickerCss: normalized, metallic: false };
  };

  // Apply a fresh custom theme from a clean slate (no leftover body/logo/metallic/sticker colours).
  const freshCustom = (patch: Partial<CustomTheme>): ColorStateSnapshot => {
    bridge.applyCustom({ ...CLEAN_SLATE, ...patch });
    if (bridge.getTheme() !== 'custom') bridge.applyTheme('custom');
    return snapshot();
  };

  // Seed custom state from the active built-in before applying a partial edit.
  const editCustom = (patch: Partial<CustomTheme>): ColorStateSnapshot => {
    const active = bridge.getTheme();
    const base = active === 'custom' ? {} : BUILTIN_CUSTOM_BASES[active];
    bridge.applyCustom({ ...base, ...patch });
    if (active !== 'custom') bridge.applyTheme('custom');
    return snapshot();
  };

  const extractCode = (codeOrUrl: string): CustomTheme | null => {
    const trimmed = codeOrUrl.trim();
    const direct = decodeCustomTheme(trimmed);
    if (direct) return direct;
    try {
      const param = new URL(trimmed).searchParams.get('color');
      return param ? decodeCustomTheme(param) : null;
    } catch {
      const m = /[?&]color=([^&#]+)/i.exec(trimmed);
      return m ? decodeCustomTheme(decodeURIComponent(m[1])) : null;
    }
  };

  const set = (input: ThemeName | ColorInput | ColorPatch, body?: ColorInput): ColorStateSnapshot => {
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
      const decoded = extractCode(input);
      if (decoded) {
        bridge.applyCustom(decoded);
        bridge.applyTheme('custom');
        return snapshot();
      }
      if (isStickerArt(input)) {
        const patch = patchFromArt(input);
        if (body !== undefined) patch.plastic = resolveColor(body, 'body');
        return freshCustom(patch);
      }
      const stickers = resolveColor(input, 'sticker');
      if (body !== undefined) {
        return freshCustom({ stickers, plastic: resolveColor(body, 'body') });
      }
      return freshCustom({ stickers });
    }

    if (typeof input === 'object' && input !== null) {
      if ('l' in input && 'c' in input && 'h' in input) {
        const stickers = resolveColor(input as Oklch, 'sticker');
        if (body !== undefined) {
          return freshCustom({ stickers, plastic: resolveColor(body, 'body') });
        }
        return freshCustom({ stickers });
      }
      const rec = input as ColorPatch;
      const patch: Partial<CustomTheme> = {};
      const artInput = 'svg' in rec ? rec.svg : ('css' in rec ? rec.css : ('pattern' in rec ? rec.pattern : undefined));
      const stickerInput = rec.stickers ?? rec.finish;
      const bodyInput = rec.body ?? rec.plastic;
      const resetsSurface = artInput !== undefined || stickerInput !== undefined;
      if (artInput !== undefined) {
        if (artInput === null || !artInput.trim()) patch.stickerCss = null;
        else Object.assign(patch, patchFromArt(artInput));
      }
      if (stickerInput !== undefined) {
        if (typeof stickerInput === 'string' && isStickerArt(stickerInput)) {
          Object.assign(patch, patchFromArt(stickerInput));
        } else {
          patch.stickers = resolveColor(stickerInput, 'sticker');
          if (artInput === undefined) patch.stickerCss = null;
        }
      }
      if (bodyInput !== undefined) patch.plastic = resolveColor(bodyInput, 'body');
      if (typeof rec.metallic === 'boolean') patch.metallic = rec.metallic;
      else if (bodyInput !== undefined && bridge.getTheme() === 'silver') patch.metallic = false;
      if (typeof rec.logo === 'boolean') patch.logo = rec.logo;
      if ('logoColor' in rec && rec.logoColor !== undefined) {
        patch.logoColor = resolveLogoColor(rec.logoColor);
      }
      return resetsSurface ? freshCustom(patch) : editCustom(patch);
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

    parts.push(`%c  ${snap.metallic ? 'Finish  ' : 'Stickers'}   %c %c ${snap.stickers}   ${fmtOklch(snap.oklch.stickers)}\n`);
    styles.push('opacity:0.75;', swatchStyle(snap.stickers), '');

    if (snap.stickerCss) {
      const res = bridge.getCssResult();
      const count = res?.layers.length ?? 0;
      const compact = snap.stickerCss.replace(/\s+/g, ' ').trim();
      const preview = compact.length > 64 ? `${compact.slice(0, 61)}...` : compact;
      const label = isSvgMarkup(snap.stickerCss)
        ? `SVG (${res?.layers[0]?.detail ?? 'custom'})`
        : `CSS → SVG (${count} layer${count === 1 ? '' : 's'})`;
      line(`  Pattern    ${label} · ${preview}`, 'opacity:0.85;');
    }

    if (!snap.metallic) {
      parts.push(`%c  Body       %c %c ${snap.body}   ${fmtOklch(snap.oklch.body)}\n`);
      styles.push('opacity:0.75;', swatchStyle(snap.body), '');
    }

    line(`  Metallic   ${snap.metallic ? 'on' : 'off'}`, 'opacity:0.85;');

    parts.push(`%c  Logo       %c %c ${snap.logo ? (snap.logoColor ? `on · ${snap.logoColor}` : `on · auto (${snap.effectiveLogoColor})`) : 'off'}\n`);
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
    line('  cube.colors.stickers(c)  .css(css|null)  .svg(svg|null)  .body(c)  .metallic(bool?)  .logo(bool|c|"auto")  .random()', 'opacity:0.68;');
    line('  cube.colors.save()  .remove(id)  .pin(1..3, id?)  .reorder(from, to)  .share()  .open("colors"|"pins")', 'opacity:0.68;');

    console.log(parts.join(''), ...styles);
    return snap;
  };

  const colors: ColorConsoleApi = {
    get current() { return snapshot(); },
    get code() { return encodeCustomTheme(effectiveCustom()); },
    get url() { return shareUrlFor(encodeCustomTheme(effectiveCustom())); },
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
      if (typeof color === 'string' && isStickerArt(color)) {
        return editCustom(patchFromArt(color));
      }
      return editCustom({ stickers: resolveColor(color, 'sticker'), stickerCss: null });
    },
    css(cssText) {
      if (cssText === null || !cssText.trim()) return editCustom({ stickerCss: null });
      return editCustom(patchFromArt(cssText));
    },
    svg(svgMarkup) {
      if (svgMarkup === null || !svgMarkup.trim()) return editCustom({ stickerCss: null });
      return editCustom(patchFromArt(svgMarkup));
    },
    body(color) { return editCustom({ plastic: resolveColor(color, 'body'), metallic: false }); },
    plastic(color) { return editCustom({ plastic: resolveColor(color, 'body'), metallic: false }); },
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
      return editCustom({ stickers, stickerCss: null, plastic, metallic, logo: true, logoColor: null });
    },
    import(codeOrUrl) {
      const decoded = extractCode(codeOrUrl);
      if (!decoded) throw new Error(`Invalid Ghost Cube colour code or URL: ${JSON.stringify(codeOrUrl)}`);
      bridge.applyCustom(decoded);
      bridge.applyTheme('custom');
      return snapshot();
    },
    share() {
      const url = shareUrlFor(encodeCustomTheme(effectiveCustom()));
      void bridge.copyText(url);
      return url;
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
      if (view === 'colors') {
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
