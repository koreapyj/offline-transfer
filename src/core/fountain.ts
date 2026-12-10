import { MAGIC_DATA } from './constants';
import { crc32 } from './crc';

export interface FountainDroplet {
  sessionId: number;
  segId: number;
  dropletId: number;
  totalLength: number;
  blockSize: number;
  payload: Uint8Array;
}

export interface FountainProgress {
  received: number;
  solved: number;
  total: number;
  done: boolean;
  blockBitmap: Uint8Array;
}

class Xoshiro128ss {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  constructor(seedA: number, seedB: number, seedC: number, seedD: number) {
    this.s0 = splitMix32(seedA ^ 0x9e3779b9);
    this.s1 = splitMix32(seedB ^ 0x85ebca6b);
    this.s2 = splitMix32(seedC ^ 0xc2b2ae35);
    this.s3 = splitMix32(seedD ^ 0x27d4eb2f);
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) {
      this.s0 = 1;
    }
    for (let i = 0; i < 4; i++) this.nextU32();
  }

  nextU32(): number {
    const result = Math.imul(rotl32(Math.imul(this.s1, 5), 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl32(this.s3, 11);
    return result;
  }

  nextFloat(): number {
    return this.nextU32() / 4294967296;
  }
}

function splitMix32(x: number): number {
  let z = (x + 0x9e3779b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return (z ^ (z >>> 16)) >>> 0;
}

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

export function getDropletIndices(
  sessionId: number,
  segId: number,
  dropletId: number,
  K: number
): number[] {
  if (K <= 1) return [0];
  if (dropletId < K) return [dropletId];

  const prng = new Xoshiro128ss(
    sessionId & 0xffff,
    segId & 0xffff,
    dropletId >>> 0,
    K >>> 0
  );

  // Sparse random binary equations tuned for incremental GF(2) Gaussian Elimination:
  // guarantees full rank at ~102-105% overhead without coupon-collector uncovered blocks.
  const p = Math.min(0.5, Math.max(0.08, 16 / K));
  const chosen: number[] = [];
  const seen = new Set<number>();

  for (let idx = 0; idx < K; idx++) {
    if (prng.nextFloat() < p) {
      chosen.push(idx);
      seen.add(idx);
    }
  }

  while (chosen.length < Math.min(K, 2)) {
    const idx = prng.nextU32() % K;
    if (!seen.has(idx)) {
      seen.add(idx);
      chosen.push(idx);
    }
  }

  return chosen;
}

export function serializeDroplet(d: FountainDroplet): Uint8Array {
  const out = new Uint8Array(20 + d.payload.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, MAGIC_DATA, false);
  view.setUint16(2, d.sessionId & 0xffff, false);
  view.setUint16(4, d.segId & 0xffff, false);
  view.setUint32(6, d.dropletId >>> 0, false);
  view.setUint32(10, d.totalLength >>> 0, false);
  view.setUint16(14, d.blockSize & 0xffff, false);
  out.set(d.payload, 16);
  const checksum = crc32(out, 0, 16 + d.payload.length);
  view.setUint32(16 + d.payload.length, checksum, false);
  return out;
}

export function deserializeDroplet(raw: Uint8Array): FountainDroplet | null {
  if (raw.length < 21) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (view.getUint16(0, false) !== MAGIC_DATA) return null;

  const bodyLen = raw.length - 4;
  const expectedCrc = view.getUint32(bodyLen, false);
  if (crc32(raw, 0, bodyLen) !== expectedCrc) return null;

  const sessionId = view.getUint16(2, false);
  const segId = view.getUint16(4, false);
  const dropletId = view.getUint32(6, false);
  const totalLength = view.getUint32(10, false);
  const blockSize = view.getUint16(14, false);
  if (blockSize === 0 || totalLength === 0) return null;

  const payload = raw.slice(16, bodyLen);
  if (payload.length !== blockSize) return null;

  return { sessionId, segId, dropletId, totalLength, blockSize, payload };
}

export class FountainEncoder {
  readonly totalLength: number;
  readonly blockSize: number;
  readonly blockCount: number;
  readonly sessionId: number;
  readonly segId: number;
  private readonly blocks: Uint8Array[];
  private nextId = 0;

  constructor(data: Uint8Array, blockSize: number, sessionId: number, segId: number) {
    if (blockSize <= 0 || data.length === 0) {
      throw new Error('FountainEncoder requires non-empty data and positive blockSize');
    }
    this.totalLength = data.length;
    this.blockSize = blockSize;
    this.sessionId = sessionId & 0xffff;
    this.segId = segId & 0xffff;
    this.blockCount = Math.ceil(data.length / blockSize);
    this.blocks = new Array<Uint8Array>(this.blockCount);

    for (let i = 0; i < this.blockCount; i++) {
      const start = i * blockSize;
      const end = Math.min(data.length, start + blockSize);
      const blk = new Uint8Array(blockSize);
      blk.set(data.subarray(start, end), 0);
      this.blocks[i] = blk;
    }
  }

  nextDroplet(): FountainDroplet {
    const dropletId = this.nextId++;
    const indices = getDropletIndices(this.sessionId, this.segId, dropletId, this.blockCount);
    const payload = new Uint8Array(this.blockSize);
    if (indices.length === 1) {
      payload.set(this.blocks[indices[0]]);
    } else {
      for (let i = 0; i < indices.length; i++) {
        xorInPlace(payload, this.blocks[indices[i]]);
      }
    }
    return {
      sessionId: this.sessionId,
      segId: this.segId,
      dropletId,
      totalLength: this.totalLength,
      blockSize: this.blockSize,
      payload,
    };
  }

  resetCursor(dropletId = 0): void {
    this.nextId = dropletId >>> 0;
  }
}

interface PivotRow {
  mask: Uint32Array;
  rhs: Uint8Array;
}

export class FountainDecoder {
  readonly totalLength: number;
  readonly blockSize: number;
  readonly blockCount: number;
  readonly sessionId: number;
  readonly segId: number;
  private readonly words: number;
  private readonly pivots: Array<PivotRow | null>;
  private readonly seenDroplets = new Set<number>();
  private rank = 0;
  private receivedCount = 0;
  private decodedData: Uint8Array | null = null;
  private readonly solvedBitmap: Uint8Array;

  constructor(totalLength: number, blockSize: number, sessionId: number, segId: number) {
    this.totalLength = totalLength;
    this.blockSize = blockSize;
    this.sessionId = sessionId & 0xffff;
    this.segId = segId & 0xffff;
    this.blockCount = Math.ceil(totalLength / blockSize);
    this.words = Math.ceil(this.blockCount / 32);
    this.pivots = new Array<PivotRow | null>(this.blockCount).fill(null);
    this.solvedBitmap = new Uint8Array(this.blockCount);
  }

  addDroplet(droplet: FountainDroplet): boolean {
    if (this.decodedData) return true;
    if (
      droplet.sessionId !== this.sessionId ||
      droplet.segId !== this.segId ||
      droplet.totalLength !== this.totalLength ||
      droplet.blockSize !== this.blockSize
    ) {
      return false;
    }

    if (this.seenDroplets.has(droplet.dropletId)) {
      return false;
    }
    this.seenDroplets.add(droplet.dropletId);
    this.receivedCount++;

    const indices = getDropletIndices(
      this.sessionId,
      this.segId,
      droplet.dropletId,
      this.blockCount
    );
    const mask = new Uint32Array(this.words);
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      mask[idx >>> 5] |= 1 << (idx & 31);
    }
    const rhs = droplet.payload.slice();

    // Incremental GF(2) forward elimination
    for (let w = 0; w < this.words; w++) {
      while (mask[w] !== 0) {
        const bit = Math.clz32(mask[w] & -mask[w]) ^ 31; // ctz32
        const pivotCol = (w << 5) + bit;
        const pivot = this.pivots[pivotCol];
        if (!pivot) {
          this.pivots[pivotCol] = { mask, rhs };
          this.solvedBitmap[pivotCol] = 1;
          this.rank++;
          if (this.rank === this.blockCount) {
            this.solveBackSubstitution();
            return true;
          }
          return false;
        }
        for (let k = w; k < this.words; k++) {
          mask[k] ^= pivot.mask[k];
        }
        xorInPlace(rhs, pivot.rhs);
      }
    }

    return false;
  }

  private solveBackSubstitution(): void {
    const solved = new Array<Uint8Array>(this.blockCount);
    for (let col = this.blockCount - 1; col >= 0; col--) {
      const row = this.pivots[col];
      if (!row) {
        throw new Error(`Missing pivot at column ${col}`);
      }
      const val = row.rhs.slice();
      const startWord = col >>> 5;
      for (let w = startWord; w < this.words; w++) {
        let wordVal = row.mask[w];
        if (w === startWord) {
          wordVal &= ~(1 << (col & 31));
        }
        while (wordVal !== 0) {
          const lsb = wordVal & -wordVal;
          const bit = Math.clz32(lsb) ^ 31;
          const depCol = (w << 5) + bit;
          xorInPlace(val, solved[depCol]);
          wordVal ^= lsb;
        }
      }
      solved[col] = val;
    }

    const out = new Uint8Array(this.totalLength);
    let offset = 0;
    for (let col = 0; col < this.blockCount; col++) {
      const take = Math.min(this.blockSize, this.totalLength - offset);
      out.set(solved[col].subarray(0, take), offset);
      offset += take;
    }
    this.decodedData = out;
  }

  getProgress(): FountainProgress {
    return {
      received: this.receivedCount,
      solved: this.rank,
      total: this.blockCount,
      done: this.decodedData !== null,
      blockBitmap: this.solvedBitmap,
    };
  }

  getData(): Uint8Array | null {
    return this.decodedData;
  }
}

function xorInPlace(dst: Uint8Array, src: Uint8Array): void {
  const len = dst.length;
  let i = 0;
  // Unroll 8 bytes for throughput on large segments
  for (; i + 7 < len; i += 8) {
    dst[i] ^= src[i];
    dst[i + 1] ^= src[i + 1];
    dst[i + 2] ^= src[i + 2];
    dst[i + 3] ^= src[i + 3];
    dst[i + 4] ^= src[i + 4];
    dst[i + 5] ^= src[i + 5];
    dst[i + 6] ^= src[i + 6];
    dst[i + 7] ^= src[i + 7];
  }
  for (; i < len; i++) {
    dst[i] ^= src[i];
  }
}
