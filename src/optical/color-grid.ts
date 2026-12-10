import { crc16 } from '../core/crc';
import { rsInterleaveDecode, rsInterleaveEncode } from '../core/rs';

export type ColorGridMode = 'color-ultra' | 'color-fast';

export interface ColorGridConfig {
  mode: ColorGridMode;
  gridSize: number;
  paletteSize: 4 | 8;
  bitsPerCell: 2 | 3;
  palette: ReadonlyArray<readonly [number, number, number]>;
  nsymPerBlock: number;
  maxDataPerBlock: number;
  maxPayloadBytes: number;
}

const PALETTE_8: ReadonlyArray<readonly [number, number, number]> = [
  [18, 18, 22],    // 0: Black
  [246, 246, 246], // 1: White
  [230, 42, 42],   // 2: Red
  [30, 196, 62],   // 3: Green
  [34, 96, 238],   // 4: Blue
  [242, 214, 24],  // 5: Yellow
  [22, 208, 224],  // 6: Cyan
  [224, 42, 202],  // 7: Magenta
];

const PALETTE_4: ReadonlyArray<readonly [number, number, number]> = [
  [18, 18, 22],    // 0: Black
  [246, 246, 246], // 1: White
  [20, 202, 226],  // 2: Cyan
  [236, 56, 38],   // 3: Red-Orange
];

export const COLOR_GRID_CONFIGS: Record<ColorGridMode, ColorGridConfig> = {
  'color-ultra': {
    mode: 'color-ultra',
    gridSize: 64,
    paletteSize: 8,
    bitsPerCell: 3,
    palette: PALETTE_8,
    nsymPerBlock: 24,
    maxDataPerBlock: 223,
    maxPayloadBytes: 1120,
  },
  'color-fast': {
    mode: 'color-fast',
    gridSize: 56,
    paletteSize: 4,
    bitsPerCell: 2,
    palette: PALETTE_4,
    nsymPerBlock: 24,
    maxDataPerBlock: 200,
    maxPayloadBytes: 560,
  },
};

export interface ColorGridMatrix {
  mode: ColorGridMode;
  gridSize: number;
  cells: Uint8Array;
  palette: ReadonlyArray<readonly [number, number, number]>;
}

export interface ColorGridDecodeResult {
  mode: ColorGridMode;
  payload: Uint8Array;
  colorSnr: number; // 0..255
}

export interface ColorGridDecodeFailure {
  tornFrame: boolean;
}

function isCornerZone(r: number, c: number, N: number): boolean {
  const inTop = r < 8;
  const inBottom = r >= N - 8;
  const inLeft = c < 8;
  const inRight = c >= N - 8;
  return (inTop && inLeft) || (inTop && inRight) || (inBottom && inLeft) || (inBottom && inRight);
}

function isBorderStrip(r: number, c: number, N: number): boolean {
  return r < 2 || r >= N - 2 || c < 2 || c >= N - 2;
}

function collectDataPositions(N: number): Array<{ r: number; c: number }> {
  const list: Array<{ r: number; c: number }> = [];
  for (let r = 2; r < N - 2; r++) {
    for (let c = 2; c < N - 2; c++) {
      if (!isCornerZone(r, c, N)) {
        list.push({ r, c });
      }
    }
  }
  return list;
}

const DATA_POSITIONS_CACHE = new Map<number, Array<{ r: number; c: number }>>();
function getDataPositions(N: number): Array<{ r: number; c: number }> {
  let cached = DATA_POSITIONS_CACHE.get(N);
  if (!cached) {
    cached = collectDataPositions(N);
    DATA_POSITIONS_CACHE.set(N, cached);
  }
  return cached;
}

function drawFinder(cells: Uint8Array, N: number, startR: number, startC: number): void {
  // Reserve 8x8 white background around 7x7 finder
  for (let dr = 0; dr < 8; dr++) {
    for (let dc = 0; dc < 8; dc++) {
      cells[(startR + dr) * N + (startC + dc)] = 1; // White
    }
  }
  const offsetR = startR === 0 ? 0 : 1;
  const offsetC = startC === 0 ? 0 : 1;
  for (let dr = 0; dr < 7; dr++) {
    for (let dc = 0; dc < 7; dc++) {
      const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
      const color = dist === 3 || dist <= 1 ? 0 : 1; // 1:1:3:1:1 B-W-B-W-B
      cells[(startR + offsetR + dr) * N + (startC + offsetC + dc)] = color;
    }
  }
}

function packBytesToSymbols(bytes: Uint8Array, bitsPerCell: 2 | 3, totalCells: number): Uint8Array {
  const out = new Uint8Array(totalCells);
  let acc = 0;
  let bits = 0;
  let cellIdx = 0;
  const mask = (1 << bitsPerCell) - 1;

  for (let i = 0; i < bytes.length && cellIdx < totalCells; i++) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= bitsPerCell && cellIdx < totalCells) {
      bits -= bitsPerCell;
      out[cellIdx++] = (acc >> bits) & mask;
    }
  }
  if (bits > 0 && cellIdx < totalCells) {
    out[cellIdx++] = (acc << (bitsPerCell - bits)) & mask;
  }
  return out;
}

function unpackSymbolsToBytes(
  symbols: Uint8Array,
  bitsPerCell: 2 | 3,
  byteCount: number
): Uint8Array {
  const out = new Uint8Array(byteCount);
  let acc = 0;
  let bits = 0;
  let outIdx = 0;

  for (let i = 0; i < symbols.length && outIdx < byteCount; i++) {
    acc = (acc << bitsPerCell) | (symbols[i] & ((1 << bitsPerCell) - 1));
    bits += bitsPerCell;
    if (bits >= 8) {
      bits -= 8;
      out[outIdx++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

function computePlainCapacity(
  rawCapacityBytes: number,
  nsymPerBlock: number,
  maxDataPerBlock: number
): { maxPlain: number; encodedLen: number } {
  const estBlocks = Math.max(1, Math.ceil(rawCapacityBytes / (maxDataPerBlock + nsymPerBlock)));
  const maxPlain = rawCapacityBytes - estBlocks * nsymPerBlock;
  const actualBlocks = Math.max(1, Math.ceil(maxPlain / maxDataPerBlock));
  return { maxPlain, encodedLen: maxPlain + actualBlocks * nsymPerBlock };
}

export function encodeColorGridFrame(
  payload: Uint8Array,
  mode: ColorGridMode,
  frameParity: 0 | 1
): ColorGridMatrix {
  const cfg = COLOR_GRID_CONFIGS[mode];
  const N = cfg.gridSize;
  const positions = getDataPositions(N);
  const rawCapacityBytes = Math.floor((positions.length * cfg.bitsPerCell) / 8);

  if (payload.length === 0 || payload.length > cfg.maxPayloadBytes) {
    throw new Error(`Payload too large for ${mode}: ${payload.length} > ${cfg.maxPayloadBytes}`);
  }

  // Frame: [magic(0xA7), lenHi, lenLo, flags, ...payload, crc16Hi, crc16Lo] -> pad to fixed capacity
  const rawPacketLen = 6 + payload.length;
  const { maxPlain } = computePlainCapacity(rawCapacityBytes, cfg.nsymPerBlock, cfg.maxDataPerBlock);
  if (rawPacketLen > maxPlain) {
    throw new Error(`Packet ${rawPacketLen} exceeds color grid capacity ${maxPlain}`);
  }

  const plain = new Uint8Array(maxPlain);
  plain[0] = 0xa7;
  plain[1] = (payload.length >> 8) & 0xff;
  plain[2] = payload.length & 0xff;
  plain[3] = mode === 'color-ultra' ? 1 : 0;
  plain.set(payload, 4);
  const c16 = crc16(plain, 0, 4 + payload.length);
  plain[4 + payload.length] = (c16 >> 8) & 0xff;
  plain[5 + payload.length] = c16 & 0xff;

  const rsEncoded = rsInterleaveEncode(plain, cfg.nsymPerBlock, cfg.maxDataPerBlock);
  const dataSymbols = packBytesToSymbols(rsEncoded, cfg.bitsPerCell, positions.length);

  const cells = new Uint8Array(N * N);
  cells.fill(1); // default white

  // 4 corner 7x7 finders
  drawFinder(cells, N, 0, 0);
  drawFinder(cells, N, 0, N - 8);
  drawFinder(cells, N, N - 8, 0);
  drawFinder(cells, N, N - 8, N - 8);

  // Rolling-shutter parity bars at top (r=0, c=9..12) and bottom (r=N-1, c=9..12)
  const parityVal = frameParity === 0 ? 0 : 1;
  for (let c = 9; c < 13; c++) {
    cells[0 * N + c] = parityVal;
    cells[(N - 1) * N + c] = parityVal;
  }

  // Mode identifier bar at top (r=0, c=14..17): 4-color=[0,1,0,1], 8-color=[0,0,1,1]
  const modeBits = mode === 'color-ultra' ? [0, 0, 1, 1] : [0, 1, 0, 1];
  for (let i = 0; i < 4; i++) {
    cells[0 * N + 14 + i] = modeBits[i];
    cells[(N - 1) * N + 14 + i] = modeBits[i];
  }

  // Calibration color strips along all 4 inner borders (r=1, r=N-2, c=1, c=N-2)
  for (let c = 8; c < N - 8; c++) {
    const colorIdx = (c - 8) % cfg.paletteSize;
    cells[1 * N + c] = colorIdx;
    cells[(N - 2) * N + c] = colorIdx;
  }
  for (let r = 8; r < N - 8; r++) {
    const colorIdx = (r - 8) % cfg.paletteSize;
    cells[r * N + 1] = colorIdx;
    cells[r * N + (N - 2)] = colorIdx;
  }

  // Fill data cells
  for (let i = 0; i < positions.length; i++) {
    const { r, c } = positions[i];
    cells[r * N + c] = dataSymbols[i];
  }

  void isBorderStrip;
  return {
    mode,
    gridSize: N,
    cells,
    palette: cfg.palette,
  };
}

export function renderColorGridToCanvas(
  matrix: ColorGridMatrix,
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  width: number,
  height: number
): void {
  const N = matrix.gridSize;
  const side = Math.min(width, height);
  const quietModules = 3;
  const cellPx = Math.max(2, Math.floor(side / (N + quietModules * 2)));
  const totalPx = N * cellPx;
  const offX = Math.floor((width - totalPx) / 2);
  const offY = Math.floor((height - totalPx) / 2);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  // Batch fills by color index for fast 60fps canvas rendering
  for (let colorIdx = 0; colorIdx < matrix.palette.length; colorIdx++) {
    if (colorIdx === 1) continue; // already white background
    const [r, g, b] = matrix.palette[colorIdx];
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    for (let row = 0; row < N; row++) {
      const rowBase = row * N;
      for (let col = 0; col < N; col++) {
        if (matrix.cells[rowBase + col] === colorIdx) {
          ctx.fillRect(offX + col * cellPx, offY + row * cellPx, cellPx, cellPx);
        }
      }
    }
  }
}

export function renderColorGridToImageData(
  matrix: ColorGridMatrix,
  sizePx = 512
): { data: Uint8ClampedArray; width: number; height: number } {
  const N = matrix.gridSize;
  const quiet = 3;
  const cellPx = Math.max(2, Math.floor(sizePx / (N + quiet * 2)));
  const width = (N + quiet * 2) * cellPx;
  const height = width;
  const out = new Uint8ClampedArray(width * height * 4);
  out.fill(255);

  const off = quiet * cellPx;
  for (let row = 0; row < N; row++) {
    for (let col = 0; col < N; col++) {
      const [cr, cg, cb] = matrix.palette[matrix.cells[row * N + col]];
      const y0 = off + row * cellPx;
      const x0 = off + col * cellPx;
      for (let dy = 0; dy < cellPx; dy++) {
        const lineStart = ((y0 + dy) * width + x0) * 4;
        for (let dx = 0; dx < cellPx; dx++) {
          const p = lineStart + dx * 4;
          out[p] = cr;
          out[p + 1] = cg;
          out[p + 2] = cb;
          out[p + 3] = 255;
        }
      }
    }
  }
  return { data: out, width, height };
}

interface Point2D {
  x: number;
  y: number;
}

interface FinderCluster {
  x: number;
  y: number;
  moduleSize: number;
  hits: number;
}

function checkFinderRatio(counts: number[]): number | null {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
  if (total < 7) return null;
  const unit = total / 7;
  const maxVar = unit * 0.55;
  if (
    Math.abs(counts[0] - unit) < maxVar &&
    Math.abs(counts[1] - unit) < maxVar &&
    Math.abs(counts[2] - 3 * unit) < maxVar * 2.2 &&
    Math.abs(counts[3] - unit) < maxVar &&
    Math.abs(counts[4] - unit) < maxVar
  ) {
    return unit;
  }
  return null;
}

function checkVerticalFinder(
  luma: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  thresh: number,
  expectedUnit: number
): { y: number; unit: number } | null {
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height) return null;
  if (luma[iy * width + ix] >= thresh) return null;

  const maxDist = Math.ceil(expectedUnit * 5);
  let y = iy;
  let c2 = 0;
  while (y >= 0 && luma[y * width + ix] < thresh && c2 <= maxDist) {
    c2++;
    y--;
  }
  let c1 = 0;
  while (y >= 0 && luma[y * width + ix] >= thresh && c1 <= maxDist) {
    c1++;
    y--;
  }
  let c0 = 0;
  while (y >= 0 && luma[y * width + ix] < thresh && c0 <= maxDist) {
    c0++;
    y--;
  }

  y = iy + 1;
  while (y < height && luma[y * width + ix] < thresh && c2 <= maxDist) {
    c2++;
    y++;
  }
  let c3 = 0;
  while (y < height && luma[y * width + ix] >= thresh && c3 <= maxDist) {
    c3++;
    y++;
  }
  let c4 = 0;
  while (y < height && luma[y * width + ix] < thresh && c4 <= maxDist) {
    c4++;
    y++;
  }

  const unit = checkFinderRatio([c0, c1, c2, c3, c4]);
  if (!unit) return null;
  const bottomY = y;
  const total = c0 + c1 + c2 + c3 + c4;
  return { y: bottomY - total / 2, unit };
}

function isAchromaticDarkCenter(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number
): boolean {
  const ix = Math.max(0, Math.min(width - 1, Math.round(cx)));
  const iy = Math.max(0, Math.min(height - 1, Math.round(cy)));
  const p = (iy * width + ix) * 4;
  const r = rgba[p];
  const g = rgba[p + 1];
  const b = rgba[p + 2];
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  return maxC - minC < 60;
}

function findCornerFinders(
  rgba: Uint8ClampedArray,
  luma: Uint8Array,
  width: number,
  height: number
): [Point2D, Point2D, Point2D, Point2D] | null {
  // Adaptive global luma midpoint from min/max percentiles
  let minY = 255;
  let maxY = 0;
  const stepSample = Math.max(1, Math.floor((width * height) / 4096));
  for (let i = 0; i < luma.length; i += stepSample) {
    const v = luma[i];
    if (v < minY) minY = v;
    if (v > maxY) maxY = v;
  }
  if (maxY - minY < 35) return null;
  const thresh = (minY + maxY) * 0.48;

  const clusters: FinderCluster[] = [];
  const rowStep = height > 480 ? 2 : 1;

  for (let y = 0; y < height; y += rowStep) {
    const rowOff = y * width;
    const counts = [0, 0, 0, 0, 0];
    let state = 0; // 0:B, 1:W, 2:B, 3:W, 4:B

    for (let x = 0; x < width; x++) {
      const dark = luma[rowOff + x] < thresh;
      if ((state % 2 === 0) === dark) {
        counts[state]++;
      } else if (state < 4) {
        state++;
        counts[state] = 1;
      } else {
        const unit = checkFinderRatio(counts);
        if (unit !== null) {
          const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
          const cx = x - total / 2;
          const vHit = checkVerticalFinder(luma, width, height, cx, y, thresh, unit);
          if (vHit && isAchromaticDarkCenter(rgba, width, height, cx, vHit.y)) {
            addFinderCluster(clusters, cx, vHit.y, (unit + vHit.unit) * 0.5);
          }
        }
        counts[0] = counts[2];
        counts[1] = counts[3];
        counts[2] = counts[4];
        counts[3] = 1;
        counts[4] = 0;
        state = 3;
      }
    }
    if (state === 4) {
      const unit = checkFinderRatio(counts);
      if (unit !== null) {
        const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
        const cx = width - total / 2;
        const vHit = checkVerticalFinder(luma, width, height, cx, y, thresh, unit);
        if (vHit && isAchromaticDarkCenter(rgba, width, height, cx, vHit.y)) {
          addFinderCluster(clusters, cx, vHit.y, (unit + vHit.unit) * 0.5);
        }
      }
    }
  }

  if (clusters.length < 4) return null;

  // Keep strongest clusters separated spatially
  clusters.sort((a, b) => b.hits - a.hits);
  const selected: FinderCluster[] = [];
  for (const c of clusters) {
    const tooClose = selected.some(
      (s) => Math.hypot(s.x - c.x, s.y - c.y) < Math.max(20, c.moduleSize * 8)
    );
    if (!tooClose) {
      selected.push(c);
      if (selected.length === 4) break;
    }
  }

  if (selected.length !== 4) return null;

  // Order into TL, TR, BR, BL around centroid
  const meanX = (selected[0].x + selected[1].x + selected[2].x + selected[3].x) / 4;
  const meanY = (selected[0].y + selected[1].y + selected[2].y + selected[3].y) / 4;

  selected.sort((a, b) => Math.atan2(a.y - meanY, a.x - meanX) - Math.atan2(b.y - meanY, b.x - meanX));
  // atan2 order around centroid: TL (-3pi/4), TR (-pi/4), BR (+pi/4), BL (+3pi/4)
  // Find TL as the corner closest to (0, 0) in standard upright angle (-3pi/4)
  let tlIdx = 0;
  let bestScore = Infinity;
  for (let i = 0; i < 4; i++) {
    const score = selected[i].x + selected[i].y;
    if (score < bestScore) {
      bestScore = score;
      tlIdx = i;
    }
  }

  const ordered: [Point2D, Point2D, Point2D, Point2D] = [
    selected[tlIdx],
    selected[(tlIdx + 1) % 4],
    selected[(tlIdx + 2) % 4],
    selected[(tlIdx + 3) % 4],
  ];
  return ordered;
}

function addFinderCluster(
  clusters: FinderCluster[],
  x: number,
  y: number,
  moduleSize: number
): void {
  for (const c of clusters) {
    if (Math.hypot(c.x - x, c.y - y) < Math.max(8, moduleSize * 3.5)) {
      const n = c.hits + 1;
      c.x = (c.x * c.hits + x) / n;
      c.y = (c.y * c.hits + y) / n;
      c.moduleSize = (c.moduleSize * c.hits + moduleSize) / n;
      c.hits = n;
      return;
    }
  }
  clusters.push({ x, y, moduleSize, hits: 1 });
}

function solveHomography(
  src: readonly [Point2D, Point2D, Point2D, Point2D],
  dst: readonly [Point2D, Point2D, Point2D, Point2D]
): Float64Array | null {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const sx = src[i].x;
    const sy = src[i].y;
    const dx = dst[i].x;
    const dy = dst[i].y;
    A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy, dx]);
    A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy, dy]);
  }

  // Gaussian elimination on 8x9 augmented matrix
  for (let col = 0; col < 8; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(A[col][col]);
    for (let r = col + 1; r < 8; r++) {
      const v = Math.abs(A[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-9) return null;
    if (pivotRow !== col) {
      const tmp = A[col];
      A[col] = A[pivotRow];
      A[pivotRow] = tmp;
    }

    const pivotVal = A[col][col];
    for (let j = col; j < 9; j++) A[col][j] /= pivotVal;

    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const factor = A[r][col];
      if (factor === 0) continue;
      for (let j = col; j < 9; j++) {
        A[r][j] -= factor * A[col][j];
      }
    }
  }

  return new Float64Array([
    A[0][8],
    A[1][8],
    A[2][8],
    A[3][8],
    A[4][8],
    A[5][8],
    A[6][8],
    A[7][8],
    1,
  ]);
}

function sampleCellRgb(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  H: Float64Array,
  gridC: number,
  gridR: number
): [number, number, number] {
  const offsets = [-0.15, 0, 0.15];
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;

  for (const dy of offsets) {
    for (const dx of offsets) {
      const u = gridC + 0.5 + dx;
      const v = gridR + 0.5 + dy;
      const denom = H[6] * u + H[7] * v + H[8];
      const px = Math.round((H[0] * u + H[1] * v + H[2]) / denom);
      const py = Math.round((H[3] * u + H[4] * v + H[5]) / denom);
      if (px >= 0 && px < width && py >= 0 && py < height) {
        const idx = (py * width + px) * 4;
        rSum += rgba[idx];
        gSum += rgba[idx + 1];
        bSum += rgba[idx + 2];
        count++;
      }
    }
  }

  if (count === 0) return [128, 128, 128];
  return [rSum / count, gSum / count, bSum / count];
}

function tryDecodeWithQuad(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  corners: [Point2D, Point2D, Point2D, Point2D]
): ColorGridDecodeResult | ColorGridDecodeFailure | null {
  // Probe both 64 (color-ultra) and 56 (color-fast) by inspecting the mode identifier strip
  const modes: ColorGridMode[] = ['color-ultra', 'color-fast'];

  for (const mode of modes) {
    const cfg = COLOR_GRID_CONFIGS[mode];
    const N = cfg.gridSize;
    const src: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 3.5, y: 3.5 },
      { x: N - 3.5, y: 3.5 },
      { x: N - 3.5, y: N - 3.5 },
      { x: 3.5, y: N - 3.5 },
    ];
    const H = solveHomography(src, corners);
    if (!H) continue;

    // 1. Check mode bar at top (r=0, c=14..17) & bottom (r=N-1, c=14..17)
    // Derive B/W threshold from the calibration black/white reference cells
    const cBlack = sampleCellRgb(rgba, width, height, H, 8, 1);
    const cWhite = sampleCellRgb(rgba, width, height, H, 9, 1);
    const lumaB = 0.299 * cBlack[0] + 0.587 * cBlack[1] + 0.114 * cBlack[2];
    const lumaW = 0.299 * cWhite[0] + 0.587 * cWhite[1] + 0.114 * cWhite[2];
    if (lumaW - lumaB < 25) continue;
    const bwThresh = (lumaB + lumaW) * 0.5;

    const expectedModeBits = mode === 'color-ultra' ? [0, 0, 1, 1] : [0, 1, 0, 1];
    let modeMatchTop = 0;
    for (let i = 0; i < 4; i++) {
      const rgb = sampleCellRgb(rgba, width, height, H, 14 + i, 0);
      const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
      const bit = lum < bwThresh ? 0 : 1;
      if (bit === expectedModeBits[i]) modeMatchTop++;
    }
    if (modeMatchTop < 4) continue;

    // 2. Rolling-shutter tear check: top vs bottom parity bars must match
    let topDark = 0;
    let botDark = 0;
    for (let c = 9; c < 13; c++) {
      const rgbT = sampleCellRgb(rgba, width, height, H, c, 0);
      const rgbB = sampleCellRgb(rgba, width, height, H, c, N - 1);
      if (0.299 * rgbT[0] + 0.587 * rgbT[1] + 0.114 * rgbT[2] < bwThresh) topDark++;
      if (0.299 * rgbB[0] + 0.587 * rgbB[1] + 0.114 * rgbB[2] < bwThresh) botDark++;
    }
    const topParity = topDark >= 2 ? 0 : 1;
    const botParity = botDark >= 2 ? 0 : 1;
    if (topParity !== botParity) {
      return { tornFrame: true };
    }

    // 3. Live color centroid calibration along all 4 borders
    const sumRgb = Array.from({ length: cfg.paletteSize }, () => [0, 0, 0]);
    const counts = new Int32Array(cfg.paletteSize);
    const samplesByColor: Array<Array<[number, number, number]>> = Array.from(
      { length: cfg.paletteSize },
      () => []
    );

    const pushCal = (colorIdx: number, rgb: [number, number, number]) => {
      sumRgb[colorIdx][0] += rgb[0];
      sumRgb[colorIdx][1] += rgb[1];
      sumRgb[colorIdx][2] += rgb[2];
      counts[colorIdx]++;
      samplesByColor[colorIdx].push(rgb);
    };

    for (let c = 8; c < N - 8; c++) {
      const idx = (c - 8) % cfg.paletteSize;
      pushCal(idx, sampleCellRgb(rgba, width, height, H, c, 1));
      pushCal(idx, sampleCellRgb(rgba, width, height, H, c, N - 2));
    }
    for (let r = 8; r < N - 8; r++) {
      const idx = (r - 8) % cfg.paletteSize;
      pushCal(idx, sampleCellRgb(rgba, width, height, H, 1, r));
      pushCal(idx, sampleCellRgb(rgba, width, height, H, N - 2, r));
    }

    const centroids = sumRgb.map((s, idx) => {
      const cnt = Math.max(1, counts[idx]);
      return [s[0] / cnt, s[1] / cnt, s[2] / cnt] as [number, number, number];
    });

    // Compute color separation SNR metric
    let minInterDistSq = Infinity;
    for (let i = 0; i < centroids.length; i++) {
      for (let j = i + 1; j < centroids.length; j++) {
        const dr = centroids[i][0] - centroids[j][0];
        const dg = centroids[i][1] - centroids[j][1];
        const db = centroids[i][2] - centroids[j][2];
        const dSq = dr * dr + dg * dg + db * db;
        if (dSq < minInterDistSq) minInterDistSq = dSq;
      }
    }

    let spreadSum = 0;
    let spreadCount = 0;
    for (let i = 0; i < centroids.length; i++) {
      for (const s of samplesByColor[i]) {
        const dr = s[0] - centroids[i][0];
        const dg = s[1] - centroids[i][1];
        const db = s[2] - centroids[i][2];
        spreadSum += Math.sqrt(dr * dr + dg * dg + db * db);
        spreadCount++;
      }
    }
    const meanSpread = Math.max(4, spreadSum / Math.max(1, spreadCount));
    const separationRatio = Math.sqrt(minInterDistSq) / meanSpread;
    const colorSnr = Math.max(0, Math.min(255, Math.round(separationRatio * 36)));

    // 4. Classify interior data cells
    const positions = getDataPositions(N);
    const symbols = new Uint8Array(positions.length);
    for (let i = 0; i < positions.length; i++) {
      const { r, c } = positions[i];
      const rgb = sampleCellRgb(rgba, width, height, H, c, r);
      let bestColor = 0;
      let bestDistSq = Infinity;
      for (let k = 0; k < centroids.length; k++) {
        const dr = rgb[0] - centroids[k][0];
        const dg = rgb[1] - centroids[k][1];
        const db = rgb[2] - centroids[k][2];
        const dSq = dr * dr + dg * dg + db * db;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestColor = k;
        }
      }
      symbols[i] = bestColor;
    }

    // 5. Unpack symbols & RS-decode
    const rawCapacityBytes = Math.floor((positions.length * cfg.bitsPerCell) / 8);
    const { maxPlain, encodedLen } = computePlainCapacity(
      rawCapacityBytes,
      cfg.nsymPerBlock,
      cfg.maxDataPerBlock
    );

    const rsBytes = unpackSymbolsToBytes(symbols, cfg.bitsPerCell, encodedLen);
    const plain = rsInterleaveDecode(rsBytes, maxPlain, cfg.nsymPerBlock, cfg.maxDataPerBlock);
    if (!plain || plain[0] !== 0xa7) continue;

    const payloadLen = (plain[1] << 8) | plain[2];
    if (payloadLen === 0 || payloadLen > cfg.maxPayloadBytes || 6 + payloadLen > plain.length) {
      continue;
    }
    const expectedCrc = (plain[4 + payloadLen] << 8) | plain[5 + payloadLen];
    if (crc16(plain, 0, 4 + payloadLen) !== expectedCrc) continue;

    return {
      mode,
      payload: plain.slice(4, 4 + payloadLen),
      colorSnr,
    };
  }

  return null;
}

export function decodeColorGridFromImageData(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): ColorGridDecodeResult | ColorGridDecodeFailure | null {
  const luma = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    luma[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }

  const baseQuad = findCornerFinders(rgba, luma, width, height);
  if (!baseQuad) return null;

  // Try upright and rotated corner assignments in case the phone is rotated 90/180/270 deg
  for (let rot = 0; rot < 4; rot++) {
    const rotated: [Point2D, Point2D, Point2D, Point2D] = [
      baseQuad[rot],
      baseQuad[(rot + 1) % 4],
      baseQuad[(rot + 2) % 4],
      baseQuad[(rot + 3) % 4],
    ];
    const res = tryDecodeWithQuad(rgba, width, height, rotated);
    if (res) return res;
  }

  return null;
}
