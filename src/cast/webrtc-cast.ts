// Desktop-to-Phone P2P WebRTC Cast host & receiver (zero own backend).
// - Desktop shares its live captured tab `MediaStream` over WebRTC (`RTCPeerConnection`)
//   and receives phone tap/drag/scroll/navigation/viewport events over an `RTCDataChannel`.
// - Mobile Chrome scans ONE compact QR code (`#cast=<room>.<key>`), exchanges
//   end-to-end encrypted SDP/ICE via redundant public signaling relays (`cast-signal.ts`),
//   and immediately closes all relays once direct P2P WebRTC connects.
// - Also includes a pure-offline manual copy/paste Offer/Answer fallback.

import type { LiveTabEditableFocus, LiveTabEditableRect, LiveTabInputEvent } from '../live-tab/live-tab-bridge';
import {
  buildCastUrl,
  fromBase64Url,
  generateCastRoom,
  toBase64Url,
} from './cast-crypto';
import type { CastRoomCreds } from './cast-crypto';
import { openCastSignalChannel } from './cast-signal';
import type { CastSignalChannel, CastSignalEnvelope } from './cast-signal';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: ['stun:stun.cloudflare.com:3478'] },
];

export type CastConnectionState = 'idle' | 'waiting' | 'connecting' | 'connected' | 'error';

export interface CastHostMeta {
  readonly label: string;
  readonly squareViewport: boolean;
  readonly squareSize: number;
  readonly canInput: boolean;
  readonly canSquare: boolean;
}

export interface CastHostStatus {
  readonly state: CastConnectionState;
  readonly url: string;
  readonly lanUrl: string | null;
  readonly creds: CastRoomCreds;
  readonly relays: number;
  readonly relayNames: readonly string[];
  readonly lanFallbackHint: boolean;
  readonly error: string | null;
  readonly errorDetails: string | null;
}

export interface CastHostCallbacks {
  /** Override base app URL (used by the Chrome extension offscreen host). */
  readonly appUrl?: string;
  getStream(): MediaStream | null | Promise<MediaStream | null>;
  getMeta(): CastHostMeta;
  onRemoteInput(event: LiveTabInputEvent): void;
  onRemoteNavigate(action: 'back' | 'forward' | 'reload' | 'goto', url?: string): void;
  onRemoteSquare(enabled: boolean, size?: number, forceResync?: boolean): void;
  onDataChannelOpen?(): void;
  onStatusChange(status: CastHostStatus): void;
}

export interface CastHostController {
  getStatus(): CastHostStatus;
  replaceStream(stream: MediaStream | null): void;
  sendMeta(meta: CastHostMeta): void;
  sendInputFocus(focus: LiveTabEditableFocus): void;
  sendEditableRects(rects: readonly LiveTabEditableRect[]): void;
  createManualOffer(): Promise<string>;
  acceptManualAnswer(code: string): Promise<boolean>;
  close(): void;
}

export interface CastReceiverCallbacks {
  onStream(stream: MediaStream): void;
  onMeta(meta: CastHostMeta): void;
  onInputFocus?(focus: LiveTabEditableFocus): void;
  onEditableRects?(rects: readonly LiveTabEditableRect[]): void;
  onStateChange(state: CastConnectionState, error?: string | null, errorDetails?: string | null): void;
  onEnded(reason?: string, errorDetails?: string | null): void;
}

export interface CastReceiverController {
  sendInput(event: LiveTabInputEvent): void;
  navigate(action: 'back' | 'forward' | 'reload' | 'goto', url?: string): void;
  setSquareViewport(enabled: boolean, size?: number, forceResync?: boolean): void;
  close(): void;
}

type DataChannelMessage =
  | { readonly t: 'meta'; readonly meta: CastHostMeta }
  | { readonly t: 'input-focus'; readonly focus: LiveTabEditableFocus }
  | { readonly t: 'editable-rects'; readonly rects: readonly LiveTabEditableRect[] }
  | { readonly t: 'input'; readonly event: LiveTabInputEvent }
  | { readonly t: 'nav'; readonly action: 'back' | 'forward' | 'reload' | 'goto'; readonly url?: string }
  | { readonly t: 'square'; readonly enabled: boolean; readonly size?: number; readonly forceResync?: boolean }
  | { readonly t: 'bye' };

async function compressText(str: string): Promise<Uint8Array> {
  const raw = new TextEncoder().encode(str);
  if (typeof CompressionStream === 'undefined') return raw;
  try {
    const cs = new CompressionStream('deflate-raw');
    const w = cs.writable.getWriter();
    void w.write(raw);
    void w.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return raw;
  }
}

async function decompressText(bytes: Uint8Array, compressed: boolean): Promise<string | null> {
  if (!compressed || typeof DecompressionStream === 'undefined') {
    try { return new TextDecoder().decode(bytes); } catch { return null; }
  }
  try {
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter();
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    void w.write(copy);
    void w.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new TextDecoder().decode(buf);
  } catch {
    return null;
  }
}

async function encodeManualSdp(prefix: 'gmo' | 'gma', sdp: string): Promise<string> {
  const raw = new TextEncoder().encode(sdp);
  const comp = await compressText(sdp);
  if (comp.length < raw.length) return `${prefix}z.${toBase64Url(comp)}`;
  return `${prefix}r.${toBase64Url(raw)}`;
}

async function decodeManualSdp(expected: 'gmo' | 'gma', code: string): Promise<string | null> {
  const trimmed = code.trim();
  const isCompressed = trimmed.startsWith(`${expected}z.`);
  const isRaw = trimmed.startsWith(`${expected}r.`);
  if (!isCompressed && !isRaw) return null;
  const bytes = fromBase64Url(trimmed.slice(expected.length + 2));
  if (!bytes) return null;
  return decompressText(bytes, isCompressed);
}

function waitForIceComplete(pc: RTCPeerConnection, timeoutMs = 2500): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    }, timeoutMs);
    const onState = (): void => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

async function resolveCastShareOrigin(explicitAppUrl?: string): Promise<{
  originAndPath: string;
  lanOriginAndPath: string | null;
  lanFallbackHint: boolean;
}> {
  if (explicitAppUrl) {
    return {
      originAndPath: explicitAppUrl.split('#')[0].split('?')[0],
      lanOriginAndPath: null,
      lanFallbackHint: false,
    };
  }
  const current = `${location.origin}${location.pathname}`;
  const isLoopback = location.hostname === 'localhost' || location.hostname === '127.0.0.1' || location.hostname === '::1';
  if (!isLoopback) {
    return { originAndPath: current, lanOriginAndPath: null, lanFallbackHint: false };
  }
  // Keep `http://localhost:.../` as the default so regular `npm run dev` + `chrome://inspect/#devices` (adb)
  // works immediately, while also exposing the discovered LAN IP as an optional toggle for Wi-Fi (`dev:lan`).
  let lanOriginAndPath: string | null = null;
  try {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 500);
    const res = await fetch('/__cast-signal/status', { cache: 'no-store', signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json() as { lanIp?: string | null };
      if (typeof data.lanIp === 'string' && data.lanIp) {
        const port = location.port ? `:${location.port}` : '';
        lanOriginAndPath = `${location.protocol}//${data.lanIp}${port}${location.pathname}`;
      }
    }
  } catch { /* static / non-Vite host */ }
  return { originAndPath: current, lanOriginAndPath, lanFallbackHint: true };
}

function tuneVideoSender(sender: RTCRtpSender): void {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = 4_500_000;
    params.encodings[0].maxFramerate = 60;
    (params as RTCRtpSendParameters & { degradationPreference?: string }).degradationPreference = 'maintain-resolution';
    void sender.setParameters(params).catch(() => { /* ignore browser-specific constraints */ });
  } catch { /* ignore */ }
}

function extractErrorInfo(err: unknown, fallback: string): { message: string; details: string } {
  if (err && typeof err === 'object') {
    const rec = err as { name?: unknown; message?: unknown; details?: unknown; stack?: unknown };
    const message = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : fallback;
    if (typeof rec.details === 'string' && rec.details.trim()) {
      return { message, details: rec.details.trim() };
    }
    const name = typeof rec.name === 'string' && rec.name ? rec.name : 'Error';
    const header = message.startsWith(`${name}:`) ? message : `${name}: ${message}`;
    const stack = typeof rec.stack === 'string' && rec.stack.trim() ? `\n${rec.stack.trim()}` : '';
    return { message, details: `${header}${stack}` };
  }
  const message = typeof err === 'string' && err.trim() ? err.trim() : fallback;
  return { message, details: message };
}

// ---------------------------------------------------------------------------
// Desktop Host (sends live tab MediaStream, receives touch/scroll/nav via DC)
// ---------------------------------------------------------------------------

export async function createCastHost(callbacks: CastHostCallbacks): Promise<CastHostController> {
  const creds = generateCastRoom();
  const { originAndPath, lanOriginAndPath, lanFallbackHint } = await resolveCastShareOrigin(callbacks.appUrl);
  const shareUrl = buildCastUrl(originAndPath, creds);
  const lanUrl = lanOriginAndPath ? buildCastUrl(lanOriginAndPath, creds) : null;
  const localSignalOrigin = callbacks.appUrl ? originAndPath : undefined;

  let state: CastConnectionState = 'waiting';
  let error: string | null = null;
  let errorDetails: string | null = null;
  let closed = false;

  let pc: RTCPeerConnection | null = null;
  let dc: RTCDataChannel | null = null;
  let videoSender: RTCRtpSender | null = null;
  let pendingIce: RTCIceCandidateInit[] = [];
  let signalCloseTimer: number | undefined;
  let connectingTimer: number | undefined;

  let signal: CastSignalChannel | null = openCastSignalChannel(creds.roomId, creds.key, 'host', {
    localOrigin: localSignalOrigin,
  });
  let signalRelays = signal.getStatus();

  const getStatus = (): CastHostStatus => ({
    state,
    url: shareUrl,
    lanUrl,
    creds,
    relays: signalRelays.connectedCount,
    relayNames: signalRelays.relays,
    lanFallbackHint,
    error,
    errorDetails,
  });

  const emitStatus = (): void => {
    if (closed) return;
    callbacks.onStatusChange(getStatus());
  };

  const sendDc = (msg: DataChannelMessage): void => {
    if (!dc || dc.readyState !== 'open') return;
    try {
      dc.send(JSON.stringify(msg));
    } catch { /* ignore */ }
  };

  const closePeer = (): void => {
    if (signalCloseTimer !== undefined) {
      clearTimeout(signalCloseTimer);
      signalCloseTimer = undefined;
    }
    if (connectingTimer !== undefined) {
      clearTimeout(connectingTimer);
      connectingTimer = undefined;
    }
    if (dc) {
      try { dc.close(); } catch { /* ignore */ }
      dc = null;
    }
    if (pc) {
      try { pc.close(); } catch { /* ignore */ }
      pc = null;
    }
    videoSender = null;
    pendingIce = [];
  };

  const createPeerConnection = async (trickleToSignal: boolean): Promise<RTCPeerConnection | null> => {
    closePeer();
    const stream = await callbacks.getStream();
    if (closed) return null;
    const track = stream?.getVideoTracks()[0];
    if (!stream || !track) {
      throw new Error('Unable to capture this tab.');
    }

    const nextPc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pc = nextPc;

    try {
      if ('contentHint' in track) track.contentHint = 'detail';
    } catch { /* ignore */ }
    videoSender = nextPc.addTrack(track, stream);
    tuneVideoSender(videoSender);

    const nextDc = nextPc.createDataChannel('ghost-input', { ordered: true });
    dc = nextDc;
    nextDc.addEventListener('open', () => {
      if (closed || dc !== nextDc) return;
      sendDc({ t: 'meta', meta: callbacks.getMeta() });
      callbacks.onDataChannelOpen?.();
    });
    nextDc.addEventListener('message', (ev) => {
      if (closed || typeof ev.data !== 'string') return;
      let msg: DataChannelMessage;
      try { msg = JSON.parse(ev.data) as DataChannelMessage; } catch { return; }
      if (msg.t === 'input') callbacks.onRemoteInput(msg.event);
      else if (msg.t === 'nav') callbacks.onRemoteNavigate(msg.action, msg.url);
      else if (msg.t === 'square') callbacks.onRemoteSquare(msg.enabled, msg.size, msg.forceResync);
      else if (msg.t === 'bye') {
        closePeer();
        state = 'waiting';
        error = null;
        errorDetails = null;
        if (!signal) {
          signal = openCastSignalChannel(creds.roomId, creds.key, 'host', { localOrigin: localSignalOrigin });
          wireSignal(signal);
        }
        emitStatus();
      }
    });

    nextPc.addEventListener('icecandidate', (ev) => {
      if (closed || pc !== nextPc || !trickleToSignal || !ev.candidate) return;
      signal?.send({ t: 'ice', candidate: ev.candidate.toJSON() });
    });

    const onConnectedState = (): void => {
      if (closed || pc !== nextPc) return;
      const cs = nextPc.connectionState;
      const ice = nextPc.iceConnectionState;
      if (cs === 'connected' || ice === 'connected' || ice === 'completed') {
        if (connectingTimer !== undefined) {
          clearTimeout(connectingTimer);
          connectingTimer = undefined;
        }
        if (state !== 'connected') {
          state = 'connected';
          error = null;
          errorDetails = null;
          emitStatus();
          // Close public signaling relays shortly after direct P2P connects!
          if (signal && signalCloseTimer === undefined) {
            signalCloseTimer = window.setTimeout(() => {
              signalCloseTimer = undefined;
              if (state === 'connected' && signal) {
                signal.close();
                signal = null;
                signalRelays = { connectedCount: 0, relays: [] };
                emitStatus();
              }
            }, 1500);
          }
        }
      } else if (cs === 'disconnected' || cs === 'failed' || cs === 'closed') {
        if (state === 'connected' || state === 'connecting') {
          closePeer();
          state = 'waiting';
          error = cs === 'failed' ? 'Device disconnected — scan QR again to reconnect.' : null;
          errorDetails = cs === 'failed'
            ? `WebRTC peer connection failed (connectionState=${cs}, iceConnectionState=${ice}).`
            : null;
          if (!signal) {
            signal = openCastSignalChannel(creds.roomId, creds.key, 'host', { localOrigin: localSignalOrigin });
            wireSignal(signal);
          }
          emitStatus();
        }
      }
    };

    nextPc.addEventListener('connectionstatechange', onConnectedState);
    nextPc.addEventListener('iceconnectionstatechange', onConnectedState);
    if (trickleToSignal) {
      connectingTimer = window.setTimeout(() => {
        connectingTimer = undefined;
        if (closed || pc !== nextPc || state !== 'connecting') return;
        closePeer();
        state = 'waiting';
        error = null;
        errorDetails = null;
        if (!signal) {
          signal = openCastSignalChannel(creds.roomId, creds.key, 'host', { localOrigin: localSignalOrigin });
          wireSignal(signal);
        }
        emitStatus();
      }, 18_000);
    }
    return nextPc;
  };

  let handlingOffer = false;
  let lastOfferErrAt = 0;
  const OFFER_ERR_COOLDOWN_MS = 3500;

  const handleSignalMessage = async (msg: CastSignalEnvelope): Promise<void> => {
    if (closed) return;
    if (msg.t === 'hello') {
      if (handlingOffer) return;
      // Ignore repeated hellos once already connected to this peer
      if (state === 'connected') return;
      // Avoid hammering getMediaStreamId/getUserMedia on every 1.2s hello retry after an error.
      if (state === 'error' && Date.now() - lastOfferErrAt < OFFER_ERR_COOLDOWN_MS) {
        if (error) {
          signal?.send({ t: 'error', error, ...(errorDetails ? { errorDetails } : {}) });
        }
        return;
      }
      handlingOffer = true;
      try {
        state = 'connecting';
        error = null;
        errorDetails = null;
        emitStatus();
        const nextPc = await createPeerConnection(true);
        if (!nextPc || closed || pc !== nextPc) return;
        const offer = await nextPc.createOffer();
        if (closed || pc !== nextPc) return;
        await nextPc.setLocalDescription(offer);
        signal?.send({ t: 'offer', sdp: offer.sdp });
      } catch (err) {
        lastOfferErrAt = Date.now();
        const info = extractErrorInfo(err, 'Unable to create WebRTC offer.');
        state = 'error';
        error = info.message;
        errorDetails = info.details;
        emitStatus();
        signal?.send({ t: 'error', error: info.message, errorDetails: info.details });
      } finally {
        handlingOffer = false;
      }
    } else if (msg.t === 'answer' && msg.sdp && pc) {
      if (pc.signalingState !== 'have-local-offer') return;
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        for (const cand of pendingIce.splice(0)) {
          try { await pc.addIceCandidate(cand); } catch { /* ignore */ }
        }
      } catch (err) {
        const info = extractErrorInfo(err, 'Failed to apply remote answer.');
        state = 'error';
        error = info.message;
        errorDetails = info.details;
        emitStatus();
      }
    } else if (msg.t === 'ice' && msg.candidate && pc) {
      if (pc.remoteDescription) {
        try { await pc.addIceCandidate(msg.candidate); } catch { /* ignore */ }
      } else if (pendingIce.length < 64) {
        pendingIce.push(msg.candidate);
      }
    }
  };

  const wireSignal = (ch: CastSignalChannel): void => {
    ch.onStatus((st) => {
      if (closed || signal !== ch) return;
      signalRelays = st;
      emitStatus();
    });
    ch.onMessage((msg) => {
      void handleSignalMessage(msg);
    });
  };

  wireSignal(signal);
  emitStatus();

  return {
    getStatus,
    replaceStream(stream: MediaStream | null) {
      if (closed || !pc) return;
      const track = stream?.getVideoTracks()[0] ?? null;
      if (videoSender && track) {
        try {
          if ('contentHint' in track) track.contentHint = 'detail';
        } catch { /* ignore */ }
        void videoSender.replaceTrack(track).then(() => {
          if (videoSender) tuneVideoSender(videoSender);
        }).catch(() => { /* ignore */ });
      }
    },
    sendMeta(meta: CastHostMeta) {
      sendDc({ t: 'meta', meta });
    },
    sendInputFocus(focus: LiveTabEditableFocus) {
      sendDc({ t: 'input-focus', focus });
    },
    sendEditableRects(rects: readonly LiveTabEditableRect[]) {
      sendDc({ t: 'editable-rects', rects });
    },
    async createManualOffer(): Promise<string> {
      const nextPc = await createPeerConnection(false);
      if (!nextPc || closed || pc !== nextPc) {
        throw new Error('Cast session closed.');
      }
      const offer = await nextPc.createOffer();
      await nextPc.setLocalDescription(offer);
      await waitForIceComplete(nextPc, 2500);
      const sdp = nextPc.localDescription?.sdp ?? offer.sdp ?? '';
      return encodeManualSdp('gmo', sdp);
    },
    async acceptManualAnswer(code: string): Promise<boolean> {
      if (!pc) return false;
      const sdp = await decodeManualSdp('gma', code);
      if (!sdp) return false;
      try {
        state = 'connecting';
        error = null;
        errorDetails = null;
        emitStatus();
        await pc.setRemoteDescription({ type: 'answer', sdp });
        return true;
      } catch (err) {
        const info = extractErrorInfo(err, 'Invalid answer code.');
        state = 'error';
        error = info.message;
        errorDetails = info.details;
        emitStatus();
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      sendDc({ t: 'bye' });
      closePeer();
      if (signal) {
        signal.close();
        signal = null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Mobile Receiver (joins room via QR hash, receives MediaStream, sends input)
// ---------------------------------------------------------------------------

export function createCastReceiver(
  roomId: string,
  secretKey: string,
  callbacks: CastReceiverCallbacks,
): CastReceiverController {
  let closed = false;
  let state: CastConnectionState = 'connecting';
  let pc: RTCPeerConnection | null = null;
  let dc: RTCDataChannel | null = null;
  let pendingIce: RTCIceCandidateInit[] = [];
  let helloTimer: number | undefined;
  let connectTimeout: number | undefined;
  let signalCloseTimer: number | undefined;
  let receivedOffer = false;

  let signal: CastSignalChannel | null = openCastSignalChannel(roomId, secretKey, 'guest');

  const setState = (next: CastConnectionState, err?: string | null, errDetails?: string | null): void => {
    if (closed) return;
    state = next;
    callbacks.onStateChange(next, err ?? null, errDetails ?? null);
  };

  const stopTimers = (): void => {
    if (helloTimer !== undefined) { clearInterval(helloTimer); helloTimer = undefined; }
    if (connectTimeout !== undefined) { clearTimeout(connectTimeout); connectTimeout = undefined; }
    if (signalCloseTimer !== undefined) { clearTimeout(signalCloseTimer); signalCloseTimer = undefined; }
  };

  const sendDc = (msg: DataChannelMessage): void => {
    if (!dc || dc.readyState !== 'open') return;
    try {
      dc.send(JSON.stringify(msg));
    } catch { /* ignore */ }
  };

  const nextPc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  pc = nextPc;

  nextPc.addEventListener('track', (ev) => {
    if (closed) return;
    const stream = ev.streams[0] ?? new MediaStream([ev.track]);
    callbacks.onStream(stream);
  });

  nextPc.addEventListener('datachannel', (ev) => {
    if (closed) return;
    dc = ev.channel;
    dc.addEventListener('message', (msgEv) => {
      if (closed || typeof msgEv.data !== 'string') return;
      let msg: DataChannelMessage;
      try { msg = JSON.parse(msgEv.data) as DataChannelMessage; } catch { return; }
      if (msg.t === 'meta') callbacks.onMeta(msg.meta);
      else if (msg.t === 'input-focus') callbacks.onInputFocus?.(msg.focus);
      else if (msg.t === 'editable-rects') callbacks.onEditableRects?.(msg.rects);
      else if (msg.t === 'bye') {
        callbacks.onEnded('Desktop ended cast.');
      }
    });
  });

  nextPc.addEventListener('icecandidate', (ev) => {
    if (closed || !ev.candidate) return;
    signal?.send({ t: 'ice', candidate: ev.candidate.toJSON() });
  });

  const onConnState = (): void => {
    if (closed) return;
    const cs = nextPc.connectionState;
    const ice = nextPc.iceConnectionState;
    if (cs === 'connected' || ice === 'connected' || ice === 'completed') {
      if (helloTimer !== undefined) { clearInterval(helloTimer); helloTimer = undefined; }
      if (connectTimeout !== undefined) { clearTimeout(connectTimeout); connectTimeout = undefined; }
      if (state !== 'connected') {
        setState('connected');
        if (signal && signalCloseTimer === undefined) {
          signalCloseTimer = window.setTimeout(() => {
            signalCloseTimer = undefined;
            if (state === 'connected' && signal) {
              signal.close();
              signal = null;
            }
          }, 1500);
        }
      }
    } else if (cs === 'failed' || cs === 'closed') {
      stopTimers();
      callbacks.onEnded(
        'Cast connection lost.',
        `WebRTC receiver peer closed (connectionState=${cs}, iceConnectionState=${ice}, iceGatheringState=${nextPc.iceGatheringState}).`,
      );
    }
  };
  nextPc.addEventListener('connectionstatechange', onConnState);
  nextPc.addEventListener('iceconnectionstatechange', onConnState);

  signal.onMessage((msg) => {
    if (closed) return;
    if (msg.t === 'offer' && msg.sdp && !receivedOffer) {
      receivedOffer = true;
      if (helloTimer !== undefined) { clearInterval(helloTimer); helloTimer = undefined; }
      void (async () => {
        try {
          await nextPc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
          for (const cand of pendingIce.splice(0)) {
            try { await nextPc.addIceCandidate(cand); } catch { /* ignore */ }
          }
          const answer = await nextPc.createAnswer();
          if (closed) return;
          await nextPc.setLocalDescription(answer);
          signal?.send({ t: 'answer', sdp: answer.sdp });
        } catch (err) {
          const info = extractErrorInfo(err, 'Unable to answer cast offer.');
          setState('error', info.message, info.details);
        }
      })();
    } else if (msg.t === 'ice' && msg.candidate) {
      if (nextPc.remoteDescription) {
        void nextPc.addIceCandidate(msg.candidate).catch(() => { /* ignore */ });
      } else if (pendingIce.length < 64) {
        pendingIce.push(msg.candidate);
      }
    } else if (msg.t === 'error') {
      stopTimers();
      const errText = msg.error || 'Live cast failed.';
      const detailsText = msg.errorDetails || errText;
      setState('error', errText, detailsText);
      callbacks.onEnded(errText, detailsText);
    }
  });

  // Ping host immediately and repeat until offer arrives (handles relay startup race).
  signal.send({ t: 'hello' });
  helloTimer = window.setInterval(() => {
    if (closed || receivedOffer) {
      if (helloTimer !== undefined) { clearInterval(helloTimer); helloTimer = undefined; }
      return;
    }
    signal?.send({ t: 'hello' });
  }, 1200);

  connectTimeout = window.setTimeout(() => {
    if (!closed && state !== 'connected') {
      const relays = signal?.getStatus().relays ?? [];
      const details = [
        'Timed out after 25s waiting for host WebRTC offer.',
        `room=${roomId}`,
        `relaysConnected=${relays.length > 0 ? relays.join(', ') : 'none'}`,
        `receivedOffer=${receivedOffer}`,
        `pcState=${nextPc.connectionState} iceState=${nextPc.iceConnectionState}`,
      ].join('\n');
      setState('error', 'Could not reach live cast. Make sure Cast is open on the host device and try again.', details);
      callbacks.onEnded('Timed out waiting for live cast.', details);
    }
  }, 25_000);

  setState('connecting');

  return {
    sendInput(event) {
      sendDc({ t: 'input', event });
    },
    navigate(action, url) {
      sendDc({ t: 'nav', action, url });
    },
    setSquareViewport(enabled, size, forceResync) {
      sendDc({ t: 'square', enabled, size, ...(forceResync ? { forceResync: true } : {}) });
    },
    close() {
      if (closed) return;
      closed = true;
      stopTimers();
      sendDc({ t: 'bye' });
      if (dc) {
        try { dc.close(); } catch { /* ignore */ }
        dc = null;
      }
      if (pc) {
        try { pc.close(); } catch { /* ignore */ }
        pc = null;
      }
      if (signal) {
        signal.close();
        signal = null;
      }
    },
  };
}

/** Offline manual fallback on phone: paste Desktop offer -> returns Answer code to paste back. */
export async function createManualCastReceiver(
  offerCode: string,
  callbacks: CastReceiverCallbacks,
): Promise<{ controller: CastReceiverController; answerCode: string } | null> {
  const sdp = await decodeManualSdp('gmo', offerCode);
  if (!sdp) return null;

  let closed = false;
  let dc: RTCDataChannel | null = null;
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  const sendDc = (msg: DataChannelMessage): void => {
    if (!dc || dc.readyState !== 'open') return;
    try { dc.send(JSON.stringify(msg)); } catch { /* ignore */ }
  };

  pc.addEventListener('track', (ev) => {
    if (closed) return;
    callbacks.onStream(ev.streams[0] ?? new MediaStream([ev.track]));
  });
  pc.addEventListener('datachannel', (ev) => {
    if (closed) return;
    dc = ev.channel;
    dc.addEventListener('message', (msgEv) => {
      if (closed || typeof msgEv.data !== 'string') return;
      let msg: DataChannelMessage;
      try { msg = JSON.parse(msgEv.data) as DataChannelMessage; } catch { return; }
      if (msg.t === 'meta') callbacks.onMeta(msg.meta);
      else if (msg.t === 'input-focus') callbacks.onInputFocus?.(msg.focus);
      else if (msg.t === 'editable-rects') callbacks.onEditableRects?.(msg.rects);
      else if (msg.t === 'bye') callbacks.onEnded('Desktop ended cast.');
    });
  });
  const onConn = (): void => {
    if (closed) return;
    if (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected') {
      callbacks.onStateChange('connected', null);
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      callbacks.onEnded('Cast connection lost.');
    }
  };
  pc.addEventListener('connectionstatechange', onConn);
  pc.addEventListener('iceconnectionstatechange', onConn);

  await pc.setRemoteDescription({ type: 'offer', sdp });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceComplete(pc, 2500);
  const answerCode = await encodeManualSdp('gma', pc.localDescription?.sdp ?? answer.sdp ?? '');

  callbacks.onStateChange('connecting', null);

  return {
    answerCode,
    controller: {
      sendInput(event) { sendDc({ t: 'input', event }); },
      navigate(action, url) { sendDc({ t: 'nav', action, url }); },
      setSquareViewport(enabled, size, forceResync) {
        sendDc({ t: 'square', enabled, size, ...(forceResync ? { forceResync: true } : {}) });
      },
      close() {
        if (closed) return;
        closed = true;
        sendDc({ t: 'bye' });
        try { dc?.close(); } catch { /* ignore */ }
        try { pc.close(); } catch { /* ignore */ }
      },
    },
  };
}
