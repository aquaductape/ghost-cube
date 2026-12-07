// Lazy-loaded native SolidJS 2.0 Kociemba 6-face net alignment popover.
// Renders the Ghost Cube's solved form unfolded into the isometric Kociemba net
// (L, F, D, U, R, B) with live CSS/SVG pattern previews, Auto seam alignment,
// and tap/Enter-to-rotate per face.

import { Show, createEffect, createMemo, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { hexAlpha, stripHexAlpha } from '../../color';
import { getCssToSvg, loadCssToSvg } from '../../css-svg-loader';
import type { ImageSize } from '../../css-svg-loader';
import { GHOST } from '../../geometry';
import { dot, mat3 } from '../../math';
import type { Vec2, Vec3 } from '../../math';
import type { Puzzle } from '../../puzzle';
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

interface FaceGeometry {
  readonly shell: number;
  readonly border: string;
  readonly center: Vec2;
  readonly plates: readonly string[];
  readonly stickers: readonly string[];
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

function projectPolyToFace(
  verts: readonly Vec3[],
  toShell: readonly number[],
  uv: { across: Vec3; down: Vec3 },
  spec: KociembaFaceSpec,
): string {
  const span = GHOST.half * 2;
  const pts: Vec2[] = verts.map((v) => {
    const p = mat3.apply(toShell, v);
    const u = (dot(p, uv.across) + GHOST.half) / span;
    const w = (dot(p, uv.down) + GHOST.half) / span;
    return mapPoint(spec, u, w);
  });
  return formatPoints(pts);
}

function getKociembaGeometry(puzzle: Puzzle): readonly FaceGeometry[] {
  const cached = GEOM_CACHE.get(puzzle);
  if (cached) return cached;

  const platesByShell: string[][] = Array.from({ length: 6 }, () => []);
  const stickersByShell: string[][] = Array.from({ length: 6 }, () => []);
  const specByShell = new Map(KOCIEMBA_FACES.map((f) => [f.shell, f]));

  for (const piece of puzzle.pieces) {
    const theta = piece.home[1] ? puzzle.ghost : 0;
    const toShell = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], theta));
    for (const face of piece.faces) {
      if (face.shell < 0) continue;
      const spec = specByShell.get(face.shell);
      if (!spec) continue;
      const uv = SHELL_UV_UPRIGHT[face.shell];
      if (face.plate) platesByShell[face.shell].push(projectPolyToFace(face.plate.top, toShell, uv, spec));
      if (face.sticker) stickersByShell[face.shell].push(projectPolyToFace(face.sticker.top, toShell, uv, spec));
    }
  }

  const geoms = KOCIEMBA_FACES.map((spec): FaceGeometry => ({
    shell: spec.shell,
    border: formatPoints([
      mapPoint(spec, 0, 0),
      mapPoint(spec, 1, 0),
      mapPoint(spec, 1, 1),
      mapPoint(spec, 0, 1),
    ]),
    center: mapPoint(spec, 0.5, 0.5),
    plates: platesByShell[spec.shell],
    stickers: stickersByShell[spec.shell],
  }));
  GEOM_CACHE.set(puzzle, geoms);
  return geoms;
}

function faceTexMatrix(spec: KociembaFaceSpec, aligned: boolean, rot: number): string {
  const inv = 1 / STICKER_TEX_SIZE;
  const mx = aligned && spec.mirrorX ? -1 : 1;
  const my = aligned && spec.mirrorY ? -1 : 1;
  const q = ((rot % 4) + 4) % 4;

  let r00 = 1, r01 = 0, r10 = 0, r11 = 1;
  if (q === 1) { r00 = 0; r01 = -1; r10 = 1; r11 = 0; }
  else if (q === 2) { r00 = -1; r01 = 0; r10 = 0; r11 = -1; }
  else if (q === 3) { r00 = 0; r01 = 1; r10 = -1; r11 = 0; }

  const m00 = r00 * mx * inv;
  const m01 = r01 * my * inv;
  const m10 = r10 * mx * inv;
  const m11 = r11 * my * inv;
  const tx = 0.5 - 0.5 * (r00 * mx + r01 * my);
  const ty = 0.5 - 0.5 * (r10 * mx + r11 * my);

  const a = spec.ka * m00 + spec.kc * m10;
  const b = spec.kb * m00 + spec.kd * m10;
  const c = spec.ka * m01 + spec.kc * m11;
  const d = spec.kb * m01 + spec.kd * m11;
  const e = spec.ka * tx + spec.kc * ty + spec.ke;
  const f = spec.kb * tx + spec.kd * ty + spec.kf;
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
): { opaque: boolean; mounted: boolean; cloneNode: SVGGElement | null } {
  const compile = getCssToSvg();
  if (!compile) {
    void loadCssToSvg();
    return { opaque: true, mounted: false, cloneNode: null };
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
  if (root.querySelector('parsererror')) return { opaque: true, mounted: false, cloneNode: null };

  const hasForeignObject = /<foreignObject\b/i.test(res.svg);
  const artGroup = svgEl('g', hasForeignObject ? {} : { id: artId });
  for (const child of [...root.children]) {
    if (child.localName === 'defs') {
      for (const defChild of [...child.children]) defs.append(document.importNode(defChild, true));
    } else {
      artGroup.append(document.importNode(child, true));
    }
  }
  if (!hasForeignObject) defs.append(artGroup);
  return { opaque: res.opaque, mounted: true, cloneNode: hasForeignObject ? artGroup : null };
}

function makeArtInstance(art: { cloneNode: SVGGElement | null }, artId: string): Element {
  if (!art.cloneNode) return svgEl('use', { href: `#${artId}` });
  const clone = art.cloneNode.cloneNode(true) as Element;
  clone.removeAttribute('id');
  for (const elWithId of clone.querySelectorAll('[id]')) elWithId.removeAttribute('id');
  return clone;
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
  createEffect(
    () => {
      void theme.patternRevision();
      return {
        target: props.target,
        stickers: theme.custom.stickers,
        plastic: theme.custom.plastic,
        metallic: theme.custom.metallic,
        stickerCss: theme.custom.stickerCss,
        plasticCss: theme.custom.plasticCss,
        stickerAlign: theme.custom.stickerAlign,
        stickerFaceRot: theme.custom.stickerFaceRot ? theme.custom.stickerFaceRot.join(',') : '',
        plasticAlign: theme.custom.plasticAlign,
        plasticFaceRot: theme.custom.plasticFaceRot ? theme.custom.plasticFaceRot.join(',') : '',
      };
    },
    () => {
      const host = netHostEl;
      if (!host) return;
      const custom = theme.getCustomSnapshot();
      const imageSizes = engine.cube.renderer.customImageSizes;
      const stickersMode = isStickers();
      const curRot = rot();

      const stickerCss = !custom.metallic ? (custom.stickerCss?.trim() || null) : null;
      const plasticCss = !custom.metallic ? (custom.plasticCss?.trim() || null) : null;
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
        role: 'group',
        'aria-label': 'Unfolded Ghost Cube faces',
      });
      const defs = svgEl('defs');
      svg.append(defs);

      const plasticArt = plasticCss ? mountCssArt(defs, plasticCss, `fa-pl-${seq}`, plArtId, imageSizes) : null;
      const stickerArt = stickerCss ? mountCssArt(defs, stickerCss, `fa-st-${seq}`, stArtId, imageSizes) : null;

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
          plUseWrap.append(makeArtInstance(plasticArt, plArtId));
          plWrap.append(plUseWrap);
          bodyLayer.append(plWrap);
        }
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
              stUseWrap.append(makeArtInstance(stickerArt, stArtId));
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

        svg.append(faceGroup);
      }

      host.replaceChildren(svg);
      if (restoreShell !== null) {
        host.querySelector<SVGElement>(`.fa-face[data-shell="${restoreShell}"]`)?.focus();
      }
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
