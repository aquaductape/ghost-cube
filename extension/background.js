// Ghost Cube Live Tab Bridge — MV3 background service worker.
// Maintains the bound target tab and dispatches forwarded pointer, wheel, and
// keyboard events using EITHER:
//   - 'dom' mode: chrome.scripting content agent (no Chrome debugging banner)
//   - 'cdp' mode: chrome.debugger CDP Input.dispatch* (full native isTrusted:true fidelity)

const VERSION = '0.4.8';
const MODE_STORAGE_KEY = 'ghost-live-input-mode-v2';
const CAST_APP_URL_KEY = 'ghost-cast-app-url-v1';
const DEFAULT_CAST_APP_URL = 'https://aquaductape.github.io/ghost-cube/';
const SQUARE_VIEWPORT_DEFAULT_SIZE = 900;
const SQUARE_VIEWPORT_MIN = 360;
const SQUARE_VIEWPORT_MAX = 1440;

const pagePorts = new Map(); // port -> tabId (Ghost Cube tab)
const popupPorts = new Set();
let offscreenPort = null;
let offscreenWaiters = [];

// Standalone extension-to-phone WebRTC cast state (no desktop Ghost Cube tab needed).
let castActive = false;
let castTabId = null;
let castAppUrl = DEFAULT_CAST_APP_URL;
let castState = 'idle'; // 'idle' | 'waiting' | 'connecting' | 'connected' | 'error'
let castCreds = null;
let castUrl = null;
let castRelays = 0;
let castError = null;
let castErrorDetails = null;
let pendingManualOfferResolvers = [];
let pendingManualAnswerResolvers = [];
let nextPopupStreamReqId = 1;
const pendingPopupStreamResolvers = new Map();

void chrome.storage.local.get(CAST_APP_URL_KEY).then((res) => {
  const saved = res?.[CAST_APP_URL_KEY];
  if (typeof saved === 'string' && /^https?:\/\//i.test(saved.trim())) {
    castAppUrl = saved.trim();
  }
}).catch(() => {});

let inputMode = 'cdp'; // 'cdp' | 'dom' (CDP is default for native fidelity)
let boundTabId = null;
let streamingActive = false;
let cdpAttachedTabId = null;
let cdpAttaching = null;
let squareViewport = true;
let squareViewportSize = SQUARE_VIEWPORT_DEFAULT_SIZE;
let squareAppliedTabId = null;
let squareAppliedSize = 0;
let squareResyncTimer = null;
let squareResyncSeq = 0;
let boundTabWasActivated = false;
let lastError = null;
const viewportCache = new Map(); // tabId -> { w, h, ts }
const viewportRefreshing = new Set();

// Automatic captured-tab detection state
let capturePicking = false;
let capturePickStartedAt = 0;
let captureSenderTabId = null;
let captureReturnTabId = null;
let activatedDuringPickTabId = null;
let captureAutoBindUntil = 0;
let pickWaitResolver = null;
let lastNonGhostActiveTabId = null;
let recentOpenedTabId = null;
let recentOpenedAt = 0;

// ---- Picker Tab Highlight (Frame: Black+White dual stroke · Frame Blink · ▶ / ▷) ----
// Frame 0 (ON) is painted before the picker opens; after the dialog has animated onto screen
// (~450ms settle), the intro 3× blink runs (OFF/ON pulses long enough for Chrome's picker list
// to render every flash) before settling into a steady 900ms repeat.
const HL_DIALOG_SETTLE_MS = 450;
const HL_INTRO_STEPS = [
  { phase: 1, ms: 220 },
  { phase: 0, ms: 260 },
  { phase: 1, ms: 220 },
  { phase: 0, ms: 260 },
  { phase: 1, ms: 220 },
  { phase: 0, ms: 900 },
];
const HL_STEADY_MS = 900;
const HL_MAX_DURATION_MS = 60000;

let activeHighlight = null; // { tabId, framedUrl, plainUrl, knownInitialIconUrls, faviconStopped, started, animating, cancelWait, timerId, maxTimerId, stepIndex, phase, stopped }

function roundRectPath2D(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBitmapCentered(ctx, bitmap, x, y, size) {
  const bw = Math.max(1, bitmap.width || size);
  const bh = Math.max(1, bitmap.height || size);
  const scale = Math.min(size / bw, size / bh);
  const dw = bw * scale;
  const dh = bh * scale;
  ctx.drawImage(bitmap, x + (size - dw) * 0.5, y + (size - dh) * 0.5, dw, dh);
}

function drawFallbackGlobe(ctx, x, y, size) {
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

function drawBlackWhiteFrame(ctx) {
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

async function offscreenToPngDataUrl(canvas) {
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:image/png;base64,${btoa(bin)}`;
}

async function fetchFaviconBitmap(candidates) {
  if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function') return { bitmap: null, url: '' };
  const seen = new Set();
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

async function collectFaviconCandidates(tabId, hintUrl = '') {
  const urls = [];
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
      func: () => {
        const out = [];
        document.querySelectorAll('link[rel*="icon"]').forEach((el) => {
          if (el.id === '__ghost_pick_icon__') return;
          const href = el.href;
          if (href && !href.startsWith('data:image/png')) out.push(href);
        });
        return out;
      },
    });
    if (Array.isArray(res?.result)) {
      for (const u of res.result) urls.push(u);
    }
  } catch { /* ignore */ }

  if (isCapturableUrl(tabUrl)) {
    try {
      urls.push(new URL('/favicon.ico', tabUrl).href);
    } catch { /* ignore */ }
  }
  return urls;
}

async function buildHighlightIcons(tabId, hintUrl = '') {
  const candidates = await collectFaviconCandidates(tabId, hintUrl);
  const knownInitialIconUrls = new Set(candidates.filter((u) => typeof u === 'string' && u && !u.startsWith('data:image/png')));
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

async function applyTabHighlightStep(tabId, phase, framedUrl, plainUrl, faviconStopped = false) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (ph, fUrl, pUrl, stopFav) => {
        const PREFIX_RE = /^[▶▷]\s+/;
        const head = document.head || document.documentElement;
        if (!head) return { faviconStopped: stopFav };

        const isIconLink = (node) => (
          node instanceof HTMLLinkElement
          && node.id !== '__ghost_pick_icon__'
          && /\bicon\b/i.test(node.rel || '')
        );

        let hl = window.__ghostPickHL;
        if (!hl) {
          const savedIcons = [];
          document.querySelectorAll('link[rel*="icon"]').forEach((el) => {
            if (el.id === '__ghost_pick_icon__') return;
            savedIcons.push({ el, parent: el.parentNode, nextSibling: el.nextSibling });
          });
          hl = {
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

          // Instantly merge page title updates (e.g. "Google" -> "GoogleA" => "▶ GoogleA").
          const mergeLiveTitle = () => {
            if (hl.writingTitle) return;
            const cur = document.title || '';
            if (hl.lastSetTitle !== null && cur === hl.lastSetTitle) return;
            const clean = cur.replace(PREFIX_RE, '');
            hl.origTitle = clean;
            const merged = (hl.phase === 0 ? '▶ ' : '▷ ') + clean;
            if (cur !== merged) {
              hl.writingTitle = true;
              try {
                document.title = merged;
                hl.lastSetTitle = merged;
              } finally {
                if (hl.titleObserver) hl.titleObserver.takeRecords();
                hl.writingTitle = false;
              }
            } else {
              hl.lastSetTitle = merged;
            }
          };

          const titleObs = new MutationObserver((mutations) => {
            if (hl.writingTitle) return;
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
          hl.titleObserver = titleObs;

          // If the page updates its own favicon, immediately allow it and stop animating the favicon.
          const allowPageFaviconAndStop = (pageInsertedNewLink) => {
            if (hl.faviconStopped) return;
            hl.faviconStopped = true;
            if (hl.iconObserver) {
              try { hl.iconObserver.disconnect(); } catch { /* ignore */ }
              hl.iconObserver = null;
            }
            hl.writingIcon = true;
            try {
              document.getElementById('__ghost_pick_icon__')?.remove();
              if (hl.detached && !pageInsertedNewLink) {
                for (const item of hl.savedIcons) {
                  try {
                    if (item.parent) item.parent.insertBefore(item.el, item.nextSibling || null);
                  } catch { /* ignore */ }
                }
              }
              hl.detached = false;
            } finally {
              hl.writingIcon = false;
            }
          };
          hl.allowPageFaviconAndStop = allowPageFaviconAndStop;

          const iconObs = new MutationObserver((mutations) => {
            if (hl.writingIcon || hl.faviconStopped) return;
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
          hl.iconObserver = iconObs;

          window.__ghostPickHL = hl;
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

async function restoreTabHighlightDom(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const PREFIX_RE = /^[▶▷]\s+/;
        const hl = window.__ghostPickHL;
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
          delete window.__ghostPickHL;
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

function stopTabHighlight(tabId = null, { restore = true } = {}) {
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

async function waitForTabReady(hl, maxWaitMs = 1200) {
  if (hl.stopped) return;
  const tabId = hl.tabId;
  const isReadyTab = (t) => Boolean(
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

  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      hl.cancelWait = null;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      chrome.tabs.onRemoved.removeListener(onRem);
      resolve();
    };
    const onUpd = (id, changeInfo, tab) => {
      if (id !== tabId) return;
      if (changeInfo.status === 'complete' || isReadyTab(tab)) finish();
    };
    const onRem = (id) => {
      if (id === tabId) finish();
    };
    hl.cancelWait = finish;
    const timer = setTimeout(finish, maxWaitMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.onRemoved.addListener(onRem);
  });
}

async function prepareTabHighlight(tabId) {
  stopTabHighlight(null, { restore: true });
  const hl = {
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

function beginTabHighlightAnimation(hl) {
  if (!hl || hl.stopped || hl.animating || activeHighlight !== hl) return;
  hl.animating = true;
  hl.stepIndex = -1;

  const scheduleNext = (delayMs) => {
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

async function handleActiveHighlightTabUpdate(tabId, changeInfo) {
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

chrome.storage.local.get([MODE_STORAGE_KEY]).then((res) => {
  if (res[MODE_STORAGE_KEY] === 'dom' || res[MODE_STORAGE_KEY] === 'cdp') {
    inputMode = res[MODE_STORAGE_KEY];
    if (inputMode === 'dom' && !streamingActive) {
      squareViewport = false;
    }
  }
}).catch(() => {});

function isCapturableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function summarizeTab(tab) {
  if (!tab || typeof tab.id !== 'number') return null;
  return {
    id: tab.id,
    title: tab.title || tab.url || `Tab ${tab.id}`,
    url: tab.url || '',
    favIconUrl: tab.favIconUrl || '',
  };
}

function getGhostTabIds() {
  const ids = new Set();
  for (const tid of pagePorts.values()) {
    if (typeof tid === 'number') ids.add(tid);
  }
  return ids;
}

async function listCandidateTabs(excludeTabIds = new Set()) {
  const all = await chrome.tabs.query({});
  const out = [];
  for (const tab of all) {
    if (typeof tab.id !== 'number') continue;
    if (excludeTabIds.has(tab.id)) continue;
    if (!isCapturableUrl(tab.url)) continue;
    out.push(summarizeTab(tab));
  }
  return out;
}

function clearInputQueues() {
  pendingWheel = null;
  pendingMove = null;
  inputQueue.length = 0;
  resetWheelAxisLatch();
}

async function bindTabInternal(nextId) {
  if (nextId === boundTabId) {
    await syncCdpLifecycle();
    return;
  }
  clearInputQueues();
  await detachCdp();
  boundTabId = nextId;
  boundTabWasActivated = false;
  lastError = null;
  viewportCache.clear();
  viewportRefreshing.clear();
  await syncCdpLifecycle();
}

async function isValidCandidateTab(tabId, ghostTabIds) {
  if (typeof tabId !== 'number' || ghostTabIds.has(tabId)) return false;
  try {
    const t = await chrome.tabs.get(tabId);
    return Boolean(t && isCapturableUrl(t.url || t.pendingUrl));
  } catch {
    return false;
  }
}

function getExcludedTabIds(senderTabId = null) {
  if (typeof senderTabId === 'number') return new Set([senderTabId]);
  if (typeof captureSenderTabId === 'number') return new Set([captureSenderTabId]);
  return getGhostTabIds();
}

function focusTabById(tabId) {
  if (typeof tabId !== 'number') return;
  chrome.tabs.get(tabId).then((tab) => {
    if (!tab || typeof tab.id !== 'number') return;
    void chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    if (typeof tab.windowId === 'number') {
      void chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
  }).catch(() => {});
}

function scheduleReturnFocusToSender(pickedTabId, fallbackSenderId = null) {
  const returnId = typeof captureReturnTabId === 'number'
    ? captureReturnTabId
    : (typeof fallbackSenderId === 'number' ? fallbackSenderId : captureSenderTabId);
  captureReturnTabId = null;
  if (typeof returnId !== 'number' || returnId === pickedTabId) return;
  setTimeout(() => {
    focusTabById(returnId);
  }, 80);
  // Chrome's desktopCapture/getUserMedia sometimes activates the shared tab slightly after
  // capture-started resolves; verify once more and refocus Ghost Cube if the shared tab is active.
  setTimeout(() => {
    chrome.tabs.get(returnId).then((tab) => {
      if (!tab || typeof tab.id !== 'number' || tab.active) return;
      if (typeof pickedTabId !== 'number') {
        focusTabById(returnId);
        return;
      }
      chrome.tabs.get(pickedTabId).then((picked) => {
        if (picked && picked.active) focusTabById(returnId);
      }).catch(() => {});
    }).catch(() => {});
  }, 260);
}

async function findJustFocusedActiveTab(excludedTabIds, senderWindowId) {
  try {
    const activeTabs = await chrome.tabs.query({ active: true });
    const activeCandidates = activeTabs
      .filter((t) => typeof t.id === 'number' && !excludedTabIds.has(t.id) && isCapturableUrl(t.url || t.pendingUrl))
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));

    // If Ghost Cube's own window now has a different active tab, Chrome switched straight to it.
    if (senderWindowId !== null) {
      const sameWin = activeCandidates.find((t) => t.windowId === senderWindowId);
      if (sameWin) return sameWin.id;
    }

    // Or Chrome focused a tab in another window after the picker opened.
    if (activeCandidates.length > 0 && capturePickStartedAt > 0) {
      const top = activeCandidates[0];
      if ((top.lastAccessed || 0) >= capturePickStartedAt - 250) {
        return top.id;
      }
    }
  } catch { /* ignore */ }
  return null;
}

async function waitForPickActivation(excludedTabIds, senderWindowId, maxWaitMs = 450) {
  if (activatedDuringPickTabId !== null && await isValidCandidateTab(activatedDuringPickTabId, excludedTabIds)) {
    const picked = activatedDuringPickTabId;
    activatedDuringPickTabId = null;
    return picked;
  }
  const immediate = await findJustFocusedActiveTab(excludedTabIds, senderWindowId);
  if (immediate !== null) return immediate;

  return new Promise((resolve) => {
    let done = false;
    const finish = (tabId) => {
      if (done) return;
      done = true;
      if (pickWaitResolver === onActivated) pickWaitResolver = null;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      resolve(tabId);
    };
    const onActivated = (tabId) => {
      if (typeof tabId === 'number' && !excludedTabIds.has(tabId)) {
        finish(tabId);
      }
    };
    pickWaitResolver = onActivated;
    // Also poll once mid-wait in case macOS window-focus events lagged slightly.
    const pollTimer = setTimeout(() => {
      void findJustFocusedActiveTab(excludedTabIds, senderWindowId).then((found) => {
        if (found !== null) finish(found);
      });
    }, 160);
    const timer = setTimeout(() => finish(null), maxWaitMs);
  });
}

async function autoPickCapturedTab(trackLabel = '', displaySurface = '', senderTabId = null) {
  const excludedTabIds = getExcludedTabIds(senderTabId);

  // 1. Tab activated by Chrome's getDisplayMedia picker right before capture resolved.
  if (activatedDuringPickTabId !== null && await isValidCandidateTab(activatedDuringPickTabId, excludedTabIds)) {
    const picked = activatedDuringPickTabId;
    activatedDuringPickTabId = null;
    captureAutoBindUntil = 0;
    await bindTabInternal(picked);
    scheduleReturnFocusToSender(picked);
    return;
  }

  // 2. Wait briefly (up to 450ms, resolving in ~5-30ms as soon as Chrome activates the picked tab)
  // so capture-started arriving before tabs.onActivated never guesses a wrong fallback tab.
  if (displaySurface !== 'window' && displaySurface !== 'monitor') {
    let senderWindowId = null;
    const effSenderId = typeof senderTabId === 'number' ? senderTabId : captureSenderTabId;
    if (typeof effSenderId === 'number') {
      try {
        const senderTab = await chrome.tabs.get(effSenderId);
        if (typeof senderTab?.windowId === 'number') senderWindowId = senderTab.windowId;
      } catch { /* ignore */ }
    }
    const picked = await waitForPickActivation(excludedTabIds, senderWindowId, 450);
    if (picked !== null && await isValidCandidateTab(picked, excludedTabIds)) {
      captureAutoBindUntil = 0;
      await bindTabInternal(picked);
      scheduleReturnFocusToSender(picked);
      return;
    }
  }

  // 3. Title match against trackLabel when browser exposes a human title.
  const allTabs = await chrome.tabs.query({});
  const candidates = allTabs.filter((t) => typeof t.id === 'number' && !excludedTabIds.has(t.id) && isCapturableUrl(t.url || t.pendingUrl));
  const cleanLabel = (trackLabel || '').trim().toLowerCase();
  if (cleanLabel && !/^(?:web-contents-media-stream:|window:|screen:|monitor:|tab:|canvas)/i.test(cleanLabel)) {
    const match = candidates.find((t) => {
      const title = (t.title || '').trim().toLowerCase();
      return title && (cleanLabel === title || cleanLabel.includes(title) || title.includes(cleanLabel));
    });
    if (match) {
      await bindTabInternal(match.id);
      return;
    }
  }

  // 4. Most recently activated non-sender tab (or highest lastAccessed).
  // Keep captureAutoBindUntil alive so if tabs.onActivated fires later, it still overrides this fallback.
  if (lastNonGhostActiveTabId !== null && await isValidCandidateTab(lastNonGhostActiveTabId, excludedTabIds)) {
    await bindTabInternal(lastNonGhostActiveTabId);
    return;
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    await bindTabInternal(candidates[0].id);
  }
}

async function buildStatePayload(excludeTabIds = new Set()) {
  let boundTab = null;
  if (boundTabId !== null) {
    try {
      const t = await chrome.tabs.get(boundTabId);
      boundTab = summarizeTab(t);
    } catch {
      boundTabId = null;
    }
  }
  const tabs = await listCandidateTabs(excludeTabIds);
  return {
    type: 'state',
    version: VERSION,
    inputMode,
    cdpAttached: cdpAttachedTabId !== null && cdpAttachedTabId === boundTabId,
    squareViewport,
    squareViewportApplied: squareAppliedTabId !== null && squareAppliedTabId === boundTabId,
    squareViewportSize,
    desktopCapture: Boolean(chrome.desktopCapture && typeof chrome.desktopCapture.chooseDesktopMedia === 'function'),
    streamingActive,
    boundTab,
    tabs,
    lastError,
    cast: {
      active: castActive,
      tabId: castTabId,
      appUrl: castAppUrl,
      state: castState,
      creds: castCreds,
      url: castUrl,
      relays: castRelays,
      error: castError,
      errorDetails: castErrorDetails,
    },
  };
}

function buildExtensionCastMeta(boundTab) {
  return {
    label: (boundTab && boundTab.title) || 'Desktop tab',
    squareViewport,
    squareSize: squareViewportSize,
    canInput: boundTabId !== null,
    canSquare: boundTabId !== null,
  };
}

async function broadcastState() {
  const payload = await buildStatePayload(getGhostTabIds());
  for (const port of pagePorts.keys()) {
    try { port.postMessage(payload); } catch { /* disconnected */ }
  }
  for (const port of popupPorts) {
    try { port.postMessage(payload); } catch { /* disconnected */ }
  }
  if (castActive && offscreenPort) {
    try {
      offscreenPort.postMessage({
        type: 'cast-meta',
        meta: buildExtensionCastMeta(payload.boundTab),
      });
    } catch { /* offscreen closing */ }
  }
}

async function ensureOffscreenPort() {
  if (offscreenPort) return offscreenPort;
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  let hasDoc = false;
  try {
    if (typeof chrome.runtime.getContexts === 'function') {
      const ctxs = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [offscreenUrl],
      });
      hasDoc = ctxs.length > 0;
    }
  } catch { /* ignore */ }

  if (hasDoc && !offscreenPort) {
    // An orphaned offscreen document survived a service worker restart without reconnecting;
    // recreate it cleanly so ensureOffscreenPort() never hangs waiting for a dead port.
    try {
      if (chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') {
        await chrome.offscreen.closeDocument();
      }
      hasDoc = false;
    } catch { /* ignore */ }
  }

  if (!hasDoc) {
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['USER_MEDIA', 'WEB_RTC'],
        justification: 'Stream captured desktop tab to Mobile Chrome via P2P WebRTC.',
      });
    } catch (err) {
      // Ignore if an offscreen document already exists concurrently.
      if (!/single offscreen document/i.test(String(err))) throw err;
    }
  }

  if (offscreenPort) return offscreenPort;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      offscreenWaiters = offscreenWaiters.filter((w) => w.resolve !== resolve);
      reject(new Error('Timed out starting offscreen cast document.'));
    }, 5000);
    offscreenWaiters.push({
      resolve: (p) => { clearTimeout(timer); resolve(p); },
    });
  });
}

async function closeOffscreenDocument() {
  if (offscreenPort) {
    try { offscreenPort.postMessage({ type: 'cast-stop' }); } catch { /* ignore */ }
  }
  try {
    if (chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') {
      await chrome.offscreen.closeDocument();
    }
  } catch { /* ignore */ }
  offscreenPort = null;
}

async function stopExtensionCast(closeDoc = true) {
  const wasActive = castActive || castState !== 'idle';
  castActive = false;
  castTabId = null;
  castState = 'idle';
  castCreds = null;
  castUrl = null;
  castRelays = 0;
  castError = null;
  castErrorDetails = null;
  for (const entry of pendingPopupStreamResolvers.values()) {
    clearTimeout(entry.timer);
    entry.resolve({ streamId: null, error: 'Cast stopped.' });
  }
  pendingPopupStreamResolvers.clear();
  if (offscreenPort) {
    try { offscreenPort.postMessage({ type: 'cast-stop' }); } catch { /* ignore */ }
  }
  if (closeDoc) {
    await closeOffscreenDocument();
  }
  if (pagePorts.size === 0) {
    streamingActive = false;
    clearInputQueues();
    await detachCdp();
    void syncCaptureAntiLock();
  }
  if (wasActive) {
    await broadcastState();
  }
  cancelFocusProbes();
}

function cancelSquareResync() {
  squareResyncSeq++;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
}

function scheduleCastSquareResync(tabId, delayMs = 420) {
  if (!squareViewport || !streamingActive || typeof tabId !== 'number' || boundTabId !== tabId) return;
  const seq = ++squareResyncSeq;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
  squareResyncTimer = setTimeout(() => {
    squareResyncTimer = null;
    if (seq !== squareResyncSeq) return;
    if (!squareViewport || !streamingActive || boundTabId !== tabId || cdpAttachedTabId !== tabId) return;
    void resyncSquareViewportOverride(tabId, true);
  }, delayMs);
}

// Editable input focus detection for Desktop -> Mobile Cast (triggers Android & iOS soft keyboards).
const INSPECT_EDITABLE_EXPR = `(() => {
  try {
    let el = document.activeElement;
    let offX = 0;
    let offY = 0;
    for (let depth = 0; depth < 8 && el; depth++) {
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
        continue;
      }
      if (el.tagName === 'IFRAME') {
        try {
          const inner = el.contentDocument && el.contentDocument.activeElement;
          if (inner && inner !== el) {
            const fr = el.getBoundingClientRect();
            offX += fr.left;
            offY += fr.top;
            el = inner;
            continue;
          }
        } catch {}
      }
      break;
    }
    if (!el) return { editable: false };
    const tag = (el.tagName || '').toLowerCase();
    const ce = Boolean(el.isContentEditable);
    const role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
    const skip = { button:1, submit:1, reset:1, checkbox:1, radio:1, range:1, color:1, file:1, image:1, hidden:1 };
    const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
    const editable = ce
      || tag === 'textarea'
      || (tag === 'input' && !skip[type] && !el.disabled && !el.readOnly)
      || (role === 'textbox' && !el.hasAttribute('aria-readonly') && !el.hasAttribute('aria-disabled'));
    if (!editable) return { editable: false };
    let rect = null;
    try {
      const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
      const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
      const r = el.getBoundingClientRect();
      if (r.width >= 4 && r.height >= 4) {
        const u0 = Math.max(0, Math.min(1, (r.left + offX) / vw));
        const v0 = Math.max(0, Math.min(1, (r.top + offY) / vh));
        const u1 = Math.max(0, Math.min(1, (r.right + offX) / vw));
        const v1 = Math.max(0, Math.min(1, (r.bottom + offY) / vh));
        if (u1 > u0 && v1 > v0) {
          rect = {
            u0: Math.round(u0 * 1000) / 1000,
            v0: Math.round(v0 * 1000) / 1000,
            u1: Math.round(u1 * 1000) / 1000,
            v1: Math.round(v1 * 1000) / 1000,
          };
        }
      }
    } catch {}
    return {
      editable: true,
      inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),
      inputMode: (el.getAttribute && el.getAttribute('inputmode')) || '',
      enterKeyHint: (el.getAttribute && el.getAttribute('enterkeyhint')) || '',
      multiline: tag === 'textarea' || ce,
      rect,
    };
  } catch { return { editable: false }; }
})()`;

// Visible editable bounding boxes (normalized [0..1] viewport coords) so iOS Safari can
// call hiddenInput.focus() synchronously inside touchend (WebKit blocks async focus()).
const INSPECT_EDITABLE_RECTS_EXPR = `(() => {
  try {
    const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    const skip = { button:1, submit:1, reset:1, checkbox:1, radio:1, range:1, color:1, file:1, image:1, hidden:1 };
    const out = [];
    const seen = new Set();
    let visited = 0;
    const MAX_NODES = 6000;
    const MAX_RECTS = 48;

    const checkEl = (el, offX, offY) => {
      if (!el || seen.has(el) || out.length >= MAX_RECTS) return;
      const tag = (el.tagName || '').toLowerCase();
      const ce = Boolean(el.isContentEditable);
      const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
      const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
      const editable = ce
        || tag === 'textarea'
        || (tag === 'input' && !skip[type] && !el.disabled && !el.readOnly)
        || (role === 'textbox' && !el.hasAttribute('aria-readonly') && !el.hasAttribute('aria-disabled'));
      if (!editable) return;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      const left = r.left + offX;
      const top = r.top + offY;
      const right = r.right + offX;
      const bottom = r.bottom + offY;
      if (right <= 0 || bottom <= 0 || left >= vw || top >= vh) return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.01) return;
      const u0 = Math.max(0, Math.min(1, left / vw));
      const v0 = Math.max(0, Math.min(1, top / vh));
      const u1 = Math.max(0, Math.min(1, right / vw));
      const v1 = Math.max(0, Math.min(1, bottom / vh));
      if (u1 - u0 < 0.004 || v1 - v0 < 0.004) return;
      out.push({
        u0: Math.round(u0 * 1000) / 1000,
        v0: Math.round(v0 * 1000) / 1000,
        u1: Math.round(u1 * 1000) / 1000,
        v1: Math.round(v1 * 1000) / 1000,
        inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),
        inputMode: (el.getAttribute && el.getAttribute('inputmode')) || '',
        enterKeyHint: (el.getAttribute && el.getAttribute('enterkeyhint')) || '',
        multiline: tag === 'textarea' || ce,
      });
    };

    const scanRoot = (root, offX, offY, depth) => {
      if (!root || depth > 5 || out.length >= MAX_RECTS || visited >= MAX_NODES) return;
      try {
        const direct = root.querySelectorAll('input, textarea, [contenteditable], [role="textbox"]');
        for (let i = 0; i < direct.length && out.length < MAX_RECTS; i++) {
          checkEl(direct[i], offX, offY);
        }
      } catch {}
      try {
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length && visited < MAX_NODES && out.length < MAX_RECTS; i++) {
          visited++;
          const node = all[i];
          if (node.shadowRoot) {
            scanRoot(node.shadowRoot, offX, offY, depth + 1);
          } else if (node.tagName === 'IFRAME') {
            try {
              const doc = node.contentDocument;
              if (doc) {
                const fr = node.getBoundingClientRect();
                if (fr.width >= 4 && fr.height >= 4) {
                  scanRoot(doc, offX + fr.left, offY + fr.top, depth + 1);
                }
              }
            } catch {}
          }
        }
      } catch {}
    };

    scanRoot(document, 0, 0, 0);
    return out;
  } catch { return []; }
})()`;

let focusProbeToken = 0;
let focusProbeTimer = null;
let focusFollowUpTimer = null;
let castFocusSeq = 0;
let editableRectsToken = 0;
let editableRectsTimer = null;
let lastEditableRectsKey = '';
let lastCastFocus = {
  editable: false,
  inputType: '',
  inputMode: '',
  enterKeyHint: '',
  multiline: false,
};

function cancelFocusProbes() {
  focusProbeToken++;
  editableRectsToken++;
  lastEditableRectsKey = '';
  if (focusProbeTimer !== null) {
    clearTimeout(focusProbeTimer);
    focusProbeTimer = null;
  }
  if (focusFollowUpTimer !== null) {
    clearTimeout(focusFollowUpTimer);
    focusFollowUpTimer = null;
  }
  if (editableRectsTimer !== null) {
    clearTimeout(editableRectsTimer);
    editableRectsTimer = null;
  }
}

function emitEditableFocus(info, forceBump = false) {
  const editable = Boolean(info && info.editable);
  const next = {
    editable,
    inputType: editable ? String(info.inputType || 'text') : '',
    inputMode: editable ? String(info.inputMode || '') : '',
    enterKeyHint: editable ? String(info.enterKeyHint || '') : '',
    multiline: editable && Boolean(info.multiline),
  };
  const rect = editable && info && info.rect && typeof info.rect === 'object' ? info.rect : null;
  const changed = next.editable !== lastCastFocus.editable
    || next.inputType !== lastCastFocus.inputType
    || next.inputMode !== lastCastFocus.inputMode
    || next.enterKeyHint !== lastCastFocus.enterKeyHint
    || next.multiline !== lastCastFocus.multiline;
  if (!changed && !(editable && forceBump)) return;
  lastCastFocus = next;
  castFocusSeq++;
  const focus = { ...next, seq: castFocusSeq, ...(rect ? { rect } : {}) };
  if (castActive && offscreenPort) {
    try { offscreenPort.postMessage({ type: 'cast-input-focus', focus }); } catch { /* ignore */ }
  }
  for (const port of pagePorts.keys()) {
    try { port.postMessage({ type: 'input-focus', focus }); } catch { /* ignore */ }
  }
}

async function inspectTabEditableRects(tabId) {
  if (cdpAttachedTabId === tabId) {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: INSPECT_EDITABLE_RECTS_EXPR,
      returnByValue: true,
    });
    return Array.isArray(res?.result?.value) ? res.result.value : [];
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      try {
        const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
        const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
        const skip = { button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1, range: 1, color: 1, file: 1, image: 1, hidden: 1 };
        const out = [];
        const seen = new Set();
        let visited = 0;
        const checkEl = (el, offX, offY) => {
          if (!el || seen.has(el) || out.length >= 48) return;
          const tag = (el.tagName || '').toLowerCase();
          const ce = Boolean(el.isContentEditable);
          const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
          const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
          const editable = ce
            || tag === 'textarea'
            || (tag === 'input' && !skip[type] && !el.disabled && !el.readOnly)
            || (role === 'textbox' && !el.hasAttribute('aria-readonly') && !el.hasAttribute('aria-disabled'));
          if (!editable) return;
          seen.add(el);
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) return;
          const left = r.left + offX;
          const top = r.top + offY;
          const right = r.right + offX;
          const bottom = r.bottom + offY;
          if (right <= 0 || bottom <= 0 || left >= vw || top >= vh) return;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.01) return;
          const u0 = Math.max(0, Math.min(1, left / vw));
          const v0 = Math.max(0, Math.min(1, top / vh));
          const u1 = Math.max(0, Math.min(1, right / vw));
          const v1 = Math.max(0, Math.min(1, bottom / vh));
          if (u1 - u0 < 0.004 || v1 - v0 < 0.004) return;
          out.push({
            u0: Math.round(u0 * 1000) / 1000,
            v0: Math.round(v0 * 1000) / 1000,
            u1: Math.round(u1 * 1000) / 1000,
            v1: Math.round(v1 * 1000) / 1000,
            inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),
            inputMode: (el.getAttribute && el.getAttribute('inputmode')) || '',
            enterKeyHint: (el.getAttribute && el.getAttribute('enterkeyhint')) || '',
            multiline: tag === 'textarea' || ce,
          });
        };
        const scanRoot = (root, offX, offY, depth) => {
          if (!root || depth > 5 || out.length >= 48 || visited >= 6000) return;
          try {
            const direct = root.querySelectorAll('input, textarea, [contenteditable], [role="textbox"]');
            for (let i = 0; i < direct.length && out.length < 48; i++) checkEl(direct[i], offX, offY);
          } catch { /* ignore */ }
          try {
            const all = root.querySelectorAll('*');
            for (let i = 0; i < all.length && visited < 6000 && out.length < 48; i++) {
              visited++;
              const node = all[i];
              if (node.shadowRoot) {
                scanRoot(node.shadowRoot, offX, offY, depth + 1);
              } else if (node.tagName === 'IFRAME') {
                try {
                  const doc = node.contentDocument;
                  if (doc) {
                    const fr = node.getBoundingClientRect();
                    if (fr.width >= 4 && fr.height >= 4) scanRoot(doc, offX + fr.left, offY + fr.top, depth + 1);
                  }
                } catch { /* cross-origin */ }
              }
            }
          } catch { /* ignore */ }
        };
        scanRoot(document, 0, 0, 0);
        return out;
      } catch {
        return [];
      }
    },
  });
  return Array.isArray(res?.result) ? res.result : [];
}

async function runCastEditableRectsSync(tabId, token, force = false) {
  if (token !== editableRectsToken || boundTabId !== tabId || !streamingActive) return;
  if (!castActive && pagePorts.size === 0) return;
  try {
    const rects = await inspectTabEditableRects(tabId);
    if (token !== editableRectsToken || boundTabId !== tabId) return;
    const key = JSON.stringify(rects);
    if (!force && key === lastEditableRectsKey) return;
    lastEditableRectsKey = key;
    if (castActive && offscreenPort) {
      try { offscreenPort.postMessage({ type: 'cast-editable-rects', rects }); } catch { /* ignore */ }
    }
    for (const port of pagePorts.keys()) {
      try { port.postMessage({ type: 'editable-rects', rects }); } catch { /* ignore */ }
    }
  } catch { /* ignore during navigation */ }
}

function scheduleCastEditableRectsSync(tabId, delayMs = 150, force = false) {
  if (typeof tabId !== 'number' || (!castActive && pagePorts.size === 0)) return;
  const token = ++editableRectsToken;
  if (editableRectsTimer !== null) {
    clearTimeout(editableRectsTimer);
    editableRectsTimer = null;
  }
  editableRectsTimer = setTimeout(() => {
    editableRectsTimer = null;
    void runCastEditableRectsSync(tabId, token, force);
  }, delayMs);
}

async function inspectTabEditableFocus(tabId) {
  if (cdpAttachedTabId === tabId) {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: INSPECT_EDITABLE_EXPR,
      returnByValue: true,
    });
    return res?.result?.value || { editable: false };
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      try {
        let el = document.activeElement;
        for (let depth = 0; depth < 8 && el; depth++) {
          if (el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
            continue;
          }
          if (el.tagName === 'IFRAME') {
            try {
              const inner = el.contentDocument && el.contentDocument.activeElement;
              if (inner && inner !== el) { el = inner; continue; }
            } catch { /* cross-origin */ }
          }
          break;
        }
        if (!el) return { editable: false };
        const tag = (el.tagName || '').toLowerCase();
        const ce = Boolean(el.isContentEditable);
        const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
        const skip = { button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1, range: 1, color: 1, file: 1, image: 1, hidden: 1 };
        const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
        const editable = ce
          || tag === 'textarea'
          || (tag === 'input' && !skip[type] && !el.disabled && !el.readOnly)
          || (role === 'textbox' && !el.hasAttribute('aria-readonly') && !el.hasAttribute('aria-disabled'));
        if (!editable) return { editable: false };
        return {
          editable: true,
          inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),
          inputMode: (el.getAttribute && el.getAttribute('inputmode')) || '',
          enterKeyHint: (el.getAttribute && el.getAttribute('enterkeyhint')) || '',
          multiline: tag === 'textarea' || ce,
        };
      } catch {
        return { editable: false };
      }
    },
  });
  return res?.result || { editable: false };
}

async function runCastFocusProbe(tabId, token, fromTap, allowFollowUp) {
  if (token !== focusProbeToken || boundTabId !== tabId || !streamingActive) return;
  try {
    const val = await inspectTabEditableFocus(tabId);
    if (token !== focusProbeToken || boundTabId !== tabId) return;
    if (val && val.editable) {
      emitEditableFocus(val, fromTap);
    } else {
      emitEditableFocus({ editable: false }, false);
      if (allowFollowUp) {
        focusFollowUpTimer = setTimeout(() => {
          focusFollowUpTimer = null;
          void runCastFocusProbe(tabId, token, true, false);
        }, 140);
      }
    }
  } catch { /* ignore during navigation */ }
}

function scheduleCastFocusProbe(tabId, fromTap, delayMs) {
  if (!castActive && pagePorts.size === 0) return;
  cancelFocusProbes();
  const token = focusProbeToken;
  focusProbeTimer = setTimeout(() => {
    focusProbeTimer = null;
    void runCastFocusProbe(tabId, token, fromTap, fromTap);
  }, delayMs);
}

async function isBoundTabSharingWindowWithGhost(tabId) {
  try {
    const bound = await chrome.tabs.get(tabId);
    if (!bound || typeof bound.windowId !== 'number') return { sameWindow: false, active: false };
    if (castActive) return { sameWindow: false, active: Boolean(bound.active) };
    const ghostIds = getGhostTabIds();
    for (const gid of ghostIds) {
      if (gid === tabId) continue;
      try {
        const gt = await chrome.tabs.get(gid);
        if (gt && gt.windowId === bound.windowId) {
          return { sameWindow: true, active: Boolean(bound.active) };
        }
      } catch { /* ignore */ }
    }
    return { sameWindow: false, active: Boolean(bound.active) };
  } catch {
    return { sameWindow: false, active: false };
  }
}

async function applySquareViewportOverride(tabId, force = false) {
  if (!squareViewport || cdpAttachedTabId !== tabId) return false;
  const size = Math.round(Math.min(SQUARE_VIEWPORT_MAX, Math.max(SQUARE_VIEWPORT_MIN, squareViewportSize)));
  if (!force && squareAppliedTabId === tabId && squareAppliedSize === size) return true;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
      width: size,
      height: size,
      deviceScaleFactor: 0,
      mobile: false,
    });
    squareAppliedTabId = tabId;
    squareAppliedSize = size;
    viewportCache.set(tabId, { w: size, h: size, ts: Date.now() });
    scheduleCastEditableRectsSync(tabId, 140, true);
    return true;
  } catch (err) {
    squareAppliedTabId = null;
    squareAppliedSize = 0;
    lastError = err instanceof Error ? err.message : String(err);
    return false;
  }
}

async function clearSquareViewportOverride(tabId) {
  const targetId = typeof tabId === 'number' ? tabId : squareAppliedTabId;
  squareAppliedTabId = null;
  squareAppliedSize = 0;
  if (typeof targetId !== 'number') return;
  viewportCache.delete(targetId);
  if (cdpAttachedTabId === targetId) {
    try {
      await chrome.debugger.sendCommand({ tabId: targetId }, 'Emulation.clearDeviceMetricsOverride');
    } catch {
      // Tab closed or debugger already detached.
    }
    void refreshTabCssViewport(targetId);
    scheduleCastEditableRectsSync(targetId, 160, true);
  }
}

// Re-apply Emulation.setDeviceMetricsOverride after a captured tab returns to the background
// (switching to the captured tab attaches Chrome's widescreen window view, leaving the capture
// surface widescreen with black space until cleared and re-applied while hidden).
async function resyncSquareViewportOverride(tabId, forceBounce = false) {
  const seq = ++squareResyncSeq;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
  if (!squareViewport || !streamingActive || boundTabId !== tabId || cdpAttachedTabId !== tabId) return;
  const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(tabId);
  if (seq !== squareResyncSeq) return;
  if (sameWindow && active) return;

  if (forceBounce || squareAppliedTabId === tabId) {
    await clearSquareViewportOverride(tabId);
    if (seq !== squareResyncSeq) return;
    await new Promise((r) => setTimeout(r, castActive ? 110 : 60));
    if (seq !== squareResyncSeq) return;
  }
  if (!squareViewport || !streamingActive || boundTabId !== tabId || cdpAttachedTabId !== tabId) return;
  await applySquareViewportOverride(tabId, true);
  boundTabWasActivated = false;
  void syncCaptureAntiLock();
  void broadcastState();
}

async function syncSquareViewportForTabActivation() {
  if (!streamingActive || boundTabId === null) return;
  const tid = boundTabId;
  const seq = ++squareResyncSeq;
  if (squareResyncTimer !== null) {
    clearTimeout(squareResyncTimer);
    squareResyncTimer = null;
  }
  const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(tid);
  if (seq !== squareResyncSeq || boundTabId !== tid || !streamingActive) return;

  if (active) {
    boundTabWasActivated = true;
    if (sameWindow) {
      // Pause anti-lock while the user is actively viewing the captured tab so no
      // unnecessary transition frames are pumped during the viewport switch.
      if (antiLockTabId === tid) {
        antiLockTabId = null;
        void stopCaptureAntiLockOnTab(tid);
      }
      // User switched directly into the captured tab in the same window as Ghost Cube:
      // temporarily restore its native viewport while viewing it so it isn't half-black,
      // and cleanly re-apply square as soon as they switch back.
      if (squareViewport && cdpAttachedTabId === tid && squareAppliedTabId === tid) {
        await clearSquareViewportOverride(tid);
        void broadcastState();
      }
    }
    return;
  }

  // Captured tab is in the background (!active): only resync square when the captured
  // tab itself was actually visited or lost its override. Switching between Ghost Cube
  // and unrelated tabs leaves the square surface untouched with zero bounce frames.
  if (squareViewport && cdpAttachedTabId === tid && (boundTabWasActivated || squareAppliedTabId !== tid)) {
    squareResyncTimer = setTimeout(() => {
      squareResyncTimer = null;
      if (seq !== squareResyncSeq) return;
      void resyncSquareViewportOverride(tid, false);
    }, 90);
  } else {
    void syncCaptureAntiLock();
  }
}

async function syncSquareViewportOverride(force = false) {
  if (squareViewport && streamingActive && boundTabId !== null && cdpAttachedTabId === boundTabId) {
    const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(boundTabId);
    if (sameWindow && active) {
      if (squareAppliedTabId === boundTabId) {
        await clearSquareViewportOverride(boundTabId);
      }
      return;
    }
    await applySquareViewportOverride(boundTabId, force);
  } else if (squareAppliedTabId !== null) {
    await clearSquareViewportOverride(squareAppliedTabId);
  }
}

async function detachCdp() {
  cancelSquareResync();
  boundTabWasActivated = false;
  const tid = cdpAttachedTabId;
  const wasSquare = tid !== null && squareAppliedTabId === tid;
  cdpAttachedTabId = null;
  cdpAttaching = null;
  if (wasSquare || squareAppliedTabId === tid) {
    squareAppliedTabId = null;
    squareAppliedSize = 0;
  }
  if (tid === null) return;
  if (wasSquare) {
    viewportCache.delete(tid);
    try {
      await chrome.debugger.sendCommand({ tabId: tid }, 'Emulation.clearDeviceMetricsOverride');
    } catch {
      // Ignore if tab already closed/navigating.
    }
  }
  try {
    await chrome.debugger.detach({ tabId: tid });
  } catch {
    // Already detached or tab closed.
  }
}

async function ensureCdpAttached(tabId) {
  if (cdpAttachedTabId === tabId) return true;
  if (cdpAttaching && cdpAttaching.tabId === tabId) {
    return cdpAttaching.promise;
  }
  await detachCdp();
  const promise = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      cdpAttachedTabId = tabId;
      lastError = null;
      if (squareViewport && streamingActive && boundTabId === tabId) {
        await syncSquareViewportOverride(true);
      } else {
        // Pre-warm CSS viewport metrics in the background so the first wheel/click has zero lookup stall.
        void refreshTabCssViewport(tabId);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If a stale debugger session lingered across an extension reload, detach once and retry cleanly.
      if (/already attached/i.test(msg)) {
        try {
          await chrome.debugger.detach({ tabId });
          await chrome.debugger.attach({ tabId }, '1.3');
          cdpAttachedTabId = tabId;
          lastError = null;
          if (squareViewport && streamingActive && boundTabId === tabId) {
            await syncSquareViewportOverride(true);
          } else {
            void refreshTabCssViewport(tabId);
          }
          return true;
        } catch { /* fall through */ }
      }
      cdpAttachedTabId = null;
      lastError = msg;
      return false;
    } finally {
      if (cdpAttaching && cdpAttaching.tabId === tabId) {
        cdpAttaching = null;
      }
      void broadcastState();
    }
  })();
  cdpAttaching = { tabId, promise };
  return promise;
}

function shouldDeferCdpForCastPopup(forceImmediate = false) {
  if (forceImmediate) return false;
  // Calling chrome.debugger.attach() displays Chrome's browser-wide debugging infobar,
  // which immediately closes any open extension action popup before the user can scan
  // the Cast QR code. Keep CDP deferred while the popup is open (unless already attached
  // to this tab, or the phone has connected and needs Square 1:1 immediately); CDP will
  // attach automatically as soon as the popup closes, Square is requested remotely, or
  // the first remote input event arrives.
  if (!castActive || popupPorts.size === 0 || cdpAttachedTabId === boundTabId) return false;
  if (castState !== 'connected') return true;
  return !squareViewport;
}

// Prevent Chromium's Viz `AnimatedContentSampler` (1000ms lock-in / 250ms unlock
// timeout in `animated_content_sampler.cc`) from locking onto a sub-region animation
// on the captured tab and dropping ~250ms of scroll frames when scrolling resumes.
// Cycles 5 tile-separated sub-viewport 1×1 pixel pairs (0.5% opacity, invisible) on
// 2 of every 3 rAF ticks while live capture is actively streaming in the background:
// pairs differ by 35% of the viewport (>256px compositor tile boundary) so cc::DamageTracker
// never merges them into a single rect, capping any single damage_rect's pixel-area share
// at <=55% (well below the 2/3 supermajority required for lock-in) for both static and
// 60/120Hz animated pages. Torn down immediately on Freeze/Stop/Unbind or tab activation.
let antiLockTabId = null;

async function startCaptureAntiLockOnTab(tabId) {
  if (typeof tabId !== 'number') return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const ANTI_LOCK_VERSION = 2;
        if (window.__ghostAntiLockActive && window.__ghostAntiLockVersion === ANTI_LOCK_VERSION) return;
        if (typeof window.__ghostStopCaptureAntiLock === 'function') {
          window.__ghostStopCaptureAntiLock();
        }
        window.__ghostAntiLockActive = true;
        window.__ghostAntiLockVersion = ANTI_LOCK_VERSION;
        const root = document.createElement('div');
        root.id = '__ghost-anti-lock';
        root.setAttribute('aria-hidden', 'true');
        root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:layout style;';
        // 5 tile-separated pairs: left 65%, right 65%, top 65%, bottom 65%, full 100%.
        const specs = [
          ['left:0;top:0;', 'left:65%;bottom:0;'],
          ['left:35%;top:0;', 'right:0;bottom:0;'],
          ['left:0;top:0;', 'right:0;top:65%;'],
          ['left:0;top:35%;', 'right:0;bottom:0;'],
          ['left:0;top:0;', 'right:0;bottom:0;'],
        ];
        const baseCss = 'position:fixed;width:1px;height:1px;pointer-events:none;background:rgba(255,255,255,0.005);';
        const pairs = specs.map(([posA, posB]) => {
          const a = document.createElement('div');
          const b = document.createElement('div');
          a.style.cssText = baseCss + posA;
          b.style.cssText = baseCss + posB;
          root.append(a, b);
          return [a, b, false];
        });
        (document.documentElement || document.body)?.appendChild(root);
        let step = 0;
        let tickCount = 0;
        let raf = 0;
        const tick = () => {
          if (!window.__ghostAntiLockActive) return;
          if ((tickCount++ % 3) !== 0) {
            const pair = pairs[step];
            pair[2] = !pair[2];
            const col = pair[2] ? 'rgba(0,0,0,0.005)' : 'rgba(255,255,255,0.005)';
            pair[0].style.backgroundColor = col;
            pair[1].style.backgroundColor = col;
            step = (step + 1) % pairs.length;
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        window.__ghostStopCaptureAntiLock = () => {
          window.__ghostAntiLockActive = false;
          delete window.__ghostAntiLockVersion;
          if (raf) cancelAnimationFrame(raf);
          raf = 0;
          try { root.remove(); } catch { /* ignore */ }
          delete window.__ghostStopCaptureAntiLock;
        };
      },
    });
  } catch {
    // Non-scriptable tab (chrome://, Web Store, etc.) or tab already closed.
  }
}

async function stopCaptureAntiLockOnTab(tabId) {
  if (typeof tabId !== 'number') return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (typeof window.__ghostStopCaptureAntiLock === 'function') {
          window.__ghostStopCaptureAntiLock();
        } else {
          window.__ghostAntiLockActive = false;
          delete window.__ghostAntiLockVersion;
          const el = document.getElementById('__ghost-anti-lock');
          if (el) el.remove();
        }
      },
    });
  } catch {
    // Tab already closed or navigated away.
  }
}

async function syncCaptureAntiLock(forceReinstate = false) {
  let desired = streamingActive && boundTabId !== null ? boundTabId : null;
  if (desired !== null) {
    if (squareResyncTimer !== null) {
      desired = null;
    } else {
      const { sameWindow, active } = await isBoundTabSharingWindowWithGhost(desired);
      if (!streamingActive || boundTabId !== desired || squareResyncTimer !== null || (sameWindow && active)) {
        desired = null;
      }
    }
  }
  if (antiLockTabId !== null && antiLockTabId !== desired) {
    const prev = antiLockTabId;
    antiLockTabId = null;
    await stopCaptureAntiLockOnTab(prev);
  }
  if (desired !== null && (antiLockTabId !== desired || forceReinstate)) {
    antiLockTabId = desired;
    await startCaptureAntiLockOnTab(desired);
  }
}

async function syncCdpLifecycle(forceImmediate = false) {
  const needCdp = (inputMode === 'cdp' || squareViewport) && streamingActive && boundTabId !== null;
  if (needCdp) {
    if (shouldDeferCdpForCastPopup(forceImmediate)) {
      void syncCaptureAntiLock();
      return;
    }
    const ok = await ensureCdpAttached(boundTabId);
    if (ok) {
      await syncSquareViewportOverride();
    }
  } else if (cdpAttachedTabId !== null) {
    await detachCdp();
    void broadcastState();
  }
  void syncCaptureAntiLock();
}

async function refreshTabCssViewport(tabId) {
  if (viewportRefreshing.has(tabId)) return viewportCache.get(tabId) ?? { w: 1280, h: 720 };
  viewportRefreshing.add(tabId);
  try {
    const now = Date.now();
    if (cdpAttachedTabId === tabId) {
      const metrics = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
      const v = metrics?.cssVisualViewport || metrics?.visualViewport || metrics?.cssLayoutViewport || metrics?.layoutViewport;
      const w = Math.max(1, Number(v?.clientWidth) || 1280);
      const h = Math.max(1, Number(v?.clientHeight) || 720);
      const entry = { w, h, ts: now };
      viewportCache.set(tabId, entry);
      return entry;
    }
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({ w: window.innerWidth || 1280, h: window.innerHeight || 720 }),
    });
    const w = Math.max(1, Number(res?.result?.w) || 1280);
    const h = Math.max(1, Number(res?.result?.h) || 720);
    const entry = { w, h, ts: now };
    viewportCache.set(tabId, entry);
    return entry;
  } catch {
    return viewportCache.get(tabId) ?? { w: 1280, h: 720 };
  } finally {
    viewportRefreshing.delete(tabId);
  }
}

async function getTabCssViewport(tabId) {
  const cached = viewportCache.get(tabId);
  const now = Date.now();
  // Return cached viewport immediately so 60-120Hz wheel/move never stalls on Page.getLayoutMetrics;
  // refresh asynchronously in the background if stale (> 8s).
  if (cached) {
    if (now - cached.ts > 8000) {
      void refreshTabCssViewport(tabId);
    }
    return { w: cached.w, h: cached.h };
  }
  const fresh = await refreshTabCssViewport(tabId);
  return { w: fresh.w, h: fresh.h };
}

function cdpModifiers(msg) {
  return (msg.altKey ? 1 : 0)
    | (msg.ctrlKey ? 2 : 0)
    | (msg.metaKey ? 4 : 0)
    | (msg.shiftKey ? 8 : 0);
}

function cdpButtonName(button) {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

let wheelAxisLatch = null; // 'x' | 'y' | 'free' | null
let wheelAxisAt = 0;
let wheelAccX = 0;
let wheelAccY = 0;
let wheelBufX = 0;
let wheelBufY = 0;
let wheelOppAcc = 0;
const WHEEL_LATCH_IDLE_MS = 160;
const WHEEL_LATCH_COMMIT_PX = 4;
const WHEEL_LATCH_BREAK_PX = 10;

function resetWheelAxisLatch() {
  wheelAxisLatch = null;
  wheelAxisAt = 0;
  wheelAccX = 0;
  wheelAccY = 0;
  wheelBufX = 0;
  wheelBufY = 0;
  wheelOppAcc = 0;
}

// Mirror native OS trackpad axis-latching before dispatching wheel events (both CDP and DOM):
// Blink treats even 1px of `deltaX` alongside `deltaY` as a horizontal scroll over
// `overflow-x: auto` / `scroll-snap-type: x` carousels and drops vertical chaining.
function latchWheelAxes(rawDx, rawDy) {
  const now = Date.now();
  if (now - wheelAxisAt > WHEEL_LATCH_IDLE_MS) {
    wheelAxisLatch = null;
    wheelAccX = 0;
    wheelAccY = 0;
    wheelBufX = 0;
    wheelBufY = 0;
    wheelOppAcc = 0;
  }
  wheelAxisAt = now;
  const ax = Math.abs(rawDx);
  const ay = Math.abs(rawDy);
  if (ax === 0 && ay === 0) return { dx: 0, dy: 0 };

  if (wheelAxisLatch === null) {
    wheelAccX += ax;
    wheelAccY += ay;
    wheelBufX += rawDx;
    wheelBufY += rawDy;
    if (Math.max(wheelAccX, wheelAccY) >= WHEEL_LATCH_COMMIT_PX) {
      if (wheelAccY >= wheelAccX * 1.5) wheelAxisLatch = 'y';
      else if (wheelAccX >= wheelAccY * 1.5) wheelAxisLatch = 'x';
      else if ((wheelAccX >= 8 && wheelAccY >= 8) || Math.max(wheelAccX, wheelAccY) >= 10) {
        wheelAxisLatch = 'free';
      }
    }
    if (wheelAxisLatch === null) {
      return { dx: 0, dy: 0 };
    }
    const bx = wheelBufX;
    const by = wheelBufY;
    wheelBufX = 0;
    wheelBufY = 0;
    if (wheelAxisLatch === 'y') return { dx: 0, dy: by };
    if (wheelAxisLatch === 'x') return { dx: bx, dy: 0 };
    return { dx: bx, dy: by };
  } else if (wheelAxisLatch === 'y') {
    if (ax > ay * 2) {
      wheelOppAcc += ax;
      if (wheelOppAcc >= WHEEL_LATCH_BREAK_PX) {
        wheelAxisLatch = 'x';
        wheelOppAcc = 0;
      }
    } else {
      wheelOppAcc = 0;
    }
  } else if (wheelAxisLatch === 'x') {
    if (ay > ax * 2) {
      wheelOppAcc += ay;
      if (wheelOppAcc >= WHEEL_LATCH_BREAK_PX) {
        wheelAxisLatch = 'y';
        wheelOppAcc = 0;
      }
    } else {
      wheelOppAcc = 0;
    }
  }

  if (wheelAxisLatch === 'y') return { dx: 0, dy: rawDy };
  if (wheelAxisLatch === 'x') return { dx: rawDx, dy: 0 };
  return { dx: rawDx, dy: rawDy };
}

async function dispatchCdpInput(tabId, msg) {
  const attached = await ensureCdpAttached(tabId);
  if (!attached) {
    // If CDP couldn't attach (e.g. Chrome DevTools is open on this tab), fall back to DOM replay so clicks still work.
    await dispatchDomInput(tabId, msg);
    return;
  }

  const modifiers = cdpModifiers(msg);

  if (msg.kind === 'move' || msg.kind === 'down' || msg.kind === 'up' || msg.kind === 'wheel') {
    const vp = await getTabCssViewport(tabId);
    const x = Math.max(0, Math.min(vp.w - 1, Math.round(msg.u * vp.w)));
    const y = Math.max(0, Math.min(vp.h - 1, Math.round(msg.v * vp.h)));
    const buttons = typeof msg.buttons === 'number' ? msg.buttons : 0;

    if (msg.kind === 'move') {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: buttons ? cdpButtonName(msg.button) : 'none',
        buttons,
        modifiers,
      });
    } else if (msg.kind === 'down') {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: cdpButtonName(msg.button),
        buttons: buttons || 1,
        clickCount: Math.max(1, Number(msg.clickCount) || 1),
        modifiers,
      });
    } else if (msg.kind === 'up') {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: cdpButtonName(msg.button),
        buttons,
        clickCount: Math.max(1, Number(msg.clickCount) || 1),
        modifiers,
      });
    } else if (msg.kind === 'wheel') {
      const dx = Number(msg.deltaX) || 0;
      const dy = Number(msg.deltaY) || 0;
      if (dx === 0 && dy === 0) return;
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: dx,
        deltaY: dy,
        modifiers,
      });
    }
    return;
  }

  if (msg.kind === 'text') {
    const text = typeof msg.text === 'string' ? msg.text : '';
    if (!text) return;
    await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text });
    return;
  }

  if (msg.kind === 'blur') {
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: '(() => { let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; if (el && el !== document.body && el !== document.documentElement && el.blur) el.blur(); })()',
      });
    } catch { /* ignore */ }
    lastCastFocus = { editable: false, inputType: '', inputMode: '', enterKeyHint: '', multiline: false };
    return;
  }

  if (msg.kind === 'keydown' || msg.kind === 'keyup') {
    const key = typeof msg.key === 'string' ? msg.key : '';
    const code = typeof msg.code === 'string' ? msg.code : '';
    const vk = Number(msg.keyCode) || 0;
    const hasModifierChord = Boolean(msg.ctrlKey || msg.altKey || msg.metaKey);

    if (msg.kind === 'keydown') {
      let text = '';
      if (!hasModifierChord) {
        if (key === 'Enter') text = '\r';
        else if (key.length === 1) text = key;
      }
      // Omit `nativeVirtualKeyCode`: `vk` is a Windows VK code (`event.keyCode`), not
      // an OS hardware scancode — passing `16` (Shift) as `nativeVirtualKeyCode` on
      // macOS collides with native macOS key codes / browser accelerators.
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown',
        key,
        code,
        windowsVirtualKeyCode: vk,
        text: text || undefined,
        unmodifiedText: text || undefined,
        modifiers,
        autoRepeat: Boolean(msg.repeat),
      });
    } else {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: vk,
        modifiers,
      });
    }
  }
}

async function dispatchDomInput(tabId, msg) {
  try {
    await chrome.tabs.sendMessage(tabId, { __ghostDomInput: true, payload: msg });
    return;
  } catch {
    // Agent not yet injected (or tab just navigated) — inject once and retry.
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['target-dom-agent.js'],
  });
  await chrome.tabs.sendMessage(tabId, { __ghostDomInput: true, payload: msg });
}

let inputBusy = false;
let pendingMove = null;
let pendingWheel = null;
const inputQueue = [];

async function pumpInputQueue() {
  if (inputBusy) return;
  inputBusy = true;
  try {
    while (inputQueue.length > 0 || pendingWheel !== null || pendingMove !== null) {
      let next = null;
      if (inputQueue.length > 0) {
        // Flush any accumulated wheel/move before discrete clicks or keys to preserve exact ordering.
        if (pendingWheel !== null) {
          next = pendingWheel;
          pendingWheel = null;
        } else if (pendingMove !== null && (inputQueue[0].kind === 'down' || inputQueue[0].kind === 'up')) {
          next = pendingMove;
          pendingMove = null;
        } else {
          next = inputQueue.shift();
        }
      } else if (pendingWheel !== null) {
        // Prioritize coalesced scroll over stale hover moves so wheel scrolling stays instant with zero post-scroll tail.
        next = pendingWheel;
        pendingWheel = null;
        pendingMove = null;
      } else {
        next = pendingMove;
        pendingMove = null;
      }
      if (!next || boundTabId === null) continue;
      const tabId = boundTabId;
      const mode = inputMode;
      try {
        if (mode === 'cdp') {
          await dispatchCdpInput(tabId, next);
        } else {
          await dispatchDomInput(tabId, next);
        }
        if (next.kind === 'up' && (next.button === 0 || next.button === undefined)) {
          scheduleCastFocusProbe(tabId, true, 30);
          scheduleCastEditableRectsSync(tabId, 200, false);
        } else if (next.kind === 'wheel') {
          scheduleCastEditableRectsSync(tabId, 240, false);
        } else if (next.kind === 'keydown' && (next.key === 'Enter' || next.key === 'Escape' || next.key === 'Tab')) {
          scheduleCastFocusProbe(tabId, false, 60);
          scheduleCastEditableRectsSync(tabId, 200, false);
        } else if (next.kind === 'blur') {
          cancelFocusProbes();
          lastCastFocus = { editable: false, inputType: '', inputMode: '', enterKeyHint: '', multiline: false };
        }
        if (lastError !== null) {
          lastError = null;
          void broadcastState();
        }
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (text !== lastError) {
          lastError = text;
          void broadcastState();
        }
      }
    }
  } finally {
    inputBusy = false;
  }
}

function enqueueInput(msg) {
  if (boundTabId === null) return;
  if (msg.kind === 'move') {
    pendingMove = msg;
  } else if (msg.kind === 'wheel') {
    const { dx, dy } = latchWheelAxes(Number(msg.deltaX) || 0, Number(msg.deltaY) || 0);
    if (dx === 0 && dy === 0) return;
    if (pendingWheel !== null) {
      // Sum all wheel deltas arriving while CDP/DOM is busy into a single zero-backlog dispatch.
      pendingWheel = {
        ...msg,
        deltaX: wheelAxisLatch === 'y' ? 0 : (Number(pendingWheel.deltaX) || 0) + dx,
        deltaY: wheelAxisLatch === 'x' ? 0 : (Number(pendingWheel.deltaY) || 0) + dy,
      };
    } else {
      pendingWheel = { ...msg, deltaX: dx, deltaY: dy };
    }
  } else {
    inputQueue.push(msg);
  }
  void pumpInputQueue();
}

async function handleCommand(msg, senderTabId, senderPort = null) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'get-state':
    case 'refresh-tabs':
      await broadcastState();
      break;

    case 'set-mode': {
      const next = msg.mode === 'cdp' ? 'cdp' : 'dom';
      if (next !== inputMode) {
        inputMode = next;
        // Switching to DOM mode explicitly disables the Chrome debugger banner, so clear CDP viewport override too.
        if (next === 'dom' && squareViewport) {
          squareViewport = false;
        }
        lastError = null;
        await chrome.storage.local.set({ [MODE_STORAGE_KEY]: next }).catch(() => {});
        await syncCdpLifecycle();
      }
      await broadcastState();
      break;
    }

    case 'set-viewport': {
      cancelSquareResync();
      const nextSquare = Boolean(msg.square);
      const forceResync = Boolean(msg.forceResync);
      const rawSize = Number(msg.size);
      if (Number.isFinite(rawSize) && rawSize > 0) {
        squareViewportSize = Math.round(Math.min(SQUARE_VIEWPORT_MAX, Math.max(SQUARE_VIEWPORT_MIN, rawSize)));
      }
      squareViewport = nextSquare;
      lastError = null;
      await syncCdpLifecycle(Boolean(msg.fromCastRemote) || forceResync);
      if (cdpAttachedTabId !== null && cdpAttachedTabId === boundTabId) {
        if (nextSquare && (forceResync || squareAppliedTabId === boundTabId)) {
          await resyncSquareViewportOverride(boundTabId, true);
        } else {
          await syncSquareViewportOverride(true);
        }
      }
      await broadcastState();
      break;
    }

    case 'resync-viewport': {
      if (squareViewport && streamingActive && boundTabId !== null && cdpAttachedTabId === boundTabId) {
        await resyncSquareViewportOverride(boundTabId, true);
      }
      break;
    }

    case 'capture-picking': {
      capturePicking = Boolean(msg.active);
      if (capturePicking) {
        capturePickStartedAt = Date.now();
        captureSenderTabId = typeof senderTabId === 'number' ? senderTabId : null;
        captureReturnTabId = captureSenderTabId;
        activatedDuringPickTabId = null;
        captureAutoBindUntil = 0;
      } else {
        captureReturnTabId = null;
        stopTabHighlight(null, { restore: true });
      }
      break;
    }

    case 'capture-started': {
      capturePicking = false;
      streamingActive = true;
      lastError = null;
      if (typeof senderTabId === 'number') captureSenderTabId = senderTabId;
      stopTabHighlight(null, { restore: true });
      if (typeof msg.boundTabId === 'number') {
        captureAutoBindUntil = 0;
        await bindTabInternal(msg.boundTabId);
        scheduleReturnFocusToSender(msg.boundTabId, senderTabId);
      } else {
        const surface = typeof msg.displaySurface === 'string' ? msg.displaySurface : '';
        if (surface === 'window' || surface === 'monitor') {
          // Capturing a desktop application window or entire screen (not a Chrome tab):
          // unbind any previously bound tab & detach CDP so clicks never forward to the old tab.
          captureAutoBindUntil = 0;
          captureReturnTabId = null;
          activatedDuringPickTabId = null;
          await bindTabInternal(null);
        } else {
          // Keep a window after capture resolves in case Chrome fires tabs.onActivated slightly
          // after getDisplayMedia() resolves in the Ghost Cube tab.
          captureAutoBindUntil = Date.now() + 2500;
          await autoPickCapturedTab(
            typeof msg.label === 'string' ? msg.label : '',
            surface,
            senderTabId,
          );
        }
      }
      await syncCdpLifecycle();
      await broadcastState();
      break;
    }

    case 'set-streaming': {
      streamingActive = Boolean(msg.active) || castActive;
      if (!streamingActive) {
        capturePicking = false;
        captureAutoBindUntil = 0;
        captureReturnTabId = null;
        stopTabHighlight(null, { restore: true });
        clearInputQueues();
        lastError = null;
      }
      await syncCdpLifecycle();
      await broadcastState();
      break;
    }

    case 'bind-tab': {
      const nextId = typeof msg.tabId === 'number' ? msg.tabId : null;
      captureAutoBindUntil = 0;
      await bindTabInternal(nextId);
      await broadcastState();
      break;
    }

    case 'unbind-tab': {
      clearInputQueues();
      await detachCdp();
      boundTabId = null;
      lastError = null;
      viewportCache.clear();
      viewportRefreshing.clear();
      await broadcastState();
      break;
    }

    case 'open-and-capture': {
      const requestId = typeof msg.requestId === 'number' ? msg.requestId : 0;
      const reply = (payload) => {
        if (!senderPort) return;
        try {
          senderPort.postMessage({ type: 'open-and-capture-result', requestId, ...payload });
        } catch { /* disconnected */ }
      };
      const url = typeof msg.url === 'string' ? msg.url.trim() : '';
      if (!isCapturableUrl(url)) {
        reply({ error: 'Invalid URL' });
        return;
      }

      let senderTab = null;
      if (typeof senderTabId === 'number') {
        try {
          senderTab = await chrome.tabs.get(senderTabId);
        } catch { /* ignore */ }
      }

      // Open the URL in a background tab pinned at index 0 so it sits at the very top of Chrome's tab picker.
      const createOpts = { url, active: false, index: 0 };
      if (senderTab && typeof senderTab.windowId === 'number') {
        createOpts.windowId = senderTab.windowId;
      }
      let targetTab = null;
      try {
        targetTab = await chrome.tabs.create(createOpts);
      } catch (err) {
        reply({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (!targetTab || typeof targetTab.id !== 'number') {
        reply({ error: 'Could not open tab' });
        return;
      }

      recentOpenedTabId = targetTab.id;
      recentOpenedAt = Date.now();
      captureAutoBindUntil = 0;
      await bindTabInternal(targetTab.id);
      void broadcastState();

      // Blocking startup: wait for the tab's real title & favicon and paint Frame ON + ▶ Title
      // BEFORE opening the picker so frame 1 already shows the highlighted real favicon (no globe).
      const preparedHighlight = await prepareTabHighlight(targetTab.id);
      if (preparedHighlight) {
        await new Promise((r) => setTimeout(r, 60));
      }

      // Use chrome.desktopCapture with ['tab'] ONLY so Chrome hides "Window" and "Entire Screen" tabs.
      if (!chrome.desktopCapture || typeof chrome.desktopCapture.chooseDesktopMedia !== 'function' || !senderTab) {
        beginTabHighlightAnimation(preparedHighlight);
        reply({ fallback: true, tabId: targetTab.id });
        return;
      }

      // Refresh senderTab so its index/url are up to date after inserting index 0.
      try {
        senderTab = await chrome.tabs.get(senderTab.id);
      } catch { /* keep previous */ }

      capturePicking = true;
      capturePickStartedAt = Date.now();
      captureSenderTabId = senderTab.id;
      captureReturnTabId = senderTab.id;
      activatedDuringPickTabId = null;

      try {
        chrome.desktopCapture.chooseDesktopMedia(['tab'], senderTab, (streamId) => {
          capturePicking = false;
          const runtimeErr = chrome.runtime.lastError;
          if (runtimeErr) {
            reply({ fallback: true, tabId: targetTab.id, error: runtimeErr.message });
            return;
          }
          if (!streamId) {
            // User canceled the picker -> stop highlight and close the unused background tab we just created.
            captureReturnTabId = null;
            stopTabHighlight(targetTab.id, { restore: false });
            void (async () => {
              try { await chrome.tabs.remove(targetTab.id); } catch { /* ignore */ }
              if (boundTabId === targetTab.id) {
                boundTabId = null;
                await detachCdp();
              }
              await broadcastState();
              reply({ canceled: true, tabId: null });
            })();
            return;
          }
          stopTabHighlight(targetTab.id, { restore: true });
          // Chrome switches focus to the chosen tab as soon as desktopCapture starts;
          // return focus to the Ghost Cube tab right away (and again on capture-started).
          const returnTabId = senderTab.id;
          setTimeout(() => focusTabById(returnTabId), 80);
          reply({ streamId, tabId: targetTab.id });
        });
        // Start the intro 3× blink ONLY AFTER the picker dialog has been triggered (+ settle delay)
        // so the user actually sees the full intro flash inside the dialog!
        beginTabHighlightAnimation(preparedHighlight);
      } catch (err) {
        capturePicking = false;
        beginTabHighlightAnimation(preparedHighlight);
        reply({ fallback: true, tabId: targetTab.id, error: err instanceof Error ? err.message : String(err) });
      }
      break;
    }

    case 'open-url': {
      const url = typeof msg.url === 'string' ? msg.url.trim() : '';
      if (!isCapturableUrl(url)) return;
      let targetTab = null;
      if (msg.reuseBound && boundTabId !== null) {
        try {
          targetTab = await chrome.tabs.update(boundTabId, { url });
        } catch {
          targetTab = null;
        }
      }
      if (!targetTab) {
        const createOpts = { url, active: false };
        if (typeof senderTabId === 'number') {
          try {
            const senderTab = await chrome.tabs.get(senderTabId);
            if (typeof senderTab.windowId === 'number') createOpts.windowId = senderTab.windowId;
          } catch { /* ignore */ }
        }
        targetTab = await chrome.tabs.create(createOpts);
      }
      if (targetTab && typeof targetTab.id === 'number') {
        recentOpenedTabId = targetTab.id;
        recentOpenedAt = Date.now();
        await bindTabInternal(targetTab.id);
      }
      await broadcastState();
      break;
    }

    case 'navigate': {
      if (boundTabId === null) return;
      try {
        if (msg.action === 'back') await chrome.tabs.goBack(boundTabId);
        else if (msg.action === 'forward') await chrome.tabs.goForward(boundTabId);
        else if (msg.action === 'reload') await chrome.tabs.reload(boundTabId);
        else if (msg.action === 'goto' && isCapturableUrl(msg.url)) {
          await chrome.tabs.update(boundTabId, { url: msg.url });
        }
        viewportCache.delete(boundTabId);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await broadcastState();
      break;
    }

    case 'input':
      enqueueInput(msg);
      break;

    case 'cast-set-app-url': {
      const raw = typeof msg.appUrl === 'string' ? msg.appUrl.trim() : '';
      if (/^https?:\/\//i.test(raw)) {
        castAppUrl = raw;
        void chrome.storage.local.set({ [CAST_APP_URL_KEY]: castAppUrl }).catch(() => {});
        await broadcastState();
      }
      break;
    }

    case 'cast-start': {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : null;
      const rawAppUrl = typeof msg.appUrl === 'string' && /^https?:\/\//i.test(msg.appUrl.trim())
        ? msg.appUrl.trim()
        : castAppUrl;
      if (tabId === null) {
        castError = 'Unable to capture this tab.';
        castErrorDetails = `stage: cast-start\nMissing target tab ID.\ntimestamp: ${new Date().toISOString()}`;
        castState = 'error';
        await broadcastState();
        break;
      }
      castAppUrl = rawAppUrl;
      void chrome.storage.local.set({ [CAST_APP_URL_KEY]: castAppUrl }).catch(() => {});
      castActive = true;
      castTabId = tabId;
      castState = 'waiting';
      castError = null;
      castErrorDetails = null;
      streamingActive = true;
      lastError = null;

      await bindTabInternal(tabId);
      await syncCdpLifecycle();
      if (squareViewport && cdpAttachedTabId === tabId) {
        await syncSquareViewportOverride();
      }
      void broadcastState();

      let boundTabSummary = null;
      try {
        const t = await chrome.tabs.get(tabId);
        boundTabSummary = summarizeTab(t);
      } catch { /* ignore */ }

      try {
        const op = await ensureOffscreenPort();
        op.postMessage({
          type: 'cast-start',
          tabId,
          appUrl: castAppUrl,
          meta: buildExtensionCastMeta(boundTabSummary),
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        castActive = false;
        castTabId = null;
        castState = 'error';
        castError = errMsg;
        castErrorDetails = `stage: ensureOffscreenPort\n${errMsg}\ntabId: ${tabId}\ntimestamp: ${new Date().toISOString()}`;
      }
      await broadcastState();
      break;
    }

    case 'cast-stop': {
      await stopExtensionCast(true);
      break;
    }

    case 'cast-popup-stream-id-result': {
      const entry = pendingPopupStreamResolvers.get(msg.reqId);
      if (entry) {
        pendingPopupStreamResolvers.delete(msg.reqId);
        clearTimeout(entry.timer);
        entry.resolve({
          streamId: typeof msg.streamId === 'string' && msg.streamId ? msg.streamId : null,
          error: typeof msg.error === 'string' && msg.error ? msg.error : null,
        });
      }
      break;
    }

    case 'cast-manual-offer': {
      if (!castActive || !offscreenPort) {
        if (senderPort) {
          try { senderPort.postMessage({ type: 'cast-manual-offer-result', offer: null, error: 'Cast not active.' }); } catch { /* ignore */ }
        }
        break;
      }
      pendingManualOfferResolvers.push((res) => {
        if (senderPort) {
          try { senderPort.postMessage({ type: 'cast-manual-offer-result', ...res }); } catch { /* ignore */ }
        }
      });
      try { offscreenPort.postMessage({ type: 'cast-manual-offer' }); } catch { /* ignore */ }
      break;
    }

    case 'cast-manual-answer': {
      if (!castActive || !offscreenPort || typeof msg.answer !== 'string') {
        if (senderPort) {
          try { senderPort.postMessage({ type: 'cast-manual-answer-result', ok: false }); } catch { /* ignore */ }
        }
        break;
      }
      pendingManualAnswerResolvers.push((ok) => {
        if (senderPort) {
          try { senderPort.postMessage({ type: 'cast-manual-answer-result', ok }); } catch { /* ignore */ }
        }
      });
      try { offscreenPort.postMessage({ type: 'cast-manual-answer', answer: msg.answer }); } catch { /* ignore */ }
      break;
    }

    default:
      break;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'ghost-cube-page') {
    const senderTabId = port.sender?.tab?.id ?? null;
    pagePorts.set(port, senderTabId);
    port.onMessage.addListener((msg) => {
      void handleCommand(msg, senderTabId, port);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      pagePorts.delete(port);
      if (pagePorts.size === 0 && !castActive) {
        streamingActive = false;
        stopTabHighlight(null, { restore: true });
        void detachCdp();
      }
    });
    void broadcastState();
  } else if (port.name === 'ghost-cube-popup') {
    popupPorts.add(port);
    port.onMessage.addListener((msg) => {
      void handleCommand(msg, null, port);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      popupPorts.delete(port);
      if (castActive && popupPorts.size === 0) {
        void syncCdpLifecycle();
      }
    });
    void broadcastState();
  } else if (port.name === 'ghost-cube-offscreen') {
    offscreenPort = port;
    for (const w of offscreenWaiters.splice(0)) w.resolve(port);
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'cast-request-stream-id') {
        const reqId = msg.reqId;
        const requestedTabId = typeof msg.tabId === 'number' ? msg.tabId : castTabId;
        void (async () => {
          const reply = (payload) => {
            try { port.postMessage({ type: 'cast-stream-id', reqId, ...payload }); } catch { /* closed */ }
          };
          const diag = {
            version: VERSION,
            tabId: requestedTabId,
            cdpAttached: cdpAttachedTabId !== null && cdpAttachedTabId === requestedTabId,
            squareViewport,
            inputMode,
            capturedTabs: [],
          };
          try {
            if (typeof chrome.tabCapture?.getCapturedTabs === 'function') {
              const captured = await new Promise((resolve) => {
                chrome.tabCapture.getCapturedTabs((list) => {
                  void chrome.runtime.lastError;
                  resolve(Array.isArray(list) ? list : []);
                });
              });
              diag.capturedTabs = captured;
            }
          } catch { /* ignore */ }

          if (typeof requestedTabId !== 'number') {
            reply({
              streamId: null,
              error: 'No target tab selected for casting.',
              details: `stage: getMediaStreamId\nNo target tab selected.\ntimestamp: ${new Date().toISOString()}`,
              diag,
            });
            return;
          }

          let tab = null;
          try {
            tab = await chrome.tabs.get(requestedTabId);
          } catch (err) {
            const msgText = err instanceof Error ? err.message : String(err);
            reply({
              streamId: null,
              error: 'Target tab is no longer open.',
              details: `stage: chrome.tabs.get\n${msgText}\ntabId: ${requestedTabId}\ntimestamp: ${new Date().toISOString()}`,
              diag,
            });
            return;
          }

          diag.tabUrl = tab?.url || '';
          diag.tabStatus = tab?.status || '';
          diag.tabActive = Boolean(tab?.active);
          diag.tabIncognito = Boolean(tab?.incognito);

          if (!isCapturableUrl(diag.tabUrl)) {
            reply({
              streamId: null,
              error: 'Tab navigated to a non-capturable page.',
              details: `stage: validateTabUrl\nTab URL is not HTTP/HTTPS: ${diag.tabUrl || '(empty)'}\ntabId: ${requestedTabId}\ntimestamp: ${new Date().toISOString()}`,
              diag,
            });
            return;
          }

          // Mint a fresh single-use streamId in the background worker immediately before
          // offscreen.js calls getUserMedia() (~1-2ms round-trip, so the ID never expires).
          const swAttempt = await new Promise((resolve) => {
            try {
              chrome.tabCapture.getMediaStreamId({ targetTabId: requestedTabId }, (id) => {
                const err = chrome.runtime.lastError;
                if (err) resolve({ streamId: null, error: err.message });
                else if (!id) resolve({ streamId: null, error: 'Tab capture returned an empty stream ID.' });
                else resolve({ streamId: id, error: null });
              });
            } catch (err) {
              resolve({ streamId: null, error: err instanceof Error ? err.message : String(err) });
            }
          });

          if (swAttempt.streamId) {
            diag.streamIdSource = 'background';
            reply({ streamId: swAttempt.streamId, diag });
            return;
          }

          // Fallback: if an extension popup is currently open, try minting from the popup context.
          let popupErr = null;
          if (popupPorts.size > 0) {
            const popupPort = popupPorts.values().next().value;
            const pReqId = nextPopupStreamReqId++;
            const popupAttempt = await new Promise((resolve) => {
              const timer = setTimeout(() => {
                pendingPopupStreamResolvers.delete(pReqId);
                resolve({ streamId: null, error: 'Timed out waiting for popup stream ID fallback.' });
              }, 1500);
              pendingPopupStreamResolvers.set(pReqId, { resolve, timer });
              try {
                popupPort.postMessage({ type: 'cast-request-popup-stream-id', reqId: pReqId, tabId: requestedTabId });
              } catch (err) {
                clearTimeout(timer);
                pendingPopupStreamResolvers.delete(pReqId);
                resolve({ streamId: null, error: err instanceof Error ? err.message : String(err) });
              }
            });
            if (popupAttempt.streamId) {
              diag.streamIdSource = 'popup';
              reply({ streamId: popupAttempt.streamId, diag });
              return;
            }
            popupErr = popupAttempt.error;
          }

          const rawErr = swAttempt.error || popupErr || 'Unable to capture this tab.';
          const friendlyErr = /not been invoked|activeTab/i.test(rawErr)
            ? 'Tab capture permission expired — click the extension icon on this tab and press Retry.'
            : rawErr;
          const detailLines = [
            'stage: chrome.tabCapture.getMediaStreamId',
            `background error: ${swAttempt.error || 'none'}`,
            ...(popupErr ? [`popup fallback error: ${popupErr}`] : []),
            `tabId: ${requestedTabId}`,
            `tabUrl: ${diag.tabUrl}`,
            `tabState: status=${diag.tabStatus}, active=${diag.tabActive}, incognito=${diag.tabIncognito}`,
            `capturedTabs: ${diag.capturedTabs.length ? diag.capturedTabs.map((t) => `tab=${t.tabId}:${t.status}`).join(', ') : 'none'}`,
            `bridge: mode=${inputMode}, cdpAttached=${diag.cdpAttached}, square=${squareViewport}`,
            `timestamp: ${new Date().toISOString()}`,
          ];
          reply({
            streamId: null,
            error: friendlyErr,
            details: detailLines.join('\n'),
            diag,
          });
        })();
      } else if (msg.type === 'cast-dc-open') {
        if (castTabId !== null) {
          scheduleCastEditableRectsSync(castTabId, 60, true);
        }
      } else if (msg.type === 'cast-stream-live') {
        // Phone already scanned the QR code and tab capture started: attach CDP and
        // apply Square 1:1 immediately, then bounce once after Chrome's debugging infobar
        // finishes animating so the captured video surface snaps cleanly to 1:1.
        void (async () => {
          await syncCdpLifecycle(true);
          if (squareViewport && castTabId !== null && boundTabId === castTabId && cdpAttachedTabId === castTabId) {
            scheduleCastSquareResync(castTabId, 420);
          }
          void broadcastState();
        })();
      } else if (msg.type === 'cast-status') {
        const prevState = castState;
        castState = msg.state || 'waiting';
        castUrl = msg.url || castUrl;
        castCreds = msg.creds || castCreds;
        castRelays = typeof msg.relays === 'number' ? msg.relays : 0;
        castError = msg.error || null;
        castErrorDetails = msg.errorDetails || (castError ? castError : null);
        if (castState === 'connected' && prevState !== 'connected') {
          void (async () => {
            await syncCdpLifecycle(true);
            if (squareViewport && castTabId !== null && boundTabId === castTabId && cdpAttachedTabId === castTabId) {
              scheduleCastSquareResync(castTabId, 380);
            }
            if (castTabId !== null) {
              scheduleCastEditableRectsSync(castTabId, 120, true);
            }
            void broadcastState();
          })();
        }
        void broadcastState();
      } else if (msg.type === 'cast-error') {
        castActive = false;
        castTabId = null;
        castState = 'error';
        castError = msg.error || 'Cast failed.';
        castErrorDetails = msg.details || castError;
        void broadcastState();
      } else if (msg.type === 'cast-stopped') {
        void stopExtensionCast(true);
      } else if (msg.type === 'cast-input' && msg.event) {
        enqueueInput(msg.event);
      } else if (msg.type === 'cast-navigate') {
        void handleCommand({ type: 'navigate', action: msg.action, url: msg.url }, null);
      } else if (msg.type === 'cast-square') {
        void handleCommand({
          type: 'set-viewport',
          square: msg.enabled,
          size: msg.size,
          forceResync: Boolean(msg.forceResync),
          fromCastRemote: true,
        }, null);
      } else if (msg.type === 'cast-manual-offer-result') {
        const res = {
          offer: msg.offer ?? null,
          ...(msg.error ? { error: msg.error } : {}),
          ...(msg.details ? { details: msg.details } : {}),
        };
        for (const fn of pendingManualOfferResolvers.splice(0)) fn(res);
      } else if (msg.type === 'cast-manual-answer-result') {
        for (const fn of pendingManualAnswerResolvers.splice(0)) fn(Boolean(msg.ok));
      }
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (offscreenPort === port) offscreenPort = null;
      if (castActive) {
        void stopExtensionCast(false);
      }
    });
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === cdpAttachedTabId) {
    cdpAttachedTabId = null;
    if (squareAppliedTabId === source.tabId) {
      squareAppliedTabId = null;
      squareAppliedSize = 0;
    }
    if (reason === 'canceled_by_user') {
      // User dismissed Chrome's debugging banner -> cleanly fall back to DOM mode and disable CDP viewport override.
      squareViewport = false;
      if (inputMode === 'cdp') {
        inputMode = 'dom';
        void chrome.storage.local.set({ [MODE_STORAGE_KEY]: 'dom' }).catch(() => {});
      }
    }
    void broadcastState();
  }
});

async function recordTabActivation(tabId) {
  const excludedTabIds = getExcludedTabIds();
  if (excludedTabIds.has(tabId)) return;
  const wasPicking = capturePicking;
  const wasWaiting = typeof pickWaitResolver === 'function';
  const wasInWindow = streamingActive && Date.now() <= captureAutoBindUntil;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !isCapturableUrl(tab.url || tab.pendingUrl)) return;
    lastNonGhostActiveTabId = tabId;
    if (typeof pickWaitResolver === 'function') {
      pickWaitResolver(tabId);
    } else if (capturePicking) {
      activatedDuringPickTabId = tabId;
    } else if (wasPicking || wasWaiting || wasInWindow || (streamingActive && Date.now() <= captureAutoBindUntil)) {
      captureAutoBindUntil = 0;
      await bindTabInternal(tabId);
      await broadcastState();
      scheduleReturnFocusToSender(tabId);
    }
  } catch { /* tab closed */ }
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  void recordTabActivation(activeInfo.tabId);
  void syncSquareViewportForTabActivation();
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  if (!capturePicking && typeof pickWaitResolver !== 'function' && !(streamingActive && Date.now() <= captureAutoBindUntil)) return;
  chrome.tabs.query({ active: true, windowId }).then(([tab]) => {
    if (tab && typeof tab.id === 'number') {
      void recordTabActivation(tab.id);
    }
  }).catch(() => {});
});

// Automatically re-inject bridge-content.js into already-open Ghost Cube tabs after an extension
// install/reload/restart so users never need to refresh existing tabs!
async function reinjectExistingGhostTabs() {
  try {
    const all = await chrome.tabs.query({});
    for (const tab of all) {
      if (typeof tab.id !== 'number' || !isCapturableUrl(tab.url)) continue;
      try {
        const [check] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => Boolean(document.querySelector('svg#cube')),
        });
        if (check?.result) {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['bridge-content.js'],
          });
        }
      } catch {
        // Discarded or restricted tab — skip quietly.
      }
    }
  } catch { /* ignore */ }
}

if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    void reinjectExistingGhostTabs();
  });
}
if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    void reinjectExistingGhostTabs();
  });
}
void reinjectExistingGhostTabs();

chrome.tabs.onRemoved.addListener((tabId) => {
  viewportCache.delete(tabId);
  if (activeHighlight && activeHighlight.tabId === tabId) {
    stopTabHighlight(tabId, { restore: false });
  }
  if (tabId === lastNonGhostActiveTabId) lastNonGhostActiveTabId = null;
  if (tabId === activatedDuringPickTabId) activatedDuringPickTabId = null;
  if (tabId === recentOpenedTabId) recentOpenedTabId = null;
  if (tabId === castTabId) {
    void stopExtensionCast(true);
  }
  if (tabId === antiLockTabId) {
    antiLockTabId = null;
  }
  if (tabId === boundTabId) {
    cancelSquareResync();
    boundTabWasActivated = false;
    boundTabId = null;
    if (cdpAttachedTabId === tabId) cdpAttachedTabId = null;
    if (squareAppliedTabId === tabId) {
      squareAppliedTabId = null;
      squareAppliedSize = 0;
    }
    void broadcastState();
  } else if (pagePorts.size > 0 || popupPorts.size > 0) {
    void broadcastState();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (activeHighlight && activeHighlight.tabId === tabId) {
    if (changeInfo.favIconUrl || changeInfo.status === 'complete') {
      void handleActiveHighlightTabUpdate(tabId, changeInfo);
    }
    // Avoid spamming state broadcasts on our own ▶ / ▷ title blink ticks.
    if (changeInfo.title && !changeInfo.status && !changeInfo.url) return;
  }
  if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
    viewportCache.delete(tabId);
    if (changeInfo.status === 'complete' && tabId === boundTabId && streamingActive) {
      if (squareViewport && cdpAttachedTabId === tabId) {
        void syncSquareViewportOverride(true);
      }
      void syncCaptureAntiLock(true);
      scheduleCastEditableRectsSync(tabId, 180, true);
    }
    if (tabId === boundTabId || pagePorts.size > 0 || popupPorts.size > 0) {
      void broadcastState();
    }
  }
});
