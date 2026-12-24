// Pure zero-DOM DSP & audio protocol utilities shared between main thread,
// AudioWorklet processors, ScriptProcessor fallback, and Node.js unit tests.

export const MAGIC_JAM1 = 0x4a414d31; // 'JAM1' LE
export const HEADER_BYTES = 28;
export const CODEC_PCM16 = 1;
export const CODEC_ADPCM = 2;
export const CODEC_OPUS = 3;

export const STREAM_PROFILES = {
  'opus-hd': {
    id: 'opus-hd',
    codecId: CODEC_OPUS,
    downsampleFactor: 1,
    channels: 2,
    chunkMultiple: 1,
    bitrateBps: 192000,
    kbps: 192,
    label: 'Opus Studio 192k',
  },
  opus: {
    id: 'opus',
    codecId: CODEC_OPUS,
    downsampleFactor: 1,
    channels: 2,
    chunkMultiple: 1,
    bitrateBps: 128000,
    kbps: 128,
    label: 'Opus Music 128k',
  },
  'opus-eco': {
    id: 'opus-eco',
    codecId: CODEC_OPUS,
    downsampleFactor: 1,
    channels: 2,
    chunkMultiple: 1,
    bitrateBps: 64000,
    kbps: 64,
    label: 'Opus Saver 64k',
  },
  pcm16: {
    id: 'pcm16',
    codecId: CODEC_PCM16,
    downsampleFactor: 1,
    channels: 2,
    chunkMultiple: 1,
    kbps: 1536,
    label: 'Hi-Fi PCM 1.5M',
  },
  adpcm: {
    id: 'adpcm',
    codecId: CODEC_ADPCM,
    downsampleFactor: 1,
    channels: 2,
    chunkMultiple: 1,
    kbps: 398,
    label: 'ADPCM 398k',
  },
  'adpcm-eco': {
    id: 'adpcm-eco',
    codecId: CODEC_ADPCM,
    downsampleFactor: 2,
    channels: 2,
    chunkMultiple: 1,
    kbps: 206,
    label: 'Eco Stereo 206k',
  },
  'adpcm-low': {
    id: 'adpcm-low',
    codecId: CODEC_ADPCM,
    downsampleFactor: 2,
    channels: 1,
    chunkMultiple: 1,
    kbps: 109,
    label: 'Low-Data Mono 109k',
  },
  'adpcm-ultra': {
    id: 'adpcm-ultra',
    codecId: CODEC_ADPCM,
    downsampleFactor: 3,
    channels: 1,
    chunkMultiple: 1,
    kbps: 77,
    label: 'Ultra-Slow 77k',
  },
};

export const ADAPTIVE_PROFILE_LADDER = ['adpcm', 'adpcm-eco', 'adpcm-low', 'adpcm-ultra'];
export const OPUS_ADAPTIVE_LADDER = ['opus-hd', 'opus', 'opus-eco', 'adpcm-low', 'adpcm-ultra'];

export function getStreamProfile(id) {
  return STREAM_PROFILES[id] || STREAM_PROFILES.adpcm;
}

/**
 * Builds an RFC 7845 19-byte OpusHead header for WebCodecs AudioDecoder / MediaCodec.
 */
export function buildOpusHead({ sampleRate = 48000, channels = 2, preSkip = 0 } = {}) {
  const buf = new ArrayBuffer(19);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  // "OpusHead"
  bytes[0] = 0x4f; bytes[1] = 0x70; bytes[2] = 0x75; bytes[3] = 0x73;
  bytes[4] = 0x48; bytes[5] = 0x65; bytes[6] = 0x61; bytes[7] = 0x64;
  bytes[8] = 1; // Version
  bytes[9] = channels === 1 ? 1 : 2;
  view.setUint16(10, Math.max(0, preSkip) & 0xffff, true);
  view.setUint32(12, Math.max(8000, sampleRate) >>> 0, true);
  view.setInt16(16, 0, true); // Output gain
  bytes[18] = 0; // Channel mapping family 0 (mono/stereo)
  return bytes;
}

/**
 * Extracts encoder pre-skip samples from an RFC 7845 OpusHead header.
 */
export function parseOpusHeadPreSkip(rawDesc) {
  if (!rawDesc) return 0;
  const bytes =
    rawDesc instanceof Uint8Array
      ? rawDesc
      : rawDesc instanceof ArrayBuffer
        ? new Uint8Array(rawDesc)
        : ArrayBuffer.isView(rawDesc)
          ? new Uint8Array(rawDesc.buffer, rawDesc.byteOffset, rawDesc.byteLength)
          : null;
  if (!bytes || bytes.byteLength < 19) return 0;
  if (
    bytes[0] !== 0x4f || bytes[1] !== 0x70 || bytes[2] !== 0x75 || bytes[3] !== 0x73 ||
    bytes[4] !== 0x48 || bytes[5] !== 0x65 || bytes[6] !== 0x61 || bytes[7] !== 0x64
  ) {
    return 0;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint16(10, true);
}

/**
 * Wraps an already-encoded payload (e.g., RFC 6716 Opus frame) in a 28-byte JAM1 header.
 */
export function packRawAudioPacket({
  codec = CODEC_OPUS,
  channels = 2,
  generation = 1,
  seq = 0,
  sampleRate = 48000,
  frameCount = 960,
  captureServerTimeMs = 0,
  payload,
}) {
  const src =
    payload instanceof Uint8Array
      ? payload
      : payload instanceof ArrayBuffer
        ? new Uint8Array(payload)
        : ArrayBuffer.isView(payload)
          ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
          : new Uint8Array(0);
  const buffer = new ArrayBuffer(HEADER_BYTES + src.byteLength);
  const view = new DataView(buffer);
  view.setUint32(0, MAGIC_JAM1, true);
  view.setUint8(4, codec & 0xff);
  view.setUint8(5, channels === 1 ? 1 : 2);
  view.setUint16(6, generation & 0xffff, true);
  view.setUint32(8, seq >>> 0, true);
  view.setUint32(12, sampleRate >>> 0, true);
  view.setUint32(16, frameCount >>> 0, true);
  view.setFloat64(20, captureServerTimeMs, true);
  if (src.byteLength > 0) {
    new Uint8Array(buffer, HEADER_BYTES).set(src);
  }
  return buffer;
}

/**
 * Unpacks the 28-byte JAM1 header and raw payload slice without decoding PCM/ADPCM samples.
 */
export function unpackRawAudioPacketHeader(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength <= HEADER_BYTES) return null;
  const view = new DataView(arrayBuffer);
  if (view.getUint32(0, true) !== MAGIC_JAM1) return null;
  const codec = view.getUint8(4);
  const channels = view.getUint8(5) === 1 ? 1 : 2;
  const generation = view.getUint16(6, true);
  const seq = view.getUint32(8, true);
  const sampleRate = view.getUint32(12, true);
  const frameCount = view.getUint32(16, true);
  const captureServerTimeMs = view.getFloat64(20, true);
  if (!sampleRate || !frameCount || frameCount > 65536) return null;
  return {
    codec,
    channels,
    generation,
    seq,
    sampleRate,
    frameCount,
    captureServerTimeMs,
    payload: new Uint8Array(arrayBuffer, HEADER_BYTES),
  };
}

/**
 * Anti-aliased integer downsampler and optional stereo-to-mono mixer for
 * squeezing audio cleanly over congested/slow connections.
 */
export function downsampleAudioFrames({ left, right, sampleRate, factor = 1, channels = 2 }) {
  const srcLen = left.length;
  const f = Math.max(1, Math.floor(factor));
  const targetCh = channels === 1 ? 1 : 2;
  const rightSrc = right || left;

  if (f === 1 && targetCh === 2) {
    return { left, right: rightSrc, sampleRate, channels: 2, frameCount: srcLen };
  }

  const outLen = Math.max(1, Math.floor(srcLen / f));
  const outL = new Float32Array(outLen);
  const outR = targetCh === 2 ? new Float32Array(outLen) : null;
  const srcRate = Math.max(8000, Math.round(sampleRate / f));

  if (f === 1) {
    for (let i = 0; i < outLen; i++) {
      outL[i] = 0.5 * (left[i] + rightSrc[i]);
    }
    return { left: outL, right: outL, sampleRate: srcRate, channels: 1, frameCount: outLen };
  }

  const at = (arr, idx) => arr[idx < 0 ? 0 : idx >= srcLen ? srcLen - 1 : idx];

  for (let i = 0; i < outLen; i++) {
    const center = i * f;
    let l;
    let r = 0;
    if (f === 2) {
      // 3-tap low-pass FIR [0.25, 0.5, 0.25]
      l = 0.25 * at(left, center - 1) + 0.5 * at(left, center) + 0.25 * at(left, center + 1);
      if (targetCh === 2 || true) {
        r = 0.25 * at(rightSrc, center - 1) + 0.5 * at(rightSrc, center) + 0.25 * at(rightSrc, center + 1);
      }
    } else {
      // 5-tap low-pass FIR [0.1, 0.25, 0.3, 0.25, 0.1] for 3x+ decimation
      l =
        0.1 * at(left, center - 2) +
        0.25 * at(left, center - 1) +
        0.3 * at(left, center) +
        0.25 * at(left, center + 1) +
        0.1 * at(left, center + 2);
      r =
        0.1 * at(rightSrc, center - 2) +
        0.25 * at(rightSrc, center - 1) +
        0.3 * at(rightSrc, center) +
        0.25 * at(rightSrc, center + 1) +
        0.1 * at(rightSrc, center + 2);
    }

    if (targetCh === 1) {
      outL[i] = 0.5 * (l + r);
    } else {
      outL[i] = l;
      outR[i] = r;
    }
  }

  return {
    left: outL,
    right: outR || outL,
    sampleRate: srcRate,
    channels: targetCh,
    frameCount: outLen,
  };
}

const IMA_STEP_TABLE = new Int16Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
]);

const IMA_INDEX_TABLE = new Int8Array([
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8,
]);

function clampInt16(v) {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return v;
}

function clampStepIndex(idx) {
  if (idx < 0) return 0;
  if (idx > 88) return 88;
  return idx;
}

function floatToInt16(sample) {
  const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Encodes planar Float32 stereo/mono audio into a binary JAM1 frame (ArrayBuffer).
 */
export function encodeAudioPacket({
  codec = CODEC_PCM16,
  channels = 2,
  generation = 1,
  seq = 0,
  sampleRate = 48000,
  captureServerTimeMs = 0,
  left,
  right,
  adpcmState = null,
}) {
  const frameCount = left.length;
  const chCount = channels === 1 ? 1 : 2;

  let payloadBytes;
  if (codec === CODEC_ADPCM) {
    const nibbleBytesPerCh = Math.ceil(Math.max(0, frameCount - 1) / 2);
    payloadBytes = chCount * (4 + nibbleBytesPerCh);
  } else {
    payloadBytes = frameCount * chCount * 2;
  }

  const buffer = new ArrayBuffer(HEADER_BYTES + payloadBytes);
  const view = new DataView(buffer);

  view.setUint32(0, MAGIC_JAM1, true);
  view.setUint8(4, codec);
  view.setUint8(5, chCount);
  view.setUint16(6, generation & 0xffff, true);
  view.setUint32(8, seq >>> 0, true);
  view.setUint32(12, sampleRate >>> 0, true);
  view.setUint32(16, frameCount >>> 0, true);
  view.setFloat64(20, captureServerTimeMs, true);

  if (codec === CODEC_ADPCM) {
    const bytes = new Uint8Array(buffer, HEADER_BYTES);
    let offset = 0;
    const nibbleBytesPerCh = Math.ceil(Math.max(0, frameCount - 1) / 2);

    for (let ch = 0; ch < chCount; ch++) {
      const src = ch === 0 ? left : (right || left);
      let predictor = frameCount > 0 ? floatToInt16(src[0]) : 0;
      let stepIndex = adpcmState ? clampStepIndex(adpcmState[ch] || 0) : 0;

      // Per-channel 4-byte self-synchronizing state header
      view.setInt16(HEADER_BYTES + offset, predictor, true);
      bytes[offset + 2] = stepIndex;
      bytes[offset + 3] = 0;
      offset += 4;

      let outByte = 0;
      for (let i = 1; i < frameCount; i++) {
        const sample = floatToInt16(src[i]);
        let diff = sample - predictor;
        let sign = 0;
        if (diff < 0) {
          sign = 8;
          diff = -diff;
        }

        const step = IMA_STEP_TABLE[stepIndex];
        let nibble = 0;
        let vpdiff = step >> 3;

        if (diff >= step) {
          nibble |= 4;
          diff -= step;
          vpdiff += step;
        }
        if (diff >= (step >> 1)) {
          nibble |= 2;
          diff -= (step >> 1);
          vpdiff += (step >> 1);
        }
        if (diff >= (step >> 2)) {
          nibble |= 1;
          vpdiff += (step >> 2);
        }

        predictor = clampInt16(sign ? predictor - vpdiff : predictor + vpdiff);
        nibble |= sign;
        stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble]);

        if ((i & 1) === 1) {
          outByte = nibble & 0x0f;
        } else {
          bytes[offset++] = outByte | ((nibble & 0x0f) << 4);
        }
      }

      if (frameCount > 1 && ((frameCount - 1) & 1) === 1) {
        bytes[offset++] = outByte;
      }

      // Ensure exact alignment if frameCount <= 1
      if (frameCount <= 1) {
        offset += nibbleBytesPerCh;
      }

      if (adpcmState) {
        adpcmState[ch] = stepIndex;
      }
    }
  } else {
    let bytePos = HEADER_BYTES;
    if (chCount === 2) {
      const r = right || left;
      for (let i = 0; i < frameCount; i++) {
        view.setInt16(bytePos, floatToInt16(left[i]), true);
        view.setInt16(bytePos + 2, floatToInt16(r[i]), true);
        bytePos += 4;
      }
    } else {
      for (let i = 0; i < frameCount; i++) {
        view.setInt16(bytePos, floatToInt16(left[i]), true);
        bytePos += 2;
      }
    }
  }

  return buffer;
}

/**
 * Decodes a binary JAM1 frame into header metadata and planar Float32 stereo arrays.
 */
export function decodeAudioPacket(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < HEADER_BYTES) return null;
  const view = new DataView(arrayBuffer);
  if (view.getUint32(0, true) !== MAGIC_JAM1) return null;

  const codec = view.getUint8(4);
  const channels = view.getUint8(5) === 1 ? 1 : 2;
  const generation = view.getUint16(6, true);
  const seq = view.getUint32(8, true);
  const sampleRate = view.getUint32(12, true);
  const frameCount = view.getUint32(16, true);
  const captureServerTimeMs = view.getFloat64(20, true);

  if (!sampleRate || !frameCount || frameCount > 65536) return null;

  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);

  if (codec === CODEC_ADPCM) {
    const bytes = new Uint8Array(arrayBuffer, HEADER_BYTES);
    const nibbleBytesPerCh = Math.ceil(Math.max(0, frameCount - 1) / 2);
    const expectedPayload = channels * (4 + nibbleBytesPerCh);
    if (arrayBuffer.byteLength < HEADER_BYTES + expectedPayload) return null;

    let offset = 0;
    for (let ch = 0; ch < channels; ch++) {
      const dst = ch === 0 ? left : right;
      let predictor = view.getInt16(HEADER_BYTES + offset, true);
      let stepIndex = clampStepIndex(bytes[offset + 2]);
      offset += 4;

      if (frameCount > 0) {
        dst[0] = predictor / 32768;
      }

      let curByte = 0;
      for (let i = 1; i < frameCount; i++) {
        let nibble;
        if ((i & 1) === 1) {
          curByte = bytes[offset++];
          nibble = curByte & 0x0f;
        } else {
          nibble = (curByte >> 4) & 0x0f;
        }

        const step = IMA_STEP_TABLE[stepIndex];
        let vpdiff = step >> 3;
        if (nibble & 4) vpdiff += step;
        if (nibble & 2) vpdiff += (step >> 1);
        if (nibble & 1) vpdiff += (step >> 2);

        predictor = clampInt16((nibble & 8) ? predictor - vpdiff : predictor + vpdiff);
        stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble]);
        dst[i] = predictor / 32768;
      }
    }

    if (channels === 1) {
      right.set(left);
    }
  } else if (codec === CODEC_PCM16) {
    const expectedPayload = frameCount * channels * 2;
    if (arrayBuffer.byteLength < HEADER_BYTES + expectedPayload) return null;

    let bytePos = HEADER_BYTES;
    if (channels === 2) {
      for (let i = 0; i < frameCount; i++) {
        left[i] = view.getInt16(bytePos, true) / 32768;
        right[i] = view.getInt16(bytePos + 2, true) / 32768;
        bytePos += 4;
      }
    } else {
      for (let i = 0; i < frameCount; i++) {
        const s = view.getInt16(bytePos, true) / 32768;
        left[i] = s;
        right[i] = s;
        bytePos += 2;
      }
    }
  } else {
    return null;
  }

  return {
    codec,
    channels,
    generation,
    seq,
    sampleRate,
    frameCount,
    captureServerTimeMs,
    left,
    right,
  };
}

/**
 * Click-free, drift-compensated ring buffer with fractional interpolation
 * and PLL clock-sync tracking for multi-device audio synchronization.
 */
export class SyncAudioEngine {
  constructor(outputSampleRate = 48000, capacitySeconds = 4) {
    this.outputSampleRate = outputSampleRate;
    this.capacitySeconds = capacitySeconds;
    this.sourceSampleRate = 48000;
    this._allocateBuffer(48000);
    this.reset(-1, 48000);

    this.targetLatencyMs = 120;
    this.deviceTrimMs = 0;
    this.hardwareLatencyMs = 0;
    this.autoSync = false;
    this.resyncCount = 0;
    this._resyncRequested = false;
    this._manualResyncRequested = false;
    this.crossfadeActive = false;
    this.crossfadeFromL = 0;
    this.crossfadeFromR = 0;
    this.crossfadeTotal = 64;
  }

  _allocateBuffer(sampleRate) {
    this.sourceSampleRate = sampleRate;
    this.capacity = Math.max(4096, Math.ceil(sampleRate * this.capacitySeconds));
    this.leftBuf = new Float32Array(this.capacity);
    this.rightBuf = new Float32Array(this.capacity);
  }

  reset(generation = -1, sampleRate = this.sourceSampleRate) {
    if (sampleRate !== this.sourceSampleRate) {
      this._allocateBuffer(sampleRate);
    } else {
      this.leftBuf.fill(0);
      this.rightBuf.fill(0);
    }
    this.generation = generation;
    this.initialized = false;
    this.active = false;
    this.lastSeq = -1;
    this.readPos = 0;
    this.writePos = 0;
    this.writePosServerMs = 0;
    this.holdOutputFrames = 0;
    this.speedRatio = 1.0;
    this.syncErrorMs = 0;
    this.filteredErrorMs = 0;
    this.pitchLocked = false;
    this.bufferedMs = 0;
    this.fadeTotalSamples = Math.max(64, Math.round(0.015 * this.outputSampleRate));
    this.fadeSamplesRemaining = 0;
    this.underrunHysteresis = false;
    this.autoCushionMs = 0;
    this.lateStreaks = 0;
    this.lastUnderrunAtSampleMs = -10000;
    this.engineSampleMs = 0;
    this.lastOutL = 0;
    this.lastOutR = 0;
    this.status = 'waiting';
  }

  _maxCushionMs() {
    return this.targetLatencyMs >= 150 ? 240 : 120;
  }

  _bumpCushion(deltaMs) {
    if (!(deltaMs > 0)) return 0;
    const prev = this.autoCushionMs;
    const next = Math.min(this._maxCushionMs(), prev + deltaMs);
    const applied = next - prev;
    if (applied > 0) {
      this.autoCushionMs = next;
      if (this.initialized) {
        this.writePosServerMs += applied;
      }
    }
    return applied;
  }

  _decayCushion(deltaMs) {
    if (!(deltaMs > 0) || this.autoCushionMs <= 0) return;
    const applied = Math.min(this.autoCushionMs, deltaMs);
    this.autoCushionMs -= applied;
    if (this.initialized) {
      this.writePosServerMs -= applied;
    }
  }

  setParams({ targetLatencyMs, deviceTrimMs, hardwareLatencyMs, autoSync }) {
    if (typeof autoSync === 'boolean') {
      this.autoSync = autoSync;
    }
    if (Number.isFinite(targetLatencyMs)) {
      const nextTarget = Math.min(2500, Math.max(60, targetLatencyMs));
      const delta = nextTarget - this.targetLatencyMs;
      if (delta > 0) {
        const usedCushion = Math.min(this.autoCushionMs, delta);
        this.autoCushionMs -= usedCushion;
        if (this.initialized) {
          this.writePosServerMs += delta - usedCushion;
        }
      } else if (delta < 0 && this.initialized) {
        this.writePosServerMs += delta;
      }
      this.targetLatencyMs = nextTarget;
    }
    if (Number.isFinite(deviceTrimMs)) {
      this.deviceTrimMs = Math.min(500, Math.max(-500, deviceTrimMs));
    }
    if (Number.isFinite(hardwareLatencyMs)) {
      this.hardwareLatencyMs = Math.min(200, Math.max(0, hardwareLatencyMs));
    }
  }

  resyncNow(manual = true) {
    if (manual) {
      this._manualResyncRequested = true;
    } else {
      this._resyncRequested = true;
    }
  }

  pushPacket(packet, nowServerMs) {
    if (!packet || !Number.isFinite(nowServerMs)) return;

    const genChanged = packet.generation !== this.generation;
    const rateChanged = packet.sampleRate !== this.sourceSampleRate;
    const seqWrappedSameGen = !genChanged && this.initialized && packet.seq + 8 < this.lastSeq;
    const prevEndMs = this._lastPacketEndServerMs;
    const contiguousTransition =
      this.initialized &&
      !seqWrappedSameGen &&
      Number.isFinite(prevEndMs) &&
      Number.isFinite(packet.captureServerTimeMs) &&
      packet.captureServerTimeMs >= prevEndMs - 140 &&
      packet.captureServerTimeMs <= prevEndMs + 420;

    if (genChanged || rateChanged || seqWrappedSameGen) {
      if (contiguousTransition && (genChanged || rateChanged)) {
        // Seamless codec/generation adaptation: preserve jitter cushion and queued buffer
        if (rateChanged && packet.sampleRate > 0 && this.sourceSampleRate > 0) {
          const srcLen = packet.left?.length || packet.frameCount || 0;
          const ratio = packet.sampleRate / this.sourceSampleRate;
          const outCount = Math.max(1, Math.round(srcLen / ratio));
          const resL = new Float32Array(outCount);
          const resR = new Float32Array(outCount);
          const srcL = packet.left;
          const srcR = packet.right || packet.left;
          for (let i = 0; i < outCount; i++) {
            const p = i * ratio;
            const i0 = Math.min(srcLen - 1, Math.floor(p));
            const i1 = Math.min(srcLen - 1, i0 + 1);
            const f = p - i0;
            resL[i] = srcL[i0] + (srcL[i1] - srcL[i0]) * f;
            resR[i] = srcR[i0] + (srcR[i1] - srcR[i0]) * f;
          }
          packet = {
            ...packet,
            sampleRate: this.sourceSampleRate,
            frameCount: outCount,
            left: resL,
            right: resR,
          };
        }
        this.generation = packet.generation;
        this.lastSeq = packet.seq - 1;
      } else {
        this.reset(packet.generation, packet.sampleRate);
      }
    }
    if (
      !this.initialized ||
      packet.seq > this.lastSeq
    ) {
      const durMs = ((packet.frameCount || packet.left?.length || 0) * 1000) / Math.max(8000, packet.sampleRate || 48000);
      if (Number.isFinite(packet.captureServerTimeMs)) {
        this._lastPacketEndServerMs = packet.captureServerTimeMs + durMs;
      }
    }

    const { seq, frameCount, captureServerTimeMs, left, right } = packet;
    if (this.initialized && seq <= this.lastSeq) {
      return; // Duplicate or out-of-order stale frame
    }

    let playServerMs =
      captureServerTimeMs +
      this.targetLatencyMs +
      this.deviceTrimMs -
      this.hardwareLatencyMs +
      this.autoCushionMs;
    const packetDurMs = (frameCount / this.sourceSampleRate) * 1000;

    if (!this.initialized) {
      let leadMs = playServerMs - nowServerMs;
      const staleLimitMs = -Math.max(180, Math.min(600, this.targetLatencyMs * 0.85));
      if (leadMs < staleLimitMs) {
        return; // Too old to anchor
      }

      if (leadMs < 0) {
        // Packet arrived slightly behind nominal room target: borrow only the minimum extra headroom
        const wantedCushion = Math.min(this._maxCushionMs(), Math.max(this.autoCushionMs, -leadMs + 14));
        if (wantedCushion > this.autoCushionMs) {
          this.autoCushionMs = wantedCushion;
          playServerMs =
            captureServerTimeMs +
            this.targetLatencyMs +
            this.deviceTrimMs -
            this.hardwareLatencyMs +
            this.autoCushionMs;
          leadMs = playServerMs - nowServerMs;
        }
      }

      if (leadMs >= 0) {
        const leadFrames = Math.min(
          Math.floor(this.capacity * 0.75),
          Math.round((leadMs / 1000) * this.sourceSampleRate)
        );
        this._writeSilence(leadFrames);
        this._writeSamples(left, right, 0, frameCount);
        this.readPos = 0;
        this.underrunHysteresis = false;
      } else {
        // Still behind even after max cushion: keep full packet and enter brief pre-roll hysteresis
        // rather than playing a starved 12ms stub that underruns immediately.
        this._writeSamples(left, right, 0, frameCount);
        this.readPos = 0;
        this.underrunHysteresis = true;
      }

      this.writePosServerMs = playServerMs + packetDurMs;
      this.lastSeq = seq;
      this.initialized = true;
      this.active = true;
      this.fadeSamplesRemaining = this.fadeTotalSamples;
      this.status = this.underrunHysteresis ? 'buffering' : 'syncing';
      return;
    }

    // Check for packet gaps
    const gapPackets = seq - this.lastSeq - 1;
    if (gapPackets > 0) {
      const stallGapThresholdMs = Math.max(350, Math.min(900, this.targetLatencyMs));
      if (gapPackets > 14 || (gapPackets * packetDurMs) > stallGapThresholdMs) {
        // Long stall: re-anchor cleanly on this packet
        this.reset(packet.generation, packet.sampleRate);
        this.pushPacket(packet, nowServerMs);
        return;
      }
      // Brief packet drop (1-2 frames): bridge smoothly with short pitch-cycle PLC taper
      // so speech/vocals do not suffer a harsh silent dropout before crossfading back in.
      const gapFrames = gapPackets * frameCount;
      if (gapPackets <= 2) {
        this._writeConcealedGap(gapFrames);
        this._writeSamplesWithFadeIn(left, right, Math.min(64, frameCount));
      } else {
        this._fadePreviousTail(Math.min(128, frameCount));
        this._writeSilence(gapFrames);
        this._writeSamplesWithFadeIn(left, right, Math.min(128, frameCount));
      }
    } else {
      this._writeSamples(left, right, 0, frameCount);
    }

    this.writePosServerMs = playServerMs + packetDurMs;
    this.lastSeq = seq;

    // Prevent buffer overflow if render hasn't pulled in a while (e.g. tab suspended)
    const queued = this.writePos - this.readPos;
    const maxSafeQueued = Math.floor(this.capacity * 0.8);
    if (queued > maxSafeQueued) {
      const keepTargetMs = this.targetLatencyMs + this.autoCushionMs;
      this.readPos = this.writePos - Math.round((keepTargetMs / 1000) * this.sourceSampleRate);
      this.fadeSamplesRemaining = this.fadeTotalSamples;
    }
  }

  _writeConcealedGap(count) {
    const cycleLen = Math.min(240, this.writePos);
    if (cycleLen < 16) {
      this._writeDecayingTail(count);
      return;
    }
    const basePos = this.writePos - cycleLen;
    let g = 1.0;
    for (let i = 0; i < count; i++) {
      g *= 0.9972;
      const srcIdx = (basePos + (i % cycleLen)) % this.capacity;
      const idx = this.writePos % this.capacity;
      this.leftBuf[idx] = this.leftBuf[srcIdx] * g;
      this.rightBuf[idx] = this.rightBuf[srcIdx] * g;
      this.writePos++;
    }
  }

  _writeSilence(count) {
    for (let i = 0; i < count; i++) {
      const idx = this.writePos % this.capacity;
      this.leftBuf[idx] = 0;
      this.rightBuf[idx] = 0;
      this.writePos++;
    }
  }

  _writeDecayingTail(count) {
    const hasPrev = this.writePos > 0;
    const prevIdx = hasPrev ? (this.writePos - 1) % this.capacity : 0;
    let l = hasPrev ? this.leftBuf[prevIdx] : 0;
    let r = hasPrev ? this.rightBuf[prevIdx] : 0;
    for (let i = 0; i < count; i++) {
      l *= 0.992;
      r *= 0.992;
      const idx = this.writePos % this.capacity;
      this.leftBuf[idx] = l;
      this.rightBuf[idx] = r;
      this.writePos++;
    }
  }

  _writeSamples(left, right, startOffset, count) {
    for (let i = 0; i < count; i++) {
      const idx = this.writePos % this.capacity;
      this.leftBuf[idx] = left[startOffset + i];
      this.rightBuf[idx] = right[startOffset + i];
      this.writePos++;
    }
  }

  _writeSamplesWithFadeIn(left, right, fadeLen) {
    for (let i = 0; i < left.length; i++) {
      const idx = this.writePos % this.capacity;
      const gain = i < fadeLen ? i / fadeLen : 1;
      this.leftBuf[idx] = left[i] * gain;
      this.rightBuf[idx] = right[i] * gain;
      this.writePos++;
    }
  }

  _fadePreviousTail(fadeLen) {
    const len = Math.min(fadeLen, this.writePos);
    for (let i = 0; i < len; i++) {
      const idx = (this.writePos - len + i) % this.capacity;
      const gain = 1 - i / len;
      this.leftBuf[idx] *= gain;
      this.rightBuf[idx] *= gain;
    }
  }

  /**
   * Renders `outL.length` frames of synchronized audio at `nowServerMs`.
   */
  render(outL, outR, nowServerMs) {
    const outLen = outL.length;
    this.engineSampleMs += (outLen / this.outputSampleRate) * 1000;

    if (!this.initialized || !this.active) {
      outL.fill(0);
      outR.fill(0);
      this.bufferedMs = 0;
      return;
    }

    if (this.holdOutputFrames > 0) {
      const silentFrames = Math.min(outLen, this.holdOutputFrames);
      for (let i = 0; i < silentFrames; i++) {
        outL[i] = 0;
        outR[i] = 0;
      }
      this.holdOutputFrames -= silentFrames;
      if (silentFrames === outLen) {
        return;
      }
      // Fill remaining tail after hold completes
      const subL = outL.subarray(silentFrames);
      const subR = outR.subarray(silentFrames);
      this.render(subL, subR, nowServerMs + (silentFrames / this.outputSampleRate) * 1000);
      return;
    }

    let queuedFrames = this.writePos - this.readPos;
    this.bufferedMs = Math.max(0, (queuedFrames / this.sourceSampleRate) * 1000);

    // Keep post-underrun recovery brisk so transient WAN/P2P jitter never causes prolonged silence blackouts
    const isOnlineLatency = this.targetLatencyMs >= 150;
    const resumeMs = isOnlineLatency
      ? Math.min(0.115, Math.max(0.068, this.targetLatencyMs * 0.00028) + this.autoCushionMs * 0.00022)
      : Math.min(0.034, 0.022 + this.autoCushionMs * 0.0001);
    const resumeFrames = Math.max(4, Math.round(resumeMs * this.sourceSampleRate));
    if (queuedFrames <= 2 || (this.underrunHysteresis && queuedFrames < resumeFrames)) {
      this._fillDecayingSilence(outL, outR, 0);
      if (!this.underrunHysteresis) {
        // Keep underrun cushion bumps minimal and bounded so browsers stay close to room target
        const sinceLastMs = this.engineSampleMs - this.lastUnderrunAtSampleMs;
        this._bumpCushion(sinceLastMs <= 3000 ? 12 : 8);
        this.lastUnderrunAtSampleMs = this.engineSampleMs;
      }
      this.status = 'buffering';
      this.underrunHysteresis = true;
      this.fadeSamplesRemaining = Math.min(this.fadeTotalSamples, 96);
      return;
    }

    if (this.underrunHysteresis) {
      // Ensure writePosServerMs leads nowServerMs before unmuting so snap doesn't wipe the recovery buffer
      const headroomMs = this.writePosServerMs - nowServerMs;
      const minHeadroom = isOnlineLatency ? 38 : 18;
      if (headroomMs < minHeadroom) {
        this._bumpCushion(Math.max(4, Math.min(isOnlineLatency ? 24 : 18, (isOnlineLatency ? 44 : 20) - headroomMs)));
      }
      this.underrunHysteresis = false;
      this.lateStreaks = 0;
      this.filteredErrorMs = 0;
      this.speedRatio = 1.0;
      this.pitchLocked = true;
    }

    // Compute exact sync error: positive => playing too late (speed up), negative => too early (slow down)
    const scheduledReadServerMs =
      this.writePosServerMs - (queuedFrames / this.sourceSampleRate) * 1000;
    const rawErrorMs = nowServerMs - scheduledReadServerMs;
    this.syncErrorMs = rawErrorMs;

    // Explicit manual Resync always snaps tightly; periodic Auto Sync uses smooth inaudible PLL on Online links (<55ms)
    const doManual = this._manualResyncRequested;
    this._manualResyncRequested = false;
    const wantAutoSnap = this.autoSync && this._resyncRequested;
    this._resyncRequested = false;
    const snapThresholdMs = doManual
      ? 6.0
      : isOnlineLatency
        ? (this.autoSync ? 55 : 68)
        : wantAutoSnap
          ? 6.5
          : this.autoSync
            ? 14
            : 22;
    const negSnapThresholdMs = doManual
      ? 6.0
      : isOnlineLatency
        ? 65
        : snapThresholdMs;
    const isLargeStepJump = Math.abs(rawErrorMs) >= 120;
    const minSafeSnapSec =
      doManual || !isOnlineLatency || isLargeStepJump
        ? (doManual || this.autoSync ? 0.008 : 0.022)
        : 0.038;
    const minSafeSnapFrames = Math.max(128, Math.round(minSafeSnapSec * this.sourceSampleRate));
    let effectiveRawErrorMs = rawErrorMs;
    if (rawErrorMs > snapThresholdMs) {
      const idealQueuedFrames = ((this.writePosServerMs - nowServerMs) / 1000) * this.sourceSampleRate;
      if (idealQueuedFrames >= minSafeSnapFrames && idealQueuedFrames < queuedFrames) {
        const oldIdx = Math.floor(this.readPos) % this.capacity;
        this.crossfadeFromL = Number.isFinite(this.leftBuf[oldIdx]) ? this.leftBuf[oldIdx] : this.lastOutL;
        this.crossfadeFromR = Number.isFinite(this.rightBuf[oldIdx]) ? this.rightBuf[oldIdx] : this.lastOutR;
        this.crossfadeActive = true;
        this.crossfadeTotal = 64;
        this.readPos = this.writePos - idealQueuedFrames;
        queuedFrames = idealQueuedFrames;
        this.fadeSamplesRemaining = 64;
        this.syncErrorMs = 0;
        this.filteredErrorMs = 0;
        this.speedRatio = 1.0;
        this.pitchLocked = true;
        this.lateStreaks = 0;
        this.status = 'synced';
        this.resyncCount++;
        effectiveRawErrorMs = 0;
      } else {
        this.lateStreaks++;
        if (this.lateStreaks >= 24) {
          this._bumpCushion(12);
          this.lateStreaks = 0;
        }
        effectiveRawErrorMs = Math.min(20, rawErrorMs);
      }
    } else if (rawErrorMs < -negSnapThresholdMs) {
      this.lateStreaks = 0;
      this.holdOutputFrames = Math.round((-rawErrorMs / 1000) * this.outputSampleRate);
      this.crossfadeActive = false;
      this.fadeSamplesRemaining = this.fadeTotalSamples;
      this._fillDecayingSilence(outL, outR, 0);
      this.syncErrorMs = 0;
      this.filteredErrorMs = 0;
      this.speedRatio = 1.0;
      this.pitchLocked = true;
      this.status = 'synced';
      this.resyncCount++;
      return;
    } else {
      this.lateStreaks = 0;
      const decayWaitMs = isOnlineLatency ? 2200 : 2800;
      if (this.autoCushionMs > 0 && this.engineSampleMs - this.lastUnderrunAtSampleMs > decayWaitMs) {
        const headroomMs = this.writePosServerMs - nowServerMs;
        // Return temporary cushion smoothly once network settles so buffer stays lean
        if (headroomMs > (isOnlineLatency ? 32 : 20) && this.bufferedMs > (isOnlineLatency ? 40 : 22)) {
          this._decayCushion(isOnlineLatency ? 0.02 : 0.008);
        }
      }
    }

    // Fast smooth PLL pulls moderate drift (-1..-40ms) back into alignment on Online while preserving crisp LAN pitch lock
    const emaAlpha = isOnlineLatency && this.autoSync ? 0.15 : 0.10;
    this.filteredErrorMs = this.filteredErrorMs * (1 - emaAlpha) + Math.max(-35, Math.min(35, effectiveRawErrorMs)) * emaAlpha;
    const errMag = Math.abs(this.filteredErrorMs);
    let targetRatio = 1.0;

    const unlockLimit = isOnlineLatency ? (this.autoSync ? 1.0 : 3.0) : (this.autoSync ? 2.0 : 4.2);
    const lockLimit = isOnlineLatency ? (this.autoSync ? 0.4 : 1.5) : (this.autoSync ? 0.8 : 2.0);
    if (this.pitchLocked) {
      if (errMag > unlockLimit) {
        this.pitchLocked = false;
      }
    } else if (errMag <= lockLimit) {
      this.pitchLocked = true;
    }

    if (this.pitchLocked) {
      targetRatio = 1.0;
      this.status = 'synced';
    } else {
      const slope = this.autoSync ? (isOnlineLatency ? 0.0014 : 0.0008) : (isOnlineLatency ? 0.0010 : 0.00045);
      const maxAdj = this.autoSync ? (isOnlineLatency ? 0.011 : 0.008) : (isOnlineLatency ? 0.0095 : 0.0035);
      const adj = Math.max(-maxAdj, Math.min(maxAdj, this.filteredErrorMs * slope));
      targetRatio = 1.0 + adj;
      this.status = Math.abs(rawErrorMs) <= 10 ? 'synced' : 'syncing';
    }

    // Slew speedRatio smoothly to prevent audible pitch jumps
    this.speedRatio += (targetRatio - this.speedRatio) * 0.08;
    if (this.pitchLocked && Math.abs(this.speedRatio - 1.0) < 0.0002) {
      this.speedRatio = 1.0;
    }

    const baseStep = this.sourceSampleRate / this.outputSampleRate;
    const step = baseStep * this.speedRatio;
    const maxReadable = this.writePos - 1.0001;

    for (let i = 0; i < outLen; i++) {
      if (this.readPos >= maxReadable) {
        this._fillDecayingSilence(outL, outR, i);
        if (!this.underrunHysteresis && i >= Math.floor(outLen * 0.5)) {
          this.fadeSamplesRemaining = Math.min(this.fadeTotalSamples, 64);
          const sinceLastMs = this.engineSampleMs - this.lastUnderrunAtSampleMs;
          this._bumpCushion(sinceLastMs <= 3000 ? 12 : 8);
          this.lastUnderrunAtSampleMs = this.engineSampleMs;
          this.status = 'synced';
          return;
        }
        this.fadeSamplesRemaining = this.fadeTotalSamples;
        if (!this.underrunHysteresis) {
          const sinceLastMs = this.engineSampleMs - this.lastUnderrunAtSampleMs;
          this._bumpCushion(sinceLastMs <= 3000 ? 14 : 10);
          this.lastUnderrunAtSampleMs = this.engineSampleMs;
        }
        this.underrunHysteresis = true;
        this.status = 'buffering';
        return;
      }

      const idx0 = Math.floor(this.readPos);
      const frac = this.readPos - idx0;
      const c0 = idx0 % this.capacity;
      const c1 = (idx0 + 1) % this.capacity;

      let l = this.leftBuf[c0] + (this.leftBuf[c1] - this.leftBuf[c0]) * frac;
      let r = this.rightBuf[c0] + (this.rightBuf[c1] - this.rightBuf[c0]) * frac;

      if (this.fadeSamplesRemaining > 0) {
        const denom = this.crossfadeActive ? this.crossfadeTotal : this.fadeTotalSamples;
        const gain = 1 - this.fadeSamplesRemaining / denom;
        if (this.crossfadeActive) {
          l = this.crossfadeFromL * (1 - gain) + l * gain;
          r = this.crossfadeFromR * (1 - gain) + r * gain;
        } else {
          l *= gain;
          r *= gain;
        }
        this.fadeSamplesRemaining--;
        if (this.fadeSamplesRemaining <= 0) {
          this.crossfadeActive = false;
        }
      }

      outL[i] = l;
      outR[i] = r;
      this.lastOutL = l;
      this.lastOutR = r;
      this.readPos += step;
    }
  }

  _fillDecayingSilence(outL, outR, startIdx) {
    let l = this.lastOutL;
    let r = this.lastOutR;
    for (let i = startIdx; i < outL.length; i++) {
      l *= 0.92;
      r *= 0.92;
      if (Math.abs(l) < 1e-6) l = 0;
      if (Math.abs(r) < 1e-6) r = 0;
      outL[i] = l;
      outR[i] = r;
    }
    this.lastOutL = l;
    this.lastOutR = r;
  }
}
