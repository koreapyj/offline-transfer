import { ControlTier } from '../core/constants';
import { CtrlMessage, CtrlMsgType, decodeCtrlMessage, encodeCtrlMessage } from '../core/protocol';
import { AUDIBLE_CTRL_PROFILE, FskDemodulator, FskModulator, ULTRASONIC_CTRL_PROFILE } from './modem-fsk';

export interface ControlAudioTransport {
  readonly sampleRate: number;
  play(samples: Float32Array): Promise<void>;
  subscribe(listener: (samples: Float32Array) => void): () => void;
}

export interface ControlPlaneEvents {
  onTierChange?: (tier: ControlTier) => void;
  onMessage?: (msg: CtrlMessage, snrDb: number) => void;
}

export class ControlPlane {
  private readonly transport: ControlAudioTransport | null;
  private readonly events: ControlPlaneEvents;
  private tier: ControlTier = 'ultrasonic';
  private modulator = new FskModulator(ULTRASONIC_CTRL_PROFILE);
  private demodulator: FskDemodulator | null = null;
  private unsubMic: (() => void) | null = null;
  private nextSeq = 1;
  private readonly seenSeqs = new Set<number>();
  private readonly waiters: Array<{
    predicate: (msg: CtrlMessage) => boolean;
    resolve: (msg: CtrlMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(transport: ControlAudioTransport | null, events: ControlPlaneEvents = {}) {
    this.transport = transport;
    this.events = events;
    if (transport) {
      this.initTier(transport.sampleRate >= 42000 ? 'ultrasonic' : 'audible');
    } else {
      this.tier = 'qr';
    }
  }

  getTier(): ControlTier {
    return this.tier;
  }

  setTier(tier: ControlTier): void {
    this.initTier(tier);
  }

  private initTier(tier: ControlTier): void {
    this.tier = tier;
    if (this.unsubMic) {
      this.unsubMic();
      this.unsubMic = null;
    }
    this.demodulator = null;

    if (!this.transport || tier === 'qr' || tier === 'unidirectional') {
      this.events.onTierChange?.(tier);
      return;
    }

    const profile = tier === 'ultrasonic' ? ULTRASONIC_CTRL_PROFILE : AUDIBLE_CTRL_PROFILE;
    this.modulator = new FskModulator(profile);
    this.demodulator = new FskDemodulator(profile, this.transport.sampleRate, (pkt) => {
      const msg = decodeCtrlMessage(pkt.payload);
      if (!msg) return;
      this.handleIncoming(msg, pkt.snrDb);
    });
    this.unsubMic = this.transport.subscribe((samples) => {
      this.demodulator?.push(samples);
    });
    this.events.onTierChange?.(tier);
  }

  /**
   * For deterministic unit testing or dual-mode listening, allow injecting raw audio samples.
   */
  feedAudioSamples(samples: Float32Array): void {
    this.demodulator?.push(samples);
  }

  flushAudio(): void {
    this.demodulator?.flush();
  }

  /**
   * Attempts Ultrasonic PING -> PONG first (if sampleRate >= 42kHz).
   * Automatically falls back to Audible Control MFSK if ultrasonic fails to answer.
   */
  async connect(capsMask = 0x07): Promise<ControlTier> {
    if (!this.transport) {
      this.setTier('qr');
      return 'qr';
    }

    const sampleRateKhz = Math.round(this.transport.sampleRate / 1000);
    if (this.transport.sampleRate >= 42000) {
      this.setTier('ultrasonic');
      try {
        await this.sendAndWait(
          { type: CtrlMsgType.PING, seq: this.allocSeq(), caps: capsMask, sampleRateKhz },
          (m) => m.type === CtrlMsgType.PONG,
          1500,
          2
        );
        return 'ultrasonic';
      } catch {
        // Fallback cleanly to audible control tone
      }
    }

    this.setTier('audible');
    try {
      await this.sendAndWait(
        { type: CtrlMsgType.PING, seq: this.allocSeq(), caps: capsMask, sampleRateKhz },
        (m) => m.type === CtrlMsgType.PONG,
        1800,
        2
      );
      return 'audible';
    } catch {
      this.setTier('qr');
      return 'qr';
    }
  }

  allocSeq(): number {
    const seq = this.nextSeq;
    this.nextSeq = (this.nextSeq + 1) & 0xffff;
    if (this.nextSeq === 0) this.nextSeq = 1;
    return seq;
  }

  async send(msg: CtrlMessage): Promise<void> {
    if (!this.transport || this.tier === 'qr' || this.tier === 'unidirectional') {
      throw new Error(`ControlPlane cannot transmit audio in tier=${this.tier}`);
    }
    const bytes = encodeCtrlMessage(msg);
    const pcm = this.modulator.modulate(bytes, this.transport.sampleRate);
    await this.transport.play(pcm);
  }

  waitFor<T extends CtrlMessage>(
    predicate: (msg: CtrlMessage) => msg is T,
    timeoutMs: number
  ): Promise<T>;
  waitFor(
    predicate: (msg: CtrlMessage) => boolean,
    timeoutMs: number
  ): Promise<CtrlMessage>;
  waitFor(
    predicate: (msg: CtrlMessage) => boolean,
    timeoutMs: number
  ): Promise<CtrlMessage> {
    return new Promise((resolve, reject) => {
      const entry = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error(`Control wait timeout after ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  async sendAndWait<T extends CtrlMessage>(
    msg: CtrlMessage,
    predicate: (m: CtrlMessage) => m is T,
    timeoutMs?: number,
    retries?: number
  ): Promise<T>;
  async sendAndWait(
    msg: CtrlMessage,
    predicate: (m: CtrlMessage) => boolean,
    timeoutMs?: number,
    retries?: number
  ): Promise<CtrlMessage>;
  async sendAndWait(
    msg: CtrlMessage,
    predicate: (m: CtrlMessage) => boolean,
    timeoutMs = 1500,
    retries = 2
  ): Promise<CtrlMessage> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const waitPromise = this.waitFor(predicate, timeoutMs);
      try {
        await this.send(msg);
        return await waitPromise;
      } catch (err) {
        waitPromise.catch(() => {});
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastErr ?? new Error('Control sendAndWait failed');
  }

  handleIncoming(msg: CtrlMessage, snrDb = 20): void {
    const dedupKey = (msg.type << 16) | msg.seq;
    // Allow PING retries to be answered if needed, but deduplicate identical non-PINGs
    if (msg.type !== CtrlMsgType.PING && this.seenSeqs.has(dedupKey)) {
      return;
    }
    this.seenSeqs.add(dedupKey);
    if (this.seenSeqs.size > 512) {
      const first = this.seenSeqs.values().next().value;
      if (first !== undefined) this.seenSeqs.delete(first);
    }

    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i];
      if (w.predicate(msg)) {
        clearTimeout(w.timer);
        this.waiters.splice(i, 1);
        w.resolve(msg);
        break;
      }
    }

    this.events.onMessage?.(msg, snrDb);
  }

  dispose(): void {
    if (this.unsubMic) {
      this.unsubMic();
      this.unsubMic = null;
    }
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.reject(new Error('ControlPlane disposed'));
    }
    this.waiters.length = 0;
  }
}
