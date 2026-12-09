// SolidJS 2.0 + Tailwind v4 Visual Pattern Editor for the CSS -> SVG Gradient Lab.
// Uses our native Solid ColorPickerBody + Popover directly (zero Preact).

import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onSettled,
} from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { ColorPickerBody } from '../components/editors/ColorPicker';
import { clamp } from '../math';
import { isMobileViewport, mobileTooltipPlacement } from '../state/picker-prefs';
import { Popover } from '../ui/Popover';
import { ariaBool } from '../ui/styles';
import {
  defaultStopsForKind,
  fmt,
  formatColorWithAlpha,
  layerGradientCss,
  layerOffsetPx,
  layerShortName,
  layerSizePair,
  makeLayer,
  nextLayerId,
  splitColorWithAlpha,
  stopColorCss,
  stopToTrackPct,
  stopTrackRange,
} from './pattern-model';
import type { PatternLayer, PatternModel, PatternStop, StopUnit } from './pattern-model';

const CHECKER_TILE =
  'repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)';

const CHIP_CLS =
  'h-[26px] px-[9px] border border-line rounded-[7px] bg-raised text-muted text-[0.75rem] font-[550] whitespace-nowrap cursor-pointer transition-colors duration-150 hover:not-disabled:text-ink hover:not-disabled:border-line-strong disabled:opacity-35 disabled:cursor-default aria-[pressed=true]:bg-ink aria-[pressed=true]:border-ink aria-[pressed=true]:text-ink-inverse';

const MINI_CHIP_CLS =
  'h-[22px] px-[7px] border border-line rounded-[7px] bg-raised text-muted text-[0.72rem] font-[550] whitespace-nowrap cursor-pointer transition-colors duration-150 hover:text-ink hover:border-line-strong aria-[pressed=true]:bg-ink aria-[pressed=true]:border-ink aria-[pressed=true]:text-ink-inverse';

const SYM_BTN_CLS =
  'h-[26px] px-[9px] border rounded-[7px] bg-raised text-accent text-[0.75rem] font-[550] whitespace-nowrap cursor-pointer transition-colors duration-150 border-[color-mix(in_oklab,var(--accent)_42%,var(--line))] hover:border-accent hover:bg-[color-mix(in_oklab,var(--accent)_10%,var(--raised))]';

const SELECT_CLS =
  'h-[26px] px-[6px] py-0 border border-line rounded-[7px] bg-raised text-ink text-[0.76rem] cursor-pointer';

const SWATCH_CLS =
  'relative block w-[24px] h-[24px] p-0 rounded-full border border-line-strong bg-origin-border bg-clip-border shadow-[inset_0_1px_2px_rgb(255_255_255/0.2)] cursor-pointer overflow-hidden flex-none transition-[transform,box-shadow,border-color] duration-150 hover:scale-[1.07] hover:border-ink aria-[expanded=true]:border-ink aria-[expanded=true]:shadow-[0_0_0_2px_var(--raised),0_0_0_3.5px_var(--ink)]';

interface NumInputProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  ariaLabel: string;
  onValue: (next: number) => void;
}

const NumInput: VoidComponent<NumInputProps> = (props) => {
  let inputEl: HTMLInputElement | undefined;

  onSettled(() => {
    const el = inputEl;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const base = parseFloat(el.value) || 0;
      const step = props.step ?? 1;
      const dir = event.deltaY < 0 ? 1 : -1;
      const mult = event.shiftKey ? 5 : 1;
      props.onValue(base + dir * step * mult);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  return (
    <input
      ref={(el) => { inputEl = el; }}
      type="number"
      min={props.min}
      max={props.max}
      step="any"
      value={fmt(props.value)}
      aria-label={props.ariaLabel}
      class="pe-num w-[54px] h-[26px] px-[6px] border border-line rounded-[7px] bg-raised text-ink font-mono text-[0.78rem] leading-none text-right tabular-nums focus:outline-2 focus:outline-accent focus:-outline-offset-1"
      onInput={(e) => {
        const v = parseFloat(e.currentTarget.value);
        if (Number.isFinite(v)) props.onValue(v);
      }}
    />
  );
};

// Inkscape-style pentagon stop pin SVG
const SinglePinSvg: VoidComponent<{ stop: PatternStop; active: boolean }> = (props) => {
  const uid = createUniqueId();
  const d = 'M 9 2.2 L 15.2 8.2 L 15.2 20.3 Q 15.2 21.8 13.7 21.8 L 4.3 21.8 Q 2.8 21.8 2.8 20.3 L 2.8 8.2 Z';
  const col = createMemo(() => splitColorWithAlpha(props.stop.color, props.stop.transparent));

  return (
    <svg viewBox="0 0 18 24" aria-hidden="true" class="block w-full h-full pointer-events-none">
      <defs>
        <clipPath id={`${uid}-c`}><path d={d} /></clipPath>
        <Show when={col().alpha < 0.999}>
          <pattern id={`${uid}-k`} width="8" height="8" patternUnits="userSpaceOnUse">
            <rect width="8" height="8" fill="var(--chk-b)" />
            <rect width="4" height="4" fill="var(--chk-a)" />
            <rect x="4" y="4" width="4" height="4" fill="var(--chk-a)" />
          </pattern>
        </Show>
      </defs>
      <path
        d={d}
        fill="none"
        stroke={props.active ? 'rgba(255,255,255,0.68)' : 'rgba(170,178,192,0.44)'}
        stroke-width={props.active ? '3.8' : '3.2'}
        stroke-linejoin="round"
      />
      <g clip-path={`url(#${uid}-c)`}>
        <Show when={col().alpha < 0.999}>
          <rect width="18" height="24" fill={`url(#${uid}-k)`} />
        </Show>
        <Show when={col().alpha > 0.004}>
          <rect width="18" height="24" fill={col().hex} fill-opacity={fmt(col().alpha)} />
        </Show>
      </g>
      <path d={d} fill="none" stroke="#1c1f27" stroke-width="1.5" stroke-linejoin="round" />
      <Show when={props.active}>
        <circle cx="9" cy="15.2" r="2.7" fill="#1c1f27" stroke="rgba(255,255,255,0.62)" stroke-width="1.3" />
      </Show>
    </svg>
  );
};

// Merged split hard-edge pentagon SVG
const SplitPinSvg: VoidComponent<{
  left: PatternStop;
  right: PatternStop;
  activeSide: 'left' | 'right' | null;
}> = (props) => {
  const uid = createUniqueId();
  const d = 'M 10 2.2 L 17.2 8.4 L 17.2 20.3 Q 17.2 21.8 15.7 21.8 L 4.3 21.8 Q 2.8 21.8 2.8 20.3 L 2.8 8.4 Z';
  const lCol = createMemo(() => splitColorWithAlpha(props.left.color, props.left.transparent));
  const rCol = createMemo(() => splitColorWithAlpha(props.right.color, props.right.transparent));

  return (
    <svg viewBox="0 0 20 24" aria-hidden="true" class="block w-full h-full pointer-events-none">
      <defs>
        <clipPath id={`${uid}-c`}><path d={d} /></clipPath>
        <Show when={lCol().alpha < 0.999 || rCol().alpha < 0.999}>
          <pattern id={`${uid}-k`} width="8" height="8" patternUnits="userSpaceOnUse">
            <rect width="8" height="8" fill="var(--chk-b)" />
            <rect width="4" height="4" fill="var(--chk-a)" />
            <rect x="4" y="4" width="4" height="4" fill="var(--chk-a)" />
          </pattern>
        </Show>
      </defs>
      <path
        d={d}
        fill="none"
        stroke={props.activeSide ? 'rgba(255,255,255,0.68)' : 'rgba(170,178,192,0.48)'}
        stroke-width={props.activeSide ? '3.8' : '3.2'}
        stroke-linejoin="round"
      />
      <g clip-path={`url(#${uid}-c)`}>
        <Show when={lCol().alpha < 0.999}>
          <rect x="0" y="0" width="10" height="24" fill={`url(#${uid}-k)`} />
        </Show>
        <Show when={lCol().alpha > 0.004}>
          <rect x="0" y="0" width="10" height="24" fill={lCol().hex} fill-opacity={fmt(lCol().alpha)} />
        </Show>
        <Show when={rCol().alpha < 0.999}>
          <rect x="10" y="0" width="10" height="24" fill={`url(#${uid}-k)`} />
        </Show>
        <Show when={rCol().alpha > 0.004}>
          <rect x="10" y="0" width="10" height="24" fill={rCol().hex} fill-opacity={fmt(rCol().alpha)} />
        </Show>
      </g>
      <path d={d} fill="none" stroke="#1c1f27" stroke-width="1.5" stroke-linejoin="round" />
      <Show when={props.activeSide}>
        {(side) => (
          <circle
            cx={side() === 'left' ? '6.4' : '13.6'}
            cy="15.4"
            r="2.1"
            fill="#1c1f27"
            stroke="rgba(255,255,255,0.62)"
            stroke-width="1.2"
          />
        )}
      </Show>
    </svg>
  );
};

function isHardPair(stops: readonly PatternStop[], i: number): boolean {
  if (i < 0 || i + 1 >= stops.length) return false;
  return Math.abs(stops[i + 1].pos - stops[i].pos) < 0.01 && stops[i + 1].unit === stops[i].unit;
}

function hardPairForIndex(stops: readonly PatternStop[], targetIdx: number): [number, number] | null {
  let i = 0;
  while (i < stops.length) {
    if (isHardPair(stops, i)) {
      if (targetIdx === i || targetIdx === i + 1) return [i, i + 1];
      i += 2;
    } else {
      i += 1;
    }
  }
  return null;
}

type PinEntry =
  | { kind: 'single'; idx: number }
  | { kind: 'split'; leftIdx: number; rightIdx: number };

type ActivePicker = { target: 'pe-base' | 'pe-stop'; anchor: HTMLElement } | null;

export interface PatternEditorProps {
  model: PatternModel;
  onMutate: (fn: (draft: PatternModel) => void) => void;
  presetRev: number;
  visible: boolean;
}

export const PatternEditor: VoidComponent<PatternEditorProps> = (props) => {
  const [activeLayerIdx, setActiveLayerIdx] = createSignal(0);
  const [activeStopIdx, setActiveStopIdx] = createSignal(0);
  const [soloMode, setSoloMode] = createSignal(false);
  const [showGuide, setShowGuide] = createSignal(true);
  const [picker, setPicker] = createSignal<ActivePicker>(null);

  // Synchronous mirrors for drag handlers
  let liveLayerIdx = 0;
  let liveStopIdx = 0;
  const selectLayer = (idx: number): void => {
    liveLayerIdx = idx;
    setActiveLayerIdx(idx);
  };
  const selectStop = (idx: number): void => {
    liveStopIdx = idx;
    setActiveStopIdx(idx);
  };

  let tileBoxEl: HTMLDivElement | undefined;
  let stopTrackEl: HTMLDivElement | undefined;
  let baseSwatchEl: HTMLButtonElement | undefined;
  let stopSwatchEl: HTMLButtonElement | undefined;

  // Reset UI selection when a new preset is loaded.
  createEffect(
    () => props.presetRev,
    () => {
      setPicker(null);
      selectLayer(0);
      selectStop(0);
      setSoloMode(false);
    },
    { defer: true },
  );

  // Close open color picker popover when hiding editor (switching to Raw CSS tab).
  createEffect(
    () => props.visible,
    (vis) => { if (!vis) setPicker(null); },
  );

  const safeLayerIdx = createMemo(() =>
    clamp(activeLayerIdx(), 0, Math.max(0, props.model.layers.length - 1)),
  );
  const activeLayer = createMemo(() => props.model.layers[safeLayerIdx()]);
  const safeStopIdx = createMemo(() => {
    const l = activeLayer();
    return l ? clamp(activeStopIdx(), 0, Math.max(0, l.stops.length - 1)) : 0;
  });
  const activeStop = createMemo(() => activeLayer()?.stops[safeStopIdx()]);

  const mutate = (fn: (draft: PatternModel) => void): void => {
    props.onMutate(fn);
  };

  const togglePicker = (target: 'pe-base' | 'pe-stop', anchor: HTMLElement | undefined): void => {
    if (!anchor) return;
    if (picker()?.target === target) {
      setPicker(null);
    } else {
      setPicker({ target, anchor });
    }
  };

  // ── Derived tile preview layout & styling ──
  const tilePreview = createMemo(() => {
    const layer = activeLayer();
    const model = props.model;
    const sz = layer ? (layerSizePair(layer, model) ?? [model.tileW, model.tileH]) : [model.tileW, model.tileH];
    const ratio = clamp(sz[0] / Math.max(1, sz[1]), 0.35, 2.8);
    const maxDim = 152;
    const boxW = ratio >= 1 ? maxDim : Math.round(maxDim * ratio);
    const boxH = ratio >= 1 ? Math.round(maxDim / ratio) : maxDim;

    const previewLayers = soloMode()
      ? (layer ? [layer] : [])
      : model.layers.filter((l) => l.visible);
    const bgImages = previewLayers.map(layerGradientCss);
    const scaleX = boxW / Math.max(1, model.tileW);
    const scaleY = boxH / Math.max(1, model.tileH);

    const backgroundSize = soloMode()
      ? '100% 100%'
      : previewLayers.map((l) => {
          const ls = layerSizePair(l, model);
          if (!ls) return '100% 100%';
          return `${fmt(ls[0] * scaleX)}px ${fmt(ls[1] * scaleY)}px`;
        }).join(', ');

    const backgroundPosition = soloMode()
      ? '0 0'
      : previewLayers.map((l) => {
          const [ox, oy] = layerOffsetPx(l, model);
          return `${fmt(ox * scaleX)}px ${fmt(oy * scaleY)}px`;
        }).join(', ');

    let handleLeft = '50%';
    let handleTop = '50%';
    let lineWidth = 0;
    let lineTransform = '';
    if (layer) {
      if (layer.kind === 'linear') {
        const rad = ((layer.angle - 90) * Math.PI) / 180;
        const r = Math.min(boxW, boxH) * 0.36;
        handleLeft = `${boxW / 2 + Math.cos(rad) * r}px`;
        handleTop = `${boxH / 2 + Math.sin(rad) * r}px`;
        lineWidth = r;
        lineTransform = `translate(0, -50%) rotate(${layer.angle - 90}deg)`;
      } else {
        const oxPct = layer.originUnit === '%' ? layer.originX : (layer.originX / Math.max(1, sz[0])) * 100;
        const oyPct = layer.originUnit === '%' ? layer.originY : (layer.originY / Math.max(1, sz[1])) * 100;
        handleLeft = `${clamp(oxPct, 0, 100)}%`;
        handleTop = `${clamp(oyPct, 0, 100)}%`;
      }
    }

    return {
      title: soloMode()
        ? `Layer #${safeLayerIdx() + 1} (${fmt(sz[0])}×${fmt(sz[1])})`
        : `Single Tile (${fmt(model.tileW)}×${fmt(model.tileH)})`,
      boxW,
      boxH,
      backgroundColor: !soloMode() && !model.baseTransparent ? model.baseColor : 'transparent',
      backgroundImage: bgImages.length ? bgImages.join(', ') : 'none',
      backgroundSize,
      backgroundPosition,
      handleLeft,
      handleTop,
      lineWidth,
      lineTransform,
      isLinear: layer?.kind === 'linear',
    };
  });

  // ── Pointer drag on Single-Tile inspector (angle or origin) ──
  const onTilePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !showGuide() || !tileBoxEl) return;
    event.preventDefault();
    const box = tileBoxEl;
    const layerIdx = safeLayerIdx();

    const updateFromPointer = (ev: PointerEvent): void => {
      const rect = box.getBoundingClientRect();
      const x = clamp((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      const y = clamp((ev.clientY - rect.top) / Math.max(1, rect.height), 0, 1);
      mutate((draft) => {
        const layer = draft.layers[clamp(layerIdx, 0, draft.layers.length - 1)];
        if (!layer) return;
        if (layer.kind === 'linear') {
          let deg = (Math.atan2(y - 0.5, x - 0.5) * 180) / Math.PI + 90;
          deg = ((deg % 360) + 360) % 360;
          layer.angle = ev.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg);
        } else {
          const sz = layerSizePair(layer, draft) ?? [draft.tileW, draft.tileH];
          if (layer.originUnit === '%') {
            const rx = x * 100;
            const ry = y * 100;
            layer.originX = ev.shiftKey ? Math.round(rx / 5) * 5 : Math.round(rx);
            layer.originY = ev.shiftKey ? Math.round(ry / 5) * 5 : Math.round(ry);
          } else {
            layer.originX = Math.round(x * sz[0]);
            layer.originY = Math.round(y * sz[1]);
          }
        }
      });
    };

    updateFromPointer(event);
    const onMove = (ev: PointerEvent) => updateFromPointer(ev);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // ── Derived Gradient Stops track & pins ──
  const trackRange = createMemo(() => {
    const l = activeLayer();
    return l ? stopTrackRange(l, props.model) : { max: 100, unit: '%' as StopUnit };
  });

  const rampGradient = createMemo(() => {
    const l = activeLayer();
    if (!l) return 'none';
    const max = trackRange().max;
    const rampStops = l.stops.map((st) => `${stopColorCss(st)} ${fmt(stopToTrackPct(st, max))}%`).join(', ');
    return `${l.repeating ? 'repeating-' : ''}linear-gradient(90deg, ${rampStops})`;
  });

  const pinEntries = createMemo<PinEntry[]>(
    () => {
      const l = activeLayer();
      if (!l) return [];
      const out: PinEntry[] = [];
      let i = 0;
      while (i < l.stops.length) {
        if (isHardPair(l.stops, i)) {
          out.push({ kind: 'split', leftIdx: i, rightIdx: i + 1 });
          i += 2;
        } else {
          out.push({ kind: 'single', idx: i });
          i += 1;
        }
      }
      return out;
    },
    {
      equals: (a, b) =>
        a.length === b.length &&
        a.every((e, i) => {
          const o = b[i];
          if (e.kind !== o.kind) return false;
          return e.kind === 'single'
            ? e.idx === (o as typeof e).idx
            : e.leftIdx === (o as typeof e).leftIdx && e.rightIdx === (o as typeof e).rightIdx;
        }),
    },
  );

  const activeHardPair = createMemo(() => {
    const l = activeLayer();
    if (!l) return null;
    const pair = hardPairForIndex(l.stops, safeStopIdx());
    if (!pair) return null;
    const [li, ri] = pair;
    return { li, ri, left: l.stops[li], right: l.stops[ri] };
  });

  // ── Pin drag & double-click handlers ──
  const onSplitPinDown = (ev: PointerEvent, leftIdx: number, rightIdx: number): void => {
    if (ev.button !== 0 || !stopTrackEl) return;
    ev.stopPropagation();
    ev.preventDefault();

    const layerIdx = safeLayerIdx();
    const range = trackRange();
    const trackRect = stopTrackEl.getBoundingClientRect();
    const startX = ev.clientX;
    let dragged = false;
    let dragMode: 'undecided' | 'left' | 'right' | 'pair' = 'undecided';

    const onMove = (moveEv: PointerEvent) => {
      const dx = moveEv.clientX - startX;
      if (dragMode === 'undecided') {
        if (Math.abs(dx) < 4) return;
        dragged = true;
        if (moveEv.altKey) {
          dragMode = 'pair';
          if (liveStopIdx !== leftIdx && liveStopIdx !== rightIdx) selectStop(leftIdx);
        } else if (dx < 0) {
          dragMode = 'left';
          selectStop(leftIdx);
        } else {
          dragMode = 'right';
          selectStop(rightIdx);
        }
      }
      const pct = clamp((moveEv.clientX - trackRect.left) / Math.max(1, trackRect.width), 0, 1);
      let val = pct * range.max;
      if (moveEv.shiftKey) {
        const snap = range.unit === 'deg' ? 15 : range.unit === '%' ? 5 : 2;
        val = Math.round(val / snap) * snap;
      } else {
        val = Math.round(val);
      }
      mutate((draft) => {
        const layer = draft.layers[layerIdx];
        if (!layer || !layer.stops[leftIdx] || !layer.stops[rightIdx]) return;
        const outerMin = leftIdx > 0 ? layer.stops[leftIdx - 1].pos : 0;
        const outerMax = rightIdx + 1 < layer.stops.length ? layer.stops[rightIdx + 1].pos : range.max;
        if (dragMode === 'pair') {
          const clamped = clamp(val, outerMin, outerMax);
          layer.stops[leftIdx].pos = clamped;
          layer.stops[rightIdx].pos = clamped;
        } else if (dragMode === 'left') {
          layer.stops[leftIdx].pos = clamp(val, outerMin, layer.stops[rightIdx].pos);
        } else {
          layer.stops[rightIdx].pos = clamp(val, layer.stops[leftIdx].pos, outerMax);
        }
      });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (!dragged) {
        selectStop(liveStopIdx === leftIdx ? rightIdx : leftIdx);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const onSinglePinDown = (ev: PointerEvent, idx: number): void => {
    if (ev.button !== 0 || !stopTrackEl) return;
    ev.stopPropagation();
    ev.preventDefault();
    selectStop(idx);

    const layerIdx = safeLayerIdx();
    const range = trackRange();
    const trackRect = stopTrackEl.getBoundingClientRect();

    const onMove = (moveEv: PointerEvent) => {
      const pct = clamp((moveEv.clientX - trackRect.left) / Math.max(1, trackRect.width), 0, 1);
      let val = pct * range.max;
      if (moveEv.shiftKey) {
        const snap = range.unit === 'deg' ? 15 : range.unit === '%' ? 5 : 2;
        val = Math.round(val / snap) * snap;
      } else {
        val = Math.round(val);
      }
      mutate((draft) => {
        const layer = draft.layers[layerIdx];
        if (!layer || !layer.stops[idx]) return;
        const minPos = idx > 0 ? layer.stops[idx - 1].pos : 0;
        const maxPos = idx + 1 < layer.stops.length ? layer.stops[idx + 1].pos : range.max;
        layer.stops[idx].pos = clamp(val, minPos, maxPos);
      });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const onTrackClick = (event: MouseEvent): void => {
    if (!stopTrackEl) return;
    const layerIdx = safeLayerIdx();
    const range = trackRange();
    const rect = stopTrackEl.getBoundingClientRect();
    const pct = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const pos = Math.round(pct * range.max);
    let inserted = 0;
    mutate((draft) => {
      const layer = draft.layers[layerIdx];
      if (!layer) return;
      let insertAt = layer.stops.findIndex((st) => st.pos > pos);
      if (insertAt === -1) insertAt = layer.stops.length;
      const neighbor = layer.stops[Math.max(0, insertAt - 1)] ?? layer.stops[0];
      layer.stops.splice(insertAt, 0, {
        color: neighbor?.color ?? '#e5be5c',
        transparent: false,
        pos,
        unit: range.unit,
      });
      inserted = insertAt;
    });
    selectStop(inserted);
  };

  const deleteStopAt = (dropIdx: number): void => {
    const layerIdx = safeLayerIdx();
    let nextIdx = liveStopIdx;
    mutate((draft) => {
      const layer = draft.layers[layerIdx];
      if (!layer || layer.stops.length <= 2) return;
      layer.stops.splice(dropIdx, 1);
      nextIdx = clamp(liveStopIdx, 0, layer.stops.length - 1);
    });
    selectStop(nextIdx);
  };

  // ── Live picker props for Base or Stop color popover ──
  const pickerProps = createMemo(() => {
    const p = picker();
    if (!p) return null;
    if (p.target === 'pe-base') {
      const { hex, alpha } = splitColorWithAlpha(props.model.baseColor, props.model.baseTransparent);
      return { target: p.target, anchor: p.anchor, label: 'Base Color', hex, alpha };
    }
    const st = activeStop();
    if (!st) return null;
    const { hex, alpha } = splitColorWithAlpha(st.color, st.transparent);
    return { target: p.target, anchor: p.anchor, label: 'Stop Color', hex, alpha };
  });

  const handlePickerColor = (target: 'pe-base' | 'pe-stop', nextHex: string, nextAlpha: number): void => {
    const formatted = formatColorWithAlpha(nextHex, nextAlpha);
    if (target === 'pe-base') {
      mutate((draft) => {
        draft.baseColor = formatted.color;
        draft.baseTransparent = formatted.transparent;
      });
    } else {
      const li = safeLayerIdx();
      const si = safeStopIdx();
      mutate((draft) => {
        const cur = draft.layers[li]?.stops[si];
        if (!cur) return;
        cur.color = formatted.color;
        cur.transparent = formatted.transparent;
      });
    }
  };

  const swatchBg = (color: string) => ({
    'background-image': `linear-gradient(${color}, ${color}), ${CHECKER_TILE}`,
    'background-size': '100% 100%, 8px 8px',
    'background-repeat': 'no-repeat, repeat',
  });

  return (
    <div class="grid grid-cols-[248px_minmax(0,1fr)] max-[780px]:grid-cols-1 gap-[16px] items-start">
      {/* ── Left column: Single-Tile Inspector + Tile & Base controls ── */}
      <div class="flex flex-col gap-[9px] px-[12px] py-[10px] border border-line rounded-[10px] bg-well">
        <div class="flex items-center justify-between gap-[8px]">
          <span class="text-[0.73rem] font-[650] tracking-[0.04em] uppercase text-muted whitespace-nowrap">
            {tilePreview().title}
          </span>
          <div class="flex flex-nowrap items-center gap-[4px] flex-none">
            <button
              type="button"
              aria-pressed={ariaBool(soloMode())}
              title="Show only the selected layer inside the tile inspector"
              class={MINI_CHIP_CLS}
              onClick={() => setSoloMode((v) => !v)}
            >
              Solo
            </button>
            <button
              type="button"
              aria-pressed={ariaBool(showGuide())}
              title="Toggle interactive origin / angle handle"
              class={MINI_CHIP_CLS}
              onClick={() => setShowGuide((v) => !v)}
            >
              Guide
            </button>
          </div>
        </div>

        <div class="lab-checker-14 grid place-items-center h-[166px] rounded-[9px] border border-dashed border-line-strong select-none">
          <div
            ref={(el) => { tileBoxEl = el; }}
            class="relative rounded-[4px] shadow-[0_0_0_1px_var(--accent),0_4px_16px_rgb(0_0_0/0.25)] cursor-crosshair touch-none"
            style={{
              width: `${tilePreview().boxW}px`,
              height: `${tilePreview().boxH}px`,
              'background-color': tilePreview().backgroundColor,
              'background-image': tilePreview().backgroundImage,
              'background-repeat': 'repeat',
              'background-size': tilePreview().backgroundSize,
              'background-position': tilePreview().backgroundPosition,
            }}
            onPointerDown={onTilePointerDown}
          >
            <Show when={showGuide() && tilePreview().isLinear}>
              <div
                class="absolute left-1/2 top-1/2 h-[1.5px] origin-left bg-accent shadow-[0_0_2px_rgb(0_0_0/0.65)] pointer-events-none"
                style={{
                  width: `${tilePreview().lineWidth}px`,
                  transform: tilePreview().lineTransform,
                }}
              />
            </Show>
            <Show when={showGuide()}>
              <div
                title="Drag to adjust origin (radial/conic) or angle (linear)"
                class="absolute w-[14px] h-[14px] rounded-full border-2 border-white bg-accent -translate-x-1/2 -translate-y-1/2 shadow-[0_1px_5px_rgb(0_0_0/0.5)] pointer-events-none"
                style={{
                  left: tilePreview().handleLeft,
                  top: tilePreview().handleTop,
                }}
              />
            </Show>
          </div>
        </div>

        {/* Tile Size row */}
        <div class="flex items-center justify-between gap-[8px]">
          <span class="text-[0.76rem] text-muted flex-none">Tile</span>
          <div class="flex flex-wrap items-center gap-[5px]">
            <NumInput
              value={props.model.tileW}
              min={4}
              max={240}
              step={1}
              ariaLabel="Tile width (px)"
              onValue={(v) => mutate((d) => {
                d.tileW = clamp(v, 4, 240);
                if (d.squareLock) d.tileH = d.tileW;
              })}
            />
            <span class="text-[0.76rem] text-muted">×</span>
            <NumInput
              value={props.model.tileH}
              min={4}
              max={240}
              step={1}
              ariaLabel="Tile height (px)"
              onValue={(v) => mutate((d) => {
                d.tileH = clamp(v, 4, 240);
                if (d.squareLock) d.tileW = d.tileH;
              })}
            />
            <button
              type="button"
              aria-pressed={ariaBool(props.model.squareLock)}
              title="Lock square tile (width = height)"
              class={CHIP_CLS}
              onClick={() => mutate((d) => {
                d.squareLock = !d.squareLock;
                if (d.squareLock) d.tileH = d.tileW;
              })}
            >
              1:1
            </button>
          </div>
        </div>

        {/* Base fill row */}
        <div class="flex items-center justify-between gap-[8px]">
          <span class="text-[0.76rem] text-muted flex-none">Base</span>
          <div class="flex flex-wrap items-center gap-[5px]">
            <button
              ref={(el) => { baseSwatchEl = el; }}
              type="button"
              data-popover-trigger=""
              aria-haspopup="dialog"
              aria-expanded={ariaBool(picker()?.target === 'pe-base')}
              aria-label="Base background color"
              title="Base background color (alpha 0% = transparent)"
              class={SWATCH_CLS}
              style={swatchBg(props.model.baseTransparent ? 'transparent' : props.model.baseColor)}
              onClick={() => togglePicker('pe-base', baseSwatchEl)}
            />
          </div>
        </div>
      </div>

      {/* ── Right column: Layer strip + Gradient Stops + Geometry ── */}
      <div class="flex flex-col gap-[12px] min-w-0">
        {/* 1. Layer strip + Symmetry actions */}
        <div class="flex flex-wrap items-center justify-between gap-[8px]">
          <div class="flex flex-wrap items-center gap-[6px]">
            <For each={props.model.layers}>
              {(layer, idx) => (
                <div
                  class={[
                    'inline-flex items-center border rounded-full py-[2px] pr-[4px] pl-[3px] gap-[2px] transition-[border-color,box-shadow,opacity] duration-150',
                    idx() === safeLayerIdx()
                      ? 'border-ink shadow-[0_0_0_1px_var(--ink)] bg-raised'
                      : 'border-line bg-well',
                    { 'opacity-45': !layer.visible },
                  ]}
                >
                  <button
                    type="button"
                    class="inline-flex items-center gap-[6px] border-0 bg-transparent py-[2px] pr-[5px] pl-[2px] text-[0.76rem] font-[550] text-ink cursor-pointer"
                    onClick={() => {
                      selectLayer(idx());
                      selectStop(0);
                    }}
                  >
                    <span
                      class="w-[16px] h-[16px] rounded-full border border-line-strong bg-raised flex-none"
                      style={{ 'background-image': layerGradientCss(layer) }}
                    />
                    <span>{layerShortName(layer)}</span>
                  </button>
                  <button
                    type="button"
                    title={layer.visible ? 'Hide layer' : 'Show layer'}
                    aria-label={layer.visible ? 'Hide layer' : 'Show layer'}
                    class="grid place-items-center w-[19px] h-[19px] p-0 border-0 rounded-full bg-transparent text-muted text-[0.72rem] leading-none cursor-pointer hover:bg-well hover:text-ink"
                    onClick={() => mutate((d) => { d.layers[idx()].visible = !d.layers[idx()].visible; })}
                  >
                    {layer.visible ? '●' : '○'}
                  </button>
                  <button
                    type="button"
                    title="Delete layer"
                    aria-label="Delete layer"
                    disabled={props.model.layers.length <= 1}
                    class="grid place-items-center w-[19px] h-[19px] p-0 border-0 rounded-full bg-transparent text-muted text-[0.72rem] leading-none cursor-pointer hover:not-disabled:bg-well hover:not-disabled:text-ink disabled:opacity-28 disabled:cursor-default"
                    onClick={() => {
                      if (props.model.layers.length <= 1) return;
                      const i = idx();
                      let nextL = liveLayerIdx;
                      mutate((d) => {
                        d.layers.splice(i, 1);
                        nextL = clamp(liveLayerIdx, 0, d.layers.length - 1);
                      });
                      selectLayer(nextL);
                      selectStop(0);
                    }}
                  >
                    ×
                  </button>
                </div>
              )}
            </For>
          </div>

          <div class="flex flex-wrap items-center gap-[6px]">
            <button
              type="button"
              title="Add a new gradient layer"
              class={CHIP_CLS}
              onClick={() => {
                mutate((d) => {
                  d.layers.unshift(makeLayer({ kind: 'linear', angle: 45, stops: defaultStopsForKind('linear') }));
                });
                selectLayer(0);
                selectStop(0);
              }}
            >
              + Layer
            </button>
            <button
              type="button"
              title="Duplicate active layer mirrored (-angle or opposite X) — instant diamonds & chevrons"
              class={SYM_BTN_CLS}
              onClick={() => {
                const li = safeLayerIdx();
                mutate((d) => {
                  const src = d.layers[li];
                  if (!src) return;
                  const copy: PatternLayer = {
                    ...src,
                    id: nextLayerId(),
                    stops: src.stops.map((st) => ({ ...st })),
                  };
                  if (copy.kind === 'linear') copy.angle = ((360 - copy.angle) % 360 + 360) % 360;
                  else if (copy.kind === 'conic') copy.angle = (copy.angle + 180) % 360;
                  else if (copy.originUnit === '%') copy.originX = 100 - copy.originX;
                  d.layers.splice(li, 0, copy);
                });
                selectStop(0);
              }}
            >
              + Mirror
            </button>
            <button
              type="button"
              title="Duplicate active layer shifted by half a tile — instant dots, cubes, & scales"
              class={SYM_BTN_CLS}
              onClick={() => {
                const li = safeLayerIdx();
                mutate((d) => {
                  const src = d.layers[li];
                  if (!src) return;
                  const copy: PatternLayer = {
                    ...src,
                    id: nextLayerId(),
                    stops: src.stops.map((st) => ({ ...st })),
                  };
                  if (copy.sizeMode === 'full') copy.sizeMode = 'tile';
                  if (copy.offsetUnit === 'tile') {
                    copy.offsetX = Math.round(((copy.offsetX + 0.5) % 1) * 100) / 100;
                    copy.offsetY = Math.round(((copy.offsetY + 0.5) % 1) * 100) / 100;
                  } else {
                    const sz = layerSizePair(copy, d) ?? [d.tileW, d.tileH];
                    copy.offsetX = Math.round((copy.offsetX + sz[0] / 2) * 10) / 10;
                    copy.offsetY = Math.round((copy.offsetY + sz[1] / 2) * 10) / 10;
                  }
                  d.layers.splice(li, 0, copy);
                });
                selectStop(0);
              }}
            >
              + Stagger ½
            </button>
          </div>
        </div>

        {/* 2. Gradient Stops section */}
        <Show when={activeLayer()}>
          {(layer) => (
            <div class="flex flex-col gap-[9px] px-[12px] py-[10px] border border-line rounded-[10px] bg-well">
              <div class="flex items-center justify-between gap-[8px]">
                <span class="text-[0.73rem] font-[650] tracking-[0.04em] uppercase text-muted">Gradient Stops</span>
                <span class="text-[0.72rem] text-muted">Click track to add · Drag together for hard edge</span>
              </div>

              <div class="relative pt-[2px] pb-[20px]">
                <div
                  ref={(el) => { stopTrackEl = el; }}
                  class="relative h-[28px] rounded-[6px] border border-line-strong cursor-copy bg-clip-padding shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]"
                  style={{
                    'background-image': `${rampGradient()}, ${CHECKER_TILE}`,
                    'background-size': '100% 100%, 12px 12px',
                    'background-repeat': 'no-repeat, repeat',
                  }}
                  onClick={onTrackClick}
                />

                {/* Top-edge active-stop indicator ▽ */}
                <div class="absolute inset-x-0 top-[2px] h-[8px] pointer-events-none">
                  <Show when={activeStop()}>
                    {(st) => (
                      <span
                        class="absolute top-0 w-0 h-0 -translate-x-1/2 border-x-[5px] border-x-transparent border-t-[6px] border-t-white [filter:drop-shadow(0_1px_0_#1c1f27)_drop-shadow(0_0_1px_rgb(0_0_0/0.65))]"
                        style={{ left: `${stopToTrackPct(st(), trackRange().max)}%` }}
                      />
                    )}
                  </Show>
                </div>

                {/* Bottom-edge Inkscape pentagon / split hard-edge pins */}
                <div class="absolute inset-x-0 top-[21px] h-[24px] pointer-events-none">
                  <For each={pinEntries()}>
                    {(entry) => (
                      <Show
                        when={entry.kind === 'split' ? entry : null}
                        fallback={(() => {
                          const single = entry as Extract<PinEntry, { kind: 'single' }>;
                          const stop = () => layer().stops[single.idx];
                          const isActive = () => single.idx === safeStopIdx();
                          return (
                            <Show when={stop()}>
                              {(st) => (
                                <button
                                  type="button"
                                  class={[
                                    'pe-pin absolute top-0 w-[18px] h-[24px] p-0 border-0 bg-transparent -translate-x-1/2 pointer-events-auto cursor-ew-resize touch-none transition-transform duration-100 hover:z-[3] hover:-translate-y-[1px]',
                                    isActive() ? 'z-[4]' : 'z-[1]',
                                  ]}
                                  style={{ left: `${stopToTrackPct(st(), trackRange().max)}%` }}
                                  title={`${stopColorCss(st())} @ ${fmt(st().pos)}${st().unit} (drag to neighbor for hard stop)`}
                                  aria-label={`Stop ${single.idx + 1} at ${fmt(st().pos)}${st().unit}`}
                                  onPointerDown={(ev) => onSinglePinDown(ev, single.idx)}
                                  onDblClick={(ev) => {
                                    ev.stopPropagation();
                                    deleteStopAt(single.idx);
                                  }}
                                >
                                  <SinglePinSvg stop={st()} active={isActive()} />
                                </button>
                              )}
                            </Show>
                          );
                        })()}
                      >
                        {(sp) => {
                          const leftStop = () => layer().stops[sp().leftIdx];
                          const rightStop = () => layer().stops[sp().rightIdx];
                          const activeSide = (): 'left' | 'right' | null => {
                            const si = safeStopIdx();
                            if (si === sp().leftIdx) return 'left';
                            if (si === sp().rightIdx) return 'right';
                            return null;
                          };
                          return (
                            <Show when={leftStop() && rightStop()}>
                              <button
                                type="button"
                                class={[
                                  'pe-pin absolute top-0 w-[20px] h-[24px] p-0 border-0 bg-transparent -translate-x-1/2 pointer-events-auto cursor-ew-resize touch-none transition-transform duration-100 hover:z-[3] hover:-translate-y-[1px]',
                                  activeSide() ? 'z-[4]' : 'z-[1]',
                                ]}
                                style={{ left: `${stopToTrackPct(leftStop(), trackRange().max)}%` }}
                                title={`Hard stop @ ${fmt(leftStop().pos)}${leftStop().unit} — tap to toggle left/right, drag left or right to peel`}
                                aria-label={`Hard stop ${sp().leftIdx + 1} and ${sp().rightIdx + 1} at ${fmt(leftStop().pos)}${leftStop().unit}`}
                                onPointerDown={(ev) => onSplitPinDown(ev, sp().leftIdx, sp().rightIdx)}
                                onDblClick={(ev) => {
                                  ev.stopPropagation();
                                  const drop = safeStopIdx() === sp().rightIdx ? sp().rightIdx : sp().leftIdx;
                                  deleteStopAt(drop);
                                }}
                              >
                                <SplitPinSvg left={leftStop()} right={rightStop()} activeSide={activeSide()} />
                              </button>
                            </Show>
                          );
                        }}
                      </Show>
                    )}
                  </For>
                </div>
              </div>

              {/* Active stop editor bar */}
              <Show when={activeStop()}>
                {(cur) => (
                  <div class="flex flex-wrap items-center gap-[7px]">
                    <Show when={activeHardPair()}>
                      {(pair) => (
                        <div class="inline-flex border border-line-strong rounded-[8px] overflow-hidden bg-raised">
                          <button
                            type="button"
                            aria-label="Select left side of hard stop"
                            aria-pressed={ariaBool(safeStopIdx() === pair().li)}
                            title={`Left stop (${stopColorCss(pair().left)})`}
                            class="pe-pair-btn relative w-[28px] h-[24px] p-0 border-0 cursor-pointer"
                            style={swatchBg(pair().left.transparent ? 'transparent' : pair().left.color)}
                            onClick={() => selectStop(pair().li)}
                          />
                          <button
                            type="button"
                            aria-label="Select right side of hard stop"
                            aria-pressed={ariaBool(safeStopIdx() === pair().ri)}
                            title={`Right stop (${stopColorCss(pair().right)})`}
                            class="pe-pair-btn relative w-[28px] h-[24px] p-0 border-0 border-l border-line-strong cursor-pointer"
                            style={swatchBg(pair().right.transparent ? 'transparent' : pair().right.color)}
                            onClick={() => selectStop(pair().ri)}
                          />
                        </div>
                      )}
                    </Show>

                    <button
                      ref={(el) => { stopSwatchEl = el; }}
                      type="button"
                      data-popover-trigger=""
                      aria-haspopup="dialog"
                      aria-expanded={ariaBool(picker()?.target === 'pe-stop')}
                      aria-label="Selected stop color"
                      title="Selected stop color (supports alpha)"
                      class={SWATCH_CLS}
                      style={swatchBg(stopColorCss(cur()))}
                      onClick={() => togglePicker('pe-stop', stopSwatchEl)}
                    />

                    <NumInput
                      value={cur().pos}
                      step={1}
                      ariaLabel="Selected stop position"
                      onValue={(v) => {
                        const li = safeLayerIdx();
                        const si = safeStopIdx();
                        const range = trackRange();
                        mutate((d) => {
                          const l = d.layers[li];
                          if (!l || !l.stops[si]) return;
                          const minPos = si > 0 ? l.stops[si - 1].pos : 0;
                          const maxPos = si + 1 < l.stops.length ? l.stops[si + 1].pos : range.max;
                          l.stops[si].pos = clamp(v, minPos, maxPos);
                        });
                      }}
                    />

                    <select
                      aria-label="Stop unit"
                      class={SELECT_CLS}
                      value={cur().unit}
                      onChange={(e) => {
                        const u = e.currentTarget.value as StopUnit;
                        const li = safeLayerIdx();
                        mutate((d) => {
                          const l = d.layers[li];
                          if (!l) return;
                          const oldRange = stopTrackRange(l, d);
                          const newMax = u === 'deg' ? 360 : u === '%' ? 100 : Math.max(d.tileW, d.tileH);
                          for (const st of l.stops) {
                            st.pos = Math.round((st.pos / oldRange.max) * newMax);
                            st.unit = u;
                          }
                        });
                      }}
                    >
                      <option value="%">%</option>
                      <option value="px">px</option>
                      <option value="deg">deg</option>
                    </select>

                    <button
                      type="button"
                      disabled={layer().stops.length <= 2}
                      class={`${CHIP_CLS} hover:not-disabled:text-[#e05252] hover:not-disabled:border-[#e05252]`}
                      onClick={() => deleteStopAt(safeStopIdx())}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>

        {/* 3. Geometry & Position Controls */}
        <Show when={activeLayer()}>
          {(layer) => (
            <div class="flex flex-col gap-[9px] px-[12px] py-[10px] border border-line rounded-[10px] bg-well">
              <div class="flex flex-wrap items-center gap-[7px]">
                <div class="inline-flex border border-line rounded-[8px] overflow-hidden bg-raised">
                  <For each={(['linear', 'radial', 'conic'] as const)}>
                    {(k, i) => (
                      <button
                        type="button"
                        aria-pressed={ariaBool(layer().kind === k)}
                        class={[
                          'h-[26px] px-[10px] border-0 bg-transparent text-muted text-[0.76rem] font-[550] cursor-pointer hover:text-ink aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse',
                          { 'border-l border-line': i() > 0 },
                        ]}
                        onClick={() => {
                          const li = safeLayerIdx();
                          mutate((d) => {
                            const l = d.layers[li];
                            if (!l || l.kind === k) return;
                            const oldRange = stopTrackRange(l, d);
                            l.kind = k;
                            const targetUnit: StopUnit = k === 'conic' ? 'deg' : '%';
                            const newMax = targetUnit === 'deg' ? 360 : 100;
                            for (const st of l.stops) {
                              st.pos = Math.round((st.pos / oldRange.max) * newMax);
                              st.unit = targetUnit;
                            }
                            if (k === 'conic') l.angle = 0;
                            else if (k === 'linear' && l.angle === 0) l.angle = 45;
                          });
                        }}
                      >
                        {k[0].toUpperCase() + k.slice(1)}
                      </button>
                    )}
                  </For>
                </div>

                <button
                  type="button"
                  aria-pressed={ariaBool(layer().repeating)}
                  title="Toggle repeating-*-gradient()"
                  class={CHIP_CLS}
                  onClick={() => mutate((d) => { d.layers[safeLayerIdx()].repeating = !d.layers[safeLayerIdx()].repeating; })}
                >
                  Repeat
                </button>

                <Show when={layer().kind === 'radial'}>
                  <button
                    type="button"
                    title="Cycle radial shape / explicit 50% 50% size"
                    class={CHIP_CLS}
                    onClick={() => mutate((d) => {
                      const l = d.layers[safeLayerIdx()];
                      if (l.radialSize) {
                        l.radialSize = undefined;
                        l.shape = 'circle';
                      } else if (l.shape === 'circle') {
                        l.shape = 'ellipse';
                      } else {
                        l.shape = 'ellipse';
                        l.radialSize = '50% 50%';
                      }
                    })}
                  >
                    {layer().radialSize ?? (layer().shape === 'circle' ? 'Circle' : 'Ellipse')}
                  </button>
                </Show>

                <label class="inline-flex items-center gap-[5px]">
                  <span class="text-[0.74rem] text-muted">Scope</span>
                  <select
                    aria-label="Layer tile size scope"
                    class={SELECT_CLS}
                    value={layer().sizeMode}
                    onChange={(e) => {
                      const next = e.currentTarget.value as PatternLayer['sizeMode'];
                      const li = safeLayerIdx();
                      mutate((d) => {
                        const l = d.layers[li];
                        l.sizeMode = next;
                        if (next === 'custom' && (!l.customW || !l.customH)) {
                          l.customW = d.tileW;
                          l.customH = d.tileH;
                        }
                      });
                    }}
                  >
                    <option value="tile">Tile</option>
                    <option value="full">Full box</option>
                    <option value="custom">Custom</option>
                  </select>
                </label>

                <Show when={layer().sizeMode === 'custom'}>
                  <div class="flex flex-wrap items-center gap-[5px]">
                    <NumInput
                      value={layer().customW}
                      min={4}
                      max={240}
                      ariaLabel="Custom layer tile width"
                      onValue={(v) => mutate((d) => { d.layers[safeLayerIdx()].customW = clamp(v, 4, 240); })}
                    />
                    <span class="text-[0.76rem] text-muted">×</span>
                    <NumInput
                      value={layer().customH}
                      min={4}
                      max={240}
                      ariaLabel="Custom layer tile height"
                      onValue={(v) => mutate((d) => { d.layers[safeLayerIdx()].customH = clamp(v, 4, 240); })}
                    />
                  </div>
                </Show>
              </div>

              <div class="flex flex-wrap items-center gap-[7px]">
                <Show when={layer().kind !== 'radial'}>
                  <label class="inline-flex items-center gap-[5px]">
                    <span class="text-[0.74rem] text-muted">{layer().kind === 'conic' ? 'From' : 'Angle'}</span>
                    <NumInput
                      value={layer().angle}
                      step={5}
                      ariaLabel="Gradient angle (degrees)"
                      onValue={(v) => mutate((d) => { d.layers[safeLayerIdx()].angle = ((v % 360) + 360) % 360; })}
                    />
                    <span class="text-[0.74rem] text-muted -ml-[3px]">°</span>
                  </label>
                </Show>

                <Show when={layer().kind !== 'linear'}>
                  <div class="flex flex-wrap items-center gap-[5px]">
                    <label class="inline-flex items-center gap-[5px]">
                      <span class="text-[0.74rem] text-muted">At X</span>
                      <NumInput
                        value={layer().originX}
                        step={5}
                        ariaLabel="Origin X"
                        onValue={(v) => mutate((d) => { d.layers[safeLayerIdx()].originX = v; })}
                      />
                    </label>
                    <label class="inline-flex items-center gap-[5px]">
                      <span class="text-[0.74rem] text-muted">Y</span>
                      <NumInput
                        value={layer().originY}
                        step={5}
                        ariaLabel="Origin Y"
                        onValue={(v) => mutate((d) => { d.layers[safeLayerIdx()].originY = v; })}
                      />
                    </label>
                    <button
                      type="button"
                      title="Toggle origin unit (% or px)"
                      class={CHIP_CLS}
                      onClick={() => mutate((d) => {
                        const l = d.layers[safeLayerIdx()];
                        const sz = layerSizePair(l, d) ?? [d.tileW, d.tileH];
                        if (l.originUnit === '%') {
                          l.originX = Math.round((l.originX / 100) * sz[0]);
                          l.originY = Math.round((l.originY / 100) * sz[1]);
                          l.originUnit = 'px';
                        } else {
                          l.originX = Math.round((l.originX / Math.max(1, sz[0])) * 100);
                          l.originY = Math.round((l.originY / Math.max(1, sz[1])) * 100);
                          l.originUnit = '%';
                        }
                      })}
                    >
                      {layer().originUnit}
                    </button>
                  </div>
                </Show>

                <Show when={layer().sizeMode !== 'full'}>
                  <div class="flex flex-wrap items-center gap-[5px]">
                    <label class="inline-flex items-center gap-[5px]">
                      <span class="text-[0.74rem] text-muted">Shift X</span>
                      <NumInput
                        value={layer().offsetUnit === 'tile' ? layer().offsetX * 100 : layer().offsetX}
                        step={5}
                        ariaLabel="Tile offset X"
                        onValue={(v) => mutate((d) => {
                          const l = d.layers[safeLayerIdx()];
                          l.offsetX = l.offsetUnit === 'tile' ? v / 100 : v;
                        })}
                      />
                    </label>
                    <label class="inline-flex items-center gap-[5px]">
                      <span class="text-[0.74rem] text-muted">Y</span>
                      <NumInput
                        value={layer().offsetUnit === 'tile' ? layer().offsetY * 100 : layer().offsetY}
                        step={5}
                        ariaLabel="Tile offset Y"
                        onValue={(v) => mutate((d) => {
                          const l = d.layers[safeLayerIdx()];
                          l.offsetY = l.offsetUnit === 'tile' ? v / 100 : v;
                        })}
                      />
                    </label>
                    <button
                      type="button"
                      title="Toggle shift unit (% of tile or fixed px)"
                      class={CHIP_CLS}
                      onClick={() => mutate((d) => {
                        const l = d.layers[safeLayerIdx()];
                        const sz = layerSizePair(l, d) ?? [d.tileW, d.tileH];
                        if (l.offsetUnit === 'tile') {
                          l.offsetX = Math.round(l.offsetX * sz[0] * 10) / 10;
                          l.offsetY = Math.round(l.offsetY * sz[1] * 10) / 10;
                          l.offsetUnit = 'px';
                        } else {
                          l.offsetX = Math.round((l.offsetX / Math.max(1, sz[0])) * 100) / 100;
                          l.offsetY = Math.round((l.offsetY / Math.max(1, sz[1])) * 100) / 100;
                          l.offsetUnit = 'tile';
                        }
                      })}
                    >
                      {layer().offsetUnit === 'tile' ? '% tile' : 'px'}
                    </button>
                  </div>
                </Show>
              </div>
            </div>
          )}
        </Show>
      </div>

      {/* Native Solid OKLCH/sRGB Color Picker Popover for Base or Stop */}
      <Show when={pickerProps()}>
        {(pp) => (
          <Popover
            anchor={pp().anchor}
            ariaLabel={`${pp().label} picker`}
            mobilePlacement={mobileTooltipPlacement()}
            onClose={() => setPicker(null)}
            class="w-[344px] max-w-[calc(100vw-24px)] p-[12px] max-sm:w-[calc(100vw-16px)] max-sm:max-w-none"
          >
            <ColorPickerBody
              label={pp().label}
              hex={pp().hex}
              alpha={true}
              alphaValue={pp().alpha}
              showBottomClose={isMobileViewport() && mobileTooltipPlacement() === 'bottom'}
              onClose={() => setPicker(null)}
              onChange={(h, a) => handlePickerColor(pp().target, h, a)}
              onCommit={(h, a) => handlePickerColor(pp().target, h, a)}
            />
          </Popover>
        )}
      </Show>
    </div>
  );
};
