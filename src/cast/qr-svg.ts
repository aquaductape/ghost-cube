// Zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level M,
// Versions 1–10: up to 213 UTF-8 bytes). Produces a single crisp SVG `<path>`
// with standard 4-module quiet zone for instant mobile camera scanning.

// [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] for Versions 1..10 at ECC-M
const VERSION_M: readonly (readonly [number, number, number, number, number])[] = [
  [10, 1, 16, 0, 0], // V1  21x21 (16 data)
  [16, 1, 28, 0, 0], // V2  25x25 (28 data)
  [26, 1, 44, 0, 0], // V3  29x29 (44 data)
  [18, 2, 32, 0, 0], // V4  33x33 (64 data)
  [24, 2, 43, 0, 0], // V5  37x37 (86 data)
  [16, 4, 27, 0, 0], // V6  41x41 (108 data)
  [18, 4, 31, 0, 0], // V7  45x45 (124 data)
  [22, 2, 38, 2, 39], // V8  49x49 (154 data)
  [22, 3, 36, 2, 37], // V9  53x53 (182 data)
  [26, 4, 43, 1, 44], // V10 57x57 (216 data)
];

const ALIGN_CENTERS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function bchFormatBits(mask: number): number {
  // ECC Level M = 00
  const data = mask & 7;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    default: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
  }
}

function encodeCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_M[version - 1];
  const totalData = g1Blocks * g1Data + g2Blocks * g2Data;
  const lenBits = version >= 10 ? 16 : 8;

  const bits: number[] = [];
  const pushBits = (val: number, n: number): void => {
    for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, lenBits);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  const capBits = totalData * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(totalData);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
    data[i] = b;
  }
  for (let i = byteCount; i < totalData; i++) {
    data[i] = (i - byteCount) % 2 === 0 ? 0xec : 0x11;
  }

  const blocks: Uint8Array[] = [];
  const ecs: Uint8Array[] = [];
  let off = 0;
  for (let b = 0; b < g1Blocks; b++) {
    const blk = data.subarray(off, off + g1Data);
    blocks.push(blk);
    ecs.push(rsRemainder(blk, ecPerBlock));
    off += g1Data;
  }
  for (let b = 0; b < g2Blocks; b++) {
    const blk = data.subarray(off, off + g2Data);
    blocks.push(blk);
    ecs.push(rsRemainder(blk, ecPerBlock));
    off += g2Data;
  }

  const maxDataLen = Math.max(g1Data, g2Data);
  const out = new Uint8Array(totalData + (g1Blocks + g2Blocks) * ecPerBlock);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of blocks) {
      if (i < blk.length) out[pos++] = blk[i];
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecs) out[pos++] = ec[i];
  }
  return out;
}

function buildMatrix(version: number, codewords: Uint8Array): { size: number; modules: Uint8Array } {
  const size = version * 4 + 17;
  const isFunc = new Uint8Array(size * size);
  const base = new Uint8Array(size * size);
  const setFunc = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    isFunc[r * size + c] = 1;
    base[r * size + c] = dark ? 1 : 0;
  };

  // Finder patterns + 1-module white separators
  const drawFinder = (cr: number, cc: number): void => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFunc(cr + dr, cc + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = (i & 1) === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Alignment patterns
  const centers = ALIGN_CENTERS[version - 1];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cr = centers[i];
      const cc = centers[j];
      const onFinder =
        (i === 0 && j === 0)
        || (i === 0 && j === centers.length - 1)
        || (i === centers.length - 1 && j === 0);
      if (onFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, false);
  for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, false);
  setFunc(size - 8, 8, true);

  // Version info (V7+)
  if (version >= 7) {
    const vBits = bchVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in standard 2-column upward/downward zigzag
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = (((right + 1) & 2) === 0);
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r * size + c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        base[r * size + c] = dark ? 1 : 0;
      }
    }
  }

  const applyFormat = (mat: Uint8Array, mask: number): void => {
    const bits = bchFormatBits(mask);
    for (let i = 0; i <= 5; i++) mat[i * size + 8] = (bits >>> i) & 1;
    mat[7 * size + 8] = (bits >>> 6) & 1;
    mat[8 * size + 8] = (bits >>> 7) & 1;
    mat[8 * size + 7] = (bits >>> 8) & 1;
    for (let i = 9; i < 15; i++) mat[8 * size + (14 - i)] = (bits >>> i) & 1;
    for (let i = 0; i < 8; i++) mat[8 * size + (size - 1 - i)] = (bits >>> i) & 1;
    for (let i = 8; i < 15; i++) mat[(size - 15 + i) * size + 8] = (bits >>> i) & 1;
    mat[(size - 8) * size + 8] = 1;
  };

  const penalty = (mat: Uint8Array): number => {
    let score = 0;
    // Rule 1: 5+ adjacent same-color modules in rows/cols
    for (let r = 0; r < size; r++) {
      let runColor = mat[r * size];
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        const v = mat[r * size + c];
        if (v === runColor) runLen++;
        else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = v;
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (let c = 0; c < size; c++) {
      let runColor = mat[c];
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        const v = mat[r * size + c];
        if (v === runColor) runLen++;
        else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = v;
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    // Rule 2: 2x2 blocks of same color
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mat[r * size + c];
        if (v === mat[r * size + c + 1] && v === mat[(r + 1) * size + c] && v === mat[(r + 1) * size + c + 1]) {
          score += 3;
        }
      }
    }
    // Rule 4: dark/light balance
    let darkCount = 0;
    for (let i = 0; i < mat.length; i++) darkCount += mat[i];
    const k = Math.floor(Math.abs(darkCount * 20 - mat.length * 10) / mat.length);
    score += k * 10;
    return score;
  };

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMat = new Uint8Array(base.length);

  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(base);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c;
        if (!isFunc[idx] && maskPredicate(mask, r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    applyFormat(candidate, mask);
    const sc = penalty(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestMat = candidate;
    }
  }
  void bestMask;
  return { size, modules: bestMat };
}

export interface QrSvgData {
  /** Total SVG viewBox side length including 4-module quiet zone on every side. */
  readonly viewSize: number;
  /** Compact SVG path drawing all dark QR modules. */
  readonly path: string;
}

export function encodeQrSvg(text: string): QrSvgData {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v <= VERSION_M.length; v++) {
    const [, g1B, g1D, g2B, g2D] = VERSION_M[v - 1];
    const capBytes = g1B * g1D + g2B * g2D;
    const overheadBits = 4 + (v >= 10 ? 16 : 8);
    if (bytes.length * 8 + overheadBits <= capBytes * 8) {
      version = v;
      break;
    }
  }
  if (!version) throw new Error('QR payload too long');

  const codewords = encodeCodewords(bytes, version);
  const { size, modules } = buildMatrix(version, codewords);
  const quiet = 4;
  const parts: string[] = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!modules[r * size + c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && modules[r * size + c]) c++;
      const w = c - start;
      parts.push(`M${start + quiet} ${r + quiet}h${w}v1h-${w}z`);
    }
  }
  return {
    viewSize: size + quiet * 2,
    path: parts.join(''),
  };
}
