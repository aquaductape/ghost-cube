// Injected on demand into the bound target tab when Ghost Cube uses DOM input mode
// (no chrome.debugger banner). Maps normalized (u, v) coordinates into the tab's
// live CSS viewport and replays pointer, click, wheel, and keyboard events.

(() => {
  if (window.__ghostCubeDomAgent) return;

  let lastHoverEl = null;
  let pointerDownEl = null;
  let pointerDownX = 0;
  let pointerDownY = 0;

  const FOCUSABLE_RE = /^(?:INPUT|TEXTAREA|SELECT|BUTTON|A)$/;
  const CLICKABLE_SELECTOR = 'a[href], button, label, summary, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"]';

  function deepElementFromPoint(x, y) {
    let doc = document;
    let cx = x;
    let cy = y;
    let el = doc.elementFromPoint(cx, cy);
    for (let depth = 0; depth < 8 && el; depth++) {
      if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
        const inner = el.shadowRoot.elementFromPoint(cx, cy);
        if (!inner || inner === el) break;
        el = inner;
        continue;
      }
      if (el.tagName === 'IFRAME') {
        try {
          const innerDoc = el.contentDocument;
          if (!innerDoc) break;
          const rect = el.getBoundingClientRect();
          cx -= rect.left;
          cy -= rect.top;
          const inner = innerDoc.elementFromPoint(cx, cy);
          if (!inner) break;
          doc = innerDoc;
          el = inner;
          continue;
        } catch {
          break;
        }
      }
      break;
    }
    return { el: el || document.body || document.documentElement, x: cx, y: cy, doc };
  }

  function makeMouseInit(x, y, msg, extra = {}) {
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: typeof msg.button === 'number' ? msg.button : 0,
      buttons: typeof msg.buttons === 'number' ? msg.buttons : 0,
      detail: typeof msg.clickCount === 'number' ? msg.clickCount : 1,
      ctrlKey: Boolean(msg.ctrlKey),
      shiftKey: Boolean(msg.shiftKey),
      altKey: Boolean(msg.altKey),
      metaKey: Boolean(msg.metaKey),
      ...extra,
    };
  }

  function makePointerInit(x, y, msg, extra = {}) {
    return {
      ...makeMouseInit(x, y, msg, extra),
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      width: 1,
      height: 1,
      pressure: (msg.buttons || 0) ? 0.5 : 0,
    };
  }

  function isTextEditable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (el.tagName === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return !el.readOnly && !el.disabled && ![
        'button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color', 'hidden',
      ].includes(t);
    }
    return false;
  }

  function setNativeInputValue(el, nextValue) {
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
  }

  function applyTextEdit(el, key) {
    if (el.isContentEditable) {
      if (key === 'Backspace') {
        document.execCommand('delete');
      } else if (key === 'Delete') {
        document.execCommand('forwardDelete');
      } else if (key === 'Enter') {
        document.execCommand('insertLineBreak');
      } else if (key.length === 1) {
        document.execCommand('insertText', false, key);
      }
      return;
    }

    const val = el.value ?? '';
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : val.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : val.length;

    let nextVal = val;
    let nextPos = start;
    let inputType = 'insertText';
    let data = null;

    if (key === 'Backspace') {
      inputType = 'deleteContentBackward';
      if (start !== end) {
        nextVal = val.slice(0, start) + val.slice(end);
        nextPos = start;
      } else if (start > 0) {
        nextVal = val.slice(0, start - 1) + val.slice(end);
        nextPos = start - 1;
      } else {
        return;
      }
    } else if (key === 'Delete') {
      inputType = 'deleteContentForward';
      if (start !== end) {
        nextVal = val.slice(0, start) + val.slice(end);
        nextPos = start;
      } else if (end < val.length) {
        nextVal = val.slice(0, start) + val.slice(end + 1);
        nextPos = start;
      } else {
        return;
      }
    } else if (key === 'Enter') {
      if (el.tagName === 'TEXTAREA') {
        inputType = 'insertLineBreak';
        nextVal = val.slice(0, start) + '\n' + val.slice(end);
        nextPos = start + 1;
      } else {
        if (el.form) {
          if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
          else el.form.submit();
        }
        return;
      }
    } else if (key.length === 1) {
      data = key;
      nextVal = val.slice(0, start) + key + val.slice(end);
      nextPos = start + key.length;
    } else {
      return;
    }

    setNativeInputValue(el, nextVal);
    try { el.setSelectionRange(nextPos, nextPos); } catch { /* unsupported input type */ }
    el.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      cancelable: false,
      composed: true,
      inputType,
      data,
    }));
  }

  function scrollNearest(el, dx, dy) {
    let remX = dx;
    let remY = dy;
    let cur = el;
    while (cur && cur !== document.documentElement && cur !== document.body && (remX !== 0 || remY !== 0)) {
      const style = getComputedStyle(cur);
      const canY = remY !== 0
        && (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay')
        && cur.scrollHeight > cur.clientHeight + 1;
      const canX = remX !== 0
        && (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay')
        && cur.scrollWidth > cur.clientWidth + 1;
      if (canY || canX) {
        const beforeTop = cur.scrollTop;
        const beforeLeft = cur.scrollLeft;
        cur.scrollBy({ left: canX ? remX : 0, top: canY ? remY : 0, behavior: 'instant' });
        if (canY && cur.scrollTop !== beforeTop) remY = 0;
        if (canX && cur.scrollLeft !== beforeLeft) remX = 0;
      }
      cur = cur.parentElement;
    }
    if (remX !== 0 || remY !== 0) {
      const root = document.scrollingElement || document.documentElement;
      if (root) {
        root.scrollBy({ left: remX, top: remY, behavior: 'instant' });
      }
    }
  }

  function handleMove(msg) {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const rawX = Math.max(0, Math.min(vw - 1, msg.u * vw));
    const rawY = Math.max(0, Math.min(vh - 1, msg.v * vh));
    const hit = deepElementFromPoint(rawX, rawY);
    const el = hit.el;

    if (el !== lastHoverEl) {
      if (lastHoverEl && lastHoverEl.isConnected) {
        lastHoverEl.dispatchEvent(new PointerEvent('pointerout', makePointerInit(hit.x, hit.y, msg, { relatedTarget: el })));
        lastHoverEl.dispatchEvent(new MouseEvent('mouseout', makeMouseInit(hit.x, hit.y, msg, { relatedTarget: el })));
        lastHoverEl.dispatchEvent(new PointerEvent('pointerleave', makePointerInit(hit.x, hit.y, msg, { bubbles: false, relatedTarget: el })));
        lastHoverEl.dispatchEvent(new MouseEvent('mouseleave', makeMouseInit(hit.x, hit.y, msg, { bubbles: false, relatedTarget: el })));
      }
      if (el) {
        el.dispatchEvent(new PointerEvent('pointerover', makePointerInit(hit.x, hit.y, msg, { relatedTarget: lastHoverEl })));
        el.dispatchEvent(new MouseEvent('mouseover', makeMouseInit(hit.x, hit.y, msg, { relatedTarget: lastHoverEl })));
        el.dispatchEvent(new PointerEvent('pointerenter', makePointerInit(hit.x, hit.y, msg, { bubbles: false, relatedTarget: lastHoverEl })));
        el.dispatchEvent(new MouseEvent('mouseenter', makeMouseInit(hit.x, hit.y, msg, { bubbles: false, relatedTarget: lastHoverEl })));
      }
      lastHoverEl = el;
    }

    if (el) {
      el.dispatchEvent(new PointerEvent('pointermove', makePointerInit(hit.x, hit.y, msg)));
      el.dispatchEvent(new MouseEvent('mousemove', makeMouseInit(hit.x, hit.y, msg)));
    }
  }

  function handleDown(msg) {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const rawX = Math.max(0, Math.min(vw - 1, msg.u * vw));
    const rawY = Math.max(0, Math.min(vh - 1, msg.v * vh));
    const hit = deepElementFromPoint(rawX, rawY);
    const el = hit.el;
    pointerDownEl = el;
    pointerDownX = rawX;
    pointerDownY = rawY;

    if (!el) return;
    el.dispatchEvent(new PointerEvent('pointerdown', makePointerInit(hit.x, hit.y, msg)));
    el.dispatchEvent(new MouseEvent('mousedown', makeMouseInit(hit.x, hit.y, msg)));

    const focusTarget = (el.tabIndex >= 0 || FOCUSABLE_RE.test(el.tagName) || el.isContentEditable)
      ? el
      : el.closest('a[href], button, input, textarea, select, [tabindex], [contenteditable="true"]');
    if (focusTarget && typeof focusTarget.focus === 'function') {
      try { focusTarget.focus({ preventScroll: true }); } catch { /* ignore */ }
    } else if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
  }

  function handleUp(msg) {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const rawX = Math.max(0, Math.min(vw - 1, msg.u * vw));
    const rawY = Math.max(0, Math.min(vh - 1, msg.v * vh));
    const hit = deepElementFromPoint(rawX, rawY);
    const el = hit.el;
    if (!el) return;

    el.dispatchEvent(new PointerEvent('pointerup', makePointerInit(hit.x, hit.y, msg)));
    el.dispatchEvent(new MouseEvent('mouseup', makeMouseInit(hit.x, hit.y, msg)));

    const dist = Math.hypot(rawX - pointerDownX, rawY - pointerDownY);
    const button = typeof msg.button === 'number' ? msg.button : 0;

    if (button === 2) {
      el.dispatchEvent(new MouseEvent('contextmenu', makeMouseInit(hit.x, hit.y, msg)));
    } else if (button === 0 && dist <= 12) {
      const clickable = el.closest(CLICKABLE_SELECTOR) || el;
      // Trigger native click behavior on links, buttons, checkboxes, labels, details summaries.
      if (clickable !== el && clickable.contains(pointerDownEl || el) && typeof clickable.click === 'function') {
        clickable.click();
      } else if (typeof el.click === 'function' && (el.matches(CLICKABLE_SELECTOR) || el.tagName === 'IMG' || el.tagName === 'SPAN' || el.tagName === 'DIV')) {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent('click', makeMouseInit(hit.x, hit.y, msg)));
      }
      if ((msg.clickCount || 1) >= 2) {
        el.dispatchEvent(new MouseEvent('dblclick', makeMouseInit(hit.x, hit.y, msg)));
      }
    }
    pointerDownEl = null;
  }

  function handleWheel(msg) {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const rawX = Math.max(0, Math.min(vw - 1, msg.u * vw));
    const rawY = Math.max(0, Math.min(vh - 1, msg.v * vh));
    const hit = deepElementFromPoint(rawX, rawY);
    const el = hit.el;
    const dx = Number(msg.deltaX) || 0;
    const dy = Number(msg.deltaY) || 0;
    if (!el) return;

    const wheelEv = new WheelEvent('wheel', {
      ...makeMouseInit(hit.x, hit.y, msg),
      deltaX: dx,
      deltaY: dy,
      deltaMode: 0,
    });
    const notCanceled = el.dispatchEvent(wheelEv);
    if (notCanceled) {
      scrollNearest(el, dx, dy);
    }
  }

  function handleKey(msg) {
    const active = document.activeElement || document.body || document.documentElement;
    if (!active) return;
    const type = msg.kind === 'keyup' ? 'keyup' : 'keydown';
    const key = typeof msg.key === 'string' ? msg.key : '';
    const ev = new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      key,
      code: typeof msg.code === 'string' ? msg.code : '',
      keyCode: Number(msg.keyCode) || 0,
      which: Number(msg.keyCode) || 0,
      repeat: Boolean(msg.repeat),
      ctrlKey: Boolean(msg.ctrlKey),
      shiftKey: Boolean(msg.shiftKey),
      altKey: Boolean(msg.altKey),
      metaKey: Boolean(msg.metaKey),
    });
    const notCanceled = active.dispatchEvent(ev);
    if (type !== 'keydown' || !notCanceled) return;
    if (msg.ctrlKey || msg.altKey || msg.metaKey) return;

    if (isTextEditable(active)) {
      applyTextEdit(active, key);
      return;
    }
    if (key === ' ' && active.matches && active.matches('button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"]')) {
      if (typeof active.click === 'function') active.click();
      return;
    }
    const scrollTarget = (active === document.body || active === document.documentElement) && lastHoverEl && lastHoverEl.isConnected
      ? lastHoverEl
      : active;
    if (key === ' ') {
      scrollNearest(scrollTarget, 0, msg.shiftKey ? -window.innerHeight * 0.85 : window.innerHeight * 0.85);
    } else if (key === 'ArrowDown') {
      scrollNearest(scrollTarget, 0, 80);
    } else if (key === 'ArrowUp') {
      scrollNearest(scrollTarget, 0, -80);
    } else if (key === 'ArrowRight') {
      scrollNearest(scrollTarget, 80, 0);
    } else if (key === 'ArrowLeft') {
      scrollNearest(scrollTarget, -80, 0);
    } else if (key === 'PageDown') {
      scrollNearest(scrollTarget, 0, window.innerHeight * 0.85);
    } else if (key === 'PageUp') {
      scrollNearest(scrollTarget, 0, -window.innerHeight * 0.85);
    } else if (key === 'Home') {
      const root = document.scrollingElement || document.documentElement;
      if (root) root.scrollTo({ top: 0, behavior: 'instant' });
    } else if (key === 'End') {
      const root = document.scrollingElement || document.documentElement;
      if (root) root.scrollTo({ top: root.scrollHeight, behavior: 'instant' });
    }
  }

  function handleText(msg) {
    const text = typeof msg.text === 'string' ? msg.text : '';
    if (!text) return;
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (!active || !isTextEditable(active)) return;
    if (active.isContentEditable) {
      document.execCommand('insertText', false, text);
      return;
    }
    const val = active.value ?? '';
    const start = typeof active.selectionStart === 'number' ? active.selectionStart : val.length;
    const end = typeof active.selectionEnd === 'number' ? active.selectionEnd : val.length;
    const nextVal = val.slice(0, start) + text + val.slice(end);
    const nextPos = start + text.length;
    setNativeInputValue(active, nextVal);
    try { active.setSelectionRange(nextPos, nextPos); } catch { /* ignore */ }
    active.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      cancelable: false,
      composed: true,
      inputType: 'insertText',
      data: text,
    }));
  }

  function handleBlur() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (active && active !== document.body && active !== document.documentElement && typeof active.blur === 'function') {
      try { active.blur(); } catch { /* ignore */ }
    }
  }

  window.__ghostCubeDomAgent = {
    handle(msg) {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.kind) {
        case 'move':
          handleMove(msg);
          break;
        case 'down':
          handleDown(msg);
          break;
        case 'up':
          handleUp(msg);
          break;
        case 'wheel':
          handleWheel(msg);
          break;
        case 'keydown':
        case 'keyup':
          handleKey(msg);
          break;
        case 'text':
          handleText(msg);
          break;
        case 'blur':
          handleBlur();
          break;
        default:
          break;
      }
    },
  };

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.__ghostDomInput) {
        window.__ghostCubeDomAgent.handle(msg.payload);
      }
    });
  }
})();
