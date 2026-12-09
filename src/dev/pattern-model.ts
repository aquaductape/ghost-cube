// Minimal visual CSS Pattern Editor for the CSS -> SVG Gradient Lab.
// Lets developers build and dissect multi-layer repeating CSS patterns
// (linear, radial, conic) with a live single-tile inspector, draggable
// gradient stops, hard-edge snapping, 1-click Mirror & Stagger symmetry,
// and global palette recoloring.

import { clamp } from '../math';
import { parseHex } from '../textures/color';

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
  radialSize?: string;     // optional explicit radial size (e.g. '50% 50%')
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
export const nextLayerId = (): string => `pl-${uid++}`;

export const fmt = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

export function stopColorCss(s: PatternStop): string {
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
    if (layer.radialSize) {
      return `${fn}(${layer.radialSize}${atPart}, ${stops})`;
    }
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

export function layerSizePair(layer: PatternLayer, model: PatternModel): [number, number] | null {
  if (layer.sizeMode === 'full') return null;
  if (layer.sizeMode === 'custom') return [Math.max(2, layer.customW), Math.max(2, layer.customH)];
  return [Math.max(2, model.tileW), Math.max(2, model.tileH)];
}

export function layerOffsetPx(layer: PatternLayer, model: PatternModel): [number, number] {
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
      id: nextLayerId(),
      stops: l.stops.map((s) => ({ ...s })),
    })),
  };
}

export function splitColorWithAlpha(raw: string, transparent = false): { hex: string; alpha: number } {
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

export function formatColorWithAlpha(hex: string, alpha: number): { color: string; transparent: boolean; css: string } {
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

export function makeLayer(partial: Partial<PatternLayer> & Pick<PatternLayer, 'kind' | 'stops'>): PatternLayer {
  return {
    id: nextLayerId(),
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

const concentricRingsStops = (): PatternStop[] => [
  s('#f7d2a1', 0),
  s('#f7d2a1', 5.4),
  s('#05057e', 5.6),
  s('#05057e', 15.4),
  s('#f7d2a1', 15.6),
  s('#f7d2a1', 25.4),
  s('#05057e', 25.6),
  s('#05057e', 35.4),
  s('#f7d2a1', 35.6),
  s('#f7d2a1', 45.4),
  s('#05057e', 45.6),
  s('#05057e', 55.4),
  s('#f7d2a1', 55.6),
  s('#f7d2a1', 65.4),
  s('#05057e', 65.6),
  s('#05057e', 75.4),
  s('#f7d2a1', 75.6),
  s('#f7d2a1', 85.4),
  s('#05057e', 85.6),
  s('#05057e', 95.4),
  s('transparent', 95.6),
];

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
    name: 'Concentric Rings',
    group: 'css-pattern',
    model: {
      baseColor: '#f7d2a1',
      baseTransparent: false,
      tileW: 150,
      tileH: 150,
      squareLock: true,
      layers: [
        makeLayer({
          kind: 'radial',
          shape: 'ellipse',
          radialSize: '50% 50%',
          originX: 100,
          originY: 0,
          stops: concentricRingsStops(),
        }),
        makeLayer({
          kind: 'radial',
          shape: 'ellipse',
          radialSize: '50% 50%',
          originX: 0,
          originY: 100,
          stops: concentricRingsStops(),
        }),
        makeLayer({
          kind: 'radial',
          shape: 'ellipse',
          radialSize: '50% 50%',
          originX: 50,
          originY: 50,
          stops: concentricRingsStops(),
        }),
        makeLayer({
          kind: 'radial',
          shape: 'ellipse',
          radialSize: '50% 50%',
          originX: 50,
          originY: 50,
          offsetX: 0.5,
          offsetY: 0.5,
          stops: concentricRingsStops(),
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

export function stopTrackRange(layer: PatternLayer, model: PatternModel): { max: number; unit: StopUnit } {
  const unit = layer.stops[0]?.unit ?? (layer.kind === 'conic' ? 'deg' : '%');
  if (unit === 'deg') return { max: 360, unit };
  if (unit === '%') return { max: 100, unit };
  const sz = layerSizePair(layer, model);
  const ref = sz ? Math.max(sz[0], sz[1]) : 64;
  const maxPos = Math.max(ref, ...layer.stops.map((st) => st.pos * 1.25), 24);
  return { max: Math.ceil(maxPos), unit };
}

export function stopToTrackPct(stop: PatternStop, rangeMax: number): number {
  return clamp((stop.pos / rangeMax) * 100, 0, 100);
}

export function layerShortName(layer: PatternLayer): string {
  const rep = layer.repeating ? 'Rep ' : '';
  if (layer.kind === 'linear') return `${rep}Linear ${Math.round(((layer.angle % 360) + 360) % 360)}°`;
  if (layer.kind === 'conic') return `${rep}Conic ${Math.round(((layer.angle % 360) + 360) % 360)}°`;
  return `${rep}Radial`;
}

export function defaultStopsForKind(kind: LayerKind): PatternStop[] {
  if (kind === 'conic') {
    return [s('#4cc9f0', 0, 'deg'), s('#4cc9f0', 90, 'deg'), s('transparent', 90, 'deg')];
  }
  if (kind === 'radial') {
    return [s('#4cc9f0', 22, '%'), s('transparent', 22, '%')];
  }
  return [s('#e5be5c', 25, '%'), s('transparent', 25, '%')];
}

