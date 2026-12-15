// Shared Canvas 2D compositing helper for live bitmap sticker overlays
// (HTML-in-Canvas snapshots & elements, and WebGL2 shader canvases).
// Handles folded sticker edges, rounded polygon clipping, per-piece `evenodd`
// occlusion, directional 3D face lighting, vector logo decals, and optional
// focused-face outline highlighting.

import type { Decal } from '../puzzles/geometry';
import { STICKER_TEX_SIZE } from '../renderer';
import type { HtmlStickerDecalDraw, HtmlStickerDraw, HtmlStickerScene } from '../renderer';
import { SHADER_FACE_ATLAS_PAD, computeShaderBlitRect } from './shader-sticker';
import type { ShaderStickerAspect, ShaderStickerMapping } from './shader-sticker';

const DECAL_SCALE = 1000;

interface CompiledDecalShape {
  readonly path: Path2D;
  readonly fill: string | null;
  readonly fillRule: CanvasFillRule;
  readonly stroke: string | null;
  readonly lineWidth: number;
  readonly lineCap: CanvasLineCap;
  readonly lineJoin: CanvasLineJoin;
}

interface CompiledDecalArt {
  readonly cutout: Path2D | null;
  readonly cutoutPathStr: string | null;
  readonly svg: {
    readonly tx: number;
    readonly ty: number;
    readonly sx: number;
    readonly sy: number;
    readonly shapes: readonly CompiledDecalShape[];
  } | null;
}

const compiledDecalCache = new WeakMap<Decal, CompiledDecalArt>();

function collectSvgDecalShapes(
  node: Element,
  inherited: {
    fill: string | null;
    fillRule: CanvasFillRule;
    stroke: string | null;
    lineWidth: number;
    lineCap: CanvasLineCap;
    lineJoin: CanvasLineJoin;
  },
  out: CompiledDecalShape[],
): void {
  const rawFill = node.getAttribute('fill');
  const fill = rawFill === null ? inherited.fill : rawFill === 'none' ? null : rawFill;
  const rawFillRule = node.getAttribute('fill-rule');
  const fillRule: CanvasFillRule = rawFillRule === 'evenodd'
    ? 'evenodd'
    : rawFillRule === 'nonzero'
      ? 'nonzero'
      : inherited.fillRule;
  const rawStroke = node.getAttribute('stroke');
  const stroke = rawStroke === null ? inherited.stroke : rawStroke === 'none' ? null : rawStroke;
  const rawWidth = node.getAttribute('stroke-width');
  const parsedWidth = rawWidth !== null ? Number(rawWidth) : NaN;
  const lineWidth = Number.isFinite(parsedWidth) ? parsedWidth : inherited.lineWidth;
  const rawCap = node.getAttribute('stroke-linecap');
  const lineCap: CanvasLineCap = rawCap === 'round' || rawCap === 'square' || rawCap === 'butt'
    ? rawCap
    : inherited.lineCap;
  const rawJoin = node.getAttribute('stroke-linejoin');
  const lineJoin: CanvasLineJoin = rawJoin === 'round' || rawJoin === 'bevel' || rawJoin === 'miter'
    ? rawJoin
    : inherited.lineJoin;
  const style = { fill, fillRule, stroke, lineWidth, lineCap, lineJoin };

  const tag = node.tagName.toLowerCase();
  if (tag === 'g' || tag === 'svg') {
    for (const child of node.children) collectSvgDecalShapes(child, style, out);
    return;
  }

  let path: Path2D | null = null;
  if (tag === 'path') {
    const d = node.getAttribute('d');
    if (d) path = new Path2D(d);
  } else if (tag === 'circle') {
    const cx = Number(node.getAttribute('cx') ?? 0);
    const cy = Number(node.getAttribute('cy') ?? 0);
    const r = Number(node.getAttribute('r') ?? 0);
    if (r > 0) {
      path = new Path2D();
      path.arc(cx, cy, r, 0, Math.PI * 2);
    }
  } else if (tag === 'ellipse') {
    const cx = Number(node.getAttribute('cx') ?? 0);
    const cy = Number(node.getAttribute('cy') ?? 0);
    const rx = Number(node.getAttribute('rx') ?? 0);
    const ry = Number(node.getAttribute('ry') ?? 0);
    if (rx > 0 && ry > 0) {
      path = new Path2D();
      path.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    }
  } else if (tag === 'rect') {
    const x = Number(node.getAttribute('x') ?? 0);
    const y = Number(node.getAttribute('y') ?? 0);
    const w = Number(node.getAttribute('width') ?? 0);
    const h = Number(node.getAttribute('height') ?? 0);
    if (w > 0 && h > 0) {
      path = new Path2D();
      path.rect(x, y, w, h);
    }
  } else if (tag === 'polygon' || tag === 'polyline') {
    const nums = (node.getAttribute('points') ?? '').trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    if (nums.length >= 4) {
      path = new Path2D();
      path.moveTo(nums[0], nums[1]);
      for (let i = 2; i + 1 < nums.length; i += 2) path.lineTo(nums[i], nums[i + 1]);
      if (tag === 'polygon') path.closePath();
    }
  } else if (tag === 'line') {
    const x1 = Number(node.getAttribute('x1') ?? 0);
    const y1 = Number(node.getAttribute('y1') ?? 0);
    const x2 = Number(node.getAttribute('x2') ?? 0);
    const y2 = Number(node.getAttribute('y2') ?? 0);
    path = new Path2D();
    path.moveTo(x1, y1);
    path.lineTo(x2, y2);
  }

  if (path && (style.fill || style.stroke)) {
    out.push({ path, ...style });
  }
}

export function getCompiledDecal(decal: Decal, cutoutPathStr: string | null): CompiledDecalArt {
  const cached = compiledDecalCache.get(decal);
  if (cached && cached.cutoutPathStr === cutoutPathStr) return cached;

  const cutout = cutoutPathStr ? new Path2D(cutoutPathStr) : null;
  let svg: CompiledDecalArt['svg'] = null;
  if ('svg' in decal) {
    const w = decal.width * DECAL_SCALE;
    const h = decal.height * DECAL_SCALE;
    const doc = new DOMParser().parseFromString(
      decal.svg.replaceAll('#14161b', 'currentColor'),
      'image/svg+xml',
    );
    const root = doc.documentElement;
    const [vx = 0, vy = 0, vw = w, vh = h] = (root.getAttribute('viewBox') ?? '')
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    const sx = w / (vw || 1);
    const sy = h / (vh || 1);
    const shapes: CompiledDecalShape[] = [];
    collectSvgDecalShapes(
      root,
      { fill: 'currentColor', fillRule: 'nonzero', stroke: null, lineWidth: 1, lineCap: 'butt', lineJoin: 'miter' },
      shapes,
    );
    svg = { tx: -w / 2 - vx * sx, ty: -h / 2 - vy * sy, sx, sy, shapes };
  }

  const compiled: CompiledDecalArt = { cutout, cutoutPathStr, svg };
  compiledDecalCache.set(decal, compiled);
  return compiled;
}

export function pointInPoly(x: number, y: number, poly: Float32Array): boolean {
  let inside = false;
  const len = poly.length;
  for (let i = 0, j = len - 2; i < len; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1];
    const xj = poly[j], yj = poly[j + 1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

/** True when two front-facing sticker draws belong to the same coplanar cube face. */
export function isSameStickerFace(a: HtmlStickerDraw, b: HtmlStickerDraw): boolean {
  if (a.isBack || b.isBack || a.shell !== b.shell) return false;
  return (a.nx * b.nx + a.ny * b.ny + a.nz * b.nz) > 0.95;
}

/** Hit-test the top-most visible non-occluded sticker in `scene` at viewport CSS coords. */
export function hitTestStickerScene(
  scene: HtmlStickerScene,
  rect: DOMRect,
  clientX: number,
  clientY: number,
): HtmlStickerDraw | null {
  if (!rect.width || !rect.height) return null;
  const sx = (clientX - rect.left) * (scene.viewW / rect.width) - scene.originX;
  const sy = (clientY - rect.top) * (scene.viewH / rect.height) - scene.originY;
  const { draws, occluders } = scene;
  for (let i = draws.length - 1; i >= 0; i--) {
    const d = draws[i];
    if (d.isBack || d.poly.length < 6) continue;
    if (sx < d.minX || sx > d.maxX || sy < d.minY || sy > d.maxY) continue;
    if (!pointInPoly(sx, sy, d.poly)) continue;
    let occluded = false;
    for (let k = occluders.length - 1; k >= 0; k--) {
      const occ = occluders[k];
      if (occ.orderIndex <= d.orderIndex) break;
      if (sx < occ.minX || sx > occ.maxX || sy < occ.minY || sy > occ.maxY) continue;
      if (occ.poly.length >= 6 && pointInPoly(sx, sy, occ.poly)) {
        occluded = true;
        break;
      }
    }
    if (!occluded) return d;
  }
  return null;
}

export type StickerBlitFn = (
  ctx: CanvasRenderingContext2D,
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
  ox: number,
  oy: number,
  scaleX: number,
  scaleY: number,
  shell: number,
  pieceIndex: number,
  faceIndex: number,
  isWall?: boolean,
) => void;

export interface DrawStickerOverlaysOptions {
  /** Optional focused sticker key (`pieceIndex:faceIndex`) to highlight with a crisp focus border. */
  readonly focusedKey?: string | null;
  /** Optional key (`pieceIndex:faceIndex`) to track and return the matching front draw. */
  readonly trackKey?: string | null;
}

/**
 * Draw sticker bitmap overlays (folded edge walls, front stickers with piece
 * occlusion and 3D lighting, vector logo decals, and optional focused face frame).
 * Returns the tracked front draw (or top-most front draw) for element geometry syncing.
 */
export function drawStickerSceneOverlays(
  c2d: CanvasRenderingContext2D,
  cv: HTMLCanvasElement,
  scene: HtmlStickerScene,
  blitSticker: StickerBlitFn,
  options: DrawStickerOverlaysOptions = {},
): HtmlStickerDraw | null {
  if (!scene.viewW || !scene.viewH) return null;
  const scaleX = cv.width / scene.viewW;
  const scaleY = cv.height / scene.viewH;
  const ox = scene.originX;
  const oy = scene.originY;
  const { draws, decals, occluders } = scene;
  const trackKey = options.trackKey ?? null;
  const focusedKey = options.focusedKey ?? null;
  let activeDraw: HtmlStickerDraw | null = null;
  let focusedDraw: HtmlStickerDraw | null = null;

  // Estimate projected minor width (in SVG/CSS pixels) of a sticker polygon:
  // for an elongated grazing sliver of length L and thickness W, 2 * area / perim ≈ W.
  const polyMinorWidth = (poly: Float32Array): number => {
    const len = poly.length;
    if (len < 6) return 0;
    let area2 = 0;
    let perim = 0;
    for (let i = 0; i < len; i += 2) {
      const ni = (i + 2) % len;
      const x1 = poly[i], y1 = poly[i + 1];
      const x2 = poly[ni], y2 = poly[ni + 1];
      area2 += x1 * y2 - x2 * y1;
      perim += Math.hypot(x2 - x1, y2 - y1);
    }
    return perim > 1e-4 ? Math.abs(area2) / perim : 0;
  };

  // Inflate occluder hull slightly (~0.45 device px) so `evenodd` clipping cleanly
  // covers the front piece's anti-aliased silhouette with no bright back-sticker halo.
  // Lazily cache each occluder's `Path2D` once per frame so folded walls + stickers +
  // decals don't rebuild the same cutout polygon hundreds of times per frame.
  const occPaths = new Array<Path2D | null>(occluders.length).fill(null);
  const occBodyPaths = new Array<Path2D | null>(occluders.length).fill(null);
  const buildInflatedCutout = (op: Float32Array): Path2D => {
    const len = op.length;
    let cx = 0, cy = 0;
    const count = len >> 1;
    for (let m = 0; m < len; m += 2) {
      cx += (op[m] + ox) * scaleX;
      cy += (op[m + 1] + oy) * scaleY;
    }
    cx /= count;
    cy /= count;
    const pad = 0.45;
    const path = new Path2D();
    path.rect(0, 0, cv.width, cv.height);
    for (let m = 0; m < len; m += 2) {
      const px = (op[m] + ox) * scaleX;
      const py = (op[m + 1] + oy) * scaleY;
      const dx = px - cx;
      const dy = py - cy;
      const dist = Math.hypot(dx, dy);
      const ex = dist > 1e-3 ? px + (dx / dist) * pad : px;
      const ey = dist > 1e-3 ? py + (dy / dist) * pad : py;
      if (m === 0) path.moveTo(ex, ey);
      else path.lineTo(ex, ey);
    }
    path.closePath();
    return path;
  };
  const clipOutOcc = (k: number, useBody: boolean): void => {
    if (useBody) {
      let path = occBodyPaths[k];
      if (!path) {
        const bp = occluders[k].bodyPoly;
        if (!bp || bp.length < 6) return;
        path = buildInflatedCutout(bp);
        occBodyPaths[k] = path;
      }
      c2d.clip(path, 'evenodd');
    } else {
      let path = occPaths[k];
      if (!path) {
        const op = occluders[k].poly;
        if (op.length < 6) return;
        path = buildInflatedCutout(op);
        occPaths[k] = path;
      }
      c2d.clip(path, 'evenodd');
    }
  };

  c2d.imageSmoothingEnabled = true;
  c2d.imageSmoothingQuality = 'high';
  const needKey = Boolean(trackKey || focusedKey);

  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    if (needKey && !d.isBack) {
      const key = `${d.pieceIndex}:${d.faceIndex}`;
      if (trackKey && key === trackKey) activeDraw = d;
      if (focusedKey && key === focusedKey) focusedDraw = d;
    }

    // Draw folded 3D sidewalls first so the top polygon cleanly seals the crease tuck.
    const walls = d.walls;
    if (walls && walls.length > 0) {
      for (let wIdx = 0; wIdx < walls.length; wIdx++) {
        const w = walls[wIdx];
        if (w.poly.length < 6) continue;
        c2d.save();
        if (d.opacity < 0.999) c2d.globalAlpha = d.opacity;

        c2d.beginPath();
        c2d.moveTo((w.poly[0] + ox) * scaleX, (w.poly[1] + oy) * scaleY);
        for (let j = 2; j < w.poly.length; j += 2) {
          c2d.lineTo((w.poly[j] + ox) * scaleX, (w.poly[j + 1] + oy) * scaleY);
        }
        c2d.closePath();
        c2d.clip();

        for (let k = occluders.length - 1; k >= 0; k--) {
          const occ = occluders[k];
          if (occ.orderIndex < d.orderIndex) break;
          if (occ.orderIndex === d.orderIndex) {
            if (d.isBack && occ.bodyPoly && occ.bodyPoly.length >= 6) {
              clipOutOcc(k, true);
            }
            break;
          }
          if (occ.maxX < w.minX || occ.minX > w.maxX || occ.maxY < w.minY || occ.minY > w.maxY) continue;
          if (occ.poly.length >= 6) clipOutOcc(k, false);
        }

        blitSticker(c2d, w.a, w.b, w.c, w.d, w.e, w.f, ox, oy, scaleX, scaleY, d.shell, d.pieceIndex, d.faceIndex, true);

        if (w.shadeAlpha > 0.005) {
          c2d.setTransform(1, 0, 0, 1, 0, 0);
          c2d.fillStyle = w.shadeFill === '#fff'
            ? `rgba(255,255,255,${w.shadeAlpha.toFixed(3)})`
            : `rgba(0,0,0,${w.shadeAlpha.toFixed(3)})`;
          c2d.fillRect(
            (w.minX + ox) * scaleX - 1,
            (w.minY + oy) * scaleY - 1,
            (w.maxX - w.minX) * scaleX + 2,
            (w.maxY - w.minY) * scaleY + 2,
          );
        }
        c2d.restore();
      }
    }

    const poly = d.poly;
    if (d.isBack || poly.length < 6) continue;

    // Fade out razor-thin grazing slivers (< 2px wide) where un-mipmapped Canvas 2D
    // downsampling would otherwise sparkle along the black plastic silhouette.
    const minorW = polyMinorWidth(poly);
    if (minorW < 0.75) continue;
    const grazeAlpha = minorW < 2.0 ? (minorW - 0.75) / 1.25 : 1;
    const effAlpha = d.opacity * grazeAlpha;

    c2d.save();
    if (effAlpha < 0.999) c2d.globalAlpha = effAlpha;

    c2d.beginPath();
    c2d.moveTo((poly[0] + ox) * scaleX, (poly[1] + oy) * scaleY);
    for (let j = 2; j < poly.length; j += 2) {
      c2d.lineTo((poly[j] + ox) * scaleX, (poly[j + 1] + oy) * scaleY);
    }
    c2d.closePath();
    c2d.clip();

    for (let k = occluders.length - 1; k >= 0; k--) {
      const occ = occluders[k];
      if (occ.orderIndex <= d.orderIndex) break;
      if (occ.maxX < d.minX || occ.minX > d.maxX || occ.maxY < d.minY || occ.minY > d.maxY) continue;
      if (occ.poly.length >= 6) clipOutOcc(k, false);
    }

    blitSticker(c2d, d.a, d.b, d.c, d.d, d.e, d.f, ox, oy, scaleX, scaleY, d.shell, d.pieceIndex, d.faceIndex, false);

    if (d.lit < 0.72 || d.lit > 0.78) {
      c2d.setTransform(1, 0, 0, 1, 0, 0);
      if (d.lit < 0.72) {
        const alpha = ((0.72 - d.lit) / 0.72) * 0.30;
        c2d.fillStyle = `rgba(0,0,0,${alpha.toFixed(3)})`;
      } else {
        const alpha = ((d.lit - 0.78) / 0.22) * 0.065;
        c2d.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
      }
      c2d.fillRect(
        (d.minX + ox) * scaleX - 1,
        (d.minY + oy) * scaleY - 1,
        (d.maxX - d.minX) * scaleX + 2,
        (d.maxY - d.minY) * scaleY + 2,
      );
    }
    c2d.restore();
  }

  // Draw logo decals on top of the stickers with matching piece occlusion and vinyl film.
  for (let i = 0; i < decals.length; i++) {
    const item: HtmlStickerDecalDraw = decals[i];
    const art = getCompiledDecal(item.decal, item.cutoutPath);
    c2d.save();
    c2d.setTransform(1, 0, 0, 1, 0, 0);
    if (item.opacity < 0.999) c2d.globalAlpha = item.opacity;

    for (let k = occluders.length - 1; k >= 0; k--) {
      const occ = occluders[k];
      if (occ.orderIndex <= item.orderIndex) break;
      if (occ.maxX < item.minX || occ.minX > item.maxX || occ.maxY < item.minY || occ.minY > item.maxY) continue;
      if (occ.poly.length >= 6) clipOutOcc(k, false);
    }

    c2d.setTransform(
      item.a * scaleX,
      item.b * scaleY,
      item.c * scaleX,
      item.d * scaleY,
      (item.e + ox) * scaleX,
      (item.f + oy) * scaleY,
    );

    if (art.cutout) {
      if (item.filmColor) {
        c2d.fillStyle = item.filmColor;
        c2d.fill(art.cutout);
      }
      if (item.sheenStop0 > 0.0005 || item.sheenStop1 > 0.0005 || item.sheenStop2 > 0.0005) {
        const r = item.cutoutRadius;
        const grad = c2d.createLinearGradient(item.dx * r, item.dy * r, -item.dx * r, -item.dy * r);
        grad.addColorStop(0, `rgba(255,255,255,${item.sheenStop0.toFixed(3)})`);
        grad.addColorStop(0.52, `rgba(255,255,255,${item.sheenStop1.toFixed(3)})`);
        grad.addColorStop(1, `rgba(235,230,220,${item.sheenStop2.toFixed(3)})`);
        c2d.fillStyle = grad;
        c2d.fill(art.cutout);
      }
      if (item.shadowStroke || item.highlightStroke) {
        c2d.save();
        c2d.clip(art.cutout);
        c2d.lineWidth = 5.5;
        c2d.lineJoin = 'round';
        const bevel = 3.0;
        if (item.shadowStroke) {
          c2d.save();
          c2d.translate(item.dx * bevel, item.dy * bevel);
          c2d.strokeStyle = item.shadowStroke;
          c2d.stroke(art.cutout);
          c2d.restore();
        }
        if (item.highlightStroke) {
          c2d.save();
          c2d.translate(-item.dx * bevel, -item.dy * bevel);
          c2d.strokeStyle = item.highlightStroke;
          c2d.stroke(art.cutout);
          c2d.restore();
        }
        c2d.restore();
      }
      if (item.edgeStroke) {
        c2d.lineWidth = 2.2;
        c2d.lineJoin = 'round';
        c2d.strokeStyle = item.edgeStroke;
        c2d.stroke(art.cutout);
      }
    }

    if (art.svg) {
      c2d.save();
      c2d.transform(art.svg.sx, 0, 0, art.svg.sy, art.svg.tx, art.svg.ty);
      for (let s = 0; s < art.svg.shapes.length; s++) {
        const shape = art.svg.shapes[s];
        if (shape.fill) {
          c2d.fillStyle = shape.fill === 'currentColor' ? item.color : shape.fill;
          c2d.fill(shape.path, shape.fillRule);
        }
        if (shape.stroke) {
          c2d.strokeStyle = shape.stroke === 'currentColor' ? item.color : shape.stroke;
          c2d.lineWidth = shape.lineWidth;
          c2d.lineCap = shape.lineCap;
          c2d.lineJoin = shape.lineJoin;
          c2d.stroke(shape.path);
        }
      }
      c2d.restore();
    } else if ('text' in item.decal) {
      c2d.fillStyle = item.color;
      c2d.textAlign = 'center';
      c2d.textBaseline = 'middle';
      const fontSize = item.decal.size * DECAL_SCALE;
      c2d.font = item.decal.style === 'wordmark'
        ? `900 ${fontSize}px "Arial Black", "Helvetica Neue", Arial, sans-serif`
        : `700 ${fontSize}px "Snell Roundhand", "Segoe Script", "Brush Script MT", cursive`;
      c2d.fillText(item.decal.text, 0, 0);
    }

    c2d.restore();
  }

  // Crisp perspective-accurate cyan rim on every sticker belonging to the focused face
  // (or every visible front sticker when `focusedKey === '*'` in Whole-cube mode).
  const focusAll = focusedKey === '*';
  if (focusAll || focusedDraw) {
    const strokeW = Math.max(1.8, 1.8 * ((scaleX + scaleY) * 0.5));
    for (let i = 0; i < draws.length; i++) {
      const d = draws[i];
      if (d.poly.length < 6 || d.isBack || (!focusAll && !isSameStickerFace(d, focusedDraw!))) continue;
      c2d.save();
      c2d.setTransform(1, 0, 0, 1, 0, 0);
      for (let k = occluders.length - 1; k >= 0; k--) {
        const occ = occluders[k];
        if (occ.orderIndex <= d.orderIndex) break;
        if (occ.maxX < d.minX || occ.minX > d.maxX || occ.maxY < d.minY || occ.minY > d.maxY) continue;
        if (occ.poly.length >= 6) clipOutOcc(k, false);
      }
      c2d.beginPath();
      c2d.moveTo((d.poly[0] + ox) * scaleX, (d.poly[1] + oy) * scaleY);
      for (let j = 2; j < d.poly.length; j += 2) {
        c2d.lineTo((d.poly[j] + ox) * scaleX, (d.poly[j + 1] + oy) * scaleY);
      }
      c2d.closePath();
      c2d.clip();
      c2d.strokeStyle = 'rgba(56, 189, 248, 0.88)';
      c2d.lineWidth = strokeW * 2;
      c2d.lineJoin = 'round';
      c2d.stroke();
      c2d.restore();
    }
  }

  return activeDraw;
}

// 3x2 whole-cube wrap for plain 2D shaders (`mapping === 'cube'` without `iCubeFace*`):
// Row 0: [Back (3), Up (5), Down (4)]
// Row 1: [Left (1), Front (2), Right (0)]
// Connects Left <-> Front <-> Right and Up <-> Front 1:1 seamlessly across shared edges.
export const WHOLE_CUBE_WRAP_TILE: readonly (readonly [col: number, row: number])[] = [
  [2, 1], // 0: Right
  [0, 1], // 1: Left
  [1, 1], // 2: Front
  [0, 0], // 3: Back
  [2, 0], // 4: Down
  [1, 0], // 5: Up
];

/** Build a `StickerBlitFn` for drawing a WebGL2 shader canvas (per-face, 3x2 / dynamic 3D atlas, or 3x2 2D whole-cube wrap) in `[0..240, 0..240]` space. */
export function makeShaderBitmapBlit(
  shaderCanvas: HTMLCanvasElement,
  aspect: ShaderStickerAspect,
  faceAtlas = false,
  tileW = shaderCanvas.width,
  tileH = shaderCanvas.height,
  mapping: ShaderStickerMapping = 'face',
  atlasCols = 3,
  slotByDraw?: ReadonlyMap<string, number> | null,
): StickerBlitFn {
  const wrap2dCube = !faceAtlas && mapping === 'cube';
  const atlasPad = faceAtlas
    ? Math.min(SHADER_FACE_ATLAS_PAD, Math.floor(Math.min(tileW, tileH) * 0.1))
    : 0;
  const srcW = faceAtlas ? Math.max(1, tileW - atlasPad * 2) : (wrap2dCube ? shaderCanvas.width / 3 : shaderCanvas.width);
  const srcH = faceAtlas ? Math.max(1, tileH - atlasPad * 2) : (wrap2dCube ? shaderCanvas.height / 2 : shaderCanvas.height);
  const rect = computeShaderBlitRect(srcW, srcH, wrap2dCube ? 'stretch' : aspect, STICKER_TEX_SIZE);
  const letterboxed = !wrap2dCube && aspect === 'contain' && (rect.x > 0.5 || rect.y > 0.5);
  const padU = atlasPad > 0 ? (rect.w * atlasPad) / srcW : 0;
  const padV = atlasPad > 0 ? (rect.h * atlasPad) / srcH : 0;
  const edgeBleed = 8;
  const drawEdgeBleed = (
    c2d: CanvasRenderingContext2D,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void => {
    const bw = Math.min(1, sw);
    const bh = Math.min(1, sh);
    // Clamp-extend 1px border strips outward so minor perspective UV overshoot never exposes a gap.
    c2d.drawImage(shaderCanvas, sx, sy, bw, sh, dx - edgeBleed, dy - edgeBleed, edgeBleed + 0.5, dh + edgeBleed * 2);
    c2d.drawImage(shaderCanvas, sx + sw - bw, sy, bw, sh, dx + dw - 0.5, dy - edgeBleed, edgeBleed + 0.5, dh + edgeBleed * 2);
    c2d.drawImage(shaderCanvas, sx, sy, sw, bh, dx, dy - edgeBleed, dw, edgeBleed + 0.5);
    c2d.drawImage(shaderCanvas, sx, sy + sh - bh, sw, bh, dx, dy + dh - 0.5, dw, edgeBleed + 0.5);
  };
  const cols = Math.max(1, atlasCols);
  return (c2d, a, b, c, d, e, f, ox, oy, scaleX, scaleY, shell, pieceIndex, faceIndex, isWall) => {
    c2d.imageSmoothingEnabled = true;
    c2d.imageSmoothingQuality = isWall ? 'low' : 'high';
    c2d.setTransform(
      a * scaleX,
      b * scaleY,
      c * scaleX,
      d * scaleY,
      (e + ox) * scaleX,
      (f + oy) * scaleY,
    );
    if (letterboxed) {
      c2d.fillStyle = '#16181f';
      c2d.fillRect(-edgeBleed, -edgeBleed, STICKER_TEX_SIZE + edgeBleed * 2, STICKER_TEX_SIZE + edgeBleed * 2);
    }
    const s = shell >= 0 && shell < 6 ? shell : 2;
    if (faceAtlas) {
      const slot = slotByDraw?.get(`${pieceIndex}:${faceIndex}`) ?? s;
      const col = slot % cols;
      const row = Math.floor(slot / cols);
      c2d.drawImage(
        shaderCanvas,
        col * tileW,
        row * tileH,
        tileW,
        tileH,
        rect.x - padU,
        rect.y - padV,
        rect.w + padU * 2,
        rect.h + padV * 2,
      );
    } else if (wrap2dCube) {
      const [col, row] = WHOLE_CUBE_WRAP_TILE[s];
      const sx = col * srcW;
      const sy = row * srcH;
      drawEdgeBleed(c2d, sx, sy, srcW, srcH, 0, 0, STICKER_TEX_SIZE, STICKER_TEX_SIZE);
      c2d.drawImage(shaderCanvas, sx, sy, srcW, srcH, 0, 0, STICKER_TEX_SIZE, STICKER_TEX_SIZE);
    } else {
      if (!letterboxed) {
        drawEdgeBleed(c2d, 0, 0, shaderCanvas.width, shaderCanvas.height, rect.x, rect.y, rect.w, rect.h);
      }
      c2d.drawImage(shaderCanvas, rect.x, rect.y, rect.w, rect.h);
    }
  };
}

export interface PreparedVideoBlitAtlas {
  readonly canvas: HTMLCanvasElement;
  readonly mapping: ShaderStickerMapping;
  /** Clamped edge-bleed margin baked into each side, expressed in `[0..240]` sticker units. */
  readonly bleedU: number;
  readonly bleedV: number;
  /** For `mapping === 'cube'`: full padded tile slot dimensions and inner sample rect. */
  readonly slotW: number;
  readonly slotH: number;
  readonly guard: number;
  readonly sampleW: number;
  readonly sampleH: number;
}

/**
 * Build a `StickerBlitFn` for drawing a live `<video>` stream (e.g. `getDisplayMedia`
 * tab capture) or frozen video frame `<canvas>` in `[0..240, 0..240]` sticker space.
 * When `prepared` is provided (pre-staged & pre-bled offscreen GPU canvas updated at
 * most once per video frame), every sticker and folded wall renders in a single fast
 * `drawImage` call with zero per-sticker `<video>` YUV imports or edge-bleed loops.
 */
export function makeVideoBitmapBlit(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  aspect: ShaderStickerAspect,
  mapping: ShaderStickerMapping = 'face',
  prepared?: PreparedVideoBlitAtlas | null,
): StickerBlitFn {
  if (prepared && prepared.canvas.width > 0 && prepared.canvas.height > 0) {
    const { canvas, bleedU, bleedV, slotW, slotH, guard, sampleW, sampleH } = prepared;
    const dx = -bleedU;
    const dy = -bleedV;
    const dw = STICKER_TEX_SIZE + bleedU * 2;
    const dh = STICKER_TEX_SIZE + bleedV * 2;
    if (prepared.mapping === 'cube') {
      return (c2d, a, b, c, d, e, f, ox, oy, scaleX, scaleY, shell, _p, _f, isWall) => {
        c2d.imageSmoothingEnabled = true;
        c2d.imageSmoothingQuality = isWall ? 'low' : 'high';
        c2d.setTransform(
          a * scaleX,
          b * scaleY,
          c * scaleX,
          d * scaleY,
          (e + ox) * scaleX,
          (f + oy) * scaleY,
        );
        const s = shell >= 0 && shell < 6 ? shell : 2;
        const [col, row] = WHOLE_CUBE_WRAP_TILE[s];
        c2d.drawImage(
          canvas,
          col * slotW + guard,
          row * slotH + guard,
          sampleW,
          sampleH,
          dx,
          dy,
          dw,
          dh,
        );
      };
    }
    return (c2d, a, b, c, d, e, f, ox, oy, scaleX, scaleY, _s, _p, _f, isWall) => {
      c2d.imageSmoothingEnabled = true;
      c2d.imageSmoothingQuality = isWall ? 'low' : 'high';
      c2d.setTransform(
        a * scaleX,
        b * scaleY,
        c * scaleX,
        d * scaleY,
        (e + ox) * scaleX,
        (f + oy) * scaleY,
      );
      c2d.drawImage(canvas, dx, dy, dw, dh);
    };
  }

  const safeW = Math.max(1, srcW);
  const safeH = Math.max(1, srcH);
  const wrap2dCube = mapping === 'cube';
  const cellW = safeW / 3;
  const cellH = safeH / 2;
  const rect = computeShaderBlitRect(safeW, safeH, wrap2dCube ? 'stretch' : aspect, STICKER_TEX_SIZE);
  const letterboxed = !wrap2dCube && aspect === 'contain' && (rect.x > 0.5 || rect.y > 0.5);
  const edgeBleed = 8;

  const drawEdgeBleed = (
    c2d: CanvasRenderingContext2D,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void => {
    const bw = Math.min(1, sw);
    const bh = Math.min(1, sh);
    c2d.drawImage(source, sx, sy, bw, sh, dx - edgeBleed, dy - edgeBleed, edgeBleed + 0.5, dh + edgeBleed * 2);
    c2d.drawImage(source, sx + sw - bw, sy, bw, sh, dx + dw - 0.5, dy - edgeBleed, edgeBleed + 0.5, dh + edgeBleed * 2);
    c2d.drawImage(source, sx, sy, sw, bh, dx, dy - edgeBleed, dw, edgeBleed + 0.5);
    c2d.drawImage(source, sx, sy + sh - bh, sw, bh, dx, dy + dh - 0.5, dw, edgeBleed + 0.5);
  };

  return (c2d, a, b, c, d, e, f, ox, oy, scaleX, scaleY, shell, _p, _f, isWall) => {
    c2d.imageSmoothingEnabled = true;
    c2d.imageSmoothingQuality = isWall ? 'low' : 'high';
    c2d.setTransform(
      a * scaleX,
      b * scaleY,
      c * scaleX,
      d * scaleY,
      (e + ox) * scaleX,
      (f + oy) * scaleY,
    );
    if (letterboxed) {
      c2d.fillStyle = '#16181f';
      c2d.fillRect(-edgeBleed, -edgeBleed, STICKER_TEX_SIZE + edgeBleed * 2, STICKER_TEX_SIZE + edgeBleed * 2);
    }
    if (wrap2dCube) {
      const s = shell >= 0 && shell < 6 ? shell : 2;
      const [col, row] = WHOLE_CUBE_WRAP_TILE[s];
      const sx = Math.max(0, Math.min(safeW - 1, col * cellW));
      const sy = Math.max(0, Math.min(safeH - 1, row * cellH));
      const sw = Math.max(1, Math.min(safeW - sx, cellW));
      const sh = Math.max(1, Math.min(safeH - sy, cellH));
      drawEdgeBleed(c2d, sx, sy, sw, sh, 0, 0, STICKER_TEX_SIZE, STICKER_TEX_SIZE);
      c2d.drawImage(source, sx, sy, sw, sh, 0, 0, STICKER_TEX_SIZE, STICKER_TEX_SIZE);
    } else {
      if (!letterboxed) {
        drawEdgeBleed(c2d, 0, 0, safeW, safeH, rect.x, rect.y, rect.w, rect.h);
      }
      c2d.drawImage(source, 0, 0, safeW, safeH, rect.x, rect.y, rect.w, rect.h);
    }
  };
}
