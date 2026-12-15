// Lazy-loaded SolidJS 2.0 popover host replacing LegacyPopoverBridge.
// Mounts ColorPicker and FaceAlignPopover via Solid lazy() inside <Loading>
// and our shared <Popover> primitive, preserving instant startup chunk splitting.

import { Loading, Show, createEffect, createMemo, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { hexAlpha, stripHexAlpha, withHexAlpha } from '../../textures/color';
import { autoLogoColorForCustom } from '../../renderer';
import { AppContext } from '../../state/app-context';
import { isMobileViewport, mobileTooltipPlacement } from '../../state/picker-prefs';
import type { ColorPopoverRequest, PickerTarget, SavedMenuPopoverRequest } from '../../state/theme-store';
import { TrashIcon } from '../../ui/icons';
import { Popover } from '../../ui/Popover';
import { LazyCastPopover, LazyColorPickerBody, LazyFaceAlignPopover, LazyInsetGradientForm } from './lazy-editors';

export const PopoverHost: VoidComponent = () => {
  const { engine, theme } = useContext(AppContext);

  // Track one-time initial canvas bump when Transparent area opens on clear vinyl (0%).
  let filmAutoOpaque = false;
  let filmPrevHex = '#ffffff';
  let filmPrevAlpha = 0;

  createEffect(
    () => {
      const pop = theme.activePopover();
      return pop?.kind === 'color' ? { target: pop.target, hex: pop.hex, alpha: pop.alphaValue } : null;
    },
    (info) => {
      if (!info || info.target !== 'logo-film') {
        filmAutoOpaque = false;
        return;
      }
      filmAutoOpaque = !theme.getCustomSnapshot().logoFilmColor;
      filmPrevHex = info.hex.toLowerCase();
      filmPrevAlpha = info.alpha;
    },
  );

  onSettled(() => {
    const prefetch = (): void => {
      void LazyColorPickerBody.preload();
      void LazyFaceAlignPopover.preload();
      void LazyInsetGradientForm.preload();
    };
    theme.prefetchCallbacks.add(prefetch);
    return () => { theme.prefetchCallbacks.delete(prefetch); };
  });

  const liveColorProps = createMemo(() => {
    const pop = theme.activePopover();
    if (!pop || pop.kind !== 'color') return null;
    const c = theme.custom;
    if (pop.target === 'inset-stop') {
      return { label: pop.label, hex: pop.hex, alpha: pop.alpha, alphaValue: pop.alphaValue };
    }
    if (pop.target === 'finish') {
      return { label: 'Finish', hex: stripHexAlpha(c.stickers), alpha: false, alphaValue: 1 };
    }
    if (pop.target === 'stickers') {
      return {
        label: c.metallic ? 'Finish' : 'Stickers',
        hex: stripHexAlpha(c.stickers),
        alpha: !c.metallic,
        alphaValue: hexAlpha(c.stickers),
      };
    }
    if (pop.target === 'plastic') {
      return { label: 'Body', hex: stripHexAlpha(c.plastic), alpha: true, alphaValue: hexAlpha(c.plastic) };
    }
    if (pop.target === 'sticker-edge') {
      const edgeHex = c.stickerEdge && c.stickerEdge !== 'folded' ? c.stickerEdge : c.stickers;
      return { label: 'Sticker edge', hex: stripHexAlpha(edgeHex), alpha: true, alphaValue: hexAlpha(edgeHex) };
    }
    if (pop.target === 'plastic-edge') {
      const edgeHex = c.plasticEdge && c.plasticEdge !== 'folded' ? c.plasticEdge : c.plastic;
      return { label: 'Body edge', hex: stripHexAlpha(edgeHex), alpha: true, alphaValue: hexAlpha(edgeHex) };
    }
    if (pop.target === 'logo-film') {
      const filmHex = c.logoFilmColor;
      return {
        label: 'Transparent area',
        hex: filmHex ? stripHexAlpha(filmHex) : theme.lastLogoFilmRgb(),
        alpha: true,
        alphaValue: filmHex ? hexAlpha(filmHex) : 0,
      };
    }
    const logoHex = c.logoColor ?? autoLogoColorForCustom(c);
    return { label: 'Solid logo', hex: stripHexAlpha(logoHex), alpha: true, alphaValue: hexAlpha(logoHex) };
  });

  const handleColorChange = (pop: ColorPopoverRequest, hex: string, alpha: number): void => {
    if (pop.onChange) {
      pop.onChange(hex, alpha);
      return;
    }
    const target: PickerTarget = pop.target;
    if (theme.theme() !== 'custom') theme.applyTheme('custom');
    const value = pop.alpha ? withHexAlpha(hex, alpha) : stripHexAlpha(hex);
    if (target === 'finish') {
      theme.applyCustom({ stickers: value }, { immediateFavicon: false });
    } else if (target === 'stickers') {
      if (engine.liveTabHost.isActive()) engine.liveTabHost.stop();
      theme.applyCustom(
        { stickers: value, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false },
        { immediateFavicon: false },
      );
    } else if (target === 'plastic') {
      theme.applyCustom(
        { plastic: value, plasticCss: null, plasticAlign: false, plasticFaceRot: null },
        { immediateFavicon: false },
      );
    } else if (target === 'sticker-edge') {
      theme.applyCustom({ stickerEdge: value }, { immediateFavicon: false });
    } else if (target === 'plastic-edge') {
      theme.applyCustom({ plasticEdge: value }, { immediateFavicon: false });
    } else if (target === 'logo-film') {
      const lowerHex = stripHexAlpha(hex);
      theme.setLastLogoFilmRgb(lowerHex);
      let effectiveAlpha = alpha;
      if (filmAutoOpaque) {
        if (Math.abs(alpha - filmPrevAlpha) > 0.002) {
          filmAutoOpaque = false;
        } else if (lowerHex !== filmPrevHex && alpha <= 0.004) {
          filmAutoOpaque = false;
          effectiveAlpha = 1;
        }
      }
      filmPrevHex = lowerHex;
      filmPrevAlpha = effectiveAlpha;
      theme.applyCustom(
        { logoFilmColor: effectiveAlpha <= 0.004 ? null : withHexAlpha(lowerHex, effectiveAlpha) },
        { immediateFavicon: false },
      );
    } else {
      theme.applyCustom({ logoColor: value }, { immediateFavicon: false });
    }
  };

  const handleColorCommit = (pop: ColorPopoverRequest, hex: string, alpha: number): void => {
    if (pop.onCommit) pop.onCommit(hex, alpha);
    else theme.refreshFavicon(true);
  };

  return (
    <Show when={theme.activePopover()}>
      {(pop) => (
        <Loading>
          <Show
            when={pop().kind === 'color'}
            fallback={
              <Show
                when={pop().kind === 'face-align' ? pop() : null}
                fallback={
                  <Show
                    when={pop().kind === 'cast' ? pop() : null}
                    fallback={
                      <Show when={pop().kind === 'saved-menu' ? (pop() as SavedMenuPopoverRequest) : null}>
                        {(sm) => (
                          <Popover
                            anchor={sm().anchor}
                            role="menu"
                            ariaLabel="Saved color options"
                            reframe={false}
                            mobilePlacement="above"
                            onClose={() => theme.closePopover()}
                            class="min-w-[132px] p-[5px] rounded-[12px]"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              class="flex items-center gap-[8px] w-full px-[10px] py-[7px] border-0 rounded-[8px] bg-transparent text-danger text-[0.82rem] font-[550] text-left whitespace-nowrap cursor-pointer transition-colors duration-150 hover:bg-danger/12 focus-visible:bg-danger/12 focus-visible:outline-none"
                              onClick={() => {
                                const code = sm().code;
                                theme.closePopover();
                                theme.deleteSavedColor(code);
                              }}
                            >
                              <TrashIcon class="w-[14px] h-[14px] flex-none" />
                              <span>Delete</span>
                            </button>
                          </Popover>
                        )}
                      </Show>
                    }
                  >
                    {(cp) => (
                      <LazyCastPopover
                        anchor={cp().anchor}
                        onClose={() => theme.closePopover()}
                      />
                    )}
                  </Show>
                }
              >
                {(fa) => {
                  const target = () => {
                    const cur = fa();
                    return cur.kind === 'face-align' ? cur.target : 'stickers';
                  };
                  return (
                    <LazyFaceAlignPopover
                      target={target()}
                      anchor={fa().anchor}
                      onClose={() => theme.closePopover()}
                    />
                  );
                }}
              </Show>
            }
          >
            <Show when={liveColorProps()}>
              {(cp) => {
                const colorPop = () => pop() as ColorPopoverRequest;
                return (
                  <Popover
                    anchor={colorPop().anchor}
                    ariaLabel={`${cp().label} colour picker`}
                    mobilePlacement={mobileTooltipPlacement()}
                    onClose={() => theme.closePopover()}
                    class={
                      cp().alpha
                        ? 'w-[344px] max-w-[calc(100vw-24px)] p-[12px] max-sm:w-[calc(100vw-16px)] max-sm:max-w-none'
                        : 'w-[292px] max-w-[calc(100vw-24px)] p-[12px] max-sm:w-[calc(100vw-16px)] max-sm:max-w-none'
                    }
                  >
                    <LazyColorPickerBody
                      label={cp().label}
                      hex={cp().hex}
                      alpha={cp().alpha}
                      alphaValue={cp().alphaValue}
                      showBottomClose={isMobileViewport() && mobileTooltipPlacement() === 'bottom'}
                      onClose={() => theme.closePopover()}
                      onChange={(h, a) => handleColorChange(colorPop(), h, a)}
                      onCommit={(h, a) => handleColorCommit(colorPop(), h, a)}
                    />
                  </Popover>
                );
              }}
            </Show>
          </Show>
        </Loading>
      )}
    </Show>
  );
};
