// Shareable URL & native deflate-raw compression helpers for Ghost Cube themes,
// CSS/SVG patterns, and HTML stickers.
//
// - Short solid/CSS codes keep the classic `?color=<code>` format.
// - HTML stickers and large payloads (> 1200 chars) compress segments via native
//   `CompressionStream('deflate-raw')` (`~!<b64url>`) and travel in the URL hash
//   fragment (`#color=...`) so servers never reject them with HTTP 414 / 431.

import { decodeCustomTheme, decodeCustomThemeParts, encodeCustomTheme } from '../renderer';
import type { CustomTheme } from '../renderer';
import { isHtmlMarkup } from './css-svg-loader';
import { isShaderMarkup } from './shader-sticker';

const COMPRESS_THRESHOLD_BYTES = 160;
const HASH_URL_LENGTH_THRESHOLD = 1200;
const MAX_DECOMPRESSED_BYTES = 512 * 1024;

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  // Chunk to keep string concatenation fast for multi-KB stickers.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(encoded: string): Uint8Array | null {
  try {
    const pad = encoded.length % 4 === 0 ? '' : '='.repeat(4 - (encoded.length % 4));
    const bin = atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function encodeSegmentCompressed(text: string): Promise<string> {
  const rawBytes = new TextEncoder().encode(text);
  const rawEncoded = bytesToBase64Url(rawBytes);
  if (rawBytes.byteLength < COMPRESS_THRESHOLD_BYTES || typeof CompressionStream !== 'function') {
    return rawEncoded;
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const writing = writer.write(rawBytes).then(() => writer.close());
    const [compressed] = await Promise.all([
      readStreamCapped(cs.readable, MAX_DECOMPRESSED_BYTES),
      writing,
    ]);
    if (!compressed) return rawEncoded;
    const zippedEncoded = `!${bytesToBase64Url(compressed)}`;
    return zippedEncoded.length < rawEncoded.length ? zippedEncoded : rawEncoded;
  } catch {
    return rawEncoded;
  }
}

async function decodeSegment(segment: string): Promise<string | null> {
  if (!segment) return null;
  if (!segment.startsWith('!')) {
    const raw = base64UrlToBytes(segment);
    return raw ? new TextDecoder().decode(raw) : null;
  }
  if (typeof DecompressionStream !== 'function') return null;
  const compressed = base64UrlToBytes(segment.slice(1));
  if (!compressed || compressed.byteLength === 0) return null;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    // Copy into an explicit ArrayBuffer-backed view for strict BufferSource typing.
    const input = new Uint8Array(compressed.byteLength);
    input.set(compressed);
    const writing = writer.write(input).then(() => writer.close()).catch(() => {});
    const [decompressed] = await Promise.all([
      readStreamCapped(ds.readable, MAX_DECOMPRESSED_BYTES),
      writing,
    ]);
    if (!decompressed) return null;
    return new TextDecoder().decode(decompressed);
  } catch {
    return null;
  }
}

const COMPRESSED_THEME_RE = /^[0-9a-f]{6}(?:[0-9a-f]{2})?-[0-9a-f]{6}[^~]*~(?:!|[^~]*~!)/i;

export function isCompressedThemeCode(code: string): boolean {
  return COMPRESSED_THEME_RE.test(code.trim());
}

/**
 * Encode a `CustomTheme` into a compact share code, compressing larger CSS/SVG/HTML
 * payloads with native `deflate-raw` (`~!<b64url>`) when it saves bytes.
 */
export async function encodeShareableTheme(custom: CustomTheme): Promise<string> {
  const syncCode = encodeCustomTheme(custom);
  const sCss = custom.stickerCss?.trim() || '';
  const pCss = custom.plasticCss?.trim() || '';
  if (!sCss && !pCss) return syncCode;
  if (sCss.length < COMPRESS_THRESHOLD_BYTES && pCss.length < COMPRESS_THRESHOLD_BYTES) {
    return syncCode;
  }
  const basePart = syncCode.split('~')[0];
  if (pCss) {
    const [sSeg, pSeg] = await Promise.all([
      sCss ? encodeSegmentCompressed(sCss) : Promise.resolve(''),
      encodeSegmentCompressed(pCss),
    ]);
    return `${basePart}~${sSeg}~${pSeg}`;
  }
  const sSeg = await encodeSegmentCompressed(sCss);
  return `${basePart}~${sSeg}`;
}

/** Decode either a classic uncompressed share code or a `deflate-raw` compressed share code. */
export async function decodeShareableTheme(code: string): Promise<CustomTheme | null> {
  const trimmed = code.trim();
  if (!trimmed) return null;
  if (!isCompressedThemeCode(trimmed)) return decodeCustomTheme(trimmed);

  const parts = trimmed.split('~');
  if (parts.length > 3) return null;
  const basePart = parts[0];

  let stickerCss: string | null = null;
  let plasticCss: string | null = null;
  if (parts.length === 2) {
    if (!parts[1]) return null;
    stickerCss = await decodeSegment(parts[1]);
    if (!stickerCss) return null;
  } else if (parts.length === 3) {
    if (parts[1]) {
      stickerCss = await decodeSegment(parts[1]);
      if (!stickerCss) return null;
    }
    if (!parts[2]) return null;
    plasticCss = await decodeSegment(parts[2]);
    if (!plasticCss) return null;
  }
  return decodeCustomThemeParts(basePart, stickerCss, plasticCss);
}

function formatShareUrl(
  code: string,
  size: string,
  useHash: boolean,
  baseHref: string = location.href,
): string {
  const url = new URL(baseHref);
  url.search = '';
  url.hash = '';
  if (size && size !== '3x3') url.searchParams.set('size', size);
  if (useHash) {
    url.hash = `color=${code}`;
  } else {
    url.searchParams.set('color', code);
  }
  return url.toString();
}

function shouldUseHashForTheme(custom: CustomTheme, code: string): boolean {
  const sCss = custom.stickerCss?.trim() ?? '';
  return Boolean((sCss && (isHtmlMarkup(sCss) || isShaderMarkup(sCss))) || code.length > HASH_URL_LENGTH_THRESHOLD);
}

/** Build a shareable URL synchronously (uses `#color=` hash for HTML or large payloads). */
export function buildThemeShareUrlSync(
  custom: CustomTheme,
  size = '3x3',
  baseHref: string = location.href,
): string {
  const code = encodeCustomTheme(custom);
  return formatShareUrl(code, size, shouldUseHashForTheme(custom, code), baseHref);
}

/** Build a compressed shareable URL asynchronously (uses `#color=` hash for HTML or large payloads). */
export async function buildThemeShareUrl(
  custom: CustomTheme,
  size = '3x3',
  baseHref: string = location.href,
): Promise<{ url: string; code: string }> {
  const code = await encodeShareableTheme(custom);
  const url = formatShareUrl(code, size, shouldUseHashForTheme(custom, code), baseHref);
  return { url, code };
}

/** Extract the raw `color` share code from `?color=` or `#color=` on a `Location` or `URL`. */
export function readSharedThemeParam(loc: Pick<Location, 'search' | 'hash'> = location): string | null {
  const fromSearch = new URLSearchParams(loc.search).get('color');
  if (fromSearch) return fromSearch;
  const rawHash = loc.hash.replace(/^#/, '');
  if (!rawHash) return null;
  const fromHash = new URLSearchParams(rawHash).get('color');
  return fromHash || null;
}

/** Extract the raw `color` share code from a full URL, hash fragment, query string, or bare code. */
export function extractSharedThemeParam(codeOrUrl: string): string | null {
  const trimmed = codeOrUrl.trim();
  if (!trimmed) return null;
  if (!/[?&#=]/.test(trimmed) && !/^https?:/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const param = readSharedThemeParam(parsed);
    if (param) return param;
  } catch { /* fall through to regex */ }
  const m = /(?:^|[?&#])color=([^&#]+)/i.exec(trimmed);
  if (m) {
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }
  return trimmed;
}

/** Remove `color` from both query string and hash fragment while keeping other params intact. */
export function stripSharedColorFromUrl(href: string = location.href): string {
  const url = new URL(href);
  url.searchParams.delete('color');
  const rawHash = url.hash.replace(/^#/, '');
  if (rawHash) {
    const hashParams = new URLSearchParams(rawHash);
    if (hashParams.has('color')) {
      hashParams.delete('color');
      const nextHash = hashParams.toString();
      url.hash = nextHash ? `#${nextHash}` : '';
    }
  }
  return url.toString();
}
