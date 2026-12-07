// Temporary Phase 3 adapter bridging ThemeStore's activePopover signal to the
// existing lazy color-picker.ts and face-align-popover.ts modules.
// Replaced completely by native Solid ColorPicker.tsx and FaceAlignPopover.tsx in Phase 4.

import { createEffect, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { hexAlpha, stripHexAlpha, withHexAlpha } from '../color';
import { autoLogoColorForCustom } from '../renderer';
import { AppContext } from '../state/app-context';
import type { PickerTarget } from '../state/theme-store';

type PickerModule = typeof import('../color-picker');
type FaceAlignModule = typeof import('../face-align-popover');

export const LegacyPopoverBridge: VoidComponent = () => {
  const { engine, theme } = useContext(AppContext);

  let pickerMod: PickerModule | null = null;
  let pickerPromise: Promise<PickerModule> | null = null;
  let alignMod: FaceAlignModule | null = null;
  let alignPromise: Promise<FaceAlignModule> | null = null;
  let reqSeq = 0;

  const loadPicker = (): Promise<PickerModule> => {
    if (!pickerPromise) {
      pickerPromise = import('../color-picker').then((m) => {
        pickerMod = m;
        return m;
      });
    }
    return pickerPromise;
  };

  const loadAlign = (): Promise<FaceAlignModule> => {
    if (!alignPromise) {
      alignPromise = import('../face-align-popover').then((m) => {
        alignMod = m;
        return m;
      });
    }
    return alignPromise;
  };

  const liveColorMeta = (target: PickerTarget): { hex: string; label: string; alphaValue: number } => {
    const c = theme.custom;
    if (target === 'finish') {
      return { hex: stripHexAlpha(c.stickers), label: 'Finish', alphaValue: 1 };
    }
    if (target === 'stickers') {
      return { hex: stripHexAlpha(c.stickers), label: c.metallic ? 'Finish' : 'Stickers', alphaValue: hexAlpha(c.stickers) };
    }
    if (target === 'plastic') {
      return { hex: stripHexAlpha(c.plastic), label: 'Body', alphaValue: hexAlpha(c.plastic) };
    }
    if (target === 'logo-film') {
      const filmHex = c.logoFilmColor;
      return {
        hex: filmHex ? stripHexAlpha(filmHex) : theme.lastLogoFilmRgb(),
        label: 'Transparent area',
        alphaValue: filmHex ? hexAlpha(filmHex) : 0,
      };
    }
    const logoHex = c.logoColor ?? autoLogoColorForCustom(c);
    return { hex: stripHexAlpha(logoHex), label: 'Solid logo', alphaValue: hexAlpha(logoHex) };
  };

  onSettled(() => {
    const prefetch = (): void => {
      void loadPicker();
      void loadAlign();
    };
    theme.prefetchCallbacks.add(prefetch);
    return () => {
      theme.prefetchCallbacks.delete(prefetch);
      pickerMod?.closeColorPicker();
      alignMod?.closeFaceAlignPopover();
    };
  });

  // Open/close legacy popovers when activePopover changes.
  createEffect(
    () => theme.activePopover(),
    (pop) => {
      const seq = ++reqSeq;
      if (!pop) {
        pickerMod?.closeColorPicker();
        alignMod?.closeFaceAlignPopover();
        return;
      }

      if (pop.kind === 'face-align') {
        pickerMod?.closeColorPicker();
        void loadAlign().then((mod) => {
          if (seq !== reqSeq) return;
          mod.openFaceAlignPopover({
            target: pop.target,
            anchor: pop.anchor,
            puzzle: engine.cube.puzzle,
            custom: theme.getCustomSnapshot(),
            imageSizes: engine.cube.renderer.customImageSizes,
            onUpdate: (patch) => {
              if (theme.theme() !== 'custom') theme.applyTheme('custom');
              theme.applyCustom(patch, { immediateFavicon: false });
            },
            onClose: () => {
              theme.refreshFavicon(true);
              if (theme.activePopover()?.kind === 'face-align') theme.closePopover();
            },
          });
        });
        return;
      }

      alignMod?.closeFaceAlignPopover();
      void loadPicker().then((mod) => {
        if (seq !== reqSeq) return;
        const target = pop.target;
        let filmAutoOpaque = target === 'logo-film' && !theme.getCustomSnapshot().logoFilmColor;
        let filmPrevHex = pop.hex.toLowerCase();
        let filmPrevAlpha = pop.alphaValue;

        mod.openColorPicker({
          target,
          anchor: pop.anchor,
          label: pop.label,
          hex: pop.hex,
          alpha: pop.alpha,
          alphaValue: pop.alphaValue,
          onChange: (hex, alpha) => {
            if (pop.onChange) {
              pop.onChange(hex, alpha);
              return;
            }
            if (theme.theme() !== 'custom') theme.applyTheme('custom');
            const value = pop.alpha ? withHexAlpha(hex, alpha) : stripHexAlpha(hex);
            if (target === 'finish') {
              theme.applyCustom({ stickers: value }, { immediateFavicon: false });
            } else if (target === 'stickers') {
              theme.applyCustom({ stickers: value, stickerCss: null, stickerAlign: false, stickerFaceRot: null, stickerInset: false }, { immediateFavicon: false });
            } else if (target === 'plastic') {
              theme.applyCustom({ plastic: value, plasticCss: null, plasticAlign: false, plasticFaceRot: null }, { immediateFavicon: false });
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
          },
          onCommit: (hex, alpha) => {
            if (pop.onCommit) pop.onCommit(hex, alpha);
            else theme.refreshFavicon(true);
          },
          onClose: () => {
            const cur = theme.activePopover();
            if (cur?.kind === 'color' && cur.target === target) theme.closePopover();
          },
        });
      });
    },
  );

  // Keep open color picker synced when theme/custom changes externally (console, saved swatch, clear).
  createEffect(
    () => {
      const pop = theme.activePopover();
      if (!pop || pop.kind !== 'color' || pop.target === 'inset-stop') return null;
      return liveColorMeta(pop.target);
    },
    (meta) => {
      if (!meta || !pickerMod?.getActivePickerTarget()) return;
      pickerMod.syncColorPicker(meta.hex, meta.label, meta.alphaValue);
    },
  );

  // Keep open face-align popover synced when custom face rotations/patterns change.
  createEffect(
    () => {
      const pop = theme.activePopover();
      if (!pop || pop.kind !== 'face-align') return null;
      void theme.patternRevision();
      return {
        target: pop.target,
        stickerAlign: theme.custom.stickerAlign,
        stickerFaceRot: theme.custom.stickerFaceRot ? theme.custom.stickerFaceRot.join(',') : '',
        plasticAlign: theme.custom.plasticAlign,
        plasticFaceRot: theme.custom.plasticFaceRot ? theme.custom.plasticFaceRot.join(',') : '',
      };
    },
    (info) => {
      if (!info || !alignMod?.isFaceAlignPopoverOpen()) return;
      alignMod.syncFaceAlignPopover(info.target, theme.getCustomSnapshot(), engine.cube.renderer.customImageSizes);
    },
  );

  return null;
};
