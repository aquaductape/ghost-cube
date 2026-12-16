// Editable field inspection (for desktop focus handoff + mobile Cast soft keyboard)
// and Chromium Viz AnimatedContentSampler anti-lock helpers injected into bound tabs.

import type { LiveTabEditableRect } from '../live-tab/live-tab-bridge';

export interface EditableFocusProbe {
  readonly editable: boolean;
  readonly inputType?: string;
  readonly inputMode?: string;
  readonly enterKeyHint?: string;
  readonly multiline?: boolean;
  readonly rect?: { readonly u0: number; readonly v0: number; readonly u1: number; readonly v1: number } | null;
}

interface CdpEvalResponse {
  result?: {
    value?: unknown;
  };
}

interface AntiLockWindow extends Window {
  __ghostAntiLockActive?: boolean;
  __ghostAntiLockVersion?: number;
  __ghostStopCaptureAntiLock?: () => void;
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

export async function inspectTabEditableRects(tabId: number, useCdp: boolean): Promise<LiveTabEditableRect[]> {
  if (useCdp) {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: INSPECT_EDITABLE_RECTS_EXPR,
      returnByValue: true,
    }) as CdpEvalResponse | undefined;
    return Array.isArray(res?.result?.value) ? (res.result.value as LiveTabEditableRect[]) : [];
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (): LiveTabEditableRect[] => {
      try {
        const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
        const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
        const skip: Record<string, number> = {
          button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1, range: 1, color: 1, file: 1, image: 1, hidden: 1,
        };
        const out: LiveTabEditableRect[] = [];
        const seen = new Set<Element>();
        let visited = 0;
        const checkEl = (el: Element | null, offX: number, offY: number): void => {
          if (!el || seen.has(el) || out.length >= 48) return;
          const tag = (el.tagName || '').toLowerCase();
          const ce = el instanceof HTMLElement && Boolean(el.isContentEditable);
          const role = (el.getAttribute('role') || '').toLowerCase();
          const type = el instanceof HTMLInputElement ? String(el.type || 'text').toLowerCase() : '';
          const editable = ce
            || tag === 'textarea'
            || (el instanceof HTMLInputElement && !skip[type] && !el.disabled && !el.readOnly)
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
            inputMode: el.getAttribute('inputmode') || '',
            enterKeyHint: el.getAttribute('enterkeyhint') || '',
            multiline: tag === 'textarea' || ce,
          });
        };
        const scanRoot = (root: Document | ShadowRoot | null, offX: number, offY: number, depth: number): void => {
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
              } else if (node instanceof HTMLIFrameElement) {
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
  return Array.isArray(res?.result) ? (res.result as LiveTabEditableRect[]) : [];
}

export async function inspectTabEditableFocus(tabId: number, useCdp: boolean): Promise<EditableFocusProbe> {
  if (useCdp) {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: INSPECT_EDITABLE_EXPR,
      returnByValue: true,
    }) as CdpEvalResponse | undefined;
    const val = res?.result?.value;
    return val && typeof val === 'object' ? (val as EditableFocusProbe) : { editable: false };
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (): EditableFocusProbe => {
      try {
        let el: Element | null = document.activeElement;
        for (let depth = 0; depth < 8 && el; depth++) {
          if (el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
            continue;
          }
          if (el instanceof HTMLIFrameElement) {
            try {
              const inner = el.contentDocument && el.contentDocument.activeElement;
              if (inner && inner !== el) { el = inner; continue; }
            } catch { /* cross-origin */ }
          }
          break;
        }
        if (!el) return { editable: false };
        const tag = (el.tagName || '').toLowerCase();
        const ce = el instanceof HTMLElement && Boolean(el.isContentEditable);
        const role = (el.getAttribute('role') || '').toLowerCase();
        const skip: Record<string, number> = {
          button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1, range: 1, color: 1, file: 1, image: 1, hidden: 1,
        };
        const type = el instanceof HTMLInputElement ? String(el.type || 'text').toLowerCase() : '';
        const editable = ce
          || tag === 'textarea'
          || (el instanceof HTMLInputElement && !skip[type] && !el.disabled && !el.readOnly)
          || (role === 'textbox' && !el.hasAttribute('aria-readonly') && !el.hasAttribute('aria-disabled'));
        if (!editable) return { editable: false };
        return {
          editable: true,
          inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),
          inputMode: el.getAttribute('inputmode') || '',
          enterKeyHint: el.getAttribute('enterkeyhint') || '',
          multiline: tag === 'textarea' || ce,
        };
      } catch {
        return { editable: false };
      }
    },
  });
  return res?.result && typeof res.result === 'object'
    ? (res.result as EditableFocusProbe)
    : { editable: false };
}

// Prevent Chromium's Viz `AnimatedContentSampler` (1000ms lock-in / 250ms unlock
// timeout in `animated_content_sampler.cc`) from locking onto a sub-region animation
// on the captured tab and dropping ~250ms of scroll frames when scrolling resumes.
// Cycles 5 tile-separated sub-viewport 1×1 pixel pairs (0.5% opacity, invisible) on
// 2 of every 3 rAF ticks while live capture is actively streaming in the background.
export async function startCaptureAntiLockOnTab(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const ANTI_LOCK_VERSION = 2;
        const win = window as AntiLockWindow;
        if (win.__ghostAntiLockActive && win.__ghostAntiLockVersion === ANTI_LOCK_VERSION) return;
        if (typeof win.__ghostStopCaptureAntiLock === 'function') {
          win.__ghostStopCaptureAntiLock();
        }
        win.__ghostAntiLockActive = true;
        win.__ghostAntiLockVersion = ANTI_LOCK_VERSION;
        const root = document.createElement('div');
        root.id = '__ghost-anti-lock';
        root.setAttribute('aria-hidden', 'true');
        root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:layout style;';
        // 5 tile-separated pairs: left 65%, right 65%, top 65%, bottom 65%, full 100%.
        const specs: readonly [string, string][] = [
          ['left:0;top:0;', 'left:65%;bottom:0;'],
          ['left:35%;top:0;', 'right:0;bottom:0;'],
          ['left:0;top:0;', 'right:0;top:65%;'],
          ['left:0;top:35%;', 'right:0;bottom:0;'],
          ['left:0;top:0;', 'right:0;bottom:0;'],
        ];
        const baseCss = 'position:fixed;width:1px;height:1px;pointer-events:none;background:rgba(255,255,255,0.005);';
        const pairs: [HTMLDivElement, HTMLDivElement, boolean][] = specs.map(([posA, posB]) => {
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
        const tick = (): void => {
          if (!win.__ghostAntiLockActive) return;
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
        win.__ghostStopCaptureAntiLock = () => {
          win.__ghostAntiLockActive = false;
          delete win.__ghostAntiLockVersion;
          if (raf) cancelAnimationFrame(raf);
          raf = 0;
          try { root.remove(); } catch { /* ignore */ }
          delete win.__ghostStopCaptureAntiLock;
        };
      },
    });
  } catch {
    // Non-scriptable tab (chrome://, Web Store, etc.) or tab already closed.
  }
}

export async function stopCaptureAntiLockOnTab(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const win = window as AntiLockWindow;
        if (typeof win.__ghostStopCaptureAntiLock === 'function') {
          win.__ghostStopCaptureAntiLock();
        } else {
          win.__ghostAntiLockActive = false;
          delete win.__ghostAntiLockVersion;
          const el = document.getElementById('__ghost-anti-lock');
          if (el) el.remove();
        }
      },
    });
  } catch {
    // Tab already closed or navigated away.
  }
}
