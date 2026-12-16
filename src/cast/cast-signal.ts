// Zero-backend multi-relay encrypted signaling for 1-way QR WebRTC pairing.
// Races three independent free public relays in parallel (ntfy.sh, HiveMQ MQTT
// over WebSocket, EMQX MQTT over WebSocket) plus an optional same-origin Vite
// dev/LAN relay (`/__cast-signal`) when available.
// Every message is authenticated & encrypted end-to-end with the QR secret key
// (`cast-crypto.ts`), so public relays only ever see opaque ciphertext for ~1s
// before disconnecting once direct P2P WebRTC opens.

import {
  decryptCastPayload,
  deriveCastTopic,
  encryptCastPayload,
  randomBytes,
  toBase64Url,
} from './cast-crypto';

export type CastSignalRole = 'host' | 'guest';

export interface CastSignalEnvelope {
  readonly id: string;
  readonly from: CastSignalRole;
  readonly t: 'hello' | 'offer' | 'answer' | 'ice' | 'bye' | 'error';
  readonly sdp?: string;
  readonly candidate?: RTCIceCandidateInit;
  readonly error?: string;
  readonly errorDetails?: string;
}

export interface CastSignalStatus {
  readonly connectedCount: number;
  readonly relays: readonly string[];
}

export interface CastSignalChannel {
  send(msg: Omit<CastSignalEnvelope, 'id' | 'from'>): void;
  onMessage(listener: (msg: CastSignalEnvelope) => void): () => void;
  onStatus(listener: (status: CastSignalStatus) => void): () => void;
  getStatus(): CastSignalStatus;
  close(): void;
}

interface RelayAdapter {
  readonly name: string;
  send(token: string): void;
  close(): void;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------------------------------------------------------------------------
// Minimal zero-dependency MQTT 3.1.1 over WebSocket client (QoS 0 pub/sub)
// ---------------------------------------------------------------------------

function encodeMqttRemainingLength(len: number): number[] {
  const out: number[] = [];
  let n = len;
  do {
    let digit = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) digit |= 0x80;
    out.push(digit);
  } while (n > 0);
  return out;
}

function encodeMqttUtf8(str: string): Uint8Array {
  const bytes = enc.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(...arrays: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function buildMqttConnect(clientId: string): Uint8Array<ArrayBuffer> {
  const vh = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04,                               // protocol level 4 (3.1.1)
    0x02,                               // clean session
    0x00, 0x3c,                         // keepalive 60s
  ]);
  const payload = encodeMqttUtf8(clientId);
  const rem = encodeMqttRemainingLength(vh.length + payload.length);
  return concatBytes(new Uint8Array([0x10, ...rem]), vh, payload);
}

function buildMqttSubscribe(packetId: number, topic: string): Uint8Array<ArrayBuffer> {
  const vh = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const payload = concatBytes(encodeMqttUtf8(topic), new Uint8Array([0x00]));
  const rem = encodeMqttRemainingLength(vh.length + payload.length);
  return concatBytes(new Uint8Array([0x82, ...rem]), vh, payload);
}

function buildMqttPublish(topic: string, message: string): Uint8Array<ArrayBuffer> {
  const tBytes = encodeMqttUtf8(topic);
  const mBytes = enc.encode(message);
  const rem = encodeMqttRemainingLength(tBytes.length + mBytes.length);
  return concatBytes(new Uint8Array([0x30, ...rem]), tBytes, mBytes);
}

function createMqttWsRelay(
  name: string,
  wsUrl: string,
  topic: string,
  onToken: (token: string) => void,
  onReady: (connected: boolean) => void,
): RelayAdapter {
  let ws: WebSocket | null = null;
  let closed = false;
  let subscribed = false;
  let pingTimer: number | undefined;
  let rxBuf = new Uint8Array(0);
  const pendingSend: string[] = [];

  const sendRawPublish = (token: string): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(buildMqttPublish(topic, token));
    } catch { /* ignore */ }
  };

  const handlePackets = (): void => {
    while (rxBuf.length >= 2) {
      const header = rxBuf[0];
      let mult = 1;
      let remLen = 0;
      let idx = 1;
      let complete = false;
      while (idx < rxBuf.length && idx <= 4) {
        const b = rxBuf[idx++];
        remLen += (b & 0x7f) * mult;
        if ((b & 0x80) === 0) {
          complete = true;
          break;
        }
        mult *= 128;
      }
      if (!complete || rxBuf.length < idx + remLen) break;
      const body = rxBuf.subarray(idx, idx + remLen);
      rxBuf = rxBuf.subarray(idx + remLen);

      const type = header >> 4;
      if (type === 2) {
        // CONNACK -> subscribe to room topic
        if (body.length >= 2 && body[1] === 0 && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(buildMqttSubscribe(1, topic));
        }
      } else if (type === 9) {
        // SUBACK -> ready!
        if (!subscribed) {
          subscribed = true;
          onReady(true);
          for (const t of pendingSend.splice(0)) sendRawPublish(t);
        }
      } else if (type === 3) {
        // PUBLISH
        if (body.length < 2) continue;
        const topicLen = (body[0] << 8) | body[1];
        const qos = (header >> 1) & 3;
        const payloadOff = 2 + topicLen + (qos > 0 ? 2 : 0);
        if (payloadOff <= body.length) {
          const text = dec.decode(body.subarray(payloadOff));
          onToken(text);
        }
      }
    }
  };

  try {
    ws = new WebSocket(wsUrl, 'mqtt');
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', () => {
      if (closed || !ws) return;
      const clientId = `gc-${toBase64Url(randomBytes(6))}`;
      ws.send(buildMqttConnect(clientId));
      pingTimer = window.setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(new Uint8Array([0xc0, 0x00])); } catch { /* ignore */ }
        }
      }, 25_000);
    });
    ws.addEventListener('message', (ev) => {
      if (closed) return;
      const chunk = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
      if (!chunk || chunk.length === 0) return;
      rxBuf = concatBytes(rxBuf, chunk);
      handlePackets();
    });
    ws.addEventListener('close', () => {
      if (pingTimer !== undefined) { clearInterval(pingTimer); pingTimer = undefined; }
      if (subscribed) {
        subscribed = false;
        onReady(false);
      }
    });
    ws.addEventListener('error', () => { /* handled on close */ });
  } catch { /* ignore */ }

  return {
    name,
    send(token: string) {
      if (closed) return;
      if (subscribed) sendRawPublish(token);
      else if (pendingSend.length < 24) pendingSend.push(token);
    },
    close() {
      closed = true;
      if (pingTimer !== undefined) { clearInterval(pingTimer); pingTimer = undefined; }
      if (ws) {
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// ntfy.sh relay (WebSocket subscribe + CORS HTTPS POST, buffers 60s)
// ---------------------------------------------------------------------------

function createNtfyRelay(
  topic: string,
  onToken: (token: string) => void,
  onReady: (connected: boolean) => void,
): RelayAdapter {
  let ws: WebSocket | null = null;
  let closed = false;
  let open = false;
  const postUrl = `https://ntfy.sh/${encodeURIComponent(topic)}`;

  try {
    ws = new WebSocket(`wss://ntfy.sh/${encodeURIComponent(topic)}/ws?since=60s`);
    ws.addEventListener('open', () => {
      if (closed) return;
      open = true;
      onReady(true);
    });
    ws.addEventListener('message', (ev) => {
      if (closed || typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as { event?: string; message?: string };
        if (msg.event === 'message' && typeof msg.message === 'string') {
          onToken(msg.message);
        }
      } catch { /* ignore */ }
    });
    ws.addEventListener('close', () => {
      if (open) {
        open = false;
        onReady(false);
      }
    });
    ws.addEventListener('error', () => { /* handled on close */ });
  } catch { /* ignore */ }

  return {
    name: 'ntfy',
    send(token: string) {
      if (closed) return;
      void fetch(postUrl, {
        method: 'POST',
        body: token,
        mode: 'cors',
      }).catch(() => { /* fallback relays cover delivery */ });
    },
    close() {
      closed = true;
      if (ws) {
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Optional same-origin Vite dev/LAN relay (`/__cast-signal`, silent on static hosts)
// ---------------------------------------------------------------------------

function createLocalOriginRelay(
  topic: string,
  onToken: (token: string) => void,
  onReady: (connected: boolean) => void,
  explicitOrigin?: string | null,
): RelayAdapter | null {
  let wsUrl: string | null = null;
  if (explicitOrigin) {
    try {
      const u = new URL(explicitOrigin);
      const isLocalLike = u.hostname === 'localhost'
        || u.hostname === '127.0.0.1'
        || u.hostname === '::1'
        || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\.|\.local$|\.ts\.net$/i.test(u.hostname);
      if (isLocalLike) {
        const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
        wsUrl = `${proto}//${u.host}/__cast-signal?room=${encodeURIComponent(topic)}`;
      }
    } catch { /* ignore */ }
  } else if (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:')) {
    const host = location.hostname;
    const isLocalLike = host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\.|\.local$|\.ts\.net$/i.test(host);
    if (isLocalLike) {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${proto}//${location.host}/__cast-signal?room=${encodeURIComponent(topic)}`;
    }
  }
  if (!wsUrl) return null;

  let ws: WebSocket | null = null;
  let closed = false;
  let open = false;
  const pendingSend: string[] = [];

  try {
    ws = new WebSocket(wsUrl);
    ws.addEventListener('open', () => {
      if (closed || !ws) return;
      open = true;
      onReady(true);
      for (const t of pendingSend.splice(0)) {
        try { ws.send(t); } catch { /* ignore */ }
      }
    });
    ws.addEventListener('message', (ev) => {
      if (closed || typeof ev.data !== 'string') return;
      onToken(ev.data);
    });
    ws.addEventListener('close', () => {
      if (open) {
        open = false;
        onReady(false);
      }
    });
    ws.addEventListener('error', () => { /* silent on static servers */ });
  } catch {
    return null;
  }

  return {
    name: 'local',
    send(token: string) {
      if (closed) return;
      if (open && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(token); } catch { /* ignore */ }
      } else if (pendingSend.length < 24) {
        pendingSend.push(token);
      }
    },
    close() {
      closed = true;
      if (ws) {
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Multi-relay encrypted signaling channel
// ---------------------------------------------------------------------------

export function openCastSignalChannel(
  roomId: string,
  secretKey: string,
  role: CastSignalRole,
  opts?: { readonly localOrigin?: string | null },
): CastSignalChannel {
  const topic = deriveCastTopic(roomId);
  const mqttTopic = `ghost-cube/cast/v1/${topic}`;
  const seenIds = new Set<string>();
  const connectedRelays = new Set<string>();
  const messageListeners = new Set<(msg: CastSignalEnvelope) => void>();
  const statusListeners = new Set<(status: CastSignalStatus) => void>();
  const recentOutgoing: string[] = [];
  let closed = false;

  const getStatus = (): CastSignalStatus => ({
    connectedCount: connectedRelays.size,
    relays: [...connectedRelays],
  });

  const emitStatus = (): void => {
    const st = getStatus();
    for (const fn of statusListeners) {
      try { fn(st); } catch { /* ignore */ }
    }
  };

  const onToken = (token: string): void => {
    if (closed) return;
    const plain = decryptCastPayload(secretKey, token.trim());
    if (!plain) return;
    let env: CastSignalEnvelope;
    try {
      env = JSON.parse(plain) as CastSignalEnvelope;
    } catch {
      return;
    }
    if (!env || typeof env.id !== 'string' || typeof env.t !== 'string') return;
    if (env.from === role) return;
    if (seenIds.has(env.id)) return;
    seenIds.add(env.id);
    if (seenIds.size > 256) {
      const first = seenIds.values().next().value;
      if (first) seenIds.delete(first);
    }
    for (const fn of messageListeners) {
      try { fn(env); } catch { /* ignore */ }
    }
  };

  const adapters: RelayAdapter[] = [];
  const register = (adapter: RelayAdapter | null): void => {
    if (adapter) adapters.push(adapter);
  };

  const makeReadyHandler = (name: string, getAdapter: () => RelayAdapter | null) => (ready: boolean): void => {
    if (closed) return;
    if (ready) {
      connectedRelays.add(name);
      // Replay the latest few encrypted handshake messages onto newly-connected relays
      // so peers that opened on different relays still meet instantaneously.
      const a = getAdapter();
      if (a) {
        for (const token of recentOutgoing) a.send(token);
      }
    } else {
      connectedRelays.delete(name);
    }
    emitStatus();
  };

  let localAdapter: RelayAdapter | null = null;
  localAdapter = createLocalOriginRelay(
    topic,
    onToken,
    makeReadyHandler('local', () => localAdapter),
    opts?.localOrigin,
  );
  register(localAdapter);

  let ntfyAdapter: RelayAdapter | null = null;
  ntfyAdapter = createNtfyRelay(topic, onToken, makeReadyHandler('ntfy', () => ntfyAdapter));
  register(ntfyAdapter);

  let hiveAdapter: RelayAdapter | null = null;
  hiveAdapter = createMqttWsRelay(
    'hivemq',
    'wss://broker.hivemq.com:8884/mqtt',
    mqttTopic,
    onToken,
    makeReadyHandler('hivemq', () => hiveAdapter),
  );
  register(hiveAdapter);

  let emqxAdapter: RelayAdapter | null = null;
  emqxAdapter = createMqttWsRelay(
    'emqx',
    'wss://broker.emqx.io:8084/mqtt',
    mqttTopic,
    onToken,
    makeReadyHandler('emqx', () => emqxAdapter),
  );
  register(emqxAdapter);

  return {
    send(msg) {
      if (closed) return;
      const env: CastSignalEnvelope = {
        ...msg,
        id: toBase64Url(randomBytes(6)),
        from: role,
      };
      const token = encryptCastPayload(secretKey, JSON.stringify(env));
      // Keep last 10 handshake envelopes so late-connecting relays deliver them too
      if (msg.t !== 'bye') {
        recentOutgoing.push(token);
        if (recentOutgoing.length > 10) recentOutgoing.shift();
      }
      for (const a of adapters) a.send(token);
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => { messageListeners.delete(listener); };
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    getStatus,
    close() {
      if (closed) return;
      closed = true;
      for (const a of adapters) a.close();
      adapters.length = 0;
      connectedRelays.clear();
      messageListeners.clear();
      statusListeners.clear();
    },
  };
}
