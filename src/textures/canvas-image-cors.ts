/** Request remote sticker images in CORS mode while they are rendered to canvas. */
export function prepareCanvasImages(shadow: ShadowRoot): () => void {
  const doc = shadow.ownerDocument;
  const added = new WeakMap<HTMLImageElement, string>();
  const failed = new WeakMap<HTMLImageElement, Set<string>>();

  const prepare = (image: HTMLImageElement, source: string | null): void => {
    if (!source || image.hasAttribute('crossorigin')) return;
    const url = URL.parse(source, doc.baseURI);
    if (!url || url.origin === doc.location.origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
    if (failed.get(image)?.has(url.href)) return;
    added.set(image, url.href);
    image.crossOrigin = 'anonymous';
  };

  const onLoad = ({ target }: Event): void => {
    if (target instanceof HTMLImageElement) prepare(target, target.currentSrc);
  };
  const onError = ({ target }: Event): void => {
    if (!(target instanceof HTMLImageElement) || target.getAttribute('crossorigin') !== 'anonymous') return;
    const originalSource = added.get(target);
    if (!originalSource) return;
    // Restore normal HTML loading if a server declines CORS. The native
    // canvas capture still omits any pixels it cannot read.
    added.delete(target);
    const failedSources = failed.get(target) ?? new Set<string>();
    failedSources.add(target.currentSrc || originalSource);
    failed.set(target, failedSources);
    target.removeAttribute('crossorigin');
  };

  shadow.addEventListener('load', onLoad, true);
  shadow.addEventListener('error', onError, true);
  for (const image of shadow.querySelectorAll('img')) {
    // Let the browser choose responsive image candidates before upgrading them.
    const source = !image.srcset && image.parentElement?.localName !== 'picture' ? image.getAttribute('src') : null;
    prepare(image, image.currentSrc || source);
  }

  return () => {
    shadow.removeEventListener('load', onLoad, true);
    shadow.removeEventListener('error', onError, true);
    for (const image of shadow.querySelectorAll<HTMLImageElement>('img[crossorigin="anonymous"]')) {
      if (added.has(image)) image.removeAttribute('crossorigin');
    }
  };
}
