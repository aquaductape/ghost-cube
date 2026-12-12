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
} from '../textures/html-sticker-compat';
import type { HtmlStickerScheme, HtmlStickerSettings } from '../textures/html-sticker-compat';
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
import { isHtmlInCanvasSupported } from '../html-in-canvas';
import { STICKER_TEX_SIZE } from '../renderer';
import type { CustomTheme } from '../renderer';
import { AppContext } from '../state/app-context';
import { getStickerInset, loadStickerInset } from '../textures/sticker-inset-loader';
import type { StickerInsetModule } from '../textures/sticker-inset-loader';
import { ColorDot } from '../ui/ColorDot';
import { CheckIcon, ChevronLeftIcon, CloseIcon, ShareIcon } from '../ui/icons';
import { BTN_COLOR_PICK, BTN_ICON, BTN_PILL, ariaBool } from '../ui/styles';

import { LazyInsetGradientForm } from './editors/lazy-editors';

export const SurfaceMenu: VoidComponent = () => {
  const { engine, theme } = useContext(AppContext);
  let colorBtnEl: HTMLButtonElement | undefined;
  let edgeColorBtnEl: HTMLButtonElement | undefined;
  let alignBtnEl: HTMLButtonElement | undefined;
  let pasteEl: HTMLTextAreaElement | undefined;

  const isStickers = createMemo(() => theme.surfaceTarget() === 'stickers');
  const title = createMemo(() => (isStickers() ? (theme.custom.metallic ? 'Finish' : 'Stickers') : 'Body'));
  const surfaceHex = createMemo(() => (isStickers() ? theme.custom.stickers : theme.custom.plastic));
  const activeCss = createMemo(() => (
    !theme.custom.metallic
      ? ((isStickers() ? theme.custom.stickerCss : theme.custom.plasticCss)?.trim() || null)
      : null
  ));
  const showInsetToggle = createMemo(() => isStickers() && !theme.custom.metallic);
  const insetOn = createMemo(() => showInsetToggle() && Boolean(theme.custom.stickerInset));

  const parsedInsetGrad = createMemo(() => {
    void theme.patternRevision();
    const css = activeCss();
    if (!insetOn() || !css) return null;
    const mod = getStickerInset();
    if (!mod) return null;
    return mod.parseLinearGradientSpec(css);
  });

  const hideAlign = createMemo(() => !activeCss() || insetOn());

  const activeHtmlSettings = createMemo<HtmlStickerSettings | null>(() => {
    if (!isStickers()) return null;
    const css = activeCss();
    if (!css || !isHtmlMarkup(css)) return null;
    return parseHtmlStickerSettings(css);
  });

  const activeShaderSettings = createMemo<ShaderStickerSettings | null>(() => {
    if (!isStickers()) return null;
    const css = activeCss();
    if (!css || !isShaderMarkup(css)) return null;
    return parseShaderStickerSettings(css);
  });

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
  const pasteDraft = createMemo(() => (pasteFocused() ? localDraft() : syncedCssText()));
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

  onSettled(() => {
    setShaderStatus(engine.shaderHost.getStatus());
    const unsubShader = engine.shaderHost.onStatusChange((st) => setShaderStatus(st));
    return () => {
      clearTimeout(codeTimer);
      unsubShader();
    };
  });

  const applySurfaceCode = (raw: string, { commit = false } = {}): void => {
    const seq = ++applySeq;
    const trimmed = raw.trim();
    setInvalidInput(false);
    const stickersMode = isStickers();

    if (!trimmed) {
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
      engine.htmlInCanvas.allowHtmlScripts(trimmed);
      if (theme.theme() !== 'custom') theme.applyTheme('custom');
      theme.applyCustom(
        { stickers: '#f5f6f8', stickerCss: trimmed, stickerInset: false, metallic: false },
        { immediateFavicon: commit },
      );
      return;
    }

    if (stickersMode && isShaderMarkup(trimmed)) {
      if (theme.theme() !== 'custom') theme.applyTheme('custom');
      theme.applyCustom(
        { stickers: '#16181f', stickerCss: trimmed, stickerInset: false, metallic: false },
        { immediateFavicon: commit },
      );
      return;
    }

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

  const showClear = createMemo(() => Boolean(activeCss() || pasteDraft().trim() || invalidInput()));

  return (
    <div class="menu-view menu-surface flex flex-col flex-nowrap items-stretch gap-[8px] w-[min(450px,calc(100vw-54px))] max-sm:w-auto min-w-0 max-w-full">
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

        <span id="surface-title" class="text-[0.86rem] font-semibold text-ink mr-auto pl-[2px] whitespace-nowrap">
          {title()}
        </span>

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

        <Show when={showInsetToggle() && !activeShaderSettings()}>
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

      <Show when={!theme.custom.metallic}>
        <div class="flex items-center gap-[8px] min-w-0 max-sm:flex-wrap max-sm:gap-y-[6px]">
          <span class="text-[0.76rem] font-medium text-muted mr-auto pl-[2px] whitespace-nowrap">Edge</span>

          <button
            type="button"
            id="surface-edge-auto"
            class={BTN_PILL}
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
            class={BTN_PILL}
            disabled={!activeCss()}
            aria-pressed={ariaBool(edgeMode() === 'folded')}
            title={
              activeCss()
                ? 'Fold pattern seamlessly around raised 3D edge'
                : 'Paste a CSS/SVG pattern to fold onto edge'
            }
            onClick={() => {
              const css = activeCss();
              if (!css) return;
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
              BTN_COLOR_PICK,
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

      <div class="flex items-center min-w-0">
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
              setLocalDraft(syncedCssText());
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
              const pasteIsStandalone = pasteIsHtml
                || pasteIsShader
                || isSvgMarkup(trimmedPaste)
                || isCssBackgroundInput(trimmedPaste)
                || Boolean(parseColorInput(trimmedPaste));
              const curIsHtml = isHtmlMarkup(curVal);
              const curIsShader = isShaderMarkup(curVal) || activeShaderSettings() !== null;
              const curIsStandalone = curIsHtml
                || curIsShader
                || isSvgMarkup(curVal)
                || isCssBackgroundInput(curVal)
                || Boolean(parseColorInput(curVal));
              // Replace the entire field when pasting a complete HTML/GLSL snippet (even over a
              // partial selection, since splicing into collapsed single-line code corrupts it)
              // or when pasting standalone SVG/CSS/color without a partial sub-selection.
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
                applySurfaceCode(resolvePreservedCode(event.currentTarget.value), { commit: true });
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
                setLocalDraft('');
                applySurfaceCode('', { commit: true });
                pasteEl?.focus();
              }}
            >
              <CloseIcon />
            </button>
          </Show>
        </div>
      </div>
    </div>
  );
};
