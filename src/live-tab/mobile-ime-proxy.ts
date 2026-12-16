// Hidden in-viewport IME proxy for mobile live-tab sessions (Android WebView bridge
// and remote Chromium browser). When an editable field inside a streamed site gains
// focus, this opens the native mobile soft keyboard, streams live typing / swipe /
// autocorrect / Backspace / Enter back to the remote site, and signals the UI to
// hide the bottom navigation bar until the keyboard is dismissed.

import type { RemoteBrowserInputEvent, RemoteEditableFocus } from './remote-browser-client';
import { debugIosKb } from '../dev/ios-kb-debug';

const SENTINEL = '\u200B';

const PROXY_STYLE = [
  'position:fixed',
  'top:0',
  'left:0',
  'width:2px',
  'height:2px',
  'padding:0',
  'margin:0',
  'border:0',
  'outline:none',
  'opacity:0.001',
  'background:transparent',
  'color:transparent',
  'caret-color:transparent',
  'font-size:16px',
  'line-height:1',
  'pointer-events:none',
  'resize:none',
  'overflow:hidden',
  'z-index:0',
].join(';');

const VALID_INPUT_MODES = new Set(['none', 'text', 'decimal', 'numeric', 'tel', 'search', 'email', 'url']);
const VALID_ENTER_HINTS = new Set(['enter', 'done', 'go', 'next', 'previous', 'search', 'send']);

export interface MobileImeProxy {
  open(focus: RemoteEditableFocus, opts?: { fromGesture?: boolean }): void;
  close(options?: { blurRemote?: boolean }): void;
  isOpen(): boolean;
  dispose(): void;
}

function longestCommonPrefix(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  // Never split a UTF-16 surrogate pair in half.
  if (i > 0 && i < a.length && (a.charCodeAt(i - 1) & 0xfc00) === 0xd800) {
    i--;
  }
  return i;
}

function countCodePoints(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if ((code & 0xfc00) === 0xd800 && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      i++;
    }
    count++;
  }
  return count;
}

export function createMobileImeProxy(options: {
  sendInput: (event: RemoteBrowserInputEvent) => void;
  onOpenChange: (open: boolean) => void;
}): MobileImeProxy {
  const { sendInput, onOpenChange } = options;

  let inputEl: HTMLInputElement | null = null;
  let textareaEl: HTMLTextAreaElement | null = null;
  let activeEl: HTMLInputElement | HTMLTextAreaElement | null = null;
  let currentFocus: RemoteEditableFocus | null = null;
  let openState = false;
  let composing = false;
  let committed = '';
  let internalBlurGuard = false;
  let baseViewportHeight = 0;
  let keyboardSeenShrunk = false;
  let openedAt = 0;
  let disposed = false;

  const setOpenState = (next: boolean): void => {
    if (openState === next) return;
    openState = next;
    onOpenChange(next);
  };

  const sendKey = (key: string, code: string, keyCode: number): void => {
    sendInput({ kind: 'keydown', key, code, keyCode });
    sendInput({ kind: 'keyup', key, code, keyCode });
  };

  const emitBackspaces = (count: number): void => {
    for (let i = 0; i < count; i++) {
      sendKey('Backspace', 'Backspace', 8);
    }
  };

  const emitTextWithNewlines = (text: string): void => {
    if (!text) return;
    if (!text.includes('\n') && !text.includes('\r')) {
      sendInput({ kind: 'text', text });
      return;
    }
    const parts = text.replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) sendInput({ kind: 'text', text: parts[i] });
      if (i + 1 < parts.length) sendKey('Enter', 'Enter', 13);
    }
  };

  const resetBuffer = (el: HTMLInputElement | HTMLTextAreaElement): void => {
    el.value = SENTINEL;
    committed = '';
    try {
      el.setSelectionRange(1, 1);
    } catch { /* ignore unsupported types */ }
  };

  const syncBuffer = (el: HTMLInputElement | HTMLTextAreaElement, flushIfNotComposing: boolean): void => {
    if (!openState || el !== activeEl) return;
    const raw = el.value;

    if (!raw.startsWith(SENTINEL)) {
      if (raw.length === 0) {
        // User deleted the sentinel (and any remaining uncommitted chars) via Backspace.
        emitBackspaces(countCodePoints(committed) + 1);
        resetBuffer(el);
        return;
      }
      // Rare IME case: full replacement wiped the leading sentinel.
      const p = longestCommonPrefix(committed, raw);
      emitBackspaces(countCodePoints(committed.slice(p)));
      emitTextWithNewlines(raw.slice(p));
      if (flushIfNotComposing && !composing) {
        resetBuffer(el);
      } else {
        committed = raw;
        el.value = SENTINEL + raw;
        try {
          el.setSelectionRange(el.value.length, el.value.length);
        } catch { /* ignore */ }
      }
      return;
    }

    const next = raw.slice(SENTINEL.length);
    const p = longestCommonPrefix(committed, next);
    const removed = countCodePoints(committed.slice(p));
    if (removed > 0) emitBackspaces(removed);
    const added = next.slice(p);
    if (added.length > 0) emitTextWithNewlines(added);

    if (flushIfNotComposing && !composing) {
      resetBuffer(el);
    } else {
      committed = next;
    }
  };

  const submitEnter = (el: HTMLInputElement | HTMLTextAreaElement): void => {
    syncBuffer(el, true);
    sendKey('Enter', 'Enter', 13);
    if (!currentFocus?.multiline) {
      close({ blurRemote: false });
    }
  };

  const attachProxyEvents = (el: HTMLInputElement | HTMLTextAreaElement): void => {
    el.addEventListener('compositionstart', () => {
      composing = true;
    });

    el.addEventListener('compositionend', () => {
      composing = false;
      syncBuffer(el, true);
    });

    el.addEventListener('beforeinput', (rawEvent) => {
      if (!openState || el !== activeEl) return;
      const event = rawEvent as InputEvent;
      if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') {
        event.preventDefault();
        submitEnter(el);
      }
    });

    el.addEventListener('input', () => {
      syncBuffer(el, true);
    });

    el.addEventListener('keydown', (rawEvent) => {
      if (!openState || el !== activeEl) return;
      const event = rawEvent as KeyboardEvent;
      event.stopPropagation();
      // Android Gboard fires keyCode 229 / 'Unidentified' for IME text; let `input` handle it.
      if (event.isComposing || event.key === 'Unidentified' || event.keyCode === 229) return;

      if (event.key === 'Enter') {
        event.preventDefault();
        submitEnter(el);
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        sendKey('Escape', 'Escape', 27);
        close({ blurRemote: true });
        return;
      }

      if (event.key === 'Backspace') {
        // When the buffer only holds the sentinel, dispatch Backspace directly for hardware/BT keyboards.
        if (el.value === SENTINEL) {
          event.preventDefault();
          sendKey('Backspace', 'Backspace', 8);
        }
        return;
      }

      if (
        event.key === 'Tab'
        || event.key === 'Delete'
        || event.key === 'ArrowLeft'
        || event.key === 'ArrowRight'
        || event.key === 'ArrowUp'
        || event.key === 'ArrowDown'
      ) {
        event.preventDefault();
        sendKey(event.key, event.code || event.key, event.keyCode || 0);
      }
    });

    el.addEventListener('blur', () => {
      if (import.meta.env.DEV) {
        debugIosKb('ime.blur', {
          id: el.id,
          guard: internalBlurGuard,
          openState,
          elapsedMs: Math.round(performance.now() - openedAt),
          activeAfter: document.activeElement?.id || document.activeElement?.tagName || 'none',
        });
      }
      if (internalBlurGuard) return;
      if (openState && activeEl === el) {
        close({ blurRemote: false });
      }
    });
  };

  const ensureElements = (): { input: HTMLInputElement; textarea: HTMLTextAreaElement } => {
    if (!inputEl) {
      const inp = document.createElement('input');
      inp.id = 'live-tab-ime-input';
      inp.dataset.liveTabImeProxy = 'true';
      inp.type = 'text';
      inp.tabIndex = -1;
      inp.autocomplete = 'off';
      inp.spellcheck = false;
      inp.setAttribute('autocorrect', 'off');
      inp.setAttribute('aria-label', 'Live tab text input');
      inp.setAttribute('aria-hidden', 'true');
      inp.style.cssText = PROXY_STYLE;
      attachProxyEvents(inp);
      document.body.append(inp);
      inputEl = inp;
    }
    if (!textareaEl) {
      const ta = document.createElement('textarea');
      ta.id = 'live-tab-ime-textarea';
      ta.dataset.liveTabImeProxy = 'true';
      ta.rows = 1;
      ta.tabIndex = -1;
      ta.autocomplete = 'off';
      ta.spellcheck = false;
      ta.setAttribute('autocorrect', 'off');
      ta.setAttribute('aria-label', 'Live tab multiline text input');
      ta.setAttribute('aria-hidden', 'true');
      ta.style.cssText = PROXY_STYLE;
      attachProxyEvents(ta);
      document.body.append(ta);
      textareaEl = ta;
    }
    return { input: inputEl, textarea: textareaEl };
  };

  const applyInputHints = (
    el: HTMLInputElement | HTMLTextAreaElement,
    focus: RemoteEditableFocus,
  ): void => {
    const rawType = focus.inputType.toLowerCase();
    const rawMode = focus.inputMode.toLowerCase();
    const rawHint = focus.enterKeyHint.toLowerCase();

    if (el instanceof HTMLInputElement) {
      // Avoid `type="email"` and `type="number"` because the HTML spec disallows `setSelectionRange` on them;
      // use `type="text"` + `inputMode` to get the exact mobile keypad while keeping sentinel selection intact.
      const nextType = rawType === 'password'
        ? 'password'
        : rawType === 'search'
          ? 'search'
          : rawType === 'tel'
            ? 'tel'
            : rawType === 'url'
              ? 'url'
              : 'text';
      if (el.type !== nextType) el.type = nextType;
    }

    let mode = VALID_INPUT_MODES.has(rawMode) ? rawMode : '';
    if (!mode) {
      if (rawType === 'email') mode = 'email';
      else if (rawType === 'number') mode = 'decimal';
      else if (rawType === 'tel') mode = 'tel';
      else if (rawType === 'url') mode = 'url';
      else if (rawType === 'search') mode = 'search';
      else mode = 'text';
    }
    el.inputMode = mode;

    const hint = VALID_ENTER_HINTS.has(rawHint)
      ? rawHint
      : (rawType === 'search' ? 'search' : (focus.multiline ? 'enter' : 'go'));
    el.enterKeyHint = hint;

    const noAutoCap = rawType === 'url' || rawType === 'email' || rawType === 'password' || rawType === 'search';
    el.setAttribute('autocapitalize', noAutoCap ? 'none' : 'sentences');
  };

  const onViewportResize = (): void => {
    if (!openState || disposed) return;
    const vv = window.visualViewport;
    const curH = vv ? Math.min(window.innerHeight, vv.height) : window.innerHeight;
    const delta = baseViewportHeight - curH;
    if (import.meta.env.DEV) {
      debugIosKb('ime.vv', {
        innerH: window.innerHeight,
        vvH: vv ? Math.round(vv.height) : null,
        baseH: Math.round(baseViewportHeight),
        delta: Math.round(delta),
        shrunk: keyboardSeenShrunk,
      });
    }
    if (delta >= 120) {
      keyboardSeenShrunk = true;
      return;
    }
    if (keyboardSeenShrunk && delta < 60 && performance.now() - openedAt > 250) {
      // User dismissed the soft keyboard (e.g. Android Back button / hide-keyboard button).
      close({ blurRemote: false });
    }
  };

  window.visualViewport?.addEventListener('resize', onViewportResize);
  window.addEventListener('resize', onViewportResize);

  const open = (focus: RemoteEditableFocus, opts?: { fromGesture?: boolean }): void => {
    if (disposed || !focus.editable) return;
    const { input, textarea } = ensureElements();
    const target = focus.multiline ? textarea : input;
    const other = focus.multiline ? input : textarea;
    const wasAlreadyOpen = openState;
    const fromGesture = Boolean(opts?.fromGesture);

    // If the proxy is already open & focused on this exact element (e.g. an async
    // desktop input-focus confirmation arriving right after a synchronous touchend
    // focus on iOS Safari), never blur/refocus — doing so asynchronously dismisses
    // the iOS keyboard.
    if (wasAlreadyOpen && activeEl === target && document.activeElement === target && !fromGesture) {
      if (import.meta.env.DEV) {
        debugIosKb('ime.open-skip-already-focused', { id: target.id, focus });
      }
      currentFocus = focus;
      return;
    }

    const activeBefore = import.meta.env.DEV
      ? (document.activeElement?.id || document.activeElement?.tagName || 'none')
      : '';

    currentFocus = focus;
    applyInputHints(target, focus);
    target.removeAttribute('aria-hidden');
    other.setAttribute('aria-hidden', 'true');

    internalBlurGuard = true;
    try {
      if (document.activeElement === other) {
        other.blur();
      } else if (document.activeElement === target && !fromGesture) {
        // Re-focusing an already-focused element nudges Android Chrome to re-show the soft keyboard
        // if the user previously hid it without triggering a DOM blur.
        target.blur();
      }
    } finally {
      internalBlurGuard = false;
    }

    activeEl = target;
    composing = false;
    resetBuffer(target);
    const curFullH = Math.max(window.innerHeight, window.visualViewport?.height ?? window.innerHeight);
    if (!wasAlreadyOpen) {
      baseViewportHeight = curFullH;
      keyboardSeenShrunk = false;
    } else {
      baseViewportHeight = Math.max(baseViewportHeight, curFullH);
    }
    openedAt = performance.now();
    setOpenState(true);

    try {
      target.focus({ preventScroll: true });
      target.setSelectionRange(1, 1);
    } catch { /* ignore */ }
    if (window.scrollY !== 0) {
      try { window.scrollTo(0, 0); } catch { /* ignore */ }
    }
    try {
      const vk = (navigator as Navigator & { virtualKeyboard?: { show?: () => void } }).virtualKeyboard;
      vk?.show?.();
    } catch { /* ignore */ }
    if (import.meta.env.DEV) {
      debugIosKb('ime.open', {
        fromGesture,
        wasAlreadyOpen,
        targetId: target.id,
        type: target instanceof HTMLInputElement ? target.type : 'textarea',
        inputMode: target.inputMode,
        activeBefore,
        activeAfter: document.activeElement?.id || document.activeElement?.tagName || 'none',
        innerH: window.innerHeight,
        vvH: window.visualViewport ? Math.round(window.visualViewport.height) : null,
      });
    }
  };

  const close = (opts?: { blurRemote?: boolean }): void => {
    const wasOpen = openState;
    const cur = activeEl;
    activeEl = null;
    currentFocus = null;
    composing = false;
    committed = '';

    internalBlurGuard = true;
    try {
      if (cur) {
        cur.setAttribute('aria-hidden', 'true');
        if (document.activeElement === cur) cur.blur();
      }
      if (inputEl && document.activeElement === inputEl) inputEl.blur();
      if (textareaEl && document.activeElement === textareaEl) textareaEl.blur();
    } finally {
      internalBlurGuard = false;
    }

    setOpenState(false);

    if (opts?.blurRemote && wasOpen) {
      sendInput({ kind: 'blur' });
    }
  };

  return {
    open,
    close,
    isOpen: () => openState,
    dispose(): void {
      disposed = true;
      window.visualViewport?.removeEventListener('resize', onViewportResize);
      window.removeEventListener('resize', onViewportResize);
      close({ blurRemote: false });
      inputEl?.remove();
      textareaEl?.remove();
      inputEl = null;
      textareaEl = null;
    },
  };
}
