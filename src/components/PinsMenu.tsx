// Pins customization sub-menu: 3-slot live main-menu mirror with drag-to-reorder,
// drag-from-shelf to pin, keyboard arrow reordering, and click-to-assign fallback.

import { For, Show, createEffect, createMemo, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { Portal } from '@solidjs/web';
import { BUILTIN_CUSTOM_BASES } from '../renderer';
import type { CustomTheme } from '../renderer';
import { AppContext } from '../state/app-context';
import { BUILTIN_THEMES } from '../state/theme-store';
import type { BuiltinTheme } from '../state/theme-store';
import { ChevronLeftIcon } from '../ui/icons';
import { ScrollStrip } from '../ui/ScrollStrip';
import { SwatchOrb } from '../ui/SwatchOrb';
import { BTN_ICON, MENU_LABEL } from '../ui/styles';

interface DragState {
  spec: BuiltinTheme | CustomTheme;
  x: number;
  y: number;
  sourceKind: 'slot' | 'shelf';
  sourceSlotIndex: number;
  sourceId: string;
  dropTarget: number | null;
}

export const PinsMenu: VoidComponent = () => {
  const { engine, theme } = useContext(AppContext);
  let mainRowEl: HTMLDivElement | undefined;
  let slotsEl: HTMLDivElement | undefined;
  let hintEl: HTMLSpanElement | undefined;

  const [selectedSlot, setSelectedSlot] = createSignal<number | null>(null);
  const [selectedShelf, setSelectedShelf] = createSignal<string | null>(null);
  const [drag, setDrag] = createSignal<DragState | null>(null);
  const [hintHidden, setHintHidden] = createSignal(false);

  const customDotColor = createMemo(() => {
    const t = theme.theme();
    return t === 'custom' ? theme.custom.stickers : BUILTIN_CUSTOM_BASES[t].stickers;
  });

  const hintText = createMemo(() => {
    const slot = selectedSlot();
    if (slot !== null) return `Pick a swatch for slot ${slot + 1}`;
    if (selectedShelf() !== null) return 'Click a slot above to pin';
    return 'Drag to arrange';
  });

  const clearSelection = (): void => {
    setSelectedSlot(null);
    setSelectedShelf(null);
  };

  const syncHintFit = (): void => {
    const row = mainRowEl;
    const hint = hintEl;
    if (!row || !hint) return;
    // Measure unhidden layout width so slide-in transform never skews overflow checks.
    hint.style.display = '';
    const overflows = hint.scrollWidth > hint.clientWidth + 1 || row.scrollWidth > row.clientWidth + 1;
    setHintHidden(overflows);
  };

  createEffect(
    () => hintText(),
    () => { requestAnimationFrame(syncHintFit); },
  );

  onSettled(() => {
    const ro = new ResizeObserver(syncHintFit);
    ro.observe(document.documentElement);
    requestAnimationFrame(syncHintFit);
    return () => ro.disconnect();
  });

  const hitSlot = (x: number, y: number): number | null => {
    if (!slotsEl) return null;
    const slots = slotsEl.querySelectorAll<HTMLElement>('.pin-slot');
    let best: number | null = null;
    let bestDist = Infinity;
    slots.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const pad = 10;
      if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) {
        const dist = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
    });
    return best;
  };

  const startPinDrag = (
    event: PointerEvent,
    source: { kind: 'slot'; index: number; id: string } | { kind: 'shelf'; id: string },
  ): void => {
    if (event.button !== 0) return;
    const spec = theme.orbSpecFor(source.id);
    if (!spec) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;
    let currentSlotIndex = source.kind === 'slot' ? source.index : -1;
    let dropTargetIndex: number | null = null;

    const onMove = (e: PointerEvent): void => {
      if (!dragging) {
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.hypot(dx, dy) < 4) return;
        // On touchscreens, let horizontal swipes on the swatch shelf scroll natively.
        if (source.kind === 'shelf' && e.pointerType === 'touch' && Math.abs(dx) > Math.abs(dy) * 1.1) {
          finish(false);
          return;
        }
        dragging = true;
        clearSelection();
      }
      e.preventDefault();
      const hit = hitSlot(e.clientX, e.clientY);
      if (source.kind === 'slot') {
        if (hit !== null && hit !== currentSlotIndex) {
          theme.reorderMainSlots(currentSlotIndex, hit);
          currentSlotIndex = hit;
        }
      } else {
        dropTargetIndex = hit;
      }
      setDrag({
        spec,
        x: e.clientX,
        y: e.clientY,
        sourceKind: source.kind,
        sourceSlotIndex: currentSlotIndex,
        sourceId: source.id,
        dropTarget: source.kind === 'shelf' ? dropTargetIndex : null,
      });
    };

    const finish = (commit: boolean): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      setDrag(null);
      if (!dragging) return;
      const swallow = (clickEvent: MouseEvent): void => {
        clickEvent.stopPropagation();
        clickEvent.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 50);

      if (commit && source.kind === 'shelf' && dropTargetIndex !== null) {
        theme.placeInSlot(dropTargetIndex, source.id);
      }
    };

    const onUp = (): void => finish(true);
    const onCancel = (): void => finish(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const renderShelfSwatch = (id: string, spec: BuiltinTheme | CustomTheme) => {
    const slotIdx = () => theme.mainSlots().indexOf(id);
    const label = () => theme.labelForId(id);
    const isDragging = () => {
      const d = drag();
      return d?.sourceKind === 'shelf' && d.sourceId === id;
    };
    const isSelected = () => selectedShelf() === id;

    return (
      <button
        type="button"
        draggable={false}
        data-id={id}
        data-dragging={isDragging() ? 'true' : undefined}
        data-selected={isSelected() ? 'true' : undefined}
        aria-label={slotIdx() !== -1 ? `${label()} (pinned in slot ${slotIdx() + 1})` : `${label()} (drag or click to pin)`}
        title={slotIdx() !== -1 ? `${label()} — Main slot ${slotIdx() + 1}` : `${label()} — drag onto a slot above`}
        class={[
          'shelf-swatch relative w-[24px] h-[24px] p-0 border-0 rounded-full bg-transparent grid place-items-center flex-none cursor-grab active:cursor-grabbing touch-pan-x select-none transition-[transform,box-shadow,opacity] duration-150 hover:scale-110 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2',
          {
            'opacity-[0.35] scale-[0.92]': isDragging(),
            'shadow-[0_0_0_2px_var(--surface),0_0_0_3.75px_var(--accent)]': isSelected(),
          },
        ]}
        onPointerDown={(e) => startPinDrag(e, { kind: 'shelf', id })}
        onClick={() => {
          const targetSlot = selectedSlot();
          if (targetSlot !== null) {
            clearSelection();
            theme.placeInSlot(targetSlot, id);
            return;
          }
          setSelectedShelf((prev) => (prev === id ? null : id));
        }}
      >
        <SwatchOrb
          puzzle={engine.cube.puzzle}
          spec={spec}
          imageSizes={engine.cube.renderer.customImageSizes}
          revision={theme.patternRevision()}
        />
        <Show when={slotIdx() !== -1}>
          <span
            aria-hidden="true"
            class="slot-badge absolute -right-[3px] -bottom-[3px] w-[13px] h-[13px] rounded-full bg-ink text-ink-inverse shadow-[0_0_0_1.5px_var(--panel)] text-[0.58rem] font-bold leading-[13px] text-center pointer-events-none"
          >
            {slotIdx() + 1}
          </span>
        </Show>
      </button>
    );
  };

  return (
    <div class="menu-view menu-pins flex flex-col flex-nowrap items-stretch gap-[8px] min-w-0 max-w-full">
      <div
        ref={(el) => { mainRowEl = el; }}
        class="pin-main-row flex items-center gap-[10px] pb-[8px] border-b border-line min-w-0 max-w-full"
      >
        <button
          id="pins-back"
          type="button"
          class={BTN_ICON}
          aria-label="Back to color editor"
          title="Back (Esc)"
          onClick={() => theme.setMenuView('colors')}
        >
          <ChevronLeftIcon />
        </button>

        <div
          class="pin-mirror inline-flex items-center gap-[8px] py-[5px] pr-[10px] pl-[12px] max-sm:px-[10px] border border-line rounded-full bg-well"
          aria-label="Main menu color slots"
        >
          <span class={MENU_LABEL}>Colors</span>
          <div
            ref={(el) => { slotsEl = el; }}
            id="pin-slots"
            class="inline-flex items-center gap-[8px]"
            role="group"
            aria-label="3 main menu color slots (drag to rearrange)"
          >
            <For each={theme.mainSlots()} keyed={false}>
              {(id, index) => {
                const spec = createMemo(() => theme.orbSpecFor(id()));
                const isDragging = () => {
                  const d = drag();
                  return d?.sourceKind === 'slot' && d.sourceSlotIndex === index;
                };
                const isDropTarget = () => {
                  const d = drag();
                  return d?.sourceKind === 'shelf' && d.dropTarget === index;
                };
                const isAccepting = () => {
                  const d = drag();
                  return (d?.sourceKind === 'shelf' && d.dropTarget !== index)
                    || (selectedShelf() !== null && selectedSlot() === null);
                };
                const isSelected = () => selectedSlot() === index;
                const label = () => theme.labelForId(id());

                return (
                  <button
                    type="button"
                    draggable={false}
                    data-slot={String(index)}
                    data-id={id()}
                    data-dragging={isDragging() ? 'true' : undefined}
                    data-selected={isSelected() ? 'true' : undefined}
                    data-accepting={isAccepting() ? 'true' : undefined}
                    data-drop-target={isDropTarget() ? 'true' : undefined}
                    aria-label={`Main menu slot ${index + 1}: ${label()}`}
                    title={`Slot ${index + 1}: ${label()} (drag to rearrange)`}
                    class={[
                      'pin-slot relative w-[26px] h-[26px] p-0 border-0 rounded-full bg-transparent grid place-items-center cursor-grab active:cursor-grabbing touch-none select-none transition-[transform,box-shadow,opacity] duration-150 hover:scale-[1.09] focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2',
                      {
                        'opacity-[0.28] scale-[0.92]': isDragging(),
                        'shadow-[0_0_0_1.5px_var(--well),0_0_0_3px_var(--line-strong)]': isAccepting() && !isDropTarget(),
                        'shadow-[0_0_0_2px_var(--well),0_0_0_3.75px_var(--accent)]': isSelected(),
                        'scale-[1.16] shadow-[0_0_0_2px_var(--well),0_0_0_4px_var(--accent)]': isDropTarget(),
                      },
                    ]}
                    onPointerDown={(e) => startPinDrag(e, { kind: 'slot', index, id: id() })}
                    onClick={() => {
                      const picked = selectedShelf();
                      if (picked !== null) {
                        clearSelection();
                        theme.placeInSlot(index, picked);
                        return;
                      }
                      setSelectedSlot((prev) => (prev === index ? null : index));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowLeft' && index > 0) {
                        e.preventDefault();
                        theme.reorderMainSlots(index, index - 1);
                        slotsEl?.querySelectorAll<HTMLElement>('.pin-slot')[index - 1]?.focus();
                      } else if (e.key === 'ArrowRight' && index < 2) {
                        e.preventDefault();
                        theme.reorderMainSlots(index, index + 1);
                        slotsEl?.querySelectorAll<HTMLElement>('.pin-slot')[index + 1]?.focus();
                      }
                    }}
                  >
                    <Show when={spec()}>
                      {(s) => (
                        <SwatchOrb
                          puzzle={engine.cube.puzzle}
                          spec={s()}
                          imageSizes={engine.cube.renderer.customImageSizes}
                          revision={theme.patternRevision()}
                        />
                      )}
                    </Show>
                  </button>
                );
              }}
            </For>
          </div>
          <span
            class="swatch custom mirror-wheel"
            aria-hidden="true"
            style={{ '--custom-dot': customDotColor() }}
          />
        </div>

        <span
          ref={(el) => { hintEl = el; }}
          id="pin-hint"
          hidden={hintHidden()}
          class="text-[0.74rem] text-muted whitespace-nowrap ml-auto flex-[0_1_auto] min-w-0 overflow-hidden"
        >
          {hintText()}
        </span>
      </div>

      <div class="flex items-center gap-[10px] min-h-[32px]">
        <span class={MENU_LABEL}>Swatches</span>
        <ScrollStrip
          id="pin-shelf"
          role="group"
          ariaLabel="Available swatches to pin"
          class="gap-[8px] px-[4px] py-[5px]"
          watchKey={theme.savedColors().length}
        >
          <For each={BUILTIN_THEMES}>
            {(name) => renderShelfSwatch(name, name)}
          </For>
          <Show when={theme.savedColors().length > 0}>
            <span class="w-px h-[16px] bg-line flex-none mx-[2px]" aria-hidden="true" />
            <For each={theme.savedColors()}>
              {(item) => renderShelfSwatch(item.code, item)}
            </For>
          </Show>
        </ScrollStrip>
      </div>

      <Show when={drag()}>
        {(d) => (
          <Portal mount={document.body}>
            <div
              class="drag-ghost fixed top-0 left-0 w-[28px] h-[28px] rounded-full pointer-events-none z-[1000] -translate-x-1/2 -translate-y-1/2 scale-[1.12] drop-shadow-[0_6px_14px_rgb(0_0_0/0.38)]"
              style={{ left: `${d().x}px`, top: `${d().y}px` }}
            >
              <SwatchOrb
                puzzle={engine.cube.puzzle}
                spec={d().spec}
                imageSizes={engine.cube.renderer.customImageSizes}
                revision={theme.patternRevision()}
              />
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
};
