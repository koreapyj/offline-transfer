import { OpticalTier } from '../core/constants';
import { decodeColorGridFromImageData } from './color-grid';
import { decodeQrPayloadsAsync } from './qr-codec';

export interface WorkerDecodeRequest {
  id: number;
  width: number;
  height: number;
  rgbaBuffer: ArrayBuffer;
  hintTier: OpticalTier | 'auto';
}

export interface WorkerDecodeResponse {
  id: number;
  payloads: ArrayBuffer[];
  detectedTier: OpticalTier | null;
  colorSnr: number;
  tornFrame: boolean;
  decodeMs: number;
}

self.onmessage = async (ev: MessageEvent<WorkerDecodeRequest>) => {
  const start = performance.now();
  const { id, width, height, rgbaBuffer, hintTier } = ev.data;
  const rgba = new Uint8ClampedArray(rgbaBuffer);

  const payloads: Uint8Array[] = [];
  let detectedTier: OpticalTier | null = null;
  let colorSnr = 140;
  let tornFrame = false;

  const tryColor =
    hintTier === 'auto' || hintTier === 'color-ultra' || hintTier === 'color-fast';

  if (tryColor) {
    const colorRes = decodeColorGridFromImageData(rgba, width, height);
    if (colorRes && 'tornFrame' in colorRes) {
      tornFrame = true;
    } else if (colorRes) {
      payloads.push(colorRes.payload);
      detectedTier = colorRes.mode;
      colorSnr = colorRes.colorSnr;
    }
  }

  if (payloads.length === 0 && !tornFrame) {
    const multi = hintTier === 'auto' || hintTier === 'multi-qr';
    const qrList = await decodeQrPayloadsAsync(rgba, width, height, multi);
    if (qrList.length > 0) {
      payloads.push(...qrList);
      detectedTier = qrList.length > 1 ? 'multi-qr' : hintTier === 'qr-safe' ? 'qr-safe' : 'qr-high';
      colorSnr = 210;
    }
  }

  const outBuffers = payloads.map((p) => {
    const copy = new Uint8Array(new ArrayBuffer(p.byteLength));
    copy.set(p);
    return copy.buffer;
  });

  const msg: WorkerDecodeResponse = {
    id,
    payloads: outBuffers,
    detectedTier,
    colorSnr,
    tornFrame,
    decodeMs: performance.now() - start,
  };

  (self as unknown as Worker).postMessage(msg, outBuffers);
};
