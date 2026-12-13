import { decodeAudioPacket } from './dsp-core.js';

const EQ_PRESETS = {
  flat: { bass: 0, mid: 0, treble: 0 },
  bass: { bass: 6.5, mid: -1, treble: 1.5 },
  club: { bass: 5.5, mid: -2, treble: 4.5 },
  vocal: { bass: -2, mid: 4.5, treble: 2.5 },
};

/**
 * Native audio-thread playout engine using scheduled AudioBufferSourceNodes
 * with 64-sample overlap-add crossfades. Works on insecure HTTP LAN origins
 * (phones over Wi-Fi) without any main-thread ScriptProcessor stuttering.
 */
class ScheduledAudioEngine {
  constructor(audioCtx, outputNode) {
    this.audioCtx = audioCtx;
    this.outputNode = outputNode;
    this.activeSources = new Set();

    this.targetLatencyMs = 120;
    this.deviceTrimMs = 0;
    this.hardwareLatencyMs = 0;

    this.reset(-1);
  }

  setParams({ targetLatencyMs, deviceTrimMs, hardwareLatencyMs }) {
    if (Number.isFinite(targetLatencyMs)) {
      this.targetLatencyMs = Math.min(2500, Math.max(60, targetLatencyMs));
    }
    if (Number.isFinite(deviceTrimMs)) {
      this.deviceTrimMs = Math.min(500, Math.max(-500, deviceTrimMs));
    }
    if (Number.isFinite(hardwareLatencyMs)) {
      this.hardwareLatencyMs = Math.min(200, Math.max(0, hardwareLatencyMs));
    }
  }

  reset(generation = -1) {
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore already-stopped sources
      }
    }
    this.activeSources.clear();

    this.generation = generation;
    this.lastSeq = -1;
    this.scheduledSeq = -1;
    this.pending = null;
    this.nextCtxTime = null;
    this.wasUnderrun = true;
    this.prevHadOverlap = false;
    this.syncErrorMs = 0;
    this.filteredErrorMs = 0;
    this.pitchLocked = true;
    this.speedRatio = 1.0;
    this.bufferedMs = 0;
    this.status = 'waiting';
  }

  pushPacket(packet, audioEpochServerMs) {
    if (!packet || !Number.isFinite(audioEpochServerMs)) return;

    if (packet.generation !== this.generation || (this.lastSeq >= 0 && packet.seq + 8 < this.lastSeq)) {
      this.reset(packet.generation);
    }
    if (packet.seq <= this.lastSeq) return;
    this.lastSeq = packet.seq;

    const playServerMs =
      packet.captureServerTimeMs + this.targetLatencyMs + this.deviceTrimMs - this.hardwareLatencyMs;
    const targetCtxTime = (playServerMs - audioEpochServerMs) / 1000;

    // Hold 1 packet lookahead (~20ms) inside target buffer for seamless OLA crossfades
    if (!this.pending) {
      this.pending = { packet, targetCtxTime };
      return;
    }

    const curr = this.pending;
    const next = { packet, targetCtxTime };
    this.pending = next;

    const nowCtx = this.audioCtx.currentTime;
    let startCtxTime;

    // Mobile audioCtx.currentTime steps in ~10-20ms hardware quanta; absorb minor scheduling lag smoothly
    if (this.nextCtxTime === null || this.nextCtxTime < nowCtx - 0.035) {
      // Initial anchor or genuine underrun recovery
      const staleLimitSec = Math.max(0.25, Math.min(0.7, (this.targetLatencyMs / 1000) * 0.85));
      if (curr.targetCtxTime < nowCtx - staleLimitSec) {
        this.status = 'buffering';
        this.wasUnderrun = true;
        this.prevHadOverlap = false;
        this.nextCtxTime = null;
        this.bufferedMs = 0;
        return;
      }
      startCtxTime = Math.max(nowCtx + 0.018, curr.targetCtxTime);
      this.wasUnderrun = true;
      this.prevHadOverlap = false;
      this.filteredErrorMs = 0;
      this.pitchLocked = false;
      this.speedRatio = 1.0;
    } else {
      const seqGap = curr.packet.seq - this.scheduledSeq - 1;
      if (seqGap > 0) {
        const stallThresholdSec = Math.max(0.35, Math.min(0.95, this.targetLatencyMs / 1000));
        if (seqGap > 14 || curr.targetCtxTime > this.nextCtxTime + stallThresholdSec) {
          startCtxTime = Math.max(nowCtx + 0.018, curr.targetCtxTime);
          this.wasUnderrun = true;
          this.prevHadOverlap = false;
          this.filteredErrorMs = 0;
          this.pitchLocked = false;
          this.speedRatio = 1.0;
        } else {
          const gapSec = (seqGap * curr.packet.frameCount) / curr.packet.sampleRate;
          startCtxTime = Math.max(nowCtx + 0.012, this.nextCtxTime + gapSec);
          this.wasUnderrun = true;
          this.prevHadOverlap = false;
        }
      } else {
        startCtxTime = Math.max(nowCtx + 0.004, this.nextCtxTime);
      }
    }

    if (startCtxTime - nowCtx > 2.8) {
      startCtxTime = nowCtx + this.targetLatencyMs / 1000;
    }

    let syncErrorMs = (startCtxTime - curr.targetCtxTime) * 1000;
    let targetRate = 1.0;
    const snapLimitMs = 28;

    if (Math.abs(syncErrorMs) > snapLimitMs && curr.targetCtxTime >= nowCtx + 0.012) {
      startCtxTime = curr.targetCtxTime;
      syncErrorMs = 0;
      this.filteredErrorMs = 0;
      this.pitchLocked = true;
      this.speedRatio = 1.0;
      this.wasUnderrun = true;
      this.prevHadOverlap = false;
    } else {
      // Smooth error with tight hysteresis deadband & inaudible ±0.28% micro-tracking (<5 cents)
      // so phones never bend vocals/music slower on Wi-Fi or 4G jitter.
      this.filteredErrorMs = this.filteredErrorMs * 0.88 + syncErrorMs * 0.12;
      const errMag = Math.abs(this.filteredErrorMs);
      if (this.pitchLocked) {
        if (errMag > 4.2) this.pitchLocked = false;
      } else if (errMag <= 2.0) {
        this.pitchLocked = true;
      }

      if (this.pitchLocked) {
        targetRate = 1.0;
        this.status = 'synced';
      } else {
        const adj = Math.max(-0.0028, Math.min(0.0028, this.filteredErrorMs * 0.00035));
        targetRate = 1.0 + adj;
        this.status = Math.abs(syncErrorMs) <= 12 ? 'synced' : 'syncing';
      }
    }

    this.speedRatio = this.speedRatio + (targetRate - this.speedRatio) * 0.14;
    if (this.pitchLocked && Math.abs(this.speedRatio - 1.0) < 0.0002) {
      this.speedRatio = 1.0;
    }
    const rate = this.speedRatio;

    const fc = curr.packet.frameCount;
    const contiguous = next.packet.seq === curr.packet.seq + 1;
    const needEdgeBlend = !contiguous || this.wasUnderrun || Math.abs(rate - 1.0) >= 0.0005;
    const ov = contiguous && needEdgeBlend ? Math.min(16, fc, next.packet.frameCount) : 0;
    const bufLen = fc + ov;

    const audioBuf = this.audioCtx.createBuffer(2, bufLen, curr.packet.sampleRate);
    const chL = audioBuf.getChannelData(0);
    const chR = audioBuf.getChannelData(1);

    chL.set(curr.packet.left, 0);
    chR.set(curr.packet.right, 0);

    const fadeInLen = Math.min(48, fc);
    if (this.wasUnderrun) {
      for (let i = 0; i < fadeInLen; i++) {
        const g = i / fadeInLen;
        chL[i] *= g;
        chR[i] *= g;
      }
    } else if (this.prevHadOverlap && ov > 0) {
      const blendInLen = Math.min(16, fc);
      for (let i = 0; i < blendInLen; i++) {
        const g = i / blendInLen;
        chL[i] *= g;
        chR[i] *= g;
      }
    }

    if (ov > 0) {
      for (let j = 0; j < ov; j++) {
        const g = 1 - j / ov;
        chL[fc + j] = next.packet.left[j] * g;
        chR[fc + j] = next.packet.right[j] * g;
      }
      this.prevHadOverlap = true;
    } else if (!contiguous) {
      const fadeOutLen = Math.min(48, fc);
      for (let j = 0; j < fadeOutLen; j++) {
        const idx = fc - fadeOutLen + j;
        const g = 1 - j / fadeOutLen;
        chL[idx] *= g;
        chR[idx] *= g;
      }
      this.prevHadOverlap = false;
    } else {
      this.prevHadOverlap = false;
    }

    const src = this.audioCtx.createBufferSource();
    src.buffer = audioBuf;
    src.playbackRate.value = rate;
    src.connect(this.outputNode);
    src.onended = () => this.activeSources.delete(src);
    this.activeSources.add(src);
    src.start(startCtxTime);

    this.scheduledSeq = curr.packet.seq;
    this.nextCtxTime = startCtxTime + fc / curr.packet.sampleRate / rate;
    this.wasUnderrun = false;
    this.syncErrorMs = syncErrorMs;
    this.speedRatio = rate;
    this.bufferedMs = Math.max(0, (this.nextCtxTime - nowCtx) * 1000);
  }

  refreshBufferMetric() {
    if (this.nextCtxTime === null) {
      this.bufferedMs = 0;
      return;
    }
    const remaining = (this.nextCtxTime - this.audioCtx.currentTime) * 1000;
    this.bufferedMs = Math.max(0, remaining);
    if (remaining <= 0 && this.status !== 'waiting') {
      this.status = 'buffering';
    }
  }
}

/**
 * Synchronized multi-device audio playout engine.
 * Runs AudioWorklet on secure contexts (localhost / HTTPS) and native-thread
 * ScheduledAudioEngine on plain HTTP LAN origins so mobile phones play smoothly
 * with zero main-thread stutter and zero certificate prompts.
 */
export class SyncPlayerEngine {
  constructor({ clockSync, onStats }) {
    this.clockSync = clockSync;
    this.onStats = onStats;

    this.audioCtx = null;
    this.playNode = null;
    this.scheduledEngine = null;
    this.useWorklet = false;

    this.lowShelf = null;
    this.midPeak = null;
    this.highShelf = null;
    this.limiter = null;
    this.masterGain = null;
    this.muteGain = null;
    this.analyser = null;

    this.enabled = false;
    this.muted = false;
    this.volume = 1.4;
    this.masterVolume = 1.0;
    this.targetLatencyMs = 120;
    this.adaptiveBufferMs = 0;
    this.deviceTrimMs = 0;
    this.eq = { ...EQ_PRESETS.flat };

    this.audioEpochServerMs = null;
    this._epochUpdates = 0;
    this._clockLockedAtEpoch = false;
    this._hasOutputTimestamp = false;
    this._lastPushedHwLatMs = -1;
    this._epochTimer = null;
    this._statsTimer = null;
    this._wakeLock = null;
    this._lastPacketAt = 0;
    this._lastUnderrunAt = 0;
    this._lastBufferDecayAt = Date.now();

    this.latestStats = {
      syncErrorMs: 0,
      bufferedMs: 0,
      status: 'waiting',
      speedRatio: 1.0,
      engineMode: 'uninitialized',
      sampleRate: 48000,
    };
  }

  async enable() {
    if (!this.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx({ latencyHint: 'interactive' });
      this.audioCtx = ctx;

      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      // Music chain: Source -> 3-Band EQ -> Boost Gain (0..2.5x) -> Safety Limiter (-1dB) -> Mute -> Analyser -> Output
      this.lowShelf = ctx.createBiquadFilter();
      this.lowShelf.type = 'lowshelf';
      this.lowShelf.frequency.value = 115;
      this.lowShelf.gain.value = this.eq.bass;

      this.midPeak = ctx.createBiquadFilter();
      this.midPeak.type = 'peaking';
      this.midPeak.frequency.value = 1100;
      this.midPeak.Q.value = 0.85;
      this.midPeak.gain.value = this.eq.mid;

      this.highShelf = ctx.createBiquadFilter();
      this.highShelf.type = 'highshelf';
      this.highShelf.frequency.value = 6500;
      this.highShelf.gain.value = this.eq.treble;

      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = this.volume;

      this.limiter = ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -1.0;
      this.limiter.knee.value = 3;
      this.limiter.ratio.value = 18;
      this.limiter.attack.value = 0.001;
      this.limiter.release.value = 0.08;

      this.muteGain = ctx.createGain();
      this.muteGain.gain.value = this.muted ? 0 : 1;

      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.72;

      this.lowShelf
        .connect(this.midPeak)
        .connect(this.highShelf)
        .connect(this.masterGain)
        .connect(this.limiter)
        .connect(this.analyser)
        .connect(this.muteGain)
        .connect(ctx.destination);

      this._updateAudioEpoch(true);

      let workletReady = false;
      if (window.isSecureContext && ctx.audioWorklet) {
        try {
          await ctx.audioWorklet.addModule('/js/player-worklet.js');
          const worklet = new AudioWorkletNode(ctx, 'wavejam-player-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: {
              audioEpochServerMs: this.audioEpochServerMs,
            },
          });
          worklet.port.onmessage = (e) => {
            if (e.data?.type === 'stats') {
              this._updateAdaptiveJitterCushion(e.data);
              this.latestStats = {
                ...e.data,
                adaptiveBufferMs: this.adaptiveBufferMs,
                engineMode: 'AudioWorklet',
                sampleRate: ctx.sampleRate,
              };
              this.onStats?.(this.latestStats);
            }
          };
          worklet.connect(this.lowShelf);
          this.playNode = worklet;
          this.useWorklet = true;
          workletReady = true;
        } catch (err) {
          console.warn('AudioWorklet unavailable, using Scheduled Native Engine:', err);
        }
      }

      if (!workletReady) {
        this.scheduledEngine = new ScheduledAudioEngine(ctx, this.lowShelf);
        this.useWorklet = false;
        this.latestStats.engineMode = 'Native-Sync';
        this.latestStats.sampleRate = ctx.sampleRate;

        this._statsTimer = setInterval(() => {
          if (!this.scheduledEngine) return;
          this.scheduledEngine.refreshBufferMetric();
          const s = {
            syncErrorMs: this.scheduledEngine.syncErrorMs,
            bufferedMs: this.scheduledEngine.bufferedMs,
            status: this.scheduledEngine.status,
            speedRatio: this.scheduledEngine.speedRatio,
            engineMode: 'Native-Sync',
            sampleRate: ctx.sampleRate,
          };
          this._updateAdaptiveJitterCushion(s);
          this.latestStats = { ...s, adaptiveBufferMs: this.adaptiveBufferMs };
          this.onStats?.(this.latestStats);
        }, 250);
      }

      this._epochTimer = setInterval(() => this._updateAudioEpoch(false), 120);
      this._pushParams();
    }

    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    this.enabled = true;
    this._applyGain();
    this._requestWakeLock();
    return this.audioCtx.state;
  }

  async disable() {
    this.enabled = false;
    this.resetBuffer();
    if (this._wakeLock) {
      try {
        await this._wakeLock.release();
      } catch {
        // ignore
      }
      this._wakeLock = null;
    }
  }

  async destroy() {
    await this.disable();
    if (this._epochTimer) {
      clearInterval(this._epochTimer);
      this._epochTimer = null;
    }
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
    }
    this.playNode = null;
    this.scheduledEngine = null;
  }

  resetBuffer() {
    if (this.clockSync && !this.clockSync.initialized && this.clockSync.offsetMs === 0) {
      return;
    }

    if (this.useWorklet && this.playNode?.port) {
      this.playNode.port.postMessage({ type: 'reset' });
    } else if (this.scheduledEngine) {
      this.scheduledEngine.reset(-1);
    }
    this.adaptiveBufferMs = 0;
    this.latestStats.status = 'waiting';
    this.latestStats.bufferedMs = 0;
  }

  pushPacketBuffer(arrayBuffer) {
    if (!this.enabled || !this.audioCtx) return;
    this._lastPacketAt = Date.now();
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }

    if (this.clockSync && !this.clockSync.initialized && this.clockSync.offsetMs === 0) {
      return;
    }

    if (this.useWorklet && this.playNode?.port) {
      const copy = arrayBuffer.slice(0);
      this.playNode.port.postMessage(
        {
          type: 'packet',
          buffer: copy,
          fallbackServerMs: this.clockSync.nowServerMs(),
        },
        [copy]
      );
    } else if (this.scheduledEngine) {
      const packet = decodeAudioPacket(arrayBuffer);
      if (packet) {
        this.scheduledEngine.pushPacket(packet, this.audioEpochServerMs);
      }
    }
  }

  setTargetLatency(ms) {
    this.targetLatencyMs = ms;
    this._pushParams();
  }

  setDeviceTrim(ms) {
    this.deviceTrimMs = ms;
    this._pushParams();
  }

  setVolume(val) {
    this.volume = Math.max(0, Math.min(2.5, Number(val)));
    this._applyGain();
  }

  setMasterVolume(val) {
    const num = Number(val);
    this.masterVolume = Number.isFinite(num) ? Math.max(0, Math.min(2.0, num)) : 1.0;
    this._applyGain();
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this._applyGain();
  }

  setEqPreset(name) {
    const preset = EQ_PRESETS[name];
    if (!preset) return null;
    this.setEqBands(preset);
    return { ...preset };
  }

  setEqBands({ bass, mid, treble }) {
    if (Number.isFinite(bass)) this.eq.bass = bass;
    if (Number.isFinite(mid)) this.eq.mid = mid;
    if (Number.isFinite(treble)) this.eq.treble = treble;

    const t = this.audioCtx?.currentTime || 0;
    if (this.lowShelf) this.lowShelf.gain.setTargetAtTime(this.eq.bass, t, 0.02);
    if (this.midPeak) this.midPeak.gain.setTargetAtTime(this.eq.mid, t, 0.02);
    if (this.highShelf) this.highShelf.gain.setTargetAtTime(this.eq.treble, t, 0.02);
  }

  updateMediaSession(title, roomName) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title || 'Live Synced Audio',
        artist: roomName ? `WaveJam • ${roomName}` : 'WaveJam Sync',
        album: 'Multi-Device Jam Session',
      });
      navigator.mediaSession.playbackState = this.enabled ? 'playing' : 'paused';
    } catch {
      // ignore unsupported MediaMetadata quirks
    }
  }

  getAnalyserNode() {
    return this.analyser;
  }

  _applyGain() {
    if (!this.masterGain || !this.muteGain || !this.audioCtx) return;
    const t = this.audioCtx.currentTime;
    const combinedGain = this.volume * this.masterVolume;
    this.masterGain.gain.setTargetAtTime(combinedGain, t, 0.025);
    this.muteGain.gain.setTargetAtTime(this.enabled && !this.muted ? 1 : 0, t, 0.02);
  }

  _getHardwareLatencyMs() {
    if (!this.audioCtx || this._hasOutputTimestamp) return 0;
    const sec = this.audioCtx.outputLatency || this.audioCtx.baseLatency || 0;
    return Math.min(180, Math.max(0, sec * 1000));
  }

  _updateAudioEpoch(snap) {
    if (!this.audioCtx) return;

    // Prefer getOutputTimestamp() for exact hardware speaker playout alignment (avoids OS/Android buffer offset)
    const perfNow = performance.now();
    const ts =
      typeof this.audioCtx.getOutputTimestamp === 'function'
        ? this.audioCtx.getOutputTimestamp()
        : null;
    const tsValid = Boolean(
      ts &&
        Number.isFinite(ts.contextTime) &&
        ts.contextTime > 0 &&
        Number.isFinite(ts.performanceTime) &&
        ts.performanceTime > 0 &&
        Math.abs(ts.performanceTime - perfNow) < 1000
    );

    const prevHasTs = this._hasOutputTimestamp;
    this._hasOutputTimestamp = tsValid;
    const measuredEpoch = tsValid
      ? ts.performanceTime + this.clockSync.offsetMs - ts.contextTime * 1000
      : this.clockSync.nowServerMs() - this.audioCtx.currentTime * 1000;

    this._epochUpdates++;
    const clockJustLocked = Boolean(this.clockSync?.initialized && !this._clockLockedAtEpoch);
    if (this.clockSync?.initialized) {
      this._clockLockedAtEpoch = true;
    }

    if (
      snap ||
      clockJustLocked ||
      this.audioEpochServerMs === null ||
      (tsValid && !prevHasTs) ||
      Math.abs(measuredEpoch - this.audioEpochServerMs) > 90
    ) {
      this.audioEpochServerMs = measuredEpoch;
    } else {
      const alpha = this._epochUpdates <= 8 ? 0.14 : 0.015;
      const delta = (measuredEpoch - this.audioEpochServerMs) * alpha;
      const clampedDelta = this._epochUpdates > 8 ? Math.max(-3.0, Math.min(3.0, delta)) : delta;
      this.audioEpochServerMs += clampedDelta;
    }

    const hwLatMs = this._getHardwareLatencyMs();
    if (prevHasTs !== tsValid || Math.abs(hwLatMs - this._lastPushedHwLatMs) > 2) {
      this._pushParams();
    }

    if (this.clockSync && !this.clockSync.initialized && this.clockSync.offsetMs === 0) {
      return;
    }

    if (this.useWorklet && this.playNode?.port) {
      this.playNode.port.postMessage({
        type: 'epoch',
        audioEpochServerMs: this.audioEpochServerMs,
      });
    }
  }

  _updateAdaptiveJitterCushion() {
    // Keep targetLatencyMs strictly synchronized across all speakers in the room.
    // Individual receivers must not shift their own playout delay asynchronously.
    this.adaptiveBufferMs = 0;
  }

  _pushParams() {
    const hwLatMs = this._getHardwareLatencyMs();
    this._lastPushedHwLatMs = hwLatMs;
    const params = {
      targetLatencyMs: Math.min(2500, this.targetLatencyMs),
      deviceTrimMs: this.deviceTrimMs,
      hardwareLatencyMs: hwLatMs,
    };

    if (this.clockSync && !this.clockSync.initialized && this.clockSync.offsetMs === 0) {
      return;
    }

    if (this.useWorklet && this.playNode?.port) {
      this.playNode.port.postMessage({ type: 'params', ...params });
    } else if (this.scheduledEngine) {
      this.scheduledEngine.setParams(params);
    }
  }

  async _requestWakeLock() {
    if (!('wakeLock' in navigator) || this._wakeLock) return;
    try {
      this._wakeLock = await navigator.wakeLock.request('screen');
      this._wakeLock.addEventListener('release', () => {
        this._wakeLock = null;
      });
    } catch {
      // ignore
    }
  }
}
