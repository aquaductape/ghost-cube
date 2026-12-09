// Pins customization sub-menu: 3-slot live main-menu mirror with animated
// drag-to-reorder, elevated touch-friendly pin-mirror loupe above <nav> so
// fingers never occlude the slots, drag-from-shelf to pin, keyboard arrow
// reordering, and click-to-assign fallback.

import { For, Show, createEffect, createMemo, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { Portal } from '@solidjs/web';
import { clamp } from '../math';
import { BUILTIN_CUSTOM_BASES } from '../renderer';
import type { CustomTheme } from '../renderer';
import { AppContext } from '../state/app-context';
import { BUILTIN_THEMES } from '../state/theme-store';
import type { BuiltinTheme } from '../state/theme-store';
import { ChevronLeftIcon } from '../ui/icons';
import { ScrollStrip } from '../ui/ScrollStrip';
import { SwatchOrb } from '../ui/SwatchOrb';
import { BTN_ICON, MENU_LABEL } from '../ui/styles';

const SLOT_SIZE = 26;
const SLOT_GAP = 8;
const SLOT_PITCH = SLOT_SIZE + SLOT_GAP;        // 34px
const SLOTS_TRACK_W = SLOT_SIZE * 3 + SLOT_GAP * 2; // 94px

const LOUPE_SIZE = 34;
const LOUPE_GAP = 10;
const LOUPE_PITCH = LOUPE_SIZE + LOUPE_GAP;       // 44px
const LOUPE_TRACK_W = LOUPE_SIZE * 3 + LOUPE_GAP * 2; // 122px
const LOUPE_MARGIN = 8;
const LOUPE_EST_HALF_W = 108;
const TOUCH_GHOST_LIFT = 40;

interface DragState {
  spec: BuiltinTheme | CustomTheme;
  x: number;
  y: number;
  isTouch: boolean;
  sourceKind: 'slot' | 'shelf';
  sourceSlotIndex: number;
  sourceId: string;
  dropTarget: number | null;
  // Continuous normalized progress (0..2) along the 3-slot track for live slot glide.
  trackProgress: number;
  // Viewport center X (px) anchored to `.pin-mirror` and clamped inside viewport margins.
  loupeX: number;
  // Bottom offset (px from viewport bottom) to float the touch loupe cleanly above <nav>.
  loupeBottom: number;
}

export const PinsMenu: VoidComponent = () => {
  const { engine, theme } = useContext(AppContext);
  let mainRowEl: HTMLDivElement | undefined;
  let mirrorEl: HTMLDivElement | undefined;
  let slotsEl: HTMLDivElement | undefined;
  let loupeEl: HTMLDivElement | undefined;
  let loupeSlotsEl: HTMLDivElement | undefined;
  let hintEl: HTMLSpanElement | undefined;

  const [selectedSlot, setSelectedSlot] = createSignal<number | null>(null);
  const [selectedShelf, setSelectedShelf] = createSignal<string | null>(null);
  const [drag, setDrag] = createSignal<DragState | null>(null);
  const [hintHidden, setHintHidden] = createSignal(false);

  // Stable-order list of the 3 active slot IDs so DOM nodes stay in place while
  // CSS `transform: translateX(...)` smoothly animates every slot reorder.
  const stableSlotIds = createMemo(
    () => [...theme.mainSlots()].sort(),
    {
      equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
    },
  );

  const loupeDrag = createMemo(() => {
    const d = drag();
    return d?.isTouch ? d : null;
  });

  const floatingGhost = createMemo(() => {
    const d = drag();
    if (!d) return null;
    if (d.isTouch && d.sourceKind === 'slot') return null;
    return d;
  });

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

  // Compute nearest slot from a stationary 3-slot container rect (immune to mid-animation jitter).
  const hitTrack = (
    el: HTMLElement | undefined,
    slotSize: number,
    pitch: number,
    x: number,
    y: number,
    padX: number,
    padY: number,
  ): { index: number; dist: number } | null => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    if (x < r.left - padX || x > r.right + padX || y < r.top - padY || y > r.bottom + padY) {
      return null;
    }
    const cy = r.top + r.height / 2;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < 3; i++) {
      const cx = r.left + slotSize / 2 + i * pitch;
      const dist = Math.hypot(x - cx, y - cy);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    return { index: best, dist: bestDist };
  };

  const hitSlotForShelf = (x: number, y: number, isTouch: boolean): number | null => {
    if (!isTouch) {
      return hitTrack(slotsEl, SLOT_SIZE, SLOT_PITCH, x, y, 16, 16)?.index ?? null;
    }
    // On touch, check whether the finger is directly over the main mirror first
    // (so dropping straight onto <nav>'s slots always hits the exact slot under
    // the finger rather than being stolen by the centered loupe above), then
    // check the lifted ghost orb on the elevated loupe (tight bottom pad so it
    // only captures once the orb visually reaches the loupe) and main mirror.
    const mainFingerHit = hitTrack(slotsEl, SLOT_SIZE, SLOT_PITCH, x, y, 28, 18);
    if (mainFingerHit) return mainFingerHit.index;

    const ghostY = y - TOUCH_GHOST_LIFT;
    const loupeGhostHit = hitTrack(loupeSlotsEl, LOUPE_SIZE, LOUPE_PITCH, x, ghostY, 26, 10);
    if (loupeGhostHit) return loupeGhostHit.index;

    const mainGhostHit = hitTrack(slotsEl, SLOT_SIZE, SLOT_PITCH, x, ghostY, 28, 18);
    if (mainGhostHit) return mainGhostHit.index;

    const loupeFingerHit = hitTrack(loupeSlotsEl, LOUPE_SIZE, LOUPE_PITCH, x, y, 26, 18);
    if (loupeFingerHit) return loupeFingerHit.index;
    return null;
  };

  const computeLoupeBottom = (): number => {
    const nav = mainRowEl?.closest('nav');
    if (!nav) return 120;
    const r = nav.getBoundingClientRect();
    return Math.max(84, Math.round(window.innerHeight - r.top + 18));
  };

  const computeLoupeX = (): number => {
    const halfW = loupeEl && loupeEl.offsetWidth > 0 ? loupeEl.offsetWidth / 2 : LOUPE_EST_HALF_W;
    const rect = mirrorEl?.getBoundingClientRect();
    const rawCenter = rect && rect.width > 0
      ? rect.left + rect.width / 2
      : window.innerWidth / 2;
    const minX = halfW + LOUPE_MARGIN;
    const maxX = Math.max(minX, window.innerWidth - halfW - LOUPE_MARGIN);
    return Math.round(clamp(rawCenter, minX, maxX));
  };

  const startPinDrag = (
    event: PointerEvent,
    source: { kind: 'slot'; index: number; id: string } | { kind: 'shelf'; id: string },
  ): void => {
    if (event.button !== 0) return;
    const spec = theme.orbSpecFor(source.id);
    if (!spec) return;
    const isTouch = event.pointerType === 'touch'
      || event.pointerType === 'pen'
      || window.matchMedia('(pointer: coarse)').matches;
    const pointerId = event.pointerId;
    const shelfEl = source.kind === 'shelf'
      ? (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('#pin-shelf') ?? null
      : null;
    const startScrollLeft = shelfEl ? shelfEl.scrollLeft : 0;
    const startX = event.clientX;
    const startY = event.clientY;
    const initialSlotIndex = source.kind === 'slot' ? source.index : 0;
    let dragging = false;
    let scrollingShelf = false;
    let currentSlotIndex = source.kind === 'slot' ? source.index : -1;
    let dropTargetIndex: number | null = null;
    let loupeX = window.innerWidth / 2;
    let loupeBottom = 116;

    const onMove = (e: PointerEvent): void => {
      if (e.pointerId !== pointerId) return;
      if (scrollingShelf) {
        if (shelfEl) shelfEl.scrollLeft = startScrollLeft - (e.clientX - startX);
        e.preventDefault();
        return;
      }
      if (!dragging) {
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.hypot(dx, dy) < 4) return;
        // On touchscreens, only switch to horizontal shelf scrolling when the shelf
        // genuinely overflows in the swipe direction and the finger is moving almost
        // purely sideways (not diagonally upward toward the pin mirror).
        if (source.kind === 'shelf' && isTouch && shelfEl) {
          const maxScroll = shelfEl.scrollWidth - shelfEl.clientWidth;
          const canScrollDir = maxScroll > 2
            && ((dx > 0 && startScrollLeft > 1) || (dx < 0 && startScrollLeft < maxScroll - 1));
          if (canScrollDir && Math.abs(dx) > Math.abs(dy) * 2.2 && dy > -6) {
            scrollingShelf = true;
            shelfEl.scrollLeft = startScrollLeft - dx;
            e.preventDefault();
            return;
          }
        }
        dragging = true;
        loupeX = computeLoupeX();
        loupeBottom = computeLoupeBottom();
        clearSelection();
      }
      e.preventDefault();
      if (isTouch) loupeX = computeLoupeX();

      let trackProgress = currentSlotIndex >= 0 ? currentSlotIndex : 0;

      if (source.kind === 'slot') {
        // Horizontal-first tracking with slight hysteresis so finger wobble never drops a reorder.
        const dx = e.clientX - startX;
        const stepPx = isTouch ? LOUPE_PITCH : SLOT_PITCH;
        trackProgress = clamp(initialSlotIndex + dx / stepPx, 0, 2);
        let nextIndex = currentSlotIndex;
        if (trackProgress > currentSlotIndex + 0.54 && currentSlotIndex < 2) {
          nextIndex = Math.min(2, Math.round(trackProgress));
        } else if (trackProgress < currentSlotIndex - 0.54 && currentSlotIndex > 0) {
          nextIndex = Math.max(0, Math.round(trackProgress));
        }
        if (nextIndex !== currentSlotIndex) {
          theme.reorderMainSlots(currentSlotIndex, nextIndex);
          currentSlotIndex = nextIndex;
        }
      } else {
        dropTargetIndex = hitSlotForShelf(e.clientX, e.clientY, isTouch);
      }

      setDrag({
        spec,
        x: e.clientX,
        y: e.clientY,
        isTouch,
        sourceKind: source.kind,
        sourceSlotIndex: currentSlotIndex,
        sourceId: source.id,
        dropTarget: source.kind === 'shelf' ? dropTargetIndex : null,
        trackProgress,
        loupeX,
        loupeBottom,
      });
    };

    const finish = (commit: boolean, upEvent?: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      const finalTarget = commit && dragging && source.kind === 'shelf'
        ? (upEvent ? (hitSlotForShelf(upEvent.clientX, upEvent.clientY, isTouch) ?? dropTargetIndex) : dropTargetIndex)
        : null;
      setDrag(null);
      if (!dragging && !scrollingShelf) return;
      const swallow = (clickEvent: MouseEvent): void => {
        clickEvent.stopPropagation();
        clickEvent.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 50);

      if (commit && source.kind === 'shelf' && finalTarget !== null) {
        theme.placeInSlot(finalTarget, source.id);
      }
    };

    const onUp = (e: PointerEvent): void => {
      if (e.pointerId !== pointerId) return;
      finish(true, e);
    };
    const onCancel = (e: PointerEvent): void => {
      if (e.pointerId !== pointerId) return;
      finish(false);
    };
    window.addEventListener('pointermove', onMove, { passive: false });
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
          'shelf-swatch relative w-[24px] h-[24px] p-0 border-0 rounded-full bg-transparent grid place-items-center flex-none cursor-grab active:cursor-grabbing touch-none select-none transition-[transform,box-shadow,opacity] duration-150 hover:scale-110 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2',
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
          ref={(el) => { mirrorEl = el; }}
          class={[
            'pin-mirror inline-flex items-center gap-[8px] py-[5px] pr-[10px] pl-[12px] max-sm:px-[10px] border rounded-full bg-well transition-[border-color,box-shadow] duration-150',
            drag()
              ? 'border-line-strong shadow-[0_0_0_2px_rgb(120_165_255/0.16)]'
              : 'border-line',
          ]}
          aria-label="Main menu color slots"
        >
          <span class={MENU_LABEL}>Colors</span>
          <div
            ref={(el) => { slotsEl = el; }}
            id="pin-slots"
            class="relative flex-none"
            style={{ width: `${SLOTS_TRACK_W}px`, height: `${SLOT_SIZE}px` }}
            role="group"
            aria-label="3 main menu color slots (drag to rearrange)"
          >
            {/* Subtle recessed slot wells visible while dragging or choosing a slot */}
            <Show when={drag() !== null || selectedShelf() !== null}>
              <For each={[0, 1, 2]}>
                {(i) => (
                  <span
                    aria-hidden="true"
                    class="absolute top-0 left-0 w-[26px] h-[26px] rounded-full border border-dashed border-line-strong/70 pointer-events-none"
                    style={{ transform: `translateX(${i * SLOT_PITCH}px)` }}
                  />
                )}
              </For>
            </Show>

            <For each={stableSlotIds()}>
              {(id) => {
                const slotIdx = createMemo(() => Math.max(0, theme.mainSlots().indexOf(id)));
                const spec = createMemo(() => theme.orbSpecFor(id));
                const isDragging = () => {
                  const d = drag();
                  return d?.sourceKind === 'slot' && d.sourceId === id;
                };
                const isDropTarget = () => {
                  const d = drag();
                  return d?.sourceKind === 'shelf' && d.dropTarget === slotIdx();
                };
                const isAccepting = () => {
                  const d = drag();
                  return (d?.sourceKind === 'shelf' && d.dropTarget !== slotIdx())
                    || (selectedShelf() !== null && selectedSlot() === null);
                };
                const isSelected = () => selectedSlot() === slotIdx();
                const label = () => theme.labelForId(id);

                const slotTransform = (): string => {
                  const x = slotIdx() * SLOT_PITCH;
                  if (isDragging()) return `translateX(${x}px) scale(0.88)`;
                  if (isDropTarget()) return `translateX(${x}px) scale(1.16)`;
                  return `translateX(${x}px)`;
                };

                return (
                  <button
                    type="button"
                    draggable={false}
                    data-slot={String(slotIdx())}
                    data-id={id}
                    data-dragging={isDragging() ? 'true' : undefined}
                    data-selected={isSelected() ? 'true' : undefined}
                    data-accepting={isAccepting() ? 'true' : undefined}
                    data-drop-target={isDropTarget() ? 'true' : undefined}
                    aria-label={`Main menu slot ${slotIdx() + 1}: ${label()}`}
                    title={`Slot ${slotIdx() + 1}: ${label()} (drag to rearrange)`}
                    style={{
                      transform: slotTransform(),
                      transition: 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 150ms ease, opacity 150ms ease',
                    }}
                    class={[
                      'pin-slot absolute top-0 left-0 w-[26px] h-[26px] p-0 border-0 rounded-full bg-transparent grid place-items-center cursor-grab active:cursor-grabbing touch-none select-none focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2',
                      {
                        'opacity-[0.26]': isDragging(),
                        'shadow-[0_0_0_1.5px_var(--well),0_0_0_3px_var(--line-strong)]': isAccepting() && !isDropTarget(),
                        'shadow-[0_0_0_2px_var(--well),0_0_0_3.75px_var(--accent)]': isSelected(),
                        'z-[2] shadow-[0_0_0_2px_var(--well),0_0_0_4px_var(--accent)]': isDropTarget(),
                      },
                    ]}
                    onPointerDown={(e) => startPinDrag(e, { kind: 'slot', index: slotIdx(), id })}
                    onClick={() => {
                      const idx = slotIdx();
                      const picked = selectedShelf();
                      if (picked !== null) {
                        clearSelection();
                        theme.placeInSlot(idx, picked);
                        return;
                      }
                      setSelectedSlot((prev) => (prev === idx ? null : idx));
                    }}
                    onKeyDown={(e) => {
                      const idx = slotIdx();
                      if (e.key === 'ArrowLeft' && idx > 0) {
                        e.preventDefault();
                        theme.reorderMainSlots(idx, idx - 1);
                      } else if (e.key === 'ArrowRight' && idx < 2) {
                        e.preventDefault();
                        theme.reorderMainSlots(idx, idx + 1);
                      }
                    }}
                  >
                    <Show when={spec()}>
                      {(s) => (
                        <span class="pin-slot-pop block w-full h-full">
                          <SwatchOrb
                            puzzle={engine.cube.puzzle}
                            spec={s()}
                            imageSizes={engine.cube.renderer.customImageSizes}
                            revision={theme.patternRevision()}
                          />
                        </span>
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
          class="text-[0.74rem] text-muted whitespace-nowrap flex-[0_1_auto] min-w-0 overflow-hidden"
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
          watchKey={theme.savedColors().map((item) => item.code).join(',')}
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

      {/* Elevated, enlarged pin-mirror loupe above <nav> during finger/touch drags */}
      <Show when={loupeDrag()}>
        {(d) => (
          <Portal mount={document.body}>
            <div
              ref={(el) => { loupeEl = el; }}
              aria-hidden="true"
              class="pin-loupe fixed -translate-x-1/2 z-[900] flex flex-col items-center gap-[6px] px-[14px] pt-[9px] pb-[10px] rounded-[16px] border border-line-strong bg-raised/95 backdrop-blur-[16px] shadow-[0_16px_40px_rgb(0_0_0/0.42),0_2px_10px_rgb(0_0_0/0.18)] pointer-events-none select-none"
              style={{ left: `${d().loupeX}px`, bottom: `${d().loupeBottom}px` }}
            >
              <div class="flex items-center gap-[10px]">
                <span class="text-[0.72rem] font-semibold tracking-[0.02em] text-muted">
                  {d().sourceKind === 'slot'
                    ? `Slot ${d().sourceSlotIndex + 1}`
                    : d().dropTarget !== null
                      ? `Pin to slot ${d().dropTarget! + 1}`
                      : 'Main slots'}
                </span>
              </div>

              <div class="inline-flex items-center gap-[10px] py-[6px] px-[12px] rounded-full border border-line bg-well">
                <div
                  ref={(el) => { loupeSlotsEl = el; }}
                  class="relative flex-none"
                  style={{ width: `${LOUPE_TRACK_W}px`, height: `${LOUPE_SIZE}px` }}
                >
                  {/* Numbered slot wells */}
                  <For each={[0, 1, 2]}>
                    {(i) => {
                      const targeted = () => d().sourceKind === 'shelf' && d().dropTarget === i;
                      return (
                        <span
                          class={[
                            'absolute top-0 left-0 w-[34px] h-[34px] rounded-full border border-dashed grid place-items-center text-[0.68rem] font-bold transition-colors duration-150',
                            targeted()
                              ? 'border-accent bg-accent/15 text-accent'
                              : 'border-line-strong/70 text-muted/60',
                          ]}
                          style={{ transform: `translateX(${i * LOUPE_PITCH}px)` }}
                        >
                          {i + 1}
                        </span>
                      );
                    }}
                  </For>

                  {/* Animated live orbs inside the elevated loupe */}
                  <For each={stableSlotIds()}>
                    {(id) => {
                      const slotIdx = createMemo(() => Math.max(0, theme.mainSlots().indexOf(id)));
                      const spec = createMemo(() => theme.orbSpecFor(id));
                      const isDraggedSlot = () => d().sourceKind === 'slot' && d().sourceId === id;
                      const isDropTarget = () => d().sourceKind === 'shelf' && d().dropTarget === slotIdx();

                      const transform = (): string => {
                        if (isDraggedSlot()) {
                          const x = d().trackProgress * LOUPE_PITCH;
                          return `translate3d(${x.toFixed(1)}px, -3px, 0) scale(1.14)`;
                        }
                        const x = slotIdx() * LOUPE_PITCH;
                        if (isDropTarget()) return `translate3d(${x}px, 0, 0) scale(1.14)`;
                        return `translate3d(${x}px, 0, 0)`;
                      };

                      return (
                        <div
                          class={[
                            'absolute top-0 left-0 w-[34px] h-[34px] rounded-full grid place-items-center',
                            {
                              'z-[3] shadow-[0_6px_16px_rgb(0_0_0/0.45),0_0_0_2px_var(--raised),0_0_0_4px_var(--accent)]': isDraggedSlot(),
                              'z-[2] shadow-[0_0_0_2px_var(--well),0_0_0_4px_var(--accent)]': isDropTarget(),
                            },
                          ]}
                          style={{
                            transform: transform(),
                            transition: isDraggedSlot()
                              ? 'box-shadow 150ms ease'
                              : 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 150ms ease',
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
                        </div>
                      );
                    }}
                  </For>
                </div>

                <span
                  class="swatch custom mirror-wheel !w-[28px] !h-[28px]"
                  aria-hidden="true"
                  style={{ '--custom-dot': customDotColor() }}
                />
              </div>
            </div>
          </Portal>
        )}
      </Show>

      {/* Floating drag ghost (lifted above fingertip on touch shelf drags; tracks cursor on mouse) */}
      <Show when={floatingGhost()}>
        {(d) => (
          <Portal mount={document.body}>
            <div
              class={[
                'drag-ghost fixed top-0 left-0 rounded-full pointer-events-none z-[1000] -translate-x-1/2 -translate-y-1/2 drop-shadow-[0_6px_14px_rgb(0_0_0/0.38)]',
                d().isTouch
                  ? 'w-[36px] h-[36px] shadow-[0_0_0_2px_var(--raised),0_0_0_4px_var(--accent)]'
                  : 'w-[28px] h-[28px] scale-[1.12]',
              ]}
              style={{
                left: `${d().x}px`,
                top: `${d().isTouch ? d().y - TOUCH_GHOST_LIFT : d().y}px`,
              }}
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
