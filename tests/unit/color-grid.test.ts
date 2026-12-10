import { describe, expect, it } from 'vitest';
import {
  decodeColorGridFromImageData,
  encodeColorGridFrame,
  renderColorGridToImageData,
} from '../../src/optical/color-grid';

function distortImageData(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  opts: {
    tiltX?: number;
    brightness?: number;
    warmth?: [number, number, number];
    noiseSigma?: number;
  }
): { data: Uint8ClampedArray; width: number; height: number } {
  const out = new Uint8ClampedArray(w * h * 4);
  out.fill(245);
  const tilt = opts.tiltX ?? 0;
  const bright = opts.brightness ?? 1.0;
  const [wr, wg, wb] = opts.warmth ?? [1, 1, 1];
  const sigma = opts.noiseSigma ?? 0;

  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };

  for (let y = 0; y < h; y++) {
    const ny = (y - h / 2) / (h / 2);
    const scale = 1 - tilt * ny * 0.14;
    for (let x = 0; x < w; x++) {
      const nx = (x - w / 2) / (w / 2);
      const sx = Math.round(w / 2 + (nx / scale) * (w / 2) * 1.05 + ny * tilt * 12);
      const sy = Math.round(h / 2 + (ny / scale) * (h / 2) * 1.05);
      const p = (y * w + x) * 4;
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        const sp = (sy * w + sx) * 4;
        const n = sigma * nextRand() * 2;
        out[p] = Math.max(0, Math.min(255, Math.round(src[sp] * bright * wr + n)));
        out[p + 1] = Math.max(0, Math.min(255, Math.round(src[sp + 1] * bright * wg + n)));
        out[p + 2] = Math.max(0, Math.min(255, Math.round(src[sp + 2] * bright * wb + n)));
        out[p + 3] = 255;
      } else {
        out[p] = 240;
        out[p + 1] = 240;
        out[p + 2] = 240;
        out[p + 3] = 255;
      }
    }
  }
  return { data: out, width: w, height: h };
}

describe('Color High-Density Grid Codec', () => {
  it('roundtrips 8-color (1044B) and 4-color (532B) frames under tilt, AWB tint, brightness shift & noise', () => {
    const payloadUltra = new Uint8Array(1044);
    for (let i = 0; i < payloadUltra.length; i++) payloadUltra[i] = (i * 53 + 7) & 0xff;
    const matUltra = encodeColorGridFrame(payloadUltra, 'color-ultra', 0);
    const rawImgUltra = renderColorGridToImageData(matUltra, 640);

    const distortedUltra = distortImageData(rawImgUltra.data, rawImgUltra.width, rawImgUltra.height, {
      tiltX: 0.7,
      brightness: 0.82,
      warmth: [1.08, 0.98, 0.85], // strong warm white-balance shift
      noiseSigma: 8,
    });
    const decodedUltra = decodeColorGridFromImageData(
      distortedUltra.data,
      distortedUltra.width,
      distortedUltra.height
    );
    expect(decodedUltra).not.toBeNull();
    expect(decodedUltra && 'payload' in decodedUltra).toBe(true);
    if (decodedUltra && 'payload' in decodedUltra) {
      expect(decodedUltra.mode).toBe('color-ultra');
      expect(decodedUltra.payload).toEqual(payloadUltra);
      expect(decodedUltra.colorSnr).toBeGreaterThan(80);
    }

    const payloadFast = new Uint8Array(532);
    for (let i = 0; i < payloadFast.length; i++) payloadFast[i] = (i * 19 + 3) & 0xff;
    const matFast = encodeColorGridFrame(payloadFast, 'color-fast', 1);
    const rawImgFast = renderColorGridToImageData(matFast, 560);

    const distortedFast = distortImageData(rawImgFast.data, rawImgFast.width, rawImgFast.height, {
      tiltX: -0.6,
      brightness: 0.76,
      warmth: [0.88, 0.97, 1.12], // cool blue cast
      noiseSigma: 12,
    });
    const decodedFast = decodeColorGridFromImageData(
      distortedFast.data,
      distortedFast.width,
      distortedFast.height
    );
    expect(decodedFast).not.toBeNull();
    expect(decodedFast && 'payload' in decodedFast).toBe(true);
    if (decodedFast && 'payload' in decodedFast) {
      expect(decodedFast.mode).toBe('color-fast');
      expect(decodedFast.payload).toEqual(payloadFast);
    }
  });

  it('detects and rejects rolling-shutter torn frames', () => {
    const payload = new Uint8Array(300);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;

    const frame0 = renderColorGridToImageData(encodeColorGridFrame(payload, 'color-fast', 0), 560);
    const frame1 = renderColorGridToImageData(encodeColorGridFrame(payload, 'color-fast', 1), 560);

    // Splice top half of frame0 with bottom half of frame1
    const torn = frame0.data.slice();
    const halfRow = Math.floor(frame0.height / 2);
    torn.set(frame1.data.subarray(halfRow * frame0.width * 4), halfRow * frame0.width * 4);

    const res = decodeColorGridFromImageData(torn, frame0.width, frame0.height);
    expect(res).toEqual({ tornFrame: true });
  });
});
