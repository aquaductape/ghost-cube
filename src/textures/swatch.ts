// Circular "Ghost Orb" colour swatches with recessed asymmetric seams drawn
// directly from the puzzle's own front-face geometry.

import type { Vec2 } from '../math';
import type { Puzzle } from '../puzzles/puzzle';
import { chromaForLightness, compositeHex, hexAlpha, hexToOklch, isDarkHex, isDarkOklch, oklchCss } from './color';
import { getCssToSvg, isHtmlMarkup, loadCssToSvg } from './css-svg-loader';
import type { ImageSize } from './css-svg-loader';
import { isShaderMarkup } from './shader-sticker';
import { STICKER_TEX_SIZE } from '../renderer';
import type { CustomTheme, ThemeName } from '../renderer';
import { getStickerInset, loadStickerInset } from './sticker-inset-loader';
import type { Edge2d } from './sticker-inset-loader';

const SVG_NS = 'http://www.w3.org/2000/svg';
const FRONT = 2;   // the shell's +Y face, matching src/favicon.ts

type BuiltinTheme = Exclude<ThemeName, 'custom'>;

interface OrbPalette {
  body: string;
  bodyAlpha: number;
  isDark: boolean;
  lightBody: boolean;
  metallic?: readonly [string, string, string, string, string];
  painted?: { top: string; mid: string; dark: string; alpha: number };
}

function builtinPalette(name: BuiltinTheme): OrbPalette {
  if (name === 'black') {
    return {
      body: oklchCss(0.948, 0.004, 84.6),
      bodyAlpha: 1,
      isDark: true,
      lightBody: true,
      painted: {
        top: oklchCss(0.298, 0.015, 264.5),
        mid: oklchCss(0.208, 0.012, 264.5),
        dark: oklchCss(0.145, 0.008, 264.5),
        alpha: 1,
      },
    };
  }
  if (name === 'white') {
    return {
      body: oklchCss(0.21, 0.013, 264.5),
      bodyAlpha: 1,
      isDark: false,
      lightBody: false,
      painted: {
        top: oklchCss(0.98, 0.006, 84.6),
        mid: oklchCss(0.922, 0.014, 84.6),
        dark: oklchCss(0.822, 0.018, 84.6),
        alpha: 1,
      },
    };
  }
  return {
    body: oklchCss(0.2, 0.012, 264.5),
    bodyAlpha: 1,
    isDark: false,
    lightBody: false,
    metallic: [
      oklchCss(1, 0, 0),
      oklchCss(0.892, 0.01, 264.5),
      oklchCss(0.612, 0.018, 264.5),
      oklchCss(0.924, 0.014, 84.6),
      oklchCss(0.73, 0.018, 72),
    ],
  };
}

interface FrontTileData {
  points: string;
  sharp2d: readonly Vec2[];
  cornerRadius: number;
  edges?: readonly Edge2d[];
  maxInset?: number;
}

const POLYGONS = new WeakMap<Puzzle, readonly FrontTileData[]>();
let nextId = 0;

function frontPolygons(puzzle: Puzzle): readonly FrontTileData[] {
  const cached = POLYGONS.get(puzzle);
  if (cached) return cached;
  const norm = 1.5 / Math.max(puzzle.shellHalf[0], puzzle.shellHalf[2]);
  const polygons = puzzle.pieces.flatMap((piece) => {
    return piece.faces.filter((face) => face.shell === FRONT).flatMap((face) => {
      const outline = face.sticker?.top ?? face.bevelled.top;
      if (!outline) return [];
      const points = outline
        .map((v) => puzzle.toShellPoint(piece, v))
        .map(([x, , z]) => `${(x * norm).toFixed(3)},${(z * norm).toFixed(3)}`);
      const sharp = face.sticker?.sharp ?? outline;
      const sharp2d: Vec2[] = sharp.map((v) => {
        const [x, , z] = puzzle.toShellPoint(piece, v);
        return [x * norm, z * norm];
      });
      return [{ points: points.join(' '), sharp2d, cornerRadius: (face.sticker?.cornerRadius ?? 0) * norm }];
    });
  });
  POLYGONS.set(puzzle, polygons);
  return polygons;
}

function paletteFor(spec: BuiltinTheme | CustomTheme): OrbPalette {
  if (typeof spec === 'string') return builtinPalette(spec);
  const s = hexToOklch(spec.stickers);
  const sAlpha = hexAlpha(spec.stickers);
  const isDark = spec.metallic ? isDarkOklch(s) : isDarkHex(compositeHex(spec.stickers, spec.plastic));
  const at = (l: number, cScale = 1) => oklchCss(l, chromaForLightness(s, l, cScale), s.h);
  if (spec.metallic) {
    return {
      body: oklchCss(0.2, 0.012, 264.5),
      bodyAlpha: 1,
      isDark,
      lightBody: false,
      metallic: [
        at(Math.min(0.985, s.l + (1 - s.l) * 0.78), 0.35),
        at(Math.min(0.94, s.l + (1 - s.l) * 0.28), 0.9),
        at(Math.max(0.16, s.l * 0.56), 0.95),
        at(Math.min(0.95, s.l + (1 - s.l) * 0.42), 0.85),
        at(Math.max(0.24, s.l * 0.76), 0.95),
      ],
    };
  }
  const p = hexToOklch(spec.plastic);
  const pAlpha = hexAlpha(spec.plastic);
  const topL = Math.min(0.985, s.l + (isDark ? 0.095 : 0.11));
  const darkL = Math.max(0.08, s.l - (isDark ? 0.08 : 0.16));
  return {
    body: oklchCss(p.l, p.c, p.h),
    bodyAlpha: pAlpha,
    isDark,
    lightBody: pAlpha >= 0.5 && !isDarkOklch(p),
    painted: {
      top: at(topL),
      mid: oklchCss(s.l, s.c, s.h),
      dark: at(darkL),
      alpha: sAlpha,
    },
  };
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function addStops(
  grad: SVGGradientElement,
  stops: readonly (readonly [string, string, string?])[],
): void {
  for (const [offset, color, opacity] of stops) {
    const attrs: Record<string, string> = { offset, 'stop-color': color };
    if (opacity !== undefined) attrs['stop-opacity'] = opacity;
    grad.append(svgEl('stop', attrs));
  }
}

export function ghostOrbSvg(
  puzzle: Puzzle,
  spec: BuiltinTheme | CustomTheme,
  imageSizes?: Readonly<Record<string, ImageSize>>,
): SVGSVGElement {
  const pal = paletteFor(spec);
  const polygons = frontPolygons(puzzle);
  const id = `go${++nextId}`;
  const dilate = '0.068';
  const rawStickerCss = typeof spec !== 'string' && !spec.metallic ? (spec.stickerCss?.trim() || null) : null;
  const cssPattern = rawStickerCss && !isHtmlMarkup(rawStickerCss) && !isShaderMarkup(rawStickerCss) ? rawStickerCss : null;
  const wantInset = typeof spec !== 'string' && !spec.metallic && Boolean(spec.stickerInset) && Boolean(cssPattern);
  const insetMod = wantInset ? getStickerInset() : null;
  const awaitingInset = wantInset && !insetMod;
  if (awaitingInset) void loadStickerInset();
  const insetSpec = insetMod && cssPattern ? insetMod.parseLinearGradientSpec(cssPattern) : null;
  const plasticCssPattern = typeof spec !== 'string' && !spec.metallic ? (spec.plasticCss?.trim() || null) : null;

  const svg = svgEl('svg', {
    viewBox: '-1.52 -1.52 3.04 3.04',
    'aria-hidden': 'true',
  });

  const defs = svgEl('defs', {});
  const clip = svgEl('clipPath', { id: `${id}c` });
  clip.append(svgEl('circle', { cx: '0', cy: '0', r: '1.48' }));
  defs.append(clip);

  if (pal.metallic) {
    const grad = svgEl('linearGradient', {
      id: `${id}f`, x1: '-1.5', y1: '-1.5', x2: '1.5', y2: '1.5', gradientUnits: 'userSpaceOnUse',
    });
    const [s0, s1, s2, s3, s4] = pal.metallic;
    addStops(grad, [['0%', s0], ['28%', s1], ['50%', s2], ['76%', s3], ['100%', s4]]);
    defs.append(grad);
  } else if (pal.painted) {
    const grad = svgEl('radialGradient', {
      id: `${id}f`, cx: '-0.52', cy: '-0.62', r: '2.35', gradientUnits: 'userSpaceOnUse',
    });
    const op = pal.painted.alpha < 0.996 ? pal.painted.alpha.toFixed(3) : undefined;
    addStops(grad, [['0%', pal.painted.top, op], ['56%', pal.painted.mid, op], ['100%', pal.painted.dark, op]]);
    defs.append(grad);
  }

  const sheen = svgEl('radialGradient', { id: `${id}sh`, cx: '32%', cy: '26%', r: '74%' });
  addStops(sheen, [
    ['0%', '#ffffff', cssPattern ? (pal.isDark ? '0.26' : '0.30') : (pal.isDark ? '0.16' : '0.24')],
    ['46%', '#ffffff', '0'],
    ['100%', '#000000', cssPattern ? '0.38' : '0.30'],
  ]);
  defs.append(sheen);

  if (pal.lightBody) {
    const ao = svgEl('radialGradient', { id: `${id}ao`, cx: '38%', cy: '34%', r: '68%' });
    addStops(ao, [
      ['0%', '#000000', '0.06'],
      ['70%', '#000000', '0.24'],
      ['100%', '#000000', '0.46'],
    ]);
    defs.append(ao);
  }

  svg.append(defs);

  const clipped = svgEl('g', { 'clip-path': `url(#${id}c)` });
  const bodyAttrs: Record<string, string> = { cx: '0', cy: '0', r: '1.52', fill: pal.body };
  if (pal.bodyAlpha < 0.996) bodyAttrs['fill-opacity'] = pal.bodyAlpha.toFixed(3);
  clipped.append(svgEl('circle', bodyAttrs));
  const compileCss = getCssToSvg();
  const cssRes = !insetSpec && cssPattern && !awaitingInset
    ? (compileCss
      ? compileCss(cssPattern, {
        width: STICKER_TEX_SIZE,
        height: STICKER_TEX_SIZE,
        idPrefix: `${id}css`,
        imageSizes,
        quality: 'preview',
      })
      : (void loadCssToSvg(), null))
    : null;
  const transparentStickers = Boolean(insetSpec && insetSpec.stops.some((s) => hexAlpha(s.color) < 0.996))
    || Boolean(cssRes && !cssRes.opaque);

  const pFrontRot = typeof spec !== 'string' ? ((spec.plasticFaceRot?.[2] ?? 0) % 4) : 0;
  const sFrontRot = typeof spec !== 'string' ? ((spec.stickerFaceRot?.[2] ?? 0) % 4) : 0;

  if (plasticCssPattern) {
    if (compileCss) {
      const pRes = compileCss(plasticCssPattern, {
        width: STICKER_TEX_SIZE,
        height: STICKER_TEX_SIZE,
        idPrefix: `${id}pcss`,
        imageSizes,
        quality: 'preview',
      });
      const pDoc = new DOMParser().parseFromString(pRes.svg, 'image/svg+xml');
      const pRoot = pDoc.documentElement;
      if (!pRoot.querySelector('parsererror')) {
        const pRotAttr = pFrontRot ? `rotate(${pFrontRot * 90}) ` : '';
        const bodyTex = svgEl('g', { transform: `${pRotAttr}translate(-1.5 -1.5) scale(${(3 / STICKER_TEX_SIZE).toFixed(6)})` });
        for (const child of [...pRoot.children]) {
          if (child.localName === 'defs') {
            for (const defChild of [...child.children]) defs.append(document.importNode(defChild, true));
          } else {
            bodyTex.append(document.importNode(child, true));
          }
        }
        clipped.append(bodyTex);
      }
    } else {
      void loadCssToSvg();
    }
  } else if (pal.lightBody) {
    clipped.append(svgEl('circle', { cx: '0', cy: '0', r: '1.52', fill: `url(#${id}ao)` }));
  } else if (cssPattern && pal.isDark && !transparentStickers) {
    // Deepen dark plastic grooves slightly behind dark patterns so recessed seams stay distinct.
    clipped.append(svgEl('circle', { cx: '0', cy: '0', r: '1.52', fill: 'rgba(0,0,0,0.42)' }));
  }

  const scaled = svgEl('g', { transform: 'scale(1.13)' });
  if (!transparentStickers) {
    const shadow = svgEl('g', { transform: 'translate(0.045, 0.055)' });
    const shadowColor = cssPattern ? 'rgba(0,0,0,0.56)' : 'rgba(0,0,0,0.42)';
    for (const tile of polygons) {
      shadow.append(svgEl('polygon', {
        points: tile.points,
        fill: shadowColor,
        stroke: shadowColor,
        'stroke-width': dilate,
        'stroke-linejoin': 'round',
      }));
    }
    scaled.append(shadow);
  }

  if (insetSpec && insetMod) {
    // Per-sticker concentric inset contours right on the Ghost Orb tiles!
    const mask = svgEl('mask', { id: `${id}m`, maskUnits: 'userSpaceOnUse', x: '-2', y: '-2', width: '4', height: '4' });
    const maskGroup = svgEl('g', {
      fill: '#ffffff',
      stroke: '#ffffff',
      'stroke-width': dilate,
      'stroke-linejoin': 'round',
    });
    for (const tile of polygons) maskGroup.append(svgEl('polygon', { points: tile.points }));
    mask.append(maskGroup);
    defs.append(mask);

    const insetLayer = svgEl('g', { mask: `url(#${id}m)` });
    polygons.forEach((tile, tileIdx) => {
      if (!tile.edges) {
        tile.edges = insetMod.edgesFromPoly2d(tile.sharp2d);
        tile.maxInset = insetMod.maxInsetDepth(tile.edges, 1.5);
      }
      if (!tile.maxInset || tile.maxInset < 1e-4) return;
      const art = insetMod.buildInsetArtFromEdges(tile.edges, tile.cornerRadius, tile.maxInset, insetSpec, {
        scale: 1,
        bleed: 0.045,
        idPrefix: `${id}ig${tileIdx}`,
      });
      insetMod.appendInsetArtDom(defs, insetLayer, art);
    });
    scaled.append(insetLayer);
  } else {
    if (!transparentStickers) {
      for (const tile of polygons) {
        scaled.append(svgEl('polygon', {
          points: tile.points,
          fill: `url(#${id}f)`,
          stroke: `url(#${id}f)`,
          'stroke-width': dilate,
          'stroke-linejoin': 'round',
        }));
      }
    }
    if (cssRes) {
      const doc = new DOMParser().parseFromString(cssRes.svg, 'image/svg+xml');
      const root = doc.documentElement;
      if (!root.querySelector('parsererror')) {
        // Mask to the exact dilated rounded tile silhouettes (no solid-stroke halo bleeding into seams).
        const mask = svgEl('mask', { id: `${id}m`, maskUnits: 'userSpaceOnUse', x: '-2', y: '-2', width: '4', height: '4' });
        const maskGroup = svgEl('g', {
          fill: '#ffffff',
          stroke: '#ffffff',
          'stroke-width': dilate,
          'stroke-linejoin': 'round',
        });
        for (const tile of polygons) maskGroup.append(svgEl('polygon', { points: tile.points }));
        mask.append(maskGroup);
        defs.append(mask);

        const texLayer = svgEl('g', { mask: `url(#${id}m)` });
        const sRotAttr = sFrontRot ? `rotate(${sFrontRot * 90}) ` : '';
        const texScale = svgEl('g', { transform: `${sRotAttr}translate(-1.5 -1.5) scale(${(3 / STICKER_TEX_SIZE).toFixed(6)})` });
        for (const child of [...root.children]) {
          if (child.localName === 'defs') {
            for (const defChild of [...child.children]) defs.append(document.importNode(defChild, true));
          } else {
            texScale.append(document.importNode(child, true));
          }
        }
        texLayer.append(texScale);

        if (!transparentStickers) {
          // Subtle directional bevel lips along the raised tile edges so recessed seams pop even on dark patterns.
          const hiLip = svgEl('g', {
            transform: 'translate(0.032, 0.038)',
            fill: 'none',
            stroke: '#ffffff',
            'stroke-opacity': pal.isDark ? '0.28' : '0.18',
            'stroke-width': '0.072',
            'stroke-linejoin': 'round',
          });
          const loLip = svgEl('g', {
            transform: 'translate(-0.024, -0.028)',
            fill: 'none',
            stroke: '#000000',
            'stroke-opacity': '0.32',
            'stroke-width': '0.064',
            'stroke-linejoin': 'round',
          });
          for (const tile of polygons) {
            hiLip.append(svgEl('polygon', { points: tile.points }));
            loLip.append(svgEl('polygon', { points: tile.points }));
          }
          texLayer.append(loLip, hiLip);
        }
        scaled.append(texLayer);
      }
    }
  }
  clipped.append(scaled);
  clipped.append(svgEl('circle', { cx: '0', cy: '0', r: '1.52', fill: `url(#${id}sh)` }));
  svg.append(clipped);

  svg.append(svgEl('circle', {
    cx: '0',
    cy: '0',
    r: '1.44',
    fill: 'none',
    stroke: 'var(--swatch-rim)',
    'stroke-width': '0.1',
  }));

  return svg;
}
