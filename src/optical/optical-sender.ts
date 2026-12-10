import { OPTICAL_TIER_SPECS, OpticalTier } from '../core/constants';
import { FountainEncoder, serializeDroplet } from '../core/fountain';
import { logError, logWarn } from '../core/logger';
import { encodeColorGridFrame, renderColorGridToCanvas } from './color-grid';
import { renderMultiQrToCanvas, renderSingleQrToCanvas } from './qr-codec';

export interface OpticalSenderStats {
  tier: OpticalTier;
  fps: number;
  framesEmitted: number;
}

export class OpticalSender {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private tier: OpticalTier = 'color-ultra';
  private fps = 12;
  private rafId: number | null = null;
  private lastDrawAt = 0;
  private frameParity: 0 | 1 = 0;
  private framesEmitted = 0;
  private running = false;
  private wakeLock: WakeLockSentinel | null = null;
  private payloadProvider: (() => Uint8Array | Uint8Array[] | null) | null = null;
  private onStats?: (stats: OpticalSenderStats) => void;

  constructor(canvas: HTMLCanvasElement, onStats?: (stats: OpticalSenderStats) => void) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Could not acquire 2D canvas context');
    this.ctx = ctx;
    this.onStats = onStats;
  }

  setConfig(tier: OpticalTier, fps?: number): void {
    this.tier = tier;
    this.fps = fps ?? OPTICAL_TIER_SPECS[tier].targetFps;
  }

  getTier(): OpticalTier {
    return this.tier;
  }

  getFps(): number {
    return this.fps;
  }

  renderSinglePayload(payload: Uint8Array, tier: OpticalTier): void {
    this.frameParity = this.frameParity === 0 ? 1 : 0;
    const w = this.canvas.width;
    const h = this.canvas.height;

    if (tier === 'color-ultra' || tier === 'color-fast') {
      const mat = encodeColorGridFrame(payload, tier, this.frameParity);
      renderColorGridToCanvas(mat, this.ctx, w, h);
    } else if (tier === 'qr-safe') {
      renderSingleQrToCanvas(payload, this.ctx, w, h, 'M', 10);
    } else {
      renderSingleQrToCanvas(payload, this.ctx, w, h, 'L', tier === 'qr-high' ? 14 : 10);
    }
  }

  renderProbeFrame(tier: OpticalTier, probeTag: Uint8Array): void {
    this.frameParity = this.frameParity === 0 ? 1 : 0;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (tier === 'multi-qr') {
      renderMultiQrToCanvas([probeTag, probeTag, probeTag, probeTag], this.ctx, w, h, 10);
    } else {
      this.renderSinglePayload(probeTag, tier);
    }
  }

  startSegmentStream(encoder: FountainEncoder): void {
    this.payloadProvider = () => {
      if (this.tier === 'multi-qr') {
        return [
          serializeDroplet(encoder.nextDroplet()),
          serializeDroplet(encoder.nextDroplet()),
          serializeDroplet(encoder.nextDroplet()),
          serializeDroplet(encoder.nextDroplet()),
        ];
      }
      return serializeDroplet(encoder.nextDroplet());
    };
    this.startLoop();
  }

  startCustomStream(provider: () => Uint8Array | Uint8Array[] | null): void {
    this.payloadProvider = provider;
    this.startLoop();
  }

  private startLoop(): void {
    if (this.running) return;
    this.running = true;
    this.lastDrawAt = 0;
    this.acquireWakeLock();

    const tick = (now: number) => {
      if (!this.running) return;
      const intervalMs = 1000 / Math.max(1, this.fps);
      if (now - this.lastDrawAt >= intervalMs - 2) {
        this.lastDrawAt = now;
        const data = this.payloadProvider?.();
        if (data) {
          try {
            if (Array.isArray(data)) {
              renderMultiQrToCanvas(data, this.ctx, this.canvas.width, this.canvas.height, 10);
            } else {
              this.renderSinglePayload(data, this.tier);
            }
            this.framesEmitted++;
            this.onStats?.({
              tier: this.tier,
              fps: this.fps,
              framesEmitted: this.framesEmitted,
            });
          } catch (err) {
            logError('optical-tx', 'Failed to render optical frame', err);
          }
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  stop(): void {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.payloadProvider = null;
    this.releaseWakeLock();
  }

  private async acquireWakeLock(): Promise<void> {
    try {
      if ('wakeLock' in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (err) {
      logWarn('wakelock', 'Screen Wake Lock unavailable (continuing without it)', err);
    }
  }

  private releaseWakeLock(): void {
    if (this.wakeLock) {
      this.wakeLock.release().catch(() => {});
      this.wakeLock = null;
    }
  }
}
