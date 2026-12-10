/**
 * Pure local TypeScript ISO/IEC 18004 QR Code matrix & SVG generator.
 *
 * - Supports Versions 1..40 in Byte mode (UTF-8) across ECC levels L / M / Q / H.
 * - Zero external packages and zero outbound network calls.
 * - Evaluates all 8 ISO/IEC 18004 data masks against the 4-rule penalty score
 *   to guarantee crisp, fast scanning on mobile WeChat and standard cameras.
 */

export type QrEccLevel = 'L' | 'M' | 'Q' | 'H';

export interface QrEncodeOptions {
  /** Error correction level (defaults to `'M'`, automatically stepping down to `'L'` only if needed). */
  eccLevel?: QrEccLevel;
  /** Optional minimum QR version (`1..40`). */
  minVersion?: number;
  /** Optional maximum QR version (`1..40`, default `40`). */
  maxVersion?: number;
  /** Optional forced mask pattern (`0..7`); defaults to automatic minimum-penalty selection. */
  maskPattern?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
}

export interface QrSvgOptions extends QrEncodeOptions {
  /** Quiet-zone margin in modules around the QR matrix (ISO/IEC 18004 recommends >= 4; default `4`). */
  margin?: number;
  /** Pixel width/height attribute on `<svg>` (default `256`). */
  pixelSize?: number;
  /** Dark module fill color (default `'#111827'`). */
  darkColor?: string;
  /** Light background color (default `'#ffffff'`). */
  lightColor?: string;
  /** Accessible `<svg aria-label="...">` title. */
  ariaLabel?: string;
}

export interface QrMatrixResult {
  version: number;
  size: number;
  eccLevel: QrEccLevel;
  maskPattern: number;
  modules: boolean[][];
  isFunction: boolean[][];
}

const FORMAT_ECC_BITS: Readonly<Record<QrEccLevel, number>> = {
  L: 0b01,
  M: 0b00,
  Q: 0b11,
  H: 0b10,
};

const EC_CODEWORDS_PER_BLOCK: Readonly<Record<QrEccLevel, readonly number[]>> = {
  L: [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30,
    30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  M: [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
  Q: [
    -1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30,
    30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  H: [
    -1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
};

const NUM_ERROR_CORRECTION_BLOCKS: Readonly<Record<QrEccLevel, readonly number[]>> = {
  L: [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13,
    14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
  ],
  M: [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23,
    25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
  Q: [
    -1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29,
    34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68,
  ],
  H: [
    -1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35,
    37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81,
  ],
};

export function getVersionDimension(version: number): number {
  return version * 4 + 17;
}

export function getAlignmentPatternPositions(version: number): number[] {
  if (version === 1) {
    return [];
  }
  const numAlign = Math.floor(version / 7) + 2;
  const step =
    version === 32 ? 26 : Math.floor((version * 4 + numAlign * 2 + 1) / (numAlign * 2 - 2)) * 2;
  const result: number[] = [6];
  for (let pos = version * 4 + 10; result.length < numAlign; pos -= step) {
    result.splice(1, 0, pos);
  }
  return result;
}

export function getRawDataModuleCount(version: number): number {
  const size = getVersionDimension(version);
  let count = size * size;
  // Three 8x8 finder + separator corners
  count -= 3 * 64;
  // Two timing lines minus finder/separator regions
  count -= 2 * (size - 16);
  // Format info (30 modules) + 1 dark module
  count -= 31;

  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    // (numAlign^2 - 3) 5x5 alignment patterns
    count -= (numAlign * numAlign - 3) * 25;
    // Overlap between interior alignment patterns on row 6 / col 6 and timing lines
    count += 2 * (numAlign - 2) * 5;
  }

  if (version >= 7) {
    // Two 3x6 version info blocks
    count -= 36;
  }

  return count;
}

export function getTotalCodewords(version: number): number {
  return Math.floor(getRawDataModuleCount(version) / 8);
}

export function getDataCodewordCapacity(version: number, eccLevel: QrEccLevel): number {
  const total = getTotalCodewords(version);
  const ecPerBlock = EC_CODEWORDS_PER_BLOCK[eccLevel][version] ?? 0;
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[eccLevel][version] ?? 0;
  return total - ecPerBlock * numBlocks;
}

export function getByteCharCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly: Uint8Array<ArrayBufferLike> = new Uint8Array([1]);
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j += 1) {
      const coeff = poly[j] ?? 0;
      next[j] = (next[j] ?? 0) ^ coeff;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(coeff, root);
    }
    poly = next;
    root = gfMul(root, 0x02);
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, generator: Uint8Array): Uint8Array {
  const degree = generator.length - 1;
  const rem = new Uint8Array(degree);
  for (let i = 0; i < data.length; i += 1) {
    const factor = (data[i] ?? 0) ^ (rem[0] ?? 0);
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < degree; j += 1) {
        rem[j] = (rem[j] ?? 0) ^ gfMul(generator[j + 1] ?? 0, factor);
      }
    }
  }
  return rem;
}

class BitBuffer {
  private readonly bits: number[] = [];

  get length(): number {
    return this.bits.length;
  }

  appendBits(val: number, numBits: number): void {
    for (let i = numBits - 1; i >= 0; i -= 1) {
      this.bits.push((val >>> i) & 1);
    }
  }

  toBytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    for (let i = 0; i < this.bits.length; i += 1) {
      const byteIdx = i >>> 3;
      out[byteIdx] = (out[byteIdx] ?? 0) | ((this.bits[i] ?? 0) << (7 - (i & 7)));
    }
    return out;
  }
}

function encodeDataCodewords(
  payloadBytes: Uint8Array,
  version: number,
  eccLevel: QrEccLevel,
): Uint8Array {
  const capacityCodewords = getDataCodewordCapacity(version, eccLevel);
  const capacityBits = capacityCodewords * 8;
  const countBits = getByteCharCountBits(version);

  const buf = new BitBuffer();
  // Byte mode indicator = 0100
  buf.appendBits(0b0100, 4);
  buf.appendBits(payloadBytes.length, countBits);
  for (const byte of payloadBytes) {
    buf.appendBits(byte, 8);
  }

  if (buf.length > capacityBits) {
    throw new RangeError(
      `Payload (${buf.length} bits) exceeds Version ${version}-${eccLevel} capacity (${capacityBits} bits)`,
    );
  }

  // Up to 4-bit zero terminator
  buf.appendBits(0, Math.min(4, capacityBits - buf.length));
  // Zero-pad to byte boundary
  buf.appendBits(0, (8 - (buf.length % 8)) % 8);

  // Alternating pad bytes 0xEC, 0x11
  let padToggle = 0;
  while (buf.length < capacityBits) {
    buf.appendBits(padToggle % 2 === 0 ? 0xec : 0x11, 8);
    padToggle += 1;
  }

  return buf.toBytes();
}

function addEccAndInterleave(
  dataCodewords: Uint8Array,
  version: number,
  eccLevel: QrEccLevel,
): Uint8Array {
  const totalCodewords = getTotalCodewords(version);
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[eccLevel][version] ?? 1;
  const ecPerBlock = EC_CODEWORDS_PER_BLOCK[eccLevel][version] ?? 0;

  const numLongBlocks = totalCodewords % numBlocks;
  const numShortBlocks = numBlocks - numLongBlocks;
  const shortBlockTotalLen = Math.floor(totalCodewords / numBlocks);
  const shortDataLen = shortBlockTotalLen - ecPerBlock;
  const longDataLen = shortDataLen + 1;

  const rsGenerator = buildRsGenerator(ecPerBlock);
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let b = 0; b < numBlocks; b += 1) {
    const blockLen = b < numShortBlocks ? shortDataLen : longDataLen;
    const blockData = dataCodewords.subarray(offset, offset + blockLen);
    offset += blockLen;
    dataBlocks.push(blockData);
    eccBlocks.push(computeRsRemainder(blockData, rsGenerator));
  }

  if (offset !== dataCodewords.length) {
    throw new Error(
      `Internal QR block split mismatch: consumed ${offset} of ${dataCodewords.length} data codewords`,
    );
  }

  const interleaved = new Uint8Array(totalCodewords);
  let outIdx = 0;

  for (let col = 0; col < longDataLen; col += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      if (col === shortDataLen && b < numShortBlocks) {
        continue;
      }
      interleaved[outIdx] = dataBlocks[b]?.[col] ?? 0;
      outIdx += 1;
    }
  }

  for (let col = 0; col < ecPerBlock; col += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      interleaved[outIdx] = eccBlocks[b]?.[col] ?? 0;
      outIdx += 1;
    }
  }

  return interleaved;
}

function createGrid(size: number): { modules: boolean[][]; isFunction: boolean[][] } {
  const modules: boolean[][] = [];
  const isFunction: boolean[][] = [];
  for (let r = 0; r < size; r += 1) {
    modules.push(new Array<boolean>(size).fill(false));
    isFunction.push(new Array<boolean>(size).fill(false));
  }
  return { modules, isFunction };
}

function setFunctionModule(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  isDark: boolean,
): void {
  const modRow = modules[row];
  const fnRow = isFunction[row];
  if (modRow && fnRow) {
    modRow[col] = isDark;
    fnRow[col] = true;
  }
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  centerRow: number,
  centerCol: number,
): void {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const r = centerRow + dy;
      const c = centerCol + dx;
      if (r >= 0 && r < size && c >= 0 && c < size) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunctionModule(modules, isFunction, r, c, dist !== 2 && dist !== 4);
      }
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number,
): void {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunctionModule(modules, isFunction, centerRow + dy, centerCol + dx, dist !== 1);
    }
  }
}

export function computeFormatBits(eccLevel: QrEccLevel, maskPattern: number): number {
  const data = (FORMAT_ECC_BITS[eccLevel] << 3) | maskPattern;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export function computeVersionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  eccLevel: QrEccLevel,
  maskPattern: number,
): void {
  const bits = computeFormatBits(eccLevel, maskPattern);

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i += 1) {
    setFunctionModule(modules, isFunction, i, 8, ((bits >>> i) & 1) !== 0);
  }
  setFunctionModule(modules, isFunction, 7, 8, ((bits >>> 6) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 8, ((bits >>> 7) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 7, ((bits >>> 8) & 1) !== 0);
  for (let i = 9; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, 8, 14 - i, ((bits >>> i) & 1) !== 0);
  }

  // Copy 2: top-right horizontal & bottom-left vertical + fixed dark module
  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(modules, isFunction, 8, size - 1 - i, ((bits >>> i) & 1) !== 0);
  }
  for (let i = 8; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, size - 15 + i, 8, ((bits >>> i) & 1) !== 0);
  }
  setFunctionModule(modules, isFunction, size - 8, 8, true);
}

function drawVersionBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  version: number,
): void {
  if (version < 7) {
    return;
  }
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const isDark = ((bits >>> i) & 1) !== 0;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunctionModule(modules, isFunction, a, b, isDark);
    setFunctionModule(modules, isFunction, b, a, isDark);
  }
}

function drawAllFunctionPatterns(
  modules: boolean[][],
  isFunction: boolean[][],
  version: number,
  eccLevel: QrEccLevel,
): void {
  const size = getVersionDimension(version);

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    const isDark = i % 2 === 0;
    setFunctionModule(modules, isFunction, 6, i, isDark);
    setFunctionModule(modules, isFunction, i, 6, isDark);
  }

  // Three finder patterns + 1-module white separators (overwriting timing overlap)
  drawFinderPattern(modules, isFunction, size, 3, 3);
  drawFinderPattern(modules, isFunction, size, 3, size - 4);
  drawFinderPattern(modules, isFunction, size, size - 4, 3);

  // Alignment patterns (skipping the 3 finder corners)
  const alignCoords = getAlignmentPatternPositions(version);
  const k = alignCoords.length;
  for (let rIdx = 0; rIdx < k; rIdx += 1) {
    for (let cIdx = 0; cIdx < k; cIdx += 1) {
      const isCorner =
        (rIdx === 0 && cIdx === 0) ||
        (rIdx === 0 && cIdx === k - 1) ||
        (rIdx === k - 1 && cIdx === 0);
      if (!isCorner) {
        drawAlignmentPattern(modules, isFunction, alignCoords[rIdx]!, alignCoords[cIdx]!);
      }
    }
  }

  // Dummy format bits (mask 0) to reserve format & dark module slots before zigzag placement
  drawFormatBits(modules, isFunction, size, eccLevel, 0);
  drawVersionBits(modules, isFunction, size, version);
}

function placeCodewordsZigzag(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  codewords: Uint8Array,
): void {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) {
      rightCol = 5;
    }
    const upward = ((rightCol + 1) & 2) === 0;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const col = rightCol - dx;
        if (!isFunction[row]?.[col]) {
          let isDark = false;
          if (bitIdx < totalBits) {
            const byte = codewords[bitIdx >>> 3] ?? 0;
            isDark = ((byte >>> (7 - (bitIdx & 7))) & 1) !== 0;
            bitIdx += 1;
          }
          const modRow = modules[row];
          if (modRow) {
            modRow[col] = isDark;
          }
        }
      }
    }
  }
}

export function evaluateMaskBit(maskPattern: number, row: number, col: number): boolean {
  switch (maskPattern) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      throw new RangeError(`Invalid QR mask pattern: ${maskPattern}`);
  }
}

function applyDataMask(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  maskPattern: number,
): void {
  for (let r = 0; r < size; r += 1) {
    const modRow = modules[r];
    const fnRow = isFunction[r];
    if (!modRow || !fnRow) continue;
    for (let c = 0; c < size; c += 1) {
      if (!fnRow[c] && evaluateMaskBit(maskPattern, r, c)) {
        modRow[c] = !modRow[c];
      }
    }
  }
}

function countFinderLikePatternsInLine(line: readonly boolean[]): number {
  // Matches 1:1:3:1:1 dark-light-dark-light-dark bordered on either side by >=4 light modules
  const n = line.length;
  let matches = 0;
  for (let i = 0; i <= n - 11; i += 1) {
    // 0000 1011101
    if (
      !line[i] &&
      !line[i + 1] &&
      !line[i + 2] &&
      !line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      line[i + 7] &&
      line[i + 8] &&
      !line[i + 9] &&
      line[i + 10]
    ) {
      matches += 1;
    }
    // 1011101 0000
    if (
      line[i] &&
      !line[i + 1] &&
      line[i + 2] &&
      line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      !line[i + 7] &&
      !line[i + 8] &&
      !line[i + 9] &&
      !line[i + 10]
    ) {
      matches += 1;
    }
  }
  return matches;
}

function computePenaltyScore(modules: boolean[][], size: number): number {
  let penalty = 0;

  // Rule 1: >=5 consecutive same-color modules in rows & columns
  for (let r = 0; r < size; r += 1) {
    let runColor = Boolean(modules[r]?.[0]);
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const color = Boolean(modules[r]?.[c]);
      if (color === runColor) {
        runLen += 1;
        if (runLen === 5) {
          penalty += 3;
        } else if (runLen > 5) {
          penalty += 1;
        }
      } else {
        runColor = color;
        runLen = 1;
      }
    }
  }

  for (let c = 0; c < size; c += 1) {
    let runColor = Boolean(modules[0]?.[c]);
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const color = Boolean(modules[r]?.[c]);
      if (color === runColor) {
        runLen += 1;
        if (runLen === 5) {
          penalty += 3;
        } else if (runLen > 5) {
          penalty += 1;
        }
      } else {
        runColor = color;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = Boolean(modules[r]?.[c]);
      if (
        color === Boolean(modules[r]?.[c + 1]) &&
        color === Boolean(modules[r + 1]?.[c]) &&
        color === Boolean(modules[r + 1]?.[c + 1])
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 + 4-light patterns in rows & columns
  for (let r = 0; r < size; r += 1) {
    penalty += countFinderLikePatternsInLine(modules[r] ?? []) * 40;
  }
  const colLine = new Array<boolean>(size).fill(false);
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) {
      colLine[r] = Boolean(modules[r]?.[c]);
    }
    penalty += countFinderLikePatternsInLine(colLine) * 40;
  }

  // Rule 4: Dark/light module ratio deviation from 50%
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]?.[c]) {
        darkCount += 1;
      }
    }
  }
  const total = size * size;
  const k = Math.ceil((Math.abs(darkCount * 20 - total * 10) + total - 1) / total) - 1;
  penalty += Math.max(0, k) * 10;

  return penalty;
}

function selectVersionAndEcc(
  byteLength: number,
  preferredEcc: QrEccLevel,
  minVersion: number,
  maxVersion: number,
): { version: number; eccLevel: QrEccLevel } {
  const candidates: QrEccLevel[] =
    preferredEcc === 'L' ? ['L'] : [preferredEcc, 'L'];

  for (const ecc of candidates) {
    for (let v = minVersion; v <= maxVersion; v += 1) {
      const usedBits = 4 + getByteCharCountBits(v) + byteLength * 8;
      const capacityBits = getDataCodewordCapacity(v, ecc) * 8;
      if (usedBits <= capacityBits) {
        return { version: v, eccLevel: ecc };
      }
    }
  }

  throw new RangeError(
    `QR Code payload (${byteLength} UTF-8 bytes) exceeds maximum capacity for Versions ${minVersion}..${maxVersion}`,
  );
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 QR Code module matrix.
 */
export function encodeQrMatrix(
  content: string,
  options: QrEncodeOptions = {},
): QrMatrixResult {
  if (typeof content !== 'string' || content.length === 0) {
    throw new Error('QR Code content must be a non-empty string');
  }

  const minVersion = Math.max(1, Math.min(40, options.minVersion ?? 1));
  const maxVersion = Math.max(minVersion, Math.min(40, options.maxVersion ?? 40));
  const preferredEcc = options.eccLevel ?? 'M';
  const payloadBytes = new TextEncoder().encode(content);

  const { version, eccLevel } = selectVersionAndEcc(
    payloadBytes.length,
    preferredEcc,
    minVersion,
    maxVersion,
  );

  const size = getVersionDimension(version);
  const dataCodewords = encodeDataCodewords(payloadBytes, version, eccLevel);
  const fullCodewords = addEccAndInterleave(dataCodewords, version, eccLevel);

  const { modules, isFunction } = createGrid(size);
  drawAllFunctionPatterns(modules, isFunction, version, eccLevel);
  placeCodewordsZigzag(modules, isFunction, size, fullCodewords);

  let chosenMask: number;
  if (options.maskPattern !== undefined) {
    chosenMask = options.maskPattern;
    applyDataMask(modules, isFunction, size, chosenMask);
    drawFormatBits(modules, isFunction, size, eccLevel, chosenMask);
  } else {
    let bestMask = 0;
    let lowestPenalty = Number.POSITIVE_INFINITY;

    for (let mask = 0; mask < 8; mask += 1) {
      applyDataMask(modules, isFunction, size, mask);
      drawFormatBits(modules, isFunction, size, eccLevel, mask);
      const score = computePenaltyScore(modules, size);
      if (score < lowestPenalty) {
        lowestPenalty = score;
        bestMask = mask;
      }
      // Undo mask to test next pattern cleanly
      applyDataMask(modules, isFunction, size, mask);
    }

    chosenMask = bestMask;
    applyDataMask(modules, isFunction, size, chosenMask);
    drawFormatBits(modules, isFunction, size, eccLevel, chosenMask);
  }

  return {
    version,
    size,
    eccLevel,
    maskPattern: chosenMask,
    modules,
    isFunction,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Renders a UTF-8 string into a standalone, crisp ISO/IEC 18004 QR Code `<svg>` markup string.
 */
export function renderQrSvg(content: string, options: QrSvgOptions = {}): string {
  const matrix = encodeQrMatrix(content, options);
  const margin = Math.max(0, Math.floor(options.margin ?? 4));
  const pixelSize = Math.max(64, Math.floor(options.pixelSize ?? 256));
  const darkColor = options.darkColor ?? '#111827';
  const lightColor = options.lightColor ?? '#ffffff';
  const ariaLabel = options.ariaLabel ?? 'QR Code';
  const viewSize = matrix.size + margin * 2;

  const pathCommands: string[] = [];
  for (let r = 0; r < matrix.size; r += 1) {
    const row = matrix.modules[r];
    if (!row) continue;
    let c = 0;
    while (c < matrix.size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      // Merge horizontally adjacent dark modules into single wider rectangles to keep SVG compact
      let runEnd = c + 1;
      while (runEnd < matrix.size && row[runEnd]) {
        runEnd += 1;
      }
      const runWidth = runEnd - c;
      pathCommands.push(`M${c + margin},${r + margin}h${runWidth}v1h-${runWidth}z`);
      c = runEnd;
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${pixelSize}" height="${pixelSize}" role="img" aria-label="${escapeXmlAttr(ariaLabel)}" shape-rendering="crispEdges">`,
    `<rect width="100%" height="100%" fill="${escapeXmlAttr(lightColor)}"/>`,
    `<path d="${pathCommands.join('')}" fill="${escapeXmlAttr(darkColor)}"/>`,
    `</svg>`,
  ].join('');
}
