// Custom colors menu: saved swatches strip, Save & Pinned actions,
// Stickers/Finish, Body, Metallic toggle, Logo navigation button, and Share link.

import { For, Show, createEffect, createMemo, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { stripHexAlpha } from '../textures/color';
import { autoLogoColorForCustom, encodeCustomTheme } from '../renderer';
import { AppContext } from '../state/app-context';
import { shortCode } from '../state/theme-store';
import { ColorDot } from '../ui/ColorDot';
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, MoreVertIcon, PinIcon, PlusIcon, ShareIcon } from '../ui/icons';
import { ScrollStrip } from '../ui/ScrollStrip';
import { SwatchOrb } from '../ui/SwatchOrb';
import { BTN_CHIP_PILL, BTN_COLOR_PICK, BTN_ICON, BTN_PILL, MENU_LABEL, ariaBool } from '../ui/styles';

export const ColorsMenu: VoidComponent = () => {
  const { engine, cube, theme } = useContext(AppContext);
  let stickersPickEl: HTMLButtonElement | undefined;

  const currentCode = createMemo(() => encodeCustomTheme(theme.custom));

  const activeSavedCode = createMemo(() => {
    if (theme.theme() !== 'custom') return null;
    const code = currentCode();
    return theme.savedColors().some((item) => item.code === code) ? code : null;
  });

  const savedWatchKey = createMemo(() => theme.savedColors().map((item) => item.code).join(','));

  const alreadySaved = createMemo(() => (
    theme.theme() !== 'custom'
    || theme.savedColors().some((item) => item.code === currentCode())
  ));

  const saveTitle = () => (
    theme.theme() !== 'custom'
      ? 'Built-in finish (edit any option to save a custom color)'
      : alreadySaved()
        ? 'Current color is already saved'
        : 'Save current custom color'
  );

  const effectiveLogo = createMemo(() => (
    theme.custom.logoColor ?? autoLogoColorForCustom(theme.custom)
  ));

  const stickerPattern = createMemo(() => (
    !theme.custom.metallic ? (theme.custom.stickerCss?.trim() || null) : null
  ));

  const plasticPattern = createMemo(() => (
    !theme.custom.metallic ? (theme.custom.plasticCss?.trim() || null) : null
  ));

  const isFinishPickerOpen = createMemo(() => {
    const pop = theme.activePopover();
    return pop?.kind === 'color' && pop.target === 'finish';
  });

  const scrollChipIntoView = (code: string, behavior: ScrollBehavior): void => {
    const list = document.getElementById('saved-list');
    if (!list || list.scrollWidth <= list.clientWidth + 1) return;
    const chips = list.querySelectorAll<HTMLElement>('.saved-chip');
    let target: HTMLElement | undefined;
    for (const chip of chips) {
      if (chip.dataset.code === code) {
        target = chip;
        break;
      }
    }
    if (!target) return;
    const listRect = list.getBoundingClientRect();
    const chipRect = target.getBoundingClientRect();
    const chipLeft = chipRect.left - listRect.left + list.scrollLeft;
    const chipRight = chipLeft + chipRect.width;
    const viewLeft = list.scrollLeft;
    const viewRight = viewLeft + list.clientWidth;
    // Keep clear of ScrollStrip's 18px left/right edge fade masks.
    const pad = 20;
    if (chipLeft < viewLeft + pad) {
      list.scrollTo({ left: Math.max(0, chipLeft - pad), behavior });
    } else if (chipRight > viewRight - pad) {
      list.scrollTo({
        left: Math.min(list.scrollWidth - list.clientWidth, chipRight - list.clientWidth + pad),
        behavior,
      });
    }
  };

  let hasMounted = false;
  createEffect(
    () => ({ code: activeSavedCode(), order: savedWatchKey() }),
    ({ code }) => {
      const behavior: ScrollBehavior = hasMounted ? 'smooth' : 'instant';
      hasMounted = true;
      if (!code) return;
      const raf = requestAnimationFrame(() => scrollChipIntoView(code, behavior));
      return () => cancelAnimationFrame(raf);
    },
  );

  onSettled(() => {
    const list = document.getElementById('saved-list');
    if (!list) return;
    const onScroll = (): void => {
      if (theme.activePopover()?.kind === 'saved-menu') theme.closePopover();
    };
    list.addEventListener('scroll', onScroll, { passive: true });
    return () => list.removeEventListener('scroll', onScroll);
  });

  const handleSave = (): void => {
    if (theme.saveCurrent()) {
      cube.say('Custom color saved.');
    }
  };

  const handleStickersClick = (): void => {
    if (!theme.custom.metallic) {
      theme.openSurfaceMenu('stickers');
      return;
    }
    if (isFinishPickerOpen()) {
      theme.closePopover();
      return;
    }
    if (!stickersPickEl) return;
    theme.openPopover({
      kind: 'color',
      target: 'finish',
      anchor: stickersPickEl,
      label: 'Finish',
      hex: stripHexAlpha(theme.custom.stickers),
      alpha: false,
      alphaValue: 1,
    });
  };

  return (
    <div class="menu-view menu-colors flex flex-col flex-nowrap items-stretch gap-[8px] min-w-0 max-w-full">
      <div class="flex items-center gap-[8px] pb-[8px] border-b border-line min-h-[36px] max-sm:flex-wrap max-sm:gap-[6px]">
        <span class={MENU_LABEL}>Colors</span>

        <ScrollStrip
          id="saved-list"
          role="group"
          ariaLabel="Saved custom colors"
          class="gap-[6px] px-[2px] py-[4px]"
          watchKey={savedWatchKey()}
        >
          <Show
            when={theme.savedColors().length > 0}
            fallback={<span class="text-[0.78rem] text-muted whitespace-nowrap">None yet</span>}
          >
            <For each={theme.savedColors()}>
              {(item) => {
                const isActive = () => theme.theme() === 'custom' && item.code === currentCode();
                const isMenuOpen = () => {
                  const pop = theme.activePopover();
                  return pop?.kind === 'saved-menu' && pop.code === item.code;
                };
                const short = shortCode(item.code);
                return (
                  <div
                    class={[
                      'saved-chip inline-flex items-center gap-[3px] h-[28px] px-[4px] border rounded-full bg-surface flex-none transition-[border-color,box-shadow] duration-150',
                      isActive() ? 'border-ink shadow-[0_0_0_1px_var(--ink)]' : 'border-line',
                    ]}
                    data-code={item.code}
                    data-active={String(isActive())}
                  >
                    <button
                      type="button"
                      class="w-[20px] h-[20px] p-0 border-0 rounded-full bg-transparent grid place-items-center cursor-pointer transition-transform duration-150 hover:scale-[1.08]"
                      aria-label={`Apply saved color ${short}`}
                      title={`Apply ${short}`}
                      onClick={() => {
                        theme.applySavedColor(item.code);
                        scrollChipIntoView(item.code, 'smooth');
                      }}
                    >
                      <SwatchOrb
                        puzzle={engine.cube.puzzle}
                        spec={item}
                        imageSizes={engine.cube.renderer.customImageSizes}
                        revision={theme.patternRevision()}
                      />
                    </button>
                    <button
                      type="button"
                      data-popover-trigger="true"
                      aria-haspopup="menu"
                      aria-expanded={ariaBool(isMenuOpen())}
                      class={[
                        'grid place-items-center w-[20px] h-[20px] p-0 border-0 rounded-full cursor-pointer transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1',
                        isMenuOpen()
                          ? 'bg-well text-ink'
                          : 'bg-transparent text-muted hover:bg-well hover:text-ink',
                      ]}
                      aria-label={`Options for saved color ${short}`}
                      title="Saved color options"
                      onClick={(ev) => {
                        if (isMenuOpen()) {
                          theme.closePopover();
                          return;
                        }
                        theme.openPopover({
                          kind: 'saved-menu',
                          code: item.code,
                          anchor: ev.currentTarget,
                        });
                      }}
                    >
                      <MoreVertIcon class="w-[13px] h-[13px]" />
                    </button>
                  </div>
                );
              }}
            </For>
          </Show>
        </ScrollStrip>

        <button
          id="colors-save"
          type="button"
          class={BTN_CHIP_PILL}
          disabled={alreadySaved()}
          title={saveTitle()}
          onClick={handleSave}
        >
          <PlusIcon />
          <span>{alreadySaved() ? 'Saved' : 'Save'}</span>
        </button>

        <button
          id="colors-pins"
          type="button"
          class={BTN_CHIP_PILL}
          aria-label="Edit pinned main menu colors"
          title="Choose and arrange the 3 main menu colors"
          onClick={() => theme.setMenuView('pins')}
        >
          <PinIcon />
          <span>Pinned</span>
        </button>
      </div>

      <div class="flex flex-wrap justify-center items-center gap-x-[12px] gap-y-[8px]">
        <button
          id="colors-back"
          type="button"
          class={BTN_ICON}
          aria-label="Back to controls"
          title="Back (Esc)"
          onClick={() => theme.setMenuView('main')}
        >
          <ChevronLeftIcon />
        </button>

        <div class="flex flex-wrap items-center justify-center gap-[8px]" role="group" aria-label="Custom cube colors">
          <button
            ref={(el) => { stickersPickEl = el; }}
            type="button"
            id="stickers-pick"
            data-popover-trigger={theme.custom.metallic ? 'true' : undefined}
            aria-haspopup={theme.custom.metallic ? 'dialog' : undefined}
            aria-expanded={theme.custom.metallic ? ariaBool(isFinishPickerOpen()) : undefined}
            title={theme.custom.metallic ? 'Choose metallic finish color' : 'Edit stickers color or pattern'}
            class={[BTN_COLOR_PICK, 'group/nav !pr-[7px]', { 'nav-pick': !theme.custom.metallic }]}
            onClick={handleStickersClick}
          >
            <ColorDot
              id="stickers-dot"
              color={theme.custom.metallic ? stripHexAlpha(theme.custom.stickers) : theme.custom.stickers}
              cssPattern={stickerPattern()}
              inset={Boolean(theme.custom.stickerInset)}
              backingColor={theme.custom.plastic}
              idPrefix="dot-st"
              imageSizes={engine.cube.renderer.customImageSizes}
              revision={theme.patternRevision()}
            />
            <span
              class="inline-grid items-center text-left"
              id="stickers-label"
              data-alt={String(theme.custom.metallic)}
            >
              <span
                class={['col-start-1 row-start-1', { invisible: theme.custom.metallic }]}
                aria-hidden={ariaBool(theme.custom.metallic)}
              >
                Stickers
              </span>
              <span
                class={['col-start-1 row-start-1', { invisible: !theme.custom.metallic }]}
                aria-hidden={ariaBool(!theme.custom.metallic)}
              >
                Finish
              </span>
            </span>
            <ChevronRightIcon
              class={
                theme.custom.metallic
                  ? 'w-[11px] h-[11px] -ml-[1px] flex-none text-muted invisible opacity-0 transition-[transform,color,opacity] duration-150'
                  : 'w-[11px] h-[11px] -ml-[1px] flex-none text-muted transition-[transform,color,opacity] duration-150 group-hover/nav:text-ink group-hover/nav:translate-x-[1.5px]'
              }
            />
          </button>

          <button
            type="button"
            id="body-pick"
            disabled={theme.custom.metallic}
            data-disabled={String(theme.custom.metallic)}
            title="Edit body color or pattern"
            class={[BTN_COLOR_PICK, 'group/nav nav-pick !pr-[7px]']}
            onClick={() => theme.openSurfaceMenu('plastic')}
          >
            <ColorDot
              id="plastic-dot"
              color={theme.custom.plastic}
              cssPattern={plasticPattern()}
              isPlastic
              idPrefix="dot-pl"
              imageSizes={engine.cube.renderer.customImageSizes}
              revision={theme.patternRevision()}
            />
            <span>Body</span>
            <ChevronRightIcon class="w-[11px] h-[11px] -ml-[1px] flex-none text-muted transition-[transform,color,opacity] duration-150 group-hover/nav:group-enabled/nav:text-ink group-hover/nav:group-enabled/nav:translate-x-[1.5px]" />
          </button>

          <button
            id="custom-metallic"
            type="button"
            class={BTN_PILL}
            aria-pressed={ariaBool(theme.custom.metallic)}
            title="Toggle mirror-plated metallic finish"
            onClick={() => {
              if (theme.theme() !== 'custom') theme.applyTheme('custom');
              theme.applyCustom({ metallic: !theme.custom.metallic });
            }}
          >
            Metallic
          </button>
        </div>

        <Show when={cube.hasLogos()}>
          <div
            class="flex items-center gap-[6px] pl-[11px] border-l border-line max-sm:pl-0 max-sm:border-l-0"
            role="group"
            aria-label="Logo customization"
          >
            <button
              type="button"
              id="logo-nav"
              data-off={String(!theme.custom.logo)}
              title="Customize cube logos"
              class={[BTN_COLOR_PICK, 'group/nav nav-pick !pr-[7px]']}
              onClick={() => theme.setMenuView('logo')}
            >
              <ColorDot
                id="logo-nav-dot"
                color={effectiveLogo()}
                class={!theme.custom.logo ? 'opacity-[0.32]' : undefined}
              />
              <span>Logo</span>
              <ChevronRightIcon class="w-[11px] h-[11px] -ml-[1px] flex-none text-muted transition-[transform,color,opacity] duration-150 group-hover/nav:text-ink group-hover/nav:translate-x-[1.5px]" />
            </button>
          </div>
        </Show>

        <div class="flex items-center gap-[6px] pl-[11px] border-l border-line max-sm:pl-0 max-sm:border-l-0">
          <button
            id="colors-share"
            type="button"
            data-copied={theme.shareCopied() ? 'true' : undefined}
            aria-label={cube.size() !== '3x3' ? `Share ${cube.size().replaceAll('x', '×')} color link` : 'Share color code'}
            title={cube.size() !== '3x3' ? `Copy ${cube.size().replaceAll('x', '×')} color share link` : 'Copy color share link'}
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
        </div>
      </div>
    </div>
  );
};
