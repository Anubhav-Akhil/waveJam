import {
  CODEC_OPUS,
  HEADER_BYTES,
  MAGIC_JAM1,
  buildOpusHead,
  packRawAudioPacket,
  parseOpusHeadPreSkip,
  unpackRawAudioPacketHeader,
} from './dsp-core.js';

const OPUS_SAMPLE_RATE = 48000;
const DEFAULT_FRAME_FRAMES = 960; // 20ms @ 48kHz (RFC 6716 optimal music frame size)

function linearResampleTo48k(left, right, srcRate, state) {
  const len = left.length;
  const rSrc = right || left;
  if (!len || srcRate === OPUS_SAMPLE_RATE) {
    return { left, right: rSrc, count: len };
  }

  const ratio = srcRate / OPUS_SAMPLE_RATE;
  let pos = state.pos;
  const prevL = state.hasPrev ? state.prevL : left[0];
  const prevR = state.hasPrev ? state.prevR : rSrc[0];

  const estOut = Math.max(1, Math.ceil((len + 2) / ratio));
  const outL = new Float32Array(estOut);
  const outR = new Float32Array(estOut);
  let count = 0;

  while (pos < len - 1 && count < estOut) {
    let s0L;
    let s1L;
    let s0R;
    let s1R;
    let frac;
    if (pos < 0) {
      frac = pos + 1;
      s0L = prevL;
      s1L = left[0];
      s0R = prevR;
      s1R = rSrc[0];
    } else {
      const idx = Math.floor(pos);
      frac = pos - idx;
      s0L = left[idx];
      s1L = left[idx + 1];
      s0R = rSrc[idx];
      s1R = rSrc[idx + 1];
    }
    outL[count] = s0L + (s1L - s0L) * frac;
    outR[count] = s0R + (s1R - s0R) * frac;
    count++;
    pos += ratio;
  }

  state.prevL = left[len - 1];
  state.prevR = rSrc[len - 1];
  state.hasPrev = true;
  state.pos = pos - len;

  return {
    left: count === outL.length ? outL : outL.subarray(0, count),
    right: count === outR.length ? outR : outR.subarray(0, count),
    count,
  };
}

/**
 * WebCodecs-based real-time Opus audio encoder producing wire-compatible JAM1
 * CODEC_OPUS (3) packets @ 48 kHz with encoder pre-skip timestamp compensation.
 */
export class OpusWebEncoder {
  constructor({
    onPacket,
    onError,
    EncoderCtor = null,
    AudioDataCtor = null,
  } = {}) {
    this.onPacket = onPacket;
    this.onError = onError;
    this._EncoderCtor = EncoderCtor || globalThis.AudioEncoder || null;
    this._AudioDataCtor = AudioDataCtor || globalThis.AudioData || null;

    this.encoder = null;
    this.generation = 0;
    this.channels = 2;
    this.bitrateBps = 128000;
    this.frameTarget = DEFAULT_FRAME_FRAMES;
    this.preSkipSamples = 312; // Standard RFC 6716 48kHz encoder lookahead (6.5ms)

    this._ptsUs = 0;
    this._seqProvider = null;
    this._pendingMeta = [];
    this._resampleState = { pos: 0, prevL: 0, prevR: 0, hasPrev: false };

    this._stageL = new Float32Array(DEFAULT_FRAME_FRAMES * 4);
    this._stageR = new Float32Array(DEFAULT_FRAME_FRAMES * 4);
    this._stageCount = 0;
    this._stageStartMs = null;
  }

  static isSupported() {
    return (
      typeof globalThis.AudioEncoder === 'function' &&
      typeof globalThis.AudioData === 'function'
    );
  }

  _ensureEncoder({ generation, channels, bitrateBps }) {
    const ch = channels === 1 ? 1 : 2;
    const rateBps = Math.max(24000, Math.min(256000, Number(bitrateBps) || 128000));
    const genChanged = generation !== this.generation;
    const cfgChanged = ch !== this.channels || rateBps !== this.bitrateBps || !this.encoder;

    if (!genChanged && !cfgChanged && this.encoder?.state !== 'closed') {
      return true;
    }

    this.close();
    if (typeof this._EncoderCtor !== 'function' || typeof this._AudioDataCtor !== 'function') {
      return false;
    }

    this.generation = generation;
    this.channels = ch;
    this.bitrateBps = rateBps;
    this.preSkipSamples = 312;
    this._ptsUs = 0;
    this._pendingMeta = [];
    this._stageCount = 0;
    this._stageStartMs = null;
    this._resampleState = { pos: 0, prevL: 0, prevR: 0, hasPrev: false };

    const enc = new this._EncoderCtor({
      output: (chunk, metadata) => this._handleEncodedChunk(chunk, metadata),
      error: (err) => this.onError?.(err),
    });

    const baseCfg = {
      codec: 'opus',
      sampleRate: OPUS_SAMPLE_RATE,
      numberOfChannels: ch,
      bitrate: rateBps,
    };
    try {
      enc.configure({
        ...baseCfg,
        opus: {
          frameDuration: 20000,
          application: 'audio',
          signal: 'music',
          complexity: 7,
        },
      });
    } catch {
      try {
        enc.configure(baseCfg);
      } catch (err) {
        try {
          enc.close();
        } catch {
          // ignore
        }
        this.onError?.(err);
        return false;
      }
    }

    this.encoder = enc;
    return true;
  }

  encodeFrames(
    left,
    right,
    srcSampleRate,
    captureServerTimeMs,
    { generation = 1, channels = 2, bitrateBps = 128000, getNextSeq = null } = {}
  ) {
    this._seqProvider = typeof getNextSeq === 'function' ? getNextSeq : this._seqProvider;
    if (!this._ensureEncoder({ generation, channels, bitrateBps })) {
      return false;
    }

    const rSrc = right || left;
    const res = linearResampleTo48k(left, rSrc, srcSampleRate || OPUS_SAMPLE_RATE, this._resampleState);
    if (!res.count) return true;

    const needed = this._stageCount + res.count;
    if (needed > this._stageL.length) {
      const nextCap = Math.max(needed, this._stageL.length * 2);
      const nextL = new Float32Array(nextCap);
      const nextR = new Float32Array(nextCap);
      nextL.set(this._stageL.subarray(0, this._stageCount));
      nextR.set(this._stageR.subarray(0, this._stageCount));
      this._stageL = nextL;
      this._stageR = nextR;
    }

    if (this._stageCount === 0 || this._stageStartMs === null) {
      this._stageStartMs = captureServerTimeMs;
    } else {
      const expectedNextMs = this._stageStartMs + (this._stageCount / OPUS_SAMPLE_RATE) * 1000;
      if (Math.abs(captureServerTimeMs - expectedNextMs) > 80) {
        this._stageStartMs = captureServerTimeMs - (this._stageCount / OPUS_SAMPLE_RATE) * 1000;
      }
    }
    this._stageL.set(res.left.subarray(0, res.count), this._stageCount);
    this._stageR.set(res.right.subarray(0, res.count), this._stageCount);
    this._stageCount += res.count;

    const fTarget = this.frameTarget;
    let consumed = 0;
    const blockDurUs = Math.round((fTarget / OPUS_SAMPLE_RATE) * 1_000_000);
    const baseStartMs = this._stageStartMs ?? captureServerTimeMs;

    while (this._stageCount - consumed >= fTarget) {
      const blockCapMs = baseStartMs + (consumed / OPUS_SAMPLE_RATE) * 1000;
      const ptsUs = this._ptsUs;
      this._ptsUs += blockDurUs;

      const ch = this.channels;
      const planar = new Float32Array(fTarget * ch);
      if (ch === 1) {
        for (let i = 0; i < fTarget; i++) {
          planar[i] = 0.5 * (this._stageL[consumed + i] + this._stageR[consumed + i]);
        }
      } else {
        planar.set(this._stageL.subarray(consumed, consumed + fTarget), 0);
        planar.set(this._stageR.subarray(consumed, consumed + fTarget), fTarget);
      }

      this._pendingMeta.push({
        ptsUs,
        capMs: blockCapMs,
        frames: fTarget,
        generation: this.generation,
      });
      if (this._pendingMeta.length > 40) {
        this._pendingMeta.shift();
      }

      const audioData = new this._AudioDataCtor({
        format: 'f32-planar',
        sampleRate: OPUS_SAMPLE_RATE,
        numberOfFrames: fTarget,
        numberOfChannels: ch,
        timestamp: ptsUs,
        data: planar,
      });
      try {
        this.encoder.encode(audioData);
      } finally {
        audioData.close?.();
      }

      consumed += fTarget;
    }

    if (consumed > 0) {
      const rem = this._stageCount - consumed;
      if (rem > 0) {
        this._stageL.copyWithin(0, consumed, this._stageCount);
        this._stageR.copyWithin(0, consumed, this._stageCount);
        this._stageStartMs = baseStartMs + (consumed / OPUS_SAMPLE_RATE) * 1000;
      } else {
        this._stageStartMs = null;
      }
      this._stageCount = rem;
    }

    return true;
  }

  _handleEncodedChunk(chunk, metadata) {
    if (!this.encoder || this.encoder.state === 'closed') return;
    if (!chunk || chunk.byteLength <= 0) return;
    if (metadata?.decoderConfig?.description) {
      const parsedSkip = parseOpusHeadPreSkip(metadata.decoderConfig.description);
      if (parsedSkip > 0 && parsedSkip <= 4096) {
        this.preSkipSamples = parsedSkip;
      }
    }

    const payload = new Uint8Array(chunk.byteLength);
    chunk.copyTo(payload);

    let meta = null;
    while (this._pendingMeta.length > 0) {
      const head = this._pendingMeta[0];
      if (Math.abs(head.ptsUs - chunk.timestamp) <= 1000) {
        meta = this._pendingMeta.shift();
        break;
      }
      if (head.ptsUs < chunk.timestamp - 1000) {
        this._pendingMeta.shift();
      } else {
        break;
      }
    }
    if (!meta && this._pendingMeta.length > 0) {
      meta = this._pendingMeta.shift();
    }
    if (!meta) return;

    const preSkipMs = (this.preSkipSamples / OPUS_SAMPLE_RATE) * 1000;
    const seq = this._seqProvider ? this._seqProvider() : 0;
    const packetBuffer = packRawAudioPacket({
      codec: CODEC_OPUS,
      channels: this.channels,
      generation: meta.generation,
      seq,
      sampleRate: OPUS_SAMPLE_RATE,
      frameCount: meta.frames,
      captureServerTimeMs: meta.capMs - preSkipMs,
      payload,
    });
    this.onPacket?.(packetBuffer);
  }

  reset() {
    this.close();
    this.generation = 0;
  }

  close() {
    if (this.encoder) {
      try {
        if (this.encoder.state !== 'closed') {
          this.encoder.close();
        }
      } catch {
        // ignore
      }
      this.encoder = null;
    }
    this._pendingMeta = [];
    this._stageCount = 0;
    this._stageStartMs = null;
  }
}

/**
 * WebCodecs-based real-time Opus audio decoder yielding sample-accurate
 * planar Float32 stereo frames from wire JAM1 CODEC_OPUS (3) packets.
 */
export class OpusWebDecoder {
  constructor({
    onDecodedPacket,
    onError,
    DecoderCtor = null,
    EncodedChunkCtor = null,
  } = {}) {
    this.onDecodedPacket = onDecodedPacket;
    this.onError = onError;
    this._DecoderCtor = DecoderCtor || globalThis.AudioDecoder || null;
    this._ChunkCtor = EncodedChunkCtor || globalThis.EncodedAudioChunk || null;

    this.decoder = null;
    this.generation = -1;
    this.channels = 0;
    this.sampleRate = 0;
    this._ptsUs = 0;
    this._pendingMeta = [];
  }

  static isSupported() {
    return (
      typeof globalThis.AudioDecoder === 'function' &&
      typeof globalThis.EncodedAudioChunk === 'function'
    );
  }

  _ensureDecoder(hdr) {
    const ch = hdr.channels === 1 ? 1 : 2;
    const sr = hdr.sampleRate || OPUS_SAMPLE_RATE;
    const changed =
      !this.decoder ||
      this.decoder.state === 'closed' ||
      hdr.generation !== this.generation ||
      ch !== this.channels ||
      sr !== this.sampleRate;

    if (!changed) return true;

    this.close();
    if (typeof this._DecoderCtor !== 'function' || typeof this._ChunkCtor !== 'function') {
      return false;
    }

    const dec = new this._DecoderCtor({
      output: (audioData) => this._handleDecodedData(audioData),
      error: (err) => this.onError?.(err),
    });

    try {
      dec.configure({
        codec: 'opus',
        sampleRate: sr,
        numberOfChannels: ch,
        // Use preSkip=0 so late joiners never discard samples mid-stream
        description: buildOpusHead({ sampleRate: sr, channels: ch, preSkip: 0 }),
      });
    } catch (err) {
      try {
        dec.close();
      } catch {
        // ignore
      }
      this.onError?.(err);
      return false;
    }

    this.decoder = dec;
    this.generation = hdr.generation;
    this.channels = ch;
    this.sampleRate = sr;
    this._ptsUs = 0;
    this._pendingMeta = [];
    return true;
  }

  pushPacket(arrayBuffer) {
    const hdr = unpackRawAudioPacketHeader(arrayBuffer);
    if (!hdr || hdr.codec !== CODEC_OPUS) return false;
    if (!this._ensureDecoder(hdr)) return false;

    const tsUs = this._ptsUs;
    const durUs = Math.max(1000, Math.round((hdr.frameCount / hdr.sampleRate) * 1_000_000));
    this._ptsUs += durUs;

    this._pendingMeta.push({
      generation: hdr.generation,
      seq: hdr.seq,
      channels: hdr.channels,
      sampleRate: hdr.sampleRate,
      frameCount: hdr.frameCount,
      captureServerTimeMs: hdr.captureServerTimeMs,
      tsUs,
    });
    if (this._pendingMeta.length > 48) {
      this._pendingMeta.shift();
    }

    const chunk = new this._ChunkCtor({
      type: 'key',
      timestamp: tsUs,
      duration: durUs,
      data: hdr.payload,
    });
    try {
      this.decoder.decode(chunk);
      return true;
    } catch (err) {
      this.onError?.(err);
      this.reset();
      return false;
    }
  }

  _handleDecodedData(audioData) {
    if (!audioData || !this.decoder || this.decoder.state === 'closed') {
      audioData?.close?.();
      return;
    }
    let left;
    let right;
    let frames = 0;
    let rate = OPUS_SAMPLE_RATE;
    let ts = 0;
    try {
      frames = audioData.numberOfFrames || 0;
      rate = audioData.sampleRate || this.sampleRate || OPUS_SAMPLE_RATE;
      ts = Number(audioData.timestamp) || 0;
      if (frames <= 0) return;

      left = new Float32Array(frames);
      right = new Float32Array(frames);
      try {
        audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
        if ((audioData.numberOfChannels || 1) >= 2) {
          audioData.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
        } else {
          right.set(left);
        }
      } catch {
        const chCount = Math.max(1, audioData.numberOfChannels || 1);
        const interleaved = new Float32Array(frames * chCount);
        audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
        for (let i = 0; i < frames; i++) {
          const lVal = interleaved[i * chCount];
          left[i] = lVal;
          right[i] = chCount >= 2 ? interleaved[i * chCount + 1] : lVal;
        }
      }
    } finally {
      audioData.close?.();
    }
    if (!this.decoder || this.decoder.state === 'closed') return;

    let meta = null;
    while (this._pendingMeta.length > 0) {
      const head = this._pendingMeta[0];
      if (Math.abs(head.tsUs - ts) <= 1000) {
        meta = this._pendingMeta.shift();
        break;
      }
      if (head.tsUs < ts - 1000) {
        this._pendingMeta.shift();
      } else {
        break;
      }
    }
    if (!meta && this._pendingMeta.length > 0) {
      meta = this._pendingMeta.shift();
    }
    if (!meta) return;

    this.onDecodedPacket?.({
      codec: CODEC_OPUS,
      channels: meta.channels,
      generation: meta.generation,
      seq: meta.seq,
      sampleRate: rate,
      frameCount: frames,
      captureServerTimeMs: meta.captureServerTimeMs,
      left,
      right,
    });
  }

  reset() {
    this.close();
    this.generation = -1;
  }

  close() {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    this._pendingMeta = [];
    this._ptsUs = 0;
  }
}

export function isOpusPacketBuffer(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength <= HEADER_BYTES) return false;
  const view = new DataView(arrayBuffer);
  return view.getUint32(0, true) === MAGIC_JAM1 && view.getUint8(4) === CODEC_OPUS;
}
