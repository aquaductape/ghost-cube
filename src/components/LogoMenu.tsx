// Logo customization sub-menu: Show toggle, Auto contrast toggle, Solid ink color,
// Transparent vinyl area color + reset button, and Outline strength slider (0%–200%).

import { Show, createMemo, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { hexAlpha, stripHexAlpha } from '../textures/color';
import { autoLogoColorForCustom, normalizeLogoOutline } from '../renderer';
import { AppContext } from '../state/app-context';
import { ColorDot } from '../ui/ColorDot';
import { ChevronLeftIcon, CloseIcon } from '../ui/icons';
import { BTN_COLOR_PICK, BTN_ICON, BTN_PILL, ariaBool } from '../ui/styles';

export const LogoMenu: VoidComponent = () => {
  const { theme } = useContext(AppContext);
  let logoPickEl: HTMLButtonElement | undefined;
  let filmPickEl: HTMLButtonElement | undefined;

  const effectiveLogo = createMemo(() => (
    theme.custom.logoColor ?? autoLogoColorForCustom(theme.custom)
  ));

  const outlinePct = createMemo(() => Math.round((theme.custom.logoOutline ?? 1) * 100));

  const isSolidOpen = createMemo(() => {
    const pop = theme.activePopover();
    return pop?.kind === 'color' && pop.target === 'logo';
  });

  const isFilmOpen = createMemo(() => {
    const pop = theme.activePopover();
    return pop?.kind === 'color' && pop.target === 'logo-film';
  });

  const toggleSolidPicker = (): void => {
    if (!theme.custom.logo || !logoPickEl) return;
    if (isSolidOpen()) {
      theme.closePopover();
      return;
    }
    const logoHex = effectiveLogo();
    theme.openPopover({
      kind: 'color',
      target: 'logo',
      anchor: logoPickEl,
      label: 'Solid logo',
      hex: stripHexAlpha(logoHex),
      alpha: true,
      alphaValue: hexAlpha(logoHex),
    });
  };

  const toggleFilmPicker = (): void => {
    if (!theme.custom.logo || !filmPickEl) return;
    if (isFilmOpen()) {
      theme.closePopover();
      return;
    }
    const filmHex = theme.custom.logoFilmColor;
    theme.openPopover({
      kind: 'color',
      target: 'logo-film',
      anchor: filmPickEl,
      label: 'Transparent area',
      hex: filmHex ? stripHexAlpha(filmHex) : theme.lastLogoFilmRgb(),
      alpha: true,
      alphaValue: filmHex ? hexAlpha(filmHex) : 0,
    });
  };

  return (
    <div class="menu-view menu-logo flex flex-col flex-nowrap items-stretch gap-[8px] w-[min(450px,calc(100vw-54px))] max-sm:w-auto min-w-0 max-w-full">
      <div class="flex items-center gap-[8px] min-w-0 max-sm:flex-wrap max-sm:gap-y-[6px]">
        <button
          id="logo-back"
          type="button"
          class={BTN_ICON}
          aria-label="Back to color editor"
          title="Back (Esc)"
          onClick={() => theme.setMenuView('colors')}
        >
          <ChevronLeftIcon />
        </button>

        <span class="text-[0.86rem] font-semibold text-ink mr-auto pl-[2px] whitespace-nowrap">Logo</span>

        <button
          type="button"
          id="custom-logo"
          class={BTN_PILL}
          aria-pressed={ariaBool(theme.custom.logo)}
          title="Show or hide logos on cube"
          onClick={() => {
            if (theme.theme() !== 'custom') theme.applyTheme('custom');
            theme.applyCustom({ logo: !theme.custom.logo });
          }}
        >
          Show
        </button>

        <button
          type="button"
          id="logo-color-auto"
          class={BTN_PILL}
          disabled={!theme.custom.logo}
          aria-pressed={ariaBool(theme.custom.logo && theme.custom.logoColor === null)}
          title="Automatically contrast logo color against surface"
          onClick={() => {
            if (!theme.custom.logo) return;
            if (theme.theme() !== 'custom') theme.applyTheme('custom');
            if (theme.custom.logoColor === null) {
              theme.applyCustom({ logoColor: autoLogoColorForCustom(theme.custom) }, { immediateFavicon: false });
            } else {
              theme.applyCustom({ logoColor: null }, { immediateFavicon: false });
            }
          }}
        >
          Auto contrast
        </button>
      </div>

      <div class="flex flex-wrap items-center gap-[8px] min-w-0">
        <button
          ref={(el) => { logoPickEl = el; }}
          type="button"
          id="logo-pick"
          data-popover-trigger="true"
          disabled={!theme.custom.logo}
          data-disabled={String(!theme.custom.logo)}
          aria-haspopup="dialog"
          aria-expanded={ariaBool(isSolidOpen())}
          title={theme.custom.logoColor ? `Logo solid color (${theme.custom.logoColor})` : 'Color on logo sticker solid mark (auto contrast)'}
          class={BTN_COLOR_PICK}
          onClick={toggleSolidPicker}
        >
          <ColorDot id="logo-dot" color={effectiveLogo()} />
          <span>Solid</span>
        </button>

        <div class="inline-flex items-center gap-[4px] flex-none">
          <button
            ref={(el) => { filmPickEl = el; }}
            type="button"
            id="logo-film-pick"
            data-popover-trigger="true"
            disabled={!theme.custom.logo}
            data-disabled={String(!theme.custom.logo)}
            aria-haspopup="dialog"
            aria-expanded={ariaBool(isFilmOpen())}
            title={
              theme.custom.logoFilmColor
                ? `Logo transparent area color (${theme.custom.logoFilmColor})`
                : 'Color on logo sticker transparent area (clear)'
            }
            class={BTN_COLOR_PICK}
            onClick={toggleFilmPicker}
          >
            <ColorDot id="logo-film-dot" color={theme.custom.logoFilmColor ?? 'transparent'} />
            <span>Transparent</span>
          </button>

          <Show when={theme.custom.logo && Boolean(theme.custom.logoFilmColor)}>
            <button
              type="button"
              id="logo-film-clear"
              aria-label="Clear transparent area color"
              title="Reset transparent area to clear vinyl"
              class="grid place-items-center w-[24px] h-[24px] p-0 rounded-[6px] border border-line bg-well text-muted flex-none cursor-pointer transition-colors duration-150 hover:text-ink hover:border-line-strong"
              onClick={() => {
                if (theme.theme() !== 'custom') theme.applyTheme('custom');
                theme.applyCustom({ logoFilmColor: null }, { immediateFavicon: false });
              }}
            >
              <CloseIcon />
            </button>
          </Show>
        </div>

        <label
          id="logo-outline-field"
          for="logo-outline"
          data-disabled={String(!theme.custom.logo)}
          title="Logo sticker outline strength (0%–200%, double-click to reset)"
          class={[
            'inline-flex items-center gap-[8px] h-[34px] px-[10px] border border-line rounded-[8px] bg-well flex-[1_1_160px] min-w-[152px] transition-opacity duration-180',
            { 'opacity-[0.38] pointer-events-none': !theme.custom.logo },
          ]}
          onDblClick={() => {
            if (!theme.custom.logo) return;
            if (theme.theme() !== 'custom') theme.applyTheme('custom');
            theme.applyCustom({ logoOutline: null }, { immediateFavicon: false });
          }}
        >
          <span class="text-[0.78rem] font-[550] text-muted whitespace-nowrap">Outline</span>
          <input
            type="range"
            id="logo-outline"
            min="0"
            max="200"
            step="5"
            value={outlinePct()}
            disabled={!theme.custom.logo}
            aria-label="Sticker outline strength"
            class="flex-1 min-w-[60px] h-[4px] m-0 accent-[var(--ink)] cursor-pointer"
            onInput={(event) => {
              if (theme.theme() !== 'custom') theme.applyTheme('custom');
              const next = normalizeLogoOutline(Number(event.currentTarget.value) / 100);
              theme.applyCustom({ logoOutline: next }, { immediateFavicon: false });
            }}
          />
          <span id="logo-outline-val" class="text-[0.74rem] tabular-nums font-[550] text-ink min-w-[34px] text-right">
            {outlinePct()}%
          </span>
        </label>
      </div>
    </div>
  );
};
