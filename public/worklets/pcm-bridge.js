class PcmBridgeProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.txQueue = [];
    this.txHeadOffset = 0;
    this.txActive = false;
    this.rxChunkSize = 1024;
    this.rxBuffer = new Float32Array(this.rxChunkSize);
    this.rxOffset = 0;
    this.rxMuted = false;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'tx' && msg.samples instanceof Float32Array) {
        this.txQueue.push(msg.samples);
        this.txActive = true;
      } else if (msg.type === 'clearTx') {
        this.txQueue.length = 0;
        this.txHeadOffset = 0;
        if (this.txActive) {
          this.txActive = false;
          this.port.postMessage({ type: 'txIdle' });
        }
      } else if (msg.type === 'setRxMuted') {
        this.rxMuted = Boolean(msg.muted);
      } else if (msg.type === 'setRxChunkSize' && Number.isFinite(msg.size) && msg.size >= 128) {
        this.rxChunkSize = Math.floor(msg.size);
        this.rxBuffer = new Float32Array(this.rxChunkSize);
        this.rxOffset = 0;
      }
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (output && output.length > 0) {
      const outCh0 = output[0];
      const frameLen = outCh0.length;
      let written = 0;

      while (written < frameLen && this.txQueue.length > 0) {
        const head = this.txQueue[0];
        const avail = head.length - this.txHeadOffset;
        const needed = frameLen - written;
        const count = avail < needed ? avail : needed;

        outCh0.set(head.subarray(this.txHeadOffset, this.txHeadOffset + count), written);
        written += count;
        this.txHeadOffset += count;

        if (this.txHeadOffset >= head.length) {
          this.txQueue.shift();
          this.txHeadOffset = 0;
        }
      }

      if (written < frameLen) {
        outCh0.fill(0, written);
        if (this.txActive && this.txQueue.length === 0) {
          this.txActive = false;
          this.port.postMessage({ type: 'txIdle' });
        }
      }

      for (let ch = 1; ch < output.length; ch++) {
        output[ch].set(outCh0);
      }
    }

    const input = inputs[0];
    if (!this.rxMuted && input && input.length > 0) {
      const inCh0 = input[0];
      let readPos = 0;
      while (readPos < inCh0.length) {
        const space = this.rxChunkSize - this.rxOffset;
        const avail = inCh0.length - readPos;
        const count = space < avail ? space : avail;
        this.rxBuffer.set(inCh0.subarray(readPos, readPos + count), this.rxOffset);
        this.rxOffset += count;
        readPos += count;

        if (this.rxOffset >= this.rxChunkSize) {
          const outCopy = this.rxBuffer;
          this.rxBuffer = new Float32Array(this.rxChunkSize);
          this.rxOffset = 0;
          this.port.postMessage({ type: 'rx', samples: outCopy }, [outCopy.buffer]);
        }
      }
    }

    return true;
  }
}

registerProcessor('pcm-bridge', PcmBridgeProcessor);
