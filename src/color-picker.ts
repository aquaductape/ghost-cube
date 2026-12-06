// Lazy-loaded Preact + react-colorful popover for custom colours.
// Keeps the main bundle 100% vanilla TS/JS: this module (along with Preact,
// react-colorful, and its CSS) is dynamically imported only when a colour
// trigger is clicked. Supports all CSS Color Level 4 formats in a compact
// segmented bar; alpha slider + alpha numeric cell are opt-in (`alpha: true`)
// so Ghost Cube stays opaque while the Gradient Lab supports transparency.

import '../styles/color-picker.css';
import { h, render } from 'preact';
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { HexAlphaColorPicker, HexColorPicker, OklchaColorPicker, OklchColorPicker } from 'react-colorful';
import type { OklchaColor, OklchColor } from 'react-colorful';
import {
  COLOR_FORMATS,
  COLOR_FORMAT_MAP,
  formatChannelValue,
  formatChannelsToHex,
  getCssColorSupport,
  hexToFormatChannels,
  hexToOklch,
  isColorFormatId,
  oklchToHex,
  parseColorInput,
  parseHex,
} from './color';
import type { ColorFormatId, Oklch } from './color';
import { clamp } from './math';

export interface ColorPickerSession {
  target: string;
  anchor: HTMLElement;
  label: string;
  hex: string;
  alpha?: boolean;       // false (default) for Ghost Cube; true for Pattern Editor
  alphaValue?: number;   // 0..1 (defaults to 1)
  onChange: (hex: string, alpha: number) => void;
  onCommit: (hex: string, alpha: number) => void;
  onClose?: () => void;
}

type ChannelSlot = 0 | 1 | 2 | 'alpha';

function toHexAlpha(hex: string, a: number): string {
  const clean = /^#[0-9a-f]{6}$/i.test(hex) ? hex.toLowerCase() : '#000000';
  const aa = clamp(Math.round(clamp(a, 0, 1) * 255), 0, 255).toString(16).padStart(2, '0');
  return `${clean}${aa}`;
}

function splitHex8(raw: string): { hex: string; a: number } {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(raw.trim());
  if (!m) return { hex: '#000000', a: 1 };
  const a = m[2] ? parseInt(m[2], 16) / 255 : 1;
  return { hex: `#${m[1].toLowerCase()}`, a };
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

const FORMAT_KEY = 'ghost-cube-color-format';

function loadInitialFormat(): ColorFormatId {
  try {
    const saved = localStorage.getItem(FORMAT_KEY);
    if (saved && isColorFormatId(saved)) return saved;
  } catch { /* storage unavailable */ }
  return getCssColorSupport().oklch ? 'oklch' : 'hex';
}

function saveFormat(format: ColorFormatId): void {
  try {
    localStorage.setItem(FORMAT_KEY, format);
  } catch { /* storage unavailable */ }
}

interface PickerAppProps {
  label: string;
  externalHex: string;
  showAlpha: boolean;
  externalAlpha: number;
  onChange: (hex: string, alpha: number) => void;
  onCommit: (hex: string, alpha: number) => void;
}

function ColorPickerApp({ label, externalHex, showAlpha, externalAlpha, onChange, onCommit }: PickerAppProps) {
  const support = getCssColorSupport();
  const useOklchPicker = support.oklabGradient;

  const initAlpha = showAlpha ? clamp(externalAlpha, 0, 1) : 1;
  const [format, setFormat] = useState<ColorFormatId>(loadInitialFormat);
  const [hex, setHex] = useState<string>(() => externalHex.toLowerCase());
  const [oklch, setOklch] = useState<Oklch>(() => hexToOklch(externalHex));
  const [alpha, setAlpha] = useState<number>(initAlpha);
  const [focusedField, setFocusedField] = useState<ChannelSlot | 'hex' | null>(null);
  const [hexDraft, setHexDraft] = useState<string>(() => externalHex.toLowerCase());
  const [alphaDraft, setAlphaDraft] = useState<string>(() => String(Math.round(initAlpha * 100)));
  const [channelDrafts, setChannelDrafts] = useState<[string, string, string]>(() => {
    const initFormat = loadInitialFormat();
    if (initFormat === 'hex') return ['0', '0', '0'];
    const spec = COLOR_FORMAT_MAP[initFormat];
    const vals = hexToFormatChannels(externalHex, initFormat, hexToOklch(externalHex));
    return [
      formatChannelValue(vals[0], spec.channels![0].decimals),
      formatChannelValue(vals[1], spec.channels![1].decimals),
      formatChannelValue(vals[2], spec.channels![2].decimals),
    ];
  });

  const lastEmittedHex = useRef<string>(externalHex.toLowerCase());
  const lastEmittedAlpha = useRef<number>(initAlpha);
  const liveHexRef = useRef<string>(externalHex.toLowerCase());
  const liveOklchRef = useRef<Oklch>(oklch);
  const liveAlphaRef = useRef<number>(initAlpha);
  const liveAlphaDraftRef = useRef<string>(alphaDraft);
  const liveFormatRef = useRef<ColorFormatId>(format);
  const liveDraftsRef = useRef<[string, string, string]>(channelDrafts);
  const liveChannelsRef = useRef<[number, number, number]>(
    format === 'hex' ? [0, 0, 0] : hexToFormatChannels(externalHex, format, oklch),
  );
  const scrubbingIndexRef = useRef<ChannelSlot | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const wheelCommitTimer = useRef<number | undefined>(undefined);
  const wheelStateRef = useRef<{ slot: ChannelSlot | null; acc: number; lastAt: number }>({
    slot: null,
    acc: 0,
    lastAt: 0,
  });

  liveHexRef.current = hex;
  liveOklchRef.current = oklch;
  liveAlphaRef.current = alpha;
  liveAlphaDraftRef.current = alphaDraft;
  liveFormatRef.current = format;
  liveDraftsRef.current = channelDrafts;

  // Clear pending wheel commit timer on unmount.
  useEffect(() => () => { clearTimeout(wheelCommitTimer.current); }, []);

  // Sync from external changes (switching trigger target, saved swatch, stop selection, console API).
  useEffect(() => {
    const nextHex = externalHex.toLowerCase();
    const nextAlpha = showAlpha ? clamp(externalAlpha, 0, 1) : 1;
    const hexChanged = nextHex !== lastEmittedHex.current;
    const alphaChanged = Math.abs(nextAlpha - lastEmittedAlpha.current) > 0.002;
    if (!hexChanged && !alphaChanged) return;
    lastEmittedHex.current = nextHex;
    lastEmittedAlpha.current = nextAlpha;
    clearTimeout(wheelCommitTimer.current);
    scrubbingIndexRef.current = null;
    if (hexChanged) {
      const nextOklch = hexToOklch(nextHex);
      setHex(nextHex);
      setOklch(nextOklch);
      setHexDraft(nextHex);
    }
    if (alphaChanged) {
      setAlpha(nextAlpha);
      const aStr = String(Math.round(nextAlpha * 100));
      liveAlphaDraftRef.current = aStr;
      setAlphaDraft(aStr);
    }
    setFocusedField(null);
  }, [externalHex, externalAlpha, showAlpha]);

  // Keep text inputs synchronized whenever the colour, alpha, or selected format changes
  // (without overwriting the field currently being typed into or actively scrubbed).
  useEffect(() => {
    if (showAlpha && focusedField !== 'alpha' && scrubbingIndexRef.current !== 'alpha') {
      const aStr = String(Math.round(alpha * 100));
      liveAlphaDraftRef.current = aStr;
      setAlphaDraft(aStr);
    }
    if (format === 'hex') {
      if (focusedField !== 'hex') setHexDraft(hex);
      return;
    }
    const spec = COLOR_FORMAT_MAP[format];
    if (!spec.channels) return;
    const vals = hexToFormatChannels(hex, format, oklch);
    const keepIdx = scrubbingIndexRef.current;
    const nextNums: [number, number, number] = [
      keepIdx === 0 ? liveChannelsRef.current[0] : vals[0],
      keepIdx === 1 ? liveChannelsRef.current[1] : vals[1],
      keepIdx === 2 ? liveChannelsRef.current[2] : vals[2],
    ];
    liveChannelsRef.current = nextNums;
    setChannelDrafts((prev) => {
      const next: [string, string, string] = [
        focusedField === 0 || keepIdx === 0 ? prev[0] : formatChannelValue(vals[0], spec.channels![0].decimals),
        focusedField === 1 || keepIdx === 1 ? prev[1] : formatChannelValue(vals[1], spec.channels![1].decimals),
        focusedField === 2 || keepIdx === 2 ? prev[2] : formatChannelValue(vals[2], spec.channels![2].decimals),
      ];
      liveDraftsRef.current = next;
      return next;
    });
  }, [hex, oklch, alpha, showAlpha, format, focusedField]);

  const emitColor = (nextHex: string, nextOklch: Oklch, commit = false, nextAlpha = liveAlphaRef.current) => {
    const lower = nextHex.toLowerCase();
    const cleanAlpha = showAlpha ? clamp(Math.round(nextAlpha * 100) / 100, 0, 1) : 1;
    lastEmittedHex.current = lower;
    lastEmittedAlpha.current = cleanAlpha;
    liveHexRef.current = lower;
    liveOklchRef.current = nextOklch;
    liveAlphaRef.current = cleanAlpha;
    setHex(lower);
    setOklch(nextOklch);
    setAlpha(cleanAlpha);
    onChange(lower, cleanAlpha);
    if (commit) onCommit(lower, cleanAlpha);
  };

  const handleOklchPick = (next: OklchColor | OklchaColor) => {
    clearTimeout(wheelCommitTimer.current);
    scrubbingIndexRef.current = null;
    const clean: Oklch = {
      l: clamp(next.l, 0, 1),
      c: Math.max(0, next.c),
      h: ((next.h % 360) + 360) % 360,
    };
    const nextA = showAlpha && 'a' in next ? clamp(next.a, 0, 1) : 1;
    const nextHex = oklchToHex(clean.l, clean.c, clean.h);
    emitColor(nextHex, clean, false, nextA);
  };

  const handleOklchEnd = (next: OklchColor | OklchaColor) => {
    const clean: Oklch = {
      l: clamp(next.l, 0, 1),
      c: Math.max(0, next.c),
      h: ((next.h % 360) + 360) % 360,
    };
    const nextA = showAlpha && 'a' in next ? clamp(next.a, 0, 1) : 1;
    const nextHex = oklchToHex(clean.l, clean.c, clean.h);
    lastEmittedHex.current = nextHex;
    lastEmittedAlpha.current = nextA;
    onCommit(nextHex, nextA);
  };

  const handleHexPick = (nextHexRaw: string) => {
    clearTimeout(wheelCommitTimer.current);
    scrubbingIndexRef.current = null;
    if (showAlpha) {
      const { hex: h6, a } = splitHex8(nextHexRaw);
      emitColor(h6, hexToOklch(h6), false, a);
    } else {
      const clean = nextHexRaw.toLowerCase();
      emitColor(clean, hexToOklch(clean), false, 1);
    }
  };

  const handleHexEnd = (nextHexRaw: string) => {
    if (showAlpha) {
      const { hex: h6, a } = splitHex8(nextHexRaw);
      lastEmittedHex.current = h6;
      lastEmittedAlpha.current = a;
      onCommit(h6, a);
    } else {
      const clean = nextHexRaw.toLowerCase();
      lastEmittedHex.current = clean;
      lastEmittedAlpha.current = 1;
      onCommit(clean, 1);
    }
  };

  const handleFormatChange = (event: Event) => {
    const next = (event.currentTarget as HTMLSelectElement).value;
    if (!isColorFormatId(next)) return;
    clearTimeout(wheelCommitTimer.current);
    scrubbingIndexRef.current = null;
    setFocusedField(null);
    setFormat(next);
    saveFormat(next);
  };

  const applyPastedColor = (raw: string, commit = false): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (showAlpha && trimmed.toLowerCase() === 'transparent') {
      emitColor(liveHexRef.current, liveOklchRef.current, commit, 0);
      return true;
    }
    // Detect CSS colour syntax or hex codes pasted directly into any field.
    if (!trimmed.startsWith('#') && !/[a-z]\(/i.test(trimmed)) return false;
    const parsedAlpha = showAlpha ? extractPastedAlpha(trimmed) : null;
    const strippedHex = /^#([0-9a-f]{6})[0-9a-f]{2}$/i.exec(trimmed);
    const parsed = strippedHex ? `#${strippedHex[1].toLowerCase()}` : parseColorInput(trimmed);
    if (!parsed) return false;
    emitColor(parsed, hexToOklch(parsed), commit, parsedAlpha ?? liveAlphaRef.current);
    return true;
  };

  const handleHexInput = (event: Event) => {
    const raw = (event.currentTarget as HTMLInputElement).value;
    setHexDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (applyPastedColor(trimmed, false)) return;
    // Allow bare 6-char hex without leading '#' (strictly excluding 8-char alpha).
    const bare = /^([0-9a-f]{6})$/i.exec(trimmed);
    if (bare) {
      const next = `#${bare[1].toLowerCase()}`;
      emitColor(next, hexToOklch(next), false);
    }
  };

  const commitHexInput = () => {
    setFocusedField(null);
    const trimmed = hexDraft.trim();
    const candidate = /^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(trimmed) ? `#${trimmed}` : trimmed;
    const parsed = parseColorInput(candidate);
    if (parsed) {
      setHexDraft(parsed);
      emitColor(parsed, hexToOklch(parsed), true);
    } else {
      setHexDraft(liveHexRef.current);
    }
  };

  const applyChannels = (nextDrafts: [string, string, string], commit = false) => {
    const activeFmt = liveFormatRef.current;
    if (activeFmt === 'hex') return;
    const spec = COLOR_FORMAT_MAP[activeFmt];
    const chans = spec.channels;
    if (!chans) return;
    const fallback = hexToFormatChannels(liveHexRef.current, activeFmt, liveOklchRef.current);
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
    liveChannelsRef.current = parsed;
    const { hex: nextHex, oklch: nextOklch } = formatChannelsToHex(activeFmt, parsed);
    emitColor(nextHex, nextOklch, commit);
  };

  const stepChannel = (
    slot: ChannelSlot,
    steps: number,
    opts: { shift?: boolean; alt?: boolean; commit?: boolean } = {},
  ) => {
    if (steps === 0) return;
    if (slot === 'alpha') {
      if (!showAlpha) return;
      const draftNum = parseFloat(liveAlphaDraftRef.current);
      const base = Number.isFinite(draftNum) ? draftNum : Math.round(liveAlphaRef.current * 100);
      const unitStep = opts.shift ? 10 : 1;
      const nextPct = Math.round(clamp(base + unitStep * steps, 0, 100));
      const aStr = String(nextPct);
      liveAlphaDraftRef.current = aStr;
      scrubbingIndexRef.current = 'alpha';
      setAlphaDraft(aStr);
      emitColor(liveHexRef.current, liveOklchRef.current, Boolean(opts.commit), nextPct / 100);
      return;
    }

    const activeFmt = liveFormatRef.current;
    if (activeFmt === 'hex') return;
    const ch = COLOR_FORMAT_MAP[activeFmt].channels?.[slot];
    if (!ch) return;

    const draftNum = parseFloat(liveDraftsRef.current[slot]);
    const base = Number.isFinite(draftNum) ? draftNum : liveChannelsRef.current[slot];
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

    liveChannelsRef.current[slot] = cleanVal;
    const nextDrafts: [string, string, string] = [...liveDraftsRef.current] as [string, string, string];
    nextDrafts[slot] = formatChannelValue(cleanVal, ch.decimals);
    liveDraftsRef.current = nextDrafts;
    scrubbingIndexRef.current = slot;
    setChannelDrafts(nextDrafts);
    applyChannels(nextDrafts, Boolean(opts.commit));
  };

  const stepChannelRef = useRef(stepChannel);
  stepChannelRef.current = stepChannel;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  // Non-passive wheel listener on the segmented bar so mousewheel ticks and
  // two-finger trackpad drags smoothly increment/decrement numeric channels & alpha.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const onWheel = (event: WheelEvent) => {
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
      // Right on horizontal two-finger scroll or up on vertical scroll increments
      // (with Shift on macOS, vertical wheel-up is remapped to negative deltaX).
      const horizontal = Math.abs(dx) > Math.abs(dy);
      const signedPx = horizontal ? (event.shiftKey ? -dx : dx) : -dy;
      if (signedPx === 0) return;

      const now = performance.now();
      const ws = wheelStateRef.current;
      if (ws.slot !== slot || now - ws.lastAt > 220) {
        ws.slot = slot;
        ws.acc = 0;
      }
      const gap = now - ws.lastAt;
      ws.lastAt = now;

      const rawPrimary = horizontal ? Math.abs(event.deltaX) : Math.abs(event.deltaY);
      const isDiscreteWheel = event.deltaMode !== 0
        || (rawPrimary >= 40 && rawPrimary % 20 === 0);

      let ticks = 0;
      if (isDiscreteWheel) {
        ws.acc = 0;
        ticks = Math.sign(signedPx);
      } else {
        ws.acc += signedPx;
        const threshold = 10;
        if (Math.abs(ws.acc) >= threshold) {
          ticks = Math.trunc(ws.acc / threshold);
          ws.acc -= ticks * threshold;
        } else if (gap > 140 && Math.abs(signedPx) >= 3) {
          // Single deliberate small mousewheel click ticks immediately.
          ticks = Math.sign(signedPx);
          ws.acc = 0;
        }
      }

      if (ticks !== 0) {
        stepChannelRef.current(slot, ticks, {
          shift: event.shiftKey,
          alt: event.altKey,
        });
        clearTimeout(wheelCommitTimer.current);
        wheelCommitTimer.current = window.setTimeout(() => {
          scrubbingIndexRef.current = null;
          onCommitRef.current(liveHexRef.current, liveAlphaRef.current);
        }, 180);
      }
    };

    bar.addEventListener('wheel', onWheel, { passive: false });
    return () => bar.removeEventListener('wheel', onWheel);
  }, []);

  const handleCellPointerDown = (slot: ChannelSlot, event: PointerEvent) => {
    if (event.button !== 0) return;
    if (slot !== 'alpha' && liveFormatRef.current === 'hex') return;
    const cell = event.currentTarget as HTMLElement;
    const input = cell.querySelector<HTMLInputElement>('.cp-input');
    if (!input) return;
    const isFocused = document.activeElement === input;
    const onInputText = event.target === input;
    // Clicking an unfocused cell (or dragging on the cell/% unit) supports drag-to-scrub;
    // when the input is already focused, vertical drag still scrubs while horizontal drag selects text.
    const horizontalScrub = !isFocused || !onInputText;
    if (horizontalScrub) event.preventDefault();

    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;
    let accum = 0;
    let lastX = startX;
    let lastY = startY;
    const pointerId = event.pointerId;

    const onMove = (moveEv: PointerEvent) => {
      const dxTotal = moveEv.clientX - startX;
      const dyTotal = moveEv.clientY - startY;
      if (!dragging) {
        const dist = Math.hypot(dxTotal, dyTotal);
        if (dist < 4) return;
        if (!horizontalScrub && Math.abs(dxTotal) >= Math.abs(dyTotal)) {
          // Let horizontal drag inside a focused input select characters normally.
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
      const pxPerStep = 5;
      if (Math.abs(accum) >= pxPerStep) {
        const ticks = Math.trunc(accum / pxPerStep);
        accum -= ticks * pxPerStep;
        stepChannelRef.current(slot, ticks, {
          shift: moveEv.shiftKey,
          alt: moveEv.altKey,
        });
      }
    };

    const cleanup = (endedNaturally: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.body.classList.remove('cp-scrubbing');
      if (dragging) {
        scrubbingIndexRef.current = null;
        try { if (cell.hasPointerCapture(pointerId)) cell.releasePointerCapture(pointerId); } catch { /* ignore */ }
        onCommitRef.current(liveHexRef.current, liveAlphaRef.current);
      } else if (endedNaturally && horizontalScrub) {
        input.focus();
        input.select();
      }
    };

    const onUp = () => cleanup(true);
    const onCancel = () => cleanup(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const handleAlphaInput = (event: Event) => {
    const raw = (event.currentTarget as HTMLInputElement).value;
    liveAlphaDraftRef.current = raw;
    setAlphaDraft(raw);
    const num = parseFloat(raw.trim().replace(/%$/, ''));
    if (!Number.isFinite(num)) return;
    scrubbingIndexRef.current = null;
    const pct = clamp(num, 0, 100);
    emitColor(liveHexRef.current, liveOklchRef.current, false, pct / 100);
  };

  const handleAlphaKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      (event.currentTarget as HTMLInputElement).blur();
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    stepChannel('alpha', event.key === 'ArrowUp' ? 1 : -1, { shift: event.shiftKey });
  };

  const handleAlphaBlur = () => {
    scrubbingIndexRef.current = null;
    setFocusedField(null);
    const num = parseFloat(liveAlphaDraftRef.current.trim().replace(/%$/, ''));
    const nextA = Number.isFinite(num) ? clamp(Math.round(num), 0, 100) / 100 : liveAlphaRef.current;
    const aStr = String(Math.round(nextA * 100));
    liveAlphaDraftRef.current = aStr;
    setAlphaDraft(aStr);
    emitColor(liveHexRef.current, liveOklchRef.current, true, nextA);
  };

  const handleChannelInput = (index: 0 | 1 | 2, event: Event) => {
    const raw = (event.currentTarget as HTMLInputElement).value;
    if (applyPastedColor(raw, false)) {
      setFocusedField(null);
      return;
    }
    scrubbingIndexRef.current = null;
    const nextDrafts: [string, string, string] = [...liveDraftsRef.current] as [string, string, string];
    nextDrafts[index] = raw;
    liveDraftsRef.current = nextDrafts;
    setChannelDrafts(nextDrafts);
    applyChannels(nextDrafts, false);
  };

  const handleChannelKeyDown = (index: 0 | 1 | 2, event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      (event.currentTarget as HTMLInputElement).blur();
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (liveFormatRef.current === 'hex') return;
    event.preventDefault();
    stepChannel(index, event.key === 'ArrowUp' ? 1 : -1, {
      shift: event.shiftKey,
      alt: event.altKey,
    });
  };

  const handleChannelBlur = () => {
    scrubbingIndexRef.current = null;
    const drafts = liveDraftsRef.current;
    setFocusedField(null);
    applyChannels(drafts, true);
  };

  const spec = COLOR_FORMAT_MAP[format];

  // Cast react-colorful components for Preact's h() signature (types alias via preact/compat).
  const PickerNode: ComponentChildren = useOklchPicker
    ? showAlpha
      ? h(OklchaColorPicker as unknown as (props: Record<string, unknown>) => JSX.Element, {
        color: { ...oklch, a: alpha },
        gamut: 'srgb',
        onChange: handleOklchPick,
        onChangeEnd: handleOklchEnd,
      })
      : h(OklchColorPicker as unknown as (props: Record<string, unknown>) => JSX.Element, {
        color: oklch,
        gamut: 'srgb',
        onChange: handleOklchPick,
        onChangeEnd: handleOklchEnd,
      })
    : showAlpha
      ? h(HexAlphaColorPicker as unknown as (props: Record<string, unknown>) => JSX.Element, {
        color: toHexAlpha(hex, alpha),
        onChange: handleHexPick,
        onChangeEnd: handleHexEnd,
      })
      : h(HexColorPicker as unknown as (props: Record<string, unknown>) => JSX.Element, {
        color: hex,
        onChange: handleHexPick,
        onChangeEnd: handleHexEnd,
      });

  const barCells: ComponentChildren = spec.channels === null
    ? h('div', { class: 'cp-cell cp-cell-hex' },
      h('input', {
        type: 'text',
        class: 'cp-input cp-input-hex',
        value: hexDraft,
        maxLength: 64,
        spellCheck: false,
        autoComplete: 'off',
        'aria-label': 'HEX colour value',
        onFocus: () => setFocusedField('hex'),
        onInput: handleHexInput,
        onBlur: commitHexInput,
        onKeyDown: (e: KeyboardEvent) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.currentTarget as HTMLInputElement).blur();
          }
        },
      }),
    )
    : spec.channels.map((ch, i) => {
      const idx = i as 0 | 1 | 2;
      return h('div', {
        class: 'cp-cell cp-cell-num',
        key: `${format}-${ch.key}`,
        'data-channel': String(idx),
        onPointerDown: (e: PointerEvent) => handleCellPointerDown(idx, e),
      },
        h('input', {
          type: 'text',
          inputMode: 'decimal',
          class: 'cp-input',
          value: channelDrafts[idx],
          spellCheck: false,
          autoComplete: 'off',
          'aria-label': ch.label,
          title: `${ch.label} — scroll or drag to adjust`,
          onFocus: () => setFocusedField(idx),
          onInput: (e: Event) => handleChannelInput(idx, e),
          onKeyDown: (e: KeyboardEvent) => handleChannelKeyDown(idx, e),
          onBlur: handleChannelBlur,
        }),
        ch.unit ? h('span', { class: 'cp-unit', 'aria-hidden': 'true' }, ch.unit) : null,
      );
    });

  const alphaCell: ComponentChildren = showAlpha
    ? h('div', {
      class: 'cp-cell cp-cell-num cp-cell-alpha',
      'data-channel': 'alpha',
      onPointerDown: (e: PointerEvent) => handleCellPointerDown('alpha', e),
    },
      h('input', {
        type: 'text',
        inputMode: 'decimal',
        class: 'cp-input',
        value: alphaDraft,
        spellCheck: false,
        autoComplete: 'off',
        'aria-label': 'Alpha',
        title: 'Alpha (0–100%) — scroll or drag to adjust',
        onFocus: () => setFocusedField('alpha'),
        onInput: handleAlphaInput,
        onKeyDown: handleAlphaKeyDown,
        onBlur: handleAlphaBlur,
      }),
      h('span', { class: 'cp-unit', 'aria-hidden': 'true' }, '%'),
    )
    : null;

  return h('div', { class: 'cp-shell' },
    h('div', { class: 'cp-head' },
      h('span', { class: 'cp-title' }, label),
      support.fallbackActive
        ? h('span', { class: 'cp-badge', title: `Cube fallback mode: ${support.cubeMode}` }, support.cubeMode.toUpperCase())
        : null,
      h('span', {
        class: 'cp-preview',
        style: { '--preview-color': showAlpha ? hexAlphaCss(hex, alpha) : hex } as Record<string, string>,
        'aria-hidden': 'true',
      }),
    ),
    PickerNode,
    h('div', { class: 'cp-bar', ref: barRef, role: 'group', 'aria-label': `${spec.name} colour channels` },
      h('div', { class: 'cp-format' },
        h('span', { class: 'cp-format-label', 'aria-hidden': 'true' }, spec.shortLabel),
        h('svg', {
          class: 'cp-chevron',
          viewBox: '0 0 12 12',
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': '1.6',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'aria-hidden': 'true',
        }, h('path', { d: 'M3 4.5l3 3 3-3' })),
        h('select', {
          class: 'cp-format-select',
          'aria-label': 'Color format',
          value: format,
          onChange: handleFormatChange,
        }, COLOR_FORMATS.map((fmt) => h('option', { key: fmt.id, value: fmt.id }, fmt.name))),
      ),
      barCells,
      alphaCell,
    ),
  );
}

// ───── Imperative vanilla-JS controller for the floating popover ─────

let hostEl: HTMLDivElement | null = null;
let activeSession: ColorPickerSession | null = null;
let listenersBound = false;

function positionPopover(): void {
  if (!hostEl || !activeSession) return;
  const anchorRect = activeSession.anchor.getBoundingClientRect();
  const navRect = activeSession.anchor.closest('nav')?.getBoundingClientRect();
  const popWidth = hostEl.offsetWidth;
  const popHeight = hostEl.offsetHeight;
  const margin = 12;
  const gap = 10;

  // Sit cleanly above the entire nav bar (not overlapping its upper saved-colors row).
  const topEdge = navRect ? Math.min(anchorRect.top, navRect.top) : anchorRect.top;
  let top = topEdge - popHeight - gap;
  if (top < margin) {
    top = Math.min(window.innerHeight - popHeight - margin, (navRect?.bottom ?? anchorRect.bottom) + gap);
  }
  const desiredLeft = anchorRect.left + anchorRect.width / 2 - popWidth / 2;
  const left = clamp(desiredLeft, margin, Math.max(margin, window.innerWidth - popWidth - margin));

  hostEl.style.left = `${Math.round(left)}px`;
  hostEl.style.top = `${Math.round(top)}px`;
}

function renderActive(): void {
  if (!hostEl || !activeSession) return;
  hostEl.dataset.alpha = String(Boolean(activeSession.alpha));
  render(
    h(ColorPickerApp, {
      label: activeSession.label,
      externalHex: activeSession.hex,
      showAlpha: Boolean(activeSession.alpha),
      externalAlpha: activeSession.alphaValue ?? 1,
      onChange: activeSession.onChange,
      onCommit: activeSession.onCommit,
    }),
    hostEl,
  );
  positionPopover();
  requestAnimationFrame(positionPopover);
}

function onOutsidePointerDown(event: PointerEvent): void {
  if (!hostEl || !activeSession) return;
  const target = event.target as Node | null;
  if (!target) return;
  if (hostEl.contains(target) || activeSession.anchor.contains(target)) return;
  // Let clicks on another colour trigger switch targets cleanly without double-toggling.
  if (target instanceof Element && target.closest('.color-pick, .pe-swatch, .lg-swatch')) return;
  closeColorPicker();
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !activeSession) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const anchor = activeSession.anchor;
  closeColorPicker();
  anchor.focus();
}

function onWindowResize(): void {
  positionPopover();
}

function bindListeners(): void {
  if (listenersBound) return;
  listenersBound = true;
  document.addEventListener('pointerdown', onOutsidePointerDown, true);
  window.addEventListener('keydown', onWindowKeyDown, true);
  window.addEventListener('resize', onWindowResize);
}

function unbindListeners(): void {
  if (!listenersBound) return;
  listenersBound = false;
  document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  window.removeEventListener('keydown', onWindowKeyDown, true);
  window.removeEventListener('resize', onWindowResize);
}

export function getActivePickerTarget(): string | null {
  return activeSession?.target ?? null;
}

export function openColorPicker(session: ColorPickerSession): void {
  if (activeSession && activeSession.target !== session.target) {
    activeSession.anchor.setAttribute('aria-expanded', 'false');
    activeSession.onClose?.();
  }
  activeSession = { ...session };
  if (!hostEl) {
    hostEl = document.createElement('div');
    hostEl.className = 'color-popover';
    hostEl.setAttribute('role', 'dialog');
    hostEl.setAttribute('aria-label', `${session.label} colour picker`);
    document.body.append(hostEl);
  } else {
    hostEl.setAttribute('aria-label', `${session.label} colour picker`);
    hostEl.hidden = false;
  }
  session.anchor.setAttribute('aria-expanded', 'true');
  bindListeners();
  renderActive();
}

export function syncColorPicker(hex: string, label?: string, alphaValue?: number): void {
  if (!activeSession || !hostEl) return;
  activeSession.hex = hex;
  if (label !== undefined) activeSession.label = label;
  if (alphaValue !== undefined) activeSession.alphaValue = alphaValue;
  renderActive();
}

export function closeColorPicker(): void {
  if (!activeSession) return;
  const closing = activeSession;
  activeSession = null;
  closing.anchor.setAttribute('aria-expanded', 'false');
  unbindListeners();
  if (hostEl) {
    render(null, hostEl);
    hostEl.remove();
    hostEl = null;
  }
  closing.onClose?.();
}
