// Lazy-loaded Kociemba face-alignment popover.
// Renders the Ghost Cube in its solved (misaligned-layer) form unfolded into the
// classic 3D-isometric Kociemba net (L, F, D, U, R, B), with live CSS/SVG pattern
// previews on every face, an "Auto" seam-alignment toggle, and tap-to-rotate per face.

import '../styles/face-align-popover.css';
import { GHOST } from './geometry';
import { clamp, dot, mat3 } from './math';
import type { Vec2, Vec3 } from './math';
import type { Puzzle } from './puzzle';
import { hexAlpha, stripHexAlpha } from './color';
import { getCssToSvg, loadCssToSvg } from './css-svg-loader';
import type { ImageSize } from './css-svg-loader';
import { SHELL_UV_UPRIGHT, STICKER_TEX_SIZE, normalizeFaceRot } from './renderer';
import type { CustomTheme } from './renderer';

export type AlignSurfaceTarget = 'stickers' | 'plastic';

export interface FaceAlignSession {
  target: AlignSurfaceTarget;
  anchor: HTMLElement;
  puzzle: Puzzle;
  custom: CustomTheme;
  imageSizes: Readonly<Record<string, ImageSize>>;
  onUpdate: (patch: Partial<CustomTheme>) => void;
  onClose?: () => void;
}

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
  readonly shell: number; // 0:+X(R), 1:-X(L), 2:+Y(F), 3:-Y(B), 4:+Z(D), 5:-Z(U)
  readonly code: string;
  readonly name: string;
  // Affine map from unit face coordinates (u, v) in [0, 1]^2 to viewBox (x, y):
  //   x = ka * u + kc * v + ke
  //   y = kb * u + kd * v + kf
  readonly ka: number;
  readonly kb: number;
  readonly kc: number;
  readonly kd: number;
  readonly ke: number;
  readonly kf: number;
  readonly mirrorX: boolean; // mirrored horizontally in SHELL_UV_ALIGNED
  readonly mirrorY: boolean; // mirrored vertically in SHELL_UV_ALIGNED
}

// Draw order: back-most/outermost first, Front & corner faces crisp on top.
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

// Precompute the Ghost Cube's solved (misaligned-layer) sticker & plate outlines
// projected onto all 6 faces of the Kociemba net.
function getKociembaGeometry(puzzle: Puzzle): readonly FaceGeometry[] {
  const cached = GEOM_CACHE.get(puzzle);
  if (cached) return cached;

  const platesByShell: string[][] = Array.from({ length: 6 }, () => []);
  const stickersByShell: string[][] = Array.from({ length: 6 }, () => []);
  const specByShell = new Map(KOCIEMBA_FACES.map((f) => [f.shell, f]));

  for (const piece of puzzle.pieces) {
    // Solved Ghost Cube form: outer Y layers sit at the ghost offset so the
    // outer shell forms a cube with asymmetric cuts across all 6 faces.
    const theta = piece.home[1] ? puzzle.ghost : 0;
    const toShell = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], theta));
    for (const face of piece.faces) {
      if (face.shell < 0) continue;
      const spec = specByShell.get(face.shell);
      if (!spec) continue;
      const uv = SHELL_UV_UPRIGHT[face.shell];
      if (face.plate) {
        platesByShell[face.shell].push(projectPolyToFace(face.plate.top, toShell, uv, spec));
      }
      if (face.sticker) {
        stickersByShell[face.shell].push(projectPolyToFace(face.sticker.top, toShell, uv, spec));
      }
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

// Compute the single SVG matrix(a b c d e f) mapping [0, STICKER_TEX_SIZE]^2
// through optional seam-aligned mirror, `rot` 90° CW turns, and the Kociemba face map.
function faceTexMatrix(spec: KociembaFaceSpec, aligned: boolean, rot: number): string {
  const inv = 1 / STICKER_TEX_SIZE;
  const mx = aligned && spec.mirrorX ? -1 : 1;
  const my = aligned && spec.mirrorY ? -1 : 1;
  const q = ((rot % 4) + 4) % 4;

  // Map basis vectors of texture space (x_tex, y_tex) -> (u, v) in [0, 1]^2:
  //   x1 = x_tex * inv - 0.5,  y1 = y_tex * inv - 0.5
  //   x2 = mx * x1,            y2 = my * y1
  //   (x3, y3) = rotCW^q(x2, y2)
  //   u = x3 + 0.5,            v = y3 + 0.5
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

let activeSession: FaceAlignSession | null = null;
let hostEl: HTMLDivElement | null = null;
let listenersBound = false;
let renderSeq = 0;

function positionPopover(): void {
  if (!hostEl || !activeSession) return;
  const anchorRect = activeSession.anchor.getBoundingClientRect();
  const popWidth = hostEl.offsetWidth || 326;
  const popHeight = hostEl.offsetHeight || 286;
  const gap = 12;
  const margin = 12;

  let top = anchorRect.top - popHeight - gap;
  if (top < margin) {
    top = Math.min(window.innerHeight - popHeight - margin, anchorRect.bottom + gap);
  }
  top = clamp(top, margin, Math.max(margin, window.innerHeight - popHeight - margin));

  const desiredLeft = anchorRect.left + anchorRect.width / 2 - popWidth / 2;
  const left = clamp(desiredLeft, margin, Math.max(margin, window.innerWidth - popWidth - margin));

  hostEl.style.left = `${Math.round(left)}px`;
  hostEl.style.top = `${Math.round(top)}px`;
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
    void loadCssToSvg().then(() => {
      if (activeSession) renderActive();
    });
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

function renderActive(): void {
  if (!hostEl || !activeSession) return;
  const session = activeSession;
  const { target, puzzle, custom, imageSizes } = session;
  const isStickers = target === 'stickers';
  const aligned = isStickers ? Boolean(custom.stickerAlign) : Boolean(custom.plasticAlign);
  const rot = (isStickers ? normalizeFaceRot(custom.stickerFaceRot) : normalizeFaceRot(custom.plasticFaceRot))
    ?? ([0, 0, 0, 0, 0, 0] as const);
  const hasRot = rot.some((r) => r !== 0);
  const pureAuto = aligned && !hasRot;
  const modified = aligned || hasRot;

  const stickerCss = !custom.metallic ? (custom.stickerCss?.trim() || null) : null;
  const plasticCss = !custom.metallic ? (custom.plasticCss?.trim() || null) : null;
  const pAlign = Boolean(custom.plasticAlign);
  const pRot = normalizeFaceRot(custom.plasticFaceRot) ?? ([0, 0, 0, 0, 0, 0] as const);
  const sAlign = Boolean(custom.stickerAlign);
  const sRot = normalizeFaceRot(custom.stickerFaceRot) ?? ([0, 0, 0, 0, 0, 0] as const);

  const geoms = getKociembaGeometry(puzzle);
  const seq = ++renderSeq;
  const stArtId = `fa-st-art-${seq}`;
  const plArtId = `fa-pl-art-${seq}`;

  const shell = document.createElement('div');
  shell.className = 'fa-shell';

  // Header: title + Reset (when modified) + Auto toggle
  const head = document.createElement('div');
  head.className = 'fa-head';

  const title = document.createElement('span');
  title.className = 'fa-title';
  title.textContent = isStickers ? 'Align faces' : 'Align body faces';
  head.append(title);

  if (modified) {
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'fa-btn fa-reset';
    resetBtn.textContent = 'Reset';
    resetBtn.title = 'Reset all faces to default orientation';
    resetBtn.addEventListener('click', () => {
      session.onUpdate(isStickers
        ? { stickerAlign: false, stickerFaceRot: null }
        : { plasticAlign: false, plasticFaceRot: null });
    });
    head.append(resetBtn);
  }

  const autoBtn = document.createElement('button');
  autoBtn.type = 'button';
  autoBtn.className = 'fa-btn fa-auto';
  autoBtn.textContent = 'Auto';
  autoBtn.setAttribute('aria-pressed', String(pureAuto));
  autoBtn.title = pureAuto
    ? 'Turn off automatic seam alignment'
    : 'Automatically align pattern across adjacent cube seams';
  autoBtn.addEventListener('click', () => {
    const nextAlign = !pureAuto;
    session.onUpdate(isStickers
      ? { stickerAlign: nextAlign, stickerFaceRot: null }
      : { plasticAlign: nextAlign, plasticFaceRot: null });
  });
  head.append(autoBtn);

  // Interactive Kociemba net SVG of the solved Ghost Cube
  const netWrap = document.createElement('div');
  netWrap.className = 'fa-net-wrap';

  const svg = svgEl('svg', {
    class: 'fa-net',
    width: VB_W,
    height: VB_H,
    viewBox: `0 0 ${VB_W} ${VB_H}`,
    role: 'group',
    'aria-label': 'Ghost Cube Kociemba net — tap any face to rotate 90° clockwise',
  });

  const defs = svgEl('defs');
  svg.append(defs);

  const plasticArt = plasticCss
    ? mountCssArt(defs, plasticCss, `fa-pl-${seq}`, plArtId, imageSizes)
    : { opaque: true, mounted: false, cloneNode: null };
  const stickerArt = stickerCss && !custom.stickerInset
    ? mountCssArt(defs, stickerCss, `fa-st-${seq}`, stArtId, imageSizes)
    : { opaque: true, mounted: false, cloneNode: null };

  const specByShell = new Map(KOCIEMBA_FACES.map((f) => [f.shell, f]));

  const rotateFace = (shellIdx: number) => {
    const next: [number, number, number, number, number, number] = [
      rot[0], rot[1], rot[2], rot[3], rot[4], rot[5],
    ];
    next[shellIdx] = (next[shellIdx] + 1) % 4;
    const normalized = normalizeFaceRot(next);
    session.onUpdate(isStickers
      ? { stickerFaceRot: normalized }
      : { plasticFaceRot: normalized });
  };

  for (const geom of geoms) {
    const spec = specByShell.get(geom.shell)!;
    const activeRot = rot[geom.shell];
    const deg = activeRot * 90;

    const faceGroup = svgEl('g', {
      class: 'fa-face',
      role: 'button',
      tabindex: '0',
      'data-shell': geom.shell,
      'data-face': spec.code,
      'data-rot': activeRot,
      'aria-label': `${spec.name} face (${deg}°). Tap to rotate 90° clockwise.`,
    });

    // Dark groove backing behind each face's Ghost Cube pieces.
    faceGroup.append(svgEl('polygon', {
      points: geom.border,
      fill: '#0e1016',
    }));

    // Plastic body layer (clipped to Ghost Cube plates so piece seams stay legible).
    const plClipId = `fa-pc-${seq}-${geom.shell}`;
    const plClip = svgEl('clipPath', { id: plClipId });
    for (const pts of geom.plates) plClip.append(svgEl('polygon', { points: pts }));
    defs.append(plClip);

    const plLayer = svgEl('g', { 'clip-path': `url(#${plClipId})` });
    plLayer.append(svgEl('polygon', { points: geom.border, ...fillAttrs(custom.plastic) }));
    if (plasticArt.mounted) {
      const plUseWrap = svgEl('g', { transform: faceTexMatrix(spec, pAlign, pRot[geom.shell]) });
      plUseWrap.append(makeArtInstance(plasticArt, plArtId));
      plLayer.append(plUseWrap);
    }
    faceGroup.append(plLayer);

    // Sticker layer (clipped to the Ghost Cube's asymmetric solved sticker outlines).
    if (geom.stickers.length > 0) {
      const stClipId = `fa-sc-${seq}-${geom.shell}`;
      const stClip = svgEl('clipPath', { id: stClipId });
      for (const pts of geom.stickers) stClip.append(svgEl('polygon', { points: pts }));
      defs.append(stClip);

      const stLayer = svgEl('g', { 'clip-path': `url(#${stClipId})` });
      if (isStickers) {
        if (!stickerArt.mounted || stickerArt.opaque) {
          stLayer.append(svgEl('polygon', { points: geom.border, ...fillAttrs(custom.stickers) }));
        }
        if (stickerArt.mounted) {
          const stUseWrap = svgEl('g', { transform: faceTexMatrix(spec, sAlign, sRot[geom.shell]) });
          stUseWrap.append(makeArtInstance(stickerArt, stArtId));
          stLayer.append(stUseWrap);
        }
      } else {
        // When aligning Body, show Ghost Cube sticker shapes softly so the body pattern
        // remains easy to read while keeping every Ghost Cube piece recognizable.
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

    // Crisp face border & hover highlight
    faceGroup.append(svgEl('polygon', {
      class: 'fa-outline',
      points: geom.border,
    }));

    // Subtle face/rotation badge (always visible when rotated, shown on hover/focus at 0°)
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

  netWrap.append(svg);

  const hint = document.createElement('div');
  hint.className = 'fa-hint';
  hint.textContent = 'Tap a face to rotate 90°';

  const activeEl = document.activeElement;
  let restoreSelector: string | null = null;
  if (activeEl instanceof Element && hostEl.contains(activeEl)) {
    const shellAttr = activeEl.getAttribute('data-shell');
    if (shellAttr !== null) restoreSelector = `.fa-face[data-shell="${shellAttr}"]`;
    else if (activeEl.classList.contains('fa-auto')) restoreSelector = '.fa-auto';
    else if (activeEl.classList.contains('fa-reset')) restoreSelector = '.fa-reset';
  }

  shell.append(head, netWrap, hint);
  hostEl.replaceChildren(shell);
  if (restoreSelector) {
    hostEl.querySelector<HTMLElement | SVGElement>(restoreSelector)?.focus();
  }

  positionPopover();
  requestAnimationFrame(positionPopover);
}

function onOutsidePointerDown(event: PointerEvent): void {
  if (!hostEl || !activeSession) return;
  const target = event.target as Node | null;
  if (!target) return;
  if (hostEl.contains(target) || activeSession.anchor.contains(target)) return;
  closeFaceAlignPopover();
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !activeSession) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const anchor = activeSession.anchor;
  closeFaceAlignPopover();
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

export function isFaceAlignPopoverOpen(): boolean {
  return activeSession !== null;
}

export function openFaceAlignPopover(session: FaceAlignSession): void {
  if (activeSession && activeSession.anchor !== session.anchor) {
    activeSession.anchor.setAttribute('aria-expanded', 'false');
    activeSession.onClose?.();
  }
  activeSession = { ...session };
  if (!hostEl) {
    hostEl = document.createElement('div');
    hostEl.className = 'face-align-popover';
    hostEl.setAttribute('role', 'dialog');
    hostEl.setAttribute('aria-label', 'Align cube faces');
    document.body.append(hostEl);
  }
  session.anchor.setAttribute('aria-expanded', 'true');
  bindListeners();
  renderActive();
}

export function syncFaceAlignPopover(
  target: AlignSurfaceTarget,
  custom: CustomTheme,
  imageSizes: Readonly<Record<string, ImageSize>>,
): void {
  if (!activeSession || !hostEl) return;
  activeSession.target = target;
  activeSession.custom = custom;
  activeSession.imageSizes = imageSizes;
  renderActive();
}

export function closeFaceAlignPopover(): void {
  if (!activeSession) return;
  const closing = activeSession;
  activeSession = null;
  closing.anchor.setAttribute('aria-expanded', 'false');
  unbindListeners();
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  closing.onClose?.();
}
