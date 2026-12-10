import { TaggedDeviceError } from '../audio/audio-engine';
import { OpticalTier } from '../core/constants';
import { inspectMediaEnvironment, logError, logInfo, logWarn } from '../core/logger';
import type { WorkerDecodeRequest, WorkerDecodeResponse } from './optical-worker';

export interface OpticalFrameEvent {
  payloads: Uint8Array[];
  detectedTier: OpticalTier | null;
  colorSnr: number;
  tornFrame: boolean;
  decodeMs: number;
}

export class OpticalReceiver {
  private readonly video: HTMLVideoElement;
  private stream: MediaStream | null = null;
  private worker: Worker | null = null;
  private captureCanvas: HTMLCanvasElement | null = null;
  private captureCtx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private workerBusy = false;
  private reqId = 1;
  private hintTier: OpticalTier | 'auto' = 'auto';
  private onFrame: ((ev: OpticalFrameEvent) => void) | null = null;

  constructor(video: HTMLVideoElement) {
    this.video = video;
  }

  setHintTier(hint: OpticalTier | 'auto'): void {
    this.hintTier = hint;
  }

  async start(onFrame: (ev: OpticalFrameEvent) => void): Promise<void> {
    this.onFrame = onFrame;
    if (!navigator.mediaDevices?.getUserMedia) {
      const err = new Error(
        window.isSecureContext
          ? 'Camera API is not available in this browser.'
          : 'Camera API requires HTTPS or localhost.'
      );
      logError('camera', 'getUserMedia unavailable', err);
      throw new TaggedDeviceError('camera', err, err.message);
    }

    logInfo('camera', 'Requesting rear camera stream');
    void inspectMediaEnvironment('camera');

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'OverconstrainedError' || name === 'NotFoundError' || name === 'TypeError') {
        logWarn('camera', 'Preferred rear camera constraints failed, retrying generic video', err);
        try {
          this.stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: true,
          });
        } catch (fallbackErr) {
          logError('camera', 'Fallback camera getUserMedia failed', fallbackErr);
          const fName = fallbackErr instanceof Error ? fallbackErr.name : 'Error';
          const fMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          throw new TaggedDeviceError(
            'camera',
            fallbackErr,
            `Camera permission denied (${fName}: ${fMsg}). Allow camera access in browser/site settings.`
          );
        }
      } else {
        logError('camera', 'Camera getUserMedia failed', err);
        const errMsg = err instanceof Error ? err.message : String(err);
        throw new TaggedDeviceError(
          'camera',
          err,
          `Camera permission denied (${name || 'Error'}: ${errMsg}). Allow camera access in browser/site settings.`
        );
      }
    }

    const vTrack = this.stream.getVideoTracks()[0];
    logInfo('camera', 'Camera stream active', vTrack?.getSettings());

    this.video.srcObject = this.stream;
    this.video.playsInline = true;
    this.video.muted = true;
    await this.video.play();

    this.worker = new Worker(new URL('./optical-worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onerror = (ev) => {
      logError('optical-worker', 'Worker runtime error', ev.message || ev);
    };
    this.worker.onmessageerror = (ev) => {
      logError('optical-worker', 'Worker message serialization error', ev);
    };
    this.worker.onmessage = (ev: MessageEvent<WorkerDecodeResponse>) => {
      this.workerBusy = false;
      const data = ev.data;
      this.onFrame?.({
        payloads: data.payloads.map((buf) => new Uint8Array(buf)),
        detectedTier: data.detectedTier,
        colorSnr: data.colorSnr,
        tornFrame: data.tornFrame,
        decodeMs: data.decodeMs,
      });
    };

    this.captureCanvas = document.createElement('canvas');
    this.captureCtx = this.captureCanvas.getContext('2d', { willReadFrequently: true });

    const pump = () => {
      if (!this.stream || !this.worker || !this.captureCanvas || !this.captureCtx) return;
      if (!this.workerBusy && this.video.readyState >= 2 && this.video.videoWidth > 0) {
        const vw = this.video.videoWidth;
        const vh = this.video.videoHeight;
        // Cap decode resolution to 960px longest edge to keep frame rate crisp
        const scale = Math.min(1, 960 / Math.max(vw, vh));
        const cw = Math.max(240, Math.round(vw * scale));
        const ch = Math.max(240, Math.round(vh * scale));
        if (this.captureCanvas.width !== cw || this.captureCanvas.height !== ch) {
          this.captureCanvas.width = cw;
          this.captureCanvas.height = ch;
        }
        this.captureCtx.drawImage(this.video, 0, 0, cw, ch);
        const img = this.captureCtx.getImageData(0, 0, cw, ch);
        const req: WorkerDecodeRequest = {
          id: this.reqId++,
          width: cw,
          height: ch,
          rgbaBuffer: img.data.buffer,
          hintTier: this.hintTier,
        };
        this.workerBusy = true;
        this.worker.postMessage(req, [img.data.buffer]);
      }
      this.rafId = requestAnimationFrame(pump);
    };

    this.rafId = requestAnimationFrame(pump);
  }

  stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.video.srcObject = null;
    this.workerBusy = false;
    this.onFrame = null;
  }
}
