import jsQR from 'jsqr';
import QRCode from 'qrcode';
import { base45Decode, base45Encode } from '../core/base45';

export type QrEcLevel = 'L' | 'M';

export interface QrRenderSpec {
  size: number;
  data: Uint8Array;
}

export function createQrMatrix(
  payload: Uint8Array,
  ecLevel: QrEcLevel = 'L',
  minVersion?: number
): QrRenderSpec {
  const b45 = base45Encode(payload);
  const auto = QRCode.create([{ mode: 'alphanumeric', data: b45 }], {
    errorCorrectionLevel: ecLevel,
  });
  const qr =
    minVersion && auto.version < minVersion
      ? QRCode.create([{ mode: 'alphanumeric', data: b45 }], {
          errorCorrectionLevel: ecLevel,
          version: minVersion,
        })
      : auto;
  return {
    size: qr.modules.size,
    data: qr.modules.data,
  };
}

export function drawQrMatrixToCanvas(
  spec: QrRenderSpec,
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  boxWidth: number,
  boxHeight: number
): void {
  const side = Math.min(boxWidth, boxHeight);
  let quiet = 4;
  if (Math.floor(side / (spec.size + quiet * 2)) < 1) {
    quiet = 2;
  }
  const modPx = Math.max(1, Math.floor(side / (spec.size + quiet * 2)));
  const totalPx = spec.size * modPx;
  const offX = Math.floor(x + (boxWidth - totalPx) / 2);
  const offY = Math.floor(y + (boxHeight - totalPx) / 2);

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, boxWidth, boxHeight);
  ctx.clip();

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x, y, boxWidth, boxHeight);

  ctx.fillStyle = '#111111';
  for (let r = 0; r < spec.size; r++) {
    const rowOff = r * spec.size;
    for (let c = 0; c < spec.size; c++) {
      if (spec.data[rowOff + c]) {
        ctx.fillRect(offX + c * modPx, offY + r * modPx, modPx, modPx);
      }
    }
  }
  ctx.restore();
}

export function renderSingleQrToCanvas(
  payload: Uint8Array,
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
  ecLevel: QrEcLevel = 'L',
  minVersion?: number
): void {
  const spec = createQrMatrix(payload, ecLevel, minVersion);
  drawQrMatrixToCanvas(spec, ctx, 0, 0, width, height);
}

export function renderMultiQrToCanvas(
  payloads: readonly Uint8Array[],
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
  minVersion = 10
): void {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  const gutter = Math.max(16, Math.round(Math.min(width, height) * 0.035));
  const slotW = Math.floor((width - gutter) / 2);
  const slotH = Math.floor((height - gutter) / 2);
  const coords = [
    [0, 0],
    [slotW + gutter, 0],
    [0, slotH + gutter],
    [slotW + gutter, slotH + gutter],
  ];

  for (let i = 0; i < Math.min(4, payloads.length); i++) {
    const spec = createQrMatrix(payloads[i], 'L', minVersion);
    drawQrMatrixToCanvas(spec, ctx, coords[i][0], coords[i][1], slotW, slotH);
  }
}

export function renderQrMatrixToImageData(
  spec: QrRenderSpec,
  targetSize = 360
): { data: Uint8ClampedArray; width: number; height: number } {
  const quiet = 4;
  const modPx = Math.max(2, Math.floor(targetSize / (spec.size + quiet * 2)));
  const width = (spec.size + quiet * 2) * modPx;
  const height = width;
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);

  const off = quiet * modPx;
  for (let r = 0; r < spec.size; r++) {
    for (let c = 0; c < spec.size; c++) {
      if (spec.data[r * spec.size + c]) {
        const y0 = off + r * modPx;
        const x0 = off + c * modPx;
        for (let dy = 0; dy < modPx; dy++) {
          const rowStart = ((y0 + dy) * width + x0) * 4;
          for (let dx = 0; dx < modPx; dx++) {
            const p = rowStart + dx * 4;
            data[p] = 17;
            data[p + 1] = 17;
            data[p + 2] = 17;
            data[p + 3] = 255;
          }
        }
      }
    }
  }

  return { data, width, height };
}

export function renderMultiQrToImageData(
  payloads: readonly Uint8Array[],
  targetSize = 720,
  minVersion = 10
): { data: Uint8ClampedArray; width: number; height: number } {
  const gutter = Math.max(16, Math.round(targetSize * 0.035));
  const slot = Math.floor((targetSize - gutter) / 2);
  const width = slot * 2 + gutter;
  const height = width;
  const out = new Uint8ClampedArray(width * height * 4);
  out.fill(255);

  const slots = [
    [0, 0],
    [slot + gutter, 0],
    [0, slot + gutter],
    [slot + gutter, slot + gutter],
  ];

  for (let i = 0; i < Math.min(4, payloads.length); i++) {
    const sub = renderQrMatrixToImageData(createQrMatrix(payloads[i], 'L', minVersion), slot);
    const ox = slots[i][0] + Math.max(0, Math.floor((slot - sub.width) / 2));
    const oy = slots[i][1] + Math.max(0, Math.floor((slot - sub.height) / 2));
    const copyW = Math.min(sub.width, width - ox);
    const copyH = Math.min(sub.height, height - oy);
    for (let y = 0; y < copyH; y++) {
      const dstRow = ((oy + y) * width + ox) * 4;
      const srcRow = y * sub.width * 4;
      out.set(sub.data.subarray(srcRow, srcRow + copyW * 4), dstRow);
    }
  }

  return { data: out, width, height };
}

function cropRgba(
  rgba: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  cw: number,
  ch: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcStart = ((y0 + y) * width + x0) * 4;
    out.set(rgba.subarray(srcStart, srcStart + cw * 4), y * cw * 4);
  }
  return out;
}

function tryDecodeBase45Text(text: string): Uint8Array | null {
  try {
    return base45Decode(text);
  } catch {
    return null;
  }
}

export function decodeSingleQrFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8Array | null {
  const res = jsQR(rgba, width, height, { inversionAttempts: 'dontInvert' });
  if (!res || !res.data) return null;
  return tryDecodeBase45Text(res.data);
}

export function decodeMultiQrFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8Array[] {
  const results: Uint8Array[] = [];
  const halfW = Math.floor(width * 0.54);
  const halfH = Math.floor(height * 0.54);
  const rightX = Math.max(0, width - halfW);
  const bottomY = Math.max(0, height - halfH);

  const regions: Array<[number, number, number, number]> = [
    [0, 0, halfW, halfH],
    [rightX, 0, halfW, halfH],
    [0, bottomY, halfW, halfH],
    [rightX, bottomY, halfW, halfH],
  ];

  for (const [rx, ry, rw, rh] of regions) {
    const cropped = cropRgba(rgba, width, rx, ry, rw, rh);
    const decoded = decodeSingleQrFromRgba(cropped, rw, rh);
    if (decoded) results.push(decoded);
  }
  return results;
}

interface BarcodeDetectorLike {
  detect(source: ImageData | ImageBitmap): Promise<Array<{ rawValue: string }>>;
}

let cachedDetector: BarcodeDetectorLike | null | undefined = undefined;

function getNativeBarcodeDetector(): BarcodeDetectorLike | null {
  if (cachedDetector !== undefined) return cachedDetector;
  const g = globalThis as unknown as {
    BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike;
  };
  if (typeof g.BarcodeDetector === 'function') {
    try {
      cachedDetector = new g.BarcodeDetector({ formats: ['qr_code'] });
      return cachedDetector;
    } catch {
      cachedDetector = null;
      return null;
    }
  }
  cachedDetector = null;
  return null;
}

export async function decodeQrPayloadsAsync(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  multiMode: boolean
): Promise<Uint8Array[]> {
  const detector = getNativeBarcodeDetector();
  if (detector && typeof ImageData !== 'undefined') {
    try {
      const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
      const hits = await detector.detect(imgData);
      const out: Uint8Array[] = [];
      for (const hit of hits) {
        if (!hit.rawValue) continue;
        const dec = tryDecodeBase45Text(hit.rawValue);
        if (dec) out.push(dec);
      }
      if (out.length > 0) return out;
    } catch {
      // Fall through to pure-JS jsQR
    }
  }

  if (multiMode) {
    const multi = decodeMultiQrFromRgba(rgba, width, height);
    if (multi.length > 0) return multi;
  }
  const single = decodeSingleQrFromRgba(rgba, width, height);
  return single ? [single] : [];
}
