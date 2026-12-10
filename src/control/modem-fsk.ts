import { BiquadFilter, ChirpSynchronizer, generateLinearChirp, goertzelPower } from '../audio/fft';
import { crc16 } from '../core/crc';
import { rsDecode, rsEncode } from '../core/rs';

export interface FskProfile {
  name: string;
  baseFreqHz: number;
  toneSpacingHz: number;
  bitsPerSymbol: 2 | 3 | 4; // 4-FSK, 8-FSK, 16-FSK
  chirpStartHz: number;
  chirpEndHz: number;
  chirpDurationSec: number;
  preGapSec: number;
  symbolSec: number;
  guardSec: number;
  nsymBody: number;
  bandpassCenterHz: number;
  bandpassQ: number;
  amplitude: number;
}

export const ULTRASONIC_CTRL_PROFILE: FskProfile = {
  name: 'ultrasonic-ctrl',
  baseFreqHz: 17500,
  toneSpacingHz: 250,
  bitsPerSymbol: 3, // 8 tones: 17500 .. 19250 Hz
  chirpStartHz: 17200,
  chirpEndHz: 19600,
  chirpDurationSec: 0.08,
  preGapSec: 0.014,
  symbolSec: 0.012,
  guardSec: 0.004,
  nsymBody: 8,
  bandpassCenterHz: 18400,
  bandpassQ: 4.0,
  amplitude: 0.72,
};

export const AUDIBLE_CTRL_PROFILE: FskProfile = {
  name: 'audible-ctrl',
  baseFreqHz: 2000,
  toneSpacingHz: 125,
  bitsPerSymbol: 4, // 16 tones: 2000 .. 3875 Hz
  chirpStartHz: 1800,
  chirpEndHz: 4000,
  chirpDurationSec: 0.08,
  preGapSec: 0.014,
  symbolSec: 0.016,
  guardSec: 0.004,
  nsymBody: 8,
  bandpassCenterHz: 2900,
  bandpassQ: 0.9,
  amplitude: 0.65,
};

export interface FskPacketResult {
  payload: Uint8Array;
  snrDb: number;
  chirpScore: number;
}

function bytesToSymbols(bytes: Uint8Array, bitsPerSymbol: 2 | 3 | 4): number[] {
  if (bitsPerSymbol === 4) {
    const out: number[] = [];
    for (let i = 0; i < bytes.length; i++) {
      out.push((bytes[i] >> 4) & 0x0f, bytes[i] & 0x0f);
    }
    return out;
  }
  if (bitsPerSymbol === 2) {
    const out: number[] = [];
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      out.push((b >> 6) & 3, (b >> 4) & 3, (b >> 2) & 3, b & 3);
    }
    return out;
  }

  // 3 bits per symbol (MSB-first)
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= 3) {
      bits -= 3;
      out.push((acc >> bits) & 0x07);
    }
  }
  if (bits > 0) {
    out.push((acc << (3 - bits)) & 0x07);
  }
  return out;
}

function symbolsToBytes(
  symbols: number[],
  bitsPerSymbol: 2 | 3 | 4,
  byteLength: number
): Uint8Array {
  const out = new Uint8Array(byteLength);
  if (bitsPerSymbol === 4) {
    for (let i = 0; i < byteLength; i++) {
      out[i] = ((symbols[i * 2] & 0x0f) << 4) | (symbols[i * 2 + 1] & 0x0f);
    }
    return out;
  }
  if (bitsPerSymbol === 2) {
    for (let i = 0; i < byteLength; i++) {
      const k = i * 4;
      out[i] =
        ((symbols[k] & 3) << 6) |
        ((symbols[k + 1] & 3) << 4) |
        ((symbols[k + 2] & 3) << 2) |
        (symbols[k + 3] & 3);
    }
    return out;
  }

  let acc = 0;
  let bits = 0;
  let idx = 0;
  for (let i = 0; i < symbols.length && idx < byteLength; i++) {
    acc = (acc << 3) | (symbols[i] & 0x07);
    bits += 3;
    if (bits >= 8) {
      bits -= 8;
      out[idx++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

export function symbolCountForBytes(byteLength: number, bitsPerSymbol: 2 | 3 | 4): number {
  return Math.ceil((byteLength * 8) / bitsPerSymbol);
}

export class FskModulator {
  readonly profile: FskProfile;

  constructor(profile: FskProfile) {
    this.profile = profile;
  }

  modulate(payload: Uint8Array, sampleRate: number): Float32Array {
    const p = this.profile;
    const maxPayload = 255 - 2 - p.nsymBody;
    if (payload.length === 0 || payload.length > maxPayload) {
      throw new Error(`FSK payload length must be 1..${maxPayload}, got ${payload.length}`);
    }

    const headerRaw = new Uint8Array([payload.length & 0xff, (payload.length ^ 0x5a) & 0xff]);
    const headerRs = rsEncode(headerRaw, 4); // 6 bytes

    const bodyWithCrc = new Uint8Array(payload.length + 2);
    bodyWithCrc.set(payload, 0);
    const c = crc16(payload);
    bodyWithCrc[payload.length] = (c >> 8) & 0xff;
    bodyWithCrc[payload.length + 1] = c & 0xff;
    const bodyRs = rsEncode(bodyWithCrc, p.nsymBody);

    const allSyms = [
      ...bytesToSymbols(headerRs, p.bitsPerSymbol),
      ...bytesToSymbols(bodyRs, p.bitsPerSymbol),
    ];

    const chirp = generateLinearChirp(
      p.chirpStartHz,
      p.chirpEndHz,
      p.chirpDurationSec,
      sampleRate,
      p.amplitude
    );
    const preGap = Math.round(p.preGapSec * sampleRate);
    const symLen = Math.round(p.symbolSec * sampleRate);
    const guardLen = Math.round(p.guardSec * sampleRate);
    const stride = symLen + guardLen;
    const tailPad = Math.round(0.02 * sampleRate);

    const totalSamples = chirp.length + preGap + allSyms.length * stride + tailPad;
    const out = new Float32Array(totalSamples);
    out.set(chirp, 0);

    const taper = Math.max(4, Math.min(Math.floor(symLen * 0.14), Math.round(0.002 * sampleRate)));
    let cursor = chirp.length + preGap;
    for (let s = 0; s < allSyms.length; s++) {
      const freq = p.baseFreqHz + allSyms[s] * p.toneSpacingHz;
      const w = (2 * Math.PI * freq) / sampleRate;
      for (let i = 0; i < symLen; i++) {
        let env = 1;
        if (i < taper) env = 0.5 * (1 - Math.cos((Math.PI * i) / taper));
        else if (i >= symLen - taper) {
          env = 0.5 * (1 - Math.cos((Math.PI * (symLen - 1 - i)) / taper));
        }
        out[cursor + i] = Math.sin(w * i) * env * p.amplitude;
      }
      cursor += stride;
    }

    return out;
  }
}

interface PendingFrame {
  chirpStartGlobal: number;
  chirpScore: number;
  dataStartGlobal: number;
  headerDecodedLen: number | null;
  bodySymsNeeded: number;
}

export class FskDemodulator {
  readonly profile: FskProfile;
  readonly sampleRate: number;
  private readonly onPacket: (pkt: FskPacketResult) => void;
  private readonly filter: BiquadFilter;
  private readonly sync: ChirpSynchronizer;
  private readonly preGapSamples: number;
  private readonly symLen: number;
  private readonly guardLen: number;
  private readonly stride: number;
  private readonly headerSyms: number;
  private readonly toneCount: number;

  private ringChunks: Float32Array[] = [];
  private ringStartGlobal = 0;
  private totalSamples = 0;
  private pending: PendingFrame[] = [];

  constructor(
    profile: FskProfile,
    sampleRate: number,
    onPacket: (pkt: FskPacketResult) => void
  ) {
    this.profile = profile;
    this.sampleRate = sampleRate;
    this.onPacket = onPacket;
    this.filter = BiquadFilter.bandpass(profile.bandpassCenterHz, profile.bandpassQ, sampleRate);
    this.sync = new ChirpSynchronizer(
      profile.chirpStartHz,
      profile.chirpEndHz,
      profile.chirpDurationSec,
      sampleRate,
      0.24
    );
    this.preGapSamples = Math.round(profile.preGapSec * sampleRate);
    this.symLen = Math.round(profile.symbolSec * sampleRate);
    this.guardLen = Math.round(profile.guardSec * sampleRate);
    this.stride = this.symLen + this.guardLen;
    this.headerSyms = symbolCountForBytes(6, profile.bitsPerSymbol);
    this.toneCount = 1 << profile.bitsPerSymbol;
  }

  push(rawSamples: Float32Array): void {
    const nyquistLimit = this.sampleRate * 0.49;
    if (this.profile.baseFreqHz + (this.toneCount - 1) * this.profile.toneSpacingHz >= nyquistLimit) {
      return;
    }

    const filtered = this.filter.processArray(rawSamples);
    this.ringChunks.push(filtered);
    this.totalSamples += filtered.length;

    const hits = this.sync.push(filtered);
    for (const hit of hits) {
      const dataStartGlobal = hit.chirpStartGlobal + this.sync.chirpLen + this.preGapSamples;
      this.pending.push({
        chirpStartGlobal: hit.chirpStartGlobal,
        chirpScore: hit.score,
        dataStartGlobal,
        headerDecodedLen: null,
        bodySymsNeeded: 0,
      });
    }

    this.processPending();
    this.pruneOldSamples();
  }

  flush(): void {
    // Feed zeros equivalent to one FFT window to flush buffered chirp correlation
    const pad = new Float32Array(Math.round(this.sampleRate * 0.25));
    this.push(pad);
  }

  private processPending(): void {
    const keep: PendingFrame[] = [];

    for (const frame of this.pending) {
      if (frame.headerDecodedLen === null) {
        const hdrEnd = frame.dataStartGlobal + this.headerSyms * this.stride;
        if (this.totalSamples < hdrEnd) {
          keep.push(frame);
          continue;
        }
        const hdrWindow = this.sliceGlobal(frame.dataStartGlobal, this.headerSyms * this.stride);
        if (!hdrWindow) continue;
        const decodedHdr = this.decodeHeader(hdrWindow);
        if (!decodedHdr) {
          continue; // False trigger or unreadable header
        }
        frame.headerDecodedLen = decodedHdr;
        const bodyBytes = decodedHdr + 2 + this.profile.nsymBody;
        frame.bodySymsNeeded = symbolCountForBytes(bodyBytes, this.profile.bitsPerSymbol);
      }

      const bodyStart = frame.dataStartGlobal + this.headerSyms * this.stride;
      const bodyEnd = bodyStart + frame.bodySymsNeeded * this.stride;
      if (this.totalSamples < bodyEnd) {
        keep.push(frame);
        continue;
      }

      const bodyWindow = this.sliceGlobal(bodyStart, frame.bodySymsNeeded * this.stride);
      if (!bodyWindow) continue;

      const result = this.decodeBody(bodyWindow, frame.headerDecodedLen);
      if (result) {
        this.onPacket({
          payload: result.payload,
          snrDb: result.snrDb,
          chirpScore: frame.chirpScore,
        });
      }
    }

    this.pending = keep;
  }

  private decodeSymbolWindow(
    samples: Float32Array,
    symbolCount: number
  ): { symbols: number[]; snrDb: number } {
    const symbols = new Array<number>(symbolCount);
    const skip = Math.max(2, Math.floor(this.symLen * 0.12));
    const winLen = Math.max(16, this.symLen - skip);

    let sigPowerSum = 0;
    let noisePowerSum = 0;

    for (let s = 0; s < symbolCount; s++) {
      const start = s * this.stride + skip;
      let bestTone = 0;
      let bestPow = -1;
      let totalPow = 0;

      for (let t = 0; t < this.toneCount; t++) {
        const freq = this.profile.baseFreqHz + t * this.profile.toneSpacingHz;
        const pow = goertzelPower(samples, start, winLen, freq, this.sampleRate);
        totalPow += pow;
        if (pow > bestPow) {
          bestPow = pow;
          bestTone = t;
        }
      }

      symbols[s] = bestTone;
      sigPowerSum += bestPow;
      noisePowerSum += Math.max(1e-12, (totalPow - bestPow) / Math.max(1, this.toneCount - 1));
    }

    const snrDb = 10 * Math.log10(Math.max(1e-12, sigPowerSum) / Math.max(1e-12, noisePowerSum));
    return { symbols, snrDb };
  }

  private decodeHeader(samples: Float32Array): number | null {
    const { symbols } = this.decodeSymbolWindow(samples, this.headerSyms);
    const raw6 = symbolsToBytes(symbols, this.profile.bitsPerSymbol, 6);
    const decoded = rsDecode(raw6, 4);
    if (!decoded || decoded.length !== 2) return null;
    if ((decoded[0] ^ 0x5a) !== decoded[1]) return null;
    const len = decoded[0];
    const maxPayload = 255 - 2 - this.profile.nsymBody;
    if (len === 0 || len > maxPayload) return null;
    return len;
  }

  private decodeBody(
    samples: Float32Array,
    payloadLen: number
  ): { payload: Uint8Array; snrDb: number } | null {
    const bodyBytesLen = payloadLen + 2 + this.profile.nsymBody;
    const symsCount = symbolCountForBytes(bodyBytesLen, this.profile.bitsPerSymbol);
    const { symbols, snrDb } = this.decodeSymbolWindow(samples, symsCount);
    const rsCodeword = symbolsToBytes(symbols, this.profile.bitsPerSymbol, bodyBytesLen);
    const decoded = rsDecode(rsCodeword, this.profile.nsymBody);
    if (!decoded || decoded.length !== payloadLen + 2) return null;

    const payload = decoded.subarray(0, payloadLen);
    const expectedCrc = (decoded[payloadLen] << 8) | decoded[payloadLen + 1];
    if (crc16(payload) !== expectedCrc) return null;

    return { payload: payload.slice(), snrDb };
  }

  private sliceGlobal(startGlobal: number, length: number): Float32Array | null {
    if (startGlobal < this.ringStartGlobal || startGlobal + length > this.totalSamples) {
      return null;
    }
    const out = new Float32Array(length);
    let outOff = 0;
    let chunkBase = this.ringStartGlobal;

    for (const chunk of this.ringChunks) {
      const chunkEnd = chunkBase + chunk.length;
      if (chunkEnd > startGlobal && chunkBase < startGlobal + length) {
        const copyStart = Math.max(0, startGlobal - chunkBase);
        const copyEnd = Math.min(chunk.length, startGlobal + length - chunkBase);
        const slice = chunk.subarray(copyStart, copyEnd);
        out.set(slice, outOff);
        outOff += slice.length;
      }
      chunkBase = chunkEnd;
      if (chunkBase >= startGlobal + length) break;
    }

    return outOff === length ? out : null;
  }

  private pruneOldSamples(): void {
    const minNeeded =
      this.pending.length > 0
        ? Math.min(...this.pending.map((f) => f.dataStartGlobal))
        : Math.max(0, this.totalSamples - this.sync.chirpLen * 2);

    while (
      this.ringChunks.length > 1 &&
      this.ringStartGlobal + this.ringChunks[0].length < minNeeded
    ) {
      const dropped = this.ringChunks.shift()!;
      this.ringStartGlobal += dropped.length;
    }
  }
}
