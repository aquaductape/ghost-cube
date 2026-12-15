// Zero-dependency authenticated encryption & URL helpers for 1-way QR WebRTC cast.
// Uses pure-JS RFC 8439 ChaCha20 + HMAC-SHA256 (Encrypt-then-MAC) instead of
// `crypto.subtle` so signaling stays end-to-end encrypted on BOTH HTTPS static
// hosts AND plain HTTP LAN origins (e.g. `http://192.168.x.x:5173`) where
// `SubtleCrypto` is unavailable on Mobile Chrome.

const CAST_HASH_RE = /(?:^|[#&])cast=([A-Za-z0-9_-]{8,32})\.([A-Za-z0-9_-]{16,44})(?:&|$)/;

export interface CastRoomCreds {
  readonly roomId: string;
  readonly key: string;
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str: string): Uint8Array | null {
  try {
    const pad = (4 - (str.length % 4)) % 4;
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  crypto.getRandomValues(out);
  return out;
}

export function generateCastRoom(): CastRoomCreds {
  return {
    roomId: toBase64Url(randomBytes(12)), // 16 chars (96 bits)
    key: toBase64Url(randomBytes(16)),    // 22 chars (128 bits)
  };
}

export function parseCastHash(hash: string): CastRoomCreds | null {
  const m = CAST_HASH_RE.exec(hash || '');
  if (!m) return null;
  const keyBytes = fromBase64Url(m[2]);
  if (!keyBytes || keyBytes.length < 16) return null;
  return { roomId: m[1], key: m[2] };
}

export function buildCastUrl(originAndPath: string, creds: CastRoomCreds): string {
  const clean = originAndPath.split('#')[0].split('?')[0];
  return `${clean}#cast=${creds.roomId}.${creds.key}`;
}

export function stripCastFromUrl(href: string): string {
  try {
    const u = new URL(href);
    if (!u.hash) return href;
    const raw = u.hash.slice(1);
    const parts = raw.split('&').filter((p) => !p.startsWith('cast='));
    u.hash = parts.length ? `#${parts.join('&')}` : '';
    return u.toString();
  } catch {
    return href;
  }
}

// ---------------------------------------------------------------------------
// Pure-JS SHA-256 & HMAC-SHA256
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256(msg: Uint8Array): Uint8Array {
  const len = msg.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const totalLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(msg);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0, false); ov.setUint32(4, h1, false); ov.setUint32(8, h2, false); ov.setUint32(12, h3, false);
  ov.setUint32(16, h4, false); ov.setUint32(20, h5, false); ov.setUint32(24, h6, false); ov.setUint32(28, h7, false);
  return out;
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockKey = new Uint8Array(64);
  if (key.length > 64) blockKey.set(sha256(key));
  else blockKey.set(key);

  const ipad = new Uint8Array(64 + data.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    ipad[i] = blockKey[i] ^ 0x36;
    opad[i] = blockKey[i] ^ 0x5c;
  }
  ipad.set(data, 64);
  opad.set(sha256(ipad), 64);
  return sha256(opad);
}

// ---------------------------------------------------------------------------
// RFC 8439 ChaCha20 Stream Cipher
// ---------------------------------------------------------------------------

function rotl(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function chacha20Xor(key32: Uint8Array, nonce12: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length);
  const kv = new DataView(key32.buffer, key32.byteOffset, 32);
  const nv = new DataView(nonce12.buffer, nonce12.byteOffset, 12);
  const state = new Uint32Array(16);
  const work = new Uint32Array(16);
  const block = new Uint8Array(64);
  const bv = new DataView(block.buffer);

  state[0] = 0x61707865; state[1] = 0x3320646e; state[2] = 0x79622d32; state[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) state[4 + i] = kv.getUint32(i * 4, true);
  state[13] = nv.getUint32(0, true);
  state[14] = nv.getUint32(4, true);
  state[15] = nv.getUint32(8, true);

  const qr = (a: number, b: number, c: number, d: number): void => {
    work[a] = (work[a] + work[b]) >>> 0; work[d] = rotl(work[d] ^ work[a], 16);
    work[c] = (work[c] + work[d]) >>> 0; work[b] = rotl(work[b] ^ work[c], 12);
    work[a] = (work[a] + work[b]) >>> 0; work[d] = rotl(work[d] ^ work[a], 8);
    work[c] = (work[c] + work[d]) >>> 0; work[b] = rotl(work[b] ^ work[c], 7);
  };

  let counter = 1;
  for (let off = 0; off < input.length; off += 64) {
    state[12] = counter >>> 0;
    counter++;
    work.set(state);
    for (let r = 0; r < 10; r++) {
      qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
      qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
    }
    for (let i = 0; i < 16; i++) bv.setUint32(i * 4, (work[i] + state[i]) >>> 0, true);
    const n = Math.min(64, input.length - off);
    for (let i = 0; i < n; i++) out[off + i] = input[off + i] ^ block[i];
  }
  return out;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function deriveCastTopic(roomId: string): string {
  const hash = sha256(enc.encode(`ghost-cube-cast-v1:${roomId}`));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += hash[i].toString(16).padStart(2, '0');
  return `gc-cast-${hex}`;
}

function deriveSubkeys(secretKey: Uint8Array): { encKey: Uint8Array; macKey: Uint8Array } {
  return {
    encKey: hmacSha256(secretKey, enc.encode('gc-enc-v1')),
    macKey: hmacSha256(secretKey, enc.encode('gc-mac-v1')),
  };
}

export function encryptCastPayload(secretKeyStr: string, plaintext: string): string {
  const rawKey = fromBase64Url(secretKeyStr);
  if (!rawKey) throw new Error('Invalid cast key');
  const { encKey, macKey } = deriveSubkeys(rawKey);
  const nonce = randomBytes(12);
  const cipher = chacha20Xor(encKey, nonce, enc.encode(plaintext));
  const body = new Uint8Array(12 + cipher.length);
  body.set(nonce, 0);
  body.set(cipher, 12);
  const mac = hmacSha256(macKey, body).subarray(0, 16);
  const packet = new Uint8Array(16 + body.length);
  packet.set(mac, 0);
  packet.set(body, 16);
  return `g1.${toBase64Url(packet)}`;
}

export function decryptCastPayload(secretKeyStr: string, token: string): string | null {
  if (!token || !token.startsWith('g1.')) return null;
  const rawKey = fromBase64Url(secretKeyStr);
  const packet = fromBase64Url(token.slice(3));
  if (!rawKey || !packet || packet.length < 28) return null;
  const { encKey, macKey } = deriveSubkeys(rawKey);
  const gotMac = packet.subarray(0, 16);
  const body = packet.subarray(16);
  const expected = hmacSha256(macKey, body);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= gotMac[i] ^ expected[i];
  if (diff !== 0) return null;
  const nonce = body.subarray(0, 12);
  const cipher = body.subarray(12);
  try {
    return dec.decode(chacha20Xor(encKey, nonce, cipher));
  } catch {
    return null;
  }
}
