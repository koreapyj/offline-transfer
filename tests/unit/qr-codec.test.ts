import { describe, expect, it } from 'vitest';
import {
  createQrMatrix,
  decodeMultiQrFromRgba,
  decodeSingleQrFromRgba,
  renderMultiQrToImageData,
  renderQrMatrixToImageData,
} from '../../src/optical/qr-codec';

describe('Base45 QR & 2x2 Multi-QR Codec', () => {
  it('roundtrips single QR payloads with non-UTF8 arbitrary binary bytes', () => {
    const payload = new Uint8Array(440);
    for (let i = 0; i < payload.length; i++) payload[i] = (255 - i) & 0xff;

    const img = renderQrMatrixToImageData(createQrMatrix(payload, 'L'), 440);
    const decoded = decodeSingleQrFromRgba(img.data, img.width, img.height);
    expect(decoded).toEqual(payload);
  });

  it('roundtrips 2x2 Multi-QR grid of 4 independent binary droplets', () => {
    const droplets = [0, 1, 2, 3].map((idx) => {
      const b = new Uint8Array(180);
      for (let i = 0; i < b.length; i++) b[i] = (i * (idx + 3) + idx * 41) & 0xff;
      return b;
    });

    const img = renderMultiQrToImageData(droplets, 760);
    const decoded = decodeMultiQrFromRgba(img.data, img.width, img.height);
    expect(decoded.length).toBe(4);
    expect(decoded).toEqual(droplets);
  });

  it('keeps identical QR dimensions between small manifest frames and full data frames with minVersion=14', () => {
    const shortManifest = new Uint8Array(180);
    for (let i = 0; i < shortManifest.length; i++) shortManifest[i] = (i * 19 + 5) & 0xff;
    const data440 = new Uint8Array(440);
    for (let i = 0; i < data440.length; i++) data440[i] = (i * 31 + 11) & 0xff;

    const specManifest = createQrMatrix(shortManifest, 'L', 14);
    const specData = createQrMatrix(data440, 'L', 14);
    expect(specManifest.size).toBe(73);
    expect(specData.size).toBe(73);

    const imgManifest = renderQrMatrixToImageData(specManifest, 720);
    const imgData = renderQrMatrixToImageData(specData, 720);
    expect(decodeSingleQrFromRgba(imgManifest.data, imgManifest.width, imgManifest.height)).toEqual(
      shortManifest
    );
    expect(decodeSingleQrFromRgba(imgData.data, imgData.width, imgData.height)).toEqual(data440);
  });

  it('maintains a dark-pixel-free center gutter between mixed-size payloads in 2x2 Multi-QR', () => {
    const mixed = [140, 220, 220, 220].map((len, idx) => {
      const b = new Uint8Array(len);
      for (let i = 0; i < b.length; i++) b[i] = (i * (idx + 7) + idx * 13) & 0xff;
      return b;
    });

    const img = renderMultiQrToImageData(mixed, 720, 10);
    const midX = Math.floor(img.width / 2);
    const midY = Math.floor(img.height / 2);
    let centerDarkPixels = 0;

    for (let y = 0; y < img.height; y++) {
      for (let x = midX - 10; x < midX + 10; x++) {
        const p = (y * img.width + x) * 4;
        if (img.data[p] < 200 || img.data[p + 1] < 200 || img.data[p + 2] < 200) {
          centerDarkPixels++;
        }
      }
    }
    for (let y = midY - 10; y < midY + 10; y++) {
      for (let x = 0; x < img.width; x++) {
        const p = (y * img.width + x) * 4;
        if (img.data[p] < 200 || img.data[p + 1] < 200 || img.data[p + 2] < 200) {
          centerDarkPixels++;
        }
      }
    }

    expect(centerDarkPixels).toBe(0);
    const decoded = decodeMultiQrFromRgba(img.data, img.width, img.height);
    expect(decoded.length).toBe(4);
    expect(decoded).toEqual(mixed);
  });
});
