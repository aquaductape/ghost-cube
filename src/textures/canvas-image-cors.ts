type StickerMedia = HTMLImageElement | SVGImageElement | HTMLVideoElement;

function isStickerMedia(element: EventTarget | null): element is StickerMedia {
  return element instanceof HTMLImageElement
    || element instanceof SVGImageElement
    || element instanceof HTMLVideoElement;
}

function mediaSources(media: StickerMedia): string[] {
  if (media instanceof SVGImageElement) return media.href.baseVal ? [media.href.baseVal] : [];
  if (media instanceof HTMLVideoElement) {
    const urls: string[] = [];
    if (media.currentSrc) urls.push(media.currentSrc);
    const attrSrc = media.getAttribute('src');
    if (attrSrc) urls.push(attrSrc);
    for (const srcEl of media.querySelectorAll('source[src]')) {
      const s = srcEl.getAttribute('src');
      if (s) urls.push(s);
    }
    const poster = media.getAttribute('poster');
    if (poster) urls.push(poster);
    return urls;
  }
  // Let the browser choose responsive image candidates before upgrading them.
  const src = media.currentSrc
    || (!media.srcset && media.parentElement?.localName !== 'picture' ? media.getAttribute('src') : null);
  return src ? [src] : [];
}

function hasLaterSourceSibling(sourceEl: HTMLSourceElement): boolean {
  let next = sourceEl.nextElementSibling;
  while (next) {
    if (next instanceof HTMLSourceElement && next.getAttribute('src')) return true;
    next = next.nextElementSibling;
  }
  return false;
}

function reloadVideo(video: HTMLVideoElement): void {
  const shouldPlay = !video.paused || video.autoplay;
  const resumeAt = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : 0;
  video.load();
  if (resumeAt > 0) {
    video.addEventListener('loadedmetadata', () => {
      try {
        if (video.duration && resumeAt < video.duration) video.currentTime = resumeAt;
      } catch { /* ignore seek before seekable */ }
    }, { once: true });
  }
  if (shouldPlay) {
    void video.play().catch(() => {});
  }
}

/** Request remote sticker images and videos in CORS mode while they are rendered to canvas. */
export function prepareCanvasImages(shadow: ShadowRoot): () => void {
  const doc = shadow.ownerDocument;
  const added = new WeakMap<StickerMedia, string>();
  const failed = new WeakMap<StickerMedia, Set<string>>();

  const prepare = (media: StickerMedia): void => {
    if (media.hasAttribute('crossorigin')) return;
    const failedForMedia = failed.get(media);
    let remoteHref: string | null = null;
    for (const source of mediaSources(media)) {
      const url = URL.parse(source, doc.baseURI);
      if (!url || url.origin === doc.location.origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
        continue;
      }
      if (failedForMedia?.has(url.href)) continue;
      remoteHref = url.href;
      break;
    }
    if (!remoteHref) return;
    added.set(media, remoteHref);
    media.setAttribute('crossorigin', 'anonymous');
    // Video elements read `crossorigin` when resource selection runs; reload if already started.
    if (media instanceof HTMLVideoElement && media.networkState !== HTMLMediaElement.NETWORK_EMPTY) {
      reloadVideo(media);
    }
  };

  const onLoad = ({ target }: Event): void => {
    if (isStickerMedia(target)) prepare(target);
  };
  const onError = ({ target }: Event): void => {
    let media: StickerMedia | null = null;
    if (target instanceof HTMLSourceElement && target.parentElement instanceof HTMLVideoElement) {
      if (hasLaterSourceSibling(target)) return;
      media = target.parentElement;
    } else if (isStickerMedia(target)) {
      media = target;
    }
    if (!media || media.getAttribute('crossorigin') !== 'anonymous') return;
    const originalSource = added.get(media);
    if (!originalSource) return;
    // Restore normal HTML loading if a server declines CORS. The native
    // canvas capture still omits any pixels it cannot read.
    added.delete(media);
    const failedSources = failed.get(media) ?? new Set<string>();
    failedSources.add(originalSource);
    for (const source of mediaSources(media)) {
      const parsed = URL.parse(source, doc.baseURI);
      if (parsed) failedSources.add(parsed.href);
    }
    failed.set(media, failedSources);
    media.removeAttribute('crossorigin');
    if (media instanceof HTMLVideoElement) {
      reloadVideo(media);
    }
  };

  shadow.addEventListener('load', onLoad, true);
  shadow.addEventListener('loadstart', onLoad, true);
  shadow.addEventListener('error', onError, true);
  for (const media of shadow.querySelectorAll('img, image, video')) {
    if (isStickerMedia(media)) prepare(media);
  }

  return () => {
    shadow.removeEventListener('load', onLoad, true);
    shadow.removeEventListener('loadstart', onLoad, true);
    shadow.removeEventListener('error', onError, true);
    for (const media of shadow.querySelectorAll('[crossorigin="anonymous"]')) {
      if (isStickerMedia(media) && added.has(media)) media.removeAttribute('crossorigin');
    }
  };
}
