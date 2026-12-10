import { describe, expect, it } from 'vitest';
import {
  computeFormatBits,
  encodeQrMatrix,
  evaluateMaskBit,
  getByteCharCountBits,
  getDataCodewordCapacity,
  getTotalCodewords,
  renderQrSvg,
  type QrEccLevel,
} from '../src/qr/qr-svg.js';

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function gfPowAlpha(exp: number): number {
  let val = 1;
  for (let i = 0; i < exp; i += 1) {
    val = gfMul(val, 0x02);
  }
  return val;
}

/**
 * Reconstructs the boolean module grid directly from rendered `<svg>` `<path d="...">` commands,
 * proving that the visual SVG geometry matches the logical QR matrix 1:1.
 */
function parseModulesFromRenderedSvg(svg: string, margin: number): boolean[][] {
  const viewBoxMatch = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  expect(viewBoxMatch).not.toBeNull();
  const viewSize = Number(viewBoxMatch![1]);
  const matrixSize = viewSize - margin * 2;
  expect(matrixSize).toBeGreaterThanOrEqual(21);

  const grid: boolean[][] = Array.from({ length: matrixSize }, () =>
    new Array<boolean>(matrixSize).fill(false),
  );

  const pathMatch = /<path d="([^"]+)"/.exec(svg);
  expect(pathMatch).not.toBeNull();
  const d = pathMatch![1]!;

  const rectRegex = /M(\d+),(\d+)h(\d+)v1h-\d+z/g;
  let match: RegExpExecArray | null;
  while ((match = rectRegex.exec(d)) !== null) {
    const x = Number(match[1]) - margin;
    const y = Number(match[2]) - margin;
    const width = Number(match[3]);
    for (let dx = 0; dx < width; dx += 1) {
      grid[y]![x + dx] = true;
    }
  }

  return grid;
}

const EC_PER_BLOCK_M = [
  -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
];
const NUM_BLOCKS_M = [
  -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
];

/**
 * Full ISO/IEC 18004 decoder + Reed-Solomon syndrome verifier for testing generated QR matrices.
 */
function decodeAndVerifyQrMatrix(params: {
  modules: boolean[][];
  isFunction: boolean[][];
  version: number;
  eccLevel: QrEccLevel;
  maskPattern: number;
}): string {
  const { modules, isFunction, version, eccLevel, maskPattern } = params;
  const size = modules.length;

  // 1. Verify top-left, top-right, bottom-left 7x7 finder cores and dark module
  for (const [or, oc] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ] as const) {
    expect(modules[or + 3]![oc + 3]).toBe(true);
    expect(modules[or]![oc]).toBe(true);
    expect(modules[or + 1]![oc + 1]).toBe(false);
  }
  expect(modules[size - 8]![8]).toBe(true);

  // 2. Verify format bits around top-left match BCH(15,5)
  let readFormat = 0;
  for (let i = 0; i <= 5; i += 1) {
    if (modules[i]![8]) readFormat |= 1 << i;
  }
  if (modules[7]![8]) readFormat |= 1 << 6;
  if (modules[8]![8]) readFormat |= 1 << 7;
  if (modules[8]![7]) readFormat |= 1 << 8;
  for (let i = 9; i < 15; i += 1) {
    if (modules[8]![14 - i]) readFormat |= 1 << i;
  }
  expect(readFormat).toBe(computeFormatBits(eccLevel, maskPattern));

  // 3. Unmask data modules and read raw zigzag bitstream
  const unmasked: boolean[][] = modules.map((row, r) =>
    row.map((cell, c) =>
      !isFunction[r]![c] && evaluateMaskBit(maskPattern, r, c) ? !cell : cell,
    ),
  );

  const totalCodewords = getTotalCodewords(version);
  const rawBits: number[] = [];
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    const upward = ((rightCol + 1) & 2) === 0;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const col = rightCol - dx;
        if (!isFunction[row]![col] && rawBits.length < totalCodewords * 8) {
          rawBits.push(unmasked[row]![col] ? 1 : 0);
        }
      }
    }
  }

  const interleaved = new Uint8Array(totalCodewords);
  for (let i = 0; i < totalCodewords; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | (rawBits[i * 8 + b] ?? 0);
    }
    interleaved[i] = byte;
  }

  // 4. De-interleave RS blocks & verify zero syndromes in GF(256)
  expect(eccLevel).toBe('M');
  const numBlocks = NUM_BLOCKS_M[version]!;
  const ecPerBlock = EC_PER_BLOCK_M[version]!;
  const numLong = totalCodewords % numBlocks;
  const numShort = numBlocks - numLong;
  const shortDataLen = Math.floor(totalCodewords / numBlocks) - ecPerBlock;
  const longDataLen = shortDataLen + 1;

  const dataBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
  const eccBlocks: number[][] = Array.from({ length: numBlocks }, () => []);

  let idx = 0;
  for (let col = 0; col < longDataLen; col += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      if (col === shortDataLen && b < numShort) continue;
      dataBlocks[b]!.push(interleaved[idx]!);
      idx += 1;
    }
  }
  for (let col = 0; col < ecPerBlock; col += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      eccBlocks[b]!.push(interleaved[idx]!);
      idx += 1;
    }
  }

  for (let b = 0; b < numBlocks; b += 1) {
    const fullPoly = [...dataBlocks[b]!, ...eccBlocks[b]!];
    // Evaluate at roots alpha^0 .. alpha^(ecPerBlock - 1)
    for (let r = 0; r < ecPerBlock; r += 1) {
      const root = gfPowAlpha(r);
      let evalSum = 0;
      for (const coeff of fullPoly) {
        evalSum = gfMul(evalSum, root) ^ coeff;
      }
      expect(evalSum).toBe(0);
    }
  }

  // 5. Concatenate data codewords and decode Byte-mode UTF-8 payload
  const allData: number[] = [];
  for (const blk of dataBlocks) {
    allData.push(...blk);
  }
  expect(allData.length).toBe(getDataCodewordCapacity(version, eccLevel));

  const dataBits: number[] = [];
  for (const byte of allData) {
    for (let b = 7; b >= 0; b -= 1) {
      dataBits.push((byte >>> b) & 1);
    }
  }

  const readBits = (offset: number, len: number): number => {
    let val = 0;
    for (let i = 0; i < len; i += 1) {
      val = (val << 1) | (dataBits[offset + i] ?? 0);
    }
    return val;
  };

  // Mode indicator 0100 (Byte mode)
  expect(readBits(0, 4)).toBe(0b0100);
  const countBits = getByteCharCountBits(version);
  const byteLen = readBits(4, countBits);
  const outBytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i += 1) {
    outBytes[i] = readBits(4 + countBits + i * 8, 8);
  }

  return new TextDecoder().decode(outBytes);
}

describe('Pure Local ISO/IEC 18004 QR Code SVG Engine', () => {
  it('encodes and decodes short URLs with valid RS syndromes and crisp SVG geometry', () => {
    const shortUrl = 'https://example.com/qr?k=42';
    const matrix = encodeQrMatrix(shortUrl, { eccLevel: 'M' });
    const svg = renderQrSvg(shortUrl, { eccLevel: 'M', margin: 4, pixelSize: 240 });

    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(matrix.version).toBeLessThanOrEqual(4);

    const parsedSvgGrid = parseModulesFromRenderedSvg(svg, 4);
    expect(parsedSvgGrid).toEqual(matrix.modules);

    const decoded = decodeAndVerifyQrMatrix(matrix);
    expect(decoded).toBe(shortUrl);
  });

  it('encodes and decodes long WeChat Official iLink QR login URLs (Version >= 7 with Golay version info)', () => {
    const longWeixinLoginUrl =
      'https://ilinkai.weixin.qq.com/ilink/bot/login_confirm?qrcode=wx_ilink_qr_9f8e7d6c5b4a3210fedcba9876543210_session_challenge_token_2026&bot_type=3&client_version=1&lang=zh_CN';
    const matrix = encodeQrMatrix(longWeixinLoginUrl, { eccLevel: 'M' });
    const svg = renderQrSvg(longWeixinLoginUrl, { eccLevel: 'M', margin: 4 });

    expect(matrix.version).toBeGreaterThanOrEqual(8);
    expect(matrix.size).toBe(matrix.version * 4 + 17);

    const parsedSvgGrid = parseModulesFromRenderedSvg(svg, 4);
    expect(parsedSvgGrid).toEqual(matrix.modules);

    const decoded = decodeAndVerifyQrMatrix(matrix);
    expect(decoded).toBe(longWeixinLoginUrl);
  });

  it('supports UTF-8 multi-byte text payloads without corruption', () => {
    const utf8Text = 'kimino://pair?label=本机安全扫码绑定测试&code=839201';
    const matrix = encodeQrMatrix(utf8Text, { eccLevel: 'M' });
    const decoded = decodeAndVerifyQrMatrix(matrix);
    expect(decoded).toBe(utf8Text);
  });
});
