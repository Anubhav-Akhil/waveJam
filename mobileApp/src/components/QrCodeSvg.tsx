import React, { useMemo } from 'react';
import Svg, { Path, Rect } from 'react-native-svg';

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const msg = new Uint8Array(data.length + ecLen);
  msg.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return msg.subarray(data.length);
}

const VERSION_SPECS_M = [
  null,
  { size: 21, dataCw: 16, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, align: [] },
  { size: 25, dataCw: 28, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, align: [6, 18] },
  { size: 29, dataCw: 44, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, align: [6, 22] },
  { size: 33, dataCw: 64, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, align: [6, 26] },
  { size: 37, dataCw: 86, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, align: [6, 30] },
  { size: 41, dataCw: 108, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, align: [6, 34] },
  { size: 45, dataCw: 124, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
  { size: 49, dataCw: 154, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, align: [6, 24, 42] },
] as const;

function utf8Bytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function buildQrPath(text: string, margin = 3): { total: number; path: string } {
  const bytes = utf8Bytes(text);
  let version = 1;
  while (version < VERSION_SPECS_M.length) {
    const spec = VERSION_SPECS_M[version]!;
    if (bytes.length + 2 <= spec.dataCw) break;
    version++;
  }
  if (version >= VERSION_SPECS_M.length) {
    version = VERSION_SPECS_M.length - 1;
  }
  const spec = VERSION_SPECS_M[version]!;
  const maxBytes = spec.dataCw - 2;
  const payload = bytes.length > maxBytes ? bytes.subarray(0, maxBytes) : bytes;

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (let i = 0; i < payload.length; i++) pushBits(payload[i], 8);
  pushBits(0, Math.min(4, spec.dataCw * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    codewords.push(v);
  }
  let padIdx = 0;
  while (codewords.length < spec.dataCw) {
    codewords.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx++;
  }
  const dataCw = new Uint8Array(codewords);

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < spec.g1Blocks; b++) {
    const slice = dataCw.subarray(offset, offset + spec.g1Data);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
    offset += spec.g1Data;
  }
  for (let b = 0; b < spec.g2Blocks; b++) {
    const slice = dataCw.subarray(offset, offset + spec.g2Data);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
    offset += spec.g2Data;
  }
  const finalCwList: number[] = [];
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) finalCwList.push(blk[i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) finalCwList.push(ec[i]);
  }
  const finalCw = new Uint8Array(finalCwList);

  const n = spec.size;
  const grid = Array.from({ length: n }, () => new Int8Array(n));
  const isFunc = Array.from({ length: n }, () => new Uint8Array(n));
  const setFunc = (r: number, c: number, val: number) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    grid[r][c] = val ? 1 : 0;
    isFunc[r][c] = 1;
  };
  const drawFinder = (top: number, left: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = top + r;
        const cc = left + c;
        if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
        const inBorder = r === -1 || r === 7 || c === -1 || c === 7;
        const dark =
          !inBorder && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFunc(rr, cc, dark ? 1 : 0);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0 ? 1 : 0);
    setFunc(i, 6, i % 2 === 0 ? 1 : 0);
  }
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r + dr, c + dc, Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0) ? 1 : 0);
        }
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, 0);
      setFunc(i, 8, 0);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 1 - i, 0);
    setFunc(n - 1 - i, 8, 0);
  }
  setFunc(n - 8, 8, 1);

  if (version >= 7) {
    let rem = version << 12;
    const gen = 0b1111100100101;
    for (let i = 17; i >= 12; i--) if ((rem >> i) & 1) rem ^= gen << (i - 12);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  let bitIdx = 0;
  const totalBits = finalCw.length * 8;
  let dirUp = true;
  for (let rightCol = n - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < n; step++) {
      const row = dirUp ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = rightCol - dx;
        if (isFunc[row][col]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (finalCw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        grid[row][col] = bit;
      }
    }
    dirUp = !dirUp;
  }

  const maskFn = (r: number, c: number) => (r + c) % 2 === 0;
  const out = grid.map((row, r) =>
    row.map((val, c) => (isFunc[r][c] ? val : val ^ (maskFn(r, c) ? 1 : 0)))
  );

  // Format info: EC M (00) + mask 0
  let fmtRem = 0;
  const fmtGen = 0b10100110111;
  for (let i = 14; i >= 10; i--) if ((fmtRem >> i) & 1) fmtRem ^= fmtGen << (i - 10);
  const fmt = fmtRem ^ 0b101010000010010;
  for (let i = 0; i <= 5; i++) out[8][i] = (fmt >> (14 - i)) & 1;
  out[8][7] = (fmt >> 8) & 1;
  out[8][8] = (fmt >> 7) & 1;
  out[7][8] = (fmt >> 6) & 1;
  for (let i = 9; i <= 14; i++) out[14 - i][8] = (fmt >> (14 - i)) & 1;
  for (let i = 0; i < 8; i++) out[8][n - 1 - i] = (fmt >> i) & 1;
  for (let i = 0; i < 7; i++) out[n - 7 + i][8] = (fmt >> (14 - i)) & 1;

  const total = n + margin * 2;
  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (out[r][c]) {
        path += `M${c + margin},${r + margin}h1v1h-1z`;
      }
    }
  }
  return { total, path };
}

export function QrCodeSvg({ value, size = 180 }: { value: string; size?: number }) {
  const { total, path } = useMemo(() => buildQrPath(value), [value]);
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${total} ${total}`}>
      <Rect width={total} height={total} fill="#ffffff" rx={2} />
      <Path d={path} fill="#111111" />
    </Svg>
  );
}
