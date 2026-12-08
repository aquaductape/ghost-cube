// Main bottom toolbar view: Actions (Align, Shuffle, collapsible Undo/Reset/Realign),
// 3 pinned theme swatches + custom color wheel, and Cubelets highlight filters.

import { For, Show, createMemo, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { BUILTIN_CUSTOM_BASES, encodeCustomTheme } from '../renderer';
import type { CustomTheme } from '../renderer';
import { AppContext } from '../state/app-context';
import type { PieceKind } from '../state/cube-store';
import { BUILTIN_LABELS, isBuiltinTheme, shortCode } from '../state/theme-store';
import {
  AlignLayersIcon,
  CentersIcon,
  CornersIcon,
  EdgesIcon,
  RealignIcon,
  RepairIcon,
  ResetIcon,
  ShuffleIcon,
  UndoIcon,
} from '../ui/icons';
import { SwatchOrb } from '../ui/SwatchOrb';
import { BTN_ICON, MENU_LABEL, ariaBool } from '../ui/styles';

const CUBELET_BUTTONS: readonly { kind: PieceKind; label: string; Icon: VoidComponent }[] = [
  { kind: 'center', label: 'Centers', Icon: CentersIcon },
  { kind: 'edge', label: 'Edges', Icon: EdgesIcon },
  { kind: 'corner', label: 'Corners', Icon: CornersIcon },
];

export const MainMenu: VoidComponent = () => {
  const { engine, cube, theme } = useContext(AppContext);

  const activeCode = createMemo(() => encodeCustomTheme(theme.custom));

  const customDotColor = createMemo(() => {
    const t = theme.theme();
    return t === 'custom' ? theme.custom.stickers : BUILTIN_CUSTOM_BASES[t].stickers;
  });

  const isSlotActive = (id: string): boolean => {
    const t = theme.theme();
    return isBuiltinTheme(id) ? t === id : t === 'custom' && id === activeCode();
  };

  const customWheelActive = createMemo(() => !theme.mainSlots().some((id) => isSlotActive(id)));

  const shiftLabel = () => (cube.aligned() ? 'Offset layers' : 'Align layers');

  const selectSlot = (id: string): void => {
    if (isBuiltinTheme(id)) {
      theme.applyTheme(id);
      return;
    }
    const spec = theme.orbSpecFor(id);
    if (spec && typeof spec !== 'string') {
      theme.applyCustom(spec as CustomTheme);
      theme.applyTheme('custom');
    }
  };

  return (
    <div class="menu-view menu-main flex flex-wrap justify-center items-center gap-x-[18px] gap-y-[8px] max-sm:gap-x-[10px] max-sm:gap-y-[6px]">
      <div
        class="group actions flex flex-nowrap items-center justify-center gap-[6px] w-[194px]"
        data-engaged={cube.engaged() ? 'true' : undefined}
        data-broken={cube.broken() ? 'true' : undefined}
      >
        <Show
          when={!cube.broken()}
          fallback={
            <button
              id="repair"
              type="button"
              class="icon repair"
              aria-label="Repair"
              title="Repair cube"
              disabled={cube.repairing()}
              onClick={() => cube.repair()}
            >
              <RepairIcon />
              <span class="btn-text">Repair</span>
            </button>
          }
        >
          <button
            id="shift"
            type="button"
            class="icon"
            aria-label={shiftLabel()}
            title={`${shiftLabel()} (G)`}
            data-aligned={String(cube.aligned())}
            data-highlight={cube.shiftHighlight() ? 'true' : undefined}
            onClick={() => cube.shift()}
          >
            <AlignLayersIcon />
            <span class="btn-text">Align</span>
          </button>

          <button
            id="shuffle"
            type="button"
            class="icon"
            aria-label="Shuffle"
            title="Shuffle"
            onClick={() => cube.shuffle()}
          >
            <ShuffleIcon />
            <span class="btn-text">Shuffle</span>
          </button>

          <button
            id="undo"
            type="button"
            class="icon secondary"
            aria-label="Undo"
            title="Undo (⌘Z or Ctrl+Z)"
            disabled={!cube.canUndo()}
            inert={!cube.engaged() || undefined}
            aria-hidden={ariaBool(!cube.engaged())}
            onClick={() => cube.undo()}
          >
            <UndoIcon />
          </button>

          <button
            id="reset"
            type="button"
            class="icon secondary"
            aria-label="Reset"
            title="Reset"
            disabled={cube.solved()}
            inert={!cube.engaged() || undefined}
            aria-hidden={ariaBool(!cube.engaged())}
            onClick={() => cube.reset()}
          >
            <ResetIcon />
          </button>

          <button
            id="realign"
            type="button"
            class="icon secondary"
            aria-label="Realign view"
            title="Realign view"
            disabled={cube.atHome()}
            inert={!cube.engaged() || undefined}
            aria-hidden={ariaBool(!cube.engaged())}
            onClick={() => cube.realign()}
          >
            <RealignIcon />
          </button>
        </Show>
      </div>

      <div class="flex flex-wrap items-center justify-center gap-[8px]" data-choice="theme" role="group" aria-label="Colors">
        <span class={MENU_LABEL}>Colors</span>
        <span class="inline-flex items-center gap-[8px]" id="main-swatches">
          <For each={theme.mainSlots()}>
            {(id) => {
              const spec = createMemo(() => theme.orbSpecFor(id));
              const isBuiltin = isBuiltinTheme(id);
              const label = () => (isBuiltin ? BUILTIN_LABELS[id] : `Saved custom color ${shortCode(id)}`);
              const title = () => theme.labelForId(id);
              return (
                <button
                  type="button"
                  class="swatch relative w-[24px] h-[24px] p-0 border-0 rounded-full bg-transparent grid place-items-center cursor-pointer transition-[transform,box-shadow] duration-150 hover:scale-[1.08] aria-[pressed=true]:shadow-[0_0_0_2px_var(--surface),0_0_0_3.75px_var(--ink)] focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
                  data-builtin={isBuiltin ? id : undefined}
                  data-code={!isBuiltin ? id : undefined}
                  aria-label={label()}
                  title={title()}
                  aria-pressed={ariaBool(isSlotActive(id))}
                  onClick={() => selectSlot(id)}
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
        </span>
        <button
          type="button"
          class="swatch custom"
          value="custom"
          aria-pressed={ariaBool(customWheelActive())}
          aria-label="Customize colors"
          title="Customize colors"
          style={{ '--custom-dot': customDotColor() }}
          onClick={() => theme.openCustomize()}
        />
      </div>

      <div class="flex flex-wrap items-center justify-center gap-[6px]" data-choice="cubelets" role="group" aria-label="Cubelets">
        <span class={MENU_LABEL}>Cubelets</span>
        <For each={CUBELET_BUTTONS}>
          {(item) => (
            <button
              type="button"
              class={[BTN_ICON, 'cubelet']}
              value={item.kind}
              aria-pressed={ariaBool(cube.activeCubelet() === item.kind)}
              aria-label={item.label}
              title={item.label}
              disabled={cube.broken()}
              onClick={() => cube.toggleCubelet(item.kind)}
            >
              <item.Icon />
            </button>
          )}
        </For>
      </div>
    </div>
  );
};
