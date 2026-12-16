// Local headless Chromium remote-browser streaming server (Option 1 for Mobile Chrome).
// - Runs a lazy-spawned headless Chrome instance on your Mac/PC (zero idle RAM/CPU until used).
// - Streams live webpage frames via CDP `Page.startScreencast` as raw binary JPEG WebSocket
//   messages (with automatic backpressure so slow Wi-Fi never builds frame lag).
// - Forwards tap/click/drag/scroll/keyboard/navigation/square-viewport commands via CDP.
// - Can be mounted directly on Vite's dev server (`/__remote-browser`) OR run standalone:
//     npm run remote-browser

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
const JPEG_QUALITY_LOOPBACK = 88;
const JPEG_QUALITY_LAN = 75;
const SETTLE_PNG_DELAY_MS = 180;
const MAX_IN_FLIGHT_WHEELS = 3;
const WHEEL_MIN_INTERVAL_MS = 14;

function isLoopbackAddress(addr) {
  if (typeof addr !== 'string') return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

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
    const cacheDir = join(tmpdir(), 'ghost-remote-browser-cache');
    try { mkdirSync(cacheDir, { recursive: true }); } catch { /* ignore */ }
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
      `--disk-cache-dir=${cacheDir}`,
      '--window-size=1800,1800',
      '--force-device-scale-factor=2',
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

function handleClientSocket(ws, sharedBrowser, req = null) {
  const isLoopback = isLoopbackAddress(req?.socket?.remoteAddress);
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
  let streamDpr = isLoopback ? 2 : 1;
  let vpWidth = DEFAULT_SQUARE_SIZE;
  let vpHeight = DEFAULT_SQUARE_SIZE;
  let currentUrl = DEFAULT_URL;
  let currentTitle = 'Remote tab';
  let streaming = false;
  let screencastVisible = true;
  let lastBringToFrontAt = 0;

  // Hybrid crisp-on-settle: streams 60fps Retina JPEG while moving/animating, then
  // emits one lossless PNG via Page.captureScreenshot once motion settles so zoomed-in
  // text is pixel-perfect RGB with zero chroma subsampling.
  let frameCounter = 0;
  let settlePngTimer = null;
  let settlePngInFlight = false;

  const cancelSettlePng = () => {
    if (settlePngTimer) {
      clearTimeout(settlePngTimer);
      settlePngTimer = null;
    }
  };

  const emitSettlePng = async () => {
    if (
      disposed
      || !streaming
      || antiLockActive
      || antiLockProbing
      || settlePngInFlight
      || !cdp
      || !sessionId
      || ws.readyState !== WebSocket.OPEN
      || ws.bufferedAmount > 0
    ) {
      return;
    }
    settlePngInFlight = true;
    const snapCounter = frameCounter;
    try {
      const res = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        optimizeForSpeed: true,
      }, sessionId);
      if (
        disposed
        || !streaming
        || snapCounter !== frameCounter
        || ws.readyState !== WebSocket.OPEN
        || typeof res?.data !== 'string'
      ) {
        return;
      }
      const buf = Buffer.from(res.data, 'base64');
      ws.send(buf, { binary: true });
    } catch {
      // Ignore during navigation/close.
    } finally {
      settlePngInFlight = false;
    }
  };

  const scheduleSettlePng = () => {
    cancelSettlePng();
    if (disposed || !streaming || antiLockActive || antiLockProbing || !cdp || !sessionId) return;
    settlePngTimer = setTimeout(() => {
      settlePngTimer = null;
      void emitSettlePng();
    }, SETTLE_PNG_DELAY_MS);
  };

  // Adaptive anti-lock for Chromium's Viz `AnimatedContentSampler` inside
  // `Page.startScreencast` (`DevToolsVideoConsumer` -> `FrameSinkVideoCapturerImpl`).
  // On pages with a continuous sub-region animation (>= ~5fps for >= 1s), Viz can lock
  // onto that rect and drop ~250ms of frames when scrolling starts. We arm a 5-region
  // invisible tile-separated pulse only while continuous frames are detected (before
  // the 1000ms lock-in window) and automatically disarm via a brief idle probe when
  // the page becomes static so static pages consume zero idle JPEG/WebSocket bandwidth.
  const ANTI_LOCK_START_EXPR = `(() => {
    const V = 2;
    if (window.__ghostAntiLockActive && window.__ghostAntiLockVersion === V) return;
    if (typeof window.__ghostStopCaptureAntiLock === 'function') window.__ghostStopCaptureAntiLock();
    window.__ghostAntiLockActive = true;
    window.__ghostAntiLockVersion = V;
    let root = null;
    let pairs = null;
    let step = 0;
    let tickCount = 0;
    let raf = 0;
    const ensureMounted = () => {
      if (root && root.isConnected) return true;
      const host = document.documentElement || document.body;
      if (!host) return false;
      root = document.createElement('div');
      root.id = '__ghost-anti-lock';
      root.setAttribute('aria-hidden', 'true');
      root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:layout style;';
      const specs = [
        ['left:0;top:0;', 'left:65%;bottom:0;'],
        ['left:35%;top:0;', 'right:0;bottom:0;'],
        ['left:0;top:0;', 'right:0;top:65%;'],
        ['left:0;top:35%;', 'right:0;bottom:0;'],
        ['left:0;top:0;', 'right:0;bottom:0;'],
      ];
      const baseCss = 'position:fixed;width:1px;height:1px;pointer-events:none;background:rgba(255,255,255,0.005);';
      pairs = specs.map(([posA, posB]) => {
        const a = document.createElement('div');
        const b = document.createElement('div');
        a.style.cssText = baseCss + posA;
        b.style.cssText = baseCss + posB;
        root.append(a, b);
        return [a, b, false];
      });
      host.appendChild(root);
      return true;
    };
    const tick = () => {
      if (!window.__ghostAntiLockActive) return;
      if (ensureMounted() && pairs && (tickCount++ % 3) !== 0) {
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
      try { if (root) root.remove(); } catch {}
      root = null;
      pairs = null;
      delete window.__ghostStopCaptureAntiLock;
    };
  })()`;
  const ANTI_LOCK_STOP_EXPR = `(() => {
    if (typeof window.__ghostStopCaptureAntiLock === 'function') {
      window.__ghostStopCaptureAntiLock();
    } else {
      window.__ghostAntiLockActive = false;
      delete window.__ghostAntiLockVersion;
      const el = document.getElementById('__ghost-anti-lock');
      if (el) el.remove();
    }
  })()`;

  let antiLockActive = false;
  let antiLockProbing = false;
  let antiLockProbeStartedAt = 0;
  let antiLockProbeFrames = 0;
  let antiLockProbeLastFrameAt = 0;
  let antiLockProbeTimer = null;
  let antiLockProbeEndTimer = null;
  let lastInputAt = 0;
  let lastNavigatedAt = 0;
  let lastObservedFrameAt = 0;
  let fastBurstStartAt = 0;
  let consecutiveFastFrames = 0;

  const clearAntiLockTimers = () => {
    if (antiLockProbeTimer) {
      clearTimeout(antiLockProbeTimer);
      antiLockProbeTimer = null;
    }
    if (antiLockProbeEndTimer) {
      clearTimeout(antiLockProbeEndTimer);
      antiLockProbeEndTimer = null;
    }
  };

  const stopAntiLock = (sendEval = true) => {
    clearAntiLockTimers();
    const wasRunning = antiLockActive || antiLockProbing;
    antiLockActive = false;
    antiLockProbing = false;
    antiLockProbeFrames = 0;
    antiLockProbeLastFrameAt = 0;
    lastObservedFrameAt = 0;
    fastBurstStartAt = 0;
    consecutiveFastFrames = 0;
    if (sendEval && wasRunning && cdp && sessionId && !disposed) {
      void cdp.send('Runtime.evaluate', { expression: ANTI_LOCK_STOP_EXPR }, sessionId).catch(() => {});
    }
  };

  const scheduleAntiLockIdleProbe = (delayMs = 4000) => {
    if (antiLockProbeTimer) {
      clearTimeout(antiLockProbeTimer);
      antiLockProbeTimer = null;
    }
    if (!antiLockActive || !streaming || disposed) return;
    antiLockProbeTimer = setTimeout(() => {
      antiLockProbeTimer = null;
      if (!antiLockActive || !streaming || disposed || !cdp || !sessionId) return;
      if (Date.now() - lastInputAt < 1000) {
        scheduleAntiLockIdleProbe(1200);
        return;
      }
      antiLockActive = false;
      antiLockProbing = true;
      antiLockProbeStartedAt = Date.now();
      antiLockProbeFrames = 0;
      antiLockProbeLastFrameAt = 0;
      void cdp.send('Runtime.evaluate', { expression: ANTI_LOCK_STOP_EXPR }, sessionId).catch(() => {});
      antiLockProbeEndTimer = setTimeout(() => {
        antiLockProbeEndTimer = null;
        if (!antiLockProbing || disposed) return;
        const hadSingle = antiLockProbeFrames === 1 && antiLockProbeLastFrameAt > 0;
        antiLockProbing = false;
        antiLockProbeFrames = 0;
        // Preserve a single probe frame so slow 4.5-7fps animations still re-arm
        // before Chromium's 1000ms lock-in window; static pages stay at 0 idle frames.
        lastObservedFrameAt = hadSingle ? antiLockProbeLastFrameAt : 0;
        fastBurstStartAt = hadSingle ? antiLockProbeLastFrameAt : 0;
        consecutiveFastFrames = hadSingle ? 1 : 0;
        antiLockProbeLastFrameAt = 0;
        if (!hadSingle) {
          scheduleSettlePng();
        }
      }, 330);
    }, delayMs);
  };

  const startAntiLock = (probeDelayMs = 1800) => {
    if (disposed || !streaming || !cdp || !sessionId) return;
    cancelSettlePng();
    clearAntiLockTimers();
    antiLockProbing = false;
    antiLockProbeFrames = 0;
    antiLockProbeLastFrameAt = 0;
    lastObservedFrameAt = 0;
    fastBurstStartAt = 0;
    consecutiveFastFrames = 0;
    antiLockActive = true;
    void cdp.send('Runtime.evaluate', { expression: ANTI_LOCK_START_EXPR }, sessionId).catch(() => {});
    scheduleAntiLockIdleProbe(probeDelayMs);
  };

  const observeScreencastFrameForAntiLock = () => {
    if (!streaming || disposed) return;
    const now = Date.now();
    if (antiLockProbing) {
      if (now - antiLockProbeStartedAt < 70) return;
      antiLockProbeFrames++;
      antiLockProbeLastFrameAt = now;
      if (antiLockProbeFrames >= 2) {
        // Page is still actively animating -> re-arm immediately (~105ms total probe).
        startAntiLock(4000);
      }
      return;
    }
    if (antiLockActive) return;
    // Ignore initial navigation paints and user-input-driven scroll frames so static
    // pages never false-arm anti-lock and settle cleanly to a lossless PNG.
    if (now - lastInputAt < 450 || now - lastNavigatedAt < 450) {
      lastObservedFrameAt = 0;
      fastBurstStartAt = 0;
      consecutiveFastFrames = 0;
      return;
    }
    // Mirror Chromium's kNonAnimatingThresholdMillis (250ms): require >=4 consecutive
    // <250ms gaps spanning >=500ms so any >4fps animation arms well before Chromium's
    // 1000ms lock-in without false-triggering on page loads or brief transitions.
    if (lastObservedFrameAt > 0 && now - lastObservedFrameAt < 250) {
      if (consecutiveFastFrames === 0) fastBurstStartAt = lastObservedFrameAt;
      consecutiveFastFrames++;
    } else {
      fastBurstStartAt = now;
      consecutiveFastFrames = 0;
    }
    lastObservedFrameAt = now;
    if (consecutiveFastFrames >= 4 && now - fastBurstStartAt >= 500) {
      startAntiLock(1800);
    }
  };

  // Input coalescing queue with pipelined 60Hz `mouseWheel` dispatch:
  // CDP `Input.dispatchMouseEvent { type: 'mouseWheel' }` resolves after ~34ms (2 vsyncs)
  // during continuous scrolls, so awaiting each wheel serially caps scrolling at 30Hz
  // (move-freeze-move stutter + ~350ms trailing desync). Pipelining up to 3 in-flight
  // wheels paced at 14ms delivers locked 60Hz scrolling with zero desync tail while
  // draining in-flight wheels before any discrete click/key to keep exact ordering.
  let inputBusy = false;
  let pendingMove = null;
  let pendingWheel = null;
  let lastWheelDispatchedAt = 0;
  let wheelFlushTimer = null;
  const inFlightWheelPromises = new Set();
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
        pendingAckTimer = setTimeout(poll, 8);
      }
    };
    pendingAckTimer = setTimeout(poll, 8);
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
    frameCounter++;
    cancelSettlePng();
    vpWidth = squareViewport ? squareSize : WIDE_WIDTH;
    vpHeight = squareViewport ? squareSize : WIDE_HEIGHT;
    const scale = isLoopback ? streamDpr : 1;
    const maxW = Math.round(vpWidth * scale);
    const maxH = Math.round(vpHeight * scale);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vpWidth,
        height: vpHeight,
        deviceScaleFactor: scale,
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
        quality: isLoopback ? JPEG_QUALITY_LOOPBACK : JPEG_QUALITY_LAN,
        maxWidth: maxW,
        maxHeight: maxH,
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
    const rawDpr = Number(opts.dpr);
    if (isLoopback && Number.isFinite(rawDpr) && rawDpr > 0) {
      streamDpr = Math.min(2, Math.max(1, Math.round(rawDpr * 2) / 2));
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
      let created;
      try {
        created = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
      } catch {
        created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      }
      targetId = created.targetId;
      const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      sessionId = attached.sessionId;
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Inspector.enable', {}, sessionId).catch(() => {});

      unsubEvents = cdp.onEvent((ev) => {
        if (disposed || ev.sessionId !== sessionId) return;
        if (ev.method === 'Page.screencastFrame') {
          const params = ev.params;
          if (!params || typeof params.data !== 'string') return;
          frameCounter++;
          observeScreencastFrameForAntiLock();
          scheduleSettlePng();
          if (ws.readyState === WebSocket.OPEN && streaming) {
            try {
              const buf = Buffer.from(params.data, 'base64');
              ws.send(buf, { binary: true }, () => {
                scheduleAck(params.sessionId);
              });
              return;
            } catch { /* fall through to immediate ack */ }
          }
          ackFrame(params.sessionId);
        } else if (ev.method === 'Page.screencastVisibilityChanged') {
          screencastVisible = Boolean(ev.params?.visible);
          if (!screencastVisible && streaming && cdp && sessionId && !disposed) {
            const now = Date.now();
            if (now - lastBringToFrontAt > 250) {
              lastBringToFrontAt = now;
              void cdp.send('Page.bringToFront', {}, sessionId).catch(() => {});
            }
          }
        } else if (ev.method === 'Inspector.targetCrashed') {
          sendState({ error: 'Remote page crashed — click Reload to recover.' });
        } else if (ev.method === 'Page.frameNavigated' && !ev.params?.frame?.parentId) {
          frameCounter++;
          lastNavigatedAt = Date.now();
          cancelSettlePng();
          stopAntiLock(false);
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
          scheduleSettlePng();
        }
      });
    }

    streaming = true;
    lastNavigatedAt = Date.now();
    await applyViewportAndScreencast();
    await cdp.send('Page.navigate', { url: startUrl }, sessionId);
    sendState();
    setTimeout(() => void refreshMetadata(), 700);
  };

  // Smart hybrid wheel helper: CDP `Input.dispatchMouseEvent { type: 'mouseWheel' }`
  // sends unphased discrete wheel events (`kPhaseNone`) that serialize inside Chromium's
  // `MouseWheelEventQueue` and stall 2-5 frames whenever lazy sections decode/init on
  // cold loads (e.g. stripe.com). On standard scrollable documents, dispatching a real
  // `WheelEvent` + instant `scrollBy` on the hit scrollable container bypasses that queue
  // (~10x fewer stalls) while seamlessly falling back to native CDP `mouseWheel` for
  // modifier combos, `<canvas>` / WebGL apps, cross-origin `<iframe>`s, and non-scrollable
  // full-viewport web apps (maps/design tools).
  const HYBRID_WHEEL_INSTALL_EXPR = `window.__ghostFastWheel || (window.__ghostFastWheel = (x, y, dx, dy) => {
    try {
      let doc = document;
      let cx = x;
      let cy = y;
      let el = doc.elementFromPoint(cx, cy);
      for (let d = 0; d < 8 && el; d++) {
        if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
          const inner = el.shadowRoot.elementFromPoint(cx, cy);
          if (!inner || inner === el) break;
          el = inner;
          continue;
        }
        if (el.tagName === 'IFRAME') {
          try {
            const innerDoc = el.contentDocument;
            if (!innerDoc) return false;
            const r = el.getBoundingClientRect();
            cx -= r.left;
            cy -= r.top;
            const inner = innerDoc.elementFromPoint(cx, cy);
            if (!inner) return false;
            doc = innerDoc;
            el = inner;
            continue;
          } catch {
            return false;
          }
        }
        break;
      }
      if (!el) el = doc.scrollingElement || doc.documentElement || doc.body;
      if (!el || el.tagName === 'IFRAME' || el.tagName === 'OBJECT' || el.tagName === 'EMBED') {
        return false;
      }
      const root = doc.scrollingElement || doc.documentElement;
      if (el.tagName === 'CANVAS' && (!root || (root.scrollHeight <= root.clientHeight + 1 && root.scrollWidth <= root.clientWidth + 1))) {
        return false;
      }
      const win = doc.defaultView || window;
      const ev = new win.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: win,
        clientX: cx,
        clientY: cy,
        deltaX: dx,
        deltaY: dy,
        deltaMode: 0,
      });
      el.dispatchEvent(ev);
      if (ev.defaultPrevented) return true;

      let remX = dx;
      let remY = dy;
      let moved = false;
      let cur = el;
      while (cur && cur !== root && (remX !== 0 || remY !== 0)) {
        const st = win.getComputedStyle(cur);
        const canY = remY !== 0
          && (st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay')
          && cur.scrollHeight > cur.clientHeight + 1;
        const canX = remX !== 0
          && (st.overflowX === 'auto' || st.overflowX === 'scroll' || st.overflowX === 'overlay')
          && cur.scrollWidth > cur.clientWidth + 1;
        if (canY || canX) {
          const oy = cur.scrollTop;
          const ox = cur.scrollLeft;
          cur.scrollBy({ left: canX ? remX : 0, top: canY ? remY : 0, behavior: 'instant' });
          if (canY && cur.scrollTop !== oy) { remY = 0; moved = true; }
          if (canX && cur.scrollLeft !== ox) { remX = 0; moved = true; }
          if (canY && (st.overscrollBehaviorY === 'contain' || st.overscrollBehaviorY === 'none')) remY = 0;
          if (canX && (st.overscrollBehaviorX === 'contain' || st.overscrollBehaviorX === 'none')) remX = 0;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }

      if (root && (remX !== 0 || remY !== 0)) {
        const rootScrollableY = remY !== 0 && root.scrollHeight > root.clientHeight + 1;
        const rootScrollableX = remX !== 0 && root.scrollWidth > root.clientWidth + 1;
        if (rootScrollableY || rootScrollableX) {
          root.scrollBy({ left: rootScrollableX ? remX : 0, top: rootScrollableY ? remY : 0, behavior: 'instant' });
          return true;
        }
      }
      return moved;
    } catch {
      return false;
    }
  })`;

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
        const dx = Number(msg.deltaX) || 0;
        const dy = Number(msg.deltaY) || 0;
        if (dx === 0 && dy === 0) return;
        if (modifiers === 0) {
          try {
            let res = await cdp.send('Runtime.evaluate', {
              expression: `typeof window.__ghostFastWheel==='function'?window.__ghostFastWheel(${x},${y},${dx},${dy}):null`,
              returnByValue: true,
            }, sessionId);
            if (res?.result?.value === null) {
              res = await cdp.send('Runtime.evaluate', {
                expression: `(${HYBRID_WHEEL_INSTALL_EXPR})(${x}, ${y}, ${dx}, ${dy})`,
                returnByValue: true,
              }, sessionId);
            }
            if (res?.result?.value === true) return;
          } catch {
            // Fall through to native CDP mouseWheel during navigation/detached frame.
          }
        }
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
        // Omit `nativeVirtualKeyCode`: `vk` is a Windows VK code (`event.keyCode`), not
        // an OS hardware scancode — passing `16` (Shift) as `nativeVirtualKeyCode` on
        // macOS triggers Chrome's Help accelerator (`chrome://settings/help`), stealing
        // tab visibility and freezing the screencast.
        await cdp.send('Input.dispatchKeyEvent', {
          type: text ? 'keyDown' : 'rawKeyDown',
          key,
          code,
          windowsVirtualKeyCode: vk,
          text: text || undefined,
          unmodifiedText: text || undefined,
          modifiers,
          autoRepeat: Boolean(msg.repeat),
        }, sessionId);
        if (key === 'Enter' || key === 'Escape' || key === 'Tab') {
          scheduleFocusProbe(false, 60);
        }
      } else {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code,
          windowsVirtualKeyCode: vk,
          modifiers,
        }, sessionId);
      }
    }
  };

  const dispatchWheelPipelined = (msg) => {
    lastWheelDispatchedAt = Date.now();
    const p = dispatchInputEvent(msg).catch(() => {});
    inFlightWheelPromises.add(p);
    void p.finally(() => {
      inFlightWheelPromises.delete(p);
      if (!disposed && (pendingWheel !== null || inputQueue.length > 0 || pendingMove !== null)) {
        void pumpInput();
      }
    });
  };

  const scheduleWheelFlush = (delayMs) => {
    if (wheelFlushTimer) return;
    wheelFlushTimer = setTimeout(() => {
      wheelFlushTimer = null;
      if (!disposed) void pumpInput();
    }, Math.max(1, delayMs));
  };

  const pumpInput = async () => {
    if (inputBusy) return;
    inputBusy = true;
    try {
      while (!disposed && (inputQueue.length > 0 || pendingWheel !== null || pendingMove !== null)) {
        if (inputQueue.length > 0) {
          if (pendingWheel !== null) {
            if (wheelFlushTimer) {
              clearTimeout(wheelFlushTimer);
              wheelFlushTimer = null;
            }
            const w = pendingWheel;
            pendingWheel = null;
            dispatchWheelPipelined(w);
            continue;
          }
          if (inFlightWheelPromises.size > 0) {
            await Promise.allSettled([...inFlightWheelPromises]);
            continue;
          }
          const next = (pendingMove !== null && (inputQueue[0].kind === 'down' || inputQueue[0].kind === 'up'))
            ? (() => { const m = pendingMove; pendingMove = null; return m; })()
            : inputQueue.shift();
          if (next) {
            await dispatchInputEvent(next).catch(() => {});
          }
          continue;
        }

        if (pendingWheel !== null) {
          if (inFlightWheelPromises.size >= MAX_IN_FLIGHT_WHEELS) {
            break;
          }
          const elapsed = Date.now() - lastWheelDispatchedAt;
          if (elapsed < WHEEL_MIN_INTERVAL_MS) {
            scheduleWheelFlush(WHEEL_MIN_INTERVAL_MS - elapsed);
            break;
          }
          if (wheelFlushTimer) {
            clearTimeout(wheelFlushTimer);
            wheelFlushTimer = null;
          }
          const w = pendingWheel;
          pendingWheel = null;
          pendingMove = null;
          dispatchWheelPipelined(w);
          continue;
        }

        const next = pendingMove;
        pendingMove = null;
        if (next) {
          await dispatchInputEvent(next).catch(() => {});
        }
      }
    } finally {
      inputBusy = false;
    }
  };

  const enqueueInput = (msg) => {
    lastInputAt = Date.now();
    frameCounter++;
    cancelSettlePng();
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
    cancelSettlePng();
    stopAntiLock(false);
    cancelFocusProbes();
    if (pendingAckTimer) {
      clearTimeout(pendingAckTimer);
      pendingAckTimer = null;
    }
    if (wheelFlushTimer) {
      clearTimeout(wheelFlushTimer);
      wheelFlushTimer = null;
    }
    inFlightWheelPromises.clear();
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
            if (!screencastVisible && streaming) {
              await cdp.send('Page.bringToFront', {}, sessionId).catch(() => {});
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
            cancelSettlePng();
            stopAntiLock(true);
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

  const standalonePort = Number(process.env.REMOTE_BROWSER_PORT || 5174);
  const probeStandaloneRemote = (reqHostHeader) => new Promise((resolve) => {
    const addr = httpServer.address();
    if (addr && typeof addr === 'object' && addr.port === standalonePort) {
      resolve(null);
      return;
    }
    const probeReq = http.get(
      { host: '127.0.0.1', port: standalonePort, path: REMOTE_STATUS_PATH, timeout: 140 },
      (probeRes) => {
        if (probeRes.statusCode !== 200) {
          probeRes.resume();
          resolve(null);
          return;
        }
        let body = '';
        probeRes.setEncoding('utf8');
        probeRes.on('data', (chunk) => { body += chunk; });
        probeRes.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            if (!parsed?.ok) {
              resolve(null);
              return;
            }
            const wsPath = typeof parsed.wsPath === 'string' && parsed.wsPath.startsWith('/')
              ? parsed.wsPath
              : REMOTE_WS_PATH;
            let hostname = 'localhost';
            if (typeof reqHostHeader === 'string' && reqHostHeader.trim()) {
              try {
                hostname = new URL(`http://${reqHostHeader.trim()}`).hostname || 'localhost';
              } catch { /* fallback to localhost */ }
            }
            const hostPart = hostname.includes(':') ? `[${hostname}]` : hostname;
            resolve(JSON.stringify({
              ok: true,
              wsPath,
              wsUrl: `ws://${hostPart}:${standalonePort}${wsPath}`,
              chromeFound: Boolean(parsed.chromeFound ?? true),
            }));
          } catch {
            resolve(null);
          }
        });
      },
    );
    probeReq.on('timeout', () => {
      probeReq.destroy();
      resolve(null);
    });
    probeReq.on('error', () => resolve(null));
  });

  const castStatusPayload = () => JSON.stringify({
    ok: true,
    wsPath: CAST_SIGNAL_WS_PATH,
    lanIp: listLanIps()[0] ?? null,
  });

  if (typeof mountMiddleware === 'function') {
    mountMiddleware((req, res, next) => {
      const path = (req.url || '').split('?')[0];
      if (path === REMOTE_STATUS_PATH) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (enableRemoteBrowser) {
          res.statusCode = 200;
          res.end(statusPayload());
          return;
        }
        void probeStandaloneRemote(req.headers.host).then((payload) => {
          res.statusCode = 200;
          res.end(payload ?? JSON.stringify({ ok: false }));
        });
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
        handleClientSocket(ws, sharedBrowser, req);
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
