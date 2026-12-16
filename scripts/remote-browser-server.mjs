// Local headless Chromium remote-browser streaming server (Option 1 for Mobile Chrome).
// - Runs a lazy-spawned headless Chrome instance on your Mac/PC (zero idle RAM/CPU until used).
// - Streams live webpage frames via CDP `Page.startScreencast` as raw binary JPEG WebSocket
//   messages (with automatic backpressure so slow Wi-Fi never builds frame lag).
// - Forwards tap/click/drag/scroll/keyboard/navigation/square-viewport commands via CDP.
// - Can be mounted directly on Vite's dev server (`/__remote-browser`) OR run standalone:
//     npm run remote-browser

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { networkInterfaces, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const REMOTE_WS_PATH = '/__remote-browser';
const REMOTE_STATUS_PATH = '/__remote-browser/status';
const DEFAULT_URL = 'https://www.google.com/';
const DEFAULT_SQUARE_SIZE = 900;
const WIDE_WIDTH = 1280;
const WIDE_HEIGHT = 720;
const VIEWPORT_MIN = 360;
const VIEWPORT_MAX = 1440;
const IDLE_SHUTDOWN_MS = 30_000;
const MAX_WS_BACKPRESSURE_BYTES = 512 * 1024;
const JPEG_QUALITY = 80;

function findChromeBinary() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const os = platform();
  const candidates = os === 'darwin'
    ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
    : os === 'win32'
      ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
      : [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
      ];
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

class BrowserCdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl, { maxPayload: 32 * 1024 * 1024 });
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
        return;
      }
      if (typeof msg.method === 'string') {
        for (const fn of this.eventListeners) fn(msg);
      }
    });
    this.ws.on('close', () => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        entry.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async send(method, params = {}, sessionId = undefined) {
    await this.ready;
    if (this.closed) throw new Error('CDP connection closed');
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

class SharedHeadlessBrowser {
  constructor() {
    this.proc = null;
    this.cdp = null;
    this.userDataDir = null;
    this.launching = null;
    this.activeSessions = 0;
    this.idleTimer = null;
  }

  async acquire() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.activeSessions++;
    try {
      const cdp = await this.ensureRunning();
      return cdp;
    } catch (err) {
      this.activeSessions = Math.max(0, this.activeSessions - 1);
      throw err;
    }
  }

  release() {
    this.activeSessions = Math.max(0, this.activeSessions - 1);
    if (this.activeSessions === 0 && !this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (this.activeSessions === 0) this.shutdown();
      }, IDLE_SHUTDOWN_MS);
    }
  }

  async ensureRunning() {
    if (this.cdp && !this.cdp.closed && this.proc && !this.proc.killed) {
      return this.cdp;
    }
    if (this.launching) return this.launching;
    this.launching = this.#launch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  async #launch() {
    this.shutdown();
    const bin = findChromeBinary();
    if (!bin) {
      throw new Error('Google Chrome / Chromium not found. Set CHROME_PATH env var.');
    }
    const dir = mkdtempSync(join(tmpdir(), 'ghost-remote-browser-'));
    this.userDataDir = dir;
    const proc = spawn(bin, [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--autoplay-policy=no-user-gesture-required',
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      '--window-size=1280,900',
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;

    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for headless Chrome: ${buf.slice(-300)}`));
      }, 15_000);
      const onExit = (code) => {
        clearTimeout(timer);
        reject(new Error(`Headless Chrome exited early (${code}): ${buf.slice(-300)}`));
      };
      proc.once('exit', onExit);
      proc.stderr.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          proc.off('exit', onExit);
          resolve(m[1]);
        }
      });
    });

    const cdp = new BrowserCdpClient(wsUrl);
    await cdp.ready;
    this.cdp = cdp;
    proc.once('exit', () => {
      if (this.proc === proc) {
        this.proc = null;
        if (this.cdp === cdp) {
          cdp.close();
          this.cdp = null;
        }
        this.#cleanupDir(dir);
      }
    });
    return cdp;
  }

  #cleanupDir(dir) {
    if (!dir) return;
    if (this.userDataDir === dir) this.userDataDir = null;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  shutdown() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const cdp = this.cdp;
    const proc = this.proc;
    const dir = this.userDataDir;
    this.cdp = null;
    this.proc = null;
    this.userDataDir = null;
    if (cdp) cdp.close();
    if (proc && !proc.killed) {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    if (dir) {
      setTimeout(() => this.#cleanupDir(dir), 400);
    }
  }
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

function handleClientSocket(ws, sharedBrowser) {
  let disposed = false;
  let cdp = null;
  let targetId = null;
  let sessionId = null;
  let unsubEvents = null;
  let screencasting = false;
  let pendingAckTimer = null;
  let ackPendingSessionId = null;

  let squareViewport = true;
  let squareSize = DEFAULT_SQUARE_SIZE;
  let vpWidth = DEFAULT_SQUARE_SIZE;
  let vpHeight = DEFAULT_SQUARE_SIZE;
  let currentUrl = DEFAULT_URL;
  let currentTitle = 'Remote tab';
  let streaming = false;

  // Input coalescing queue (zero post-scroll tail, matching extension/background.js)
  let inputBusy = false;
  let pendingMove = null;
  let pendingWheel = null;
  const inputQueue = [];

  const sendJson = (payload) => {
    if (disposed || ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify(payload)); } catch { /* ignore */ }
  };

  const sendState = (extra = {}) => {
    sendJson({
      type: 'state',
      streaming,
      url: currentUrl,
      title: currentTitle,
      width: vpWidth,
      height: vpHeight,
      squareViewport,
      squareSize,
      ...extra,
    });
  };

  const ackFrame = (sid) => {
    if (!cdp || !sessionId || disposed) return;
    void cdp.send('Page.screencastFrameAck', { sessionId: sid }, sessionId).catch(() => {});
  };

  const scheduleAck = (sid) => {
    if (ws.bufferedAmount < MAX_WS_BACKPRESSURE_BYTES) {
      ackFrame(sid);
      return;
    }
    ackPendingSessionId = sid;
    if (pendingAckTimer) return;
    const poll = () => {
      pendingAckTimer = null;
      if (disposed || ackPendingSessionId === null) return;
      if (ws.bufferedAmount < MAX_WS_BACKPRESSURE_BYTES) {
        const toAck = ackPendingSessionId;
        ackPendingSessionId = null;
        ackFrame(toAck);
      } else {
        pendingAckTimer = setTimeout(poll, 25);
      }
    };
    pendingAckTimer = setTimeout(poll, 25);
  };

  let focusSeq = 0;
  let lastFocus = { editable: false, inputType: '', inputMode: '', enterKeyHint: '', multiline: false };
  let focusProbeTimer = null;
  let focusFollowUpTimer = null;
  let focusProbeToken = 0;

  const cancelFocusProbes = () => {
    focusProbeToken++;
    if (focusProbeTimer) { clearTimeout(focusProbeTimer); focusProbeTimer = null; }
    if (focusFollowUpTimer) { clearTimeout(focusFollowUpTimer); focusFollowUpTimer = null; }
  };

  const emitEditableFocus = (info, forceBump = false) => {
    const editable = Boolean(info?.editable);
    const next = {
      editable,
      inputType: editable ? String(info?.inputType || 'text') : '',
      inputMode: editable ? String(info?.inputMode || '') : '',
      enterKeyHint: editable ? String(info?.enterKeyHint || '') : '',
      multiline: editable && Boolean(info?.multiline),
    };
    const changed = next.editable !== lastFocus.editable
      || next.inputType !== lastFocus.inputType
      || next.inputMode !== lastFocus.inputMode
      || next.enterKeyHint !== lastFocus.enterKeyHint
      || next.multiline !== lastFocus.multiline;
    if (!changed && !(editable && forceBump)) return;
    lastFocus = next;
    focusSeq++;
    sendJson({ type: 'input-focus', ...next, seq: focusSeq });
  };

  const INSPECT_EDITABLE_EXPR = `(() => {
    try {
      let el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      if (!el) return { editable: false };
      const tag = (el.tagName || '').toLowerCase();
      const ce = Boolean(el.isContentEditable);
      const skip = { button:1, submit:1, reset:1, checkbox:1, radio:1, range:1, color:1, file:1, image:1, hidden:1 };
      const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
      const editable = ce || tag === 'textarea' || (tag === 'input' && !skip[type] && !el.disabled && !el.readOnly);
      if (!editable) return { editable: false };
      return {
        editable: true,
        inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),
        inputMode: el.getAttribute('inputmode') || '',
        enterKeyHint: el.getAttribute('enterkeyhint') || '',
        multiline: tag === 'textarea' || ce,
      };
    } catch { return { editable: false }; }
  })()`;

  const probeEditableFocus = async (token, fromTap, allowFollowUp) => {
    if (!cdp || !sessionId || disposed || token !== focusProbeToken) return;
    try {
      const res = await cdp.send('Runtime.evaluate', {
        expression: INSPECT_EDITABLE_EXPR,
        returnByValue: true,
      }, sessionId);
      if (disposed || token !== focusProbeToken) return;
      const val = res?.result?.value;
      if (val && val.editable) {
        emitEditableFocus(val, fromTap);
      } else {
        emitEditableFocus({ editable: false }, false);
        if (allowFollowUp) {
          focusFollowUpTimer = setTimeout(() => {
            focusFollowUpTimer = null;
            void probeEditableFocus(token, true, false);
          }, 130);
        }
      }
    } catch { /* ignore during navigation */ }
  };

  const scheduleFocusProbe = (fromTap, delayMs) => {
    cancelFocusProbes();
    const token = focusProbeToken;
    focusProbeTimer = setTimeout(() => {
      focusProbeTimer = null;
      void probeEditableFocus(token, fromTap, fromTap);
    }, delayMs);
  };

  const refreshMetadata = async () => {
    if (!cdp || !sessionId || disposed) return;
    try {
      const res = await cdp.send('Runtime.evaluate', {
        expression: '({ title: document.title || "", url: location.href || "" })',
        returnByValue: true,
      }, sessionId);
      const val = res?.result?.value;
      if (val) {
        if (typeof val.title === 'string' && val.title.trim()) currentTitle = val.title.trim();
        if (typeof val.url === 'string' && /^https?:\/\//i.test(val.url)) currentUrl = val.url;
        sendState();
      }
    } catch { /* ignore during nav */ }
  };

  const applyViewportAndScreencast = async () => {
    if (!cdp || !sessionId || disposed) return;
    vpWidth = squareViewport ? squareSize : WIDE_WIDTH;
    vpHeight = squareViewport ? squareSize : WIDE_HEIGHT;
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vpWidth,
        height: vpHeight,
        deviceScaleFactor: 1,
        mobile: false,
      }, sessionId);
    } catch { /* ignore */ }

    if (screencasting) {
      try { await cdp.send('Page.stopScreencast', {}, sessionId); } catch { /* ignore */ }
      screencasting = false;
    }
    if (disposed || !streaming) return;
    try {
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: JPEG_QUALITY,
        maxWidth: vpWidth,
        maxHeight: vpHeight,
        everyNthFrame: 1,
      }, sessionId);
      screencasting = true;
    } catch (err) {
      sendState({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  const startSession = async (opts = {}) => {
    const startUrl = normalizeHttpUrl(opts.url) ?? currentUrl ?? DEFAULT_URL;
    if (typeof opts.square === 'boolean') squareViewport = opts.square;
    const rawSize = Number(opts.size);
    if (Number.isFinite(rawSize) && rawSize > 0) {
      squareSize = Math.round(Math.min(VIEWPORT_MAX, Math.max(VIEWPORT_MIN, rawSize)));
    }
    currentUrl = startUrl;
    try {
      currentTitle = new URL(startUrl).hostname;
    } catch {
      currentTitle = 'Remote tab';
    }

    if (!cdp) {
      cdp = await sharedBrowser.acquire();
      if (disposed) {
        sharedBrowser.release();
        cdp = null;
        return;
      }
    }

    if (!targetId || !sessionId) {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      targetId = created.targetId;
      const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      sessionId = attached.sessionId;
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);

      unsubEvents = cdp.onEvent((ev) => {
        if (disposed || ev.sessionId !== sessionId) return;
        if (ev.method === 'Page.screencastFrame') {
          const params = ev.params;
          if (!params || typeof params.data !== 'string') return;
          if (ws.readyState === WebSocket.OPEN && streaming) {
            try {
              const buf = Buffer.from(params.data, 'base64');
              ws.send(buf, { binary: true });
            } catch { /* ignore */ }
          }
          scheduleAck(params.sessionId);
        } else if (ev.method === 'Page.frameNavigated' && !ev.params?.frame?.parentId) {
          cancelFocusProbes();
          emitEditableFocus({ editable: false }, false);
          const nextUrl = ev.params?.frame?.url;
          if (typeof nextUrl === 'string' && /^https?:\/\//i.test(nextUrl)) {
            currentUrl = nextUrl;
            try { currentTitle = new URL(nextUrl).hostname; } catch { /* keep */ }
            sendState();
          }
        } else if (ev.method === 'Page.navigatedWithinDocument' || ev.method === 'Page.loadEventFired') {
          void refreshMetadata();
        }
      });
    }

    streaming = true;
    await applyViewportAndScreencast();
    await cdp.send('Page.navigate', { url: startUrl }, sessionId);
    sendState();
    setTimeout(() => void refreshMetadata(), 700);
  };

  let wheelAxisLatch = null;
  let wheelAxisAt = 0;
  let wheelAccX = 0;
  let wheelAccY = 0;
  let wheelBufX = 0;
  let wheelBufY = 0;
  let wheelOppAcc = 0;
  const latchWheelAxes = (rawDx, rawDy) => {
    const now = Date.now();
    if (now - wheelAxisAt > 160) {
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
      if (Math.max(wheelAccX, wheelAccY) >= 4) {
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
        if (wheelOppAcc >= 10) {
          wheelAxisLatch = 'x';
          wheelOppAcc = 0;
        }
      } else {
        wheelOppAcc = 0;
      }
    } else if (wheelAxisLatch === 'x') {
      if (ay > ax * 2) {
        wheelOppAcc += ay;
        if (wheelOppAcc >= 10) {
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
  };

  const dispatchInputEvent = async (msg) => {
    if (!cdp || !sessionId || disposed) return;
    const modifiers = cdpModifiers(msg);

    if (msg.kind === 'move' || msg.kind === 'down' || msg.kind === 'up' || msg.kind === 'wheel') {
      const u = Math.max(0, Math.min(1, Number(msg.u) || 0));
      const v = Math.max(0, Math.min(1, Number(msg.v) || 0));
      const x = Math.max(0, Math.min(vpWidth - 1, Math.round(u * vpWidth)));
      const y = Math.max(0, Math.min(vpHeight - 1, Math.round(v * vpHeight)));
      const buttons = typeof msg.buttons === 'number' ? msg.buttons : 0;

      if (msg.kind === 'move') {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x,
          y,
          button: buttons ? cdpButtonName(msg.button) : 'none',
          buttons,
          modifiers,
        }, sessionId);
      } else if (msg.kind === 'down') {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button: cdpButtonName(msg.button),
          buttons: buttons || 1,
          clickCount: Math.max(1, Number(msg.clickCount) || 1),
          modifiers,
        }, sessionId);
      } else if (msg.kind === 'up') {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: cdpButtonName(msg.button),
          buttons,
          clickCount: Math.max(1, Number(msg.clickCount) || 1),
          modifiers,
        }, sessionId);
        scheduleFocusProbe(true, 45);
      } else if (msg.kind === 'wheel') {
        const { dx, dy } = latchWheelAxes(Number(msg.deltaX) || 0, Number(msg.deltaY) || 0);
        if (dx === 0 && dy === 0) return;
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX: dx,
          deltaY: dy,
          modifiers,
        }, sessionId);
      }
      return;
    }

    if (msg.kind === 'blur') {
      cancelFocusProbes();
      await cdp.send('Runtime.evaluate', {
        expression: '(() => { try { let e = document.activeElement; while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement; if (e && typeof e.blur === "function") e.blur(); } catch {} })()',
      }, sessionId).catch(() => {});
      emitEditableFocus({ editable: false }, false);
      return;
    }

    if (msg.kind === 'text' && typeof msg.text === 'string' && msg.text.length > 0) {
      await cdp.send('Input.insertText', { text: msg.text }, sessionId);
      return;
    }

    if (msg.kind === 'keydown' || msg.kind === 'keyup') {
      const key = typeof msg.key === 'string' ? msg.key : '';
      const code = typeof msg.code === 'string' ? msg.code : '';
      const vk = Number(msg.keyCode) || 0;
      const hasMod = Boolean(msg.ctrlKey || msg.altKey || msg.metaKey);

      if (msg.kind === 'keydown') {
        let text = '';
        if (!hasMod) {
          if (key === 'Enter') text = '\r';
          else if (key.length === 1) text = key;
        }
        await cdp.send('Input.dispatchKeyEvent', {
          type: text ? 'keyDown' : 'rawKeyDown',
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          text: text || undefined,
          unmodifiedText: text || undefined,
          modifiers,
          autoRepeat: Boolean(msg.repeat),
        }, sessionId);
        if (key === 'Enter' || key === 'Escape') {
          scheduleFocusProbe(false, 80);
        }
      } else {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          modifiers,
        }, sessionId);
      }
    }
  };

  const pumpInput = async () => {
    if (inputBusy) return;
    inputBusy = true;
    try {
      while (!disposed && (inputQueue.length > 0 || pendingWheel !== null || pendingMove !== null)) {
        let next = null;
        if (inputQueue.length > 0) {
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
          next = pendingWheel;
          pendingWheel = null;
          pendingMove = null;
        } else {
          next = pendingMove;
          pendingMove = null;
        }
        if (next) {
          await dispatchInputEvent(next).catch(() => {});
        }
      }
    } finally {
      inputBusy = false;
    }
  };

  const enqueueInput = (msg) => {
    if (msg.kind === 'move') {
      pendingMove = msg;
    } else if (msg.kind === 'wheel') {
      const dx = Number(msg.deltaX) || 0;
      const dy = Number(msg.deltaY) || 0;
      if (dx === 0 && dy === 0) return;
      if (pendingWheel !== null) {
        pendingWheel = {
          ...msg,
          deltaX: (Number(pendingWheel.deltaX) || 0) + dx,
          deltaY: (Number(pendingWheel.deltaY) || 0) + dy,
        };
      } else {
        pendingWheel = { ...msg, deltaX: dx, deltaY: dy };
      }
    } else {
      inputQueue.push(msg);
    }
    void pumpInput();
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    streaming = false;
    cancelFocusProbes();
    if (pendingAckTimer) {
      clearTimeout(pendingAckTimer);
      pendingAckTimer = null;
    }
    ackPendingSessionId = null;
    pendingMove = null;
    pendingWheel = null;
    inputQueue.length = 0;
    if (unsubEvents) {
      unsubEvents();
      unsubEvents = null;
    }
    const tid = targetId;
    const sid = sessionId;
    const curCdp = cdp;
    targetId = null;
    sessionId = null;
    cdp = null;
    if (curCdp) {
      if (sid && screencasting) {
        void curCdp.send('Page.stopScreencast', {}, sid).catch(() => {});
      }
      if (tid) {
        void curCdp.send('Target.closeTarget', { targetId: tid }).catch(() => {});
      }
      sharedBrowser.release();
    }
  };

  ws.on('message', (raw, isBinary) => {
    if (isBinary || disposed) return;
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    void (async () => {
      try {
        switch (msg.type) {
          case 'start':
            await startSession(msg);
            break;

          case 'navigate': {
            if (!cdp || !sessionId) {
              if (msg.action === 'goto' && msg.url) await startSession({ url: msg.url });
              break;
            }
            if (msg.action === 'goto') {
              const url = normalizeHttpUrl(msg.url);
              if (url) {
                currentUrl = url;
                await cdp.send('Page.navigate', { url }, sessionId);
                sendState();
              }
            } else if (msg.action === 'reload') {
              await cdp.send('Page.reload', {}, sessionId);
            } else if (msg.action === 'back' || msg.action === 'forward') {
              const hist = await cdp.send('Page.getNavigationHistory', {}, sessionId);
              const idx = hist.currentIndex + (msg.action === 'back' ? -1 : 1);
              const entry = hist.entries?.[idx];
              if (entry) {
                await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, sessionId);
                setTimeout(() => void refreshMetadata(), 300);
              }
            }
            break;
          }

          case 'set-viewport': {
            if (typeof msg.square === 'boolean') squareViewport = msg.square;
            const rawSize = Number(msg.size);
            if (Number.isFinite(rawSize) && rawSize > 0) {
              squareSize = Math.round(Math.min(VIEWPORT_MAX, Math.max(VIEWPORT_MIN, rawSize)));
            }
            if (cdp && sessionId) {
              await applyViewportAndScreencast();
            }
            sendState();
            break;
          }

          case 'pause': {
            streaming = false;
            if (cdp && sessionId && screencasting) {
              await cdp.send('Page.stopScreencast', {}, sessionId).catch(() => {});
              screencasting = false;
            }
            sendState();
            break;
          }

          case 'resume': {
            streaming = true;
            if (cdp && sessionId && !screencasting) {
              await applyViewportAndScreencast();
            }
            sendState();
            break;
          }

          case 'input':
            enqueueInput(msg);
            break;

          case 'stop':
            cleanup();
            try { ws.close(); } catch { /* ignore */ }
            break;

          default:
            break;
        }
      } catch (err) {
        sendState({ error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

const CAST_SIGNAL_WS_PATH = '/__cast-signal';
const CAST_SIGNAL_STATUS_PATH = '/__cast-signal/status';

/**
 * Attach the remote-browser HTTP status endpoint, WebSocket screencast handler,
 * and a lightweight local dev/LAN WebRTC cast signaling room relay (`/__cast-signal`)
 * to an existing HTTP server (e.g. Vite's dev server) without interfering with HMR.
 */
export function attachRemoteBrowserToServer(
  httpServer,
  { mountMiddleware, enableRemoteBrowser = true } = {},
) {
  const sharedBrowser = enableRemoteBrowser ? new SharedHeadlessBrowser() : null;
  const wss = enableRemoteBrowser ? new WebSocketServer({ noServer: true }) : null;
  const castWss = new WebSocketServer({ noServer: true });
  /** @type {Map<string, { clients: Set<WebSocket>, recent: string[], timer: any }>} */
  const castRooms = new Map();

  const handleCastSocket = (ws, room) => {
    if (!room) {
      try { ws.close(); } catch { /* ignore */ }
      return;
    }
    let entry = castRooms.get(room);
    if (!entry) {
      entry = { clients: new Set(), recent: [], timer: null };
      castRooms.set(room, entry);
    }
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    entry.clients.add(ws);
    for (const msg of entry.recent) {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(msg); } catch { /* ignore */ }
      }
    }
    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      if (!text || text.length > 65536) return;
      entry.recent.push(text);
      if (entry.recent.length > 16) entry.recent.shift();
      for (const peer of entry.clients) {
        if (peer !== ws && peer.readyState === WebSocket.OPEN) {
          try { peer.send(text); } catch { /* ignore */ }
        }
      }
    });
    const cleanup = () => {
      entry.clients.delete(ws);
      if (entry.clients.size === 0) {
        entry.timer = setTimeout(() => {
          if (entry.clients.size === 0) castRooms.delete(room);
        }, 60_000);
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  };

  const statusPayload = () => JSON.stringify({
    ok: Boolean(findChromeBinary()),
    wsPath: REMOTE_WS_PATH,
    chromeFound: Boolean(findChromeBinary()),
  });

  const castStatusPayload = () => JSON.stringify({
    ok: true,
    wsPath: CAST_SIGNAL_WS_PATH,
    lanIp: listLanIps()[0] ?? null,
  });

  if (typeof mountMiddleware === 'function') {
    mountMiddleware((req, res, next) => {
      const path = (req.url || '').split('?')[0];
      if (enableRemoteBrowser && path === REMOTE_STATUS_PATH) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(statusPayload());
        return;
      }
      if (path === CAST_SIGNAL_STATUS_PATH) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(castStatusPayload());
        return;
      }
      next();
    });
  }

  const onUpgrade = (req, socket, head) => {
    const rawUrl = req.url || '';
    const path = rawUrl.split('?')[0];
    if (enableRemoteBrowser && wss && sharedBrowser && path === REMOTE_WS_PATH) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        handleClientSocket(ws, sharedBrowser);
      });
      return;
    }
    if (path === CAST_SIGNAL_WS_PATH) {
      let room = '';
      try {
        room = new URL(rawUrl, 'http://localhost').searchParams.get('room') || '';
      } catch { /* ignore */ }
      castWss.handleUpgrade(req, socket, head, (ws) => {
        handleCastSocket(ws, room.slice(0, 64));
      });
      return;
    }
    // Leave Vite HMR and all other WS paths untouched.
  };
  httpServer.on('upgrade', onUpgrade);

  const dispose = () => {
    httpServer.off('upgrade', onUpgrade);
    if (wss) {
      for (const client of wss.clients) {
        try { client.close(); } catch { /* ignore */ }
      }
    }
    for (const client of castWss.clients) {
      try { client.close(); } catch { /* ignore */ }
    }
    for (const entry of castRooms.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    castRooms.clear();
    if (wss) {
      try { wss.close(); } catch { /* ignore */ }
    }
    try { castWss.close(); } catch { /* ignore */ }
    if (sharedBrowser) sharedBrowser.shutdown();
  };

  httpServer.once('close', dispose);
  return { dispose, sharedBrowser };
}

/** Vite dev-server plugin exposing `/__cast-signal` (and opt-in `/__remote-browser`) on the same port. */
export function remoteBrowserVitePlugin({ enableRemoteBrowser = true } = {}) {
  return {
    name: 'ghost-cube-remote-browser',
    configureServer(server) {
      if (!server.httpServer) return;
      attachRemoteBrowserToServer(server.httpServer, {
        mountMiddleware: (fn) => server.middlewares.use(fn),
        enableRemoteBrowser,
      });
    },
  };
}

function listLanIps() {
  const ips = [];
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) ips.push(info.address);
    }
  }
  return ips;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.REMOTE_BROWSER_PORT || process.env.PORT || 5174);
  const host = process.env.HOST || '0.0.0.0';
  const chromeBin = findChromeBinary();

  const server = http.createServer((req, res) => {
    const path = (req.url || '').split('?')[0];
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (path === REMOTE_STATUS_PATH || path === '/status') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: Boolean(chromeBin), wsPath: REMOTE_WS_PATH, chromeFound: Boolean(chromeBin) }));
      return;
    }
    res.statusCode = 404;
    res.end('Not found');
  });

  const { dispose } = attachRemoteBrowserToServer(server);
  server.listen(port, host, () => {
    console.log(`[remote-browser] listening on http://${host}:${port}${REMOTE_WS_PATH}`);
    if (!chromeBin) {
      console.warn('[remote-browser] WARNING: Chrome binary not found. Set CHROME_PATH=/path/to/chrome');
    } else {
      console.log(`[remote-browser] Chrome binary: ${chromeBin}`);
    }
    for (const ip of listLanIps()) {
      console.log(`[remote-browser] LAN WS URL: ws://${ip}:${port}${REMOTE_WS_PATH}`);
    }
  });

  const stop = () => {
    dispose();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
