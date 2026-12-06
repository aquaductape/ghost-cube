// Compact CSS linear-gradient form for the Stickers "Inset" mode.
// Contains ONLY linear-gradient form inputs: interactive gradient stop ramp
// with Inkscape-style pentagon / split hard-edge pins, touch-friendly Left|Right
// hard-stop selector, stop color swatch (lazy Preact react-colorful with alpha),
// unified position + unit (px / %) control with keyboard & wheel stepping,
// delete stop button, and Repeat toggle (linear-gradient vs repeating-linear-gradient).

import { clamp } from './math';
import { formatInsetStopColor, formatLinearGradientCss } from './sticker-inset';
import type { InsetStop, InsetStopUnit, LinearGradientSpec } from './sticker-inset';

export interface InsetGradientFormOptions {
  container: HTMLElement;
  openColorPicker: (opts: {
    target: string;
    anchor: HTMLElement;
    label: string;
    hex: string;
    alphaValue: number;
    onChange: (hex: string, alpha: number) => void;
    onCommit: () => void;
  }) => void;
  syncColorPicker: (target: string, hex: string, alphaValue: number) => void;
  onChange: (spec: LinearGradientSpec, css: string, commit: boolean) => void;
}

export interface InsetGradientFormHandle {
  setSpec(spec: LinearGradientSpec): void;
  getSpec(): LinearGradientSpec;
}

interface StopCluster {
  start: number;
  end: number;
  leftIdx: number;
  rightIdx: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
let svgUid = 1;

const fmt = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgNode<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function appendCheckerPattern(defs: SVGDefsElement, patId: string): void {
  const pat = svgNode('pattern', {
    id: patId,
    width: '8',
    height: '8',
    patternUnits: 'userSpaceOnUse',
  });
  pat.append(
    svgNode('rect', { width: '8', height: '8', fill: 'var(--lg-chk-b)' }),
    svgNode('rect', { width: '4', height: '4', fill: 'var(--lg-chk-a)' }),
    svgNode('rect', { x: '4', y: '4', width: '4', height: '4', fill: 'var(--lg-chk-a)' }),
  );
  defs.append(pat);
}

function makeSinglePinSvg(st: InsetStop, active: boolean): SVGSVGElement {
  const id = `lgp-${svgUid++}`;
  const d = 'M 9 2.2 L 15.2 8.2 L 15.2 20.3 Q 15.2 21.8 13.7 21.8 L 4.3 21.8 Q 2.8 21.8 2.8 20.3 L 2.8 8.2 Z';
  const svg = svgNode('svg', { viewBox: '0 0 18 24', 'aria-hidden': 'true' });
  const defs = svgNode('defs', {});
  const clip = svgNode('clipPath', { id: `${id}c` });
  clip.append(svgNode('path', { d }));
  defs.append(clip);
  if (st.alpha < 0.996) appendCheckerPattern(defs, `${id}k`);
  svg.append(defs);

  svg.append(svgNode('path', {
    d,
    fill: 'none',
    stroke: active ? 'rgba(255,255,255,0.72)' : 'rgba(155,165,180,0.48)',
    'stroke-width': active ? '3.6' : '3',
    'stroke-linejoin': 'round',
  }));

  const fillG = svgNode('g', { 'clip-path': `url(#${id}c)` });
  if (st.alpha < 0.996) fillG.append(svgNode('rect', { width: '18', height: '24', fill: `url(#${id}k)` }));
  if (st.alpha > 0.004) {
    fillG.append(svgNode('rect', { width: '18', height: '24', fill: st.color, 'fill-opacity': fmt(st.alpha) }));
  }
  svg.append(fillG);

  svg.append(svgNode('path', {
    d,
    fill: 'none',
    stroke: '#1c1f27',
    'stroke-width': '1.5',
    'stroke-linejoin': 'round',
  }));

  if (active) {
    svg.append(svgNode('circle', {
      cx: '9',
      cy: '15.2',
      r: '2.6',
      fill: '#1c1f27',
      stroke: 'rgba(255,255,255,0.68)',
      'stroke-width': '1.25',
    }));
  }
  return svg;
}

function makeSplitPinSvg(left: InsetStop, right: InsetStop, activeSide: 'left' | 'right' | null): SVGSVGElement {
  const id = `lgp-${svgUid++}`;
  const d = 'M 10 2.2 L 17.2 8.4 L 17.2 20.3 Q 17.2 21.8 15.7 21.8 L 4.3 21.8 Q 2.8 21.8 2.8 20.3 L 2.8 8.4 Z';
  const svg = svgNode('svg', { viewBox: '0 0 20 24', 'aria-hidden': 'true' });
  const defs = svgNode('defs', {});
  const clip = svgNode('clipPath', { id: `${id}c` });
  clip.append(svgNode('path', { d }));
  defs.append(clip);
  if (left.alpha < 0.996 || right.alpha < 0.996) appendCheckerPattern(defs, `${id}k`);
  svg.append(defs);

  svg.append(svgNode('path', {
    d,
    fill: 'none',
    stroke: activeSide ? 'rgba(255,255,255,0.72)' : 'rgba(155,165,180,0.48)',
    'stroke-width': activeSide ? '3.6' : '3',
    'stroke-linejoin': 'round',
  }));

  const fillG = svgNode('g', { 'clip-path': `url(#${id}c)` });
  if (left.alpha < 0.996) fillG.append(svgNode('rect', { x: '0', y: '0', width: '10', height: '24', fill: `url(#${id}k)` }));
  if (left.alpha > 0.004) {
    fillG.append(svgNode('rect', { x: '0', y: '0', width: '10', height: '24', fill: left.color, 'fill-opacity': fmt(left.alpha) }));
  }
  if (right.alpha < 0.996) fillG.append(svgNode('rect', { x: '10', y: '0', width: '10', height: '24', fill: `url(#${id}k)` }));
  if (right.alpha > 0.004) {
    fillG.append(svgNode('rect', { x: '10', y: '0', width: '10', height: '24', fill: right.color, 'fill-opacity': fmt(right.alpha) }));
  }
  svg.append(fillG);

  svg.append(svgNode('path', {
    d,
    fill: 'none',
    stroke: '#1c1f27',
    'stroke-width': '1.5',
    'stroke-linejoin': 'round',
  }));

  if (activeSide) {
    svg.append(svgNode('circle', {
      cx: activeSide === 'left' ? '6.4' : '13.6',
      cy: '15.4',
      r: '2.1',
      fill: '#1c1f27',
      stroke: 'rgba(255,255,255,0.68)',
      'stroke-width': '1.2',
    }));
  }
  return svg;
}

function sameStopPos(a: InsetStop, b: InsetStop): boolean {
  return Math.abs(a.pos - b.pos) < 0.01 && a.unit === b.unit;
}

// Group consecutive coincident stops (2, 3, or more stacked at the same position,
// e.g. when a hard edge is dragged down to 0px and coincides with stop 0).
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

export function mountInsetGradientForm(opts: InsetGradientFormOptions): InsetGradientFormHandle {
  let spec: LinearGradientSpec = {
    repeating: false,
    stops: [
      { color: '#ffffff', alpha: 1, pos: 0, unit: 'px' },
      { color: '#ffffff', alpha: 1, pos: 10, unit: 'px' },
      { color: '#1a1c20', alpha: 1, pos: 10, unit: 'px' },
      { color: '#1a1c20', alpha: 1, pos: 48, unit: 'px' },
    ],
  };
  let activeIdx = 1;

  // Build ONLY linear-gradient form inputs: stop track + pins + stop controls row.
  const trackWrap = el('div', 'lg-track-wrap');
  const track = el('div', 'lg-track');
  track.title = 'Click track to add a stop · Drag pins together for a hard edge';
  const midpoints = el('div', 'lg-midpoints');
  const pins = el('div', 'lg-pins');
  trackWrap.append(track, midpoints, pins);

  const controls = el('div', 'lg-controls');

  const pairSwitch = el('div', 'lg-pair-switch');
  pairSwitch.hidden = true;
  const pairLeftBtn = el('button', 'lg-pair-btn');
  pairLeftBtn.type = 'button';
  pairLeftBtn.setAttribute('aria-label', 'Select left side of hard stop');
  const pairRightBtn = el('button', 'lg-pair-btn');
  pairRightBtn.type = 'button';
  pairRightBtn.setAttribute('aria-label', 'Select right side of hard stop');
  pairSwitch.append(pairLeftBtn, pairRightBtn);

  const swatchBtn = el('button', 'lg-swatch');
  swatchBtn.type = 'button';
  swatchBtn.setAttribute('aria-haspopup', 'dialog');
  swatchBtn.setAttribute('aria-expanded', 'false');
  swatchBtn.setAttribute('aria-label', 'Selected stop color');
  swatchBtn.title = 'Stop color (supports alpha / transparent)';

  // Unified segmented position + unit field: [ 10 | px ▾ ]
  const posGroup = el('div', 'lg-pos-group');
  const posInput = el('input', 'lg-num');
  posInput.type = 'text';
  posInput.inputMode = 'decimal';
  posInput.autocomplete = 'off';
  posInput.spellcheck = false;
  posInput.setAttribute('aria-label', 'Stop position');

  const unitWrap = el('div', 'lg-unit-wrap');
  const unitLabel = el('span', 'lg-unit-label', 'px');
  const unitChevron = svgNode('svg', {
    class: 'lg-unit-chevron',
    viewBox: '0 0 12 12',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.6',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  unitChevron.append(svgNode('path', { d: 'M3 4.5l3 3 3-3' }));
  const unitSelect = el('select', 'lg-select');
  unitSelect.setAttribute('aria-label', 'Stop unit');
  for (const u of ['px', '%'] as const) {
    const opt = document.createElement('option');
    opt.value = u;
    opt.textContent = u;
    unitSelect.append(opt);
  }
  unitWrap.append(unitLabel, unitChevron, unitSelect);
  posGroup.append(posInput, unitWrap);

  const deleteBtn = el('button', 'lg-btn lg-danger');
  deleteBtn.type = 'button';
  deleteBtn.title = 'Delete selected stop';
  deleteBtn.setAttribute('aria-label', 'Delete selected stop');
  const delIcon = svgNode('svg', {
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.75',
    'stroke-linecap': 'round',
    'aria-hidden': 'true',
  });
  delIcon.append(svgNode('path', { d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' }));
  deleteBtn.append(delIcon);

  const repeatBtn = el('button', 'lg-btn lg-repeat', 'Repeat');
  repeatBtn.type = 'button';
  repeatBtn.title = 'Toggle repeating-linear-gradient()';
  repeatBtn.setAttribute('aria-pressed', 'false');

  controls.append(pairSwitch, swatchBtn, posGroup, deleteBtn, repeatBtn);
  opts.container.replaceChildren(trackWrap, controls);

  const emit = (commit = false) => {
    const copy = cloneSpec(spec);
    opts.onChange(copy, formatLinearGradientCss(copy), commit);
  };

  function render({ syncPosText = true } = {}): void {
    activeIdx = clamp(activeIdx, 0, Math.max(0, spec.stops.length - 1));
    const range = trackRange(spec);

    const rampStops = spec.stops
      .map((st) => `${formatInsetStopColor(st)} ${fmt(stopToPct(st, range.max))}%`)
      .join(', ');
    track.style.setProperty('--ramp', `${spec.repeating ? 'repeating-' : ''}linear-gradient(90deg, ${rampStops})`);

    midpoints.replaceChildren();
    const activeSt = spec.stops[activeIdx];
    if (activeSt) {
      const tri = el('span', 'lg-mid');
      tri.style.left = `${stopToPct(activeSt, range.max)}%`;
      midpoints.append(tri);
    }

    pins.replaceChildren();
    const clusters = buildStopClusters(spec.stops);
    for (const cluster of clusters) {
      const { start, end, leftIdx, rightIdx } = cluster;
      if (end > start) {
        const leftStop = spec.stops[leftIdx];
        const rightStop = spec.stops[rightIdx];
        const containsActive = activeIdx >= start && activeIdx <= end;
        const activeSide: 'left' | 'right' | null = !containsActive
          ? null
          : activeIdx >= rightIdx
            ? 'right'
            : 'left';
        const pin = el('button', 'lg-pin lg-pin-split');
        pin.type = 'button';
        pin.dataset.active = String(activeSide !== null);
        pin.dataset.hard = 'true';
        pin.style.left = `${stopToPct(leftStop, range.max)}%`;
        pin.title = `Hard stop @ ${fmt(leftStop.pos)}${leftStop.unit} — tap to switch side, drag left/right to split, Alt+drag to move together`;
        pin.setAttribute('aria-label', `Hard stop ${leftIdx + 1} and ${rightIdx + 1} at ${fmt(leftStop.pos)}${leftStop.unit}`);
        pin.append(makeSplitPinSvg(leftStop, rightStop, activeSide));

        pin.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();

          const trackRect = track.getBoundingClientRect();
          const startX = ev.clientX;
          let dragged = false;
          let dragMode: 'undecided' | 'left' | 'right' | 'pair' = 'undecided';
          const outerMin = start > 0 ? spec.stops[start - 1].pos : 0;
          const outerMax = end + 1 < spec.stops.length ? spec.stops[end + 1].pos : range.max;
          const stackedAtZero = start === 0 && end >= 2;
          const stackedAtEnd = end === spec.stops.length - 1 && end - start >= 2;

          const onMove = (moveEv: PointerEvent) => {
            const dx = moveEv.clientX - startX;
            if (dragMode === 'undecided') {
              if (Math.abs(dx) < 4) return;
              dragged = true;
              if (moveEv.altKey || (stackedAtZero && dx > 0) || (stackedAtEnd && dx < 0)) {
                dragMode = 'pair';
                activeIdx = stackedAtZero ? leftIdx : stackedAtEnd ? rightIdx : (containsActive ? activeIdx : leftIdx);
              } else if (dx < 0) {
                dragMode = 'left';
                activeIdx = leftIdx;
              } else {
                dragMode = 'right';
                activeIdx = rightIdx;
              }
            }
            const pct = clamp((moveEv.clientX - trackRect.left) / Math.max(1, trackRect.width), 0, 1);
            let val = pct * range.max;
            if (moveEv.shiftKey) {
              const snap = range.unit === '%' ? 5 : 2;
              val = Math.round(val / snap) * snap;
            } else {
              val = Math.round(val);
            }
            if (dragMode === 'pair') {
              const clamped = clamp(val, outerMin, outerMax);
              const moveFrom = stackedAtZero ? start + 1 : start;
              const moveTo = stackedAtEnd ? end - 1 : end;
              for (let k = moveFrom; k <= moveTo; k++) spec.stops[k].pos = clamped;
            } else if (dragMode === 'left') {
              const clamped = clamp(val, outerMin, spec.stops[rightIdx].pos);
              for (let k = start; k <= leftIdx; k++) spec.stops[k].pos = clamped;
            } else {
              const clamped = clamp(val, spec.stops[leftIdx].pos, outerMax);
              for (let k = rightIdx; k <= end; k++) spec.stops[k].pos = clamped;
            }
            render();
            emit(false);
          };

          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            if (!dragged) {
              activeIdx = activeIdx === leftIdx ? rightIdx : leftIdx;
              render();
            } else {
              emit(true);
            }
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onUp);
        });

        pin.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          if (spec.stops.length <= 2) return;
          const dropIdx = activeIdx === rightIdx ? rightIdx : leftIdx;
          spec.stops.splice(dropIdx, 1);
          activeIdx = clamp(activeIdx, 0, spec.stops.length - 1);
          render();
          emit(true);
        });

        pins.append(pin);
      } else {
        const idx = start;
        const st = spec.stops[idx];
        const active = idx === activeIdx;
        const pin = el('button', 'lg-pin');
        pin.type = 'button';
        pin.dataset.active = String(active);
        pin.style.left = `${stopToPct(st, range.max)}%`;
        pin.title = `${formatInsetStopColor(st)} @ ${fmt(st.pos)}${st.unit} (drag to neighbor for hard edge)`;
        pin.setAttribute('aria-label', `Stop ${idx + 1} at ${fmt(st.pos)}${st.unit}`);
        pin.append(makeSinglePinSvg(st, active));

        pin.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();
          activeIdx = idx;
          render();
          const trackRect = track.getBoundingClientRect();
          const minPos = idx > 0 ? spec.stops[idx - 1].pos : 0;
          const maxPos = idx + 1 < spec.stops.length ? spec.stops[idx + 1].pos : range.max;
          let moved = false;

          const onMove = (moveEv: PointerEvent) => {
            moved = true;
            const pct = clamp((moveEv.clientX - trackRect.left) / Math.max(1, trackRect.width), 0, 1);
            let val = pct * range.max;
            if (moveEv.shiftKey) {
              const snap = range.unit === '%' ? 5 : 2;
              val = Math.round(val / snap) * snap;
            } else {
              val = Math.round(val);
            }
            st.pos = clamp(val, minPos, maxPos);
            render();
            emit(false);
          };

          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            if (moved) emit(true);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onUp);
        });

        pin.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          if (spec.stops.length <= 2) return;
          spec.stops.splice(idx, 1);
          activeIdx = clamp(activeIdx, 0, spec.stops.length - 1);
          render();
          emit(true);
        });

        pins.append(pin);
      }
    }

    const cur = spec.stops[activeIdx];
    if (!cur) return;

    const cluster = clusterForIndex(spec.stops, activeIdx);
    const isPair = Boolean(cluster && cluster.end > cluster.start);
    pairSwitch.hidden = !isPair;
    if (cluster && isPair) {
      const ls = spec.stops[cluster.leftIdx];
      const rs = spec.stops[cluster.rightIdx];
      pairLeftBtn.style.setProperty('--swatch', formatInsetStopColor(ls));
      pairLeftBtn.setAttribute('aria-pressed', String(activeIdx < cluster.rightIdx));
      pairLeftBtn.title = `Outer / left stop (${formatInsetStopColor(ls)})`;
      pairRightBtn.style.setProperty('--swatch', formatInsetStopColor(rs));
      pairRightBtn.setAttribute('aria-pressed', String(activeIdx >= cluster.rightIdx));
      pairRightBtn.title = `Inner / right stop (${formatInsetStopColor(rs)})`;
    }

    swatchBtn.style.setProperty('--swatch', formatInsetStopColor(cur));
    if (syncPosText) posInput.value = fmt(cur.pos);
    unitSelect.value = cur.unit;
    unitLabel.textContent = cur.unit;
    deleteBtn.disabled = spec.stops.length <= 2;
    repeatBtn.setAttribute('aria-pressed', String(spec.repeating));

    opts.syncColorPicker('inset-stop', cur.color, cur.alpha);
  }

  track.addEventListener('click', (event) => {
    const range = trackRange(spec);
    const rect = track.getBoundingClientRect();
    const pct = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const pos = Math.round(pct * range.max);
    let insertAt = spec.stops.findIndex((st) => st.pos > pos);
    if (insertAt === -1) insertAt = spec.stops.length;
    const neighbor = spec.stops[Math.max(0, insertAt - 1)] ?? spec.stops[0];
    spec.stops.splice(insertAt, 0, {
      color: neighbor?.color ?? '#ffffff',
      alpha: neighbor?.alpha ?? 1,
      pos,
      unit: range.unit,
    });
    activeIdx = insertAt;
    render();
    emit(true);
  });

  pairLeftBtn.addEventListener('click', () => {
    const cluster = clusterForIndex(spec.stops, activeIdx);
    if (!cluster || cluster.end === cluster.start) return;
    activeIdx = cluster.leftIdx;
    render();
  });

  pairRightBtn.addEventListener('click', () => {
    const cluster = clusterForIndex(spec.stops, activeIdx);
    if (!cluster || cluster.end === cluster.start) return;
    activeIdx = cluster.rightIdx;
    render();
  });

  swatchBtn.addEventListener('click', () => {
    const cur = spec.stops[activeIdx];
    if (!cur) return;
    const prevColor = cur.color;
    const prevAlpha = cur.alpha;
    const cluster = clusterForIndex(spec.stops, activeIdx);
    const linkZero = Boolean(
      cluster && cluster.start === 0 && cluster.end >= 2 && activeIdx === cluster.leftIdx
      && spec.stops[0].color === prevColor && Math.abs(spec.stops[0].alpha - prevAlpha) < 0.005,
    );
    opts.openColorPicker({
      target: 'inset-stop',
      anchor: swatchBtn,
      label: 'Stop',
      hex: cur.color,
      alphaValue: cur.alpha,
      onChange: (hex, alpha) => {
        const st = spec.stops[activeIdx];
        if (!st) return;
        st.color = hex.toLowerCase();
        st.alpha = clamp(alpha, 0, 1);
        if (linkZero && spec.stops[0]) {
          spec.stops[0].color = st.color;
          spec.stops[0].alpha = st.alpha;
        }
        render();
        emit(false);
      },
      onCommit: () => emit(true),
    });
  });

  const setPos = (rawVal: number, commit: boolean, syncPosText = true) => {
    const st = spec.stops[activeIdx];
    if (!st) return;
    const range = trackRange(spec);
    const upperCap = st.unit === 'px' ? 240 : 100;
    const cluster = clusterForIndex(spec.stops, activeIdx);
    const rounded = Math.round(rawVal * 100) / 100;

    if (cluster && cluster.end > cluster.start) {
      const { start, end } = cluster;
      const pMin = start > 0 ? spec.stops[start - 1].pos : 0;
      const pMax = end + 1 < spec.stops.length ? spec.stops[end + 1].pos : upperCap;

      if (start === 0 && end >= 2 && rounded > spec.stops[0].pos) {
        // Hard edge had been pushed down to 0: keep stop 0 anchored at 0 and lift the hard-edge pair back up!
        const next = clamp(rounded, 0, pMax);
        for (let k = 1; k <= end; k++) spec.stops[k].pos = next;
        if (activeIdx === 0) activeIdx = 1;
      } else if (end === spec.stops.length - 1 && end - start >= 2 && rounded < spec.stops[end].pos) {
        // Hard edge had been pushed up to the final stop: keep the last stop anchored and pull the hard-edge pair back!
        const next = clamp(rounded, pMin, spec.stops[end].pos);
        for (let k = start; k < end; k++) spec.stops[k].pos = next;
        if (activeIdx === end) activeIdx = end - 1;
      } else {
        const next = clamp(rounded, pMin, pMax);
        for (let k = start; k <= end; k++) spec.stops[k].pos = next;
      }
    } else {
      const minPos = activeIdx > 0 ? spec.stops[activeIdx - 1].pos : 0;
      const maxPos = activeIdx + 1 < spec.stops.length
        ? spec.stops[activeIdx + 1].pos
        : (st.unit === 'px' ? upperCap : range.max);
      st.pos = clamp(rounded, minPos, maxPos);
    }
    render({ syncPosText });
    emit(commit);
  };

  posInput.addEventListener('focus', () => {
    posInput.select();
  });

  posInput.addEventListener('input', () => {
    const raw = posInput.value.trim();
    if (!raw) return;
    const v = parseFloat(raw);
    if (Number.isFinite(v)) setPos(v, false, false);
  });

  posInput.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const base = parseFloat(posInput.value);
      const cur = Number.isFinite(base) ? base : (spec.stops[activeIdx]?.pos ?? 0);
      const step = event.shiftKey ? 5 : 1;
      setPos(cur + (event.key === 'ArrowUp' ? step : -step), true, true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const v = parseFloat(posInput.value.trim());
      if (Number.isFinite(v)) setPos(v, true, true);
      else render({ syncPosText: true });
      posInput.blur();
    }
  });

  posInput.addEventListener('blur', () => {
    const v = parseFloat(posInput.value.trim());
    if (Number.isFinite(v)) setPos(v, true, true);
    else render({ syncPosText: true });
  });

  let wheelAcc = 0;
  let wheelTimer: number | undefined;
  posInput.addEventListener('wheel', (event) => {
    event.preventDefault();
    const rawDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? -event.deltaY : event.deltaX;
    const pxDelta = event.deltaMode === 1 ? rawDelta * 24 : event.deltaMode === 2 ? rawDelta * 120 : rawDelta;
    wheelAcc += pxDelta;
    const threshold = 14;
    const ticks = Math.trunc(wheelAcc / threshold);
    if (!ticks) return;
    wheelAcc -= ticks * threshold;
    const base = parseFloat(posInput.value);
    const cur = Number.isFinite(base) ? base : (spec.stops[activeIdx]?.pos ?? 0);
    const step = event.shiftKey ? 5 : 1;
    setPos(cur + ticks * step, false, true);
    clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(() => {
      wheelAcc = 0;
      emit(true);
    }, 180);
  }, { passive: false });

  unitSelect.addEventListener('change', () => {
    const nextUnit: InsetStopUnit = unitSelect.value === 'px' ? 'px' : '%';
    const prevRange = trackRange(spec);
    const nextMax = nextUnit === 'px' ? 48 : 100;
    for (const st of spec.stops) {
      if (st.unit !== nextUnit) {
        st.pos = Math.round((st.pos / Math.max(1, prevRange.max)) * nextMax);
        st.unit = nextUnit;
      }
    }
    render();
    emit(true);
  });

  deleteBtn.addEventListener('click', () => {
    if (spec.stops.length <= 2) return;
    spec.stops.splice(activeIdx, 1);
    activeIdx = clamp(activeIdx, 0, spec.stops.length - 1);
    render();
    emit(true);
  });

  repeatBtn.addEventListener('click', () => {
    spec.repeating = !spec.repeating;
    // When enabling Repeat on a full-span gradient (e.g. 0px..48px or 0%..100%),
    // pull the final stop inward so concentric repeating bands appear immediately.
    if (spec.repeating && spec.stops.length >= 2) {
      const range = trackRange(spec);
      const last = spec.stops[spec.stops.length - 1];
      const prev = spec.stops[spec.stops.length - 2];
      if (last.pos >= range.max * 0.9) {
        const target = prev.pos > 0 && prev.pos < range.max * 0.45
          ? Math.min(range.max * 0.55, Math.round(prev.pos * 2))
          : Math.round(range.max * 0.4);
        last.pos = Math.max(prev.pos + (range.unit === 'px' ? 4 : 8), target);
      }
    }
    render();
    emit(true);
  });

  render();

  return {
    setSpec(next: LinearGradientSpec) {
      spec = cloneSpec(next);
      activeIdx = clamp(activeIdx, 0, Math.max(0, spec.stops.length - 1));
      render({ syncPosText: document.activeElement !== posInput });
    },
    getSpec() {
      return cloneSpec(spec);
    },
  };
}
