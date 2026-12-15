// Lazy-loaded native SolidJS 2.0 Kociemba 6-face net alignment popover.
// Renders the Ghost Cube's solved form unfolded into the isometric Kociemba net
// (L, F, D, U, R, B) with live CSS/SVG pattern previews, Auto seam alignment,
// and tap/Enter-to-rotate per face.

import { Show, createEffect, createMemo, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { hexAlpha, stripHexAlpha } from '../../textures/color';
import { getCssToSvg, isHtmlMarkup, loadCssToSvg } from '../../textures/css-svg-loader';
import type { ImageSize } from '../../textures/css-svg-loader';
import { parseHtmlStickerSettings } from '../../textures/html-sticker-meta';
import {
  SHADER_FACE_ATLAS_PAD,
  computeShaderBlitRect,
  isShaderMarkup,
  parseShaderStickerSettings,
} from '../../textures/shader-sticker';
import { WHOLE_CUBE_WRAP_TILE } from '../../textures/sticker-overlay-blit';
import { dot } from '../../math';
import type { Vec2, Vec3 } from '../../math';
import type { Puzzle } from '../../puzzles/puzzle';
import { SHELL_UV_UPRIGHT, STICKER_TEX_SIZE, normalizeFaceRot } from '../../renderer';
import type { CustomTheme } from '../../renderer';
import { AppContext } from '../../state/app-context';
import type { SurfaceTarget } from '../../state/theme-store';
import { Popover } from '../../ui/Popover';
import { ariaBool } from '../../ui/styles';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Kociemba net layout parameters in viewBox coordinates.
const S = 88;
const KX = 56;
const KY = 54;
const PAD = 8;
const X0 = PAD;
const Y0 = PAD + KY;
const VB_W = X0 + 3 * S + KX + PAD;
const VB_H = Y0 + 2 * S + PAD;

interface KociembaFaceSpec {
  readonly shell: number;
  readonly code: string;
  readonly name: string;
  readonly ka: number;
  readonly kb: number;
  readonly kc: number;
  readonly kd: number;
  readonly ke: number;
  readonly kf: number;
  readonly mirrorX: boolean;
  readonly mirrorY: boolean;
}

const KOCIEMBA_FACES: readonly KociembaFaceSpec[] = [
  { shell: 3, code: 'B', name: 'Back',  ka: S,  kb: 0,   kc: 0,   kd: S,  ke: X0 + 2 * S + KX, kf: Y0 - KY, mirrorX: false, mirrorY: false },
  { shell: 1, code: 'L', name: 'Left',  ka: S,  kb: 0,   kc: 0,   kd: S,  ke: X0,              kf: Y0,      mirrorX: true,  mirrorY: false },
  { shell: 4, code: 'D', name: 'Down',  ka: S,  kb: 0,   kc: 0,   kd: S,  ke: X0 + S,          kf: Y0 + S,  mirrorX: false, mirrorY: true  },
  { shell: 5, code: 'U', name: 'Up',    ka: S,  kb: 0,   kc: -KX, kd: KY, ke: X0 + S + KX,     kf: Y0 - KY, mirrorX: false, mirrorY: true  },
  { shell: 0, code: 'R', name: 'Right', ka: KX, kb: -KY, kc: 0,   kd: S,  ke: X0 + 2 * S,      kf: Y0,      mirrorX: true,  mirrorY: false },
  { shell: 2, code: 'F', name: 'Front', ka: S,  kb: 0,   kc: 0,   kd: S,  ke: X0 + S,          kf: Y0,      mirrorX: false, mirrorY: false },
];

interface FaceFitBounds {
  readonly cx: number;
  readonly cy: number;
  readonly sx: number;
  readonly sy: number;
}

interface FaceGeometry {
  readonly shell: number;
  readonly border: string;
  readonly center: Vec2;
  readonly plates: readonly string[];
  readonly stickers: readonly string[];
  readonly stickerPolys: readonly (readonly Vec2[])[];
  readonly bodyFit: FaceFitBounds;
  readonly stickerFit: FaceFitBounds;
}

const GEOM_CACHE = new WeakMap<Puzzle, readonly FaceGeometry[]>();
let renderSeq = 0;

function mapPoint(spec: KociembaFaceSpec, u: number, v: number): Vec2 {
  return [
    spec.ka * u + spec.kc * v + spec.ke,
    spec.kb * u + spec.kd * v + spec.kf,
  ];
}

function formatPoints(pts: readonly Vec2[]): string {
  return pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
}

function projectPolyPts(
  verts: readonly Vec3[],
  puzzle: Puzzle,
  piece: Puzzle['pieces'][number],
  uv: { across: Vec3; down: Vec3 },
  spec: KociembaFaceSpec,
): Vec2[] {
  const halfU = Math.abs(dot(uv.across, puzzle.shellHalf));
  const halfV = Math.abs(dot(uv.down, puzzle.shellHalf));
  return verts.map((v) => {
    const p = puzzle.toShellPoint(piece, v);
    const u = (dot(p, uv.across) + halfU) / (halfU * 2);
    const w = (dot(p, uv.down) + halfV) / (halfV * 2);
    return mapPoint(spec, u, w);
  });
}

function getKociembaGeometry(puzzle: Puzzle): readonly FaceGeometry[] {
  const cached = GEOM_CACHE.get(puzzle);
  if (cached) return cached;

  const platesByShell: string[][] = Array.from({ length: 6 }, () => []);
  const stickersByShell: string[][] = Array.from({ length: 6 }, () => []);
  const stickerPolysByShell: Vec2[][][] = Array.from({ length: 6 }, () => []);
  const minU = new Float64Array(6).fill(Infinity);
  const maxU = new Float64Array(6).fill(-Infinity);
  const minW = new Float64Array(6).fill(Infinity);
  const maxW = new Float64Array(6).fill(-Infinity);
  const minUc = new Float64Array(6).fill(Infinity);
  const maxUc = new Float64Array(6).fill(-Infinity);
  const minWc = new Float64Array(6).fill(Infinity);
  const maxWc = new Float64Array(6).fill(-Infinity);
  const specByShell = new Map(KOCIEMBA_FACES.map((f) => [f.shell, f]));

  for (const piece of puzzle.pieces) {
    for (const face of piece.faces) {
      if (face.shell < 0) continue;
      const spec = specByShell.get(face.shell);
      if (!spec) continue;
      const s = face.shell;
      const uv = SHELL_UV_UPRIGHT[s];
      if (face.plate) {
        platesByShell[s].push(formatPoints(projectPolyPts(face.plate.top, puzzle, piece, uv, spec)));
      }
      if (face.sticker) {
        const halfU = Math.abs(dot(uv.across, puzzle.shellHalf));
        const halfV = Math.abs(dot(uv.down, puzzle.shellHalf));
        const pts: Vec2[] = face.sticker.top.map((v) => {
          const p = puzzle.toShellPoint(piece, v);
          const uc = dot(p, uv.across);
          const wc = dot(p, uv.down);
          const u = (uc + halfU) / (halfU * 2);
          const w = (wc + halfV) / (halfV * 2);
          if (u < minU[s]) minU[s] = u;
          if (u > maxU[s]) maxU[s] = u;
          if (w < minW[s]) minW[s] = w;
          if (w > maxW[s]) maxW[s] = w;
          if (uc < minUc[s]) minUc[s] = uc;
          if (uc > maxUc[s]) maxUc[s] = uc;
          if (wc < minWc[s]) minWc[s] = wc;
          if (wc > maxWc[s]) maxWc[s] = wc;
          return mapPoint(spec, u, w);
        });
        stickersByShell[s].push(formatPoints(pts));
        stickerPolysByShell[s].push(pts);
      }
    }
  }

  const geoms = KOCIEMBA_FACES.map((spec): FaceGeometry => {
    const s = spec.shell;
    const uv = SHELL_UV_UPRIGHT[s];
    const halfU = Math.abs(dot(uv.across, puzzle.shellHalf));
    const halfV = Math.abs(dot(uv.down, puzzle.shellHalf));
    const faceSpan = Math.max(halfU, halfV) * 2;
    const bodyFit: FaceFitBounds = {
      cx: 0.5,
      cy: 0.5,
      sx: faceSpan / (halfU * 2),
      sy: faceSpan / (halfV * 2),
    };
    const hasStickerBounds = minU[s] < maxU[s] && minW[s] < maxW[s];
    const stickerSpan = hasStickerBounds ? Math.max(maxUc[s] - minUc[s], maxWc[s] - minWc[s]) : faceSpan;
    const stickerFit: FaceFitBounds = hasStickerBounds
      ? {
        cx: (minU[s] + maxU[s]) * 0.5,
        cy: (minW[s] + maxW[s]) * 0.5,
        sx: stickerSpan / (halfU * 2),
        sy: stickerSpan / (halfV * 2),
      }
      : bodyFit;
    return {
      shell: s,
      border: formatPoints([
        mapPoint(spec, 0, 0),
        mapPoint(spec, 1, 0),
        mapPoint(spec, 1, 1),
        mapPoint(spec, 0, 1),
      ]),
      center: mapPoint(spec, 0.5, 0.5),
      plates: platesByShell[s],
      stickers: stickersByShell[s],
      stickerPolys: stickerPolysByShell[s],
      bodyFit,
      stickerFit,
    };
  });
  GEOM_CACHE.set(puzzle, geoms);
  return geoms;
}

const UNIT_FIT: FaceFitBounds = { cx: 0.5, cy: 0.5, sx: 1, sy: 1 };

function faceTexMatrixCoeffs(
  spec: KociembaFaceSpec,
  aligned: boolean,
  rot: number,
  texW: number,
  texH: number,
  fit: FaceFitBounds = UNIT_FIT,
): readonly [number, number, number, number, number, number] {
  const invW = 1 / texW;
  const invH = 1 / texH;
  const mx = aligned && spec.mirrorX ? -1 : 1;
  const my = aligned && spec.mirrorY ? -1 : 1;
  const q = ((rot % 4) + 4) % 4;

  let r00 = 1, r01 = 0, r10 = 0, r11 = 1;
  if (q === 1) { r00 = 0; r01 = -1; r10 = 1; r11 = 0; }
  else if (q === 2) { r00 = -1; r01 = 0; r10 = 0; r11 = -1; }
  else if (q === 3) { r00 = 0; r01 = 1; r10 = -1; r11 = 0; }

  const m00 = fit.sx * r00 * mx * invW;
  const m01 = fit.sx * r01 * my * invH;
  const m10 = fit.sy * r10 * mx * invW;
  const m11 = fit.sy * r11 * my * invH;
  const tx = fit.cx - 0.5 * fit.sx * (r00 * mx + r01 * my);
  const ty = fit.cy - 0.5 * fit.sy * (r10 * mx + r11 * my);

  return [
    spec.ka * m00 + spec.kc * m10,
    spec.kb * m00 + spec.kd * m10,
    spec.ka * m01 + spec.kc * m11,
    spec.kb * m01 + spec.kd * m11,
    spec.ka * tx + spec.kc * ty + spec.ke,
    spec.kb * tx + spec.kd * ty + spec.kf,
  ];
}

function faceTexMatrix(spec: KociembaFaceSpec, aligned: boolean, rot: number): string {
  const [a, b, c, d, e, f] = faceTexMatrixCoeffs(spec, aligned, rot, STICKER_TEX_SIZE, STICKER_TEX_SIZE);
  return `matrix(${a.toFixed(5)} ${b.toFixed(5)} ${c.toFixed(5)} ${d.toFixed(5)} ${e.toFixed(2)} ${f.toFixed(2)})`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function fillAttrs(hex: string): Record<string, string> {
  const a = hexAlpha(hex);
  if (a >= 0.996) return { fill: stripHexAlpha(hex) };
  return { fill: stripHexAlpha(hex), 'fill-opacity': a <= 0.0005 ? '0' : a.toFixed(3) };
}

function mountCssArt(
  defs: SVGDefsElement,
  cssText: string,
  idPrefix: string,
  artId: string,
  imageSizes: Readonly<Record<string, ImageSize>>,
): { opaque: boolean; mounted: boolean } {
  const compile = getCssToSvg();
  if (!compile) {
    void loadCssToSvg();
    return { opaque: true, mounted: false };
  }
  const res = compile(cssText, {
    width: STICKER_TEX_SIZE,
    height: STICKER_TEX_SIZE,
    idPrefix,
    imageSizes,
    quality: 'preview',
  });
  const doc = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.querySelector('parsererror')) return { opaque: true, mounted: false };

  const artGroup = svgEl('g', { id: artId });
  for (const child of [...root.children]) {
    if (child.localName === 'defs') {
      for (const defChild of [...child.children]) defs.append(document.importNode(defChild, true));
    } else {
      artGroup.append(document.importNode(child, true));
    }
  }
  defs.append(artGroup);
  return { opaque: res.opaque, mounted: true };
}

export interface FaceAlignPopoverProps {
  target: SurfaceTarget;
  anchor: HTMLElement;
  onClose: () => void;
}

export const FaceAlignPopover: VoidComponent<FaceAlignPopoverProps> = (props) => {
  const { engine, theme } = useContext(AppContext);
  let netHostEl: HTMLDivElement | undefined;

  const isStickers = createMemo(() => props.target === 'stickers');
  const aligned = createMemo(() => (isStickers() ? Boolean(theme.custom.stickerAlign) : Boolean(theme.custom.plasticAlign)));
  const rot = createMemo(() => (
    (isStickers() ? normalizeFaceRot(theme.custom.stickerFaceRot) : normalizeFaceRot(theme.custom.plasticFaceRot))
    ?? ([0, 0, 0, 0, 0, 0] as const)
  ));
  const hasRot = createMemo(() => rot().some((r) => r !== 0));
  const pureAuto = createMemo(() => aligned() && !hasRot());
  const modified = createMemo(() => aligned() || hasRot());

  const applyPatch = (patch: Partial<CustomTheme>): void => {
    if (theme.theme() !== 'custom') theme.applyTheme('custom');
    theme.applyCustom(patch, { immediateFavicon: false });
  };

  const rotateFace = (shell: number): void => {
    const next = [...rot()];
    next[shell] = (next[shell] + 1) % 4;
    const norm = normalizeFaceRot(next);
    applyPatch(isStickers() ? { stickerFaceRot: norm } : { plasticFaceRot: norm });
  };

  const toggleAuto = (): void => {
    const next = !pureAuto();
    applyPatch(
      isStickers()
        ? { stickerAlign: next, stickerFaceRot: null }
        : { plasticAlign: next, plasticFaceRot: null },
    );
  };

  const resetAll = (): void => {
    applyPatch(
      isStickers()
        ? { stickerAlign: false, stickerFaceRot: null }
        : { plasticAlign: false, plasticFaceRot: null },
    );
  };

  // Render the Kociemba SVG net cleanly whenever custom pattern/alignment/rotations update.
  const [liveTabStatus, setLiveTabStatus] = createSignal(engine.liveTabHost.getStatus());

  onSettled(() => {
    setLiveTabStatus(engine.liveTabHost.getStatus());
    return engine.liveTabHost.onStatusChange((st) => setLiveTabStatus(st));
  });

  createEffect(
    () => {
      void theme.patternRevision();
      const lt = liveTabStatus();
      return {
        stickersMode: isStickers(),
        curRot: rot(),
        stickers: theme.custom.stickers,
        plastic: theme.custom.plastic,
        metallic: theme.custom.metallic,
        stickerCss: theme.custom.stickerCss,
        plasticCss: theme.custom.plasticCss,
        stickerAlign: theme.custom.stickerAlign,
        stickerFaceRot: theme.custom.stickerFaceRot ? theme.custom.stickerFaceRot.join(',') : '',
        plasticAlign: theme.custom.plasticAlign,
        plasticFaceRot: theme.custom.plasticFaceRot ? theme.custom.plasticFaceRot.join(',') : '',
        liveActive: lt.active,
        liveFit: lt.settings.fit,
        liveMapping: lt.settings.mapping,
        liveAspect: lt.settings.aspect,
      };
    },
    ({ stickersMode, curRot, liveActive, liveFit: liveTabFit }) => {
      const host = netHostEl;
      if (!host) return;
      const custom = theme.getCustomSnapshot();
      const imageSizes = engine.cube.renderer.customImageSizes;

      const stickerCss = !custom.metallic ? (custom.stickerCss?.trim() || null) : null;
      const plasticCss = !custom.metallic ? (custom.plasticCss?.trim() || null) : null;
      const stickerIsLiveTab = Boolean(stickersMode && !custom.metallic && liveActive);
      const stickerIsHtml = Boolean(!stickerIsLiveTab && stickerCss && isHtmlMarkup(stickerCss));
      const stickerIsShader = Boolean(!stickerIsLiveTab && stickerCss && isShaderMarkup(stickerCss));
      const useLiveCanvas = stickersMode && (stickerIsLiveTab || stickerIsHtml || stickerIsShader);
      const shaderSettings = stickerIsShader && stickerCss ? parseShaderStickerSettings(stickerCss) : null;
      const liveFit = stickerIsLiveTab
        ? liveTabFit
        : stickerIsShader && shaderSettings
          ? shaderSettings.fit
          : (stickerIsHtml && stickerCss ? parseHtmlStickerSettings(stickerCss).fit : 'sticker');
      const pAlign = Boolean(custom.plasticAlign);
      const pRot = normalizeFaceRot(custom.plasticFaceRot) ?? ([0, 0, 0, 0, 0, 0] as const);
      const sAlign = Boolean(custom.stickerAlign);
      const sRot = normalizeFaceRot(custom.stickerFaceRot) ?? ([0, 0, 0, 0, 0, 0] as const);

      const geoms = getKociembaGeometry(engine.cube.puzzle);
      const seq = ++renderSeq;
      const stArtId = `fa-st-art-${seq}`;
      const plArtId = `fa-pl-art-${seq}`;

      const activeEl = document.activeElement;
      const restoreShell = activeEl instanceof Element && host.contains(activeEl)
        ? activeEl.getAttribute('data-shell')
        : null;

      const svg = svgEl('svg', {
        class: 'block w-full h-auto overflow-visible',
        viewBox: `0 0 ${VB_W} ${VB_H}`,
        ...(useLiveCanvas ? { 'aria-hidden': 'true' } : { role: 'group', 'aria-label': 'Unfolded Ghost Cube faces' }),
      });
      const defs = svgEl('defs');
      svg.append(defs);

      const topSvg = useLiveCanvas
        ? svgEl('svg', {
          class: 'absolute inset-0 block w-full h-full overflow-visible',
          viewBox: `0 0 ${VB_W} ${VB_H}`,
          role: 'group',
          'aria-label': 'Unfolded Ghost Cube faces',
        })
        : null;

      const plasticArt = plasticCss ? mountCssArt(defs, plasticCss, `fa-pl-${seq}`, plArtId, imageSizes) : null;
      const stickerArt = stickerCss && !stickerIsLiveTab && !stickerIsHtml && !stickerIsShader
        ? mountCssArt(defs, stickerCss, `fa-st-${seq}`, stArtId, imageSizes)
        : null;

      for (let i = 0; i < KOCIEMBA_FACES.length; i++) {
        const spec = KOCIEMBA_FACES[i];
        const geom = geoms[i];
        const deg = curRot[geom.shell] * 90;

        const faceGroup = svgEl('g', {
          class: 'fa-face cursor-pointer outline-none',
          role: 'button',
          tabindex: '0',
          'data-shell': String(geom.shell),
          'data-rot': String(curRot[geom.shell]),
          'aria-label': `${spec.name} face (${spec.code}), rotated ${deg} degrees. Click to rotate 90° clockwise.`,
        });

        const baseClipId = `fa-fc-${seq}-${geom.shell}`;
        const baseClip = svgEl('clipPath', { id: baseClipId });
        baseClip.append(svgEl('polygon', { points: geom.border }));
        defs.append(baseClip);

        const bodyLayer = svgEl('g', { 'clip-path': `url(#${baseClipId})` });
        bodyLayer.append(svgEl('polygon', { points: geom.border, fill: '#111318' }));
        for (const pts of geom.plates) {
          bodyLayer.append(svgEl('polygon', { points: pts, ...fillAttrs(custom.plastic) }));
        }
        if (plasticArt?.mounted) {
          const plClipId = `fa-plc-${seq}-${geom.shell}`;
          const plClip = svgEl('clipPath', { id: plClipId });
          for (const pts of geom.plates) plClip.append(svgEl('polygon', { points: pts }));
          defs.append(plClip);
          const plWrap = svgEl('g', { 'clip-path': `url(#${plClipId})` });
          const plUseWrap = svgEl('g', { transform: faceTexMatrix(spec, pAlign, pRot[geom.shell]) });
          plUseWrap.append(svgEl('use', { href: `#${plArtId}` }));
          plWrap.append(plUseWrap);
          bodyLayer.append(plWrap);
        }

        if (useLiveCanvas) {
          svg.append(bodyLayer);
        } else {
          faceGroup.append(bodyLayer);

          if (geom.stickers.length) {
            const stClipId = `fa-stc-${seq}-${geom.shell}`;
            const stClip = svgEl('clipPath', { id: stClipId });
            for (const pts of geom.stickers) stClip.append(svgEl('polygon', { points: pts }));
            defs.append(stClip);

            const stLayer = svgEl('g', { 'clip-path': `url(#${stClipId})` });
            if (stickersMode && stickerArt) {
              if (!stickerArt.mounted) {
                for (const pts of geom.stickers) {
                  stLayer.append(svgEl('polygon', { points: pts, ...fillAttrs(custom.stickers) }));
                }
              } else {
                const stUseWrap = svgEl('g', { transform: faceTexMatrix(spec, sAlign, sRot[geom.shell]) });
                stUseWrap.append(svgEl('use', { href: `#${stArtId}` }));
                stLayer.append(stUseWrap);
              }
            } else {
              for (const pts of geom.stickers) {
                stLayer.append(svgEl('polygon', {
                  points: pts,
                  fill: stripHexAlpha(custom.stickers),
                  'fill-opacity': '0.26',
                  stroke: 'rgb(0 0 0 / 0.35)',
                  'stroke-width': '0.75',
                }));
              }
            }
            faceGroup.append(stLayer);
          }
        }

        faceGroup.append(svgEl('polygon', {
          class: 'fa-outline',
          points: geom.border,
        }));

        const [cx, cy] = geom.center;
        const badge = svgEl('g', { class: 'fa-badge', transform: `translate(${cx.toFixed(1)} ${cy.toFixed(1)})` });
        const label = deg > 0 ? `${spec.code} ${deg}°` : spec.code;
        const pillW = deg > 0 ? 40 : 20;
        badge.append(svgEl('rect', {
          class: 'fa-badge-pill',
          x: -pillW / 2,
          y: -9,
          width: pillW,
          height: 18,
          rx: 9,
        }));
        const text = svgEl('text', { class: 'fa-badge-text', x: 0, y: 0.5 });
        text.textContent = label;
        badge.append(text);
        faceGroup.append(badge);

        faceGroup.addEventListener('click', (event) => {
          event.stopPropagation();
          rotateFace(geom.shell);
        });
        faceGroup.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            rotateFace(geom.shell);
          }
        });

        if (topSvg) topSvg.append(faceGroup);
        else svg.append(faceGroup);
      }

      if (useLiveCanvas && topSvg) {
        const wrap = document.createElement('div');
        wrap.className = 'relative';
        const liveCanvas = document.createElement('canvas');
        liveCanvas.className = 'absolute inset-0 block w-full h-full pointer-events-none';
        const dpr = Math.min(3, Math.max(2, window.devicePixelRatio || 2));
        const cw = Math.round(VB_W * dpr);
        const ch = Math.round(VB_H * dpr);
        liveCanvas.width = cw;
        liveCanvas.height = ch;

        const paintLiveNet = (): void => {
          const c2d = liveCanvas.getContext('2d');
          if (!c2d) return;
          c2d.setTransform(1, 0, 0, 1, 0, 0);
          c2d.clearRect(0, 0, cw, ch);
          const liveSnap = stickerIsLiveTab ? engine.liveTabHost.getSnapshotInfo() : null;
          const shaderSnap = stickerIsShader ? engine.shaderHost.getSnapshotInfo() : null;
          const snap = stickerIsShader
            ? (shaderSnap?.canvas ?? null)
            : stickerIsLiveTab
              ? null
              : engine.htmlInCanvas.getHtmlStickerSnapshot();
          const sxC = cw / VB_W;
          const syC = ch / VB_H;
          for (let i = 0; i < KOCIEMBA_FACES.length; i++) {
            const spec = KOCIEMBA_FACES[i];
            const geom = geoms[i];
            if (!geom.stickerPolys.length) continue;
            c2d.save();
            c2d.beginPath();
            for (const poly of geom.stickerPolys) {
              if (poly.length < 3) continue;
              c2d.moveTo(poly[0][0] * sxC, poly[0][1] * syC);
              for (let p = 1; p < poly.length; p++) {
                c2d.lineTo(poly[p][0] * sxC, poly[p][1] * syC);
              }
              c2d.closePath();
            }
            c2d.clip();
            const fitBounds = liveFit === 'sticker' ? geom.stickerFit : geom.bodyFit;
            if (stickerIsLiveTab && liveSnap && liveSnap.width > 0 && liveSnap.height > 0) {
              const [a, b, c, d, e, f] = faceTexMatrixCoeffs(
                spec, sAlign, sRot[geom.shell], STICKER_TEX_SIZE, STICKER_TEX_SIZE, fitBounds,
              );
              c2d.setTransform(a * sxC, b * syC, c * sxC, d * syC, e * sxC, f * syC);
              if (liveSnap.mapping === 'cube') {
                const s = geom.shell >= 0 && geom.shell < 6 ? geom.shell : 2;
                const [col, row] = WHOLE_CUBE_WRAP_TILE[s];
                const cellW = liveSnap.width / 3;
                const cellH = liveSnap.height / 2;
                c2d.drawImage(
                  liveSnap.source,
                  col * cellW,
                  row * cellH,
                  cellW,
                  cellH,
                  0,
                  0,
                  STICKER_TEX_SIZE,
                  STICKER_TEX_SIZE,
                );
              } else {
                const rect = computeShaderBlitRect(liveSnap.width, liveSnap.height, liveSnap.aspect, STICKER_TEX_SIZE);
                if (liveSnap.aspect === 'contain' && (rect.x > 0.5 || rect.y > 0.5)) {
                  c2d.fillStyle = '#16181f';
                  c2d.fillRect(0, 0, STICKER_TEX_SIZE, STICKER_TEX_SIZE);
                }
                c2d.drawImage(liveSnap.source, 0, 0, liveSnap.width, liveSnap.height, rect.x, rect.y, rect.w, rect.h);
              }
            } else if (snap && snap.width > 0 && snap.height > 0) {
              if (stickerIsShader && shaderSettings && shaderSnap) {
                const [a, b, c, d, e, f] = faceTexMatrixCoeffs(
                  spec, sAlign, sRot[geom.shell], STICKER_TEX_SIZE, STICKER_TEX_SIZE, fitBounds,
                );
                c2d.setTransform(a * sxC, b * syC, c * sxC, d * syC, e * sxC, f * syC);
                const rect = computeShaderBlitRect(shaderSnap.tileW, shaderSnap.tileH, shaderSettings.aspect, STICKER_TEX_SIZE);
                if (shaderSettings.aspect === 'contain' && (rect.x > 0.5 || rect.y > 0.5)) {
                  c2d.fillStyle = '#16181f';
                  c2d.fillRect(0, 0, STICKER_TEX_SIZE, STICKER_TEX_SIZE);
                }
                const s = geom.shell >= 0 && geom.shell < 6 ? geom.shell : 2;
                if (shaderSnap.faceAtlas) {
                  const cols = Math.max(1, shaderSnap.atlasCols);
                  const col = s % cols;
                  const row = Math.floor(s / cols);
                  const pad = Math.min(SHADER_FACE_ATLAS_PAD, Math.floor(Math.min(shaderSnap.tileW, shaderSnap.tileH) * 0.1));
                  c2d.drawImage(
                    snap,
                    col * shaderSnap.tileW + pad,
                    row * shaderSnap.tileH + pad,
                    shaderSnap.tileW - pad * 2,
                    shaderSnap.tileH - pad * 2,
                    rect.x,
                    rect.y,
                    rect.w,
                    rect.h,
                  );
                } else if (shaderSnap.mapping === 'cube') {
                  const [col, row] = WHOLE_CUBE_WRAP_TILE[s];
                  const cellW = snap.width / 3;
                  const cellH = snap.height / 2;
                  c2d.drawImage(
                    snap,
                    col * cellW,
                    row * cellH,
                    cellW,
                    cellH,
                    0,
                    0,
                    STICKER_TEX_SIZE,
                    STICKER_TEX_SIZE,
                  );
                } else {
                  c2d.drawImage(snap, rect.x, rect.y, rect.w, rect.h);
                }
              } else {
                const [a, b, c, d, e, f] = faceTexMatrixCoeffs(
                  spec, sAlign, sRot[geom.shell], snap.width, snap.height, fitBounds,
                );
                c2d.setTransform(a * sxC, b * syC, c * sxC, d * syC, e * sxC, f * syC);
                c2d.drawImage(snap, 0, 0);
              }
            } else {
              c2d.fillStyle = stripHexAlpha(custom.stickers);
              c2d.fillRect(0, 0, cw, ch);
            }
            c2d.restore();
          }
        };

        wrap.append(svg, liveCanvas, topSvg);
        host.replaceChildren(wrap);
        paintLiveNet();
        const unsub = stickerIsLiveTab
          ? engine.liveTabHost.onSnapshot(paintLiveNet)
          : stickerIsShader
            ? engine.shaderHost.onSnapshot(paintLiveNet)
            : engine.htmlInCanvas.onHtmlSnapshot(paintLiveNet);
        if (restoreShell !== null) {
          host.querySelector<SVGElement>(`.fa-face[data-shell="${restoreShell}"]`)?.focus();
        }
        return () => { unsub(); };
      }

      host.replaceChildren(svg);
      if (restoreShell !== null) {
        host.querySelector<SVGElement>(`.fa-face[data-shell="${restoreShell}"]`)?.focus();
      }
      return undefined;
    },
  );

  return (
    <Popover
      anchor={props.anchor}
      ariaLabel="Align cube faces"
      onClose={() => {
        theme.refreshFavicon(true);
        props.onClose();
      }}
      class="face-align-popover w-[326px] max-w-[calc(100vw-24px)] px-[12px] pt-[11px] pb-[10px]"
    >
      <div class="flex flex-col gap-[8px]">
        <div class="flex items-center gap-[6px] px-[2px]">
          <span class="text-[0.78rem] font-semibold text-muted tracking-[0.01em] mr-auto">
            {isStickers() ? 'Align faces' : 'Align body faces'}
          </span>

          <Show when={modified()}>
            <button
              type="button"
              title="Reset face alignment and rotations"
              class="h-[24px] px-[8px] rounded-full border border-line bg-well text-muted text-[0.72rem] font-semibold cursor-pointer transition-colors duration-150 hover:bg-surface hover:text-ink hover:border-line-strong active:scale-[0.96]"
              onClick={resetAll}
            >
              Reset
            </button>
          </Show>

          <button
            type="button"
            aria-pressed={ariaBool(pureAuto())}
            title="Mirror and match seam edges across adjacent faces"
            class="h-[24px] px-[10px] rounded-full border border-line bg-well text-ink text-[0.72rem] font-semibold cursor-pointer transition-colors duration-150 hover:bg-surface hover:border-line-strong active:scale-[0.96] aria-[pressed=true]:bg-ink aria-[pressed=true]:text-ink-inverse aria-[pressed=true]:border-transparent"
            onClick={toggleAuto}
          >
            Auto
          </button>
        </div>

        <div
          ref={(el) => { netHostEl = el; }}
          class="rounded-[10px] bg-well border border-line p-[8px]"
        />

        <div class="text-[0.7rem] text-muted text-center tracking-[0.01em] pt-[1px]">
          Tap a face to rotate 90°
        </div>
      </div>
    </Popover>
  );
};

export default FaceAlignPopover;
