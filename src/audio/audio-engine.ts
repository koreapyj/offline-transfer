import { ControlAudioTransport } from "../control/control-plane";
import {
  describeError,
  inspectMediaEnvironment,
  logError,
  logInfo,
  logWarn,
} from "../core/logger";
import { explainMediaDenial } from "../core/media-diagnostics";

export class TaggedDeviceError extends Error {
  readonly source: "microphone" | "camera" | "audio-worklet" | "audio-context";
  readonly rawName: string;

  constructor(
    source: "microphone" | "camera" | "audio-worklet" | "audio-context",
    cause: unknown,
    message: string,
  ) {
    super(message);
    this.name =
      cause instanceof Error && cause.name
        ? cause.name
        : "DevicePermissionError";
    this.source = source;
    this.rawName = cause instanceof Error ? cause.name : "UnknownError";
  }
}

export class AudioEngine implements ControlAudioTransport {
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private analyser: AnalyserNode | null = null;
  private silentGain: GainNode | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private readonly rxListeners = new Set<(samples: Float32Array) => void>();
  private txIdleWaiters: Array<() => void> = [];
  private micOpened = false;
  private disposed = false;

  isDisposed(): boolean {
    return this.disposed;
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error("AudioEngine disposed");
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  isPlaybackReady(): boolean {
    return Boolean(this.ctx && this.workletNode);
  }

  closeMic(): void {
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) t.stop();
      this.micStream = null;
    }
    this.micOpened = false;
  }

  /** Attach a microphone stream that was acquired elsewhere (e.g. combined camera+mic request). */
  attachMicStream(stream: MediaStream): void {
    if (this.disposed || !this.ctx || !this.workletNode) {
      for (const t of stream.getTracks()) t.stop();
      throw new TaggedDeviceError(
        "audio-worklet",
        new Error("Audio graph not initialized"),
        "Audio processor is not ready.",
      );
    }
    this.closeMic();
    this.micStream = stream;
    this.micSource = this.ctx.createMediaStreamSource(stream);
    this.micSource.connect(this.workletNode);
    if (this.analyser) this.micSource.connect(this.analyser);
    this.micOpened = true;
    logInfo(
      "audio-engine",
      "Microphone active (pre-acquired)",
      stream.getAudioTracks()[0]?.getSettings(),
    );
  }

  async ensureStarted(withMic = false): Promise<void> {
    this.assertNotDisposed();
    // Initiate AudioContext resume AND getUserMedia synchronously inside the user gesture
    // before awaiting AudioWorklet module loading.
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) {
        const err = new Error(
          "Web Audio API is not supported in this browser.",
        );
        logError("audio-context", "AudioContext missing", err);
        throw new TaggedDeviceError("audio-context", err, err.message);
      }
      this.ctx = new AudioCtx({ latencyHint: "interactive" });
      logInfo(
        "audio-context",
        `Created AudioContext (sampleRate=${this.ctx.sampleRate})`,
      );
    }

    const resumePromise =
      this.ctx.state === "suspended"
        ? this.ctx.resume().catch((err) => {
            logError("audio-context", "AudioContext.resume() failed", err);
            throw new TaggedDeviceError(
              "audio-context",
              err,
              `Audio output activation failed (${describeError(err)}).`,
            );
          })
        : Promise.resolve();

    const micPromise =
      withMic && !this.micOpened
        ? this.requestRawMicStream()
        : Promise.resolve(null);

    const workletPromise = !this.workletNode
      ? this.initWorkletGraph()
      : Promise.resolve();

    void inspectMediaEnvironment("audio-engine");

    const [resumeRes, workletRes, micRes] = await Promise.allSettled([
      resumePromise,
      workletPromise,
      micPromise,
    ]);

    if (resumeRes.status === "rejected") {
      if (micRes.status === "fulfilled" && micRes.value) {
        for (const t of micRes.value.getTracks()) t.stop();
      }
      throw resumeRes.reason;
    }

    if (workletRes.status === "rejected") {
      if (micRes.status === "fulfilled" && micRes.value) {
        for (const t of micRes.value.getTracks()) t.stop();
      }
      throw workletRes.reason;
    }

    if (micRes.status === "rejected") {
      throw micRes.reason;
    }

    const stream = micRes.value;
    if (stream && this.ctx && this.workletNode) {
      this.micStream = stream;
      this.micSource = this.ctx.createMediaStreamSource(this.micStream);
      this.micSource.connect(this.workletNode);
      if (this.analyser) {
        this.micSource.connect(this.analyser);
      }
      this.micOpened = true;
      const track = stream.getAudioTracks()[0];
      logInfo("audio-engine", "Microphone active", track?.getSettings());
    } else if (stream) {
      for (const t of stream.getTracks()) t.stop();
    }
  }

  private async initWorkletGraph(): Promise<void> {
    if (!this.ctx) return;
    if (!this.ctx.audioWorklet) {
      const err = new Error(
        window.isSecureContext
          ? "AudioWorklet is unavailable in this browser."
          : "AudioWorklet requires HTTPS or localhost.",
      );
      logError("audio-worklet", "audioWorklet unavailable", err);
      throw new TaggedDeviceError("audio-worklet", err, err.message);
    }

    try {
      await this.ctx.audioWorklet.addModule("./worklets/pcm-bridge.js");
      this.workletNode = new AudioWorkletNode(this.ctx, "pcm-bridge", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.65;

      this.silentGain = this.ctx.createGain();
      this.silentGain.gain.value = 0;

      // Only intentional TX PCM from workletNode goes to speakers
      this.workletNode.connect(this.ctx.destination);
      this.workletNode.connect(this.analyser);

      // Pull analyser graph through a 0-gain sink so micSource -> analyser NEVER reaches speakers
      this.analyser.connect(this.silentGain);
      this.silentGain.connect(this.ctx.destination);

      this.workletNode.port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "rx" && msg.samples instanceof Float32Array) {
          for (const listener of this.rxListeners) {
            listener(msg.samples);
          }
        } else if (msg.type === "txIdle") {
          const waiters = this.txIdleWaiters.splice(0);
          for (const w of waiters) w();
        }
      };
      logInfo("audio-worklet", "Loaded pcm-bridge AudioWorklet");
    } catch (err) {
      logError(
        "audio-worklet",
        "Failed to initialize pcm-bridge AudioWorklet",
        err,
      );
      throw new TaggedDeviceError(
        "audio-worklet",
        err,
        `Audio processor initialization failed (${describeError(err)}).`,
      );
    }
  }

  private async requestRawMicStream(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      const err = new Error(
        window.isSecureContext
          ? "Microphone API is not available in this browser."
          : "Microphone API requires HTTPS or localhost.",
      );
      logError("microphone", "getUserMedia unavailable", err);
      throw new TaggedDeviceError("microphone", err, err.message);
    }

    logInfo("microphone", "Requesting raw microphone stream");
    const t0 = performance.now();
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "OverconstrainedError" || name === "TypeError") {
        logWarn(
          "microphone",
          "Raw audio constraints unsupported, retrying basic audio",
          err,
        );
        try {
          return await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: true,
          });
        } catch (fallbackErr) {
          logError(
            "microphone",
            "Fallback microphone getUserMedia failed",
            fallbackErr,
          );
          const fName =
            fallbackErr instanceof Error ? fallbackErr.name : "Error";
          const fMsg =
            fallbackErr instanceof Error
              ? fallbackErr.message
              : String(fallbackErr);
          throw new TaggedDeviceError(
            "microphone",
            fallbackErr,
            `Microphone permission denied (${fName}: ${fMsg}). ${(await explainMediaDenial(fallbackErr, ["microphone"], performance.now() - t0)) || "Allow microphone access in browser settings or switch to One-Way Direct mode."} [build ${__NW_BUILD__}]`,
          );
        }
      }

      logError("microphone", "Microphone getUserMedia failed", err);
      const errMsg = err instanceof Error ? err.message : String(err);
      throw new TaggedDeviceError(
        "microphone",
        err,
        `Microphone permission denied (${name || "Error"}: ${errMsg}). ${(await explainMediaDenial(err, ["microphone"], performance.now() - t0)) || "Allow microphone access in browser settings or switch to One-Way Direct mode."} [build ${__NW_BUILD__}]`,
      );
    }
  }

  async openRawMic(): Promise<void> {
    await this.ensureStarted(true);
  }

  setHalfDuplexMute(muted: boolean): void {
    this.workletNode?.port.postMessage({ type: "setRxMuted", muted });
  }

  async play(samples: Float32Array): Promise<void> {
    // Never resurrect the audio graph after dispose (e.g. user pressed Cancel).
    this.assertNotDisposed();
    if (!this.workletNode) {
      await this.ensureStarted(false);
    }
    const copy = new Float32Array(samples);
    const donePromise = new Promise<void>((resolve) => {
      this.txIdleWaiters.push(resolve);
    });
    if (this.disposed || !this.workletNode) return;
    this.workletNode.port.postMessage({ type: "tx", samples: copy }, [
      copy.buffer,
    ]);
    await donePromise;
  }

  clearTx(): void {
    this.workletNode?.port.postMessage({ type: "clearTx" });
    const waiters = this.txIdleWaiters.splice(0);
    for (const w of waiters) w();
  }

  subscribe(listener: (samples: Float32Array) => void): () => void {
    this.rxListeners.add(listener);
    return () => {
      this.rxListeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearTx();
    this.rxListeners.clear();
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) t.stop();
      this.micStream = null;
    }
    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.analyser) {
      this.analyser.disconnect();
      this.analyser = null;
    }
    if (this.silentGain) {
      this.silentGain.disconnect();
      this.silentGain = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.micOpened = false;
  }
}
