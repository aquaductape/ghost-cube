// Surface customization sub-menu (Stickers / Body): Color picker trigger,
// Inset toggle + lazy Solid InsetGradientForm, Align faces trigger, and CSS/SVG/color paste bar.

import { For, Loading, Show, createEffect, createMemo, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { hexAlpha, parseColorInput, stripHexAlpha } from '../textures/color';
import {
  getCssToSvg,
  isCssBackgroundInput,
  isHtmlMarkup,
  isSvgMarkup,
  loadCssToSvg,
  normalizeCssBackground,
} from '../textures/css-svg-loader';
import {
  HTML_STICKER_VIEWPORT_MAX,
  HTML_STICKER_VIEWPORT_MIN,
  parseHtmlStickerSettings,
  stripHtmlStickerMeta,
  upsertHtmlStickerMeta,
} from '../textures/html-sticker-meta';
import type { HtmlStickerScheme, HtmlStickerSettings } from '../textures/html-sticker-meta';
import {
  SHADER_GRAVITY_TILT_DEFAULT,
  SHADER_GRAVITY_TILT_MAX,
  SHADER_GRAVITY_TILT_MIN,
  SHADER_RESOLUTION_PRESETS,
  isShaderMarkup,
  parseShaderStickerSettings,
  upsertShaderStickerSettings,
} from '../textures/shader-sticker';
import type { ShaderStickerSettings } from '../textures/shader-sticker';
import type { ShaderRunnerStatus } from '../textures/shader-runner';
import { isHtmlInCanvasSupported } from '../textures/html-in-canvas-loader';
import { isAndroidMobileBrowser, isLiveTabCaptureSupported, parseLiveWebsiteUrl } from '../live-tab/live-tab-loader';
import { STICKER_TEX_SIZE } from '../renderer';
import type { CustomTheme } from '../renderer';
import { AppContext } from '../state/app-context';
import {
  setStickerInteractMode,
  showLiveTabButtons,
  stickerInteractMode,
} from '../state/app-settings';
import type { StickerInteractMode } from '../state/app-settings';
import { isMobileViewport } from '../state/picker-prefs';
import { getStickerInset, loadStickerInset } from '../textures/sticker-inset-loader';
import type { StickerInsetModule } from '../textures/sticker-inset-loader';
import { ColorDot } from '../ui/ColorDot';
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, CloseIcon, ExternalLinkIcon, ScreenShareIcon, ShareIcon } from '../ui/icons';
import { BTN_BASE, BTN_COLOR_PICK, BTN_ICON, BTN_PILL, BTN_PRESSED, ariaBool } from '../ui/styles';

import { LazyInsetGradientForm } from './editors/lazy-editors';
import { LiveSourceDialog } from './LiveSourceDialog';
import type { LiveSourceDialogRequest } from './LiveSourceDialog';

const BTN_LIVE_SM = `${BTN_BASE} ${BTN_PRESSED} inline-flex items-center justify-center h-[30px] max-sm:h-[34px] px-[8px] max-sm:px-[11px] text-[0.76rem] max-sm:text-[0.84rem] font-[550] whitespace-nowrap flex-none`;
const BTN_LIVE_MD = `${BTN_BASE} ${BTN_PRESSED} inline-flex items-center justify-center h-[34px] px-[9px] max-sm:px-[8px] text-[0.78rem] max-sm:text-[0.78rem] font-[550] whitespace-nowrap flex-none`;
const BTN_LIVE_COLOR_SM =
  'color-pick inline-flex items-center gap-[6px] h-[30px] max-sm:h-[34px] pl-[6px] pr-[8px] max-sm:pl-[7px] max-sm:pr-[10px] border border-line rounded-[8px] bg-surface text-ink text-[0.76rem] max-sm:text-[0.84rem] font-[550] whitespace-nowrap flex-none cursor-pointer transition-[border-color,box-shadow,opacity] duration-150 hover:enabled:border-line-strong aria-[expanded=true]:border-ink aria-[expanded=true]:shadow-[0_0_0_1px_var(--ink)] disabled:opacity-[0.38] disabled:pointer-events-none disabled:cursor-default focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2';

const STICKER_INTERACT_OPTIONS: readonly {
  readonly mode: StickerInteractMode;
  readonly label: string;
  readonly title: string;
}[] = [
  {
    mode: 'sticker',
    label: 'Sticker',
    title: 'Touching or clicking stickers interacts with the sticker (seams & background move the cube)',
  },
  {
    mode: 'cube',
    label: 'Cube',
    title: 'Ignore sticker interaction so dragging on stickers twists and orbits the cube',
  },
  {
    mode: 'both',
    label: 'Both',
    title: 'Send interactions to both the sticker and the cube at the same time',
  },
];

export const SurfaceMenu: VoidComponent = () => {
  const { engine, cube, theme } = useContext(AppContext);
  let colorBtnEl: HTMLButtonElement | undefined;
  let edgeColorBtnEl: HTMLButtonElement | undefined;
  let alignBtnEl: HTMLButtonElement | undefined;
  let castBtnEl: HTMLButtonElement | undefined;
  let pasteEl: HTMLTextAreaElement | undefined;

  const liveSupported = isLiveTabCaptureSupported();
  const androidMobile = isAndroidMobileBrowser();
  const [liveStatus, setLiveStatus] = createSignal(engine.liveTabHost.getStatus());
  const [liveBridge, setLiveBridge] = createSignal(engine.liveTabHost.bridge.getState());
  const [pendingWebsiteUrl, setPendingWebsiteUrl] = createSignal<{ url: string; host: string } | null>(null);
  const [sourceDialog, setSourceDialog] = createSignal<LiveSourceDialogRequest | null>(null);
  const [startingSource, setStartingSource] = createSignal<'remote' | 'capture' | null>(null);
  const [mobileLiveExpanded, setMobileLiveExpanded] = createSignal(false);
  const bridgeProbeTimers: number[] = [];
  const liveAvailable = createMemo(() => liveSupported || liveStatus().remoteAvailable || liveStatus().active);
  const canChooseLiveSource = createMemo(() => liveSupported && liveStatus().remoteAvailable);
  const isAndroidBridge = createMemo(() => liveStatus().remoteBackend === 'android-webview');

  const isStickers = createMemo(() => theme.surfaceTarget() === 'stickers');
  const title = createMemo(() => (isStickers() ? (theme.custom.metallic ? 'Finish' : 'Stickers') : 'Body'));
  const surfaceHex = createMemo(() => (isStickers() ? theme.custom.stickers : theme.custom.plastic));
  const activeCss = createMemo(() => (
    !theme.custom.metallic
      ? ((isStickers() ? theme.custom.stickerCss : theme.custom.plasticCss)?.trim() || null)
      : null
  ));
  const liveActive = createMemo(() => isStickers() && !theme.custom.metallic && liveStatus().active);
  const mobileLiveCompact = createMemo(() => isMobileViewport() && liveActive() && !mobileLiveExpanded());
  const isRemoteLive = createMemo(() => liveActive() && liveStatus().transport === 'remote');
  const isCastLive = createMemo(() => liveActive() && liveStatus().transport === 'cast');
  const isRemoteOrCastLive = createMemo(() => isRemoteLive() || isCastLive());
  const isCastOpen = createMemo(() => theme.activePopover()?.kind === 'cast');
  const showInsetToggle = createMemo(() => isStickers() && !theme.custom.metallic);
  const insetOn = createMemo(() => showInsetToggle() && !liveActive() && Boolean(theme.custom.stickerInset));

  const parsedInsetGrad = createMemo(() => {
    void theme.patternRevision();
    const css = activeCss();
    if (!insetOn() || !css) return null;
    const mod = getStickerInset();
    if (!mod) return null;
    return mod.parseLinearGradientSpec(css);
  });

  const hideAlign = createMemo(() => (!activeCss() && !liveActive()) || insetOn());

  const activeHtmlSettings = createMemo<HtmlStickerSettings | null>(() => {
    if (!isStickers() || liveActive()) return null;
    const css = activeCss();
    if (!css || !isHtmlMarkup(css)) return null;
    return parseHtmlStickerSettings(css);
  });

  const activeShaderSettings = createMemo<ShaderStickerSettings | null>(() => {
    if (!isStickers() || liveActive()) return null;
    const css = activeCss();
    if (!css || !isShaderMarkup(css)) return null;
    return parseShaderStickerSettings(css);
  });

  const startLiveTab = async (): Promise<void> => {
    setInvalidInput(false);
    setStartingSource(liveSupported ? 'capture' : 'remote');
    try {
      const ok = await engine.liveTabHost.start();
      if (ok) {
        setPendingWebsiteUrl(null);
        if (pasteEl && document.activeElement === pasteEl) pasteEl.blur();
        cube.say('Live tab active.');
      }
    } finally {
      setStartingSource(null);
    }
  };

  const startRemoteTab = async (site?: { readonly url: string; readonly host: string } | null): Promise<void> => {
    setInvalidInput(false);
    setStartingSource('remote');
    try {
      const ok = await engine.liveTabHost.startRemote(site?.url);
      if (ok) {
        setPendingWebsiteUrl(null);
        if (site) {
          setLocalDraft('');
          if (pasteEl) {
            pasteEl.value = '';
            if (document.activeElement === pasteEl) pasteEl.blur();
          }
          cube.say(`Remote browser: ${site.host}`);
        } else {
          if (pasteEl && document.activeElement === pasteEl) pasteEl.blur();
          cube.say('Remote browser active.');
        }
      }
    } finally {
      setStartingSource(null);
    }
  };

  const openWebsiteTab = async (
    site: { readonly url: string; readonly host: string },
    opts?: { forceCapture?: boolean },
  ): Promise<void> => {
    setInvalidInput(false);
    if (opts?.forceCapture && liveStatus().transport === 'remote') {
      engine.liveTabHost.stop();
    }
    setStartingSource(opts?.forceCapture || (liveSupported && !isRemoteLive()) ? 'capture' : 'remote');
    try {
      const ok = await engine.liveTabHost.startFromUrl(site.url);
      if (ok) {
        setPendingWebsiteUrl(null);
        setLocalDraft('');
        if (pasteEl) {
          pasteEl.value = '';
          if (document.activeElement === pasteEl) pasteEl.blur();
        }
        cube.say(`Live tab: ${site.host}`);
      }
    } finally {
      setStartingSource(null);
    }
  };

  const requestStartLiveTab = (): void => {
    if (canChooseLiveSource()) {
      setSourceDialog({ site: null });
      return;
    }
    void startLiveTab();
  };

  const requestOpenWebsiteTab = (site: { url: string; host: string }): void => {
    if (!liveActive() && canChooseLiveSource()) {
      setSourceDialog({ site });
      return;
    }
    void openWebsiteTab(site);
  };

  const handleSelectLiveSource = (
    source: 'remote' | 'capture',
    site: { readonly url: string; readonly host: string } | null,
  ): void => {
    setSourceDialog(null);
    if (source === 'remote') {
      void startRemoteTab(site);
      return;
    }
    if (site) {
      void openWebsiteTab(site, { forceCapture: true });
      return;
    }
    void startLiveTab();
  };

  const clearBridgeProbeTimers = (): void => {
    while (bridgeProbeTimers.length) {
      clearTimeout(bridgeProbeTimers.pop());
    }
  };

  const launchAndroidBridge = (action: 'start' | 'signin', initialUrl?: string): void => {
    const query = initialUrl ? `?url=${encodeURIComponent(initialUrl)}` : '';
    const fallback = encodeURIComponent(location.href);
    window.location.href = `intent://${action}${query}#Intent;scheme=ghostcube-bridge;package=com.ghostcube.bridge;S.browser_fallback_url=${fallback};end`;
    if (action === 'start') {
      clearBridgeProbeTimers();
      for (const delay of [500, 1200, 2400]) {
        bridgeProbeTimers.push(window.setTimeout(() => {
          void engine.liveTabHost.refreshRemoteAvailability();
        }, delay));
      }
    }
  };

  const [shaderStatus, setShaderStatus] = createSignal<ShaderRunnerStatus | null>(
    engine.shaderHost.getStatus(),
  );
  const shaderError = createMemo(() => {
    if (!activeShaderSettings()) return null;
    const st = shaderStatus();
    if (!st || st.ok) return null;
    return st.errors.map((e) => `[${e.pass}] ${e.message}`).join('\n') || 'Shader failed to compile';
  });

  const updateHtmlSettings = (patch: Partial<HtmlStickerSettings>): void => {
    const prev = activeCss();
    if (!prev || !isHtmlMarkup(prev)) return;
    const next = upsertHtmlStickerMeta(prev, patch);
    if (next === prev) return;
    preservedRawCode = null;
    engine.htmlInCanvas.inheritScriptTrust(prev, next);
    if (theme.theme() !== 'custom') theme.applyTheme('custom');
    theme.applyCustom({ stickerCss: next }, { immediateFavicon: false });
  };

  const updateShaderSettings = (patch: Partial<ShaderStickerSettings>): void => {
    const prev = activeCss();
    if (!prev || !isShaderMarkup(prev)) return;
    const next = upsertShaderStickerSettings(prev, patch);
    if (next === prev) return;
    preservedRawCode = null;
    if (theme.theme() !== 'custom') theme.applyTheme('custom');
    theme.applyCustom({ stickerCss: next }, { immediateFavicon: false });
  };

  const cycleHtmlScheme = (cur: HtmlStickerScheme): HtmlStickerScheme => (
    cur === 'light' ? 'dark' : cur === 'dark' ? 'auto' : 'light'
  );

  const [pasteFocused, setPasteFocused] = createSignal(false);
  const syncedCssText = createMemo(() => {
    void theme.surfaceTarget();
    const css = activeCss();
    return css ? css.replace(/\s+/g, ' ').trim() : '';
  });
  const [localDraft, setLocalDraft] = createSignal('');
  const pasteDraft = createMemo(() => (
    pasteFocused()
      ? localDraft()
      : ((isStickers() ? pendingWebsiteUrl()?.url : null) ?? syncedCssText())
  ));
  const activeWebsiteUrl = createMemo(() => (
    isStickers() ? (pendingWebsiteUrl() ?? parseLiveWebsiteUrl(pasteDraft())) : null
  ));
  const [invalidInput, setInvalidInput] = createSignal(() => {
    void syncedCssText();
    void pasteFocused();
    return false;
  });

  let codeTimer: number | undefined;
  let applySeq = 0;
  let insetToggleSeq = 0;
  // Preserve multi-line HTML (especially <script> newlines / comments) and GLSL
  // (#define / `//` comments / `// @pass` directives) while the single-line input
  // displays a collapsed preview.
  let preservedRawCode: { compact: string; raw: string } | null = null;

  const resolvePreservedCode = (val: string): string => {
    if (preservedRawCode && val === preservedRawCode.compact) return preservedRawCode.raw;
    const current = activeCss();
    if (
      current
      && (isHtmlMarkup(current) || isShaderMarkup(current))
      && current.replace(/\s+/g, ' ').trim() === val.trim()
    ) {
      return current;
    }
    return val;
  };

  // Trigger lazy inset chunk load if inset is active with CSS before the module has loaded.
  createEffect(
    () => ({ on: insetOn(), css: activeCss() }),
    ({ on, css }) => {
      if (on && css && !getStickerInset()) void loadStickerInset();
    },
  );

  // Warm the lazy live-tab runtime (extension bridge + Android loopback / LAN remote-browser discovery)
  // once the user enables Live tab buttons or enters an active/URL live-tab flow.
  createEffect(
    () => ({
      stickers: isStickers(),
      wantLive: showLiveTabButtons() || liveActive() || Boolean(activeWebsiteUrl()),
    }),
    ({ stickers, wantLive }) => {
      if (stickers && wantLive) {
        void engine.liveTabHost.preload().then(() => {
          void engine.liveTabHost.refreshRemoteAvailability();
        });
      }
    },
  );

  createEffect(
    () => liveActive(),
    (active) => {
      if (!active) {
        setMobileLiveExpanded(false);
      }
    },
  );

  onSettled(() => {
    setShaderStatus(engine.shaderHost.getStatus());
    setLiveStatus(engine.liveTabHost.getStatus());
    setLiveBridge(engine.liveTabHost.bridge.getState());
    if (engine.liveTabHost.bridge.getState().connected) {
      engine.liveTabHost.bridge.refreshTabs();
    }
    const unsubShader = engine.shaderHost.onStatusChange((st) => setShaderStatus(st));
    const unsubLive = engine.liveTabHost.onStatusChange((st) => setLiveStatus(st));
    const unsubBridge = engine.liveTabHost.bridge.onStateChange((st) => setLiveBridge(st));
    return () => {
      clearTimeout(codeTimer);
      clearBridgeProbeTimers();
      unsubShader();
      unsubLive();
      unsubBridge();
    };
  });

  const applySurfaceCode = (raw: string, { commit = false } = {}): void => {
    const seq = ++applySeq;
    const trimmed = raw.trim();
    setInvalidInput(false);
    const stickersMode = isStickers();
    const stopLiveIfNeeded = (): void => {
      if (stickersMode && engine.liveTabHost.isActive()) engine.liveTabHost.stop();
    };

    if (!trimmed) {
      setPendingWebsiteUrl(null);
      stopLiveIfNeeded();
      const cur = theme.getCustomSnapshot();
      const hadCss = stickersMode ? Boolean(cur.stickerCss) : Boolean(cur.plasticCss);
      if (hadCss) {
        if (theme.theme() !== 'custom') theme.applyTheme('custom');
        theme.applyCustom(
          stickersMode
            ? { stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }
            : { plasticCss: null, plasticAlign: false, plasticFaceRot: null },
          { immediateFavicon: commit },
        );
      }
      return;
    }

    if (stickersMode && isHtmlMarkup(trimmed)) {
      if (!isHtmlInCanvasSupported()) {
        if (commit) setInvalidInput(true);
        return;
      }
      setPendingWebsiteUrl(null);
      stopLiveIfNeeded();
      engine.htmlInCanvas.allowHtmlScripts(trimmed);
      if (theme.theme() !== 'custom') theme.applyTheme('custom');
      theme.applyCustom(
        { stickers: '#f5f6f8', stickerCss: trimmed, stickerInset: false, metallic: false },
        { immediateFavicon: commit },
      );
      return;
    }

    if (stickersMode && isShaderMarkup(trimmed)) {
      setPendingWebsiteUrl(null);
      stopLiveIfNeeded();
      if (theme.theme() !== 'custom') theme.applyTheme('custom');
      theme.applyCustom(
        { stickers: '#16181f', stickerCss: trimmed, stickerInset: false, metallic: false },
        { immediateFavicon: commit },
      );
      return;
    }

    if (stickersMode) {
      const site = parseLiveWebsiteUrl(trimmed);
      if (site) {
        setPendingWebsiteUrl(site);
        return;
      }
    }
    setPendingWebsiteUrl(null);

    if (isSvgMarkup(trimmed) || isCssBackgroundInput(trimmed)) {
      const rawSvg = isSvgMarkup(trimmed);
      const normalized = rawSvg ? trimmed : normalizeCssBackground(trimmed);
      if (stickersMode && theme.custom.stickerInset && !rawSvg) {
        const insetMod = getStickerInset();
        if (!insetMod) {
          void loadStickerInset().then(() => {
            if (seq === applySeq && (pasteEl?.value.trim() ?? '') === trimmed) {
              applySurfaceCode(trimmed, { commit });
            }
          });
          return;
        }
        const insetSpec = insetMod.parseLinearGradientSpec(normalized);
        if (insetSpec) {
          if (theme.theme() !== 'custom') theme.applyTheme('custom');
          theme.applyCustom({ stickers: insetSpec.stops[0].color, stickerCss: normalized, metallic: false }, { immediateFavicon: commit });
          return;
        }
      }
      const compile = getCssToSvg();
      if (!compile) {
        void loadCssToSvg().then(() => {
          if (seq === applySeq && (pasteEl?.value.trim() ?? '') === trimmed) {
            applySurfaceCode(trimmed, { commit });
          }
        });
        return;
      }
      const res = compile(normalized, {
        width: STICKER_TEX_SIZE,
        height: STICKER_TEX_SIZE,
        idPrefix: stickersMode ? 'cube-css' : 'cube-body-css',
        imageSizes: engine.cube.renderer.customImageSizes,
      });
      let svgParseError = false;
      if (rawSvg) {
        const parsed = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
        svgParseError = Boolean(parsed.documentElement.querySelector('parsererror'));
      }
      if (!svgParseError && res.layers.length > 0) {
        stopLiveIfNeeded();
        if (theme.theme() !== 'custom') theme.applyTheme('custom');
        if (stickersMode) {
          const insetSpec = theme.custom.stickerInset ? getStickerInset()?.parseLinearGradientSpec(normalized) ?? null : null;
          const stickers = insetSpec
            ? insetSpec.stops[0].color
            : (res.opaque && res.representativeColor
              ? res.representativeColor
              : (res.representativeColor ? `${stripHexAlpha(res.representativeColor)}80` : '#00000000'));
          theme.applyCustom({ stickers, stickerCss: normalized, metallic: false }, { immediateFavicon: commit });
        } else {
          const patch: Partial<CustomTheme> = { plasticCss: normalized, metallic: false };
          if (res.opaque && res.representativeColor) patch.plastic = res.representativeColor;
          theme.applyCustom(patch, { immediateFavicon: commit });
        }
        return;
      }
      if (!svgParseError && res.backgroundColor) {
        const bgHex = parseColorInput(res.backgroundColor);
        if (bgHex) {
          stopLiveIfNeeded();
          if (theme.theme() !== 'custom') theme.applyTheme('custom');
          theme.applyCustom(
            stickersMode
              ? { stickers: bgHex, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }
              : { plastic: bgHex, plasticCss: null, plasticAlign: false, plasticFaceRot: null },
            { immediateFavicon: commit },
          );
          return;
        }
      }
    }

    const solidHex = parseColorInput(trimmed);
    if (solidHex) {
      stopLiveIfNeeded();
      if (theme.theme() !== 'custom') theme.applyTheme('custom');
      theme.applyCustom(
        stickersMode
          ? { stickers: solidHex, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }
          : { plastic: solidHex, plasticCss: null, plasticAlign: false, plasticFaceRot: null },
        { immediateFavicon: commit },
      );
      return;
    }

    if (commit) setInvalidInput(true);
  };

  const handleInsetToggle = (): void => {
    if (!isStickers() || theme.custom.metallic) return;
    if (theme.theme() !== 'custom') theme.applyTheme('custom');
    const seq = ++insetToggleSeq;
    if (theme.custom.stickerInset) {
      theme.applyCustom({ stickerInset: false });
      return;
    }
    setInvalidInput(false);
    const applyInsetOn = (insetMod: StickerInsetModule): void => {
      const cur = theme.getCustomSnapshot();
      if (seq !== insetToggleSeq || !isStickers() || cur.metallic) return;
      const existing = cur.stickerCss?.trim() ?? '';
      if (existing) {
        const parsed = insetMod.parseLinearGradientSpec(existing);
        if (parsed) {
          theme.applyCustom({ stickers: parsed.stops[0].color, stickerInset: true, stickerAlign: false, metallic: false });
        } else {
          theme.applyCustom({ stickerInset: true, stickerAlign: false, metallic: false });
        }
        return;
      }
      const spec = insetMod.defaultInsetSpec(cur.stickers, cur.plastic);
      const css = insetMod.formatLinearGradientCss(spec);
      theme.applyCustom({ stickers: spec.stops[0].color, stickerCss: css, stickerInset: true, stickerAlign: false, metallic: false });
    };
    const insetMod = getStickerInset();
    if (insetMod) {
      applyInsetOn(insetMod);
      return;
    }
    void loadStickerInset().then((mod) => applyInsetOn(mod));
  };

  const currentEdge = createMemo(() => (
    (isStickers() ? theme.custom.stickerEdge : theme.custom.plasticEdge) ?? null
  ));
  const edgeMode = createMemo<'auto' | 'folded' | 'color'>(() => (
    currentEdge() === 'folded' ? 'folded' : currentEdge() ? 'color' : 'auto'
  ));
  const effectiveEdgeColor = createMemo(() => {
    const e = currentEdge();
    return e && e !== 'folded' ? e : surfaceHex();
  });

  const isColorOpen = createMemo(() => {
    const pop = theme.activePopover();
    return pop?.kind === 'color' && pop.target === theme.surfaceTarget();
  });

  const isEdgeColorOpen = createMemo(() => {
    const pop = theme.activePopover();
    const expected = isStickers() ? 'sticker-edge' : 'plastic-edge';
    return pop?.kind === 'color' && pop.target === expected;
  });

  const isAlignOpen = createMemo(() => {
    const pop = theme.activePopover();
    return pop?.kind === 'face-align' && pop.target === theme.surfaceTarget();
  });

  const tagInfo = createMemo<{ text: string; invalid: boolean } | null>(() => {
    if (invalidInput()) return { text: 'Invalid', invalid: true };
    if (activeWebsiteUrl()) return { text: 'URL', invalid: false };
    if (liveActive()) return { text: liveStatus().state === 'paused' ? 'PAUSED' : 'LIVE', invalid: false };
    if (shaderError()) return { text: 'GLSL err', invalid: true };
    const css = activeCss();
    if (css) {
      const text = isShaderMarkup(css)
        ? 'GLSL'
        : isSvgMarkup(stripHtmlStickerMeta(css))
          ? 'SVG'
          : isHtmlMarkup(css)
            ? 'HTML'
            : 'CSS';
      return { text, invalid: false };
    }
    if (pasteDraft().trim()) return { text: surfaceHex(), invalid: false };
    return null;
  });

  const showClear = createMemo(() => Boolean(activeCss() || liveActive() || pendingWebsiteUrl() || pasteDraft().trim() || invalidInput()));

  return (
    <div
      class={[
        'menu-view menu-surface flex flex-col flex-nowrap items-stretch gap-[8px] max-sm:w-auto min-w-0 max-w-full',
        liveActive()
          ? 'w-[min(980px,calc(100vw-54px))]'
          : 'w-[min(450px,calc(100vw-54px))]',
      ]}
    >
      <div class="flex items-center gap-[8px] min-w-0 max-sm:flex-wrap max-sm:gap-y-[6px]">
        <button
          id="surface-back"
          type="button"
          class={BTN_ICON}
          aria-label="Back to color editor"
          title="Back (Esc)"
          onClick={() => theme.setMenuView('colors')}
        >
          <ChevronLeftIcon />
        </button>

        <Show
          when={!mobileLiveCompact()}
          fallback={
            <span
              class="inline-flex items-center gap-[5px] text-[0.8rem] font-medium text-ink flex-1 min-w-0"
              title={isRemoteOrCastLive() ? (liveStatus().label || liveStatus().remoteUrl || (isCastLive() ? 'Live cast' : 'Remote tab')) : (liveBridge().boundTab?.title || liveStatus().label || 'Live tab')}
            >
              <span
                class={[
                  'w-[6px] h-[6px] rounded-full flex-none',
                  liveStatus().state === 'paused' ? 'bg-amber-400' : 'bg-emerald-400',
                ]}
              />
              <span class="truncate">
                {isRemoteOrCastLive() ? (liveStatus().label || (isCastLive() ? 'Live cast' : 'Remote tab')) : (liveBridge().boundTab?.title || liveStatus().label || 'Live tab')}
              </span>
            </span>
          }
        >
          <span
            id="surface-title"
            class={[
              'text-[0.86rem] font-semibold text-ink pl-[2px] whitespace-nowrap',
              liveActive() ? 'max-sm:mr-auto' : 'mr-auto',
            ]}
          >
            {title()}
          </span>
        </Show>

        <Show when={liveActive()}>
          <span class="hidden sm:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />
          <div
            id="surface-live-tab-status"
            class={[
              'flex items-center gap-[5px] flex-1 min-w-0 max-sm:order-last max-sm:basis-full',
              mobileLiveCompact()
                ? 'max-sm:flex-nowrap max-sm:gap-[4px] max-sm:overflow-x-auto max-sm:[scrollbar-width:none] max-sm:[&::-webkit-scrollbar]:hidden'
                : 'max-sm:flex-wrap',
            ]}
          >
            <Show when={!mobileLiveCompact()}>
              <span
                class="inline-flex items-center gap-[5px] text-[0.76rem] font-medium text-ink mr-auto min-w-0"
                title={isRemoteOrCastLive() ? (liveStatus().label || liveStatus().remoteUrl || (isCastLive() ? 'Live cast' : 'Remote tab')) : (liveBridge().boundTab?.title || liveStatus().label || 'Live tab')}
              >
                <span
                  class={[
                    'w-[6px] h-[6px] rounded-full flex-none',
                    liveStatus().state === 'paused' ? 'bg-amber-400' : 'bg-emerald-400',
                  ]}
                />
                <span class="truncate">
                  {isRemoteOrCastLive() ? (liveStatus().label || (isCastLive() ? 'Live cast' : 'Remote tab')) : (liveBridge().boundTab?.title || liveStatus().label || 'Live tab')}
                </span>
                <Show when={liveStatus().width > 0 && liveStatus().height > 0}>
                  <span class="text-muted font-mono text-[0.7rem] flex-none">
                    {liveStatus().width}×{liveStatus().height}
                  </span>
                </Show>
              </span>
            </Show>
            <div
              class={[
                'inline-flex items-center gap-[5px] flex-none',
                mobileLiveCompact() ? 'max-sm:w-full max-sm:gap-[4px]' : 'max-sm:ml-auto',
              ]}
            >
              <Show
                when={isRemoteOrCastLive()}
                fallback={
                  <>
                    <button
                      type="button"
                      id="surface-live-tab-switch"
                      class={BTN_LIVE_MD}
                      title={
                        canChooseLiveSource()
                          ? 'Choose live source (Remote browser or Browser tab)'
                          : 'Pick a different browser tab, window, or screen'
                      }
                      onClick={() => requestStartLiveTab()}
                    >
                      Switch
                    </button>
                    <button
                      ref={(el) => { castBtnEl = el; }}
                      type="button"
                      id="surface-live-tab-cast"
                      data-popover-trigger="true"
                      aria-haspopup="dialog"
                      aria-expanded={ariaBool(isCastOpen())}
                      aria-pressed={ariaBool(liveStatus().castState !== 'idle')}
                      title="Cast this live tab to Mobile Chrome via 1-way QR (P2P WebRTC)"
                      class={[
                        BTN_LIVE_MD,
                        'gap-[4px]',
                        liveStatus().castState === 'connected'
                          ? '!border-emerald-400/70'
                          : '',
                      ]}
                      onClick={() => {
                        if (!castBtnEl) return;
                        if (isCastOpen()) {
                          theme.closePopover();
                          return;
                        }
                        theme.openPopover({ kind: 'cast', anchor: castBtnEl });
                      }}
                    >
                      <Show when={liveStatus().castState === 'connected'}>
                        <span class="w-[6px] h-[6px] rounded-full bg-emerald-400 flex-none" />
                      </Show>
                      <span>Cast</span>
                    </button>
                  </>
                }
              >
                <Show when={isRemoteLive() || liveStatus().castCanInput}>
                  <button
                    type="button"
                    id="surface-live-remote-back"
                    class={BTN_LIVE_MD}
                    aria-label="Go back in remote tab"
                    title="Back"
                    onClick={() => engine.liveTabHost.navigateRemote('back')}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    id="surface-live-remote-reload"
                    class={BTN_LIVE_MD}
                    aria-label="Reload remote tab"
                    title="Reload"
                    onClick={() => engine.liveTabHost.navigateRemote('reload')}
                  >
                    ↻
                  </button>
                  <Show when={isRemoteLive() && liveSupported && !isAndroidBridge()}>
                    <button
                      type="button"
                      id="surface-live-tab-switch"
                      class={BTN_LIVE_MD}
                      title="Switch live source (Remote browser or Browser tab)"
                      onClick={() => requestStartLiveTab()}
                    >
                      Switch
                    </button>
                  </Show>
                  <Show when={isRemoteLive() && isAndroidBridge()}>
                    <button
                      type="button"
                      id="surface-live-android-signin"
                      class={BTN_LIVE_MD}
                      title="Open the bridge WebView full-screen to sign into sites (cookies persist)"
                      onClick={() => launchAndroidBridge('signin')}
                    >
                      Sign in
                    </button>
                    <Show when={liveStatus().remoteCastHost}>
                      <button
                        ref={(el) => { castBtnEl = el; }}
                        type="button"
                        id="surface-live-tab-cast"
                        data-popover-trigger="true"
                        aria-haspopup="dialog"
                        aria-expanded={ariaBool(isCastOpen())}
                        aria-pressed={ariaBool(liveStatus().castState !== 'idle')}
                        title="Cast Android Bridge to iOS Safari or another device via 1-way QR (P2P WebRTC)"
                        class={[
                          BTN_LIVE_MD,
                          'gap-[4px]',
                          liveStatus().castState === 'connected'
                            ? '!border-emerald-400/70'
                            : '',
                        ]}
                        onClick={() => {
                          if (!castBtnEl) return;
                          if (isCastOpen()) {
                            theme.closePopover();
                            return;
                          }
                          theme.openPopover({ kind: 'cast', anchor: castBtnEl });
                        }}
                      >
                        <Show when={liveStatus().castState === 'connected'}>
                          <span class="w-[6px] h-[6px] rounded-full bg-emerald-400 flex-none" />
                        </Show>
                        <span>Cast</span>
                      </button>
                    </Show>
                  </Show>
                </Show>
              </Show>
              <button
                type="button"
                id="surface-live-tab-pause"
                class={BTN_LIVE_MD}
                aria-pressed={ariaBool(liveStatus().state === 'paused')}
                title={liveStatus().state === 'paused' ? 'Resume live capture' : 'Freeze current frame'}
                onClick={() => engine.liveTabHost.togglePause()}
              >
                {liveStatus().state === 'paused' ? 'Resume' : 'Freeze'}
              </button>
              <button
                type="button"
                id="surface-live-tab-stop"
                class={[BTN_LIVE_MD, 'hover:!text-danger hover:!border-danger-line']}
                title="Stop live tab capture"
                onClick={() => {
                  engine.liveTabHost.stop();
                  cube.say('Live tab stopped.');
                }}
              >
                Stop
              </button>
            </div>
          </div>
          <span class="hidden sm:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />
        </Show>

        <Show when={!mobileLiveCompact()}>
          <button
            ref={(el) => { colorBtnEl = el; }}
            type="button"
            id="surface-color-btn"
            data-popover-trigger="true"
            aria-haspopup="dialog"
            aria-expanded={ariaBool(isColorOpen())}
            title={`Choose ${title().toLowerCase()} color`}
            class={BTN_COLOR_PICK}
            onClick={() => {
              if (!colorBtnEl) return;
              if (isColorOpen()) {
                theme.closePopover();
                return;
              }
              const target = theme.surfaceTarget();
              const hex = surfaceHex();
              theme.openPopover({
                kind: 'color',
                target,
                anchor: colorBtnEl,
                label: title(),
                hex: stripHexAlpha(hex),
                alpha: target === 'stickers' ? !theme.custom.metallic : true,
                alphaValue: hexAlpha(hex),
              });
            }}
          >
            <ColorDot
              id="surface-dot"
              color={surfaceHex()}
              cssPattern={activeCss()}
              inset={insetOn()}
              backingColor={theme.custom.plastic}
              isPlastic={!isStickers()}
              idPrefix="dot-sf"
              imageSizes={engine.cube.renderer.customImageSizes}
              revision={theme.patternRevision()}
            />
            <span>Color</span>
          </button>

          <Show when={showInsetToggle() && !activeShaderSettings() && !liveActive()}>
            <button
              type="button"
              id="surface-inset"
              class={BTN_PILL}
              aria-pressed={ariaBool(insetOn())}
              title="Inset CSS/SVG pattern per sticker"
              onClick={handleInsetToggle}
            >
              Inset
            </button>
          </Show>

          <Show when={!hideAlign()}>
            <button
              ref={(el) => { alignBtnEl = el; }}
              type="button"
              id="surface-align"
              data-popover-trigger="true"
              aria-haspopup="dialog"
              aria-expanded={ariaBool(isAlignOpen())}
              title="Align or rotate pattern on individual cube faces"
              class={[
                BTN_PILL,
                'aria-[expanded=true]:border-ink aria-[expanded=true]:shadow-[0_0_0_1px_var(--ink)]',
              ]}
              onClick={() => {
                if (!alignBtnEl) return;
                if (isAlignOpen()) {
                  theme.closePopover();
                  return;
                }
                theme.openPopover({
                  kind: 'face-align',
                  target: theme.surfaceTarget(),
                  anchor: alignBtnEl,
                });
              }}
            >
              Align faces
            </button>
          </Show>
        </Show>

        <Show when={isMobileViewport() && liveActive()}>
          <button
            type="button"
            id="surface-live-mobile-expand"
            aria-expanded={ariaBool(mobileLiveExpanded())}
            aria-label={mobileLiveExpanded() ? 'Collapse live tab options' : 'Expand live tab options'}
            title={mobileLiveExpanded() ? 'Show fewer live tab options' : 'Show all live tab options'}
            class={[BTN_LIVE_MD, 'gap-[4px]']}
            onClick={() => setMobileLiveExpanded((v) => !v)}
          >
            <span>{mobileLiveExpanded() ? 'Less' : 'More'}</span>
            <ChevronDownIcon
              class={`w-[11px] h-[11px] transition-transform duration-150 ${mobileLiveExpanded() ? 'rotate-180' : ''}`}
            />
          </button>
        </Show>

        <Show when={activeHtmlSettings() || activeShaderSettings()}>
          <button
            id="surface-share"
            type="button"
            data-copied={theme.shareCopied() ? 'true' : undefined}
            aria-label={activeShaderSettings() ? 'Share shader sticker link' : 'Share HTML sticker link'}
            title={activeShaderSettings() ? 'Copy shareable shader sticker link' : 'Copy shareable HTML sticker link'}
            class={[
              BTN_ICON,
              { '!text-good !border-good': theme.shareCopied() },
            ]}
            onClick={() => theme.copyShareLink()}
          >
            <Show when={theme.shareCopied()} fallback={<ShareIcon />}>
              <CheckIcon />
            </Show>
          </button>
        </Show>
      </div>

      <Show when={!theme.custom.metallic && !mobileLiveCompact()}>
        <div
          id={liveActive() ? 'surface-live-tab-settings' : undefined}
          class={[
            'flex items-center min-w-0',
            liveActive()
              ? (liveStatus().settings.mapping === 'face'
                ? 'gap-[8px] flex-wrap min-[840px]:flex-nowrap min-[840px]:justify-between max-sm:gap-y-[6px]'
                : 'gap-[10px] flex-wrap min-[840px]:flex-nowrap max-sm:gap-y-[6px]')
              : 'gap-[8px] max-sm:flex-wrap max-sm:gap-y-[6px]',
          ]}
        >
          <div
            class={[
              'flex items-center min-w-0',
              liveActive()
                ? 'gap-[4px] max-sm:basis-full max-sm:gap-[5px]'
                : 'gap-[8px] flex-1 max-sm:flex-wrap max-sm:gap-y-[6px]',
            ]}
          >
            <span
              class={[
                'font-medium text-muted pl-[2px] whitespace-nowrap',
                liveActive() ? 'text-[0.74rem] pr-[2px] max-sm:mr-auto' : 'text-[0.76rem] mr-auto',
              ]}
            >
              Edge
            </span>

            <button
              type="button"
              id="surface-edge-auto"
              class={liveActive() ? BTN_LIVE_SM : BTN_PILL}
              aria-pressed={ariaBool(edgeMode() === 'auto')}
              title="Automatically shade edge from surface color"
              onClick={() => {
                if (theme.theme() !== 'custom') theme.applyTheme('custom');
                if (isEdgeColorOpen()) theme.closePopover();
                theme.applyCustom(
                  isStickers() ? { stickerEdge: null } : { plasticEdge: null },
                  { immediateFavicon: false },
                );
              }}
            >
              Auto
            </button>

            <button
              type="button"
              id="surface-edge-folded"
              class={liveActive() ? BTN_LIVE_SM : BTN_PILL}
              disabled={!activeCss() && !liveActive()}
              aria-pressed={ariaBool(edgeMode() === 'folded')}
              title={
                activeCss() || liveActive()
                  ? 'Fold pattern seamlessly around raised 3D edge'
                  : 'Paste a CSS/SVG pattern or start Live tab to fold onto edge'
              }
              onClick={() => {
                if (!activeCss() && !liveActive()) return;
                if (theme.theme() !== 'custom') theme.applyTheme('custom');
                if (isEdgeColorOpen()) theme.closePopover();
                theme.applyCustom(
                  isStickers() ? { stickerEdge: 'folded' } : { plasticEdge: 'folded' },
                  { immediateFavicon: false },
                );
              }}
            >
              Folded
            </button>

            <button
              ref={(el) => { edgeColorBtnEl = el; }}
              type="button"
              id="surface-edge-color"
              data-popover-trigger="true"
              aria-haspopup="dialog"
              aria-expanded={ariaBool(isEdgeColorOpen())}
              aria-pressed={ariaBool(edgeMode() === 'color')}
              title={`Choose custom ${title().toLowerCase()} edge color`}
              class={[
                liveActive() ? BTN_LIVE_COLOR_SM : BTN_COLOR_PICK,
                'aria-[pressed=true]:border-ink aria-[pressed=true]:shadow-[0_0_0_1px_var(--ink)]',
              ]}
              onClick={() => {
                if (!edgeColorBtnEl) return;
                if (isEdgeColorOpen()) {
                  theme.closePopover();
                  return;
                }
                const target = isStickers() ? 'sticker-edge' : 'plastic-edge';
                const hex = effectiveEdgeColor();
                if (theme.theme() !== 'custom') theme.applyTheme('custom');
                if (edgeMode() !== 'color') {
                  theme.applyCustom(
                    isStickers() ? { stickerEdge: hex } : { plasticEdge: hex },
                    { immediateFavicon: false },
                  );
                }
                theme.openPopover({
                  kind: 'color',
                  target,
                  anchor: edgeColorBtnEl,
                  label: `${title()} edge`,
                  hex: stripHexAlpha(hex),
                  alpha: true,
                  alphaValue: hexAlpha(hex),
                });
              }}
            >
              <ColorDot id="surface-edge-dot" color={effectiveEdgeColor()} />
              <span>Color</span>
            </button>
          </div>

          <Show when={liveActive()}>
            <span class="hidden min-[840px]:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />

            <div class="flex items-center gap-[4px] min-w-0 max-sm:basis-full max-sm:gap-[5px]">
              <span class="text-[0.74rem] font-medium text-muted pr-[2px] whitespace-nowrap max-sm:mr-auto">Apply</span>
              <button
                type="button"
                id="surface-live-map-face"
                class={BTN_LIVE_SM}
                aria-pressed={ariaBool(liveStatus().settings.mapping === 'face')}
                title="Repeat the live tab independently on each of the 6 cube faces"
                onClick={() => engine.liveTabHost.updateSettings({ mapping: 'face' })}
              >
                Per face
              </button>
              <button
                type="button"
                id="surface-live-map-cube"
                class={BTN_LIVE_SM}
                aria-pressed={ariaBool(liveStatus().settings.mapping === 'cube')}
                title="Span the live tab across all 6 faces in a seamless 3×2 wrap"
                onClick={() => engine.liveTabHost.updateSettings({ mapping: 'cube' })}
              >
                Whole cube
              </button>
            </div>

            <span class="hidden min-[840px]:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />

            <div class="flex items-center gap-[4px] min-w-0 max-sm:basis-full max-sm:gap-[5px]">
              <span class="text-[0.74rem] font-medium text-muted pr-[2px] whitespace-nowrap max-sm:mr-auto">Fit</span>
              <button
                type="button"
                id="surface-live-fit-sticker"
                class={BTN_LIVE_SM}
                aria-pressed={ariaBool(liveStatus().settings.fit === 'sticker')}
                title="Zoom live tab to fit the outer sticker edges of each cube face"
                onClick={() => engine.liveTabHost.updateSettings({ fit: 'sticker' })}
              >
                Sticker edge
              </button>
              <button
                type="button"
                id="surface-live-fit-body"
                class={BTN_LIVE_SM}
                aria-pressed={ariaBool(liveStatus().settings.fit === 'body')}
                title="Span live tab edge-to-edge across the full cube body face"
                onClick={() => engine.liveTabHost.updateSettings({ fit: 'body' })}
              >
                Body
              </button>
            </div>

            <Show when={liveStatus().settings.mapping === 'face'}>
              <span class="hidden min-[840px]:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />

              <div class="flex items-center gap-[4px] min-w-0 max-sm:basis-full max-sm:gap-[5px]">
                <span class="text-[0.74rem] font-medium text-muted pr-[2px] whitespace-nowrap max-sm:mr-auto">Aspect</span>
                <For each={(['cover', 'contain', 'stretch'] as const)}>
                  {(mode) => (
                    <button
                      type="button"
                      id={`surface-live-aspect-${mode}`}
                      class={BTN_LIVE_SM}
                      aria-pressed={ariaBool(liveStatus().settings.aspect === mode)}
                      onClick={() => engine.liveTabHost.updateSettings({ aspect: mode })}
                    >
                      {mode[0].toUpperCase() + mode.slice(1)}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      </Show>

      <Show when={parsedInsetGrad()}>
        {(spec) => (
          <Loading>
            <LazyInsetGradientForm
              spec={spec()}
              onChange={(nextSpec, css, commit) => {
                setInvalidInput(false);
                if (theme.theme() !== 'custom') theme.applyTheme('custom');
                const outerHex = nextSpec.stops[0]?.color ?? theme.custom.stickers;
                theme.applyCustom(
                  { stickers: outerHex, stickerCss: css, stickerInset: true, stickerAlign: false, metallic: false },
                  { immediateFavicon: commit },
                );
              }}
            />
          </Loading>
        )}
      </Show>

      <Show when={activeHtmlSettings()}>
        {(hs) => (
          <div id="surface-html-settings" class="grid gap-[6px] min-w-0">
            <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Viewport</span>
              <For each={[240, 480, 720, 960] as const}>
                {(vp) => (
                  <button
                    type="button"
                    class={BTN_PILL}
                    aria-pressed={ariaBool(hs().viewport === vp)}
                    title={`Scale virtual ${vp}×${vp}px viewport into 240×240 sticker`}
                    onClick={() => updateHtmlSettings({ viewport: vp })}
                  >
                    {vp}
                  </button>
                )}
              </For>
              <input
                id="surface-html-viewport"
                type="number"
                min={HTML_STICKER_VIEWPORT_MIN}
                max={HTML_STICKER_VIEWPORT_MAX}
                step="20"
                aria-label="Custom HTML sticker viewport width in pixels"
                title="Virtual viewport width in px (120–2400)"
                value={hs().viewport}
                onInput={(e) => {
                  const n = Number(e.currentTarget.value);
                  if (Number.isFinite(n) && n >= HTML_STICKER_VIEWPORT_MIN) {
                    updateHtmlSettings({ viewport: n });
                  }
                }}
                onBlur={(e) => {
                  const n = Number(e.currentTarget.value);
                  if (Number.isFinite(n)) updateHtmlSettings({ viewport: n });
                }}
                class="w-[52px] h-[26px] px-[6px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.72rem] text-center outline-none focus:border-accent [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
            </div>

            <Show when={!insetOn()}>
              <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
                <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Fit</span>
                <button
                  type="button"
                  id="surface-html-fit-sticker"
                  class={BTN_PILL}
                  aria-pressed={ariaBool(hs().fit === 'sticker')}
                  title="Zoom HTML sticker to fit the outer sticker edges of each cube face"
                  onClick={() => updateHtmlSettings({ fit: 'sticker' })}
                >
                  Sticker edge
                </button>
                <button
                  type="button"
                  id="surface-html-fit-body"
                  class={BTN_PILL}
                  aria-pressed={ariaBool(hs().fit === 'body')}
                  title="Span HTML sticker edge-to-edge across the full cube body face"
                  onClick={() => updateHtmlSettings({ fit: 'body' })}
                >
                  Body
                </button>
              </div>
            </Show>

            <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Compat</span>
              <button
                type="button"
                id="surface-html-alias"
                class={BTN_PILL}
                aria-pressed={ariaBool(hs().aliasRoot)}
                title="Alias :root, html, and body selectors & document.body in Shadow DOM"
                onClick={() => updateHtmlSettings({ aliasRoot: !hs().aliasRoot })}
              >
                Alias
              </button>
              <button
                type="button"
                id="surface-html-vunits"
                class={BTN_PILL}
                aria-pressed={ariaBool(hs().mapViewportUnits)}
                title="Map vw/vh/dvh/vmin/vmax CSS units & window.innerWidth/innerHeight to sticker viewport"
                onClick={() => updateHtmlSettings({ mapViewportUnits: !hs().mapViewportUnits })}
              >
                vw/vh
              </button>
              <button
                type="button"
                id="surface-html-scroll"
                class={BTN_PILL}
                aria-pressed={ariaBool(hs().scroll)}
                title="Allow scrolling overflowing HTML sticker content with mouse wheel"
                onClick={() => updateHtmlSettings({ scroll: !hs().scroll })}
              >
                Scroll
              </button>
              <button
                type="button"
                id="surface-html-reset"
                class={BTN_PILL}
                aria-pressed={ariaBool(hs().reset)}
                title="Apply default box-sizing: border-box and root margin: 0"
                onClick={() => updateHtmlSettings({ reset: !hs().reset })}
              >
                Reset
              </button>
              <button
                type="button"
                id="surface-html-scheme"
                class={BTN_PILL}
                title="Cycle sticker base color scheme (Light / Dark / Auto)"
                onClick={() => updateHtmlSettings({ scheme: cycleHtmlScheme(hs().scheme) })}
              >
                {hs().scheme === 'dark' ? 'Dark' : hs().scheme === 'auto' ? 'Auto' : 'Light'}
              </button>
            </div>

            <div id="surface-html-interact" class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Interact</span>
              <For each={STICKER_INTERACT_OPTIONS}>
                {(opt) => (
                  <button
                    type="button"
                    id={`surface-interact-${opt.mode}`}
                    class={BTN_PILL}
                    aria-pressed={ariaBool(stickerInteractMode() === opt.mode)}
                    title={opt.title}
                    onClick={() => setStickerInteractMode(opt.mode)}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
          </div>
        )}
      </Show>

      <Show when={activeShaderSettings()}>
        {(ss) => (
          <div id="surface-shader-settings" class="grid gap-[6px] min-w-0">
            <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Resolution</span>
              <For each={SHADER_RESOLUTION_PRESETS}>
                {(preset) => (
                  <button
                    type="button"
                    class={BTN_PILL}
                    aria-pressed={ariaBool(ss().width === preset.width && ss().height === preset.height)}
                    title={`Render shader at ${preset.width}×${preset.height}px`}
                    onClick={() => updateShaderSettings({ width: preset.width, height: preset.height })}
                  >
                    {preset.label}
                  </button>
                )}
              </For>
            </div>

            <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Apply to</span>
              <button
                type="button"
                id="surface-shader-map-face"
                class={BTN_PILL}
                aria-pressed={ariaBool(ss().mapping === 'face')}
                title="Repeat the shader independently on each of the 6 cube faces"
                onClick={() => updateShaderSettings({ mapping: 'face' })}
              >
                Per face
              </button>
              <button
                type="button"
                id="surface-shader-map-cube"
                class={BTN_PILL}
                aria-pressed={ariaBool(ss().mapping === 'cube')}
                title="Span one unified shader across the whole cube (3D 6-face atlas for Cube API shaders, 3×2 wrap for 2D shaders)"
                onClick={() => updateShaderSettings({ mapping: 'cube' })}
              >
                Whole cube
              </button>
            </div>

            <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Gravity</span>
              <button
                type="button"
                id="surface-shader-gravity-off"
                class={BTN_PILL}
                aria-pressed={ariaBool(!ss().gravity)}
                title="Lock shader orientation to the cube (does not tilt when rolling the cube)"
                onClick={() => updateShaderSettings({ gravity: false })}
              >
                Off
              </button>
              <button
                type="button"
                id="surface-shader-gravity-on"
                class={BTN_PILL}
                aria-pressed={ariaBool(ss().gravity)}
                title="Align shader gravity to the default starting view so water & liquids adjust as the cube rolls"
                onClick={() => updateShaderSettings({ gravity: true })}
              >
                On
              </button>
            </div>

            <Show when={ss().gravity}>
              <div class="flex items-center gap-[5px] min-w-0 flex-wrap pl-[10px]">
                <span class="text-[0.74rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Mixed pieces</span>
                <button
                  type="button"
                  id="surface-shader-mixed-fixed"
                  class={BTN_PILL}
                  aria-pressed={ariaBool(!ss().gravityMixed)}
                  title="Keep scrambled pieces locked to their face's water slice while the whole cube obeys gravity"
                  onClick={() => updateShaderSettings({ gravityMixed: false })}
                >
                  Fixed
                </button>
                <button
                  type="button"
                  id="surface-shader-mixed-adjust"
                  class={BTN_PILL}
                  aria-pressed={ariaBool(ss().gravityMixed)}
                  title="Adjust gravity per rotated/mixed piece so liquids stay level across scrambled layers (Whole cube)"
                  onClick={() => updateShaderSettings({ gravityMixed: true })}
                >
                  Adjust
                </button>
              </div>
              <div class="flex items-center gap-[5px] min-w-0 flex-wrap pl-[10px]">
                <span class="text-[0.74rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Axis tilt</span>
                <button
                  type="button"
                  id="surface-shader-gravity-tilt-0"
                  class={BTN_PILL}
                  aria-pressed={ariaBool(ss().gravityTilt === 0)}
                  title="0° — vertical to the screen (flat when viewing the cube at eye level)"
                  onClick={() => updateShaderSettings({ gravityTilt: 0 })}
                >
                  0°
                </button>
                <button
                  type="button"
                  id="surface-shader-gravity-tilt-31"
                  class={BTN_PILL}
                  aria-pressed={ariaBool(ss().gravityTilt === SHADER_GRAVITY_TILT_DEFAULT)}
                  title="31° — matches the default starting view"
                  onClick={() => updateShaderSettings({ gravityTilt: SHADER_GRAVITY_TILT_DEFAULT })}
                >
                  31°
                </button>
                <div class="inline-flex items-center gap-[3px]">
                  <input
                    id="surface-shader-gravity-tilt"
                    type="number"
                    min={SHADER_GRAVITY_TILT_MIN}
                    max={SHADER_GRAVITY_TILT_MAX}
                    step="1"
                    aria-label="Gravity axis tilt in degrees"
                    title="Gravity axis pitch tilt in degrees (-90° to 90°)"
                    value={ss().gravityTilt}
                    onInput={(e) => {
                      const raw = e.currentTarget.value.trim();
                      if (!raw || raw === '-') return;
                      const n = Number(raw);
                      if (Number.isFinite(n)) updateShaderSettings({ gravityTilt: n });
                    }}
                    onBlur={(e) => {
                      const n = Number(e.currentTarget.value);
                      const next = Number.isFinite(n)
                        ? Math.round(Math.min(SHADER_GRAVITY_TILT_MAX, Math.max(SHADER_GRAVITY_TILT_MIN, n)))
                        : SHADER_GRAVITY_TILT_DEFAULT;
                      e.currentTarget.value = String(next);
                      updateShaderSettings({ gravityTilt: next });
                    }}
                    class="w-[54px] h-[26px] px-[6px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.72rem] text-center outline-none focus:border-accent"
                  />
                  <span class="text-[0.72rem] text-muted">°</span>
                </div>
              </div>
            </Show>

            <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Fit</span>
              <button
                type="button"
                id="surface-shader-fit-sticker"
                class={BTN_PILL}
                aria-pressed={ariaBool(ss().fit === 'sticker')}
                title="Zoom shader to fit the outer sticker edges of each cube face"
                onClick={() => updateShaderSettings({ fit: 'sticker' })}
              >
                Sticker edge
              </button>
              <button
                type="button"
                id="surface-shader-fit-body"
                class={BTN_PILL}
                aria-pressed={ariaBool(ss().fit === 'body')}
                title="Span shader edge-to-edge across the full cube body face"
                onClick={() => updateShaderSettings({ fit: 'body' })}
              >
                Body
              </button>
            </div>

            <Show when={ss().width !== ss().height}>
              <div class="flex items-center gap-[5px] min-w-0 flex-wrap">
                <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Aspect</span>
                <For each={(['contain', 'cover', 'stretch'] as const)}>
                  {(mode) => (
                    <button
                      type="button"
                      id={`surface-shader-aspect-${mode}`}
                      class={BTN_PILL}
                      aria-pressed={ariaBool(ss().aspect === mode)}
                      onClick={() => updateShaderSettings({ aspect: mode })}
                    >
                      {mode[0].toUpperCase() + mode.slice(1)}
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <div id="surface-shader-interact" class="flex items-center gap-[5px] min-w-0 flex-wrap">
              <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Interact</span>
              <For each={STICKER_INTERACT_OPTIONS}>
                {(opt) => (
                  <button
                    type="button"
                    id={`surface-interact-${opt.mode}`}
                    class={BTN_PILL}
                    aria-pressed={ariaBool(stickerInteractMode() === opt.mode)}
                    title={opt.title}
                    onClick={() => setStickerInteractMode(opt.mode)}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>

            <Show when={shaderError()}>
              {(err) => (
                <div
                  id="surface-shader-error"
                  class="px-[8px] py-[5px] rounded-[7px] border border-danger-line bg-well text-danger font-mono text-[0.7rem] leading-[1.35] break-words max-h-[76px] overflow-auto"
                >
                  {err()}
                </div>
              )}
            </Show>
          </div>
        )}
      </Show>

      <Show when={liveActive() && liveBridge().connected && liveBridge().boundTab && liveBridge().lastError}>
        {(err) => (
          <details
            id="surface-live-bridge-error"
            class="px-[8px] py-[5px] rounded-[7px] border border-danger-line bg-well text-danger text-[0.7rem] leading-[1.35]"
          >
            <summary class="cursor-pointer select-none font-semibold truncate">
              Bridge error: {err()}
            </summary>
            <pre class="mt-[5px] mb-0 p-[6px] rounded-[6px] border border-danger-line/50 bg-surface/60 text-danger font-mono text-[0.66rem] leading-[1.38] whitespace-pre-wrap break-words max-h-[120px] overflow-auto select-text">
              {err()}
            </pre>
          </details>
        )}
      </Show>

      <Show when={isStickers() && !liveActive() && liveStatus().error}>
        {(err) => (
          <details
            id="surface-live-tab-error"
            class="px-[8px] py-[5px] rounded-[7px] border border-danger-line bg-well text-danger text-[0.72rem] leading-[1.35]"
          >
            <summary class="cursor-pointer select-none font-semibold truncate">
              Error: {err()}
            </summary>
            <pre class="mt-[5px] mb-0 p-[6px] rounded-[6px] border border-danger-line/50 bg-surface/60 text-danger font-mono text-[0.66rem] leading-[1.38] whitespace-pre-wrap break-words max-h-[130px] overflow-auto select-text">
              {liveStatus().errorDetails || err()}
            </pre>
          </details>
        )}
      </Show>

      <div class={['flex items-center gap-[6px] min-w-0', mobileLiveCompact() ? 'flex-nowrap' : 'max-sm:flex-wrap']}>
        <div
          id="surface-input-wrap"
          data-invalid={invalidInput() ? 'true' : undefined}
          class={[
            'flex items-center gap-[6px] flex-1 min-w-0 h-[34px] pl-[10px] pr-[6px] border rounded-[8px] bg-well transition-[border-color,box-shadow,background-color] duration-150 focus-within:bg-surface',
            invalidInput()
              ? 'border-danger shadow-[0_0_0_1px_var(--danger)]'
              : 'border-line hover:border-line-strong focus-within:border-accent focus-within:shadow-[0_0_0_1px_var(--accent)]',
          ]}
        >
          <textarea
            ref={(el) => { pasteEl = el; }}
            id="surface-paste"
            rows="1"
            wrap="off"
            spellcheck="false"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="off"
            placeholder="Paste color, CSS, or <svg>..."
            aria-label="Paste color, CSS background, or SVG code"
            value={pasteDraft()}
            class="flex-1 min-w-0 h-full py-[7px] border-0 outline-none bg-transparent text-ink font-mono text-[0.78rem] leading-[1.35] resize-none whitespace-nowrap overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden placeholder:text-muted placeholder:font-sans placeholder:text-[0.8rem]"
            onFocus={() => {
              setLocalDraft((isStickers() ? pendingWebsiteUrl()?.url : null) ?? syncedCssText());
              setPasteFocused(true);
              void loadCssToSvg();
            }}
            onPaste={(event) => {
              const text = event.clipboardData?.getData('text/plain');
              if (text === undefined || !pasteEl) return;
              event.preventDefault();
              clearTimeout(codeTimer);
              codeTimer = undefined;
              const curVal = pasteEl.value;
              const start = pasteEl.selectionStart ?? curVal.length;
              const end = pasteEl.selectionEnd ?? curVal.length;
              const trimmedPaste = text.trim();
              const isFullSelection = start === 0 && end === curVal.length;
              const isPartialSelection = start !== end && !isFullSelection;
              const pasteIsHtml = isStickers() && isHtmlMarkup(trimmedPaste);
              const pasteIsShader = isStickers() && isShaderMarkup(trimmedPaste);
              const pasteIsSite = isStickers() && Boolean(parseLiveWebsiteUrl(trimmedPaste));
              const pasteIsStandalone = pasteIsHtml
                || pasteIsShader
                || pasteIsSite
                || isSvgMarkup(trimmedPaste)
                || isCssBackgroundInput(trimmedPaste)
                || Boolean(parseColorInput(trimmedPaste));
              const curIsHtml = isHtmlMarkup(curVal);
              const curIsShader = isShaderMarkup(curVal) || activeShaderSettings() !== null;
              const curIsSite = isStickers() && Boolean(parseLiveWebsiteUrl(curVal));
              const curIsStandalone = curIsHtml
                || curIsShader
                || curIsSite
                || isSvgMarkup(curVal)
                || isCssBackgroundInput(curVal)
                || Boolean(parseColorInput(curVal));
              // Replace the entire field when pasting a complete HTML/GLSL snippet (even over a
              // partial selection, since splicing into collapsed single-line code corrupts it)
              // or when pasting standalone SVG/CSS/color/URL without a partial sub-selection.
              const replaceAll = isFullSelection
                || !curVal.trim()
                || pasteIsHtml
                || pasteIsShader
                || (!isPartialSelection && pasteIsStandalone && (curIsHtml || curIsShader || curIsStandalone));
              const rawNext = replaceAll ? text : curVal.slice(0, start) + text + curVal.slice(end);
              const compact = text.replace(/\s+/g, ' ').trim();
              const nextVal = replaceAll ? compact : curVal.slice(0, start) + compact + curVal.slice(end);
              setLocalDraft(nextVal);
              pasteEl.value = nextVal;
              const caret = replaceAll ? nextVal.length : start + compact.length;
              pasteEl.setSelectionRange(caret, caret);
              if (isStickers() && (isHtmlMarkup(rawNext) || isShaderMarkup(rawNext))) {
                const rawTrimmed = rawNext.trim();
                preservedRawCode = { compact: nextVal, raw: rawTrimmed };
                applySurfaceCode(rawTrimmed, { commit: true });
              } else {
                preservedRawCode = null;
                applySurfaceCode(nextVal, { commit: true });
              }
            }}
            onInput={(event) => {
              clearTimeout(codeTimer);
              codeTimer = undefined;
              preservedRawCode = null;
              const el = event.currentTarget;
              let val = el.value;
              if (/[\r\n]/.test(val)) {
                const rawTrimmed = val.trim();
                const pos = el.selectionStart ?? val.length;
                const before = val.slice(0, pos).replace(/\r?\n\s*/g, ' ');
                val = val.replace(/\r?\n\s*/g, ' ');
                el.value = val;
                el.setSelectionRange(before.length, before.length);
                if (isStickers() && (isHtmlMarkup(rawTrimmed) || isShaderMarkup(rawTrimmed))) {
                  preservedRawCode = { compact: val, raw: rawTrimmed };
                }
              }
              setLocalDraft(val);
              setInvalidInput(false);
              codeTimer = window.setTimeout(() => {
                codeTimer = undefined;
                applySurfaceCode(resolvePreservedCode(val), { commit: !val.trim() });
              }, 160);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                clearTimeout(codeTimer);
                codeTimer = undefined;
                const val = resolvePreservedCode(event.currentTarget.value);
                const site = isStickers() ? parseLiveWebsiteUrl(val) : null;
                if (site) {
                  setPendingWebsiteUrl(site);
                  requestOpenWebsiteTab(site);
                  return;
                }
                applySurfaceCode(val, { commit: true });
              }
            }}
            onBlur={(event) => {
              setPasteFocused(false);
              if (codeTimer !== undefined) {
                clearTimeout(codeTimer);
                codeTimer = undefined;
                applySurfaceCode(resolvePreservedCode(event.currentTarget.value), { commit: true });
              }
            }}
          />

          <Show when={tagInfo()}>
            {(tag) => (
              <span
                id="surface-tag"
                data-kind={tag().invalid ? 'invalid' : undefined}
                class={[
                  'flex-none px-[6px] py-[2px] rounded-full bg-surface border text-[0.68rem] font-semibold tracking-[0.03em] leading-[1.25] select-none',
                  tag().invalid ? 'text-danger border-danger-line' : 'text-muted border-line',
                ]}
              >
                {tag().text}
              </span>
            )}
          </Show>

          <Show when={showClear()}>
            <button
              type="button"
              id="surface-clear"
              aria-label="Clear pattern"
              title="Clear pattern"
              class="grid place-items-center flex-none w-[22px] h-[22px] p-0 border-0 rounded-full bg-transparent text-muted cursor-pointer transition-colors duration-150 hover:bg-surface hover:text-ink"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                clearTimeout(codeTimer);
                codeTimer = undefined;
                preservedRawCode = null;
                setInvalidInput(false);
                setPendingWebsiteUrl(null);
                if (isStickers() && engine.liveTabHost.isActive()) {
                  engine.liveTabHost.stop();
                }
                setLocalDraft('');
                applySurfaceCode('', { commit: true });
                pasteEl?.focus();
              }}
            >
              <CloseIcon />
            </button>
          </Show>
        </div>

        <Show when={liveActive() && !mobileLiveCompact()}>
          <span class="hidden sm:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />
          <div
            id="surface-live-interact-controls"
            class="flex items-center gap-[4px] flex-none max-sm:order-last max-sm:basis-full max-sm:gap-[5px]"
          >
            <span class="text-[0.74rem] font-medium text-muted pr-[2px] whitespace-nowrap max-sm:mr-auto">Interact</span>
            <For each={STICKER_INTERACT_OPTIONS}>
              {(opt) => (
                <button
                  type="button"
                  id={`surface-interact-${opt.mode}`}
                  class={BTN_LIVE_MD}
                  aria-pressed={ariaBool(stickerInteractMode() === opt.mode)}
                  title={opt.title}
                  onClick={() => setStickerInteractMode(opt.mode)}
                >
                  {opt.label}
                </button>
              )}
            </For>
          </div>
          <Show
            when={isRemoteOrCastLive()}
            fallback={
              <Show
                when={liveBridge().connected}
                fallback={
                  <span
                    id="surface-live-bridge-hint"
                    title="Load extension/ in Chrome to click & scroll on stickers"
                    class="text-[0.71rem] text-muted whitespace-nowrap flex-none px-[2px] max-sm:order-last max-sm:basis-full max-sm:whitespace-normal"
                  >
                    Load <code class="font-mono text-[0.69rem] text-ink">extension/</code> for clicks
                  </span>
                }
              >
                <Show when={liveBridge().boundTab}>
                  <span class="hidden sm:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />
                  <div
                    id="surface-live-viewport-controls"
                    class="flex items-center gap-[4px] flex-none max-sm:order-last max-sm:basis-full max-sm:gap-[5px]"
                  >
                    <span class="text-[0.74rem] font-medium text-muted pr-[2px] whitespace-nowrap max-sm:mr-auto">Viewport</span>
                    <button
                      type="button"
                      id="surface-live-viewport-square"
                      class={BTN_LIVE_MD}
                      aria-pressed={ariaBool(liveBridge().squareViewport)}
                      title={
                        liveBridge().squareViewport
                          ? `Restore captured tab to its original viewport size (currently ${liveBridge().squareViewportSize}×${liveBridge().squareViewportSize})`
                          : `Resize captured tab viewport to 1:1 square via CDP (${liveBridge().squareViewportSize}×${liveBridge().squareViewportSize})`
                      }
                      onClick={() => engine.liveTabHost.bridge.setSquareViewport(!liveBridge().squareViewport)}
                    >
                      Square
                    </button>
                  </div>
                  <span class="hidden sm:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />
                  <div
                    id="surface-live-bridge-controls"
                    class="flex items-center gap-[4px] flex-none max-sm:order-last max-sm:basis-full max-sm:gap-[5px]"
                  >
                    <span class="text-[0.74rem] font-medium text-muted pr-[2px] whitespace-nowrap max-sm:mr-auto">Input</span>
                    <button
                      type="button"
                      id="surface-live-input-cdp"
                      class={BTN_LIVE_MD}
                      aria-pressed={ariaBool(liveBridge().inputMode === 'cdp')}
                      title="Chrome Debugger CDP input (isTrusted: true — real :hover, scrolling, typing, maps; shows Chrome debug banner while live)"
                      onClick={() => engine.liveTabHost.bridge.setInputMode('cdp')}
                    >
                      CDP{liveBridge().cdpAttached ? ' ●' : ''}
                    </button>
                    <button
                      type="button"
                      id="surface-live-input-dom"
                      class={BTN_LIVE_MD}
                      aria-pressed={ariaBool(liveBridge().inputMode === 'dom')}
                      title="Content-script DOM event replay (no Chrome debugging banner)"
                      onClick={() => engine.liveTabHost.bridge.setInputMode('dom')}
                    >
                      DOM
                    </button>
                  </div>
                </Show>
              </Show>
            }
          >
            <Show when={isRemoteLive() || liveStatus().castCanSquare}>
              <span class="hidden sm:block w-[1px] h-[18px] bg-line/80 flex-none" aria-hidden="true" />
              <div
                id="surface-live-viewport-controls"
                class="flex items-center gap-[4px] flex-none max-sm:order-last max-sm:basis-full max-sm:gap-[5px]"
              >
                <span class="text-[0.74rem] font-medium text-muted pr-[2px] whitespace-nowrap max-sm:mr-auto">Viewport</span>
                <button
                  type="button"
                  id="surface-live-viewport-square"
                  class={BTN_LIVE_MD}
                  aria-pressed={ariaBool(liveStatus().remoteSquareViewport)}
                  title={
                    liveStatus().remoteSquareViewport
                      ? 'Restore tab viewport to original / widescreen size'
                      : `Switch tab viewport to ${liveStatus().remoteSquareSize}×${liveStatus().remoteSquareSize} square`
                  }
                  onClick={() => engine.liveTabHost.setRemoteSquareViewport(!liveStatus().remoteSquareViewport)}
                >
                  Square
                </button>
              </div>
            </Show>
          </Show>
        </Show>

        <Show when={showInsetToggle() && showLiveTabButtons() && !liveAvailable() && androidMobile}>
          <button
            type="button"
            id="surface-start-android-bridge"
            title="Start the companion Ghost Cube Bridge Android service on 127.0.0.1:17420"
            class="inline-flex items-center justify-center gap-[5px] flex-none h-[34px] px-[10px] border border-line rounded-[8px] bg-well text-ink text-[0.78rem] font-medium whitespace-nowrap cursor-pointer transition-[border-color,background-color] duration-150 hover:bg-surface hover:border-line-strong focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
            onClick={() => launchAndroidBridge('start', activeWebsiteUrl()?.url)}
          >
            <ScreenShareIcon class="w-[14px] h-[14px] flex-none text-muted" />
            <span>Start Bridge</span>
          </button>
        </Show>

        <Show when={showInsetToggle() && liveAvailable() && (Boolean(activeWebsiteUrl()) || showLiveTabButtons())}>
          <Show
            when={activeWebsiteUrl()}
            fallback={
              <button
                type="button"
                id="surface-live-tab"
                aria-pressed={ariaBool(liveActive())}
                disabled={liveStatus().state === 'starting'}
                title={
                  liveActive()
                    ? 'Stop live tab capture'
                    : canChooseLiveSource()
                      ? 'Choose live source: Remote browser (no banners) or Browser tab'
                      : liveSupported
                        ? 'Stream a live browser tab onto stickers'
                        : isAndroidBridge()
                          ? 'Stream a live website from the local Android Bridge (127.0.0.1:17420)'
                          : 'Stream a live website from the local headless browser server'
                }
                class={[
                  'inline-flex items-center justify-center gap-[5px] flex-none h-[34px] px-[10px] border rounded-[8px] bg-well text-ink text-[0.78rem] font-medium whitespace-nowrap cursor-pointer transition-[border-color,background-color,box-shadow] duration-150 hover:bg-surface hover:border-line-strong focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 disabled:opacity-60 disabled:cursor-wait',
                  liveActive()
                    ? 'border-emerald-400/65 bg-surface shadow-[0_0_0_1px_rgb(52_211_153/0.35)]'
                    : 'border-line',
                ]}
                onClick={() => {
                  if (liveActive()) {
                    engine.liveTabHost.stop();
                    cube.say('Live tab stopped.');
                  } else {
                    requestStartLiveTab();
                  }
                }}
              >
                <Show
                  when={liveActive()}
                  fallback={<ScreenShareIcon class="w-[14px] h-[14px] flex-none text-muted" />}
                >
                  <span
                    class={[
                      'w-[7px] h-[7px] rounded-full flex-none',
                      liveStatus().state === 'paused'
                        ? 'bg-amber-400'
                        : 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.85)] animate-pulse',
                    ]}
                  />
                </Show>
                <span>
                  <Show when={liveStatus().state === 'starting'} fallback={liveActive() ? 'Live' : 'Live tab'}>
                    {startingSource() === 'remote' || !liveSupported ? 'Opening' : 'Picking'}<span class="animated-ellipsis" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
                  </Show>
                </span>
              </button>
            }
          >
            {(site) => (
              <button
                type="button"
                id="surface-open-tab"
                disabled={liveStatus().state === 'starting'}
                title={
                  isRemoteLive()
                    ? `Navigate remote tab to ${site().host}`
                    : !liveActive() && canChooseLiveSource()
                      ? `Choose source to open ${site().host} (Remote browser or Browser tab)`
                      : !liveSupported
                        ? (isAndroidBridge()
                          ? `Stream ${site().host} via local Android Bridge`
                          : `Stream ${site().host} via local remote browser server`)
                        : liveActive() && liveBridge().connected && liveBridge().boundTab
                          ? `Navigate live tab to ${site().host}`
                          : `Open ${site().host}, bind input, and pick tab to capture`
                }
                class="inline-flex items-center justify-center gap-[5px] flex-none h-[34px] px-[10px] border border-accent/65 rounded-[8px] bg-surface text-ink text-[0.78rem] font-medium whitespace-nowrap cursor-pointer shadow-[0_0_0_1px_color-mix(in_srgb,var(--accent)_25%,transparent)] transition-[border-color,background-color,box-shadow] duration-150 hover:border-accent focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 disabled:opacity-60 disabled:cursor-wait"
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => requestOpenWebsiteTab(site())}
              >
                <ExternalLinkIcon class="w-[13px] h-[13px] flex-none text-accent" />
                <span>
                  <Show when={liveStatus().state === 'starting'} fallback="Open Tab">
                    Opening<span class="animated-ellipsis" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
                  </Show>
                </span>
              </button>
            )}
          </Show>
        </Show>
      </div>

      <LiveSourceDialog
        request={sourceDialog()}
        activeTransport={liveActive() ? liveStatus().transport : null}
        onSelect={handleSelectLiveSource}
        onClose={() => setSourceDialog(null)}
      />
    </div>
  );
};
