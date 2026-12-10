export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  if (n <= 1) return;
  if ((n & (n - 1)) !== 0) {
    throw new Error(`FFT size must be a power of 2, got ${n}`);
  }

  // Bit-reversal permutation
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      const ti = im[i];
      re[i] = re[j];
      im[i] = im[j];
      re[j] = tr;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angleStep = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angleStep);
    const wStepIm = Math.sin(angleStep);

    for (let start = 0; start < n; start += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const idx1 = start + k;
        const idx2 = idx1 + half;
        const tRe = wRe * re[idx2] - wIm * im[idx2];
        const tIm = wRe * im[idx2] + wIm * re[idx2];
        re[idx2] = re[idx1] - tRe;
        im[idx2] = im[idx1] - tIm;
        re[idx1] += tRe;
        im[idx1] += tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

export function ifft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fft(re, im);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    re[i] *= invN;
    im[i] = -im[i] * invN;
  }
}

export function goertzelPower(
  samples: Float32Array | Float64Array,
  start: number,
  length: number,
  freqHz: number,
  sampleRate: number
): number {
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  const end = start + length;
  for (let i = start; i < end; i++) {
    const s0 = samples[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return power > 0 ? power : 0;
}

export function generateLinearChirp(
  f0: number,
  f1: number,
  durationSec: number,
  sampleRate: number,
  amplitude = 0.85
): Float32Array {
  const n = Math.max(64, Math.round(durationSec * sampleRate));
  const out = new Float32Array(n);
  const taper = Math.max(8, Math.floor(n * 0.08));
  const k = (f1 - f0) / durationSec;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + 0.5 * k * t * t);
    let win = 1;
    if (i < taper) win = 0.5 * (1 - Math.cos((Math.PI * i) / taper));
    else if (i >= n - taper) win = 0.5 * (1 - Math.cos((Math.PI * (n - 1 - i)) / taper));
    out[i] = Math.sin(phase) * win * amplitude;
  }
  return out;
}

export function generateComplexAnalyticChirp(
  f0: number,
  f1: number,
  durationSec: number,
  sampleRate: number
): { re: Float64Array; im: Float64Array; energy: number } {
  const n = Math.max(64, Math.round(durationSec * sampleRate));
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const taper = Math.max(8, Math.floor(n * 0.08));
  const k = (f1 - f0) / durationSec;
  let energy = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + 0.5 * k * t * t);
    let win = 1;
    if (i < taper) win = 0.5 * (1 - Math.cos((Math.PI * i) / taper));
    else if (i >= n - taper) win = 0.5 * (1 - Math.cos((Math.PI * (n - 1 - i)) / taper));
    re[i] = Math.cos(phase) * win;
    im[i] = Math.sin(phase) * win;
    energy += re[i] * re[i] + im[i] * im[i];
  }
  return { re, im, energy };
}

export class BiquadFilter {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  static bandpass(centerHz: number, q: number, sampleRate: number): BiquadFilter {
    const f = new BiquadFilter();
    const w0 = (2 * Math.PI * Math.min(centerHz, sampleRate * 0.48)) / sampleRate;
    const alpha = Math.sin(w0) / (2 * q);
    const cosw0 = Math.cos(w0);
    const a0 = 1 + alpha;
    f.b0 = alpha / a0;
    f.b1 = 0;
    f.b2 = -alpha / a0;
    f.a1 = (-2 * cosw0) / a0;
    f.a2 = (1 - alpha) / a0;
    return f;
  }

  static highpass(cutoffHz: number, q: number, sampleRate: number): BiquadFilter {
    const f = new BiquadFilter();
    const w0 = (2 * Math.PI * Math.min(cutoffHz, sampleRate * 0.48)) / sampleRate;
    const alpha = Math.sin(w0) / (2 * q);
    const cosw0 = Math.cos(w0);
    const a0 = 1 + alpha;
    f.b0 = ((1 + cosw0) / 2) / a0;
    f.b1 = -(1 + cosw0) / a0;
    f.b2 = ((1 + cosw0) / 2) / a0;
    f.a1 = (-2 * cosw0) / a0;
    f.a2 = (1 - alpha) / a0;
    return f;
  }

  processSample(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }

  processArray(input: Float32Array): Float32Array {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = this.processSample(input[i]);
    }
    return out;
  }

  reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
}

export class ChirpSynchronizer {
  readonly chirpLen: number;
  private readonly fftSize: number;
  private readonly hopSize: number;
  private readonly refFftRe: Float64Array;
  private readonly refFftIm: Float64Array;
  private readonly chirpEnergy: number;
  private readonly buf: Float32Array;
  private bufFilled = 0;
  private totalSamplesSeen = 0;
  private readonly threshold: number;
  private cooldownUntil = 0;

  constructor(
    f0: number,
    f1: number,
    durationSec: number,
    sampleRate: number,
    threshold = 0.26
  ) {
    const chirp = generateComplexAnalyticChirp(f0, f1, durationSec, sampleRate);
    this.chirpLen = chirp.re.length;
    this.chirpEnergy = chirp.energy;
    this.threshold = threshold;

    let size = 1024;
    while (size < this.chirpLen * 2) size <<= 1;
    this.fftSize = size;
    this.hopSize = size - this.chirpLen + 1;
    this.buf = new Float32Array(size);

    // Prepare conjugated time-reversed reference FFT for cross-correlation:
    // corr[t] = sum_n x[t+n] * conj(c[n]) -> IFFT(FFT(x) * conj(FFT(c)))
    this.refFftRe = new Float64Array(size);
    this.refFftIm = new Float64Array(size);
    this.refFftRe.set(chirp.re, 0);
    this.refFftIm.set(chirp.im, 0);
    fft(this.refFftRe, this.refFftIm);
    for (let i = 0; i < size; i++) {
      this.refFftIm[i] = -this.refFftIm[i];
    }
  }

  /**
   * Feeds new filtered samples and returns global sample indices where chirp peaks start
   * (pointing to the FIRST sample of the detected chirp).
   */
  push(samples: Float32Array): Array<{ chirpStartGlobal: number; score: number }> {
    const detections: Array<{ chirpStartGlobal: number; score: number }> = [];
    let offset = 0;

    while (offset < samples.length) {
      const space = this.fftSize - this.bufFilled;
      const take = Math.min(space, samples.length - offset);
      this.buf.set(samples.subarray(offset, offset + take), this.bufFilled);
      this.bufFilled += take;
      offset += take;

      if (this.bufFilled === this.fftSize) {
        const blockStartGlobal = this.totalSamplesSeen;
        this.processFullBuffer(blockStartGlobal, detections);
        // Shift overlap by hopSize
        const overlap = this.fftSize - this.hopSize;
        this.buf.copyWithin(0, this.hopSize);
        this.bufFilled = overlap;
        this.totalSamplesSeen += this.hopSize;
      }
    }

    return detections;
  }

  private processFullBuffer(
    blockStartGlobal: number,
    detections: Array<{ chirpStartGlobal: number; score: number }>
  ): void {
    const xRe = new Float64Array(this.fftSize);
    const xIm = new Float64Array(this.fftSize);
    const prefixSq = new Float64Array(this.fftSize + 1);
    for (let i = 0; i < this.fftSize; i++) {
      const v = this.buf[i];
      xRe[i] = v;
      prefixSq[i + 1] = prefixSq[i] + v * v;
    }

    fft(xRe, xIm);
    for (let i = 0; i < this.fftSize; i++) {
      const aRe = xRe[i];
      const aIm = xIm[i];
      const bRe = this.refFftRe[i];
      const bIm = this.refFftIm[i];
      xRe[i] = aRe * bRe - aIm * bIm;
      xIm[i] = aRe * bIm + aIm * bRe;
    }
    ifft(xRe, xIm);

    const validLen = this.hopSize;
    let bestIdx = -1;
    let bestScore = 0;
    const minEnergy = 1e-6 * this.chirpLen;

    for (let t = 0; t < validLen; t++) {
      const sigE = prefixSq[t + this.chirpLen] - prefixSq[t];
      if (sigE < minEnergy) continue;
      // Since real input energy is half analytic energy, scale normalized correlation by 2
      const corrMagSq = xRe[t] * xRe[t] + xIm[t] * xIm[t];
      const score = (2 * corrMagSq) / (sigE * this.chirpEnergy);
      if (score >= this.threshold && score > bestScore) {
        const globalPos = blockStartGlobal + t;
        if (globalPos >= this.cooldownUntil) {
          bestScore = score;
          bestIdx = t;
        }
      }
    }

    if (bestIdx >= 0) {
      // Refine exact peak locally around bestIdx
      let peakIdx = bestIdx;
      let peakScore = bestScore;
      const searchLo = Math.max(0, bestIdx - 32);
      const searchHi = Math.min(validLen - 1, bestIdx + 32);
      for (let t = searchLo; t <= searchHi; t++) {
        const sigE = prefixSq[t + this.chirpLen] - prefixSq[t];
        if (sigE < minEnergy) continue;
        const score = (2 * (xRe[t] * xRe[t] + xIm[t] * xIm[t])) / (sigE * this.chirpEnergy);
        if (score > peakScore) {
          peakScore = score;
          peakIdx = t;
        }
      }

      const chirpStartGlobal = blockStartGlobal + peakIdx;
      if (chirpStartGlobal >= this.cooldownUntil) {
        this.cooldownUntil = chirpStartGlobal + this.chirpLen;
        detections.push({ chirpStartGlobal, score: Math.min(1, peakScore) });
      }
    }
  }
}
