// Reactive single source of truth for cube theme, CustomTheme editing,
// saved swatches, pinned main-menu slots, menu navigation, popovers,
// localStorage / ?color= URL sync, favicon updates, and DevTools console API.

import { createEffect, createSignal, createStore, onSettled } from 'solid-js';
import { isHtmlInCanvasSupported } from '../textures/html-in-canvas-loader';
import { parseCastUrlHash, stripCastHashFromUrl } from '../live-tab/live-tab-loader';
import { isHexColor, stripHexAlpha } from '../textures/color';
import { installLazyColorConsole } from '../console/console-loader';
import type { MainSlots, MenuView } from '../console/color-console';
import { isHtmlMarkup, loadCssToSvg, onCssToSvgLoaded } from '../textures/css-svg-loader';
import { resetFavicon, setFavicon } from '../textures/favicon';
import { customFavicon, getCustomFavicon } from './app-settings';
import { inspectHtmlStickerScripts, stripHtmlStickerMeta } from '../textures/html-sticker-meta';
import type { HtmlStickerScriptSummary } from '../textures/html-sticker-meta';
import { isShaderMarkup } from '../textures/shader-sticker';
import {
  BUILTIN_CUSTOM_BASES,
  DEFAULT_CUSTOM_THEME,
  THEMES,
  decodeCustomTheme,
  encodeCustomTheme,
  normalizeFaceRot,
  normalizeLogoOutline,
  normalizeSurfaceEdge,
} from '../renderer';
import type { CustomTheme, ThemeName } from '../renderer';
import { loadStickerInset, onStickerInsetLoaded } from '../textures/sticker-inset-loader';
import {
  buildThemeShareUrl,
  decodeShareableTheme,
  isCompressedThemeCode,
  readSharedThemeParam,
  stripSharedColorFromUrl,
} from '../textures/theme-share';
import type { GhostEngine } from './engine';

export type BuiltinTheme = keyof typeof THEMES;
export type SurfaceTarget = 'stickers' | 'plastic';
export type PickerTarget =
  | 'stickers'
  | 'plastic'
  | 'sticker-edge'
  | 'plastic-edge'
  | 'logo'
  | 'logo-film'
  | 'finish'
  | 'inset-stop';

export type SavedSortMode = 'newest' | 'oldest' | 'updated' | 'recent';

export interface SavedColorMeta {
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number;
  name?: string;
}

export interface SavedColor extends CustomTheme, SavedColorMeta {
  code: string;
}

export interface ColorPopoverRequest {
  kind: 'color';
  target: PickerTarget;
  anchor: HTMLElement;
  label: string;
  hex: string;
  alpha: boolean;
  alphaValue: number;
  onChange?: (hex: string, alpha: number) => void;
  onCommit?: (hex: string, alpha: number) => void;
}

export interface FaceAlignPopoverRequest {
  kind: 'face-align';
  target: SurfaceTarget;
  anchor: HTMLElement;
}

export interface SavedMenuPopoverRequest {
  kind: 'saved-menu';
  code: string;
  anchor: HTMLElement;
}

export interface CastPopoverRequest {
  kind: 'cast';
  anchor: HTMLElement;
}

export type ActivePopover =
  | ColorPopoverRequest
  | FaceAlignPopoverRequest
  | SavedMenuPopoverRequest
  | CastPopoverRequest;

export const BUILTIN_THEMES: readonly BuiltinTheme[] = ['black', 'white', 'silver'];
export const BUILTIN_LABELS: Record<BuiltinTheme, string> = {
  black: 'Black',
  white: 'White',
  silver: 'Silver',
};

const THEME_KEY = 'ghost-cube-theme';
const CUSTOM_THEME_KEY = 'ghost-cube-custom-theme';
const SAVED_COLORS_KEY = 'ghost-cube-saved-colors';
const SAVED_SORT_KEY = 'ghost-cube-saved-sort';
const MAIN_COLORS_KEY = 'ghost-cube-main-colors';
const MAX_MAIN_COLORS = 3;
const BOOT_GATE_CAP_MS = 250;

export const SAVED_SORT_MODES: readonly SavedSortMode[] = ['newest', 'oldest', 'updated', 'recent'];
export const isSavedSortMode = (value: unknown): value is SavedSortMode =>
  typeof value === 'string' && (SAVED_SORT_MODES as readonly string[]).includes(value);

export function sortSavedColors(
  list: readonly SavedColor[],
  mode: SavedSortMode = 'newest',
): SavedColor[] {
  return [...list].sort((a, b) => {
    if (mode === 'oldest') return a.createdAt - b.createdAt || a.updatedAt - b.updatedAt || a.code.localeCompare(b.code);
    if (mode === 'updated') return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.code.localeCompare(b.code);
    if (mode === 'recent') return b.lastUsedAt - a.lastUsedAt || b.createdAt - a.createdAt || a.code.localeCompare(b.code);
    return b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || a.code.localeCompare(b.code);
  });
}

function validTimestamp(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null;
}

function loadInitialSavedSort(): SavedSortMode {
  try {
    const raw = localStorage.getItem(SAVED_SORT_KEY);
    if (isSavedSortMode(raw)) return raw;
  } catch { /* storage unavailable */ }
  return 'newest';
}

const VIEW_ORDER: Record<MenuView, number> = {
  main: 0,
  colors: 1,
  surface: 2,
  logo: 2,
  pins: 2,
};

export const isBuiltinTheme = (name: string): name is BuiltinTheme => name in THEMES;
export const isThemeName = (name: string): name is ThemeName => name === 'custom' || isBuiltinTheme(name);

export function shortCode(code: string): string {
  const tilde = code.indexOf('~');
  return tilde === -1 ? code : code.slice(0, tilde);
}

export function sanitizeCustom(raw: unknown): CustomTheme | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (!isHexColor(rec.stickers) || !isHexColor(rec.plastic)) return null;
  const stickerCss = typeof rec.stickerCss === 'string' && rec.stickerCss.trim() ? rec.stickerCss.trim() : null;
  const plasticCss = typeof rec.plasticCss === 'string' && rec.plasticCss.trim() ? rec.plasticCss.trim() : null;
  const stickerInset = Boolean(stickerCss && rec.stickerInset === true);
  return {
    stickers: rec.stickers.toLowerCase(),
    plastic: rec.plastic.toLowerCase(),
    metallic: typeof rec.metallic === 'boolean' ? rec.metallic : false,
    logo: typeof rec.logo === 'boolean' ? rec.logo : true,
    logoColor: isHexColor(rec.logoColor) ? rec.logoColor.toLowerCase() : null,
    logoFilmColor: isHexColor(rec.logoFilmColor) ? rec.logoFilmColor.toLowerCase() : null,
    logoOutline: normalizeLogoOutline(rec.logoOutline as number | null | undefined),
    stickerCss,
    stickerAlign: Boolean(stickerCss && !stickerInset && rec.stickerAlign === true),
    stickerFaceRot: stickerCss && !stickerInset ? normalizeFaceRot(rec.stickerFaceRot as number[] | null | undefined) : null,
    stickerInset,
    stickerEdge: normalizeSurfaceEdge(rec.stickerEdge, Boolean(stickerCss)),
    plasticCss,
    plasticAlign: Boolean(plasticCss && rec.plasticAlign === true),
    plasticFaceRot: plasticCss ? normalizeFaceRot(rec.plasticFaceRot as number[] | null | undefined) : null,
    plasticEdge: normalizeSurfaceEdge(rec.plasticEdge, Boolean(plasticCss)),
  };
}

function loadInitialSaved(sortMode: SavedSortMode): { saved: SavedColor[]; legacyPinned: string[]; migrated: boolean } {
  const saved: SavedColor[] = [];
  const legacyPinned: string[] = [];
  let migrated = false;
  try {
    const rawList = localStorage.getItem(SAVED_COLORS_KEY);
    if (rawList) {
      const parsed: unknown = JSON.parse(rawList);
      if (Array.isArray(parsed)) {
        const seen = new Set<string>();
        // Legacy saved arrays were stored oldest -> newest; preserve that chronology
        // when synthesizing initial metadata timestamps.
        const baseTs = Date.now() - parsed.length * 1000;
        for (let i = 0; i < parsed.length; i++) {
          const entry = parsed[i];
          const clean = sanitizeCustom(entry);
          if (!clean) continue;
          const code = encodeCustomTheme(clean);
          if (seen.has(code)) continue;
          seen.add(code);
          const rec = entry as Record<string, unknown>;
          const rawCreated = validTimestamp(rec.createdAt);
          const rawUpdated = validTimestamp(rec.updatedAt);
          const rawLastUsed = validTimestamp(rec.lastUsedAt);
          const createdAt = rawCreated ?? (baseTs + i * 1000);
          const updatedAt = rawUpdated ?? createdAt;
          const lastUsedAt = rawLastUsed ?? updatedAt;
          const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
          if (rawCreated === null || rawUpdated === null || rawLastUsed === null) {
            migrated = true;
          }
          saved.push({
            ...clean,
            code,
            createdAt,
            updatedAt,
            lastUsedAt,
            ...(name ? { name } : {}),
          });
          if (Boolean(rec.pinned) && legacyPinned.length < MAX_MAIN_COLORS) {
            legacyPinned.push(code);
          }
        }
      }
    }
  } catch { /* storage unavailable */ }
  const sorted = sortSavedColors(saved, sortMode);
  if (!migrated && saved.length > 1) {
    for (let i = 0; i < saved.length; i++) {
      if (saved[i].code !== sorted[i].code) {
        migrated = true;
        break;
      }
    }
  }
  return { saved: sorted, legacyPinned, migrated };
}

function loadInitialCustom(): CustomTheme {
  try {
    const savedCustom = localStorage.getItem(CUSTOM_THEME_KEY);
    const parsed = savedCustom ? sanitizeCustom(JSON.parse(savedCustom)) : null;
    if (parsed) return parsed;
  } catch { /* storage unavailable */ }
  return { ...DEFAULT_CUSTOM_THEME };
}

function normalizeSlots(raw: readonly unknown[], saved: readonly SavedColor[]): MainSlots {
  const valid = (id: string): boolean => isBuiltinTheme(id) || saved.some((item) => item.code === id);
  const out: string[] = [];
  for (const id of raw) {
    if (typeof id === 'string' && valid(id) && !out.includes(id)) {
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

function loadInitialMainSlots(saved: readonly SavedColor[], legacyPinned: readonly string[]): MainSlots {
  try {
    const rawMain = localStorage.getItem(MAIN_COLORS_KEY);
    if (rawMain !== null) {
      const parsed: unknown = JSON.parse(rawMain);
      if (Array.isArray(parsed)) return normalizeSlots(parsed, saved);
    } else if (legacyPinned.length) {
      return normalizeSlots(legacyPinned, saved);
    }
  } catch { /* storage unavailable */ }
  return ['black', 'white', 'silver'];
}

export async function copyText(text: string): Promise<boolean> {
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

export interface PendingSharedHtml {
  readonly html: string;
  readonly summary: HtmlStickerScriptSummary;
}

export interface ThemeStore {
  readonly theme: () => ThemeName;
  readonly custom: CustomTheme;
  readonly savedColors: () => readonly SavedColor[];
  readonly savedSort: () => SavedSortMode;
  readonly mainSlots: () => MainSlots;
  readonly menuView: () => MenuView;
  readonly navDirection: () => 'forward' | 'back' | null;
  readonly surfaceTarget: () => SurfaceTarget;
  readonly activePopover: () => ActivePopover | null;
  readonly patternRevision: () => number;
  readonly shareCopied: () => boolean;
  readonly lastLogoFilmRgb: () => string;
  readonly pendingSharedHtml: () => PendingSharedHtml | null;
  setLastLogoFilmRgb(hex: string): void;
  getCustomSnapshot(): CustomTheme;
  applyTheme(name: ThemeName, save?: boolean): void;
  applyCustom(next: Partial<CustomTheme>, opts?: { save?: boolean; immediateFavicon?: boolean }): void;
  approveSharedHtmlScripts(): void;
  dismissSharedHtmlPrompt(): void;
  setMenuView(view: MenuView, animate?: boolean): void;
  openCustomize(): void;
  openSurfaceMenu(target: SurfaceTarget): void;
  openPopover(popover: ActivePopover | null): void;
  closePopover(): void;
  saveCurrent(): string | null;
  saveCustomEntry(item: CustomTheme): string;
  applySavedColor(code: string): boolean;
  touchSavedColor(code: string): void;
  updateSavedMeta(code: string, patch: Partial<Pick<SavedColorMeta, 'name' | 'updatedAt' | 'lastUsedAt'>>): boolean;
  setSavedSort(mode: SavedSortMode): void;
  deleteSavedColor(code: string): boolean;
  placeInSlot(slotIndex: number, id: string): void;
  setMainSlots(slots: MainSlots): void;
  reorderMainSlots(fromIndex: number, toIndex: number): void;
  orbSpecFor(id: string): BuiltinTheme | CustomTheme | null;
  labelForId(id: string): string;
  refreshFavicon(immediate?: boolean): void;
  copyShareLink(): void;
  readonly prefetchCallbacks: Set<() => void>;
}

export function createThemeStore(engine: GhostEngine, say: (text: string) => void): ThemeStore {
  const { cube } = engine;

  const initialSavedSort = loadInitialSavedSort();
  const { saved: initialSaved, legacyPinned, migrated: savedMigrated } = loadInitialSaved(initialSavedSort);
  const initialCustom = loadInitialCustom();
  const initialSlots = loadInitialMainSlots(initialSaved, legacyPinned);

  // Check ?color= or #color= share parameter before rendering initial theme.
  const sharedParam = readSharedThemeParam(location);
  const sharedCompressedParam = sharedParam && isCompressedThemeCode(sharedParam) ? sharedParam : null;
  const sharedCustom = sharedParam && !sharedCompressedParam ? decodeCustomTheme(sharedParam) : null;

  let bootCustom: CustomTheme = sharedCustom ?? initialCustom;
  let bootTheme: ThemeName = cube.renderer.theme;
  if (sharedCustom) {
    bootTheme = 'custom';
  } else {
    try {
      const savedTheme = localStorage.getItem(THEME_KEY);
      if (savedTheme && isThemeName(savedTheme)) bootTheme = savedTheme;
    } catch { /* storage unavailable */ }
  }

  // Synchronous mirrors keep imperative callers (console API, localStorage, favicon)
  // consistent even before Solid 2.0's microtask flush lands.
  let themeNow: ThemeName = bootTheme;
  let customNow: CustomTheme = { ...bootCustom };
  let savedSortNow: SavedSortMode = initialSavedSort;
  let savedNow: SavedColor[] = [...initialSaved];
  let slotsNow: MainSlots = [...initialSlots];
  let viewNow: MenuView = 'main';
  let activePopoverNow: ActivePopover | null = null;
  let lastFilmRgbNow: string = bootCustom.logoFilmColor ? stripHexAlpha(bootCustom.logoFilmColor) : '#ffffff';

  const [theme, setThemeSignal] = createSignal<ThemeName>(bootTheme);
  const [custom, setCustomStore] = createStore<CustomTheme>({ ...bootCustom });
  const [savedSort, setSavedSortSignal] = createSignal<SavedSortMode>(initialSavedSort);
  const [savedColors, setSavedColorsSignal] = createSignal<SavedColor[]>([...initialSaved]);
  const [mainSlots, setMainSlotsSignal] = createSignal<MainSlots>([...initialSlots]);
  const [menuView, setMenuViewSignal] = createSignal<MenuView>('main');
  const [navDirection, setNavDirection] = createSignal<'forward' | 'back' | null>(null);
  const [surfaceTarget, setSurfaceTarget] = createSignal<SurfaceTarget>('stickers');
  const [activePopover, setActivePopover] = createSignal<ActivePopover | null>(null);
  const [patternRevision, setPatternRevision] = createSignal(0);
  const [shareCopied, setShareCopied] = createSignal(false);
  const [lastLogoFilmRgb, setLastLogoFilmRgbSignal] = createSignal(lastFilmRgbNow);
  let pendingSharedHtmlNow: PendingSharedHtml | null = null;
  const [pendingSharedHtml, setPendingSharedHtmlSignal] = createSignal<PendingSharedHtml | null>(null);
  const setPendingSharedHtml = (next: PendingSharedHtml | null): void => {
    pendingSharedHtmlNow = next;
    setPendingSharedHtmlSignal(next);
  };

  const prefetchCallbacks = new Set<() => void>();
  let chunksPrefetched = false;
  let faviconTimer: number | undefined;
  let shareResetTimer: number | undefined;

  const setLastLogoFilmRgb = (hex: string): void => {
    const clean = stripHexAlpha(hex);
    if (clean === lastFilmRgbNow) return;
    lastFilmRgbNow = clean;
    setLastLogoFilmRgbSignal(clean);
  };

  const persistSaved = (): void => {
    try { localStorage.setItem(SAVED_COLORS_KEY, JSON.stringify(savedNow)); } catch { /* not remembered */ }
  };

  if (savedMigrated && savedNow.length > 0) persistSaved();

  const nextSavedTimestamp = (): number => {
    let maxTs = 0;
    for (const entry of savedNow) {
      if (entry.createdAt > maxTs) maxTs = entry.createdAt;
      if (entry.updatedAt > maxTs) maxTs = entry.updatedAt;
      if (entry.lastUsedAt > maxTs) maxTs = entry.lastUsedAt;
    }
    return Math.max(Date.now(), maxTs + 1);
  };

  const commitSavedList = (next: SavedColor[]): void => {
    savedNow = sortSavedColors(next, savedSortNow);
    setSavedColorsSignal(savedNow);
    persistSaved();
  };

  const persistSlots = (): void => {
    try { localStorage.setItem(MAIN_COLORS_KEY, JSON.stringify(slotsNow)); } catch { /* not remembered */ }
  };

  const refreshFavicon = (immediate = true, enabled = getCustomFavicon()): void => {
    clearTimeout(faviconTimer);
    if (!enabled) {
      resetFavicon();
      return;
    }
    const sizes = cube.renderer.customImageSizes;
    if (immediate) setFavicon(cube.puzzle, themeNow, customNow, sizes);
    else {
      faviconTimer = window.setTimeout(() => {
        if (!getCustomFavicon()) resetFavicon();
        else setFavicon(cube.puzzle, themeNow, customNow, sizes);
      }, 120);
    }
  };

  createEffect(
    () => customFavicon(),
    (enabled) => {
      if (enabled) refreshFavicon(true, true);
      else {
        clearTimeout(faviconTimer);
        resetFavicon();
      }
    },
  );

  const closePopover = (): void => {
    activePopoverNow = null;
    setActivePopover(null);
  };
  const openPopover = (popover: ActivePopover | null): void => {
    activePopoverNow = popover;
    setActivePopover(popover);
  };

  const writeCustomStore = (next: CustomTheme): void => {
    setCustomStore((draft) => {
      if (draft.stickers !== next.stickers) draft.stickers = next.stickers;
      if (draft.plastic !== next.plastic) draft.plastic = next.plastic;
      if (draft.metallic !== next.metallic) draft.metallic = next.metallic;
      if (draft.logo !== next.logo) draft.logo = next.logo;
      if (draft.logoColor !== next.logoColor) draft.logoColor = next.logoColor;
      if (draft.logoFilmColor !== next.logoFilmColor) draft.logoFilmColor = next.logoFilmColor;
      if (draft.logoOutline !== next.logoOutline) draft.logoOutline = next.logoOutline;
      if (draft.stickerCss !== next.stickerCss) draft.stickerCss = next.stickerCss;
      if (draft.stickerAlign !== next.stickerAlign) draft.stickerAlign = next.stickerAlign;
      if (JSON.stringify(draft.stickerFaceRot) !== JSON.stringify(next.stickerFaceRot)) {
        draft.stickerFaceRot = next.stickerFaceRot ? [...next.stickerFaceRot] : null;
      }
      if (draft.stickerInset !== next.stickerInset) draft.stickerInset = next.stickerInset;
      if (draft.stickerEdge !== next.stickerEdge) draft.stickerEdge = next.stickerEdge;
      if (draft.plasticCss !== next.plasticCss) draft.plasticCss = next.plasticCss;
      if (draft.plasticAlign !== next.plasticAlign) draft.plasticAlign = next.plasticAlign;
      if (JSON.stringify(draft.plasticFaceRot) !== JSON.stringify(next.plasticFaceRot)) {
        draft.plasticFaceRot = next.plasticFaceRot ? [...next.plasticFaceRot] : null;
      }
      if (draft.plasticEdge !== next.plasticEdge) draft.plasticEdge = next.plasticEdge;
    });
  };

  const applyCustom = (
    next: Partial<CustomTheme>,
    { save = true, immediateFavicon = true } = {},
  ): void => {
    if (next.metallic === true && engine.liveTabHost.isActive()) {
      engine.liveTabHost.stop();
    }
    const stickerCss = 'stickerCss' in next
      ? (next.stickerCss?.trim() || null)
      : (customNow.stickerCss ?? null);
    const plasticCss = 'plasticCss' in next
      ? (next.plasticCss?.trim() || null)
      : (customNow.plasticCss ?? null);
    const liveTabActive = engine.liveTabHost.isActive();
    const hasStickerSurface = Boolean(stickerCss || liveTabActive);
    const stickerInset = Boolean(!liveTabActive && stickerCss && ('stickerInset' in next ? next.stickerInset : customNow.stickerInset));
    const merged: CustomTheme = {
      stickers: next.stickers ? next.stickers.toLowerCase() : customNow.stickers,
      plastic: next.plastic ? next.plastic.toLowerCase() : customNow.plastic,
      metallic: next.metallic ?? customNow.metallic,
      logo: next.logo ?? customNow.logo,
      logoColor: 'logoColor' in next
        ? (next.logoColor ? next.logoColor.toLowerCase() : null)
        : customNow.logoColor,
      logoFilmColor: 'logoFilmColor' in next
        ? (next.logoFilmColor ? next.logoFilmColor.toLowerCase() : null)
        : (customNow.logoFilmColor ?? null),
      logoOutline: normalizeLogoOutline('logoOutline' in next ? next.logoOutline : customNow.logoOutline),
      stickerCss,
      stickerAlign: Boolean(hasStickerSurface && !stickerInset && ('stickerAlign' in next ? next.stickerAlign : customNow.stickerAlign)),
      stickerFaceRot: hasStickerSurface && !stickerInset
        ? normalizeFaceRot('stickerFaceRot' in next ? next.stickerFaceRot : customNow.stickerFaceRot)
        : null,
      stickerInset,
      stickerEdge: normalizeSurfaceEdge(
        'stickerEdge' in next ? next.stickerEdge : customNow.stickerEdge,
        hasStickerSurface,
      ),
      plasticCss,
      plasticAlign: Boolean(plasticCss && ('plasticAlign' in next ? next.plasticAlign : customNow.plasticAlign)),
      plasticFaceRot: plasticCss
        ? normalizeFaceRot('plasticFaceRot' in next ? next.plasticFaceRot : customNow.plasticFaceRot)
        : null,
      plasticEdge: normalizeSurfaceEdge(
        'plasticEdge' in next ? next.plasticEdge : customNow.plasticEdge,
        Boolean(plasticCss),
      ),
    };

    customNow = merged;
    if (merged.logoFilmColor) setLastLogoFilmRgb(merged.logoFilmColor);
    writeCustomStore(merged);

    // Keep pending shared-script prompt in sync if user edits sticker meta settings
    // before approving, or clear it when switching to a different sticker/finish.
    if (pendingSharedHtmlNow) {
      const nextHtml = !merged.metallic ? merged.stickerCss?.trim() ?? '' : '';
      if (!nextHtml || !isHtmlMarkup(nextHtml)) {
        setPendingSharedHtml(null);
      } else if (nextHtml !== pendingSharedHtmlNow.html) {
        if (stripHtmlStickerMeta(nextHtml) === stripHtmlStickerMeta(pendingSharedHtmlNow.html)) {
          setPendingSharedHtml({ ...pendingSharedHtmlNow, html: nextHtml });
        } else {
          setPendingSharedHtml(null);
        }
      }
    }

    // Close incompatible open popovers when modes switch (e.g. toggling Metallic or hiding Logo).
    const pop = activePopoverNow;
    if (pop?.kind === 'color') {
      if (
        ((pop.target === 'plastic' || pop.target === 'sticker-edge' || pop.target === 'plastic-edge') && merged.metallic)
        || (pop.target === 'finish' && !merged.metallic)
        || ((pop.target === 'logo' || pop.target === 'logo-film') && !merged.logo)
        || (pop.target === 'inset-stop' && (!merged.stickerInset || merged.metallic))
      ) {
        closePopover();
      }
    } else if (pop?.kind === 'face-align') {
      const hasCss = pop.target === 'stickers'
        ? (Boolean(merged.stickerCss) || liveTabActive) && !merged.stickerInset
        : Boolean(merged.plasticCss);
      if (merged.metallic || !hasCss) closePopover();
    }

    cube.setCustomTheme(merged);
    if (themeNow === 'custom') cube.toggleLogo(merged.logo);
    if (save) {
      try { localStorage.setItem(CUSTOM_THEME_KEY, JSON.stringify(merged)); } catch { /* not remembered */ }
    }
    if (themeNow === 'custom') refreshFavicon(immediateFavicon);
  };

  const applyTheme = (name: ThemeName, save = true): void => {
    if (name !== 'custom' && engine.liveTabHost.isActive()) {
      engine.liveTabHost.stop();
    }
    themeNow = name;
    setThemeSignal(name);
    if (name !== 'custom' && pendingSharedHtmlNow) {
      setPendingSharedHtml(null);
    }
    cube.setTheme(name);
    cube.toggleLogo(name === 'custom' ? customNow.logo : true);
    if (name !== 'custom' && activePopoverNow?.kind === 'face-align') {
      closePopover();
    }
    refreshFavicon(true);
    if (save) {
      try { localStorage.setItem(THEME_KEY, name); } catch { /* not remembered */ }
    }
  };

  const setMenuView = (view: MenuView, animate = true): void => {
    const dir = VIEW_ORDER[view] >= VIEW_ORDER[viewNow] ? 'forward' : 'back';
    viewNow = view;
    closePopover();
    setNavDirection(animate ? dir : null);
    setMenuViewSignal(view);
    if (view === 'colors' && !chunksPrefetched) {
      chunksPrefetched = true;
      requestAnimationFrame(() => {
        void loadCssToSvg();
        void loadStickerInset();
        for (const fn of prefetchCallbacks) fn();
      });
    }
  };

  const openCustomize = (): void => {
    if (themeNow !== 'custom') applyCustom(BUILTIN_CUSTOM_BASES[themeNow], { save: false });
    setMenuView('colors');
  };

  const openSurfaceMenu = (target: SurfaceTarget): void => {
    if (target === 'plastic' && customNow.metallic) return;
    setSurfaceTarget(target);
    if (target === 'stickers' && customNow.stickerInset) {
      void loadStickerInset();
    }
    setMenuView('surface');
  };

  const saveCustomEntry = (item: CustomTheme): string => {
    const clean = sanitizeCustom(item) ?? { ...DEFAULT_CUSTOM_THEME };
    const code = encodeCustomTheme(clean);
    if (!savedNow.some((entry) => entry.code === code)) {
      const now = nextSavedTimestamp();
      commitSavedList([
        { ...clean, code, createdAt: now, updatedAt: now, lastUsedAt: now },
        ...savedNow,
      ]);
    }
    return code;
  };

  const saveCurrent = (): string | null => {
    if (themeNow !== 'custom') return null;
    const code = encodeCustomTheme(customNow);
    if (savedNow.some((entry) => entry.code === code)) return null;
    return saveCustomEntry(customNow);
  };

  const touchSavedColor = (code: string): void => {
    const idx = savedNow.findIndex((entry) => entry.code === code);
    if (idx === -1) return;
    const now = nextSavedTimestamp();
    const updated = savedNow.map((entry, i) => (
      i === idx ? { ...entry, lastUsedAt: now } : entry
    ));
    commitSavedList(updated);
  };

  const updateSavedMeta = (
    code: string,
    patch: Partial<Pick<SavedColorMeta, 'name' | 'updatedAt' | 'lastUsedAt'>>,
  ): boolean => {
    const idx = savedNow.findIndex((entry) => entry.code === code);
    if (idx === -1) return false;
    const now = nextSavedTimestamp();
    const updated = savedNow.map((entry, i) => {
      if (i !== idx) return entry;
      const next: SavedColor = {
        ...entry,
        updatedAt: patch.updatedAt ?? now,
        lastUsedAt: patch.lastUsedAt ?? entry.lastUsedAt,
      };
      if ('name' in patch) {
        const cleanName = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : undefined;
        if (cleanName) next.name = cleanName;
        else delete next.name;
      }
      return next;
    });
    commitSavedList(updated);
    return true;
  };

  const setSavedSort = (mode: SavedSortMode): void => {
    if (mode === savedSortNow) return;
    savedSortNow = mode;
    setSavedSortSignal(mode);
    try { localStorage.setItem(SAVED_SORT_KEY, mode); } catch { /* not remembered */ }
    commitSavedList(savedNow);
  };

  const applySavedColor = (code: string): boolean => {
    const item = savedNow.find((entry) => entry.code === code);
    if (!item) return false;
    if (engine.liveTabHost.isActive()) {
      engine.liveTabHost.stop();
    }
    touchSavedColor(code);
    if (item.stickerCss && isHtmlMarkup(item.stickerCss)) {
      engine.htmlInCanvas.allowHtmlScripts(item.stickerCss);
    }
    applyCustom(item);
    applyTheme('custom');
    return true;
  };

  const deleteSavedColor = (code: string): boolean => {
    const idx = savedNow.findIndex((entry) => entry.code === code);
    if (idx === -1) return false;
    if (activePopoverNow?.kind === 'saved-menu' && activePopoverNow.code === code) {
      closePopover();
    }
    savedNow = savedNow.filter((entry) => entry.code !== code);
    setSavedColorsSignal(savedNow);
    persistSaved();
    const removedSlot = slotsNow.indexOf(code);
    if (removedSlot !== -1) {
      const fallback = BUILTIN_THEMES.find((b) => !slotsNow.includes(b)) ?? 'black';
      const next: MainSlots = [...slotsNow];
      next[removedSlot] = fallback;
      slotsNow = normalizeSlots(next, savedNow);
      setMainSlotsSignal(slotsNow);
      persistSlots();
    }
    return true;
  };

  const placeInSlot = (slotIndex: number, id: string): void => {
    const valid = isBuiltinTheme(id) || savedNow.some((item) => item.code === id);
    if (!valid) return;
    const existing = slotsNow.indexOf(id);
    if (existing === slotIndex) return;
    const next: MainSlots = [...slotsNow];
    if (existing !== -1) {
      const [moved] = next.splice(existing, 1);
      next.splice(slotIndex, 0, moved);
    } else {
      next[slotIndex] = id;
    }
    slotsNow = next;
    setMainSlotsSignal(next);
    persistSlots();
  };

  const setMainSlots = (slots: MainSlots): void => {
    slotsNow = normalizeSlots(slots, savedNow);
    setMainSlotsSignal(slotsNow);
    persistSlots();
  };

  const reorderMainSlots = (fromIndex: number, toIndex: number): void => {
    if (fromIndex === toIndex) return;
    const next: MainSlots = [...slotsNow];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    slotsNow = next;
    setMainSlotsSignal(next);
    persistSlots();
  };

  const orbSpecFor = (id: string): BuiltinTheme | CustomTheme | null => {
    if (isBuiltinTheme(id)) return id;
    return savedColors().find((item) => item.code === id) ?? null;
  };

  const labelForId = (id: string): string => {
    if (isBuiltinTheme(id)) return BUILTIN_LABELS[id];
    const item = savedColors().find((c) => c.code === id);
    if (!item) return shortCode(id);
    const kind = item.metallic ? 'Metallic' : (item.stickerCss || item.plasticCss) ? 'Pattern' : 'Custom';
    return `${kind} (${shortCode(item.code)})`;
  };

  const approveSharedHtmlScripts = (): void => {
    const pending = pendingSharedHtmlNow;
    if (!pending) return;
    setPendingSharedHtml(null);
    engine.htmlInCanvas.allowHtmlScripts(pending.html);
    try {
      localStorage.setItem(CUSTOM_THEME_KEY, JSON.stringify(customNow));
      localStorage.setItem(THEME_KEY, 'custom');
    } catch { /* storage unavailable */ }
    say('Shared sticker scripts enabled');
  };

  const dismissSharedHtmlPrompt = (): void => {
    setPendingSharedHtml(null);
  };

  const copyShareLink = (): void => {
    const spec = themeNow === 'custom' ? customNow : BUILTIN_CUSTOM_BASES[themeNow];
    const isHtml = Boolean(!spec.metallic && spec.stickerCss && isHtmlMarkup(spec.stickerCss));
    const isShader = Boolean(!spec.metallic && spec.stickerCss && isShaderMarkup(spec.stickerCss));
    void buildThemeShareUrl(spec, cube.size).then(({ url, code }) =>
      copyText(url).then((copied) => {
        const label = isHtml
          ? 'HTML sticker'
          : isShader
            ? 'Shader sticker'
            : (spec.stickerCss || spec.plasticCss ? 'pattern' : shortCode(code));
        const sizePrefix = cube.size !== '3x3' ? `${cube.size.replaceAll('x', '×')} ` : '';
        const copiedMsg = isHtml
          ? `${sizePrefix}HTML sticker link copied`
          : isShader
            ? `${sizePrefix}Shader sticker link copied`
            : `${sizePrefix ? `${sizePrefix}color` : 'Color'} link copied (${label})`;
        say(copied ? copiedMsg : `Color code: ${shortCode(code)}`);
        if (copied) {
          setShareCopied(true);
          clearTimeout(shareResetTimer);
          shareResetTimer = window.setTimeout(() => setShareCopied(false), 1600);
        }
      }),
    );
  };

  const applyIncomingSharedTheme = (decoded: CustomTheme): Promise<unknown>[] => {
    const sCss = decoded.stickerCss?.trim() ?? '';
    const pCss = decoded.plasticCss?.trim() ?? '';
    const isHtml = Boolean(!decoded.metallic && sCss && isHtmlMarkup(sCss));
    const isShader = Boolean(!decoded.metallic && sCss && isShaderMarkup(sCss));
    let persist = true;

    if (isHtml) {
      if (!isHtmlInCanvasSupported()) {
        persist = false;
        setPendingSharedHtml(null);
        say('Shared HTML sticker requires Chrome with #canvas-draw-element');
      } else {
        const summary = inspectHtmlStickerScripts(sCss);
        if (summary.hasScripts && !engine.htmlInCanvas.isHtmlScriptsAllowed(sCss)) {
          // Never auto-execute untrusted URL scripts or poison localStorage before user approval.
          persist = false;
          setPendingSharedHtml({ html: sCss, summary });
        } else {
          // Pure HTML+CSS (no scripts) or already trusted in this session: safe to run and save.
          setPendingSharedHtml(null);
          engine.htmlInCanvas.allowHtmlScripts(sCss);
        }
      }
    } else {
      setPendingSharedHtml(null);
    }

    applyCustom(decoded, { save: persist });
    applyTheme('custom', persist);

    try {
      history.replaceState(null, '', stripSharedColorFromUrl(location.href));
    } catch { /* ignore history restrictions */ }

    const needed: Promise<unknown>[] = [];
    if (!decoded.metallic) {
      if (isShader) {
        needed.push(engine.shaderHost.preload());
      } else if (isHtml && isHtmlInCanvasSupported()) {
        needed.push(engine.htmlInCanvas.preloadHtmlRuntime());
      } else if (sCss && !isHtml && !isShader) {
        if (decoded.stickerInset) {
          needed.push(
            loadStickerInset().then((mod) => (
              mod.parseLinearGradientSpec(sCss) ? null : loadCssToSvg()
            )),
          );
        } else {
          needed.push(loadCssToSvg());
        }
      }
      if (pCss) needed.push(loadCssToSvg());
    }
    return needed;
  };

  // Boot theme, async texture boot-gate, pattern listeners, and console API on settle.
  onSettled(() => {
    const holdBootFor = (tasks: Promise<unknown>[]): void => {
      if (!tasks.length) return;
      cube.setBootHold(true, 'pattern');
      let capTimer: number | undefined;
      const cap = new Promise<void>((resolve) => {
        capTimer = window.setTimeout(resolve, BOOT_GATE_CAP_MS);
      });
      void Promise.race([Promise.allSettled(tasks), cap]).then(() => {
        clearTimeout(capTimer);
        cube.setBootHold(false, 'pattern');
      });
    };

    if (sharedCustom) {
      holdBootFor(applyIncomingSharedTheme(sharedCustom));
    } else if (sharedCompressedParam) {
      const decodeTask = decodeShareableTheme(sharedCompressedParam).then(async (decoded) => {
        if (decoded) {
          const extra = applyIncomingSharedTheme(decoded);
          if (extra.length) await Promise.allSettled(extra);
        } else {
          if (customNow.stickerCss && isHtmlMarkup(customNow.stickerCss)) {
            engine.htmlInCanvas.allowHtmlScripts(customNow.stickerCss);
          }
          applyCustom(customNow, { save: false });
          applyTheme(themeNow, false);
        }
      });
      holdBootFor([decodeTask]);
    } else {
      if (customNow.stickerCss && isHtmlMarkup(customNow.stickerCss)) {
        engine.htmlInCanvas.allowHtmlScripts(customNow.stickerCss);
      }
      applyCustom(customNow, { save: false });
      applyTheme(themeNow, false);

      // Capped boot gate so initial custom pattern cubes paint already textured without flash.
      if (themeNow === 'custom' && !customNow.metallic) {
        const sCss = customNow.stickerCss?.trim() ?? '';
        const pCss = customNow.plasticCss?.trim() ?? '';
        const sIsHtml = Boolean(sCss && isHtmlMarkup(sCss));
        const sIsShader = Boolean(sCss && isShaderMarkup(sCss));
        const needed: Promise<unknown>[] = [];
        if (sIsShader) {
          needed.push(engine.shaderHost.preload());
        } else if (sIsHtml && isHtmlInCanvasSupported()) {
          needed.push(engine.htmlInCanvas.preloadHtmlRuntime());
        } else if (sCss && !sIsHtml && !sIsShader) {
          if (customNow.stickerInset) {
            needed.push(
              loadStickerInset().then((mod) => (
                mod.parseLinearGradientSpec(sCss) ? null : loadCssToSvg()
              )),
            );
          } else {
            needed.push(loadCssToSvg());
          }
        }
        if (pCss) needed.push(loadCssToSvg());
        holdBootFor(needed);
      }
    }

    const bumpPattern = (): void => {
      setPatternRevision((n) => n + 1);
      if (themeNow === 'custom') refreshFavicon(true);
    };

    const onPattern = (): void => {
      if (themeNow === 'custom') bumpPattern();
    };
    const onSizeChange = (): void => {
      if (!cube.hasLogos && viewNow === 'logo') setMenuView('colors', false);
      setPatternRevision((n) => n + 1);
      refreshFavicon(true);
    };
    const tryJoinCastFromHash = (): void => {
      const cast = parseCastUrlHash(location.hash);
      if (!cast) return;
      if (engine.story.playing) engine.story.stop();
      try {
        history.replaceState(null, '', stripCastHashFromUrl(location.href));
      } catch { /* ignore history restrictions */ }
      say('Connecting to live cast…');
      void engine.liveTabHost.joinCast(cast.roomId, cast.key).then((ok) => {
        if (ok) {
          say('Connected to live cast.');
        } else {
          const st = engine.liveTabHost.getStatus();
          say(st.error || 'Could not connect to live cast.');
          openSurfaceMenu('stickers');
        }
      });
    };

    const onHashChange = (): void => {
      if (parseCastUrlHash(location.hash)) {
        tryJoinCastFromHash();
        return;
      }
      const rawParam = readSharedThemeParam(location);
      if (!rawParam) return;
      void decodeShareableTheme(rawParam).then((decoded) => {
        if (decoded) applyIncomingSharedTheme(decoded);
      });
    };
    window.addEventListener('hashchange', onHashChange);
    tryJoinCastFromHash();
    cube.addEventListener('pattern', onPattern);
    cube.addEventListener('sizechange', onSizeChange);
    onCssToSvgLoaded(bumpPattern);
    onStickerInsetLoaded(bumpPattern);

    const disposeColorConsole = installLazyColorConsole(engine.consoleCube, {
      getSize: () => cube.size,
      getTheme: () => themeNow,
      getCustom: () => ({ ...customNow }),
      getCssResult: () => cube.renderer.customCssResult,
      getPlasticCssResult: () => cube.renderer.customPlasticCssResult,
      getImageSizes: () => cube.renderer.customImageSizes,
      getSaved: () => savedNow,
      getMainSlots: () => slotsNow,
      applyTheme,
      applyCustom,
      saveCurrent,
      saveCustom: saveCustomEntry,
      touchSaved: touchSavedColor,
      removeSaved: deleteSavedColor,
      placeInSlot,
      setMainSlots,
      reorderMainSlots,
      setMenuView,
      copyText,
    });

    const unsubLiveTab = engine.liveTabHost.onStatusChange((st) => {
      if (st.active) {
        if (themeNow !== 'custom') {
          applyCustom(BUILTIN_CUSTOM_BASES[themeNow], { save: false, immediateFavicon: false });
          applyTheme('custom', false);
        }
        if (customNow.metallic || customNow.stickerInset) {
          applyCustom({ metallic: false, stickerInset: false }, { save: false, immediateFavicon: false });
        }
      } else {
        if (
          activePopoverNow?.kind === 'cast'
          || (
            activePopoverNow?.kind === 'face-align'
            && activePopoverNow.target === 'stickers'
            && (!customNow.stickerCss || customNow.stickerInset)
          )
        ) {
          closePopover();
        }
        if (
          !customNow.stickerCss
          && (customNow.stickerAlign || customNow.stickerFaceRot || customNow.stickerEdge === 'folded')
        ) {
          applyCustom(
            {
              stickerAlign: false,
              stickerFaceRot: null,
              stickerEdge: customNow.stickerEdge === 'folded' ? null : customNow.stickerEdge,
            },
            { save: false, immediateFavicon: false },
          );
        }
      }
    });

    return () => {
      clearTimeout(faviconTimer);
      clearTimeout(shareResetTimer);
      unsubLiveTab();
      disposeColorConsole();
      window.removeEventListener('hashchange', onHashChange);
      cube.removeEventListener('pattern', onPattern);
      cube.removeEventListener('sizechange', onSizeChange);
    };
  });

  return {
    theme,
    custom,
    savedColors,
    savedSort,
    mainSlots,
    menuView,
    navDirection,
    surfaceTarget,
    activePopover,
    patternRevision,
    shareCopied,
    lastLogoFilmRgb,
    pendingSharedHtml,
    setLastLogoFilmRgb,
    getCustomSnapshot: () => ({ ...customNow }),
    applyTheme,
    applyCustom,
    approveSharedHtmlScripts,
    dismissSharedHtmlPrompt,
    setMenuView,
    openCustomize,
    openSurfaceMenu,
    openPopover,
    closePopover,
    saveCurrent,
    saveCustomEntry,
    applySavedColor,
    touchSavedColor,
    updateSavedMeta,
    setSavedSort,
    deleteSavedColor,
    placeInSlot,
    setMainSlots,
    reorderMainSlots,
    orbSpecFor,
    labelForId,
    refreshFavicon,
    copyShareLink,
    prefetchCallbacks,
  };
}
