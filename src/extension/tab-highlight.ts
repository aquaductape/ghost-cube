// Picker Tab Highlight (Frame: Black+White dual stroke · Frame Blink · ▶ / ▷).
// Frame 0 (ON) is painted before the picker opens; after the dialog has animated onto screen
// (~450ms settle), the intro 3× blink runs (OFF/ON pulses long enough for Chrome's picker list
// to render every flash) before settling into a steady 900ms repeat.

const HL_DIALOG_SETTLE_MS = 450;
const HL_INTRO_STEPS: readonly { readonly phase: 0 | 1; readonly ms: number }[] = [
  { phase: 1, ms: 220 },
  { phase: 0, ms: 260 },
  { phase: 1, ms: 220 },
  { phase: 0, ms: 260 },
  { phase: 1, ms: 220 },
  { phase: 0, ms: 900 },
];
const HL_STEADY_MS = 900;
const HL_MAX_DURATION_MS = 60000;

export interface ActiveTabHighlight {
  readonly tabId: number;
  framedUrl: string;
  plainUrl: string;
  knownInitialIconUrls: Set<string>;
  faviconStopped: boolean;
  started: boolean;
  animating: boolean;
  cancelWait: (() => void) | null;
  timerId: ReturnType<typeof setTimeout> | null;
  maxTimerId: ReturnType<typeof setTimeout> | null;
  stepIndex: number;
  phase: 0 | 1;
  stopped: boolean;
}

interface PageHighlightState {
  origTitle: string;
  lastSetTitle: string | null;
  phase: 0 | 1;
  savedIcons: { el: Element; parent: ParentNode | null; nextSibling: ChildNode | null }[];
  detached: boolean;
  faviconStopped: boolean;
  writingTitle: boolean;
  writingIcon: boolean;
  titleObserver: MutationObserver | null;
  iconObserver: MutationObserver | null;
  allowPageFaviconAndStop?: (pageInsertedNewLink: boolean) => void;
}

interface HighlightWindow extends Window {
  __ghostPickHL?: PageHighlightState;
}

let activeHighlight: ActiveTabHighlight | null = null;

function isCapturableUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

export function getActiveHighlightTabId(): number | null {
  return activeHighlight ? activeHighlight.tabId : null;
}

function roundRectPath2D(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBitmapCentered(
  ctx: OffscreenCanvasRenderingContext2D,
  bitmap: ImageBitmap,
  x: number,
  y: number,
  size: number,
): void {
  const bw = Math.max(1, bitmap.width || size);
  const bh = Math.max(1, bitmap.height || size);
  const scale = Math.min(size / bw, size / bh);
  const dw = bw * scale;
  const dh = bh * scale;
  ctx.drawImage(bitmap, x + (size - dw) * 0.5, y + (size - dh) * 0.5, dw, dh);
}

function drawFallbackGlobe(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  const s = size / 64;
  ctx.scale(s, s);
  ctx.strokeStyle = '#8b9198';
  ctx.lineWidth = 4.5;
  ctx.beginPath(); ctx.arc(32, 32, 24, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.ellipse(32, 32, 11, 24, 0, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(8, 32); ctx.lineTo(56, 32); ctx.stroke();
  ctx.restore();
}

function drawBlackWhiteFrame(ctx: OffscreenCanvasRenderingContext2D): void {
  // Dual-contrast outer black + inner white rounded-square frame (visible on dark or light Chrome themes)
  const outerW = 5;
  const innerW = 6;
  roundRectPath2D(ctx, outerW / 2, outerW / 2, 64 - outerW, 64 - outerW, 14);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = outerW;
  ctx.stroke();

  const inset = outerW + innerW / 2 - 0.5;
  roundRectPath2D(ctx, inset, inset, 64 - inset * 2, 64 - inset * 2, 10);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = innerW;
  ctx.stroke();
}

async function offscreenToPngDataUrl(canvas: OffscreenCanvas): Promise<string> {
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:image/png;base64,${btoa(bin)}`;
}

async function fetchFaviconBitmap(candidates: readonly string[]): Promise<{ bitmap: ImageBitmap | null; url: string }> {
  if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function') return { bitmap: null, url: '' };
  const seen = new Set<string>();
  for (const rawUrl of candidates) {
    if (!rawUrl || typeof rawUrl !== 'string') continue;
    if (rawUrl.startsWith('data:image/png') || seen.has(rawUrl)) continue;
    seen.add(rawUrl);
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const t = controller ? setTimeout(() => controller.abort(), 900) : null;
      const resp = await fetch(rawUrl, controller ? { signal: controller.signal } : undefined);
      if (t !== null) clearTimeout(t);
      if (!resp.ok) continue;
      const blob = await resp.blob();
      if (!blob || blob.size === 0) continue;
      if (/svg/i.test(blob.type)) continue; // createImageBitmap in SW rejects SVG blobs; try ICO/PNG fallback
      const bitmap = await createImageBitmap(blob);
      return { bitmap, url: rawUrl };
    } catch {
      // Try next candidate
    }
  }
  return { bitmap: null, url: '' };
}

async function collectFaviconCandidates(tabId: number, hintUrl = ''): Promise<string[]> {
  const urls: string[] = [];
  if (hintUrl && !hintUrl.startsWith('data:image/png')) urls.push(hintUrl);

  let tabUrl = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.favIconUrl && !tab.favIconUrl.startsWith('data:image/png')) urls.push(tab.favIconUrl);
    tabUrl = tab?.url || '';
  } catch { /* ignore */ }

  // Inspect page DOM for non-SVG icon links (covers sites where tab.favIconUrl isn't populated yet).
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (): string[] => {
        const out: string[] = [];
        document.querySelectorAll<HTMLLinkElement>('link[rel*="icon"]').forEach((el) => {
          if (el.id === '__ghost_pick_icon__') return;
          const href = el.href;
          if (href && !href.startsWith('data:image/png')) out.push(href);
        });
        return out;
      },
    });
    if (Array.isArray(res?.result)) {
      for (const u of res.result) {
        if (typeof u === 'string') urls.push(u);
      }
    }
  } catch { /* ignore */ }

  if (isCapturableUrl(tabUrl)) {
    try {
      urls.push(new URL('/favicon.ico', tabUrl).href);
    } catch { /* ignore */ }
  }
  return urls;
}

async function buildHighlightIcons(tabId: number, hintUrl = ''): Promise<{
  framedUrl: string;
  plainUrl: string;
  sourceIconUrl: string;
  knownInitialIconUrls: Set<string>;
}> {
  const candidates = await collectFaviconCandidates(tabId, hintUrl);
  const knownInitialIconUrls = new Set(
    candidates.filter((u) => typeof u === 'string' && u && !u.startsWith('data:image/png')),
  );
  if (typeof OffscreenCanvas !== 'function') {
    return { framedUrl: '', plainUrl: '', sourceIconUrl: '', knownInitialIconUrls };
  }
  const { bitmap, url: sourceIconUrl } = await fetchFaviconBitmap(candidates);
  if (sourceIconUrl) knownInitialIconUrls.add(sourceIconUrl);

  try {
    const framedCanvas = new OffscreenCanvas(64, 64);
    const fctx = framedCanvas.getContext('2d');
    if (!fctx) return { framedUrl: '', plainUrl: '', sourceIconUrl: '', knownInitialIconUrls };
    fctx.clearRect(0, 0, 64, 64);
    if (bitmap) {
      drawBitmapCentered(fctx, bitmap, 12, 12, 40);
    } else {
      drawFallbackGlobe(fctx, 12, 12, 40);
    }
    drawBlackWhiteFrame(fctx);
    const framedUrl = await offscreenToPngDataUrl(framedCanvas);

    let plainUrl = '';
    if (bitmap) {
      const plainCanvas = new OffscreenCanvas(64, 64);
      const pctx = plainCanvas.getContext('2d');
      if (pctx) {
        pctx.clearRect(0, 0, 64, 64);
        drawBitmapCentered(pctx, bitmap, 0, 0, 64);
        plainUrl = await offscreenToPngDataUrl(plainCanvas);
      }
    }
    return { framedUrl, plainUrl, sourceIconUrl, knownInitialIconUrls };
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      try { bitmap.close(); } catch { /* ignore */ }
    }
  }
}

async function applyTabHighlightStep(
  tabId: number,
  phase: 0 | 1,
  framedUrl: string,
  plainUrl: string,
  faviconStopped = false,
): Promise<boolean> {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (ph: 0 | 1, fUrl: string, pUrl: string, stopFav: boolean): { faviconStopped: boolean } => {
        const PREFIX_RE = /^[▶▷]\s+/;
        const head = document.head || document.documentElement;
        if (!head) return { faviconStopped: stopFav };

        const isIconLink = (node: Node): node is HTMLLinkElement => (
          node instanceof HTMLLinkElement
          && node.id !== '__ghost_pick_icon__'
          && /\bicon\b/i.test(node.rel || '')
        );

        const win = window as HighlightWindow;
        let hl = win.__ghostPickHL;
        if (!hl) {
          const savedIcons: { el: Element; parent: ParentNode | null; nextSibling: ChildNode | null }[] = [];
          document.querySelectorAll('link[rel*="icon"]').forEach((el) => {
            if (el.id === '__ghost_pick_icon__') return;
            savedIcons.push({ el, parent: el.parentNode, nextSibling: el.nextSibling });
          });
          const created: PageHighlightState = {
            origTitle: (document.title || location.hostname || 'Tab').replace(PREFIX_RE, ''),
            lastSetTitle: null,
            phase: ph,
            savedIcons,
            detached: false,
            faviconStopped: Boolean(stopFav),
            writingTitle: false,
            writingIcon: false,
            titleObserver: null,
            iconObserver: null,
          };
          hl = created;

          // Instantly merge page title updates (e.g. "Google" -> "GoogleA" => "▶ GoogleA").
          const mergeLiveTitle = (): void => {
            if (created.writingTitle) return;
            const cur = document.title || '';
            if (created.lastSetTitle !== null && cur === created.lastSetTitle) return;
            const clean = cur.replace(PREFIX_RE, '');
            created.origTitle = clean;
            const merged = (created.phase === 0 ? '▶ ' : '▷ ') + clean;
            if (cur !== merged) {
              created.writingTitle = true;
              try {
                document.title = merged;
                created.lastSetTitle = merged;
              } finally {
                if (created.titleObserver) created.titleObserver.takeRecords();
                created.writingTitle = false;
              }
            } else {
              created.lastSetTitle = merged;
            }
          };

          const titleObs = new MutationObserver((mutations) => {
            if (created.writingTitle) return;
            for (const m of mutations) {
              if (
                m.target.nodeName === 'TITLE'
                || m.target.parentNode?.nodeName === 'TITLE'
                || Array.from(m.addedNodes).some((n) => n.nodeName === 'TITLE')
              ) {
                mergeLiveTitle();
                break;
              }
            }
          });
          titleObs.observe(head, { childList: true, subtree: true, characterData: true });
          created.titleObserver = titleObs;

          // If the page updates its own favicon, immediately allow it and stop animating the favicon.
          const allowPageFaviconAndStop = (pageInsertedNewLink: boolean): void => {
            if (created.faviconStopped) return;
            created.faviconStopped = true;
            if (created.iconObserver) {
              try { created.iconObserver.disconnect(); } catch { /* ignore */ }
              created.iconObserver = null;
            }
            created.writingIcon = true;
            try {
              document.getElementById('__ghost_pick_icon__')?.remove();
              if (created.detached && !pageInsertedNewLink) {
                for (const item of created.savedIcons) {
                  try {
                    if (item.parent) item.parent.insertBefore(item.el, item.nextSibling || null);
                  } catch { /* ignore */ }
                }
              }
              created.detached = false;
            } finally {
              created.writingIcon = false;
            }
          };
          created.allowPageFaviconAndStop = allowPageFaviconAndStop;

          const iconObs = new MutationObserver((mutations) => {
            if (created.writingIcon || created.faviconStopped) return;
            for (const m of mutations) {
              if (m.type === 'childList') {
                for (const n of m.addedNodes) {
                  if (isIconLink(n)) {
                    allowPageFaviconAndStop(true);
                    return;
                  }
                }
              } else if (m.type === 'attributes' && isIconLink(m.target)) {
                const alreadyInDoc = Boolean(m.target.isConnected);
                allowPageFaviconAndStop(alreadyInDoc);
                return;
              }
            }
          });
          iconObs.observe(head, { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'rel'] });
          for (const item of savedIcons) {
            try {
              iconObs.observe(item.el, { attributes: true, attributeFilter: ['href', 'rel'] });
            } catch { /* ignore */ }
          }
          created.iconObserver = iconObs;

          win.__ghostPickHL = created;
        }

        if (stopFav && !hl.faviconStopped && typeof hl.allowPageFaviconAndStop === 'function') {
          const hasLivePageIcon = Array.from(document.querySelectorAll('link[rel*="icon"]'))
            .some((el) => el.id !== '__ghost_pick_icon__');
          hl.allowPageFaviconAndStop(hasLivePageIcon);
        }

        // Preserve & merge any title change that occurred since the last step.
        hl.phase = ph;
        const curTitle = document.title || '';
        if (hl.lastSetTitle !== null && curTitle !== hl.lastSetTitle) {
          hl.origTitle = curTitle.replace(PREFIX_RE, '');
        }
        const nextTitle = (ph === 0 ? '▶ ' : '▷ ') + hl.origTitle;
        hl.writingTitle = true;
        try {
          document.title = nextTitle;
          hl.lastSetTitle = nextTitle;
        } finally {
          if (hl.titleObserver) hl.titleObserver.takeRecords();
          hl.writingTitle = false;
        }

        if (!hl.faviconStopped) {
          const targetHref = ph === 0 ? fUrl : pUrl;
          hl.writingIcon = true;
          try {
            const existing = document.getElementById('__ghost_pick_icon__');
            if (existing) existing.remove();

            if (targetHref) {
              if (!hl.detached) {
                for (const item of hl.savedIcons) {
                  try { item.el.remove(); } catch { /* ignore */ }
                }
                hl.detached = true;
              }
              const link = document.createElement('link');
              link.id = '__ghost_pick_icon__';
              link.rel = 'icon';
              link.type = 'image/png';
              link.href = targetHref;
              head.appendChild(link);
            } else if (hl.detached) {
              // OFF frame when original icon was non-decodable (e.g. SVG): temporarily restore original icon links.
              for (const item of hl.savedIcons) {
                try {
                  if (item.parent) item.parent.insertBefore(item.el, item.nextSibling || null);
                } catch { /* ignore */ }
              }
              hl.detached = false;
            }
          } finally {
            if (hl.iconObserver) hl.iconObserver.takeRecords();
            hl.writingIcon = false;
          }
        }

        return { faviconStopped: hl.faviconStopped };
      },
      args: [phase, framedUrl, plainUrl, faviconStopped],
    });
    return Boolean(res?.result?.faviconStopped);
  } catch {
    // Tab not scriptable yet (e.g. mid-redirect or restricted URL).
    return faviconStopped;
  }
}

async function restoreTabHighlightDom(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const PREFIX_RE = /^[▶▷]\s+/;
        const win = window as HighlightWindow;
        const hl = win.__ghostPickHL;
        if (hl) {
          if (hl.titleObserver) {
            try { hl.titleObserver.disconnect(); } catch { /* ignore */ }
          }
          if (hl.iconObserver) {
            try { hl.iconObserver.disconnect(); } catch { /* ignore */ }
          }
          hl.writingIcon = true;
          const existing = document.getElementById('__ghost_pick_icon__');
          if (existing) existing.remove();
          if (hl.detached && !hl.faviconStopped) {
            for (const item of hl.savedIcons) {
              try {
                if (item.parent) item.parent.insertBefore(item.el, item.nextSibling || null);
              } catch { /* ignore */ }
            }
          }
          hl.writingTitle = true;
          const curTitle = document.title || '';
          const clean = curTitle === hl.lastSetTitle
            ? hl.origTitle
            : curTitle.replace(PREFIX_RE, '');
          document.title = clean;
          delete win.__ghostPickHL;
        } else {
          document.getElementById('__ghost_pick_icon__')?.remove();
          if (PREFIX_RE.test(document.title || '')) {
            document.title = document.title.replace(PREFIX_RE, '');
          }
        }
      },
    });
  } catch {
    // Tab closed or non-scriptable.
  }
}

export function stopTabHighlight(tabId: number | null = null, { restore = true } = {}): void {
  const hl = activeHighlight;
  if (!hl) return;
  if (tabId !== null && hl.tabId !== tabId) return;
  activeHighlight = null;
  hl.stopped = true;
  if (typeof hl.cancelWait === 'function') {
    try { hl.cancelWait(); } catch { /* ignore */ }
    hl.cancelWait = null;
  }
  if (hl.timerId !== null) clearTimeout(hl.timerId);
  if (hl.maxTimerId !== null) clearTimeout(hl.maxTimerId);
  if (restore && hl.started) {
    void restoreTabHighlightDom(hl.tabId);
  }
}

async function waitForTabReady(hl: ActiveTabHighlight, maxWaitMs = 1200): Promise<void> {
  if (hl.stopped) return;
  const tabId = hl.tabId;
  const isReadyTab = (t: chrome.tabs.Tab | undefined): boolean => Boolean(
    t && (
      t.status === 'complete'
      || (t.favIconUrl && !t.favIconUrl.startsWith('data:image/png') && t.title && t.title !== t.url)
    ),
  );
  try {
    const t = await chrome.tabs.get(tabId);
    if (isReadyTab(t)) return;
  } catch {
    return;
  }
  if (hl.stopped) return;

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      hl.cancelWait = null;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      chrome.tabs.onRemoved.removeListener(onRem);
      resolve();
    };
    const onUpd = (id: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab): void => {
      if (id !== tabId) return;
      if (changeInfo.status === 'complete' || isReadyTab(tab)) finish();
    };
    const onRem = (id: number): void => {
      if (id === tabId) finish();
    };
    hl.cancelWait = finish;
    const timer = setTimeout(finish, maxWaitMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.onRemoved.addListener(onRem);
  });
}

export async function prepareTabHighlight(tabId: number): Promise<ActiveTabHighlight | null> {
  stopTabHighlight(null, { restore: true });
  const hl: ActiveTabHighlight = {
    tabId,
    framedUrl: '',
    plainUrl: '',
    knownInitialIconUrls: new Set(),
    faviconStopped: false,
    started: false,
    animating: false,
    cancelWait: null,
    timerId: null,
    maxTimerId: null,
    stepIndex: 0,
    phase: 0,
    stopped: false,
  };
  activeHighlight = hl;
  hl.maxTimerId = setTimeout(() => stopTabHighlight(tabId, { restore: true }), HL_MAX_DURATION_MS);

  // Wait for the newly opened tab to load its real title & favicon before opening the picker
  // so frame 1 of the dialog shows the real framed favicon + ▶ Title instead of a generic globe.
  await waitForTabReady(hl, 1300);
  if (hl.stopped || activeHighlight !== hl) return null;

  let initialFav = '';
  try {
    const t = await chrome.tabs.get(tabId);
    if (t?.favIconUrl && !t.favIconUrl.startsWith('data:image/png')) {
      initialFav = t.favIconUrl;
    }
  } catch { /* ignore */ }
  if (hl.stopped || activeHighlight !== hl) return null;

  const icons = await buildHighlightIcons(tabId, initialFav);
  if (hl.stopped || activeHighlight !== hl) return null;
  hl.framedUrl = icons.framedUrl;
  hl.plainUrl = icons.plainUrl;
  hl.knownInitialIconUrls = icons.knownInitialIconUrls;
  hl.started = true;

  // Paint initial Frame ON + ▶ prefix BEFORE the picker opens (do NOT start blinking until the dialog opens).
  const favStopped = await applyTabHighlightStep(tabId, 0, hl.framedUrl, hl.plainUrl, false);
  if (favStopped) hl.faviconStopped = true;
  if (hl.stopped || activeHighlight !== hl) return null;
  return hl;
}

export function beginTabHighlightAnimation(hl: ActiveTabHighlight | null): void {
  if (!hl || hl.stopped || hl.animating || activeHighlight !== hl) return;
  hl.animating = true;
  hl.stepIndex = -1;

  const scheduleNext = (delayMs: number): void => {
    hl.timerId = setTimeout(() => {
      if (hl.stopped || activeHighlight !== hl) return;
      hl.stepIndex++;
      let nextDelay = HL_STEADY_MS;
      if (hl.stepIndex < HL_INTRO_STEPS.length) {
        const step = HL_INTRO_STEPS[hl.stepIndex];
        hl.phase = step.phase;
        nextDelay = step.ms;
      } else {
        hl.phase = hl.phase === 0 ? 1 : 0;
        nextDelay = HL_STEADY_MS;
      }
      void applyTabHighlightStep(
        hl.tabId,
        hl.phase,
        hl.faviconStopped ? '' : hl.framedUrl,
        hl.faviconStopped ? '' : hl.plainUrl,
        hl.faviconStopped,
      ).then((stoppedNow) => {
        if (stoppedNow && activeHighlight === hl) hl.faviconStopped = true;
      });
      scheduleNext(nextDelay);
    }, delayMs);
  };

  // Let Chrome's native picker sheet finish appearing on screen (~450ms) so the intro 3× blink is clearly visible.
  scheduleNext(HL_DIALOG_SETTLE_MS);
}

export async function handleActiveHighlightTabUpdate(
  tabId: number,
  changeInfo: chrome.tabs.OnUpdatedInfo,
): Promise<void> {
  const hl = activeHighlight;
  if (!hl || hl.stopped || !hl.started || hl.tabId !== tabId) return;

  // If the page updates its favicon to a genuinely new URL (not one of its initial load candidates),
  // allow the page's favicon and stop animating the favicon (while keeping the ▶ / ▷ title highlight running).
  const newFav = typeof changeInfo.favIconUrl === 'string' ? changeInfo.favIconUrl : '';
  if (
    !hl.faviconStopped
    && newFav
    && !newFav.startsWith('data:image/png')
    && !hl.knownInitialIconUrls.has(newFav)
  ) {
    hl.faviconStopped = true;
    await applyTabHighlightStep(hl.tabId, hl.phase, '', '', true);
    return;
  }

  // If the page finishes a navigation/redirect while the picker is open, re-apply the current highlight step.
  if (changeInfo.status === 'complete') {
    await applyTabHighlightStep(
      hl.tabId,
      hl.phase,
      hl.faviconStopped ? '' : hl.framedUrl,
      hl.faviconStopped ? '' : hl.plainUrl,
      hl.faviconStopped,
    );
  }
}
