// Minimal Chrome HTML-in-Canvas (WICG html-in-canvas / #canvas-draw-element)
// wrapper that renders the live `#cube` SVG inside a `<canvas>` via
// `ctx.drawElementImage(...)` and layers WebGL2 metallic chrome or glossy
// ABS/vinyl post-processing when the browser supports the API.

import type { Mat3 } from './math';
import type { MetallicEnv, ShadowScene } from './renderer';
import { createMetallicShader } from './metallic-shader';
import type { MetallicShaderPass } from './metallic-shader';

export type HtmlInCanvasMode = 'always' | 'metallic' | 'off';
export type HtmlInCanvasShaderKind = 'metallic' | 'plastic' | 'off';

interface DrawElementCanvas extends HTMLCanvasElement {
  requestPaint?: () => void;
}

interface DrawElementContext2D extends CanvasRenderingContext2D {
  drawElementImage(element: Element, dx: number, dy: number): DOMMatrix | void;
}

export interface HtmlInCanvasStatus {
  readonly supported: boolean;
  readonly active: boolean;
  readonly mode: HtmlInCanvasMode;
  readonly shader: boolean;
  readonly shaderKind: HtmlInCanvasShaderKind;
  readonly roundedBevels: boolean;
  readonly paints: number;
  readonly canvas: HTMLCanvasElement | null;
}

export interface HtmlInCanvasController {
  status(): HtmlInCanvasStatus;
  setMode(mode: HtmlInCanvasMode): HtmlInCanvasStatus;
  setShader(enabled: boolean): HtmlInCanvasStatus;
  setRoundedBevels(enabled: boolean): HtmlInCanvasStatus;
  syncMetallic(metallic: boolean): void;
  requestPaint(): void;
}

export function isHtmlInCanvasSupported(): boolean {
  return typeof CanvasRenderingContext2D !== 'undefined'
    && 'drawElementImage' in CanvasRenderingContext2D.prototype;
}

function isLightScheme(): boolean {
  const scheme = document.documentElement.dataset.scheme;
  if (scheme === 'light') return true;
  if (scheme === 'dark') return false;
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches;
}

export function attachHtmlInCanvas(
  svg: SVGSVGElement,
  onLayoutChange: () => void,
  getView: () => Mat3,
  onEnvChange?: (env: MetallicEnv) => void,
  onRoundedBevelsChange?: (enabled: boolean) => void,
  getShadowScene?: () => ShadowScene,
): HtmlInCanvasController {
  const supported = isHtmlInCanvasSupported();
  let mode: HtmlInCanvasMode = 'always';
  let metallic = false;
  let active = false;
  let shaderEnabled = true;
  let roundedBevels = false;
  let shaderFailed = false;
  let paints = 0;

  let canvas: DrawElementCanvas | null = null;
  let ctx: DrawElementContext2D | null = null;
  let stage: HTMLDivElement | null = null;
  let ro: ResizeObserver | null = null;
  let schemeMo: MutationObserver | null = null;
  let schemeMql: MediaQueryList | null = null;
  let shader: MetallicShaderPass | null = null;
  let lastEnv: MetallicEnv = 'default';

  const syncEnv = (): void => {
    const nextEnv: MetallicEnv = active && shaderEnabled && !shaderFailed
      ? (isLightScheme() ? 'light' : 'dark')
      : 'default';
    if (nextEnv !== lastEnv) {
      lastEnv = nextEnv;
      onEnvChange?.(nextEnv);
    }
  };

  const onSchemeChange = (): void => {
    syncEnv();
    requestPaint();
  };

  const ensureShader = (): MetallicShaderPass | null => {
    if (!shaderEnabled || shaderFailed) return null;
    if (!shader) {
      shader = createMetallicShader();
      if (!shader) shaderFailed = true;
    }
    return shader;
  };

  const getStatus = (): HtmlInCanvasStatus => {
    const on = active && shaderEnabled && !shaderFailed;
    return {
      supported,
      active,
      mode,
      shader: on,
      shaderKind: !on ? 'off' : metallic ? 'metallic' : 'plastic',
      roundedBevels,
      paints,
      canvas,
    };
  };

  const syncDataset = (): void => {
    document.documentElement.dataset.htmlInCanvas = !supported
      ? 'unsupported'
      : active
        ? 'active'
        : 'idle';
  };

  const syncSize = (entry?: ResizeObserverEntry): void => {
    if (!canvas) return;
    const dpc = entry?.devicePixelContentBoxSize?.[0];
    const w = dpc ? dpc.inlineSize : Math.round(canvas.clientWidth * window.devicePixelRatio);
    const h = dpc ? dpc.blockSize : Math.round(canvas.clientHeight * window.devicePixelRatio);
    if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
      canvas.width = w;
      canvas.height = h;
    }
  };

  const requestPaint = (): void => {
    if (!active || !canvas) return;
    if (typeof canvas.requestPaint === 'function') canvas.requestPaint();
    else onPaint();
  };

  const onPaint = (): void => {
    if (!active || !canvas || !ctx || !stage) return;
    if (!canvas.width || !canvas.height) syncSize();
    if (!canvas.width || !canvas.height) return;
    ctx.reset();
    try {
      const transform = ctx.drawElementImage(stage, 0, 0);
      // Chrome 145–156 returns a DOMMatrix to keep DOM hit-testing synced;
      // Chrome 157+ returns void and synchronizes automatically.
      if (transform) stage.style.transform = transform.toString();

      const pass = ensureShader();
      if (pass) {
        try {
          const shaded = pass.render(canvas, getView(), isLightScheme(), metallic, roundedBevels, getShadowScene?.() ?? null);
          if (shaded) {
            ctx.globalCompositeOperation = 'copy';
            ctx.drawImage(shaded, 0, 0);
            ctx.globalCompositeOperation = 'source-over';
          }
        } catch (shaderErr) {
          console.warn('[metallic-shader] disabled after render error:', shaderErr);
          pass.dispose();
          shader = null;
          shaderFailed = true;
          syncEnv();
        }
      }
      paints++;
    } catch (err) {
      console.warn('[html-in-canvas] drawElementImage failed; falling back to SVG:', err);
      unmount();
      mode = 'off';
      syncDataset();
    }
  };

  const mount = (): void => {
    if (!supported || active) return;
    const nextCanvas = document.createElement('canvas') as DrawElementCanvas;
    nextCanvas.id = 'cube-canvas';
    // Support both early (`layoutsubtree`) and newer (`content="drawable"`) Chromium builds.
    nextCanvas.setAttribute('layoutsubtree', '');
    nextCanvas.setAttribute('content', 'drawable');

    const nextStage = document.createElement('div');
    nextStage.id = 'cube-stage';
    nextStage.setAttribute('drawable', '');

    const nextCtx = nextCanvas.getContext('2d') as DrawElementContext2D | null;
    if (!nextCtx || typeof nextCtx.drawElementImage !== 'function') return;

    svg.before(nextCanvas);
    nextStage.append(svg);
    nextCanvas.append(nextStage);

    canvas = nextCanvas;
    ctx = nextCtx;
    stage = nextStage;
    active = true;
    paints = 0;

    nextCanvas.addEventListener('paint', onPaint);
    syncSize();

    ro = new ResizeObserver(([entry]) => {
      syncSize(entry);
      onLayoutChange();
      requestPaint();
    });
    try {
      ro.observe(nextCanvas, { box: 'device-pixel-content-box' });
    } catch {
      ro.observe(nextCanvas);
    }

    schemeMo = new MutationObserver(onSchemeChange);
    schemeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme'] });
    if (typeof matchMedia === 'function') {
      schemeMql = matchMedia('(prefers-color-scheme: light)');
      schemeMql.addEventListener('change', onSchemeChange);
    }

    syncEnv();
    syncDataset();
    onLayoutChange();
    requestAnimationFrame(requestPaint);
  };

  const unmount = (): void => {
    if (!active || !canvas) return;
    canvas.removeEventListener('paint', onPaint);
    ro?.disconnect();
    ro = null;
    schemeMo?.disconnect();
    schemeMo = null;
    if (schemeMql) {
      schemeMql.removeEventListener('change', onSchemeChange);
      schemeMql = null;
    }
    shader?.dispose();
    shader = null;
    canvas.before(svg);
    canvas.remove();
    canvas = null;
    ctx = null;
    stage = null;
    active = false;
    syncEnv();
    syncDataset();
    onLayoutChange();
  };

  const reconcile = (): void => {
    const want = supported && (mode === 'always' || (mode === 'metallic' && metallic));
    if (want) mount();
    else unmount();
  };

  syncDataset();

  return {
    status: getStatus,
    setMode(next: HtmlInCanvasMode): HtmlInCanvasStatus {
      mode = next;
      reconcile();
      return getStatus();
    },
    setShader(enabled: boolean): HtmlInCanvasStatus {
      shaderEnabled = enabled;
      if (!enabled && shader) {
        shader.dispose();
        shader = null;
      }
      syncEnv();
      requestPaint();
      return getStatus();
    },
    setRoundedBevels(enabled: boolean): HtmlInCanvasStatus {
      roundedBevels = enabled;
      onRoundedBevelsChange?.(enabled);
      requestPaint();
      return getStatus();
    },
    syncMetallic(nextMetallic: boolean): void {
      metallic = nextMetallic;
      reconcile();
      syncEnv();
      if (active) requestPaint();
    },
    requestPaint,
  };
}
