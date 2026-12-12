class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.targetFrames = opts.chunkFrames || 960; // ~20ms at 48kHz
    this.leftBuf = new Float32Array(this.targetFrames);
    this.rightBuf = new Float32Array(this.targetFrames);
    this.offset = 0;
    this.active = true;

    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'stop') {
        this.active = false;
      }
    };
  }

  process(inputs, outputs) {
    if (!this.active) return false;

    // Keep output silent (capture tap only)
    const out = outputs[0];
    if (out) {
      for (let ch = 0; ch < out.length; ch++) {
        out[ch].fill(0);
      }
    }

    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const inL = input[0];
    const inR = input.length > 1 && input[1] ? input[1] : inL;
    const len = inL.length;

    let readIdx = 0;
    while (readIdx < len) {
      const space = this.targetFrames - this.offset;
      const take = Math.min(space, len - readIdx);

      this.leftBuf.set(inL.subarray(readIdx, readIdx + take), this.offset);
      this.rightBuf.set(inR.subarray(readIdx, readIdx + take), this.offset);
      this.offset += take;
      readIdx += take;

      if (this.offset >= this.targetFrames) {
        const sendL = this.leftBuf;
        const sendR = this.rightBuf;
        this.leftBuf = new Float32Array(this.targetFrames);
        this.rightBuf = new Float32Array(this.targetFrames);
        this.offset = 0;

        this.port.postMessage(
          {
            type: 'chunk',
            left: sendL,
            right: sendR,
            frameCount: this.targetFrames,
            audioTimeSec: currentTime,
          },
          [sendL.buffer, sendR.buffer]
        );
      }
    }

    return true;
  }
}

registerProcessor('wavejam-capture-processor', CaptureProcessor);
