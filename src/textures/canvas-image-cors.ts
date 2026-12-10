type StickerImage = HTMLImageElement | SVGImageElement;

function isStickerImage(element: EventTarget | null): element is StickerImage {
  return element instanceof HTMLImageElement || element instanceof SVGImageElement;
}

function imageSource(image: StickerImage): string | null {
  if (image instanceof SVGImageElement) return image.href.baseVal;
  // Let the browser choose responsive image candidates before upgrading them.
  return image.currentSrc || (!image.srcset && image.parentElement?.localName !== 'picture' ? image.getAttribute('src') : null);
}

/** Request remote sticker images in CORS mode while they are rendered to canvas. */
export function prepareCanvasImages(shadow: ShadowRoot): () => void {
  const doc = shadow.ownerDocument;
  const added = new WeakMap<StickerImage, string>();
  const failed = new WeakMap<StickerImage, Set<string>>();

  const prepare = (image: StickerImage): void => {
    const source = imageSource(image);
    if (!source || image.hasAttribute('crossorigin')) return;
    const url = URL.parse(source, doc.baseURI);
    if (!url || url.origin === doc.location.origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
    if (failed.get(image)?.has(url.href)) return;
    added.set(image, url.href);
    image.setAttribute('crossorigin', 'anonymous');
  };

  const onLoad = ({ target }: Event): void => {
    if (isStickerImage(target)) prepare(target);
  };
  const onError = ({ target }: Event): void => {
    if (!isStickerImage(target) || target.getAttribute('crossorigin') !== 'anonymous') return;
    const originalSource = added.get(target);
    if (!originalSource) return;
    // Restore normal HTML loading if a server declines CORS. The native
    // canvas capture still omits any pixels it cannot read.
    added.delete(target);
    const failedSources = failed.get(target) ?? new Set<string>();
    const source = imageSource(target);
    failedSources.add((source && URL.parse(source, doc.baseURI)?.href) || originalSource);
    failed.set(target, failedSources);
    target.removeAttribute('crossorigin');
  };

  shadow.addEventListener('load', onLoad, true);
  shadow.addEventListener('error', onError, true);
  for (const image of shadow.querySelectorAll('img, image')) {
    if (isStickerImage(image)) prepare(image);
  }

  return () => {
    shadow.removeEventListener('load', onLoad, true);
    shadow.removeEventListener('error', onError, true);
    for (const image of shadow.querySelectorAll('[crossorigin="anonymous"]')) {
      if (isStickerImage(image) && added.has(image)) image.removeAttribute('crossorigin');
    }
  };
}
