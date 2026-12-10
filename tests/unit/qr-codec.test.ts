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
});
