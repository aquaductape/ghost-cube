// Unified circular colour dot with border-box checkerboard backing and optional
// live CSS/SVG/inset pattern preview.

import { createEffect } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { getCssToSvg, isHtmlMarkup, loadCssToSvg } from '../textures/css-svg-loader';
import type { ImageSize } from '../textures/css-svg-loader';
import { isShaderMarkup } from '../textures/shader-sticker';
import { STICKER_TEX_SIZE } from '../renderer';
import { getStickerInset, loadStickerInset } from '../textures/sticker-inset-loader';
import type { Edge2d, LinearGradientSpec, StickerInsetModule } from '../textures/sticker-inset-loader';

const SVG_NS = 'http://www.w3.org/2000/svg';
let dotSquareEdges: readonly Edge2d[] | null = null;

function renderPatternDotSvg(
  cssPattern: string,
  idPrefix: string,
  imageSizes?: Readonly<Record<string, ImageSize>>,
): { svg: SVGSVGElement; opaque: boolean } | null {
  const compile = getCssToSvg();
  if (!compile) {
    void loadCssToSvg();
    return null;
  }
  const res = compile(cssPattern, {
    width: STICKER_TEX_SIZE,
    height: STICKER_TEX_SIZE,
    idPrefix,
    imageSizes,
    quality: 'preview',
  });
  const doc = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.querySelector('parsererror')) return null;
  const imported = document.importNode(root, true) as unknown as SVGSVGElement;
  imported.className.baseVal = 'dot-svg absolute inset-0 w-full h-full block pointer-events-none';
  imported.setAttribute('aria-hidden', 'true');
  imported.removeAttribute('width');
  imported.removeAttribute('height');
  return { svg: imported, opaque: res.opaque };
}

function renderInsetDotSvg(
  spec: LinearGradientSpec,
  backingHex: string,
  insetMod: StickerInsetModule,
  idPrefix: string,
): SVGSVGElement {
  dotSquareEdges ??= insetMod.edgesFromPoly2d([[-1, -1], [1, -1], [1, 1], [-1, 1]]);
  const icon = document.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('viewBox', '-1 -1 2 2');
  icon.setAttribute('aria-hidden', 'true');
  icon.className.baseVal = 'dot-svg absolute inset-0 w-full h-full block pointer-events-none';
  const defs = document.createElementNS(SVG_NS, 'defs');
  icon.append(defs);
  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('x', '-1');
  bg.setAttribute('y', '-1');
  bg.setAttribute('width', '2');
  bg.setAttribute('height', '2');
  bg.setAttribute('fill', backingHex);
  icon.append(bg);
  const art = insetMod.buildInsetArtFromEdges(dotSquareEdges, 0.2, 1, spec, {
    scale: 1,
    pxToUnits: 1 / 48,
    bleed: 0.04,
    idPrefix: `${idPrefix}-ig`,
  });
  insetMod.appendInsetArtDom(defs, icon, art);
  return icon;
}

export interface ColorDotProps {
  id?: string;
  color: string;
  cssPattern?: string | null;
  inset?: boolean;
  backingColor?: string;
  isPlastic?: boolean;
  idPrefix?: string;
  imageSizes?: Readonly<Record<string, ImageSize>>;
  revision?: number;
  class?: string;
}

export const ColorDot: VoidComponent<ColorDotProps> = (props) => {
  let hostEl: HTMLSpanElement | undefined;

  createEffect(
    () => ({
      color: props.color,
      cssPattern: props.cssPattern ?? null,
      inset: Boolean(props.inset),
      backing: props.backingColor ?? '#16181f',
      isPlastic: Boolean(props.isPlastic),
      idPrefix: props.idPrefix ?? 'dot',
      imageSizes: props.imageSizes,
      rev: props.revision ?? 0,
    }),
    ({ color, cssPattern, inset, backing, isPlastic, idPrefix, imageSizes }) => {
      const el = hostEl;
      if (!el) return;
      el.style.setProperty('--dot-bg', color);
      el.querySelector('.dot-svg')?.remove();
      if (!cssPattern || isHtmlMarkup(cssPattern) || isShaderMarkup(cssPattern)) return;
      if (inset) {
        const insetMod = getStickerInset();
        if (!insetMod) {
          void loadStickerInset();
          return;
        }
        const spec = insetMod.parseLinearGradientSpec(cssPattern);
        if (spec) {
          el.prepend(renderInsetDotSvg(spec, backing, insetMod, idPrefix));
          return;
        }
      }
      const rendered = renderPatternDotSvg(cssPattern, idPrefix, imageSizes);
      if (rendered) {
        if (!rendered.opaque && !isPlastic) el.style.setProperty('--dot-bg', 'transparent');
        el.prepend(rendered.svg);
      }
    },
  );

  return (
    <span
      id={props.id}
      ref={(el) => { hostEl = el; }}
      aria-hidden="true"
      class={[
        'pick-dot relative block w-[18px] h-[18px] rounded-full border border-[var(--dot-rim)] shadow-[inset_0_1px_2px_rgb(255_255_255/0.25)] overflow-hidden flex-none',
        props.class,
      ]}
      style={{
        'background-image':
          'linear-gradient(var(--dot-bg, transparent), var(--dot-bg, transparent)), repeating-conic-gradient(var(--chk-a) 0 25%, var(--chk-b) 0 50%)',
        'background-size': '100% 100%, 8px 8px',
        'background-origin': 'border-box',
        'background-clip': 'border-box',
        'background-repeat': 'no-repeat, repeat',
      }}
    />
  );
};
