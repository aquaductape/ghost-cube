// Lazy-loaded native SolidJS 2.0 Linear-Gradient Inset Form.
// Renders the interactive gradient stop track, draggable single & split hard-edge
// pins, midpoint marker, left/right pair selector, stop swatch trigger, wheel/arrow
// scrubbable position + px/% unit selector, stop delete button, and Repeat toggle.

import { For, Show, createEffect, createMemo, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { clamp } from '../../math';
import { AppContext } from '../../state/app-context';
import { formatInsetStopColor, formatLinearGradientCss } from '../../textures/sticker-inset';
import type { InsetStop, InsetStopUnit, LinearGradientSpec } from '../../textures/sticker-inset';
import { ChevronDownIcon, CloseIcon } from '../../ui/icons';
import { ariaBool } from '../../ui/styles';

interface StopCluster {
  start: number;
  end: number;
  leftIdx: number;
  rightIdx: number;
}

const fmt = (n: number): string => {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

function sameStopPos(a: InsetStop, b: InsetStop): boolean {
  return Math.abs(a.pos - b.pos) < 0.01 && a.unit === b.unit;
}

function buildStopClusters(stops: readonly InsetStop[]): StopCluster[] {
  const clusters: StopCluster[] = [];
  let i = 0;
  while (i < stops.length) {
    let end = i;
    while (end + 1 < stops.length && sameStopPos(stops[i], stops[end + 1])) end++;
    let leftIdx = i;
    let rightIdx = end;
    if (end - i >= 2) {
      if (i === 0) leftIdx = i + 1;
      else if (end === stops.length - 1) rightIdx = end - 1;
    }
    clusters.push({ start: i, end, leftIdx, rightIdx });
    i = end + 1;
  }
  return clusters;
}

function clusterForIndex(stops: readonly InsetStop[], targetIdx: number): StopCluster | null {
  for (const c of buildStopClusters(stops)) {
    if (targetIdx >= c.start && targetIdx <= c.end) return c;
  }
  return null;
}

function cloneSpec(spec: LinearGradientSpec): LinearGradientSpec {
  return {
    repeating: spec.repeating,
    stops: spec.stops.map((s) => ({ ...s })),
  };
}

function trackRange(spec: LinearGradientSpec): { max: number; unit: InsetStopUnit } {
  const hasPx = spec.stops.some((s) => s.unit === 'px');
  if (hasPx) {
    const maxPos = Math.max(...spec.stops.map((s) => s.pos), 0);
    return { max: Math.max(48, Math.ceil(maxPos / 8) * 8), unit: 'px' };
  }
  return { max: 100, unit: '%' };
}

function stopToPct(st: InsetStop, max: number): number {
  return clamp((st.pos / Math.max(1, max)) * 100, 0, 100);
}

let pinSvgUid = 1;

const SinglePinSvg: VoidComponent<{ stop: InsetStop; active: boolean }> = (props) => {
  const uid = `lgp-${pinSvgUid++}`;
  const d = 'M 9 2.2 L 15.6 8.4 L 15.6 20.3 Q 15.6 21.8 14.1 21.8 L 3.9 21.8 Q 2.4 21.8 2.4 20.3 L 2.4 8.4 Z';
  return (
    <svg viewBox="0 0 18 24" class="w-full h-full block pointer-events-none" aria-hidden="true">
      <defs>
        <clipPath id={`${uid}c`}>
          <path d={d} />
        </clipPath>
        <Show when={props.stop.alpha < 0.996}>
          <pattern id={`${uid}k`} width="6" height="6" patternUnits="userSpaceOnUse">
            <rect width="6" height="6" fill="#2b303b" />
            <rect width="3" height="3" fill="#464d5c" />
            <rect x="3" y="3" width="3" height="3" fill="#464d5c" />
          </pattern>
        </Show>
      </defs>
      <path
        d={d}
        fill="none"
        stroke={props.active ? 'rgba(255,255,255,0.72)' : 'rgba(155,165,180,0.48)'}
        stroke-width={props.active ? '3.4' : '2.8'}
        stroke-linejoin="round"
      />
      <g clip-path={`url(#${uid}c)`}>
        <Show when={props.stop.alpha < 0.996}>
          <rect width="18" height="24" fill={`url(#${uid}k)`} />
        </Show>
        <Show when={props.stop.alpha > 0.004}>
          <rect width="18" height="24" fill={props.stop.color} fill-opacity={fmt(props.stop.alpha)} />
        </Show>
      </g>
      <path d={d} fill="none" stroke="#1c1f27" stroke-width="1.5" stroke-linejoin="round" />
      <Show when={props.active}>
        <circle cx="9" cy="15.2" r="2.6" fill="#1c1f27" stroke="rgba(255,255,255,0.68)" stroke-width="1.25" />
      </Show>
    </svg>
  );
};

const SplitPinSvg: VoidComponent<{ left: InsetStop; right: InsetStop; activeSide: 'left' | 'right' | null }> = (props) => {
  const uid = `lgp-${pinSvgUid++}`;
  const d = 'M 10 2.2 L 17.2 8.4 L 17.2 20.3 Q 17.2 21.8 15.7 21.8 L 4.3 21.8 Q 2.8 21.8 2.8 20.3 L 2.8 8.4 Z';
  return (
    <svg viewBox="0 0 20 24" class="w-full h-full block pointer-events-none" aria-hidden="true">
      <defs>
        <clipPath id={`${uid}c`}>
          <path d={d} />
        </clipPath>
        <Show when={props.left.alpha < 0.996 || props.right.alpha < 0.996}>
          <pattern id={`${uid}k`} width="6" height="6" patternUnits="userSpaceOnUse">
            <rect width="6" height="6" fill="#2b303b" />
            <rect width="3" height="3" fill="#464d5c" />
            <rect x="3" y="3" width="3" height="3" fill="#464d5c" />
          </pattern>
        </Show>
      </defs>
      <path
        d={d}
        fill="none"
        stroke={props.activeSide ? 'rgba(255,255,255,0.72)' : 'rgba(155,165,180,0.48)'}
        stroke-width={props.activeSide ? '3.6' : '3'}
        stroke-linejoin="round"
      />
      <g clip-path={`url(#${uid}c)`}>
        <Show when={props.left.alpha < 0.996}>
          <rect x="0" y="0" width="10" height="24" fill={`url(#${uid}k)`} />
        </Show>
        <Show when={props.left.alpha > 0.004}>
          <rect x="0" y="0" width="10" height="24" fill={props.left.color} fill-opacity={fmt(props.left.alpha)} />
        </Show>
        <Show when={props.right.alpha < 0.996}>
          <rect x="10" y="0" width="10" height="24" fill={`url(#${uid}k)`} />
        </Show>
        <Show when={props.right.alpha > 0.004}>
          <rect x="10" y="0" width="10" height="24" fill={props.right.color} fill-opacity={fmt(props.right.alpha)} />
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
            stroke="rgba(255,255,255,0.68)"
            stroke-width="1.2"
          />
        )}
      </Show>
    </svg>
  );
};

export interface InsetGradientFormProps {
  spec: LinearGradientSpec;
  onChange: (spec: LinearGradientSpec, css: string, commit: boolean) => void;
}

export const InsetGradientForm: VoidComponent<InsetGradientFormProps> = (props) => {
  const { theme } = useContext(AppContext);
  let trackEl: HTMLDivElement | undefined;
  let swatchBtnEl: HTMLButtonElement | undefined;
  let posInputEl: HTMLInputElement | undefined;

  const [activeIdx, setActiveIdx] = createSignal(1);
  const [posDraft, setPosDraft] = createSignal('0');
  const [posFocused, setPosFocused] = createSignal(false);

  let wheelAcc = 0;
  let wheelTimer: number | undefined;

  const clampedIdx = createMemo(() => clamp(activeIdx(), 0, Math.max(0, props.spec.stops.length - 1)));
  const range = createMemo(() => trackRange(props.spec));
  const activeStop = createMemo(() => props.spec.stops[clampedIdx()]);
  const clusters = createMemo(() => buildStopClusters(props.spec.stops), {
    equals: (a, b) =>
      a.length === b.length &&
      a.every((c, i) => (
        c.start === b[i].start &&
        c.end === b[i].end &&
        c.leftIdx === b[i].leftIdx &&
        c.rightIdx === b[i].rightIdx
      )),
  });
  const activeCluster = createMemo(() => clusterForIndex(props.spec.stops, clampedIdx()));
  const isPair = createMemo(() => {
    const c = activeCluster();
    return Boolean(c && c.end > c.start);
  });

  const rampCss = createMemo(() => {
    const r = range();
    const rampStops = props.spec.stops
      .map((st) => `${formatInsetStopColor(st)} ${fmt(stopToPct(st, r.max))}%`)
      .join(', ');
    return `${props.spec.repeating ? 'repeating-' : ''}linear-gradient(90deg, ${rampStops})`;
  });

  const isSwatchPickerOpen = createMemo(() => {
    const pop = theme.activePopover();
    return pop?.kind === 'color' && pop.target === 'inset-stop';
  });

  // Sync position text input when selected stop changes externally (and input isn't focused).
  createEffect(
    () => ({ pos: activeStop()?.pos ?? 0, focused: posFocused() }),
    ({ pos, focused }) => {
      if (!focused) setPosDraft(fmt(pos));
    },
  );

  // Keep open inset-stop color picker synced when switching selected stop pin/pair side.
  createEffect(
    () => ({ st: activeStop(), curPop: theme.activePopover() }),
    ({ st, curPop }) => {
      if (!st || curPop?.kind !== 'color' || curPop.target !== 'inset-stop') return;
      if (curPop.hex !== st.color || Math.abs(curPop.alphaValue - st.alpha) > 0.002) {
        theme.openPopover({ ...curPop, hex: st.color, alphaValue: st.alpha });
      }
    },
  );

  const commitSpec = (next: LinearGradientSpec, commit: boolean): void => {
    props.onChange(next, formatLinearGradientCss(next), commit);
  };

  const setStopPos = (rawVal: number, commit: boolean, syncText = true): void => {
    const next = cloneSpec(props.spec);
    let idx = clamp(activeIdx(), 0, Math.max(0, next.stops.length - 1));
    const st = next.stops[idx];
    if (!st) return;
    const r = trackRange(next);
    const upperCap = st.unit === 'px' ? 240 : 100;
    const cluster = clusterForIndex(next.stops, idx);
    const rounded = Math.round(rawVal * 100) / 100;

    if (cluster && cluster.end > cluster.start) {
      const { start, end } = cluster;
      const pMin = start > 0 ? next.stops[start - 1].pos : 0;
      const pMax = end + 1 < next.stops.length ? next.stops[end + 1].pos : upperCap;

      if (start === 0 && end >= 2 && rounded > next.stops[0].pos) {
        const clamped = clamp(rounded, 0, pMax);
        for (let k = 1; k <= end; k++) next.stops[k].pos = clamped;
        if (idx === 0) idx = 1;
      } else if (end === next.stops.length - 1 && end - start >= 2 && rounded < next.stops[end].pos) {
        const clamped = clamp(rounded, pMin, next.stops[end].pos);
        for (let k = start; k < end; k++) next.stops[k].pos = clamped;
        if (idx === end) idx = end - 1;
      } else {
        const clamped = clamp(rounded, pMin, pMax);
        for (let k = start; k <= end; k++) next.stops[k].pos = clamped;
      }
    } else {
      const minPos = idx > 0 ? next.stops[idx - 1].pos : 0;
      const maxPos = idx + 1 < next.stops.length ? next.stops[idx + 1].pos : (st.unit === 'px' ? upperCap : r.max);
      st.pos = clamp(rounded, minPos, maxPos);
    }

    setActiveIdx(idx);
    if (syncText) setPosDraft(fmt(next.stops[idx].pos));
    commitSpec(next, commit);
  };

  onSettled(() => {
    const input = posInputEl;
    if (!input) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rawDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? -event.deltaY : event.deltaX;
      const pxDelta = event.deltaMode === 1 ? rawDelta * 24 : event.deltaMode === 2 ? rawDelta * 120 : rawDelta;
      wheelAcc += pxDelta;
      const ticks = Math.trunc(wheelAcc / 14);
      if (!ticks) return;
      wheelAcc -= ticks * 14;
      const base = parseFloat(input.value);
      const cur = Number.isFinite(base) ? base : (activeStop()?.pos ?? 0);
      const step = event.shiftKey ? 5 : 1;
      setStopPos(cur + ticks * step, false, true);
      clearTimeout(wheelTimer);
      wheelTimer = window.setTimeout(() => {
        wheelAcc = 0;
        commitSpec(cloneSpec(props.spec), true);
      }, 180);
    };
    input.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      clearTimeout(wheelTimer);
      input.removeEventListener('wheel', onWheel);
    };
  });

  const handleTrackClick = (event: MouseEvent): void => {
    if (!trackEl) return;
    const next = cloneSpec(props.spec);
    const r = trackRange(next);
    const rect = trackEl.getBoundingClientRect();
    const pct = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const pos = Math.round(pct * r.max);
    let insertAt = next.stops.findIndex((st) => st.pos > pos);
    if (insertAt === -1) insertAt = next.stops.length;
    const neighbor = next.stops[Math.max(0, insertAt - 1)] ?? next.stops[0];
    next.stops.splice(insertAt, 0, {
      color: neighbor?.color ?? '#ffffff',
      alpha: neighbor?.alpha ?? 1,
      pos,
      unit: r.unit,
    });
    setActiveIdx(insertAt);
    commitSpec(next, true);
  };

  const handleSwatchClick = (): void => {
    const cur = activeStop();
    if (!cur || !swatchBtnEl) return;
    if (isSwatchPickerOpen()) {
      theme.closePopover();
      return;
    }
    const idx = clampedIdx();
    const prevColor = cur.color;
    const prevAlpha = cur.alpha;
    const cluster = clusterForIndex(props.spec.stops, idx);
    const linkZero = Boolean(
      cluster && cluster.start === 0 && cluster.end >= 2 && idx === cluster.leftIdx
      && props.spec.stops[0].color === prevColor && Math.abs(props.spec.stops[0].alpha - prevAlpha) < 0.005,
    );
    theme.openPopover({
      kind: 'color',
      target: 'inset-stop',
      anchor: swatchBtnEl,
      label: 'Stop',
      hex: cur.color,
      alpha: true,
      alphaValue: cur.alpha,
      onChange: (hex, alpha) => {
        const next = cloneSpec(props.spec);
        const curIdx = clamp(activeIdx(), 0, Math.max(0, next.stops.length - 1));
        const st = next.stops[curIdx];
        if (!st) return;
        st.color = hex.toLowerCase();
        st.alpha = clamp(alpha, 0, 1);
        if (linkZero && curIdx === idx && next.stops[0]) {
          next.stops[0].color = st.color;
          next.stops[0].alpha = st.alpha;
        }
        commitSpec(next, false);
      },
      onCommit: () => commitSpec(cloneSpec(props.spec), true),
    });
  };

  return (
    <div
      id="surface-grad-form"
      aria-label="Linear gradient inset controls"
      class="surface-grad-form flex flex-col gap-[8px] px-[10px] py-[8px] border border-line rounded-[9px] bg-well"
    >
      {/* Track, active midpoint triangle, and stop pins */}
      <div class="relative pt-[9px] pb-[21px] px-[10px] select-none touch-none">
        <div
          ref={(el) => { trackEl = el; }}
          title="Click track to add a stop · Drag pins together for a hard edge"
          class="relative h-[20px] rounded-[6px] border border-line-strong cursor-crosshair shadow-[inset_0_1px_2px_rgb(0_0_0/0.14)]"
          style={{
            '--ramp': rampCss(),
            'background-image':
              'var(--ramp, none), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)',
            'background-size': '100% 100%, 10px 10px',
            'background-position': '0 0, 0 0',
            'background-repeat': 'no-repeat, repeat',
            'background-clip': 'padding-box',
          }}
          onClick={handleTrackClick}
        />

        <div class="absolute left-[11px] right-[11px] top-[2px] h-[6px] pointer-events-none">
          <Show when={activeStop()}>
            {(st) => (
              <span
                class="absolute top-0 -translate-x-1/2 w-0 h-0 border-l-[4.5px] border-r-[4.5px] border-t-[5.5px] border-l-transparent border-r-transparent border-t-ink drop-shadow-[0_1px_1px_rgb(0_0_0/0.28)]"
                style={{ left: `${stopToPct(st(), range().max)}%` }}
              />
            )}
          </Show>
        </div>

        <div class="absolute left-[11px] right-[11px] top-[21px] h-[24px] pointer-events-none">
          <For each={clusters()}>
            {(cluster) => {
              const isSplit = cluster.end > cluster.start;
              if (isSplit) {
                const { start, end, leftIdx, rightIdx } = cluster;
                const leftStop = () => props.spec.stops[leftIdx];
                const rightStop = () => props.spec.stops[rightIdx];
                const containsActive = () => clampedIdx() >= start && clampedIdx() <= end;
                const activeSide = (): 'left' | 'right' | null => (
                  !containsActive() ? null : clampedIdx() >= rightIdx ? 'right' : 'left'
                );

                return (
                  <button
                    type="button"
                    data-active={String(activeSide() !== null)}
                    data-hard="true"
                    title={`Hard stop @ ${fmt(leftStop().pos)}${leftStop().unit} — tap to switch side, drag left/right to split, Alt+drag to move together`}
                    aria-label={`Hard stop ${leftIdx + 1} and ${rightIdx + 1} at ${fmt(leftStop().pos)}${leftStop().unit}`}
                    class={[
                      'absolute top-0 -translate-x-1/2 w-[20px] h-[24px] p-0 border-0 bg-transparent cursor-ew-resize pointer-events-auto touch-none grid place-items-center transition-transform duration-100 hover:scale-[1.08]',
                      { 'z-[3]': activeSide() !== null },
                    ]}
                    style={{ left: `${stopToPct(leftStop(), range().max)}%` }}
                    onPointerDown={(ev) => {
                      if (ev.button !== 0 || !trackEl) return;
                      ev.stopPropagation();
                      ev.preventDefault();
                      const trackRect = trackEl.getBoundingClientRect();
                      const startX = ev.clientX;
                      let dragged = false;
                      let dragMode: 'undecided' | 'left' | 'right' | 'pair' = 'undecided';
                      let working = cloneSpec(props.spec);
                      const r = trackRange(working);
                      const outerMin = start > 0 ? working.stops[start - 1].pos : 0;
                      const outerMax = end + 1 < working.stops.length ? working.stops[end + 1].pos : r.max;
                      const stackedAtZero = start === 0 && end >= 2;
                      const stackedAtEnd = end === working.stops.length - 1 && end - start >= 2;

                      const onMove = (moveEv: PointerEvent): void => {
                        const dx = moveEv.clientX - startX;
                        if (dragMode === 'undecided') {
                          if (Math.abs(dx) < 4) return;
                          dragged = true;
                          if (moveEv.altKey || (stackedAtZero && dx > 0) || (stackedAtEnd && dx < 0)) {
                            dragMode = 'pair';
                            setActiveIdx(stackedAtZero ? leftIdx : stackedAtEnd ? rightIdx : (containsActive() ? clampedIdx() : leftIdx));
                          } else if (dx < 0) {
                            dragMode = 'left';
                            setActiveIdx(leftIdx);
                          } else {
                            dragMode = 'right';
                            setActiveIdx(rightIdx);
                          }
                        }
                        working = cloneSpec(working);
                        const pct = clamp((moveEv.clientX - trackRect.left) / Math.max(1, trackRect.width), 0, 1);
                        let val = pct * r.max;
                        if (moveEv.shiftKey) {
                          const snap = r.unit === '%' ? 5 : 2;
                          val = Math.round(val / snap) * snap;
                        } else {
                          val = Math.round(val);
                        }
                        if (dragMode === 'pair') {
                          const clamped = clamp(val, outerMin, outerMax);
                          const moveFrom = stackedAtZero ? start + 1 : start;
                          const moveTo = stackedAtEnd ? end - 1 : end;
                          for (let k = moveFrom; k <= moveTo; k++) working.stops[k].pos = clamped;
                        } else if (dragMode === 'left') {
                          const clamped = clamp(val, outerMin, working.stops[rightIdx].pos);
                          for (let k = start; k <= leftIdx; k++) working.stops[k].pos = clamped;
                        } else {
                          const clamped = clamp(val, working.stops[leftIdx].pos, outerMax);
                          for (let k = rightIdx; k <= end; k++) working.stops[k].pos = clamped;
                        }
                        commitSpec(working, false);
                      };

                      const onUp = (): void => {
                        window.removeEventListener('pointermove', onMove);
                        window.removeEventListener('pointerup', onUp);
                        window.removeEventListener('pointercancel', onUp);
                        if (!dragged) {
                          setActiveIdx(clampedIdx() === leftIdx ? rightIdx : leftIdx);
                        } else {
                          commitSpec(cloneSpec(working), true);
                        }
                      };
                      window.addEventListener('pointermove', onMove);
                      window.addEventListener('pointerup', onUp);
                      window.addEventListener('pointercancel', onUp);
                    }}
                    onDblClick={(ev) => {
                      ev.stopPropagation();
                      if (props.spec.stops.length <= 2) return;
                      const next = cloneSpec(props.spec);
                      const dropIdx = clampedIdx() === rightIdx ? rightIdx : leftIdx;
                      next.stops.splice(dropIdx, 1);
                      setActiveIdx(clamp(clampedIdx(), 0, next.stops.length - 1));
                      commitSpec(next, true);
                    }}
                  >
                    <SplitPinSvg left={leftStop()} right={rightStop()} activeSide={activeSide()} />
                  </button>
                );
              }

              const idx = cluster.start;
              const st = () => props.spec.stops[idx];
              const isActive = () => idx === clampedIdx();
              return (
                <button
                  type="button"
                  data-active={String(isActive())}
                  title={`${formatInsetStopColor(st())} @ ${fmt(st().pos)}${st().unit} (drag to neighbor for hard edge)`}
                  aria-label={`Stop ${idx + 1} at ${fmt(st().pos)}${st().unit}`}
                  class={[
                    'absolute top-0 -translate-x-1/2 w-[18px] h-[24px] p-0 border-0 bg-transparent cursor-ew-resize pointer-events-auto touch-none grid place-items-center transition-transform duration-100 hover:scale-[1.08]',
                    { 'z-[3]': isActive() },
                  ]}
                  style={{ left: `${stopToPct(st(), range().max)}%` }}
                  onPointerDown={(ev) => {
                    if (ev.button !== 0 || !trackEl) return;
                    ev.stopPropagation();
                    ev.preventDefault();
                    setActiveIdx(idx);
                    const trackRect = trackEl.getBoundingClientRect();
                    let working = cloneSpec(props.spec);
                    const r = trackRange(working);
                    const minPos = idx > 0 ? working.stops[idx - 1].pos : 0;
                    const maxPos = idx + 1 < working.stops.length ? working.stops[idx + 1].pos : r.max;
                    let moved = false;

                    const onMove = (moveEv: PointerEvent): void => {
                      moved = true;
                      working = cloneSpec(working);
                      const pct = clamp((moveEv.clientX - trackRect.left) / Math.max(1, trackRect.width), 0, 1);
                      let val = pct * r.max;
                      if (moveEv.shiftKey) {
                        const snap = r.unit === '%' ? 5 : 2;
                        val = Math.round(val / snap) * snap;
                      } else {
                        val = Math.round(val);
                      }
                      working.stops[idx].pos = clamp(val, minPos, maxPos);
                      commitSpec(working, false);
                    };

                    const onUp = (): void => {
                      window.removeEventListener('pointermove', onMove);
                      window.removeEventListener('pointerup', onUp);
                      window.removeEventListener('pointercancel', onUp);
                      if (moved) commitSpec(cloneSpec(working), true);
                    };
                    window.addEventListener('pointermove', onMove);
                    window.addEventListener('pointerup', onUp);
                    window.addEventListener('pointercancel', onUp);
                  }}
                  onDblClick={(ev) => {
                    ev.stopPropagation();
                    if (props.spec.stops.length <= 2) return;
                    const next = cloneSpec(props.spec);
                    next.stops.splice(idx, 1);
                    setActiveIdx(clamp(clampedIdx(), 0, next.stops.length - 1));
                    commitSpec(next, true);
                  }}
                >
                  <SinglePinSvg stop={st()} active={isActive()} />
                </button>
              );
            }}
          </For>
        </div>
      </div>

      {/* Stop controls row */}
      <div class="flex items-center gap-[6px] flex-wrap">
        <Show when={isPair() && activeCluster()}>
          {(c) => {
            const leftStop = () => props.spec.stops[c().leftIdx];
            const rightStop = () => props.spec.stops[c().rightIdx];
            const leftActive = () => clampedIdx() < c().rightIdx;
            return (
              <div class="inline-flex items-stretch h-[28px] border border-line-strong rounded-[7px] overflow-hidden bg-surface flex-none">
                <button
                  type="button"
                  aria-label="Select left side of hard stop"
                  aria-pressed={ariaBool(leftActive())}
                  title={`Outer / left stop (${formatInsetStopColor(leftStop())})`}
                  class="relative w-[26px] h-full p-0 border-0 cursor-pointer"
                  style={{
                    '--swatch': formatInsetStopColor(leftStop()),
                    'background-image':
                      'linear-gradient(var(--swatch, transparent), var(--swatch, transparent)), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)',
                    'background-size': '100% 100%, 8px 8px',
                    'background-repeat': 'no-repeat, repeat',
                  }}
                  onClick={() => setActiveIdx(c().leftIdx)}
                >
                  <Show when={leftActive()}>
                    <span class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[7px] h-[7px] rounded-full bg-[#1c1f27] shadow-[0_0_0_1.5px_rgba(255,255,255,0.85)]" />
                  </Show>
                </button>
                <button
                  type="button"
                  aria-label="Select right side of hard stop"
                  aria-pressed={ariaBool(!leftActive())}
                  title={`Inner / right stop (${formatInsetStopColor(rightStop())})`}
                  class="relative w-[26px] h-full p-0 border-0 border-l border-line-strong cursor-pointer"
                  style={{
                    '--swatch': formatInsetStopColor(rightStop()),
                    'background-image':
                      'linear-gradient(var(--swatch, transparent), var(--swatch, transparent)), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)',
                    'background-size': '100% 100%, 8px 8px',
                    'background-repeat': 'no-repeat, repeat',
                  }}
                  onClick={() => setActiveIdx(c().rightIdx)}
                >
                  <Show when={!leftActive()}>
                    <span class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[7px] h-[7px] rounded-full bg-[#1c1f27] shadow-[0_0_0_1.5px_rgba(255,255,255,0.85)]" />
                  </Show>
                </button>
              </div>
            );
          }}
        </Show>

        <button
          ref={(el) => { swatchBtnEl = el; }}
          type="button"
          data-popover-trigger="true"
          aria-haspopup="dialog"
          aria-expanded={ariaBool(isSwatchPickerOpen())}
          aria-label="Selected stop color"
          title="Stop color (supports alpha / transparent)"
          class="lg-swatch relative w-[28px] h-[28px] p-0 border border-line-strong rounded-full cursor-pointer flex-none transition-[transform,border-color,box-shadow] duration-150 hover:scale-[1.06] aria-[expanded=true]:border-ink aria-[expanded=true]:shadow-[0_0_0_1.5px_var(--ink)]"
          style={{
            '--swatch': activeStop() ? formatInsetStopColor(activeStop()!) : 'transparent',
            'background-image':
              'linear-gradient(var(--swatch, transparent), var(--swatch, transparent)), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)',
            'background-size': '100% 100%, 8px 8px',
            'background-origin': 'border-box',
            'background-clip': 'border-box',
            'background-repeat': 'no-repeat, repeat',
          }}
          onClick={handleSwatchClick}
        />

        {/* Segmented position + unit input */}
        <div class="inline-flex items-stretch h-[28px] border border-line rounded-[7px] bg-surface overflow-hidden flex-none transition-[border-color,box-shadow] duration-150 hover:border-line-strong focus-within:border-accent focus-within:shadow-[0_0_0_1px_var(--accent)]">
          <input
            ref={(el) => { posInputEl = el; }}
            type="text"
            inputmode="decimal"
            autocomplete="off"
            spellcheck="false"
            aria-label="Stop position"
            value={posDraft()}
            class="w-[48px] h-full px-[7px] border-0 bg-transparent text-ink font-mono text-[0.8rem] tabular-nums text-right outline-none"
            onFocus={(e) => {
              setPosFocused(true);
              e.currentTarget.select();
            }}
            onInput={(e) => {
              const raw = e.currentTarget.value;
              setPosDraft(raw);
              const v = parseFloat(raw.trim());
              if (Number.isFinite(v)) setStopPos(v, false, false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                const base = parseFloat(e.currentTarget.value);
                const cur = Number.isFinite(base) ? base : (activeStop()?.pos ?? 0);
                const step = e.shiftKey ? 5 : 1;
                setStopPos(cur + (e.key === 'ArrowUp' ? step : -step), true, true);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const v = parseFloat(e.currentTarget.value.trim());
                if (Number.isFinite(v)) setStopPos(v, true, true);
                else setPosDraft(fmt(activeStop()?.pos ?? 0));
                e.currentTarget.blur();
              }
            }}
            onBlur={(e) => {
              setPosFocused(false);
              const v = parseFloat(e.currentTarget.value.trim());
              if (Number.isFinite(v)) setStopPos(v, true, true);
              else setPosDraft(fmt(activeStop()?.pos ?? 0));
            }}
          />
          <div class="relative inline-flex items-center gap-[3px] h-full pl-[8px] pr-[7px] border-l border-line text-muted text-[0.76rem] font-[550] cursor-pointer transition-colors duration-150 hover:bg-well hover:text-ink">
            <span class="pointer-events-none">{activeStop()?.unit ?? 'px'}</span>
            <ChevronDownIcon class="w-[11px] h-[11px] flex-none pointer-events-none opacity-[0.78]" />
            <select
              aria-label="Stop unit"
              value={activeStop()?.unit ?? 'px'}
              class="absolute inset-0 w-full h-full opacity-0 cursor-pointer border-0 m-0 appearance-none"
              onChange={(e) => {
                const nextUnit: InsetStopUnit = e.currentTarget.value === 'px' ? 'px' : '%';
                const next = cloneSpec(props.spec);
                for (const st of next.stops) {
                  if (st.unit === nextUnit) continue;
                  st.pos = nextUnit === '%'
                    ? Math.round(clamp((st.pos / 48) * 100, 0, 100))
                    : Math.round(clamp((st.pos / 100) * 48, 0, 240));
                  st.unit = nextUnit;
                }
                commitSpec(next, true);
              }}
            >
              <option value="px">px</option>
              <option value="%">%</option>
            </select>
          </div>
        </div>

        <button
          type="button"
          disabled={props.spec.stops.length <= 2}
          title="Delete selected stop"
          aria-label="Delete selected stop"
          class="inline-flex items-center justify-center w-[28px] h-[28px] p-0 border border-line rounded-[7px] bg-surface text-muted flex-none cursor-pointer transition-colors duration-150 hover:enabled:text-danger hover:enabled:border-danger-line disabled:opacity-[0.35] disabled:cursor-default"
          onClick={() => {
            if (props.spec.stops.length <= 2) return;
            const next = cloneSpec(props.spec);
            const idx = clampedIdx();
            next.stops.splice(idx, 1);
            setActiveIdx(clamp(idx, 0, next.stops.length - 1));
            commitSpec(next, true);
          }}
        >
          <CloseIcon />
        </button>

        <button
          type="button"
          aria-pressed={ariaBool(props.spec.repeating)}
          title="Toggle repeating-linear-gradient()"
          class="ml-auto inline-flex items-center justify-center h-[28px] px-[9px] border border-line rounded-[7px] bg-surface text-ink text-[0.76rem] font-[550] whitespace-nowrap flex-none cursor-pointer transition-colors duration-150 hover:border-line-strong aria-[pressed=true]:bg-ink aria-[pressed=true]:border-ink aria-[pressed=true]:text-ink-inverse"
          onClick={() => {
            const next = cloneSpec(props.spec);
            next.repeating = !next.repeating;
            commitSpec(next, true);
          }}
        >
          Repeat
        </button>
      </div>
    </div>
  );
};

export default InsetGradientForm;
