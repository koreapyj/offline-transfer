import { crc16 } from '../core/crc';
import { rsDecode, rsEncode } from '../core/rs';
import { BiquadFilter, ChirpSynchronizer, fft, generateLinearChirp, ifft } from './fft';

export interface OfdmProfile {
  name: string;
  fftSize: number;
  cpRatio: number; // e.g. 0.125 or 0.375
  minFreqHz: number;
  maxFreqHz: number;
  pilotSpacing: number;
  nsymRs: number;
  chirpStartHz: number;
  chirpEndHz: number;
  chirpDurationSec: number;
  preGapSec: number;
  amplitude: number;
}

export const OFDM_WIDE_PROFILE: OfdmProfile = {
  name: 'ofdm-wide',
  fftSize: 512,
  cpRatio: 0.125, // 64 samples @ 512 (~1.33 ms @ 48kHz)
  minFreqHz: 1100,
  maxFreqHz: 8800,
  pilotSpacing: 8,
  nsymRs: 24,
  chirpStartHz: 1100,
  chirpEndHz: 5200,
  chirpDurationSec: 0.07,
  preGapSec: 0.012,
  amplitude: 0.72,
};

export const OFDM_ROOM_PROFILE: OfdmProfile = {
  name: 'ofdm-room',
  fftSize: 512,
  cpRatio: 0.375, // 192 samples @ 512 (~4.0 ms @ 48kHz)
  minFreqHz: 1200,
  maxFreqHz: 5200,
  pilotSpacing: 6,
  nsymRs: 32,
  chirpStartHz: 1150,
  chirpEndHz: 4800,
  chirpDurationSec: 0.08,
  preGapSec: 0.014,
  amplitude: 0.72,
};

export interface OfdmPacketResult {
  payload: Uint8Array;
  snrDb: number;
  chirpScore: number;
}

interface SubcarrierLayout {
  fftSize: number;
  cpLen: number;
  symStride: number;
  activeBins: number[];
  pilotBins: number[];
  dataBins: number[];
  pilotSet: Set<number>;
}

function buildLayout(profile: OfdmProfile, sampleRate: number): SubcarrierLayout {
  const N = profile.fftSize;
  const cpLen = Math.round(N * profile.cpRatio);
  const maxAllowedHz = sampleRate * 0.44;
  const startBin = Math.max(4, Math.ceil((profile.minFreqHz * N) / sampleRate));
  const endBin = Math.min(N / 2 - 4, Math.floor((Math.min(profile.maxFreqHz, maxAllowedHz) * N) / sampleRate));

  const activeBins: number[] = [];
  const pilotBins: number[] = [];
  const dataBins: number[] = [];
  const pilotSet = new Set<number>();

  for (let k = startBin, idx = 0; k <= endBin; k++, idx++) {
    activeBins.push(k);
    if (idx % profile.pilotSpacing === 0) {
      pilotBins.push(k);
      pilotSet.add(k);
    } else {
      dataBins.push(k);
    }
  }

  if (dataBins.length < 8) {
    throw new Error(`Not enough OFDM data subcarriers at sampleRate=${sampleRate}`);
  }

  return {
    fftSize: N,
    cpLen,
    symStride: N + cpLen,
    activeBins,
    pilotBins,
    dataBins,
    pilotSet,
  };
}

// Deterministic QPSK training reference phases per bin
function getTrainingSymbol(bin: number): [number, number] {
  const angle = ((bin * 73 + 19) & 3) * (Math.PI / 2) + Math.PI / 4;
  return [Math.cos(angle), Math.sin(angle)];
}

// Gray-coded DQPSK phase steps: 00 -> 0, 01 -> pi/2, 11 -> pi, 10 -> 3pi/2
const DQPSK_ANGLES = [0, Math.PI / 2, (3 * Math.PI) / 2, Math.PI];

function bytesToDibits(bytes: Uint8Array): number[] {
  const out = new Array<number>(bytes.length * 4);
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out[i * 4] = (b >> 6) & 3;
    out[i * 4 + 1] = (b >> 4) & 3;
    out[i * 4 + 2] = (b >> 2) & 3;
    out[i * 4 + 3] = b & 3;
  }
  return out;
}

function dibitsToBytes(dibits: number[], byteCount: number): Uint8Array {
  const out = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i++) {
    const k = i * 4;
    out[i] =
      ((dibits[k] & 3) << 6) |
      ((dibits[k + 1] & 3) << 4) |
      ((dibits[k + 2] & 3) << 2) |
      (dibits[k + 3] & 3);
  }
  return out;
}

function decisionDqpsk(re: number, im: number): { dibit: number; errSq: number; sigSq: number } {
  const mag = Math.hypot(re, im);
  if (mag < 1e-12) return { dibit: 0, errSq: 1, sigSq: 1e-12 };
  const nr = re / mag;
  const ni = im / mag;

  // Gray mapping:
  // 00 -> (1, 0), 01 -> (0, 1), 10 -> (0, -1), 11 -> (-1, 0)
  if (Math.abs(nr) >= Math.abs(ni)) {
    if (nr >= 0) {
      const dr = nr - 1;
      const di = ni;
      return { dibit: 0, errSq: dr * dr + di * di, sigSq: 1 };
    } else {
      const dr = nr + 1;
      const di = ni;
      return { dibit: 3, errSq: dr * dr + di * di, sigSq: 1 };
    }
  } else {
    if (ni >= 0) {
      const dr = nr;
      const di = ni - 1;
      return { dibit: 1, errSq: dr * dr + di * di, sigSq: 1 };
    } else {
      const dr = nr;
      const di = ni + 1;
      return { dibit: 2, errSq: dr * dr + di * di, sigSq: 1 };
    }
  }
}

export class OfdmModulator {
  readonly profile: OfdmProfile;

  constructor(profile: OfdmProfile) {
    this.profile = profile;
  }

  modulate(payload: Uint8Array, sampleRate: number): Float32Array {
    const p = this.profile;
    const maxPayload = 255 - 2 - p.nsymRs;
    if (payload.length === 0 || payload.length > maxPayload) {
      throw new Error(`OFDM payload length must be 1..${maxPayload}, got ${payload.length}`);
    }

    const layout = buildLayout(p, sampleRate);
    const hdrRs = rsEncode(new Uint8Array([payload.length, payload.length ^ 0x5a]), 4); // 6 bytes
    const bodyWithCrc = new Uint8Array(payload.length + 2);
    bodyWithCrc.set(payload, 0);
    const c = crc16(payload);
    bodyWithCrc[payload.length] = (c >> 8) & 0xff;
    bodyWithCrc[payload.length + 1] = c & 0xff;
    const bodyRs = rsEncode(bodyWithCrc, p.nsymRs);

    const headerSyms = Math.ceil((hdrRs.length * 4) / layout.dataBins.length);
    const bodySyms = Math.ceil((bodyRs.length * 4) / layout.dataBins.length);
    const totalDataSyms = headerSyms + bodySyms;

    const hdrDibits = bytesToDibits(hdrRs);
    const bodyDibits = bytesToDibits(bodyRs);

    const chirp = generateLinearChirp(
      p.chirpStartHz,
      p.chirpEndHz,
      p.chirpDurationSec,
      sampleRate,
      p.amplitude
    );
    const preGap = Math.round(p.preGapSec * sampleRate);
    const tailPad = Math.round(0.02 * sampleRate);
    const totalSamples =
      chirp.length + preGap + (1 + totalDataSyms) * layout.symStride + tailPad;
    const out = new Float32Array(totalSamples);
    out.set(chirp, 0);

    // Current complex constellation state per active bin (starts at training reference)
    const stateRe = new Float64Array(layout.fftSize / 2);
    const stateIm = new Float64Array(layout.fftSize / 2);
    for (const bin of layout.activeBins) {
      const [tr, ti] = getTrainingSymbol(bin);
      stateRe[bin] = tr;
      stateIm[bin] = ti;
    }

    const N = layout.fftSize;
    const normScale = (p.amplitude * N) / Math.sqrt(layout.activeBins.length * 2.2);

    const synthesizeSymbol = (destOffset: number) => {
      const re = new Float64Array(N);
      const im = new Float64Array(N);
      for (const k of layout.activeBins) {
        re[k] = stateRe[k];
        im[k] = stateIm[k];
        re[N - k] = stateRe[k];
        im[N - k] = -stateIm[k];
      }
      ifft(re, im);

      // Extract real time-domain signal, prepend cyclic prefix, soft-clip at +/-0.95
      const sym = new Float32Array(layout.symStride);
      for (let i = 0; i < layout.cpLen; i++) {
        const v = re[N - layout.cpLen + i] * normScale;
        sym[i] = Math.max(-0.95, Math.min(0.95, v));
      }
      for (let i = 0; i < N; i++) {
        const v = re[i] * normScale;
        sym[layout.cpLen + i] = Math.max(-0.95, Math.min(0.95, v));
      }

      // Tiny 8-sample boundary crossfade to keep spectrum compact
      const edge = 6;
      for (let i = 0; i < edge; i++) {
        const w = (i + 1) / (edge + 1);
        sym[i] *= w;
        sym[layout.symStride - 1 - i] *= w;
      }

      out.set(sym, destOffset);
    };

    let cursor = chirp.length + preGap;
    // Symbol 0: training reference symbol
    synthesizeSymbol(cursor);
    cursor += layout.symStride;

    // Header symbols then Body symbols
    const writeSection = (dibits: number[], symCount: number) => {
      let dIdx = 0;
      for (let s = 0; s < symCount; s++) {
        for (const bin of layout.dataBins) {
          const dibit = dIdx < dibits.length ? dibits[dIdx++] : 0;
          const ang = DQPSK_ANGLES[dibit];
          const cosA = Math.cos(ang);
          const sinA = Math.sin(ang);
          const prevR = stateRe[bin];
          const prevI = stateIm[bin];
          stateRe[bin] = prevR * cosA - prevI * sinA;
          stateIm[bin] = prevR * sinA + prevI * cosA;
        }
        synthesizeSymbol(cursor);
        cursor += layout.symStride;
      }
    };

    writeSection(hdrDibits, headerSyms);
    writeSection(bodyDibits, bodySyms);

    return out;
  }
}

interface PendingOfdmFrame {
  chirpStartGlobal: number;
  chirpScore: number;
  ofdmStartGlobal: number;
  headerDecodedLen: number | null;
  totalDataSyms: number;
}

export class OfdmDemodulator {
  readonly profile: OfdmProfile;
  readonly sampleRate: number;
  private readonly layout: SubcarrierLayout;
  private readonly onPacket: (pkt: OfdmPacketResult) => void;
  private readonly filter: BiquadFilter;
  private readonly sync: ChirpSynchronizer;
  private readonly preGapSamples: number;
  private readonly headerSyms: number;

  private ringChunks: Float32Array[] = [];
  private ringStartGlobal = 0;
  private totalSamples = 0;
  private pending: PendingOfdmFrame[] = [];

  constructor(
    profile: OfdmProfile,
    sampleRate: number,
    onPacket: (pkt: OfdmPacketResult) => void
  ) {
    this.profile = profile;
    this.sampleRate = sampleRate;
    this.layout = buildLayout(profile, sampleRate);
    this.onPacket = onPacket;
    this.filter = BiquadFilter.highpass(Math.max(400, profile.minFreqHz * 0.65), 0.707, sampleRate);
    this.sync = new ChirpSynchronizer(
      profile.chirpStartHz,
      profile.chirpEndHz,
      profile.chirpDurationSec,
      sampleRate,
      0.24
    );
    this.preGapSamples = Math.round(profile.preGapSec * sampleRate);
    this.headerSyms = Math.ceil((6 * 4) / this.layout.dataBins.length);
  }

  push(rawSamples: Float32Array): void {
    const filtered = this.filter.processArray(rawSamples);
    this.ringChunks.push(filtered);
    this.totalSamples += filtered.length;

    const hits = this.sync.push(filtered);
    for (const hit of hits) {
      const ofdmStartGlobal = hit.chirpStartGlobal + this.sync.chirpLen + this.preGapSamples;
      this.pending.push({
        chirpStartGlobal: hit.chirpStartGlobal,
        chirpScore: hit.score,
        ofdmStartGlobal,
        headerDecodedLen: null,
        totalDataSyms: 0,
      });
    }

    this.processPending();
    this.pruneOldSamples();
  }

  flush(): void {
    const pad = new Float32Array(Math.round(this.sampleRate * 0.25));
    this.push(pad);
  }

  private processPending(): void {
    const keep: PendingOfdmFrame[] = [];
    const stride = this.layout.symStride;

    for (const frame of this.pending) {
      if (frame.headerDecodedLen === null) {
        const hdrEnd = frame.ofdmStartGlobal + (1 + this.headerSyms) * stride;
        if (this.totalSamples < hdrEnd) {
          keep.push(frame);
          continue;
        }
        const len = this.tryDecodeHeader(frame.ofdmStartGlobal);
        if (len === null) continue;
        frame.headerDecodedLen = len;
        const bodyBytes = len + 2 + this.profile.nsymRs;
        const bodySyms = Math.ceil((bodyBytes * 4) / this.layout.dataBins.length);
        frame.totalDataSyms = this.headerSyms + bodySyms;
      }

      const frameEnd = frame.ofdmStartGlobal + (1 + frame.totalDataSyms) * stride;
      if (this.totalSamples < frameEnd) {
        keep.push(frame);
        continue;
      }

      const result = this.tryDecodeFull(frame.ofdmStartGlobal, frame.headerDecodedLen, frame.totalDataSyms);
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

  private extractSymbolSpectrum(symGlobalStart: number): { re: Float64Array; im: Float64Array } | null {
    const N = this.layout.fftSize;
    // Slice at 70% of Cyclic Prefix to reject multipath reverb spillover while keeping drift margin
    const fftOffset = Math.floor(this.layout.cpLen * 0.7);
    const slice = this.sliceGlobal(symGlobalStart + fftOffset, N);
    if (!slice) return null;
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = slice[i];
    fft(re, im);
    return { re, im };
  }

  private demodulateSymbols(
    ofdmStartGlobal: number,
    numDataSyms: number
  ): { dibits: number[]; snrDb: number } | null {
    const stride = this.layout.symStride;
    const prev = this.extractSymbolSpectrum(ofdmStartGlobal);
    if (!prev) return null;

    let prevRe = prev.re;
    let prevIm = prev.im;
    const dibits: number[] = [];
    let errSum = 0;
    let sigSum = 0;

    for (let s = 1; s <= numDataSyms; s++) {
      const cur = this.extractSymbolSpectrum(ofdmStartGlobal + s * stride);
      if (!cur) return null;

      // Estimate common differential phase drift across pilot bins (clock drift compensation)
      let pilotSumRe = 0;
      let pilotSumIm = 0;
      for (const pBin of this.layout.pilotBins) {
        const cR = cur.re[pBin];
        const cI = cur.im[pBin];
        const pR = prevRe[pBin];
        const pI = prevIm[pBin];
        pilotSumRe += cR * pR + cI * pI;
        pilotSumIm += cI * pR - cR * pI;
      }
      const pMag = Math.hypot(pilotSumRe, pilotSumIm);
      const corrRe = pMag > 1e-9 ? pilotSumRe / pMag : 1;
      const corrIm = pMag > 1e-9 ? -pilotSumIm / pMag : 0; // conjugate to derotate

      for (const dBin of this.layout.dataBins) {
        const cR = cur.re[dBin];
        const cI = cur.im[dBin];
        const pR = prevRe[dBin];
        const pI = prevIm[dBin];
        // Differential product cur * conj(prev)
        const diffR = cR * pR + cI * pI;
        const diffI = cI * pR - cR * pI;
        // Apply pilot phase drift derotation
        const derotR = diffR * corrRe - diffI * corrIm;
        const derotI = diffR * corrIm + diffI * corrRe;

        const dec = decisionDqpsk(derotR, derotI);
        dibits.push(dec.dibit);
        errSum += dec.errSq;
        sigSum += dec.sigSq;
      }

      prevRe = cur.re;
      prevIm = cur.im;
    }

    const snrDb = 10 * Math.log10(Math.max(1e-9, sigSum) / Math.max(1e-9, errSum));
    return { dibits, snrDb };
  }

  private tryDecodeHeader(ofdmStartGlobal: number): number | null {
    const res = this.demodulateSymbols(ofdmStartGlobal, this.headerSyms);
    if (!res) return null;
    const raw6 = dibitsToBytes(res.dibits, 6);
    const decoded = rsDecode(raw6, 4);
    if (!decoded || decoded.length !== 2) return null;
    if ((decoded[0] ^ 0x5a) !== decoded[1]) return null;
    const len = decoded[0];
    const maxPayload = 255 - 2 - this.profile.nsymRs;
    if (len === 0 || len > maxPayload) return null;
    return len;
  }

  private tryDecodeFull(
    ofdmStartGlobal: number,
    payloadLen: number,
    totalDataSyms: number
  ): { payload: Uint8Array; snrDb: number } | null {
    const res = this.demodulateSymbols(ofdmStartGlobal, totalDataSyms);
    if (!res) return null;
    const hdrDibitsCount = this.headerSyms * this.layout.dataBins.length;
    const bodyDibits = res.dibits.slice(hdrDibitsCount);
    const bodyRsLen = payloadLen + 2 + this.profile.nsymRs;
    const rsCodeword = dibitsToBytes(bodyDibits, bodyRsLen);
    const decoded = rsDecode(rsCodeword, this.profile.nsymRs);
    if (!decoded || decoded.length !== payloadLen + 2) return null;

    const payload = decoded.subarray(0, payloadLen);
    const expectedCrc = (decoded[payloadLen] << 8) | decoded[payloadLen + 1];
    if (crc16(payload) !== expectedCrc) return null;

    return { payload: payload.slice(), snrDb: res.snrDb };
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
        ? Math.min(...this.pending.map((f) => f.ofdmStartGlobal))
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
