import { ControlTier } from "../core/constants";
import { logInfo } from "../core/logger";
import {
  CtrlMessage,
  CtrlMsgType,
  decodeCtrlMessage,
  encodeCtrlMessage,
} from "../core/protocol";
import {
  AUDIBLE_CTRL_PROFILE,
  FskDemodulator,
  FskModulator,
  ULTRASONIC_CTRL_PROFILE,
} from "./modem-fsk";

export interface ControlAudioTransport {
  readonly sampleRate: number;
  play(samples: Float32Array): Promise<void>;
  subscribe(listener: (samples: Float32Array) => void): () => void;
  setHalfDuplexMute?(muted: boolean): void;
}

export interface ControlPlaneEvents {
  onTierChange?: (tier: ControlTier) => void;
  onMessage?: (msg: CtrlMessage, snrDb: number) => void;
}

interface PendingWaiter {
  predicate: (msg: CtrlMessage) => boolean;
  resolve: (msg: CtrlMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class ControlPlane {
  private readonly transport: ControlAudioTransport | null;
  private readonly events: ControlPlaneEvents;
  private tier: ControlTier = "ultrasonic";
  private modulator = new FskModulator(ULTRASONIC_CTRL_PROFILE);
  private demodulators: Array<{
    tier: "ultrasonic" | "audible";
    demod: FskDemodulator;
  }> = [];
  private unsubMic: (() => void) | null = null;
  private disposed = false;
  private nextSeq = 1;
  private readonly seenSeqs = new Set<number>();
  private readonly waiters: PendingWaiter[] = [];

  constructor(
    transport: ControlAudioTransport | null,
    events: ControlPlaneEvents = {},
  ) {
    this.transport = transport;
    this.events = events;
    if (transport) {
      this.initTier(transport.sampleRate >= 42000 ? "ultrasonic" : "audible");
    } else {
      this.tier = "qr";
    }
  }

  getTier(): ControlTier {
    return this.tier;
  }

  setTier(tier: ControlTier): void {
    if (this.disposed) return;
    this.initTier(tier);
  }

  private clearDemodulators(): void {
    if (this.unsubMic) {
      this.unsubMic();
      this.unsubMic = null;
    }
    this.demodulators = [];
  }

  private initTier(tier: ControlTier): void {
    this.tier = tier;
    this.clearDemodulators();

    if (!this.transport || tier === "qr" || tier === "unidirectional") {
      this.events.onTierChange?.(tier);
      return;
    }

    const profile =
      tier === "ultrasonic" ? ULTRASONIC_CTRL_PROFILE : AUDIBLE_CTRL_PROFILE;
    this.modulator = new FskModulator(profile);
    const demod = new FskDemodulator(
      profile,
      this.transport.sampleRate,
      (pkt) => {
        const msg = decodeCtrlMessage(pkt.payload);
        if (!msg) return;
        this.handleIncoming(msg, pkt.snrDb);
      },
    );
    this.demodulators.push({ tier, demod });
    this.unsubMic = this.transport.subscribe((samples) => {
      for (const entry of this.demodulators) {
        entry.demod.push(samples);
      }
    });
    this.events.onTierChange?.(tier);
  }

  /**
   * Listen simultaneously on ultrasonic (>=42kHz) and audible control bands,
   * automatically locking TX/RX to whichever band the sender uses.
   */
  enableDualBandListen(): void {
    this.clearDemodulators();
    if (!this.transport) {
      this.tier = "qr";
      this.events.onTierChange?.("qr");
      return;
    }

    const bands: Array<"ultrasonic" | "audible"> =
      this.transport.sampleRate >= 42000
        ? ["ultrasonic", "audible"]
        : ["audible"];

    this.tier = bands[0];
    this.modulator = new FskModulator(
      this.tier === "ultrasonic"
        ? ULTRASONIC_CTRL_PROFILE
        : AUDIBLE_CTRL_PROFILE,
    );

    for (const band of bands) {
      const profile =
        band === "ultrasonic" ? ULTRASONIC_CTRL_PROFILE : AUDIBLE_CTRL_PROFILE;
      const demod = new FskDemodulator(
        profile,
        this.transport.sampleRate,
        (pkt) => {
          const msg = decodeCtrlMessage(pkt.payload);
          if (!msg) return;
          if (this.tier !== band) {
            this.tier = band;
            this.modulator = new FskModulator(profile);
            logInfo(
              "control",
              `Locked control band to ${band} on incoming frame`,
            );
            this.events.onTierChange?.(band);
          }
          this.handleIncoming(msg, pkt.snrDb);
        },
      );
      this.demodulators.push({ tier: band, demod });
    }

    this.unsubMic = this.transport.subscribe((samples) => {
      for (const entry of this.demodulators) {
        entry.demod.push(samples);
      }
    });
    logInfo("control", `Dual-band listener enabled bands=${bands.join(",")}`);
    this.events.onTierChange?.(this.tier);
  }

  /**
   * For deterministic unit testing or dual-mode listening, allow injecting raw audio samples.
   */
  feedAudioSamples(samples: Float32Array): void {
    for (const entry of this.demodulators) {
      entry.demod.push(samples);
    }
  }

  flushAudio(): void {
    for (const entry of this.demodulators) {
      entry.demod.flush();
    }
  }

  /**
   * Attempts Ultrasonic PING -> PONG first (if sampleRate >= 42kHz).
   * Automatically falls back to Audible Control MFSK if ultrasonic fails to answer.
   */
  async connect(capsMask = 0x07): Promise<ControlTier> {
    if (this.disposed) return "qr";
    if (!this.transport) {
      this.setTier("qr");
      return "qr";
    }

    const sampleRateKhz = Math.round(this.transport.sampleRate / 1000);
    if (this.transport.sampleRate >= 42000) {
      this.setTier("ultrasonic");
      try {
        await this.sendAndWait(
          {
            type: CtrlMsgType.PING,
            seq: this.allocSeq(),
            caps: capsMask,
            sampleRateKhz,
          },
          (m) => m.type === CtrlMsgType.PONG,
          2400,
          1,
        );
        return "ultrasonic";
      } catch {
        // Fallback cleanly to audible control tone
      }
      if (this.disposed) return "qr";
    }

    this.setTier("audible");
    try {
      await this.sendAndWait(
        {
          type: CtrlMsgType.PING,
          seq: this.allocSeq(),
          caps: capsMask,
          sampleRateKhz,
        },
        (m) => m.type === CtrlMsgType.PONG,
        2600,
        1,
      );
      return "audible";
    } catch {
      if (this.disposed) return "qr";
      this.setTier("qr");
      return "qr";
    }
  }

  allocSeq(): number {
    const seq = this.nextSeq;
    this.nextSeq = (this.nextSeq + 1) & 0xffff;
    if (this.nextSeq === 0) this.nextSeq = 1;
    return seq;
  }

  async send(msg: CtrlMessage): Promise<void> {
    if (this.disposed) throw new Error("ControlPlane disposed");
    if (
      !this.transport ||
      this.tier === "qr" ||
      this.tier === "unidirectional"
    ) {
      throw new Error(
        `ControlPlane cannot transmit audio in tier=${this.tier}`,
      );
    }
    const bytes = encodeCtrlMessage(msg);
    const pcm = this.modulator.modulate(bytes, this.transport.sampleRate);
    logInfo("control", `TX type=${msg.type} seq=${msg.seq} tier=${this.tier}`);

    const hasMute = typeof this.transport.setHalfDuplexMute === "function";
    if (hasMute) {
      this.transport.setHalfDuplexMute!(true);
    }
    try {
      await this.transport.play(pcm);
    } finally {
      if (hasMute) {
        await new Promise((r) => setTimeout(r, 120));
        this.transport.setHalfDuplexMute!(false);
      }
    }
  }

  waitFor<T extends CtrlMessage>(
    predicate: (msg: CtrlMessage) => msg is T,
    timeoutMs: number,
  ): Promise<T>;
  waitFor(
    predicate: (msg: CtrlMessage) => boolean,
    timeoutMs: number,
  ): Promise<CtrlMessage>;
  waitFor(
    predicate: (msg: CtrlMessage) => boolean,
    timeoutMs: number,
  ): Promise<CtrlMessage> {
    return new Promise((resolve, reject) => {
      const entry: PendingWaiter = {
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
    retries?: number,
  ): Promise<T>;
  async sendAndWait(
    msg: CtrlMessage,
    predicate: (m: CtrlMessage) => boolean,
    timeoutMs?: number,
    retries?: number,
  ): Promise<CtrlMessage>;
  async sendAndWait(
    msg: CtrlMessage,
    predicate: (m: CtrlMessage) => boolean,
    timeoutMs = 2400,
    retries = 1,
  ): Promise<CtrlMessage> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let settled = false;
      let resolveFn!: (m: CtrlMessage) => void;
      let rejectFn!: (e: Error) => void;
      const waitPromise = new Promise<CtrlMessage>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });
      // May be rejected by dispose() while send() is still in flight; avoid unhandled rejection.
      waitPromise.catch(() => undefined);

      const entry: PendingWaiter = {
        predicate,
        resolve: (m) => {
          if (settled) return;
          settled = true;
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
          }
          resolveFn(m);
        },
        reject: (e) => {
          if (settled) return;
          settled = true;
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
          }
          rejectFn(e);
        },
        timer: null,
      };

      this.waiters.push(entry);
      try {
        await this.send(msg);
        if (!settled) {
          entry.timer = setTimeout(() => {
            const idx = this.waiters.indexOf(entry);
            if (idx >= 0) this.waiters.splice(idx, 1);
            entry.reject(
              new Error(`Control wait timeout after ${timeoutMs}ms`),
            );
          }, timeoutMs);
        }
        return await waitPromise;
      } catch (err) {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        settled = true;
        waitPromise.catch(() => {});
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastErr ?? new Error("Control sendAndWait failed");
  }

  handleIncoming(msg: CtrlMessage, snrDb = 20): void {
    if (this.disposed) return;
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

    logInfo(
      "control",
      `RX type=${msg.type} seq=${msg.seq} snr=${snrDb.toFixed(1)}dB tier=${this.tier}`,
    );

    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i];
      if (w.predicate(msg)) {
        if (w.timer !== null) {
          clearTimeout(w.timer);
          w.timer = null;
        }
        this.waiters.splice(i, 1);
        w.resolve(msg);
        break;
      }
    }

    this.events.onMessage?.(msg, snrDb);
  }

  dispose(): void {
    this.disposed = true;
    this.clearDemodulators();
    if (this.unsubMic) {
      this.unsubMic();
      this.unsubMic = null;
    }
    for (const w of this.waiters) {
      if (w.timer !== null) {
        clearTimeout(w.timer);
        w.timer = null;
      }
      w.reject(new Error("ControlPlane disposed"));
    }
    this.waiters.length = 0;
  }
}
