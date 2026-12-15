import { createHtmlInCanvasSurface } from '../textures/html-in-canvas';
import { STICKER_TEX_SIZE } from '../renderer';
import { prepareCanvasImages } from '../textures/canvas-image-cors';

interface StickerPreviewCanvas {
  requestPaint(): void;
  dispose(): void;
}

function movePreviewHost(host: HTMLDivElement, parent: HTMLElement, before: Element | null): void {
  const scrollPositions = Array.from(host.shadowRoot?.querySelectorAll('*') ?? [], (element) => ({
    element, top: element.scrollTop, left: element.scrollLeft,
  })).filter(({ top, left }) => top || left);
  if (parent.moveBefore) parent.moveBefore(host, before);
  else parent.insertBefore(host, before);
  for (const { element, top, left } of scrollPositions) {
    if (element.scrollTop !== top || element.scrollLeft !== left) element.scrollTo({ top, left, behavior: 'instant' });
  }
}

export function attachStickerPreviewCanvas(
  host: HTMLDivElement,
  onPaint: () => void,
  onError: () => void,
): StickerPreviewCanvas | null {
  const parent = host.parentElement;
  const surface = parent && createHtmlInCanvasSurface();
  if (!parent || !surface) return null;
  const { canvas, context } = surface;
  const shadow = host.shadowRoot;
  const originalTransform = host.style.transform;
  canvas.id = 'lab-html-sticker-canvas';
  canvas.style.display = 'block';
  canvas.style.width = canvas.style.height = `${STICKER_TEX_SIZE}px`;
  const sizeCanvas = (): void => {
    const size = Math.round(STICKER_TEX_SIZE * window.devicePixelRatio);
    if (canvas.width !== size) canvas.width = size;
    if (canvas.height !== size) canvas.height = size;
  };
  sizeCanvas();

  let frame = 0;
  let retries = 0;
  const paint = (): void => {
    sizeCanvas();
    context.reset();
    try {
      const transform = context.drawElementImage(host, 0, 0);
      if (transform && host.style.transform !== transform.toString()) host.style.transform = transform.toString();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'InvalidStateError' && retries++ < 3) {
        requestPaint();
      } else {
        onError();
      }
      return;
    }
    retries = 0;
    onPaint();
  };
  const requestPaint = (): void => {
    if (canvas.requestPaint) canvas.requestPaint();
    else if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
    }
  };

  host.setAttribute('drawable', '');
  host.before(canvas);
  // Reparent the same DOM so scripts, focus, and scroll position carry over.
  movePreviewHost(host, canvas, null);
  canvas.addEventListener('paint', paint);
  const disposeImages = shadow && prepareCanvasImages(shadow);
  // Chrome needs a wheel listener on the drawable canvas itself to route
  // native wheel input through its shadow DOM instead of scrolling the Lab.
  canvas.addEventListener('wheel', requestPaint, { passive: false });
  shadow?.addEventListener('load', requestPaint, true);
  shadow?.addEventListener('loadeddata', requestPaint, true);
  shadow?.addEventListener('playing', requestPaint, true);
  shadow?.addEventListener('seeked', requestPaint, true);
  shadow?.addEventListener('timeupdate', requestPaint, true);
  shadow?.addEventListener('scroll', requestPaint, true);
  requestPaint();

  return {
    requestPaint,
    dispose(): void {
      cancelAnimationFrame(frame);
      canvas.removeEventListener('paint', paint);
      canvas.removeEventListener('wheel', requestPaint);
      shadow?.removeEventListener('load', requestPaint, true);
      shadow?.removeEventListener('loadeddata', requestPaint, true);
      shadow?.removeEventListener('playing', requestPaint, true);
      shadow?.removeEventListener('seeked', requestPaint, true);
      shadow?.removeEventListener('timeupdate', requestPaint, true);
      shadow?.removeEventListener('scroll', requestPaint, true);
      disposeImages?.();
      canvas.clearElementGeometry?.(host);
      host.style.transform = originalTransform;
      movePreviewHost(host, parent, canvas);
      host.removeAttribute('drawable');
      canvas.remove();
    },
  };
}
