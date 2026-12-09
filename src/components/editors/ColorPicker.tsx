// Native SolidJS 2.0 OKLCH/sRGB Color Picker (zero Preact or react-colorful).
// Features a perceptual OKHSV 2D plane (with HSV fallback), smooth OKLCH hue bar,
// keyboard accessibility, CSS Color Level 4 format switcher, wheel & drag-to-scrub
// numeric channel cells, and an opt-in `%` alpha cell (no opacity slider bar).

import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import {
  COLOR_FORMATS,
  COLOR_FORMAT_MAP,
  formatChannelValue,
  formatChannelsToHex,
  getCssColorSupport,
  hexAlpha,
  hexToFormatChannels,
  hexToOklch,
  hsvToRgb,
  isColorFormatId,
  oklchToHex,
  parseColorInput,
  parseHex,
  rgbToHex,
  rgbToHsv,
  stripHexAlpha,
} from '../../textures/color';
import type { ColorFormatId, Oklch } from '../../textures/color';
import { clamp } from '../../math';
import {
  mobileTooltipPlacement,
  setMobileTooltipPlacement,
  setShowOpacitySlider,
  showOpacitySlider,
} from '../../state/picker-prefs';
import { ChevronDownIcon, SettingsIcon } from '../../ui/icons';
import { ariaBool } from '../../ui/styles';
import { oklchHueBarColor, oklchHueBarGradient, oklchToOkhsv, okhsvSquareLayers, okhsvToOklch } from './okhsv';

type ChannelSlot = 0 | 1 | 2 | 'alpha';

const FORMAT_KEY = 'ghost-cube-color-format';
const FALLBACK_HUE_GRADIENT =
  'linear-gradient(to right, #ff0000 0%, #ffff00 17%, #00ff00 33%, #00ffff 50%, #0000ff 67%, #ff00ff 83%, #ff0000 100%)';

function loadInitialFormat(): ColorFormatId {
  try {
    const saved = localStorage.getItem(FORMAT_KEY);
    if (saved && isColorFormatId(saved)) return saved;
  } catch { /* storage unavailable */ }
  return getCssColorSupport().oklch ? 'oklch' : 'hex';
}

function saveFormat(format: ColorFormatId): void {
  try { localStorage.setItem(FORMAT_KEY, format); } catch { /* storage unavailable */ }
}

function hexAlphaCss(hex: string, a: number): string {
  const [r, g, b] = parseHex(hex);
  const rounded = Math.round(clamp(a, 0, 1) * 1000) / 1000;
  return `rgba(${r}, ${g}, ${b}, ${rounded})`;
}

function extractPastedAlpha(raw: string): number | null {
  const s = raw.trim();
  if (s.toLowerCase() === 'transparent') return 0;
  const h8 = /^#[0-9a-f]{6}([0-9a-f]{2})$/i.exec(s);
  if (h8) return parseInt(h8[1], 16) / 255;
  const h4 = /^#[0-9a-f]{3}([0-9a-f])$/i.exec(s);
  if (h4) return parseInt(h4[1] + h4[1], 16) / 255;
  const rgba = /^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([^)]+)\s*\)$/i.exec(s);
  if (rgba) {
    const t = rgba[1].trim();
    const v = t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t);
    return Number.isFinite(v) ? clamp(v, 0, 1) : null;
  }
  const slash = /\/\s*([^)]+)\)$/i.exec(s);
  if (slash) {
    const t = slash[1].trim();
    const v = t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t);
    return Number.isFinite(v) ? clamp(v, 0, 1) : null;
  }
  return null;
}

export interface ColorPickerBodyProps {
  label: string;
  hex: string;
  alpha: boolean;
  alphaValue: number;
  showBottomClose?: boolean;
  onClose?: () => void;
  onChange: (hex: string, alpha: number) => void;
  onCommit: (hex: string, alpha: number) => void;
}

export const ColorPickerBody: VoidComponent<ColorPickerBodyProps> = (props) => {
  const support = getCssColorSupport();
  const useOklchPicker = support.oklabGradient;

  const [format, setFormat] = createSignal<ColorFormatId>(loadInitialFormat());
  const [hex, setHex] = createSignal('#ffffff');
  const [planePos, setPlanePos] = createSignal<{ h: number; s: number; v: number }>({ h: 0, s: 0, v: 1 });
  const [alpha, setAlpha] = createSignal(1);
  const [focusedField, setFocusedField] = createSignal<ChannelSlot | 'hex' | null>(null);
  const [hexDraft, setHexDraft] = createSignal('#ffffff');
  const [alphaDraft, setAlphaDraft] = createSignal('100');
  const [channelDrafts, setChannelDrafts] = createSignal<[string, string, string]>(['0', '0', '0']);
  const [settingsOpen, setSettingsOpen] = createSignal(false);

  // Synchronous mirrors for rapid pointer/wheel gestures before microtask flush.
  let lastEmittedHex = '';
  let lastEmittedAlpha = -1;
  let liveHex = '#ffffff';
  let liveOklch: Oklch = { l: 1, c: 0, h: 0 };
  let livePlane = { h: 0, s: 0, v: 1 };
  let liveAlpha = 1;
  let liveAlphaDraft = '100';
  let liveFormat: ColorFormatId = loadInitialFormat();
  let liveDrafts: [string, string, string] = ['0', '0', '0'];
  let liveChannels: [number, number, number] = [0, 0, 0];
  let scrubbingSlot: ChannelSlot | null = null;
  let wheelCommitTimer: number | undefined;
  const wheelState: { slot: ChannelSlot | null; acc: number; lastAt: number } = {
    slot: null,
    acc: 0,
    lastAt: 0,
  };

  let planeEl: HTMLDivElement | undefined;
  let hueEl: HTMLDivElement | undefined;
  let alphaEl: HTMLDivElement | undefined;
  let barEl: HTMLDivElement | undefined;

  const planeFromHexOklch = (nextHex: string, nextOklch: Oklch, preserveHue?: number): { h: number; s: number; v: number } => {
    if (useOklchPicker) {
      const hUse = nextOklch.c <= 1e-4 && preserveHue !== undefined ? preserveHue : nextOklch.h;
      return oklchToOkhsv(nextOklch.l, nextOklch.c, hUse);
    }
    const [r, g, b] = parseHex(nextHex);
    const [h, sPct, vPct] = rgbToHsv(r, g, b);
    return {
      h: sPct <= 0.1 && preserveHue !== undefined ? preserveHue : h,
      s: sPct / 100,
      v: vPct / 100,
    };
  };

  const syncTextInputs = (
    curHex: string,
    curOklch: Oklch,
    curAlpha: number,
    curFormat: ColorFormatId,
    curFocused: ChannelSlot | 'hex' | null,
    showA: boolean,
  ): void => {
    if (showA && curFocused !== 'alpha' && scrubbingSlot !== 'alpha') {
      const aStr = String(Math.round(curAlpha * 100));
      liveAlphaDraft = aStr;
      setAlphaDraft(aStr);
    }
    if (curFormat === 'hex') {
      if (curFocused !== 'hex') setHexDraft(curHex);
      return;
    }
    const spec = COLOR_FORMAT_MAP[curFormat];
    if (!spec.channels) return;
    const vals = hexToFormatChannels(curHex, curFormat, curOklch);
    const keepIdx = scrubbingSlot;
    liveChannels = [
      keepIdx === 0 ? liveChannels[0] : vals[0],
      keepIdx === 1 ? liveChannels[1] : vals[1],
      keepIdx === 2 ? liveChannels[2] : vals[2],
    ];
    const nextDrafts: [string, string, string] = [
      curFocused === 0 || keepIdx === 0 ? liveDrafts[0] : formatChannelValue(vals[0], spec.channels[0].decimals),
      curFocused === 1 || keepIdx === 1 ? liveDrafts[1] : formatChannelValue(vals[1], spec.channels[1].decimals),
      curFocused === 2 || keepIdx === 2 ? liveDrafts[2] : formatChannelValue(vals[2], spec.channels[2].decimals),
    ];
    liveDrafts = nextDrafts;
    setChannelDrafts(nextDrafts);
  };

  // Sync incoming external color/alpha props (initial open, switching target, clear, saved swatch).
  createEffect(
    () => ({ extHex: props.hex, extAlpha: props.alphaValue, showA: props.alpha }),
    ({ extHex, extAlpha, showA }) => {
      const nextHex = stripHexAlpha(extHex);
      const nextAlpha = showA ? clamp(extAlpha, 0, 1) : 1;
      const hexChanged = nextHex !== lastEmittedHex;
      const alphaChanged = Math.abs(nextAlpha - lastEmittedAlpha) > 0.002;
      if (!hexChanged && !alphaChanged) return;
      lastEmittedHex = nextHex;
      lastEmittedAlpha = nextAlpha;
      clearTimeout(wheelCommitTimer);
      scrubbingSlot = null;
      if (hexChanged) {
        const nextOklch = hexToOklch(nextHex);
        const nextPlane = planeFromHexOklch(nextHex, nextOklch, livePlane.h);
        liveHex = nextHex;
        liveOklch = nextOklch;
        livePlane = nextPlane;
        setHex(nextHex);
        setPlanePos(nextPlane);
        setHexDraft(nextHex);
      }
      if (alphaChanged) {
        liveAlpha = nextAlpha;
        setAlpha(nextAlpha);
        const aStr = String(Math.round(nextAlpha * 100));
        liveAlphaDraft = aStr;
        setAlphaDraft(aStr);
      }
      setFocusedField(null);
      syncTextInputs(liveHex, liveOklch, liveAlpha, liveFormat, null, showA);
    },
  );

  // Sync text cells when format or focus changes.
  createEffect(
    () => ({ f: format(), foc: focusedField(), showA: props.alpha }),
    ({ f, foc, showA }) => {
      liveFormat = f;
      syncTextInputs(liveHex, liveOklch, liveAlpha, f, foc, showA);
    },
  );

  const emitColor = (
    nextHex: string,
    nextOklch: Oklch,
    commit = false,
    nextAlpha = liveAlpha,
    nextPlane?: { h: number; s: number; v: number },
  ): void => {
    const lower = nextHex.toLowerCase();
    const showA = props.alpha;
    const cleanAlpha = showA ? clamp(Math.round(nextAlpha * 100) / 100, 0, 1) : 1;
    const resolvedPlane = nextPlane ?? planeFromHexOklch(lower, nextOklch, livePlane.h);
    lastEmittedHex = lower;
    lastEmittedAlpha = cleanAlpha;
    liveHex = lower;
    liveOklch = nextOklch;
    livePlane = resolvedPlane;
    liveAlpha = cleanAlpha;
    setHex(lower);
    setPlanePos(resolvedPlane);
    setAlpha(cleanAlpha);
    syncTextInputs(lower, nextOklch, cleanAlpha, liveFormat, focusedField(), showA);
    props.onChange(lower, cleanAlpha);
    if (commit) props.onCommit(lower, cleanAlpha);
  };

  const applyPlaneSV = (s: number, v: number, commit = false): void => {
    const h = livePlane.h;
    const nextPlane = { h, s: clamp(s, 0, 1), v: clamp(v, 0, 1) };
    if (useOklchPicker) {
      const nextOklch = okhsvToOklch(h, nextPlane.s, nextPlane.v);
      const nextHex = oklchToHex(nextOklch.l, nextOklch.c, nextOklch.h);
      emitColor(nextHex, nextOklch, commit, liveAlpha, nextPlane);
    } else {
      const [r, g, b] = hsvToRgb(h, nextPlane.s * 100, nextPlane.v * 100);
      const nextHex = rgbToHex(r, g, b);
      emitColor(nextHex, hexToOklch(nextHex), commit, liveAlpha, nextPlane);
    }
  };

  const applyHue = (h: number, commit = false): void => {
    const cleanH = ((h % 360) + 360) % 360;
    const nextPlane = { h: cleanH, s: livePlane.s, v: livePlane.v };
    if (useOklchPicker) {
      const nextOklch = okhsvToOklch(cleanH, nextPlane.s, nextPlane.v);
      const nextHex = oklchToHex(nextOklch.l, nextOklch.c, nextOklch.h);
      emitColor(nextHex, nextOklch, commit, liveAlpha, nextPlane);
    } else {
      const [r, g, b] = hsvToRgb(cleanH, nextPlane.s * 100, nextPlane.v * 100);
      const nextHex = rgbToHex(r, g, b);
      emitColor(nextHex, hexToOklch(nextHex), commit, liveAlpha, nextPlane);
    }
  };

  const handlePlanePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !planeEl) return;
    event.preventDefault();
    clearTimeout(wheelCommitTimer);
    scrubbingSlot = null;
    const el = planeEl;
    const pid = event.pointerId;
    try { el.setPointerCapture(pid); } catch { /* synthetic pointer */ }
    el.focus();

    const update = (clientX: number, clientY: number, commit = false): void => {
      const r = el.getBoundingClientRect();
      const s = clamp((clientX - r.left) / Math.max(1, r.width), 0, 1);
      const v = clamp(1 - (clientY - r.top) / Math.max(1, r.height), 0, 1);
      applyPlaneSV(s, v, commit);
    };

    update(event.clientX, event.clientY, false);

    const onMove = (e: PointerEvent): void => {
      e.preventDefault();
      update(e.clientX, e.clientY, false);
    };
    const onEnd = (e: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      try { if (el.hasPointerCapture(pid)) el.releasePointerCapture(pid); } catch { /* ignore */ }
      update(e.clientX, e.clientY, true);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const handleHuePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !hueEl) return;
    event.preventDefault();
    clearTimeout(wheelCommitTimer);
    scrubbingSlot = null;
    const el = hueEl;
    const pid = event.pointerId;
    try { el.setPointerCapture(pid); } catch { /* synthetic pointer */ }
    el.focus();

    const update = (clientX: number, commit = false): void => {
      const r = el.getBoundingClientRect();
      const pct = clamp((clientX - r.left) / Math.max(1, r.width), 0, 1);
      applyHue(pct * 360, commit);
    };

    update(event.clientX, false);

    const onMove = (e: PointerEvent): void => {
      e.preventDefault();
      update(e.clientX, false);
    };
    const onEnd = (e: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      try { if (el.hasPointerCapture(pid)) el.releasePointerCapture(pid); } catch { /* ignore */ }
      update(e.clientX, true);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const applyAlpha = (nextAlpha: number, commit: boolean): void => {
    const pct = Math.round(clamp(nextAlpha, 0, 1) * 100);
    const aStr = String(pct);
    liveAlphaDraft = aStr;
    setAlphaDraft(aStr);
    emitColor(liveHex, liveOklch, commit, pct / 100);
  };

  const handleAlphaPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !alphaEl || !props.alpha) return;
    event.preventDefault();
    clearTimeout(wheelCommitTimer);
    scrubbingSlot = null;
    const el = alphaEl;
    const pid = event.pointerId;
    try { el.setPointerCapture(pid); } catch { /* synthetic pointer */ }
    el.focus();

    const update = (clientX: number, commit = false): void => {
      const r = el.getBoundingClientRect();
      const pct = clamp((clientX - r.left) / Math.max(1, r.width), 0, 1);
      applyAlpha(pct, commit);
    };

    update(event.clientX, false);

    const onMove = (e: PointerEvent): void => {
      e.preventDefault();
      update(e.clientX, false);
    };
    const onEnd = (e: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      try { if (el.hasPointerCapture(pid)) el.releasePointerCapture(pid); } catch { /* ignore */ }
      update(e.clientX, true);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const applyPastedColor = (raw: string, commit = false): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (props.alpha && trimmed.toLowerCase() === 'transparent') {
      emitColor(liveHex, liveOklch, commit, 0);
      return true;
    }
    if (!trimmed.startsWith('#') && !/[a-z]\(/i.test(trimmed)) return false;
    const explicitAlpha = props.alpha ? extractPastedAlpha(trimmed) : null;
    const parsed = parseColorInput(trimmed);
    if (!parsed) return false;
    const baseHex = stripHexAlpha(parsed);
    const nextAlpha = props.alpha ? (explicitAlpha ?? (parsed.length === 9 ? hexAlpha(parsed) : liveAlpha)) : 1;
    emitColor(baseHex, hexToOklch(baseHex), commit, nextAlpha);
    return true;
  };

  const applyChannels = (nextDrafts: [string, string, string], commit = false): void => {
    if (liveFormat === 'hex') return;
    const spec = COLOR_FORMAT_MAP[liveFormat];
    const chans = spec.channels;
    if (!chans) return;
    const fallback = hexToFormatChannels(liveHex, liveFormat, liveOklch);
    const parsed: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const text = nextDrafts[i].trim().replace(/%$/, '');
      const num = parseFloat(text);
      if (!Number.isFinite(num)) {
        if (!commit) return;
        parsed[i] = fallback[i];
      } else if (chans[i].key === 'h') {
        parsed[i] = ((num % 360) + 360) % 360;
      } else {
        parsed[i] = clamp(num, chans[i].min, chans[i].max);
      }
    }
    liveChannels = parsed;
    const { hex: nextHex, oklch: nextOklch } = formatChannelsToHex(liveFormat, parsed);
    emitColor(nextHex, nextOklch, commit);
  };

  const stepChannel = (
    slot: ChannelSlot,
    steps: number,
    opts: { shift?: boolean; alt?: boolean; commit?: boolean } = {},
  ): void => {
    if (steps === 0) return;
    if (slot === 'alpha') {
      if (!props.alpha) return;
      const draftNum = parseFloat(liveAlphaDraft);
      const base = Number.isFinite(draftNum) ? draftNum : Math.round(liveAlpha * 100);
      const unitStep = opts.shift ? 10 : 1;
      const nextPct = Math.round(clamp(base + unitStep * steps, 0, 100));
      const aStr = String(nextPct);
      liveAlphaDraft = aStr;
      scrubbingSlot = 'alpha';
      setAlphaDraft(aStr);
      emitColor(liveHex, liveOklch, Boolean(opts.commit), nextPct / 100);
      return;
    }

    if (liveFormat === 'hex') return;
    const ch = COLOR_FORMAT_MAP[liveFormat].channels?.[slot];
    if (!ch) return;

    const draftNum = parseFloat(liveDrafts[slot]);
    const base = Number.isFinite(draftNum) ? draftNum : liveChannels[slot];
    const unitStep = opts.shift
      ? ch.step * 10
      : opts.alt && ch.decimals > 0
        ? 10 ** -ch.decimals
        : ch.step;
    const raw = base + unitStep * steps;
    const precision = 10 ** ch.decimals;
    const bounded = ch.key === 'h'
      ? (((raw % 360) + 360) % 360)
      : clamp(raw, ch.min, ch.max);
    const nextVal = Math.round(bounded * precision) / precision;
    const cleanVal = Object.is(nextVal, -0) ? 0 : nextVal;

    liveChannels[slot] = cleanVal;
    const nextDrafts: [string, string, string] = [...liveDrafts] as [string, string, string];
    nextDrafts[slot] = formatChannelValue(cleanVal, ch.decimals);
    liveDrafts = nextDrafts;
    scrubbingSlot = slot;
    setChannelDrafts(nextDrafts);
    applyChannels(nextDrafts, Boolean(opts.commit));
  };

  // Non-passive wheel scrubbing on numeric channels & alpha cell.
  onSettled(() => {
    const bar = barEl;
    if (!bar) return;
    const onWheel = (event: WheelEvent): void => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('.cp-cell[data-channel]') : null;
      if (!target) return;
      const rawSlot = target.dataset.channel;
      let slot: ChannelSlot | null = null;
      if (rawSlot === 'alpha') slot = 'alpha';
      else if (rawSlot === '0' || rawSlot === '1' || rawSlot === '2') slot = Number(rawSlot) as 0 | 1 | 2;
      if (slot === null) return;
      event.preventDefault();
      event.stopPropagation();

      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
      const dx = event.deltaX * scale;
      const dy = event.deltaY * scale;
      const horizontal = Math.abs(dx) > Math.abs(dy);
      const signedPx = horizontal ? (event.shiftKey ? -dx : dx) : -dy;
      if (signedPx === 0) return;

      const now = performance.now();
      if (wheelState.slot !== slot || now - wheelState.lastAt > 220) {
        wheelState.slot = slot;
        wheelState.acc = 0;
      }
      const gap = now - wheelState.lastAt;
      wheelState.lastAt = now;

      const rawPrimary = horizontal ? Math.abs(event.deltaX) : Math.abs(event.deltaY);
      const isDiscreteWheel = event.deltaMode !== 0 || (rawPrimary >= 40 && rawPrimary % 20 === 0);

      let ticks = 0;
      if (isDiscreteWheel) {
        wheelState.acc = 0;
        ticks = Math.sign(signedPx);
      } else {
        wheelState.acc += signedPx;
        const threshold = 10;
        if (Math.abs(wheelState.acc) >= threshold) {
          ticks = Math.trunc(wheelState.acc / threshold);
          wheelState.acc -= ticks * threshold;
        } else if (gap > 140 && Math.abs(signedPx) >= 3) {
          ticks = Math.sign(signedPx);
          wheelState.acc = 0;
        }
      }

      if (ticks !== 0) {
        stepChannel(slot, ticks, { shift: event.shiftKey, alt: event.altKey });
        clearTimeout(wheelCommitTimer);
        wheelCommitTimer = window.setTimeout(() => {
          scrubbingSlot = null;
          props.onCommit(liveHex, liveAlpha);
        }, 180);
      }
    };

    bar.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      clearTimeout(wheelCommitTimer);
      bar.removeEventListener('wheel', onWheel);
    };
  });

  const handleCellPointerDown = (slot: ChannelSlot, event: PointerEvent): void => {
    if (event.button !== 0) return;
    if (slot !== 'alpha' && liveFormat === 'hex') return;
    const cell = event.currentTarget as HTMLElement;
    const input = cell.querySelector<HTMLInputElement>('.cp-input');
    if (!input) return;
    const isFocused = document.activeElement === input;
    const onInputText = event.target === input;
    const horizontalScrub = !isFocused || !onInputText;
    if (horizontalScrub) event.preventDefault();

    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;
    let accum = 0;
    let lastX = startX;
    let lastY = startY;
    const pointerId = event.pointerId;

    const cleanup = (endedNaturally: boolean): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.body.classList.remove('cp-scrubbing');
      if (dragging) {
        scrubbingSlot = null;
        try { if (cell.hasPointerCapture(pointerId)) cell.releasePointerCapture(pointerId); } catch { /* ignore */ }
        props.onCommit(liveHex, liveAlpha);
      } else if (endedNaturally && horizontalScrub) {
        input.focus();
        input.select();
      }
    };

    const onMove = (moveEv: PointerEvent): void => {
      const dxTotal = moveEv.clientX - startX;
      const dyTotal = moveEv.clientY - startY;
      if (!dragging) {
        if (Math.hypot(dxTotal, dyTotal) < 4) return;
        if (!horizontalScrub && Math.abs(dxTotal) >= Math.abs(dyTotal)) {
          cleanup(false);
          return;
        }
        dragging = true;
        if (document.activeElement === input) input.blur();
        try { cell.setPointerCapture(pointerId); } catch { /* synthetic pointer */ }
        document.body.classList.add('cp-scrubbing');
      }
      moveEv.preventDefault();
      const stepDx = moveEv.clientX - lastX;
      const stepDy = moveEv.clientY - lastY;
      lastX = moveEv.clientX;
      lastY = moveEv.clientY;
      const deltaPx = Math.abs(stepDx) >= Math.abs(stepDy) ? stepDx : -stepDy;
      accum += deltaPx;
      if (Math.abs(accum) >= 5) {
        const ticks = Math.trunc(accum / 5);
        accum -= ticks * 5;
        stepChannel(slot, ticks, { shift: moveEv.shiftKey, alt: moveEv.altKey });
      }
    };

    const onUp = (): void => cleanup(true);
    const onCancel = (): void => cleanup(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const spec = createMemo(() => COLOR_FORMAT_MAP[format()]);
  const squareLayers = createMemo(() => (useOklchPicker ? okhsvSquareLayers(planePos().h) : []));
  const hueGradient = useOklchPicker ? oklchHueBarGradient() : FALLBACK_HUE_GRADIENT;
  const hueThumbColor = createMemo(() => (
    useOklchPicker ? oklchHueBarColor(planePos().h) : `hsl(${planePos().h.toFixed(1)} 100% 50%)`
  ));

  return (
    <div class="flex flex-col gap-[10px]">
      <div class="flex items-center gap-[6px] px-[2px]">
        <span class="text-[0.78rem] font-semibold text-muted tracking-[0.01em] mr-auto">{props.label}</span>
        <Show when={support.fallbackActive}>
          <span
            class="text-[0.66rem] font-semibold tracking-[0.04em] px-[6px] py-[1px] rounded-full border border-line bg-well text-muted"
            title={`Cube fallback mode: ${support.cubeMode}`}
          >
            {support.cubeMode.toUpperCase()}
          </span>
        </Show>
        <span
          aria-hidden="true"
          class="w-[16px] h-[16px] rounded-full border border-[var(--dot-rim)] shadow-[inset_0_1px_2px_rgb(255_255_255/0.22)] flex-none"
          style={{
            '--preview-color': props.alpha ? hexAlphaCss(hex(), alpha()) : hex(),
            'background-image':
              'linear-gradient(var(--preview-color, transparent), var(--preview-color, transparent)), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)',
            'background-size': '100% 100%, 8px 8px',
            'background-origin': 'border-box',
            'background-clip': 'border-box',
            'background-repeat': 'no-repeat, repeat',
          }}
        />
        <button
          type="button"
          aria-label="Color picker settings"
          aria-expanded={ariaBool(settingsOpen())}
          title="Color picker settings"
          class={[
            'grid place-items-center w-[24px] h-[24px] -my-[4px] -mr-[4px] p-0 border rounded-full cursor-pointer transition-colors duration-150',
            settingsOpen()
              ? 'border-line-strong bg-surface text-ink'
              : 'border-transparent bg-transparent text-muted hover:bg-surface hover:text-ink',
          ]}
          onClick={() => setSettingsOpen((v) => !v)}
        >
          <SettingsIcon class="w-[15px] h-[15px]" />
        </button>
      </div>

      {/* Collapsible picker settings tray */}
      <Show when={settingsOpen()}>
        <div
          role="region"
          aria-label="Color picker settings"
          class="flex flex-col gap-[8px] px-[10px] py-[8px] rounded-[9px] border border-line bg-well text-[0.76rem]"
        >
          <div class="flex items-center justify-between gap-[8px]">
            <span class="text-ink font-medium">Opacity slider</span>
            <button
              type="button"
              role="switch"
              aria-checked={ariaBool(showOpacitySlider())}
              aria-label="Toggle opacity slider"
              class={[
                'relative inline-flex items-center w-[34px] h-[20px] p-[2px] border rounded-full cursor-pointer transition-colors duration-150',
                showOpacitySlider()
                  ? 'bg-ink border-ink justify-end'
                  : 'bg-surface border-line-strong justify-start',
              ]}
              onClick={() => setShowOpacitySlider(!showOpacitySlider())}
            >
              <span
                class={[
                  'block w-[14px] h-[14px] rounded-full transition-colors duration-150',
                  showOpacitySlider() ? 'bg-ink-inverse' : 'bg-muted',
                ]}
              />
            </button>
          </div>

          <div class="flex items-center justify-between gap-[8px] pt-[7px] border-t border-line">
            <span class="text-ink font-medium">Mobile position</span>
            <div
              class="inline-flex border border-line rounded-[7px] overflow-hidden bg-raised"
              role="group"
              aria-label="Mobile tooltip placement"
            >
              <button
                type="button"
                aria-pressed={ariaBool(mobileTooltipPlacement() === 'bottom')}
                class="h-[24px] px-[8px] border-0 bg-transparent text-muted text-[0.72rem] font-medium cursor-pointer transition-colors duration-150 hover:text-ink aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse"
                onClick={() => setMobileTooltipPlacement('bottom')}
              >
                Bottom
              </button>
              <button
                type="button"
                aria-pressed={ariaBool(mobileTooltipPlacement() === 'above')}
                class="h-[24px] px-[8px] border-0 border-l border-line bg-transparent text-muted text-[0.72rem] font-medium cursor-pointer transition-colors duration-150 hover:text-ink aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse"
                onClick={() => setMobileTooltipPlacement('above')}
              >
                Above menu
              </button>
            </div>
          </div>
        </div>
      </Show>

      {/* 2D perceptual OKHSV (or fallback HSV) saturation/lightness plane */}
      <div
        ref={(el) => { planeEl = el; }}
        role="slider"
        tabindex="0"
        aria-label="Color saturation and lightness"
        aria-valuetext={`${hex()} (${Math.round(planePos().s * 100)}% saturation, ${Math.round(planePos().v * 100)}% lightness)`}
        class="relative w-full h-[156px] rounded-[9px] cursor-crosshair touch-none focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
        onPointerDown={handlePlanePointerDown}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 0.08 : 0.02;
          if (e.key === 'ArrowLeft') { e.preventDefault(); applyPlaneSV(planePos().s - step, planePos().v, true); }
          else if (e.key === 'ArrowRight') { e.preventDefault(); applyPlaneSV(planePos().s + step, planePos().v, true); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); applyPlaneSV(planePos().s, planePos().v + step, true); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); applyPlaneSV(planePos().s, planePos().v - step, true); }
        }}
      >
        <div
          class="absolute inset-0 rounded-[9px] overflow-hidden shadow-[inset_0_0_0_1px_var(--line)] pointer-events-none"
          style={useOklchPicker ? undefined : { 'background-color': `hsl(${planePos().h.toFixed(1)} 100% 50%)` }}
        >
          <Show
            when={useOklchPicker}
            fallback={
              <>
                <div class="absolute inset-0 pointer-events-none" style={{ background: 'linear-gradient(to right, #fff, transparent)' }} />
                <div class="absolute inset-0 pointer-events-none" style={{ background: 'linear-gradient(to bottom, transparent, #000)' }} />
              </>
            }
          >
            <For each={squareLayers()}>
              {(layer) => (
                <div
                  class="absolute inset-0 pointer-events-none"
                  style={{
                    background: layer.background,
                    'mask-image': layer.mask,
                    '-webkit-mask-image': layer.mask,
                  }}
                />
              )}
            </For>
          </Show>
        </div>

        <div
          aria-hidden="true"
          class="absolute w-[18px] h-[18px] rounded-full border-2 border-white shadow-[0_1px_4px_rgb(0_0_0/0.45),0_0_0_1px_rgb(0_0_0/0.16)] -translate-x-1/2 -translate-y-1/2 pointer-events-none"
          style={{
            left: `${(planePos().s * 100).toFixed(2)}%`,
            top: `${((1 - planePos().v) * 100).toFixed(2)}%`,
            'background-color': hex(),
          }}
        />
      </div>

      {/* Hue slider */}
      <div
        ref={(el) => { hueEl = el; }}
        role="slider"
        tabindex="0"
        aria-label="Hue"
        aria-valuemin="0"
        aria-valuemax="360"
        aria-valuenow={Math.round(planePos().h)}
        class="relative w-full h-[14px] rounded-full cursor-pointer touch-none shadow-[inset_0_0_0_1px_var(--line)] focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
        style={{ background: hueGradient }}
        onPointerDown={handleHuePointerDown}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 15 : 2;
          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); applyHue(planePos().h - step, true); }
          else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); applyHue(planePos().h + step, true); }
        }}
      >
        <div
          aria-hidden="true"
          class="absolute top-1/2 w-[18px] h-[18px] rounded-full border-2 border-white shadow-[0_1px_4px_rgb(0_0_0/0.45),0_0_0_1px_rgb(0_0_0/0.16)] -translate-x-1/2 -translate-y-1/2 pointer-events-none"
          style={{
            left: `${((planePos().h / 360) * 100).toFixed(2)}%`,
            'background-color': hueThumbColor(),
          }}
        />
      </div>

      {/* Optional Opacity slider (toggled via Color Picker Settings when alpha is enabled) */}
      <Show when={props.alpha && showOpacitySlider()}>
        <div
          ref={(el) => { alphaEl = el; }}
          role="slider"
          tabindex="0"
          aria-label="Opacity"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={Math.round(alpha() * 100)}
          class="relative w-full h-[14px] rounded-full cursor-pointer touch-none shadow-[inset_0_0_0_1px_var(--line)] focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
          style={{
            'background-image': `linear-gradient(to right, ${hexAlphaCss(hex(), 0)}, ${hexAlphaCss(hex(), 1)}), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)`,
            'background-size': '100% 100%, 8px 8px',
            'background-repeat': 'no-repeat, repeat',
          }}
          onPointerDown={handleAlphaPointerDown}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 0.1 : 0.01;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); applyAlpha(alpha() - step, true); }
            else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); applyAlpha(alpha() + step, true); }
            else if (e.key === 'Home') { e.preventDefault(); applyAlpha(0, true); }
            else if (e.key === 'End') { e.preventDefault(); applyAlpha(1, true); }
          }}
        >
          <div
            aria-hidden="true"
            class="absolute top-1/2 w-[18px] h-[18px] rounded-full border-2 border-white shadow-[0_1px_4px_rgb(0_0_0/0.45),0_0_0_1px_rgb(0_0_0/0.16)] -translate-x-1/2 -translate-y-1/2 pointer-events-none overflow-hidden"
            style={{
              left: `${(alpha() * 100).toFixed(2)}%`,
              'background-image': `linear-gradient(${hexAlphaCss(hex(), alpha())}, ${hexAlphaCss(hex(), alpha())}), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)`,
              'background-size': '100% 100%, 6px 6px',
              'background-repeat': 'no-repeat, repeat',
            }}
          />
        </div>
      </Show>

      {/* Segmented format selector + channel cells + opt-in alpha % cell */}
      <div
        ref={(el) => { barEl = el; }}
        role="group"
        aria-label={`${spec().name} colour channels`}
        class="flex items-stretch h-[36px] border border-line-strong rounded-[9px] bg-well overflow-hidden"
      >
        <div class="relative inline-flex items-center justify-between gap-[4px] min-w-[74px] pl-[10px] pr-[8px] border-r border-line flex-none cursor-pointer transition-colors duration-150 hover:bg-ink/[0.04]">
          <span class="text-[0.78rem] font-[550] tracking-[0.01em] text-ink whitespace-nowrap" aria-hidden="true">
            {spec().shortLabel}
          </span>
          <ChevronDownIcon class="w-[12px] h-[12px] text-muted flex-none pointer-events-none" />
          <select
            aria-label="Color format"
            value={format()}
            class="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            onChange={(e) => {
              const next = e.currentTarget.value;
              if (!isColorFormatId(next)) return;
              clearTimeout(wheelCommitTimer);
              scrubbingSlot = null;
              setFocusedField(null);
              setFormat(next);
              saveFormat(next);
            }}
          >
            <For each={COLOR_FORMATS}>
              {(fmt) => <option value={fmt.id}>{fmt.name}</option>}
            </For>
          </select>
        </div>

        <Show
          when={spec().channels !== null}
          fallback={
            <div class="cp-cell flex-1 min-w-0 flex items-center gap-[3px] px-[7px] transition-colors duration-150 focus-within:bg-accent/[0.10]">
              <input
                type="text"
                class="cp-input w-full min-w-0 border-0 p-0 m-0 bg-transparent text-ink text-[0.8rem] font-mono tracking-[0.02em] pl-[2px] text-left outline-none"
                value={hexDraft()}
                maxlength="64"
                spellcheck="false"
                autocomplete="off"
                aria-label="HEX colour value"
                onFocus={() => setFocusedField('hex')}
                onInput={(e) => {
                  const raw = e.currentTarget.value;
                  setHexDraft(raw);
                  const trimmed = raw.trim();
                  if (!trimmed) return;
                  if (applyPastedColor(trimmed, false)) return;
                  const bare6 = /^([0-9a-f]{6})$/i.exec(trimmed);
                  if (bare6) {
                    const next = `#${bare6[1].toLowerCase()}`;
                    emitColor(next, hexToOklch(next), false);
                    return;
                  }
                  if (props.alpha) {
                    const bare8 = /^([0-9a-f]{6})([0-9a-f]{2})$/i.exec(trimmed);
                    if (bare8) {
                      const next = `#${bare8[1].toLowerCase()}`;
                      emitColor(next, hexToOklch(next), false, parseInt(bare8[2], 16) / 255);
                    }
                  }
                }}
                onBlur={() => {
                  setFocusedField(null);
                  const trimmed = hexDraft().trim();
                  const candidate = /^[0-9a-f]{3,4}$|^[0-9a-f]{6}$|^[0-9a-f]{8}$/i.test(trimmed) ? `#${trimmed}` : trimmed;
                  const parsed = parseColorInput(candidate);
                  if (parsed) {
                    const baseHex = stripHexAlpha(parsed);
                    const explicitAlpha = props.alpha ? extractPastedAlpha(candidate) : null;
                    const nextAlpha = props.alpha ? (explicitAlpha ?? (parsed.length === 9 ? hexAlpha(parsed) : liveAlpha)) : 1;
                    setHexDraft(baseHex);
                    emitColor(baseHex, hexToOklch(baseHex), true, nextAlpha);
                  } else {
                    setHexDraft(liveHex);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
          }
        >
          <For each={spec().channels ?? []}>
            {(ch, idx) => (
              <div
                class={[
                  'cp-cell group/cell flex-1 min-w-0 flex items-center gap-[3px] px-[7px] touch-none transition-colors duration-150 focus-within:bg-accent/[0.10] [&:not(:focus-within)]:cursor-ew-resize',
                  { 'border-l border-line': idx() > 0 },
                ]}
                data-channel={String(idx())}
                onPointerDown={(e) => handleCellPointerDown(idx() as 0 | 1 | 2, e)}
              >
                <input
                  type="text"
                  inputmode="decimal"
                  class="cp-input w-full min-w-0 border-0 p-0 m-0 bg-transparent text-ink text-[0.8rem] tabular-nums text-right outline-none group-[:not(:focus-within)]/cell:cursor-ew-resize focus:cursor-text"
                  value={channelDrafts()[idx() as 0 | 1 | 2]}
                  spellcheck="false"
                  autocomplete="off"
                  aria-label={ch.label}
                  title={`${ch.label} — scroll or drag to adjust`}
                  onFocus={() => setFocusedField(idx() as 0 | 1 | 2)}
                  onInput={(e) => {
                    const raw = e.currentTarget.value;
                    if (applyPastedColor(raw, false)) {
                      setFocusedField(null);
                      return;
                    }
                    scrubbingSlot = null;
                    const nextDrafts: [string, string, string] = [...liveDrafts] as [string, string, string];
                    nextDrafts[idx() as 0 | 1 | 2] = raw;
                    liveDrafts = nextDrafts;
                    setChannelDrafts(nextDrafts);
                    applyChannels(nextDrafts, false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                      return;
                    }
                    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                    e.preventDefault();
                    stepChannel(idx() as 0 | 1 | 2, e.key === 'ArrowUp' ? 1 : -1, {
                      shift: e.shiftKey,
                      alt: e.altKey,
                    });
                  }}
                  onBlur={() => {
                    scrubbingSlot = null;
                    const drafts = liveDrafts;
                    setFocusedField(null);
                    applyChannels(drafts, true);
                  }}
                />
                <Show when={ch.unit}>
                  <span class="text-[0.76rem] text-muted select-none flex-none cursor-ew-resize" aria-hidden="true">
                    {ch.unit}
                  </span>
                </Show>
              </div>
            )}
          </For>
        </Show>

        <Show when={props.alpha}>
          <div
            class="cp-cell group/cell flex-[0_0_58px] min-w-0 flex items-center gap-[3px] px-[7px] border-l border-line touch-none transition-colors duration-150 focus-within:bg-accent/[0.10] [&:not(:focus-within)]:cursor-ew-resize"
            data-channel="alpha"
            onPointerDown={(e) => handleCellPointerDown('alpha', e)}
          >
            <input
              type="text"
              inputmode="decimal"
              class="cp-input w-full min-w-0 border-0 p-0 m-0 bg-transparent text-ink text-[0.8rem] tabular-nums text-right outline-none group-[:not(:focus-within)]/cell:cursor-ew-resize focus:cursor-text"
              value={alphaDraft()}
              spellcheck="false"
              autocomplete="off"
              aria-label="Alpha"
              title="Alpha (0–100%) — scroll or drag to adjust"
              onFocus={() => setFocusedField('alpha')}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                liveAlphaDraft = raw;
                setAlphaDraft(raw);
                const num = parseFloat(raw.trim().replace(/%$/, ''));
                if (!Number.isFinite(num)) return;
                scrubbingSlot = null;
                const pct = clamp(num, 0, 100);
                emitColor(liveHex, liveOklch, false, pct / 100);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                  return;
                }
                if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                e.preventDefault();
                stepChannel('alpha', e.key === 'ArrowUp' ? 1 : -1, { shift: e.shiftKey });
              }}
              onBlur={() => {
                scrubbingSlot = null;
                setFocusedField(null);
                const num = parseFloat(liveAlphaDraft.trim().replace(/%$/, ''));
                const nextA = Number.isFinite(num) ? clamp(Math.round(num), 0, 100) / 100 : liveAlpha;
                const aStr = String(Math.round(nextA * 100));
                liveAlphaDraft = aStr;
                setAlphaDraft(aStr);
                emitColor(liveHex, liveOklch, true, nextA);
              }}
            />
            <span class="text-[0.76rem] text-muted select-none flex-none cursor-ew-resize" aria-hidden="true">%</span>
          </div>
        </Show>
      </div>

      <Show when={props.showBottomClose && props.onClose}>
        <button
          type="button"
          class="w-full h-[34px] mt-[1px] border border-line rounded-[9px] bg-well text-ink text-[0.82rem] font-medium cursor-pointer transition-colors duration-150 hover:bg-surface hover:border-line-strong active:scale-[0.99]"
          onClick={() => props.onClose?.()}
        >
          Close
        </button>
      </Show>
    </div>
  );
};

export default ColorPickerBody;
