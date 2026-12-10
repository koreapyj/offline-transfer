import { ControlAudioTransport } from '../control/control-plane';

export class AudioEngine implements ControlAudioTransport {
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private analyser: AnalyserNode | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private readonly rxListeners = new Set<(samples: Float32Array) => void>();
  private txIdleWaiters: Array<() => void> = [];
  private micOpened = false;

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  async ensureStarted(withMic = false): Promise<void> {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    if (!this.workletNode) {
      await this.ctx.audioWorklet.addModule('./worklets/pcm-bridge.js');
      this.workletNode = new AudioWorkletNode(this.ctx, 'pcm-bridge', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.65;

      this.workletNode.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      this.workletNode.port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'rx' && msg.samples instanceof Float32Array) {
          for (const listener of this.rxListeners) {
            listener(msg.samples);
          }
        } else if (msg.type === 'txIdle') {
          const waiters = this.txIdleWaiters.splice(0);
          for (const w of waiters) w();
        }
      };
    }

    if (withMic && !this.micOpened) {
      await this.openRawMic();
    }
  }

  async openRawMic(): Promise<void> {
    if (!this.ctx || !this.workletNode) {
      await this.ensureStarted(false);
    }
    if (this.micOpened) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API is not available in this browser.');
    }

    this.micStream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    this.micSource = this.ctx!.createMediaStreamSource(this.micStream);
    this.micSource.connect(this.workletNode!);
    if (this.analyser) {
      this.micSource.connect(this.analyser);
    }
    this.micOpened = true;
  }

  setHalfDuplexMute(muted: boolean): void {
    this.workletNode?.port.postMessage({ type: 'setRxMuted', muted });
  }

  async play(samples: Float32Array): Promise<void> {
    if (!this.workletNode) {
      await this.ensureStarted(false);
    }
    const copy = new Float32Array(samples);
    const donePromise = new Promise<void>((resolve) => {
      this.txIdleWaiters.push(resolve);
    });
    this.workletNode!.port.postMessage({ type: 'tx', samples: copy }, [copy.buffer]);
    await donePromise;
  }

  clearTx(): void {
    this.workletNode?.port.postMessage({ type: 'clearTx' });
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
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.micOpened = false;
  }
}
