// Minimal visual CSS Pattern Editor for the CSS -> SVG Gradient Lab.
// Lets developers build and dissect multi-layer repeating CSS patterns
// (linear, radial, conic) with a live single-tile inspector, draggable
// gradient stops, hard-edge snapping, 1-click Mirror & Stagger symmetry,
// and global palette recoloring.

import { clamp } from './math';
import { parseHex } from './color';

export type LayerKind = 'linear' | 'radial' | 'conic';
export type StopUnit = '%' | 'px' | 'deg';

export interface PatternStop {
  color: string;        // canonical #rrggbb or rgba(...)
  transparent: boolean;
  pos: number;
  unit: StopUnit;
}

export interface PatternLayer {
  id: string;
  kind: LayerKind;
  repeating: boolean;
  visible: boolean;
  angle: number;
  shape: 'circle' | 'ellipse';
  originX: number;
  originY: number;
  originUnit: '%' | 'px';
  offsetX: number;         // fraction of tileW (when offsetUnit === 'tile') or px
  offsetY: number;
  offsetUnit: 'tile' | 'px';
  sizeMode: 'tile' | 'custom' | 'full';
  customW: number;
  customH: number;
  stops: PatternStop[];
}

export interface PatternModel {
  baseColor: string;
  baseTransparent: boolean;
  tileW: number;
  tileH: number;
  squareLock: boolean;
  layers: PatternLayer[];
}

export interface PatternPreset {
  name: string;
  group: 'lab' | 'css-pattern';
  model?: PatternModel;
  rawCss?: string;
}

let uid = 1;
const nextId = (): string => `pl-${uid++}`;

const fmt = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

function stopColorCss(s: PatternStop): string {
  return s.transparent ? 'transparent' : s.color;
}

function stopCss(s: PatternStop): string {
  return `${stopColorCss(s)} ${fmt(s.pos)}${s.unit}`;
}

export function layerGradientCss(layer: PatternLayer): string {
  const fn = `${layer.repeating ? 'repeating-' : ''}${layer.kind}-gradient`;
  const stops = layer.stops.map(stopCss).join(', ');
  if (layer.kind === 'linear') {
    const a = ((layer.angle % 360) + 360) % 360;
    const head = a === 180 ? '' : `${fmt(a)}deg, `;
    return `${fn}(${head}${stops})`;
  }
  if (layer.kind === 'radial') {
    const atDefault = layer.originUnit === '%' && Math.abs(layer.originX - 50) < 1e-3 && Math.abs(layer.originY - 50) < 1e-3;
    const atPart = atDefault ? '' : ` at ${fmt(layer.originX)}${layer.originUnit} ${fmt(layer.originY)}${layer.originUnit}`;
    const head = layer.shape === 'ellipse' && !atPart ? '' : `${layer.shape}${atPart}, `;
    return `${fn}(${head}${stops})`;
  }
  // Conic
  const a = ((layer.angle % 360) + 360) % 360;
  const fromPart = a === 0 ? '' : `from ${fmt(a)}deg`;
  const atDefault = layer.originUnit === '%' && Math.abs(layer.originX - 50) < 1e-3 && Math.abs(layer.originY - 50) < 1e-3;
  const atPart = atDefault ? '' : `at ${fmt(layer.originX)}${layer.originUnit} ${fmt(layer.originY)}${layer.originUnit}`;
  const headParts = [fromPart, atPart].filter(Boolean).join(' ');
  return `${fn}(${headParts ? `${headParts}, ` : ''}${stops})`;
}

function layerSizePair(layer: PatternLayer, model: PatternModel): [number, number] | null {
  if (layer.sizeMode === 'full') return null;
  if (layer.sizeMode === 'custom') return [Math.max(2, layer.customW), Math.max(2, layer.customH)];
  return [Math.max(2, model.tileW), Math.max(2, model.tileH)];
}

function layerOffsetPx(layer: PatternLayer, model: PatternModel): [number, number] {
  if (layer.offsetUnit === 'px') return [layer.offsetX, layer.offsetY];
  const sz = layerSizePair(layer, model);
  if (!sz) return [0, 0];
  return [layer.offsetX * sz[0], layer.offsetY * sz[1]];
}

// Convert structured PatternModel into clean, readable CSS declarations.
export function patternToCss(model: PatternModel): string {
  const visible = model.layers.filter((l) => l.visible);
  const lines: string[] = [];
  if (!model.baseTransparent) {
    lines.push(`background-color: ${model.baseColor};`);
  }
  if (!visible.length) return lines.join('\n');

  const images = visible.map(layerGradientCss);
  if (images.length === 1) {
    lines.push(`background-image: ${images[0]};`);
  } else {
    lines.push(`background-image:\n  ${images.join(',\n  ')};`);
  }

  const sizeTokens = visible.map((l) => {
    const sz = layerSizePair(l, model);
    return sz ? `${fmt(sz[0])}px ${fmt(sz[1])}px` : '100% 100%';
  });
  const anyTiled = visible.some((l) => l.sizeMode !== 'full');
  if (anyTiled) {
    const allSame = sizeTokens.every((t) => t === sizeTokens[0]);
    lines.push(`background-size: ${allSame ? sizeTokens[0] : sizeTokens.join(', ')};`);
  }

  const posTokens = visible.map((l) => {
    const [ox, oy] = layerOffsetPx(l, model);
    const sx = Math.abs(ox) < 1e-3 ? '0' : `${fmt(ox)}px`;
    const sy = Math.abs(oy) < 1e-3 ? '0' : `${fmt(oy)}px`;
    return `${sx} ${sy}`;
  });
  const anyOffset = posTokens.some((t) => t !== '0 0');
  if (anyOffset) {
    const allSamePos = posTokens.every((t) => t === posTokens[0]);
    lines.push(`background-position: ${allSamePos ? posTokens[0] : posTokens.join(', ')};`);
  }

  return lines.join('\n');
}

export function cloneModel(m: PatternModel): PatternModel {
  return {
    ...m,
    layers: m.layers.map((l) => ({
      ...l,
      id: nextId(),
      stops: l.stops.map((s) => ({ ...s })),
    })),
  };
}

// Extract unique editable hex/rgba colors across base + all layers for quick palette recoloring.
function extractPalette(model: PatternModel): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (c: string) => {
    const k = c.trim().toLowerCase();
    if (!k || k === 'transparent' || seen.has(k)) return;
    seen.add(k);
    out.push(c);
  };
  if (!model.baseTransparent) add(model.baseColor);
  for (const l of model.layers) {
    for (const s of l.stops) {
      if (!s.transparent) add(s.color);
    }
  }
  return out;
}

function replacePaletteColor(model: PatternModel, fromColor: string, toColor: string, toTransparent = false): void {
  const target = fromColor.trim().toLowerCase();
  if (!model.baseTransparent && model.baseColor.trim().toLowerCase() === target) {
    model.baseColor = toColor;
    model.baseTransparent = toTransparent;
  }
  for (const l of model.layers) {
    for (const s of l.stops) {
      if (!s.transparent && s.color.trim().toLowerCase() === target) {
        s.color = toColor;
        s.transparent = toTransparent;
      }
    }
  }
}

function splitColorWithAlpha(raw: string, transparent = false): { hex: string; alpha: number } {
  const s = raw.trim();
  const h8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(s);
  if (h8) {
    return { hex: `#${h8[1].toLowerCase()}`, alpha: transparent ? 0 : parseInt(h8[2], 16) / 255 };
  }
  const h6 = /^#([0-9a-f]{6})$/i.exec(s);
  if (h6) return { hex: `#${h6[1].toLowerCase()}`, alpha: transparent ? 0 : 1 };
  const h3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s);
  if (h3) {
    return {
      hex: `#${h3[1]}${h3[1]}${h3[2]}${h3[2]}${h3[3]}${h3[3]}`.toLowerCase(),
      alpha: transparent ? 0 : 1,
    };
  }
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([^)]+))?\s*\)$/i.exec(s);
  if (rgba) {
    const hx = (n: string) => clamp(parseInt(n, 10), 0, 255).toString(16).padStart(2, '0');
    const hex = `#${hx(rgba[1])}${hx(rgba[2])}${hx(rgba[3])}`;
    if (transparent) return { hex, alpha: 0 };
    if (rgba[4] === undefined) return { hex, alpha: 1 };
    const aRaw = rgba[4].trim();
    const a = aRaw.endsWith('%') ? parseFloat(aRaw) / 100 : parseFloat(aRaw);
    return { hex, alpha: Number.isFinite(a) ? clamp(a, 0, 1) : 1 };
  }
  return { hex: '#444cf7', alpha: transparent || s.toLowerCase() === 'transparent' ? 0 : 1 };
}

function formatColorWithAlpha(hex: string, alpha: number): { color: string; transparent: boolean; css: string } {
  const clean = hex.toLowerCase();
  const a = clamp(alpha, 0, 1);
  if (a <= 0.004) return { color: clean, transparent: true, css: 'transparent' };
  if (a >= 0.996) return { color: clean, transparent: false, css: clean };
  const [r, g, b] = parseHex(clean);
  const aStr = String(Math.round(a * 100) / 100);
  const css = `rgba(${r}, ${g}, ${b}, ${aStr})`;
  return { color: css, transparent: false, css };
}

// ───── Curated pattern presets (Lab originals + css-pattern.com classics) ─────

function makeLayer(partial: Partial<PatternLayer> & Pick<PatternLayer, 'kind' | 'stops'>): PatternLayer {
  return {
    id: nextId(),
    repeating: false,
    visible: true,
    angle: partial.kind === 'conic' ? 0 : 45,
    shape: 'circle',
    originX: 50,
    originY: 50,
    originUnit: '%',
    offsetX: 0,
    offsetY: 0,
    offsetUnit: 'tile',
    sizeMode: 'tile',
    customW: 40,
    customH: 40,
    ...partial,
  };
}

const s = (color: string, pos: number, unit: StopUnit = '%'): PatternStop => ({
  color: color === 'transparent' ? '#000000' : color,
  transparent: color === 'transparent',
  pos,
  unit,
});

export const PATTERN_PRESETS: readonly PatternPreset[] = [
  {
    name: 'Diamond Grid',
    group: 'lab',
    model: {
      baseColor: '#16181f',
      baseTransparent: true,
      tileW: 24,
      tileH: 24,
      squareLock: true,
      layers: [
        makeLayer({ kind: 'linear', angle: 45, stops: [s('#444cf7', 25), s('transparent', 25), s('transparent', 75), s('#444cf7', 75)] }),
        makeLayer({ kind: 'linear', angle: 315, stops: [s('#444cf7', 25), s('transparent', 25), s('transparent', 75), s('#444cf7', 75)] }),
      ],
    },
  },
  {
    name: '3D Cubes',
    group: 'css-pattern',
    model: {
      baseColor: '#32394a',
      baseTransparent: false,
      tileW: 60,
      tileH: 34.64,
      squareLock: false,
      layers: [
        makeLayer({
          kind: 'conic',
          repeating: true,
          angle: 30,
          offsetX: 0.5,
          offsetY: 0.5,
          stops: [
            s('transparent', 0, 'deg'),
            s('transparent', 120, 'deg'),
            s('#32394a', 120, 'deg'),
            s('#32394a', 180, 'deg'),
          ],
        }),
        makeLayer({
          kind: 'conic',
          repeating: true,
          angle: 30,
          stops: [
            s('#e5be5c', 0, 'deg'),
            s('#e5be5c', 60, 'deg'),
            s('#8b6a2c', 60, 'deg'),
            s('#8b6a2c', 120, 'deg'),
            s('#32394a', 120, 'deg'),
            s('#32394a', 180, 'deg'),
          ],
        }),
      ],
    },
  },
  {
    name: 'Conic Grid',
    group: 'css-pattern',
    model: {
      baseColor: '#16181f',
      baseTransparent: false,
      tileW: 28,
      tileH: 28,
      squareLock: true,
      layers: [
        makeLayer({
          kind: 'conic',
          angle: 90,
          originX: 2,
          originY: 2,
          originUnit: 'px',
          stops: [
            s('transparent', 0, 'deg'),
            s('transparent', 90, 'deg'),
            s('#444cf7', 90, 'deg'),
            s('#444cf7', 360, 'deg'),
          ],
        }),
      ],
    },
  },
  {
    name: 'Fish Scales',
    group: 'css-pattern',
    model: {
      baseColor: '#162238',
      baseTransparent: false,
      tileW: 36,
      tileH: 24,
      squareLock: false,
      layers: [
        makeLayer({
          kind: 'radial',
          shape: 'circle',
          originX: 50,
          originY: 100,
          offsetX: 0.5,
          offsetY: 0.5,
          stops: [s('#162238', 28), s('#4cc9f0', 28), s('#4cc9f0', 38), s('transparent', 38)],
        }),
        makeLayer({
          kind: 'radial',
          shape: 'circle',
          originX: 50,
          originY: 100,
          stops: [s('#162238', 28), s('#4cc9f0', 28), s('#4cc9f0', 38), s('transparent', 38)],
        }),
      ],
    },
  },
  {
    name: 'Zig-Zag',
    group: 'css-pattern',
    model: {
      baseColor: '#16181f',
      baseTransparent: false,
      tileW: 36,
      tileH: 36,
      squareLock: true,
      layers: [
        makeLayer({
          kind: 'conic',
          angle: 135,
          originX: 50,
          originY: 25,
          stops: [s('#e5be5c', 0, 'deg'), s('#e5be5c', 90, 'deg'), s('transparent', 90, 'deg')],
        }),
        makeLayer({
          kind: 'conic',
          angle: 315,
          originX: 50,
          originY: 75,
          stops: [s('#4cc9f0', 0, 'deg'), s('#4cc9f0', 90, 'deg'), s('transparent', 90, 'deg')],
        }),
      ],
    },
  },
  {
    name: 'Checker',
    group: 'css-pattern',
    model: {
      baseColor: '#16181f',
      baseTransparent: false,
      tileW: 32,
      tileH: 32,
      squareLock: true,
      layers: [
        makeLayer({
          kind: 'conic',
          angle: 0,
          stops: [
            s('#e5be5c', 0, 'deg'),
            s('#e5be5c', 90, 'deg'),
            s('transparent', 90, 'deg'),
            s('transparent', 180, 'deg'),
            s('#e5be5c', 180, 'deg'),
            s('#e5be5c', 270, 'deg'),
            s('transparent', 270, 'deg'),
            s('transparent', 360, 'deg'),
          ],
        }),
      ],
    },
  },
  {
    name: 'Offset Chevron',
    group: 'lab',
    model: {
      baseColor: '#16181f',
      baseTransparent: false,
      tileW: 24,
      tileH: 24,
      squareLock: true,
      layers: [
        makeLayer({ kind: 'linear', angle: 135, offsetX: 0.5, stops: [s('#e5be5c', 25), s('transparent', 25)] }),
        makeLayer({ kind: 'linear', angle: 225, offsetX: 0.5, stops: [s('#e5be5c', 25), s('transparent', 25)] }),
        makeLayer({ kind: 'linear', angle: 45, stops: [s('#e5be5c', 25), s('transparent', 25)] }),
        makeLayer({ kind: 'linear', angle: 315, stops: [s('#e5be5c', 25), s('#16181f', 25)] }),
      ],
    },
  },
  {
    name: 'Staggered Dots',
    group: 'lab',
    model: {
      baseColor: '#16181f',
      baseTransparent: false,
      tileW: 24,
      tileH: 24,
      squareLock: true,
      layers: [
        makeLayer({ kind: 'radial', stops: [s('#4cc9f0', 2, 'px'), s('transparent', 2, 'px')] }),
        makeLayer({ kind: 'radial', offsetX: 0.5, offsetY: 0.5, stops: [s('#ff1fa9', 2, 'px'), s('#16181f', 2, 'px')] }),
      ],
    },
  },
  {
    name: 'Diagonal Stripes',
    group: 'lab',
    model: {
      baseColor: '#1a1d26',
      baseTransparent: false,
      tileW: 24,
      tileH: 24,
      squareLock: true,
      layers: [
        makeLayer({
          kind: 'linear',
          repeating: true,
          angle: 45,
          sizeMode: 'full',
          stops: [s('#4f34c9', 0, 'px'), s('#4f34c9', 6, 'px'), s('#1a1d26', 6, 'px'), s('#1a1d26', 18, 'px')],
        }),
      ],
    },
  },
  {
    name: 'Blueprint Grid',
    group: 'lab',
    model: {
      baseColor: '#162238',
      baseTransparent: false,
      tileW: 80,
      tileH: 80,
      squareLock: true,
      layers: [
        makeLayer({ kind: 'linear', angle: 180, offsetX: -1, offsetY: -1, offsetUnit: 'px', stops: [s('rgba(120, 185, 255, 0.25)', 1, 'px'), s('transparent', 1, 'px')] }),
        makeLayer({ kind: 'linear', angle: 90, offsetX: -1, offsetY: -1, offsetUnit: 'px', stops: [s('rgba(120, 185, 255, 0.25)', 1, 'px'), s('transparent', 1, 'px')] }),
        makeLayer({ kind: 'linear', angle: 180, sizeMode: 'custom', customW: 16, customH: 16, offsetX: -1, offsetY: -1, offsetUnit: 'px', stops: [s('rgba(120, 185, 255, 0.1)', 1, 'px'), s('transparent', 1, 'px')] }),
        makeLayer({ kind: 'linear', angle: 90, sizeMode: 'custom', customW: 16, customH: 16, offsetX: -1, offsetY: -1, offsetUnit: 'px', stops: [s('rgba(120, 185, 255, 0.1)', 1, 'px'), s('transparent', 1, 'px')] }),
      ],
    },
  },
  {
    name: 'Ripple Rings',
    group: 'lab',
    model: {
      baseColor: '#16181f',
      baseTransparent: false,
      tileW: 32,
      tileH: 32,
      squareLock: true,
      layers: [
        makeLayer({
          kind: 'radial',
          repeating: true,
          originX: 0,
          originY: 0,
          sizeMode: 'full',
          stops: [s('transparent', 0, 'px'), s('#16181f', 14, 'px')],
        }),
        makeLayer({
          kind: 'linear',
          repeating: true,
          angle: 180,
          sizeMode: 'full',
          stops: [s('#2a9d8f88', 0, '%'), s('#2a9d8f', 100, '%')],
        }),
      ],
    },
  },
  {
    name: 'Conic Tiles',
    group: 'lab',
    model: {
      baseColor: '#16181f',
      baseTransparent: false,
      tileW: 32,
      tileH: 32,
      squareLock: true,
      layers: [
        makeLayer({
          kind: 'conic',
          angle: 45,
          stops: [
            s('#4f34c9', 0, 'deg'),
            s('#4f34c9', 90, 'deg'),
            s('#ff1fa9', 90, 'deg'),
            s('#ff1fa9', 180, 'deg'),
            s('#4cc9f0', 180, 'deg'),
            s('#4cc9f0', 270, 'deg'),
            s('#16181f', 270, 'deg'),
            s('#16181f', 360, 'deg'),
          ],
        }),
      ],
    },
  },
  {
    name: 'Image + Repeat',
    group: 'lab',
    rawCss: [
      'background:',
      '  center / contain no-repeat url("./assets/favicon.svg"),',
      '  left 8% / 12% 36% repeat-x url("./assets/favicon.svg"),',
      '  #1b1f29;',
    ].join('\n'),
  },
];

// ───── Minimal Visual Pattern Editor DOM controller ─────

export interface PatternEditorOptions {
  root: HTMLElement;
  initial: PatternModel;
  onChange: (css: string) => void;
}

export interface PatternEditorController {
  loadModel(model: PatternModel): void;
  getCss(): string;
  closePicker(): void;
}

function stopTrackRange(layer: PatternLayer, model: PatternModel): { max: number; unit: StopUnit } {
  const unit = layer.stops[0]?.unit ?? (layer.kind === 'conic' ? 'deg' : '%');
  if (unit === 'deg') return { max: 360, unit };
  if (unit === '%') return { max: 100, unit };
  const sz = layerSizePair(layer, model);
  const ref = sz ? Math.max(sz[0], sz[1]) : 64;
  const maxPos = Math.max(ref, ...layer.stops.map((st) => st.pos * 1.25), 24);
  return { max: Math.ceil(maxPos), unit };
}

function stopToTrackPct(stop: PatternStop, rangeMax: number): number {
  return clamp((stop.pos / rangeMax) * 100, 0, 100);
}

function layerShortName(layer: PatternLayer): string {
  const rep = layer.repeating ? 'Rep ' : '';
  if (layer.kind === 'linear') return `${rep}Linear ${Math.round(((layer.angle % 360) + 360) % 360)}°`;
  if (layer.kind === 'conic') return `${rep}Conic ${Math.round(((layer.angle % 360) + 360) % 360)}°`;
  return `${rep}Radial`;
}

function defaultStopsForKind(kind: LayerKind): PatternStop[] {
  if (kind === 'conic') {
    return [s('#4cc9f0', 0, 'deg'), s('#4cc9f0', 90, 'deg'), s('transparent', 90, 'deg')];
  }
  if (kind === 'radial') {
    return [s('#4cc9f0', 22, '%'), s('transparent', 22, '%')];
  }
  return [s('#e5be5c', 25, '%'), s('transparent', 25, '%')];
}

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

export function createPatternEditor({ root, initial, onChange }: PatternEditorOptions): PatternEditorController {
  let model = cloneModel(initial);
  let activeLayerIdx = 0;
  let activeStopIdx = 0;
  let soloMode = false;
  let showGuide = true;

  // Lazy-loaded custom Preact + react-colorful popover (with alpha slider + alpha numeric cell).
  type PickerModule = typeof import('./color-picker');
  let pickerModule: PickerModule | null = null;
  let pickerLoadPromise: Promise<PickerModule> | null = null;
  let pickerSeq = 0;

  const loadColorPicker = (): Promise<PickerModule> => {
    if (!pickerLoadPromise) {
      pickerLoadPromise = import('./color-picker').then((mod) => {
        pickerModule = mod;
        return mod;
      });
    }
    return pickerLoadPromise;
  };

  const closePicker = (): void => {
    pickerSeq++;
    pickerModule?.closeColorPicker();
  };

  const openAlphaPicker = (opts: {
    target: string;
    anchor: HTMLElement;
    label: string;
    hex: string;
    alphaValue: number;
    onChange: (hex: string, alpha: number) => void;
    onCommit?: (hex: string, alpha: number) => void;
  }): void => {
    if (pickerModule?.getActivePickerTarget() === opts.target) {
      pickerModule.closeColorPicker();
      return;
    }
    const seq = ++pickerSeq;
    void loadColorPicker().then((mod) => {
      if (seq !== pickerSeq) return;
      mod.openColorPicker({
        target: opts.target,
        anchor: opts.anchor,
        label: opts.label,
        hex: opts.hex,
        alpha: true,
        alphaValue: opts.alphaValue,
        onChange: opts.onChange,
        onCommit: opts.onCommit ?? opts.onChange,
      });
    });
  };

  const activeLayer = (): PatternLayer => {
    activeLayerIdx = clamp(activeLayerIdx, 0, Math.max(0, model.layers.length - 1));
    return model.layers[activeLayerIdx];
  };

  const emit = () => {
    onChange(patternToCss(model));
  };

  // Build static skeleton once and selectively update interactive sections cleanly.
  root.replaceChildren();
  const layout = el('div', 'pe-layout');

  // ── Left column: Single-Tile Inspector + Tile & Palette controls ──
  const leftCol = el('div', 'pe-left');
  const tileHead = el('div', 'pe-subhead');
  const tileTitle = el('span', 'pe-label', 'Single Tile');
  const tileTools = el('div', 'pe-mini-btns');
  const soloBtn = el('button', 'pe-chip', 'Solo');
  soloBtn.type = 'button';
  soloBtn.title = 'Show only the selected layer inside the tile inspector';
  const guideBtn = el('button', 'pe-chip', 'Guide');
  guideBtn.type = 'button';
  guideBtn.title = 'Toggle interactive origin / angle handle';
  tileTools.append(soloBtn, guideBtn);
  tileHead.append(tileTitle, tileTools);

  const tileStage = el('div', 'pe-tile-stage');
  const tileBox = el('div', 'pe-tile-box');
  const tileHandle = el('div', 'pe-tile-handle');
  tileHandle.title = 'Drag to adjust origin (radial/conic) or angle (linear)';
  const tileAngleLine = el('div', 'pe-angle-line');
  tileBox.append(tileAngleLine, tileHandle);
  tileStage.append(tileBox);

  // Tile Size row
  const tileSizeRow = el('div', 'pe-kv-row');
  tileSizeRow.append(el('span', 'pe-kv-label', 'Tile'));
  const sizeControls = el('div', 'pe-size-controls');
  const tileWInput = el('input', 'pe-num');
  tileWInput.type = 'number';
  tileWInput.min = '4';
  tileWInput.max = '240';
  tileWInput.step = '1';
  tileWInput.setAttribute('aria-label', 'Tile width (px)');
  const timesSpan = el('span', 'pe-dim', '×');
  const tileHInput = el('input', 'pe-num');
  tileHInput.type = 'number';
  tileHInput.min = '4';
  tileHInput.max = '240';
  tileHInput.step = '1';
  tileHInput.setAttribute('aria-label', 'Tile height (px)');
  const lockBtn = el('button', 'pe-icon-btn', '1:1');
  lockBtn.type = 'button';
  lockBtn.title = 'Lock square tile (width = height)';
  sizeControls.append(tileWInput, timesSpan, tileHInput, lockBtn);
  tileSizeRow.append(sizeControls);

  // Base fill + Palette row
  const baseRow = el('div', 'pe-kv-row');
  baseRow.append(el('span', 'pe-kv-label', 'Base'));
  const baseControls = el('div', 'pe-inline');
  const baseSwatch = el('button', 'pe-swatch');
  baseSwatch.type = 'button';
  baseSwatch.setAttribute('aria-haspopup', 'dialog');
  baseSwatch.setAttribute('aria-expanded', 'false');
  baseSwatch.setAttribute('aria-label', 'Base background color');
  baseSwatch.title = 'Base background color (alpha 0% = transparent)';
  baseControls.append(baseSwatch);
  baseRow.append(baseControls);

  const paletteRow = el('div', 'pe-kv-row');
  paletteRow.append(el('span', 'pe-kv-label', 'Colors'));
  const paletteList = el('div', 'pe-palette');
  paletteRow.append(paletteList);

  leftCol.append(tileHead, tileStage, tileSizeRow, baseRow, paletteRow);

  // ── Right column: Layer strip + Gradient Stop Bar + Shape & Position ──
  const rightCol = el('div', 'pe-right');

  // 1. Layer strip + 1-click Symmetry buttons
  const layersHead = el('div', 'pe-layers-bar');
  const layersList = el('div', 'pe-layers-list');
  const layerActions = el('div', 'pe-layer-actions');
  const addLayerBtn = el('button', 'pe-action', '+ Layer');
  addLayerBtn.type = 'button';
  addLayerBtn.title = 'Add a new gradient layer';
  const mirrorBtn = el('button', 'pe-action pe-sym', '+ Mirror');
  mirrorBtn.type = 'button';
  mirrorBtn.title = 'Duplicate active layer mirrored (-angle or opposite X) — instant diamonds & chevrons';
  const staggerBtn = el('button', 'pe-action pe-sym', '+ Stagger ½');
  staggerBtn.type = 'button';
  staggerBtn.title = 'Duplicate active layer shifted by half a tile — instant dots, cubes, & scales';
  layerActions.append(addLayerBtn, mirrorBtn, staggerBtn);
  layersHead.append(layersList, layerActions);

  // 2. Gradient Stop Track (Inkscape-style pins + hard-edge stop snapping)
  const stopsSection = el('div', 'pe-section');
  const stopsHead = el('div', 'pe-subhead');
  const stopsTitle = el('span', 'pe-label', 'Gradient Stops');
  const stopsHint = el('span', 'pe-hint', 'Click track to add · Drag together for hard edge');
  stopsHead.append(stopsTitle, stopsHint);

  const stopTrackWrap = el('div', 'pe-track-wrap');
  const stopTrack = el('div', 'pe-track');
  const stopMidpoints = el('div', 'pe-midpoints');
  const stopPins = el('div', 'pe-pins');
  stopTrackWrap.append(stopTrack, stopMidpoints, stopPins);

  const stopEditor = el('div', 'pe-stop-row');
  const pairSwitch = el('div', 'pe-pair-switch');
  pairSwitch.hidden = true;
  const pairLeftBtn = el('button', 'pe-pair-btn');
  pairLeftBtn.type = 'button';
  pairLeftBtn.setAttribute('aria-label', 'Select left side of hard stop');
  const pairRightBtn = el('button', 'pe-pair-btn');
  pairRightBtn.type = 'button';
  pairRightBtn.setAttribute('aria-label', 'Select right side of hard stop');
  pairSwitch.append(pairLeftBtn, pairRightBtn);
  const stopSwatch = el('button', 'pe-swatch');
  stopSwatch.type = 'button';
  stopSwatch.setAttribute('aria-haspopup', 'dialog');
  stopSwatch.setAttribute('aria-expanded', 'false');
  stopSwatch.setAttribute('aria-label', 'Selected stop color');
  stopSwatch.title = 'Selected stop color (supports alpha)';
  const stopPosInput = el('input', 'pe-num');
  stopPosInput.type = 'number';
  stopPosInput.step = '1';
  stopPosInput.setAttribute('aria-label', 'Selected stop position');
  const stopUnitSelect = el('select', 'pe-select');
  stopUnitSelect.setAttribute('aria-label', 'Stop unit');
  for (const u of ['%', 'px', 'deg'] as const) {
    const opt = document.createElement('option');
    opt.value = u;
    opt.textContent = u;
    stopUnitSelect.append(opt);
  }
  const deleteStopBtn = el('button', 'pe-chip pe-danger', 'Delete');
  deleteStopBtn.type = 'button';
  stopEditor.append(pairSwitch, stopSwatch, stopPosInput, stopUnitSelect, deleteStopBtn);

  stopsSection.append(stopsHead, stopTrackWrap, stopEditor);

  // 3. Minimal Geometry & Position Controls
  const geomSection = el('div', 'pe-section');
  const geomTop = el('div', 'pe-geom-row');
  const kindGroup = el('div', 'pe-seg');
  const kindBtns: Record<LayerKind, HTMLButtonElement> = {
    linear: el('button', 'pe-seg-btn', 'Linear'),
    radial: el('button', 'pe-seg-btn', 'Radial'),
    conic: el('button', 'pe-seg-btn', 'Conic'),
  };
  (['linear', 'radial', 'conic'] as const).forEach((k) => {
    kindBtns[k].type = 'button';
    kindGroup.append(kindBtns[k]);
  });

  const repeatBtn = el('button', 'pe-chip', 'Repeat');
  repeatBtn.type = 'button';
  repeatBtn.title = 'Toggle repeating-*-gradient()';

  const shapeBtn = el('button', 'pe-chip', 'Circle');
  shapeBtn.type = 'button';
  shapeBtn.title = 'Toggle radial circle / ellipse';

  const scopeWrap = el('label', 'pe-field');
  scopeWrap.append(el('span', 'pe-field-lbl', 'Scope'));
  const scopeSelect = el('select', 'pe-select');
  scopeSelect.setAttribute('aria-label', 'Layer tile size scope');
  for (const [val, txt] of [['tile', 'Tile'], ['full', 'Full box'], ['custom', 'Custom']] as const) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = txt;
    scopeSelect.append(opt);
  }
  scopeWrap.append(scopeSelect);

  const customSizeWrap = el('div', 'pe-inline');
  const customWInput = el('input', 'pe-num');
  customWInput.type = 'number';
  customWInput.min = '4';
  customWInput.max = '240';
  customWInput.setAttribute('aria-label', 'Custom layer tile width');
  const customHInput = el('input', 'pe-num');
  customHInput.type = 'number';
  customHInput.min = '4';
  customHInput.max = '240';
  customHInput.setAttribute('aria-label', 'Custom layer tile height');
  customSizeWrap.append(customWInput, el('span', 'pe-dim', '×'), customHInput);

  geomTop.append(kindGroup, repeatBtn, shapeBtn, scopeWrap, customSizeWrap);

  const geomParams = el('div', 'pe-geom-row pe-params');

  const angleWrap = el('label', 'pe-field');
  const angleLbl = el('span', 'pe-field-lbl', 'Angle');
  const angleInput = el('input', 'pe-num');
  angleInput.type = 'number';
  angleInput.step = '5';
  angleInput.setAttribute('aria-label', 'Gradient angle (degrees)');
  angleWrap.append(angleLbl, angleInput, el('span', 'pe-unit', '°'));

  const originWrap = el('div', 'pe-inline');
  const oxField = el('label', 'pe-field');
  oxField.append(el('span', 'pe-field-lbl', 'At X'));
  const originXInput = el('input', 'pe-num');
  originXInput.type = 'number';
  originXInput.step = '5';
  originXInput.setAttribute('aria-label', 'Origin X');
  oxField.append(originXInput);
  const oyField = el('label', 'pe-field');
  oyField.append(el('span', 'pe-field-lbl', 'Y'));
  const originYInput = el('input', 'pe-num');
  originYInput.type = 'number';
  originYInput.step = '5';
  originYInput.setAttribute('aria-label', 'Origin Y');
  oyField.append(originYInput);
  const originUnitBtn = el('button', 'pe-chip', '%');
  originUnitBtn.type = 'button';
  originUnitBtn.title = 'Toggle origin unit (% or px)';
  originWrap.append(oxField, oyField, originUnitBtn);

  const offsetWrap = el('div', 'pe-inline');
  const sxField = el('label', 'pe-field');
  sxField.append(el('span', 'pe-field-lbl', 'Shift X'));
  const offsetXInput = el('input', 'pe-num');
  offsetXInput.type = 'number';
  offsetXInput.step = '5';
  offsetXInput.setAttribute('aria-label', 'Tile offset X');
  sxField.append(offsetXInput);
  const syField = el('label', 'pe-field');
  syField.append(el('span', 'pe-field-lbl', 'Y'));
  const offsetYInput = el('input', 'pe-num');
  offsetYInput.type = 'number';
  offsetYInput.step = '5';
  offsetYInput.setAttribute('aria-label', 'Tile offset Y');
  syField.append(offsetYInput);
  const offsetUnitBtn = el('button', 'pe-chip', '% tile');
  offsetUnitBtn.type = 'button';
  offsetUnitBtn.title = 'Toggle shift unit (% of tile or fixed px)';
  offsetWrap.append(sxField, syField, offsetUnitBtn);

  geomParams.append(angleWrap, originWrap, offsetWrap);
  geomSection.append(geomTop, geomParams);

  rightCol.append(layersHead, stopsSection, geomSection);
  layout.append(leftCol, rightCol);
  root.append(layout);

  // ── Wheel stepping on all `.pe-num` numeric inputs for effortless tuning ──
  const attachWheelStep = (input: HTMLInputElement, onStep: (next: number) => void) => {
    input.addEventListener('wheel', (event) => {
      event.preventDefault();
      const base = parseFloat(input.value) || 0;
      const step = parseFloat(input.step) || 1;
      const dir = event.deltaY < 0 ? 1 : -1;
      const mult = event.shiftKey ? 5 : 1;
      onStep(base + dir * step * mult);
    }, { passive: false });
  };

  // ── Render Single-Tile Preview ──
  function renderTilePreview(): void {
    const layer = activeLayer();
    const sz = layerSizePair(layer, model) ?? [model.tileW, model.tileH];
    const ratio = clamp(sz[0] / Math.max(1, sz[1]), 0.35, 2.8);
    const maxDim = 152;
    const boxW = ratio >= 1 ? maxDim : Math.round(maxDim * ratio);
    const boxH = ratio >= 1 ? Math.round(maxDim / ratio) : maxDim;
    tileBox.style.width = `${boxW}px`;
    tileBox.style.height = `${boxH}px`;
    tileTitle.textContent = soloMode
      ? `Layer #${activeLayerIdx + 1} (${fmt(sz[0])}×${fmt(sz[1])})`
      : `Single Tile (${fmt(model.tileW)}×${fmt(model.tileH)})`;

    // Render either only the active layer (Solo) or the whole composed tile at 1× scale zoomed to fill tileBox!
    const previewLayers = soloMode ? [layer] : model.layers.filter((l) => l.visible);
    const bgImages = previewLayers.map(layerGradientCss);
    tileBox.style.backgroundColor = !soloMode && !model.baseTransparent ? model.baseColor : 'transparent';
    tileBox.style.backgroundImage = bgImages.length ? bgImages.join(', ') : 'none';
    tileBox.style.backgroundRepeat = 'repeat';
    const scaleX = boxW / Math.max(1, model.tileW);
    const scaleY = boxH / Math.max(1, model.tileH);
    if (soloMode) {
      tileBox.style.backgroundSize = '100% 100%';
      tileBox.style.backgroundPosition = '0 0';
    } else {
      tileBox.style.backgroundSize = previewLayers.map((l) => {
        const ls = layerSizePair(l, model);
        if (!ls) return '100% 100%';
        return `${fmt(ls[0] * scaleX)}px ${fmt(ls[1] * scaleY)}px`;
      }).join(', ');
      tileBox.style.backgroundPosition = previewLayers.map((l) => {
        const [ox, oy] = layerOffsetPx(l, model);
        return `${fmt(ox * scaleX)}px ${fmt(oy * scaleY)}px`;
      }).join(', ');
    }

    // Interactive origin/angle handle inside the tile box
    tileHandle.hidden = !showGuide;
    tileAngleLine.hidden = !showGuide || layer.kind !== 'linear';
    if (showGuide) {
      if (layer.kind === 'linear') {
        const rad = ((layer.angle - 90) * Math.PI) / 180;
        const r = Math.min(boxW, boxH) * 0.36;
        const hx = boxW / 2 + Math.cos(rad) * r;
        const hy = boxH / 2 + Math.sin(rad) * r;
        tileHandle.style.left = `${hx}px`;
        tileHandle.style.top = `${hy}px`;
        tileAngleLine.style.width = `${r}px`;
        tileAngleLine.style.transform = `translate(0, -50%) rotate(${layer.angle - 90}deg)`;
      } else {
        const oxPct = layer.originUnit === '%' ? layer.originX : (layer.originX / Math.max(1, sz[0])) * 100;
        const oyPct = layer.originUnit === '%' ? layer.originY : (layer.originY / Math.max(1, sz[1])) * 100;
        tileHandle.style.left = `${clamp(oxPct, 0, 100)}%`;
        tileHandle.style.top = `${clamp(oyPct, 0, 100)}%`;
      }
    }
  }

  // Drag handle on the Single-Tile preview to adjust linear angle OR radial/conic origin live!
  tileBox.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !showGuide) return;
    event.preventDefault();
    const layer = activeLayer();
    const updateFromPointer = (ev: PointerEvent) => {
      const rect = tileBox.getBoundingClientRect();
      const x = clamp((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      const y = clamp((ev.clientY - rect.top) / Math.max(1, rect.height), 0, 1);
      if (layer.kind === 'linear') {
        let deg = (Math.atan2(y - 0.5, x - 0.5) * 180) / Math.PI + 90;
        deg = ((deg % 360) + 360) % 360;
        layer.angle = ev.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg);
      } else {
        const sz = layerSizePair(layer, model) ?? [model.tileW, model.tileH];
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
      renderUI();
      emit();
    };
    updateFromPointer(event);
    const onMove = (ev: PointerEvent) => updateFromPointer(ev);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  // ── Render Layer Pills ──
  function renderLayers(): void {
    layersList.replaceChildren();
    model.layers.forEach((layer, idx) => {
      const pill = el('div', 'pe-layer-pill');
      pill.dataset.active = String(idx === activeLayerIdx);
      pill.dataset.hidden = String(!layer.visible);

      const selectBtn = el('button', 'pe-layer-select');
      selectBtn.type = 'button';
      const thumb = el('span', 'pe-layer-thumb');
      thumb.style.backgroundImage = layerGradientCss(layer);
      const name = el('span', 'pe-layer-name', layerShortName(layer));
      selectBtn.append(thumb, name);
      selectBtn.addEventListener('click', () => {
        activeLayerIdx = idx;
        activeStopIdx = 0;
        renderUI();
      });

      const visBtn = el('button', 'pe-layer-mini', layer.visible ? '●' : '○');
      visBtn.type = 'button';
      visBtn.title = layer.visible ? 'Hide layer' : 'Show layer';
      visBtn.setAttribute('aria-label', layer.visible ? 'Hide layer' : 'Show layer');
      visBtn.addEventListener('click', () => {
        layer.visible = !layer.visible;
        renderUI();
        emit();
      });

      const delBtn = el('button', 'pe-layer-mini', '×');
      delBtn.type = 'button';
      delBtn.title = 'Delete layer';
      delBtn.setAttribute('aria-label', 'Delete layer');
      delBtn.disabled = model.layers.length <= 1;
      delBtn.addEventListener('click', () => {
        if (model.layers.length <= 1) return;
        model.layers.splice(idx, 1);
        activeLayerIdx = clamp(activeLayerIdx, 0, model.layers.length - 1);
        activeStopIdx = 0;
        renderUI();
        emit();
      });

      pill.append(selectBtn, visBtn, delBtn);
      layersList.append(pill);
    });
  }

  // ── Inkscape-style pentagon / split hard-edge stop markers ──
  const SVG_NS = 'http://www.w3.org/2000/svg';
  let pinSvgUid = 1;

  function makeSvgNode<K extends keyof SVGElementTagNameMap>(
    tag: K,
    attrs: Record<string, string>,
  ): SVGElementTagNameMap[K] {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  }

  function appendCheckerPattern(defs: SVGDefsElement, patId: string): void {
    const pat = makeSvgNode('pattern', {
      id: patId,
      width: '8',
      height: '8',
      patternUnits: 'userSpaceOnUse',
    });
    pat.append(
      makeSvgNode('rect', { width: '8', height: '8', fill: 'var(--pe-chk-b)' }),
      makeSvgNode('rect', { width: '4', height: '4', fill: 'var(--pe-chk-a)' }),
      makeSvgNode('rect', { x: '4', y: '4', width: '4', height: '4', fill: 'var(--pe-chk-a)' }),
    );
    defs.append(pat);
  }

  function makeSinglePinSvg(st: PatternStop, active: boolean): SVGSVGElement {
    const id = `ip-${pinSvgUid++}`;
    const d = 'M 9 2.2 L 15.2 8.2 L 15.2 20.3 Q 15.2 21.8 13.7 21.8 L 4.3 21.8 Q 2.8 21.8 2.8 20.3 L 2.8 8.2 Z';
    const { hex, alpha } = splitColorWithAlpha(st.color, st.transparent);
    const svg = makeSvgNode('svg', { viewBox: '0 0 18 24', 'aria-hidden': 'true' });
    const defs = makeSvgNode('defs', {});
    const clip = makeSvgNode('clipPath', { id: `${id}c` });
    clip.append(makeSvgNode('path', { d }));
    defs.append(clip);
    if (alpha < 0.999) appendCheckerPattern(defs, `${id}k`);
    svg.append(defs);

    // Outer translucent Inkscape halo
    svg.append(makeSvgNode('path', {
      d,
      fill: 'none',
      stroke: active ? 'rgba(255,255,255,0.68)' : 'rgba(170,178,192,0.44)',
      'stroke-width': active ? '3.8' : '3.2',
      'stroke-linejoin': 'round',
    }));

    // Clipped fill: regular checkerboard behind translucent/transparent colours
    const fillG = makeSvgNode('g', { 'clip-path': `url(#${id}c)` });
    if (alpha < 0.999) {
      fillG.append(makeSvgNode('rect', { width: '18', height: '24', fill: `url(#${id}k)` }));
    }
    if (alpha > 0.004) {
      fillG.append(makeSvgNode('rect', {
        width: '18',
        height: '24',
        fill: hex,
        'fill-opacity': fmt(alpha),
      }));
    }
    svg.append(fillG);

    // Crisp inner dark outline
    svg.append(makeSvgNode('path', {
      d,
      fill: 'none',
      stroke: '#1c1f27',
      'stroke-width': '1.5',
      'stroke-linejoin': 'round',
    }));

    if (active) {
      svg.append(makeSvgNode('circle', {
        cx: '9',
        cy: '15.2',
        r: '2.7',
        fill: '#1c1f27',
        stroke: 'rgba(255,255,255,0.62)',
        'stroke-width': '1.3',
      }));
    }
    return svg;
  }

  function makeSplitPinSvg(left: PatternStop, right: PatternStop, activeSide: 'left' | 'right' | null): SVGSVGElement {
    const id = `ip-${pinSvgUid++}`;
    const d = 'M 10 2.2 L 17.2 8.4 L 17.2 20.3 Q 17.2 21.8 15.7 21.8 L 4.3 21.8 Q 2.8 21.8 2.8 20.3 L 2.8 8.4 Z';
    const lCol = splitColorWithAlpha(left.color, left.transparent);
    const rCol = splitColorWithAlpha(right.color, right.transparent);
    const svg = makeSvgNode('svg', { viewBox: '0 0 20 24', 'aria-hidden': 'true' });
    const defs = makeSvgNode('defs', {});
    const clip = makeSvgNode('clipPath', { id: `${id}c` });
    clip.append(makeSvgNode('path', { d }));
    defs.append(clip);
    if (lCol.alpha < 0.999 || rCol.alpha < 0.999) appendCheckerPattern(defs, `${id}k`);
    svg.append(defs);

    // Outer Inkscape halo
    svg.append(makeSvgNode('path', {
      d,
      fill: 'none',
      stroke: activeSide ? 'rgba(255,255,255,0.68)' : 'rgba(170,178,192,0.48)',
      'stroke-width': activeSide ? '3.8' : '3.2',
      'stroke-linejoin': 'round',
    }));

    // Clipped split fill: left stop on 0..10, right stop on 10..20 over checkerboard when translucent
    const fillG = makeSvgNode('g', { 'clip-path': `url(#${id}c)` });
    if (lCol.alpha < 0.999) {
      fillG.append(makeSvgNode('rect', { x: '0', y: '0', width: '10', height: '24', fill: `url(#${id}k)` }));
    }
    if (lCol.alpha > 0.004) {
      fillG.append(makeSvgNode('rect', {
        x: '0', y: '0', width: '10', height: '24',
        fill: lCol.hex,
        'fill-opacity': fmt(lCol.alpha),
      }));
    }
    if (rCol.alpha < 0.999) {
      fillG.append(makeSvgNode('rect', { x: '10', y: '0', width: '10', height: '24', fill: `url(#${id}k)` }));
    }
    if (rCol.alpha > 0.004) {
      fillG.append(makeSvgNode('rect', {
        x: '10', y: '0', width: '10', height: '24',
        fill: rCol.hex,
        'fill-opacity': fmt(rCol.alpha),
      }));
    }
    svg.append(fillG);

    // Crisp dark border around unified split house
    svg.append(makeSvgNode('path', {
      d,
      fill: 'none',
      stroke: '#1c1f27',
      'stroke-width': '1.5',
      'stroke-linejoin': 'round',
    }));

    if (activeSide) {
      svg.append(makeSvgNode('circle', {
        cx: activeSide === 'left' ? '6.4' : '13.6',
        cy: '15.4',
        r: '2.1',
        fill: '#1c1f27',
        stroke: 'rgba(255,255,255,0.62)',
        'stroke-width': '1.2',
      }));
    }
    return svg;
  }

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

  // ── Render Gradient Stop Bar + Selected Stop Controls ──
  function renderStops(): void {
    const layer = activeLayer();
    activeStopIdx = clamp(activeStopIdx, 0, Math.max(0, layer.stops.length - 1));
    const range = stopTrackRange(layer, model);

    // Linear preview of the active layer's stop ramp over a regular checkerboard
    const rampStops = layer.stops
      .map((st) => `${stopColorCss(st)} ${fmt(stopToTrackPct(st, range.max))}%`)
      .join(', ');
    stopTrack.style.setProperty('--ramp', `${layer.repeating ? 'repeating-' : ''}linear-gradient(90deg, ${rampStops})`);

    // Top-edge Inkscape active-stop indicator ▽ sitting directly over the selected stop
    stopMidpoints.replaceChildren();
    const activeSt = layer.stops[activeStopIdx];
    if (activeSt) {
      const tri = el('span', 'pe-mid');
      tri.style.left = `${stopToTrackPct(activeSt, range.max)}%`;
      stopMidpoints.append(tri);
    }

    // Bottom-edge Inkscape pentagon pins: merged split house on hard edges, single house otherwise
    stopPins.replaceChildren();
    let i = 0;
    while (i < layer.stops.length) {
      if (isHardPair(layer.stops, i)) {
        const leftIdx = i;
        const rightIdx = i + 1;
        const leftStop = layer.stops[leftIdx];
        const rightStop = layer.stops[rightIdx];
        const activeSide: 'left' | 'right' | null =
          activeStopIdx === leftIdx ? 'left' : activeStopIdx === rightIdx ? 'right' : null;
        const pin = el('button', 'pe-pin pe-pin-split');
        pin.type = 'button';
        pin.dataset.active = String(activeSide !== null);
        pin.dataset.hard = 'true';
        pin.dataset.leftIdx = String(leftIdx);
        pin.dataset.rightIdx = String(rightIdx);
        pin.style.left = `${stopToTrackPct(leftStop, range.max)}%`;
        pin.title = `Hard stop @ ${fmt(leftStop.pos)}${leftStop.unit} — tap to toggle left/right, drag left or right to peel`;
        pin.setAttribute('aria-label', `Hard stop ${leftIdx + 1} and ${rightIdx + 1} at ${fmt(leftStop.pos)}${leftStop.unit}`);
        pin.append(makeSplitPinSvg(leftStop, rightStop, activeSide));

        pin.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();

          const trackRect = stopTrack.getBoundingClientRect();
          const startX = ev.clientX;
          let dragged = false;
          let dragMode: 'undecided' | 'left' | 'right' | 'pair' = 'undecided';
          const outerMin = leftIdx > 0 ? layer.stops[leftIdx - 1].pos : 0;
          const outerMax = rightIdx + 1 < layer.stops.length ? layer.stops[rightIdx + 1].pos : range.max;

          const onMove = (moveEv: PointerEvent) => {
            const dx = moveEv.clientX - startX;
            if (dragMode === 'undecided') {
              if (Math.abs(dx) < 4) return;
              dragged = true;
              // Mobile-friendly: drag direction picks which stop to peel (left = left stop, right = right stop).
              // Alt+drag on desktop slides the hard-edge pair together.
              if (moveEv.altKey) {
                dragMode = 'pair';
                if (activeStopIdx !== leftIdx && activeStopIdx !== rightIdx) activeStopIdx = leftIdx;
              } else if (dx < 0) {
                dragMode = 'left';
                activeStopIdx = leftIdx;
              } else {
                dragMode = 'right';
                activeStopIdx = rightIdx;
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
            if (dragMode === 'pair') {
              const clamped = clamp(val, outerMin, outerMax);
              leftStop.pos = clamped;
              rightStop.pos = clamped;
            } else if (dragMode === 'left') {
              leftStop.pos = clamp(val, outerMin, rightStop.pos);
            } else {
              rightStop.pos = clamp(val, leftStop.pos, outerMax);
            }
            renderTilePreview();
            renderStops();
            emit();
          };

          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            // Tap without dragging toggles cleanly between left and right stop (no fine pointer aiming needed).
            if (!dragged) {
              activeStopIdx = activeStopIdx === leftIdx ? rightIdx : leftIdx;
              renderStops();
            }
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onUp);
        });

        pin.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          if (layer.stops.length <= 2) return;
          const dropIdx = activeStopIdx === rightIdx ? rightIdx : leftIdx;
          layer.stops.splice(dropIdx, 1);
          activeStopIdx = clamp(activeStopIdx, 0, layer.stops.length - 1);
          renderUI();
          emit();
        });

        stopPins.append(pin);
        i += 2;
      } else {
        const idx = i;
        const st = layer.stops[idx];
        const active = idx === activeStopIdx;
        const pin = el('button', 'pe-pin');
        pin.type = 'button';
        pin.dataset.active = String(active);
        pin.dataset.stopIdx = String(idx);
        pin.style.left = `${stopToTrackPct(st, range.max)}%`;
        pin.title = `${stopColorCss(st)} @ ${fmt(st.pos)}${st.unit} (drag to neighbor for hard stop)`;
        pin.setAttribute('aria-label', `Stop ${idx + 1} at ${fmt(st.pos)}${st.unit}`);
        pin.append(makeSinglePinSvg(st, active));

        pin.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();
          activeStopIdx = idx;
          renderStops();
          const trackRect = stopTrack.getBoundingClientRect();
          // Strictly clamp dragging to adjacent stops so gesture dragging stops cleanly at hard edges.
          const minPos = idx > 0 ? layer.stops[idx - 1].pos : 0;
          const maxPos = idx + 1 < layer.stops.length ? layer.stops[idx + 1].pos : range.max;
          const onMove = (moveEv: PointerEvent) => {
            const pct = clamp((moveEv.clientX - trackRect.left) / Math.max(1, trackRect.width), 0, 1);
            let val = pct * range.max;
            if (moveEv.shiftKey) {
              const snap = range.unit === 'deg' ? 15 : range.unit === '%' ? 5 : 2;
              val = Math.round(val / snap) * snap;
            } else {
              val = Math.round(val);
            }
            st.pos = clamp(val, minPos, maxPos);
            renderTilePreview();
            renderStops();
            emit();
          };
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onUp);
        });

        pin.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          if (layer.stops.length <= 2) return;
          layer.stops.splice(idx, 1);
          activeStopIdx = clamp(activeStopIdx, 0, layer.stops.length - 1);
          renderUI();
          emit();
        });

        stopPins.append(pin);
        i += 1;
      }
    }

    const cur = layer.stops[activeStopIdx];
    if (!cur) return;

    // Show touch-friendly Left | Right side switcher in the stop bar whenever a hard-stop pair is selected.
    const pair = hardPairForIndex(layer.stops, activeStopIdx);
    pairSwitch.hidden = !pair;
    if (pair) {
      const [li, ri] = pair;
      const ls = layer.stops[li];
      const rs = layer.stops[ri];
      pairLeftBtn.dataset.clear = String(ls.transparent);
      pairLeftBtn.style.setProperty('--swatch', ls.transparent ? 'transparent' : ls.color);
      pairLeftBtn.setAttribute('aria-pressed', String(activeStopIdx === li));
      pairLeftBtn.title = `Left stop (${stopColorCss(ls)})`;
      pairRightBtn.dataset.clear = String(rs.transparent);
      pairRightBtn.style.setProperty('--swatch', rs.transparent ? 'transparent' : rs.color);
      pairRightBtn.setAttribute('aria-pressed', String(activeStopIdx === ri));
      pairRightBtn.title = `Right stop (${stopColorCss(rs)})`;
    }

    stopSwatch.style.setProperty('--swatch', stopColorCss(cur));
    stopPosInput.value = fmt(cur.pos);
    stopUnitSelect.value = cur.unit;
    deleteStopBtn.disabled = layer.stops.length <= 2;

    if (pickerModule?.getActivePickerTarget() === 'pe-stop') {
      const { hex, alpha } = splitColorWithAlpha(cur.color, cur.transparent);
      pickerModule.syncColorPicker(hex, 'Stop Color', alpha);
    }
  }

  // Click empty gradient track to insert a new stop right at that position.
  stopTrack.addEventListener('click', (event) => {
    const layer = activeLayer();
    const range = stopTrackRange(layer, model);
    const rect = stopTrack.getBoundingClientRect();
    const pct = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const pos = Math.round(pct * range.max);
    // Insert in sorted position order
    let insertAt = layer.stops.findIndex((st) => st.pos > pos);
    if (insertAt === -1) insertAt = layer.stops.length;
    const neighbor = layer.stops[Math.max(0, insertAt - 1)] ?? layer.stops[0];
    const newStop: PatternStop = {
      color: neighbor?.color ?? '#e5be5c',
      transparent: false,
      pos,
      unit: range.unit,
    };
    layer.stops.splice(insertAt, 0, newStop);
    activeStopIdx = insertAt;
    renderUI();
    emit();
  });

  // ── Render Global Palette + Tile Controls + Active Layer Geometry ──
  function renderPaletteAndTile(): void {
    soloBtn.setAttribute('aria-pressed', String(soloMode));
    guideBtn.setAttribute('aria-pressed', String(showGuide));

    tileWInput.value = fmt(model.tileW);
    tileHInput.value = fmt(model.tileH);
    lockBtn.setAttribute('aria-pressed', String(model.squareLock));

    baseSwatch.style.setProperty('--swatch', model.baseTransparent ? 'transparent' : model.baseColor);
    if (pickerModule?.getActivePickerTarget() === 'pe-base') {
      const { hex, alpha } = splitColorWithAlpha(model.baseColor, model.baseTransparent);
      pickerModule.syncColorPicker(hex, 'Base Color', alpha);
    }

    paletteList.replaceChildren();
    const palette = extractPalette(model);
    if (!palette.length) {
      paletteList.append(el('span', 'pe-dim', 'None'));
    } else {
      palette.forEach((col, palIdx) => {
        const sw = el('button', 'pe-swatch');
        sw.type = 'button';
        sw.setAttribute('aria-haspopup', 'dialog');
        sw.setAttribute('aria-expanded', 'false');
        sw.style.setProperty('--swatch', col);
        sw.title = `Recolor all ${col}`;
        sw.setAttribute('aria-label', `Recolor ${col}`);
        let currentKey = col;
        sw.addEventListener('click', () => {
          const { hex, alpha } = splitColorWithAlpha(currentKey, false);
          openAlphaPicker({
            target: `pe-pal-${palIdx}`,
            anchor: sw,
            label: 'Palette Color',
            hex,
            alphaValue: alpha,
            onChange: (nextHex, nextAlpha) => {
              const formatted = formatColorWithAlpha(nextHex, nextAlpha);
              replacePaletteColor(model, currentKey, formatted.color, formatted.transparent);
              currentKey = formatted.transparent ? currentKey : formatted.color;
              sw.style.setProperty('--swatch', formatted.css);
              baseSwatch.style.setProperty('--swatch', model.baseTransparent ? 'transparent' : model.baseColor);
              renderTilePreview();
              renderLayers();
              renderStops();
              emit();
            },
            onCommit: (nextHex, nextAlpha) => {
              const formatted = formatColorWithAlpha(nextHex, nextAlpha);
              if (formatted.transparent) renderPaletteAndTile();
            },
          });
        });
        paletteList.append(sw);
      });
    }
  }

  function renderGeometry(): void {
    const layer = activeLayer();
    (['linear', 'radial', 'conic'] as const).forEach((k) => {
      kindBtns[k].setAttribute('aria-pressed', String(layer.kind === k));
    });
    repeatBtn.setAttribute('aria-pressed', String(layer.repeating));
    shapeBtn.hidden = layer.kind !== 'radial';
    shapeBtn.textContent = layer.shape === 'circle' ? 'Circle' : 'Ellipse';
    scopeSelect.value = layer.sizeMode;
    customSizeWrap.hidden = layer.sizeMode !== 'custom';
    customWInput.value = fmt(layer.customW);
    customHInput.value = fmt(layer.customH);

    angleWrap.hidden = layer.kind === 'radial';
    angleLbl.textContent = layer.kind === 'conic' ? 'From' : 'Angle';
    angleInput.value = fmt(layer.angle);

    originWrap.hidden = layer.kind === 'linear';
    originXInput.value = fmt(layer.originX);
    originYInput.value = fmt(layer.originY);
    originUnitBtn.textContent = layer.originUnit;

    offsetWrap.hidden = layer.sizeMode === 'full';
    offsetXInput.value = fmt(layer.offsetUnit === 'tile' ? layer.offsetX * 100 : layer.offsetX);
    offsetYInput.value = fmt(layer.offsetUnit === 'tile' ? layer.offsetY * 100 : layer.offsetY);
    offsetUnitBtn.textContent = layer.offsetUnit === 'tile' ? '% tile' : 'px';
  }

  function renderUI(): void {
    renderTilePreview();
    renderPaletteAndTile();
    renderLayers();
    renderStops();
    renderGeometry();
  }

  // ── Event bindings ──
  soloBtn.addEventListener('click', () => { soloMode = !soloMode; renderUI(); });
  guideBtn.addEventListener('click', () => { showGuide = !showGuide; renderUI(); });

  const setTileW = (v: number) => {
    model.tileW = clamp(v, 4, 240);
    if (model.squareLock) model.tileH = model.tileW;
    renderUI();
    emit();
  };
  const setTileH = (v: number) => {
    model.tileH = clamp(v, 4, 240);
    if (model.squareLock) model.tileW = model.tileH;
    renderUI();
    emit();
  };
  tileWInput.addEventListener('input', () => { const v = parseFloat(tileWInput.value); if (Number.isFinite(v)) setTileW(v); });
  tileHInput.addEventListener('input', () => { const v = parseFloat(tileHInput.value); if (Number.isFinite(v)) setTileH(v); });
  attachWheelStep(tileWInput, setTileW);
  attachWheelStep(tileHInput, setTileH);

  lockBtn.addEventListener('click', () => {
    model.squareLock = !model.squareLock;
    if (model.squareLock) model.tileH = model.tileW;
    renderUI();
    emit();
  });

  baseSwatch.addEventListener('click', () => {
    const { hex, alpha } = splitColorWithAlpha(model.baseColor, model.baseTransparent);
    openAlphaPicker({
      target: 'pe-base',
      anchor: baseSwatch,
      label: 'Base Color',
      hex,
      alphaValue: alpha,
      onChange: (nextHex, nextAlpha) => {
        const formatted = formatColorWithAlpha(nextHex, nextAlpha);
        model.baseColor = formatted.color;
        model.baseTransparent = formatted.transparent;
        baseSwatch.style.setProperty('--swatch', formatted.css);
        renderTilePreview();
        renderPaletteAndTile();
        emit();
      },
    });
  });

  // Add / Mirror / Stagger layer symmetry actions
  addLayerBtn.addEventListener('click', () => {
    const newL = makeLayer({ kind: 'linear', angle: 45, stops: defaultStopsForKind('linear') });
    model.layers.unshift(newL);
    activeLayerIdx = 0;
    activeStopIdx = 0;
    renderUI();
    emit();
  });

  mirrorBtn.addEventListener('click', () => {
    const src = activeLayer();
    const copy: PatternLayer = {
      ...src,
      id: nextId(),
      stops: src.stops.map((st) => ({ ...st })),
    };
    if (copy.kind === 'linear') {
      copy.angle = ((360 - copy.angle) % 360 + 360) % 360;
    } else if (copy.kind === 'conic') {
      copy.angle = (copy.angle + 180) % 360;
    } else if (copy.originUnit === '%') {
      copy.originX = 100 - copy.originX;
    }
    model.layers.splice(activeLayerIdx, 0, copy);
    activeStopIdx = 0;
    renderUI();
    emit();
  });

  staggerBtn.addEventListener('click', () => {
    const src = activeLayer();
    const copy: PatternLayer = {
      ...src,
      id: nextId(),
      stops: src.stops.map((st) => ({ ...st })),
    };
    if (copy.sizeMode === 'full') copy.sizeMode = 'tile';
    if (copy.offsetUnit === 'tile') {
      copy.offsetX = Math.round(((copy.offsetX + 0.5) % 1) * 100) / 100;
      copy.offsetY = Math.round(((copy.offsetY + 0.5) % 1) * 100) / 100;
    } else {
      const sz = layerSizePair(copy, model) ?? [model.tileW, model.tileH];
      copy.offsetX = Math.round((copy.offsetX + sz[0] / 2) * 10) / 10;
      copy.offsetY = Math.round((copy.offsetY + sz[1] / 2) * 10) / 10;
    }
    model.layers.splice(activeLayerIdx, 0, copy);
    activeStopIdx = 0;
    renderUI();
    emit();
  });

  // Stop editor bindings
  pairLeftBtn.addEventListener('click', () => {
    const pair = hardPairForIndex(activeLayer().stops, activeStopIdx);
    if (!pair) return;
    activeStopIdx = pair[0];
    renderStops();
  });
  pairRightBtn.addEventListener('click', () => {
    const pair = hardPairForIndex(activeLayer().stops, activeStopIdx);
    if (!pair) return;
    activeStopIdx = pair[1];
    renderStops();
  });

  stopSwatch.addEventListener('click', () => {
    const st = activeLayer().stops[activeStopIdx];
    if (!st) return;
    const { hex, alpha } = splitColorWithAlpha(st.color, st.transparent);
    openAlphaPicker({
      target: 'pe-stop',
      anchor: stopSwatch,
      label: 'Stop Color',
      hex,
      alphaValue: alpha,
      onChange: (nextHex, nextAlpha) => {
        const cur = activeLayer().stops[activeStopIdx];
        if (!cur) return;
        const formatted = formatColorWithAlpha(nextHex, nextAlpha);
        cur.color = formatted.color;
        cur.transparent = formatted.transparent;
        renderTilePreview();
        renderPaletteAndTile();
        renderLayers();
        renderStops();
        emit();
      },
    });
  });

  const setStopPos = (v: number) => {
    const layer = activeLayer();
    const st = layer.stops[activeStopIdx];
    if (!st) return;
    const range = stopTrackRange(layer, model);
    const minPos = activeStopIdx > 0 ? layer.stops[activeStopIdx - 1].pos : 0;
    const maxPos = activeStopIdx + 1 < layer.stops.length ? layer.stops[activeStopIdx + 1].pos : range.max;
    st.pos = clamp(v, minPos, maxPos);
    renderUI();
    emit();
  };
  stopPosInput.addEventListener('input', () => { const v = parseFloat(stopPosInput.value); if (Number.isFinite(v)) setStopPos(v); });
  attachWheelStep(stopPosInput, setStopPos);

  stopUnitSelect.addEventListener('change', () => {
    const layer = activeLayer();
    const u = stopUnitSelect.value as StopUnit;
    const oldRange = stopTrackRange(layer, model);
    const newMax = u === 'deg' ? 360 : u === '%' ? 100 : Math.max(model.tileW, model.tileH);
    for (const st of layer.stops) {
      st.pos = Math.round((st.pos / oldRange.max) * newMax);
      st.unit = u;
    }
    renderUI();
    emit();
  });

  deleteStopBtn.addEventListener('click', () => {
    const layer = activeLayer();
    if (layer.stops.length <= 2) return;
    layer.stops.splice(activeStopIdx, 1);
    activeStopIdx = clamp(activeStopIdx, 0, layer.stops.length - 1);
    renderUI();
    emit();
  });

  // Geometry bindings
  (['linear', 'radial', 'conic'] as const).forEach((k) => {
    kindBtns[k].addEventListener('click', () => {
      const layer = activeLayer();
      if (layer.kind === k) return;
      const oldRange = stopTrackRange(layer, model);
      layer.kind = k;
      const targetUnit: StopUnit = k === 'conic' ? 'deg' : '%';
      const newMax = targetUnit === 'deg' ? 360 : 100;
      for (const st of layer.stops) {
        st.pos = Math.round((st.pos / oldRange.max) * newMax);
        st.unit = targetUnit;
      }
      if (k === 'conic') layer.angle = 0;
      else if (k === 'linear' && layer.angle === 0) layer.angle = 45;
      renderUI();
      emit();
    });
  });

  repeatBtn.addEventListener('click', () => {
    const layer = activeLayer();
    layer.repeating = !layer.repeating;
    renderUI();
    emit();
  });

  shapeBtn.addEventListener('click', () => {
    const layer = activeLayer();
    layer.shape = layer.shape === 'circle' ? 'ellipse' : 'circle';
    renderUI();
    emit();
  });

  scopeSelect.addEventListener('change', () => {
    const layer = activeLayer();
    const next = scopeSelect.value as PatternLayer['sizeMode'];
    layer.sizeMode = next;
    if (next === 'custom' && (!layer.customW || !layer.customH)) {
      layer.customW = model.tileW;
      layer.customH = model.tileH;
    }
    renderUI();
    emit();
  });

  const setCustomW = (v: number) => { activeLayer().customW = clamp(v, 4, 240); renderUI(); emit(); };
  const setCustomH = (v: number) => { activeLayer().customH = clamp(v, 4, 240); renderUI(); emit(); };
  customWInput.addEventListener('input', () => { const v = parseFloat(customWInput.value); if (Number.isFinite(v)) setCustomW(v); });
  customHInput.addEventListener('input', () => { const v = parseFloat(customHInput.value); if (Number.isFinite(v)) setCustomH(v); });
  attachWheelStep(customWInput, setCustomW);
  attachWheelStep(customHInput, setCustomH);

  const setAngle = (v: number) => { activeLayer().angle = ((v % 360) + 360) % 360; renderUI(); emit(); };
  angleInput.addEventListener('input', () => { const v = parseFloat(angleInput.value); if (Number.isFinite(v)) setAngle(v); });
  attachWheelStep(angleInput, setAngle);

  const setOriginX = (v: number) => { activeLayer().originX = v; renderUI(); emit(); };
  const setOriginY = (v: number) => { activeLayer().originY = v; renderUI(); emit(); };
  originXInput.addEventListener('input', () => { const v = parseFloat(originXInput.value); if (Number.isFinite(v)) setOriginX(v); });
  originYInput.addEventListener('input', () => { const v = parseFloat(originYInput.value); if (Number.isFinite(v)) setOriginY(v); });
  attachWheelStep(originXInput, setOriginX);
  attachWheelStep(originYInput, setOriginY);
  originUnitBtn.addEventListener('click', () => {
    const layer = activeLayer();
    const sz = layerSizePair(layer, model) ?? [model.tileW, model.tileH];
    if (layer.originUnit === '%') {
      layer.originX = Math.round((layer.originX / 100) * sz[0]);
      layer.originY = Math.round((layer.originY / 100) * sz[1]);
      layer.originUnit = 'px';
    } else {
      layer.originX = Math.round((layer.originX / Math.max(1, sz[0])) * 100);
      layer.originY = Math.round((layer.originY / Math.max(1, sz[1])) * 100);
      layer.originUnit = '%';
    }
    renderUI();
    emit();
  });

  const setOffsetX = (v: number) => {
    const layer = activeLayer();
    layer.offsetX = layer.offsetUnit === 'tile' ? v / 100 : v;
    renderUI();
    emit();
  };
  const setOffsetY = (v: number) => {
    const layer = activeLayer();
    layer.offsetY = layer.offsetUnit === 'tile' ? v / 100 : v;
    renderUI();
    emit();
  };
  offsetXInput.addEventListener('input', () => { const v = parseFloat(offsetXInput.value); if (Number.isFinite(v)) setOffsetX(v); });
  offsetYInput.addEventListener('input', () => { const v = parseFloat(offsetYInput.value); if (Number.isFinite(v)) setOffsetY(v); });
  attachWheelStep(offsetXInput, setOffsetX);
  attachWheelStep(offsetYInput, setOffsetY);
  offsetUnitBtn.addEventListener('click', () => {
    const layer = activeLayer();
    const sz = layerSizePair(layer, model) ?? [model.tileW, model.tileH];
    if (layer.offsetUnit === 'tile') {
      layer.offsetX = Math.round(layer.offsetX * sz[0] * 10) / 10;
      layer.offsetY = Math.round(layer.offsetY * sz[1] * 10) / 10;
      layer.offsetUnit = 'px';
    } else {
      layer.offsetX = Math.round((layer.offsetX / Math.max(1, sz[0])) * 100) / 100;
      layer.offsetY = Math.round((layer.offsetY / Math.max(1, sz[1])) * 100) / 100;
      layer.offsetUnit = 'tile';
    }
    renderUI();
    emit();
  });

  renderUI();

  return {
    loadModel(next: PatternModel) {
      closePicker();
      model = cloneModel(next);
      activeLayerIdx = 0;
      activeStopIdx = 0;
      soloMode = false;
      renderUI();
      emit();
    },
    getCss() {
      return patternToCss(model);
    },
    closePicker,
  };
}
