// The site icon: the cube's front face seen square-on, without its printed
// marks, drawn from the puzzle's own geometry in whichever finish is showing.
//
// assets/favicon.svg is this same drawing saved once for the default finish,
// so there is an icon before any script has run.

import type { Vec2 } from '../math';
import type { Puzzle } from '../puzzles/puzzle';
import { chromaForLightness, hexAlpha, hexToOklch, oklchToHex, stripHexAlpha } from './color';
import { getCssToSvg, isHtmlMarkup, loadCssToSvg } from './css-svg-loader';
import type { ImageSize } from './css-svg-loader';
import { DEFAULT_CUSTOM_THEME, STICKER_TEX_SIZE } from '../renderer';
import type { CustomTheme, ThemeName } from '../renderer';
import { isShaderMarkup } from './shader-sticker';
import { getStickerInset, loadStickerInset } from './sticker-inset-loader';

const FRONT = 2;   // the shell's +Y face, which the default view shows as the front

// Each built-in finish at icon size: the colour of the shapes, and of what lies between them.
const LOOKS: Record<Exclude<ThemeName, 'custom'>, { shapes: string; between: string }> = {
  white: { shapes: '#ecebe6', between: '#16181d' },
  black: { shapes: '#1b1d22', between: '#f3f2ee' },
  silver: { shapes: 'url(#shine)', between: '#14161b' },
};

// Chrome plating at icon size: a crisp studio metallic sweep across the whole
// face, framed by black outlines and seams so every shape reads at 16px.
const SHINE = '<defs><linearGradient id="shine" gradientUnits="userSpaceOnUse" x1="-1.5" y1="-1.5" x2="1.5" y2="1.5">'
  + '<stop offset="0" stop-color="#ffffff"/>'
  + '<stop offset=".24" stop-color="#dfe3ea"/>'
  + '<stop offset=".48" stop-color="#8b919d"/>'
  + '<stop offset=".58" stop-color="#6d737e"/>'
  + '<stop offset=".75" stop-color="#eee8df"/>'
  + '<stop offset="1" stop-color="#b4aba0"/>'
  + '</linearGradient></defs>';

function tintedShine(hex: string): string {
  const s = hexToOklch(hex);
  const at = (l: number, cScale = 1) => oklchToHex(l, chromaForLightness(s, l, cScale), s.h);
  return '<defs><linearGradient id="shine" gradientUnits="userSpaceOnUse" x1="-1.5" y1="-1.5" x2="1.5" y2="1.5">'
    + `<stop offset="0" stop-color="${at(Math.min(0.985, s.l + (1 - s.l) * 0.75), 0.35)}"/>`
    + `<stop offset=".24" stop-color="${at(Math.min(0.94, s.l + (1 - s.l) * 0.28), 0.9)}"/>`
    + `<stop offset=".48" stop-color="${at(Math.max(0.22, s.l * 0.72), 0.95)}"/>`
    + `<stop offset=".58" stop-color="${at(Math.max(0.15, s.l * 0.54), 0.95)}"/>`
    + `<stop offset=".75" stop-color="${at(Math.min(0.95, s.l + (1 - s.l) * 0.24), 0.88)}"/>`
    + `<stop offset="1" stop-color="${at(Math.max(0.26, s.l * 0.82), 0.95)}"/>`
    + '</linearGradient></defs>';
}

function svgFillAttrs(color: string): string {
  if (!color.startsWith('#')) return `fill="${color}"`;
  const a = hexAlpha(color);
  if (a >= 0.996) return `fill="${stripHexAlpha(color)}"`;
  return `fill="${stripHexAlpha(color)}" fill-opacity="${a.toFixed(3)}"`;
}

export function faviconSvg(
  puzzle: Puzzle,
  theme: ThemeName,
  custom: CustomTheme = DEFAULT_CUSTOM_THEME,
  imageSizes?: Readonly<Record<string, ImageSize>>,
): string {
  const plated = theme === 'silver' || (theme === 'custom' && custom.metallic);
  const rawStickerCss = theme === 'custom' && !custom.metallic ? (custom.stickerCss?.trim() || null) : null;
  const cssPattern = rawStickerCss && !isHtmlMarkup(rawStickerCss) && !isShaderMarkup(rawStickerCss) ? rawStickerCss : null;
  const wantInset = theme === 'custom' && !custom.metallic && Boolean(custom.stickerInset) && Boolean(cssPattern);
  const insetMod = wantInset ? getStickerInset() : null;
  const awaitingInset = wantInset && !insetMod;
  if (awaitingInset) void loadStickerInset();
  const insetSpec = insetMod && cssPattern ? insetMod.parseLinearGradientSpec(cssPattern) : null;
  const plasticCssPattern = theme === 'custom' && !custom.metallic ? (custom.plasticCss?.trim() || null) : null;
  const { shapes, between } = theme === 'custom'
    ? (custom.metallic ? { shapes: 'url(#shine)', between: '#14161b' } : { shapes: custom.stickers, between: custom.plastic })
    : LOOKS[theme];
  const tiles = puzzle.pieces.flatMap((piece) => {
    return piece.faces.filter((face) => face.shell === FRONT).flatMap((face) => {
      // At favicon scale, sticker outlines keep the black seams crisp and legible.
      const outline = face.sticker?.top ?? face.bevelled.top;
      if (!outline) return [];
      // Looking straight at the face, x runs right and z runs down the page.
      const points = outline.map((v) => puzzle.toShellPoint(piece, v)).map(([x, , z]) => `${x.toFixed(3)},${z.toFixed(3)}`);
      const sharp2d: Vec2[] = (face.sticker?.sharp ?? outline).map((v) => {
        const [x, , z] = puzzle.toShellPoint(piece, v);
        return [x, z];
      });
      return [{ poly: `<polygon points="${points.join(' ')}"/>`, sharp2d, cornerRadius: face.sticker?.cornerRadius ?? 0 }];
    });
  });
  const polygons = tiles.map((t) => t.poly);

  if (cssPattern || plasticCssPattern) {
    const compileCss = getCssToSvg();
    const scale = (3 / STICKER_TEX_SIZE).toFixed(6);
    const defsParts: string[] = [];
    let bodyLayer = '';
    let stickerLayer = '';
    let baseStickers = `<g ${svgFillAttrs(shapes)}>${polygons.join('')}</g>`;
    const pFrontRot = (custom.plasticFaceRot?.[2] ?? 0) % 4;
    const sFrontRot = (custom.stickerFaceRot?.[2] ?? 0) % 4;
    if (plasticCssPattern) {
      if (compileCss) {
        const pRes = compileCss(plasticCssPattern, {
          width: STICKER_TEX_SIZE,
          height: STICKER_TEX_SIZE,
          idPrefix: 'fav-b',
          imageSizes,
          quality: 'preview',
        });
        defsParts.push('<clipPath id="fav-body"><rect x="-1.6" y="-1.6" width="3.2" height="3.2" rx=".22"/></clipPath>');
        defsParts.push(pRes.defs.replace(/^ {2}<\/?defs>$/gm, ''));
        const pRotAttr = pFrontRot ? `rotate(${pFrontRot * 90}) ` : '';
        bodyLayer = `<g clip-path="url(#fav-body)"><g transform="${pRotAttr}translate(-1.5 -1.5) scale(${scale})">${pRes.body}</g></g>`;
      } else {
        void loadCssToSvg();
      }
    }
    if (insetSpec && insetMod) {
      defsParts.push(`<clipPath id="fav-stickers">${polygons.join('')}</clipPath>`);
      const paths: string[] = [];
      tiles.forEach((tile, tileIdx) => {
        const edges = insetMod.edgesFromPoly2d(tile.sharp2d);
        const maxInset = insetMod.maxInsetDepth(edges, 1.5);
        if (maxInset < 1e-4) return;
        const art = insetMod.buildInsetArtFromEdges(edges, tile.cornerRadius, maxInset, insetSpec, {
          scale: 1,
          bleed: 0.01,
          idPrefix: `fav-ig-${tileIdx}`,
        });
        const rendered = insetMod.formatInsetArtSvg(art);
        if (rendered.defs) defsParts.push(rendered.defs);
        if (rendered.paths) paths.push(rendered.paths);
      });
      baseStickers = '';
      stickerLayer = `<g clip-path="url(#fav-stickers)">${paths.join('')}</g>`;
    } else if (cssPattern && !awaitingInset) {
      if (compileCss) {
        const sRes = compileCss(cssPattern, {
          width: STICKER_TEX_SIZE,
          height: STICKER_TEX_SIZE,
          idPrefix: 'fav-s',
          imageSizes,
          quality: 'preview',
        });
        if (!sRes.opaque) baseStickers = '';
        defsParts.push(`<clipPath id="fav-stickers">${polygons.join('')}</clipPath>`);
        defsParts.push(sRes.defs.replace(/^ {2}<\/?defs>$/gm, ''));
        const sRotAttr = sFrontRot ? `rotate(${sFrontRot * 90}) ` : '';
        stickerLayer = `<g clip-path="url(#fav-stickers)"><g transform="${sRotAttr}translate(-1.5 -1.5) scale(${scale})">${sRes.body}</g></g>`;
      } else {
        void loadCssToSvg();
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1.6 -1.6 3.2 3.2">'
      + `<defs>${defsParts.join('')}</defs>`
      + `<rect x="-1.6" y="-1.6" width="3.2" height="3.2" rx=".22" ${svgFillAttrs(between)}/>`
      + bodyLayer
      + baseStickers
      + stickerLayer
      + '</svg>';
  }

  const defs = theme === 'silver' ? SHINE : plated ? tintedShine(custom.stickers) : '';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1.6 -1.6 3.2 3.2">'
    + defs
    + `<rect x="-1.6" y="-1.6" width="3.2" height="3.2" rx=".22" ${svgFillAttrs(between)}/>`
    + `<g ${svgFillAttrs(shapes)}>${polygons.join('')}</g></svg>`;
}

const DEFAULT_FAVICON_HREF = (
  typeof document !== 'undefined'
    ? document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.getAttribute('href')
    : null
) || 'assets/favicon.svg';

function ensureFaviconLink(): HTMLLinkElement {
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.append(link);
  }
  return link;
}

// Point the page's icon at the drawing for this finish.
export function setFavicon(
  puzzle: Puzzle,
  theme: ThemeName,
  custom?: CustomTheme,
  imageSizes?: Readonly<Record<string, ImageSize>>,
): void {
  const link = ensureFaviconLink();
  link.type = 'image/svg+xml';
  link.href = `data:image/svg+xml,${encodeURIComponent(faviconSvg(puzzle, theme, custom, imageSizes))}`;
}

// Restore the page's original static icon (`assets/favicon.svg`).
export function resetFavicon(): void {
  const link = ensureFaviconLink();
  link.type = 'image/svg+xml';
  link.href = DEFAULT_FAVICON_HREF;
}
