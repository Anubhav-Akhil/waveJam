import { SyncAudioEngine, decodeAudioPacket } from './dsp-core.js?v=28';

class SyncPlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.engine = new SyncAudioEngine(sampleRate, 4);
    this.audioEpochServerMs = opts.audioEpochServerMs ?? null;
    this.lastStatsTime = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;

      if (msg.type === 'packet') {
        const packet = decodeAudioPacket(msg.buffer);
        const nowServerMs = this._nowServerMs(msg.fallbackServerMs);
        if (packet && Number.isFinite(nowServerMs)) {
          this.engine.pushPacket(packet, nowServerMs);
        }
      } else if (msg.type === 'decodedPacket') {
        const nowServerMs = this._nowServerMs(msg.fallbackServerMs);
        if (Number.isFinite(nowServerMs) && msg.left && msg.right) {
          this.engine.pushPacket(
            {
              codec: msg.codec,
              channels: msg.channels,
              generation: msg.generation,
              seq: msg.seq,
              sampleRate: msg.sampleRate,
              frameCount: msg.frameCount,
              captureServerTimeMs: msg.captureServerTimeMs,
              left: new Float32Array(msg.left),
              right: new Float32Array(msg.right),
            },
            nowServerMs
          );
        }
      } else if (msg.type === 'epoch') {
        this.audioEpochServerMs = msg.audioEpochServerMs;
      } else if (msg.type === 'params') {
        this.engine.setParams(msg);
      } else if (msg.type === 'resync') {
        this.engine.resyncNow(Boolean(msg.manual));
      } else if (msg.type === 'reset') {
        this.engine.reset(-1, this.engine.sourceSampleRate);
      }
    };
  }

  _nowServerMs(fallback) {
    if (Number.isFinite(this.audioEpochServerMs)) {
      return this.audioEpochServerMs + currentTime * 1000;
    }
    return fallback;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;

    const outL = out[0];
    const outR = out.length > 1 ? out[1] : out[0];

    if (Number.isFinite(this.audioEpochServerMs)) {
      const nowServerMs = this.audioEpochServerMs + currentTime * 1000;
      this.engine.render(outL, outR, nowServerMs);
    } else {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
    }

    if (currentTime - this.lastStatsTime >= 0.25) {
      this.lastStatsTime = currentTime;
      this.port.postMessage({
        type: 'stats',
        syncErrorMs: this.engine.syncErrorMs,
        bufferedMs: this.engine.bufferedMs,
        status: this.engine.status,
        speedRatio: this.engine.speedRatio,
        sourceSampleRate: this.engine.sourceSampleRate,
        autoCushionMs: this.engine.autoCushionMs,
        resyncCount: this.engine.resyncCount,
      });
    }

    return true;
  }
}

registerProcessor('wavejam-player-processor', SyncPlayerProcessor);
