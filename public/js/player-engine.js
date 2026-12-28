import { decodeAudioPacket } from './dsp-core.js?v=36';

function createSoftClipCurve(samples = 2049) {
  const curve = new Float32Array(samples);
  const knee = 0.44; // 0.88 input threshold scaled by 0.5 pre-gain (exact unity inside [-0.88, +0.88])
  const headroom = 0.5 - knee; // 0.06 -> 2.0x post-gain maps smoothly up to ±1.0 with C1 slope = 1.0
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    const a = Math.abs(x);
    if (a <= knee) {
      curve[i] = x;
    } else {
      const sign = x < 0 ? -1 : 1;
      curve[i] = sign * Math.min(0.5, knee + headroom * Math.tanh((a - knee) / headroom));
    }
  }
  return curve;
}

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
export class ScheduledAudioEngine {
  constructor(audioCtx, outputNode) {
    this.audioCtx = audioCtx;
    this.outputNode = outputNode;
    this.activeSources = new Set();

    this.targetLatencyMs = 120;
    this.deviceTrimMs = 0;
    this.hardwareLatencyMs = 0;
    this.autoSync = false;
    this.resyncCount = 0;
    this._resyncRequested = false;
    this._manualResyncRequested = false;

    this.reset(-1);
  }

  resyncNow(manual = true) {
    if (manual) {
      this._manualResyncRequested = true;
    } else {
      this._resyncRequested = true;
    }
  }

  setParams({ targetLatencyMs, deviceTrimMs, hardwareLatencyMs, autoSync }) {
    if (typeof autoSync === 'boolean') {
      this.autoSync = autoSync;
    }
    if (Number.isFinite(targetLatencyMs)) {
      const nextTarget = Math.min(2500, Math.max(60, targetLatencyMs));
      const delta = nextTarget - this.targetLatencyMs;
      if (delta > 0 && this.autoCushionMs > 0) {
        this.autoCushionMs = Math.max(0, this.autoCushionMs - delta);
      }
      this.targetLatencyMs = nextTarget;
    }
    if (Number.isFinite(deviceTrimMs)) {
      const nextTrim = Math.min(500, Math.max(-500, deviceTrimMs));
      if (this.nextCtxTime !== null && Math.abs(nextTrim - this.deviceTrimMs) >= 40) {
        this._manualResyncRequested = true;
      }
      this.deviceTrimMs = nextTrim;
    }
    if (Number.isFinite(hardwareLatencyMs)) {
      this.hardwareLatencyMs = Math.min(220, Math.max(0, hardwareLatencyMs));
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
    this._lastScheduledEndServerMs = NaN;
    this.queue = [];
    this.nextCtxTime = null;
    this.wasUnderrun = true;
    this.syncErrorMs = 0;
    this.filteredErrorMs = 0;
    this.pitchLocked = true;
    this.speedRatio = 1.0;
    this.bufferedMs = 0;
    this.autoCushionMs = 0;
    this.lateStreaks = 0;
    this.lastUnderrunCtxTime = -100;
    this.lastLowMarginCtxTime = -100;
    this.lastProactiveBumpCtxTime = -100;
    this.status = 'waiting';
  }

  _maxCushionMs() {
    return this.targetLatencyMs >= 150 ? 360 : 120;
  }

  _bumpCushion(deltaMs) {
    if (!(deltaMs > 0)) return 0;
    const prev = this.autoCushionMs;
    this.autoCushionMs = Math.min(this._maxCushionMs(), prev + deltaMs);
    return this.autoCushionMs - prev;
  }

  pushPacket(packet, audioEpochServerMs) {
    if (!packet || !Number.isFinite(audioEpochServerMs)) return;

    const genChanged = packet.generation !== this.generation;
    const seqWrappedSameGen = !genChanged && this.lastSeq >= 0 && packet.seq + 8 < this.lastSeq;
    const prevEndMs = this._lastPacketEndServerMs;
    const contiguousTransition =
      this.status !== 'waiting' &&
      this.lastSeq >= 0 &&
      !seqWrappedSameGen &&
      Number.isFinite(prevEndMs) &&
      Number.isFinite(packet.captureServerTimeMs) &&
      packet.captureServerTimeMs >= prevEndMs - 140 &&
      packet.captureServerTimeMs <= prevEndMs + 420;

    if (genChanged || seqWrappedSameGen) {
      if (genChanged && contiguousTransition) {
        this.generation = packet.generation;
        this.lastSeq = packet.seq - 1;
      } else {
        this.reset(packet.generation);
      }
    }
    if (packet.seq <= this.lastSeq) return;
    this.lastSeq = packet.seq;
    if (Number.isFinite(packet.captureServerTimeMs)) {
      const durMs = ((packet.frameCount || packet.left?.length || 0) * 1000) / Math.max(8000, packet.sampleRate || 48000);
      this._lastPacketEndServerMs = packet.captureServerTimeMs + durMs;
    }

    const pktDurMs = ((packet.frameCount || packet.left?.length || 240) * 1000) / Math.max(8000, packet.sampleRate || 48000);
    const maxQueuePkts = Math.max(60, Math.min(280, Math.round(1600 / Math.max(4, pktDurMs))));
    this.queue.push(packet);
    while (this.queue.length > maxQueuePkts) {
      this.queue.shift();
    }

    if (this.targetLatencyMs >= 150 && !this.wasUnderrun && this.nextCtxTime !== null) {
      const nowCtx = this.audioCtx.currentTime;
      const queuedMsNow = (this.nextCtxTime - nowCtx) * 1000;
      const netHeadroomMs = queuedMsNow - Math.min(0, this.deviceTrimMs);
      if (netHeadroomMs < 115 && queuedMsNow < 120) {
        this.lastLowMarginCtxTime = nowCtx;
        if (netHeadroomMs < 85 && this.autoCushionMs < this._maxCushionMs() && nowCtx - this.lastProactiveBumpCtxTime >= 0.2) {
          this._bumpCushion(Math.min(90, Math.max(16, 125 - netHeadroomMs)));
          this.lastProactiveBumpCtxTime = nowCtx;
        }
      }
    }

    this._drainQueue(audioEpochServerMs);
  }

  _targetCtxTimeFor(packet, audioEpochServerMs) {
    const playServerMs =
      packet.captureServerTimeMs +
      this.targetLatencyMs +
      this.deviceTrimMs -
      this.hardwareLatencyMs +
      this.autoCushionMs;
    return (playServerMs - audioEpochServerMs) / 1000;
  }

  _drainQueue(audioEpochServerMs) {
    if (!this.queue.length || !Number.isFinite(audioEpochServerMs)) return;
    const nowCtx = this.audioCtx.currentTime;

    // Detect if WebAudio hardware playout queue ran empty mid-stream -> clean recovery hysteresis
    if (this.nextCtxTime !== null && this.nextCtxTime < nowCtx - 0.012 && !this.wasUnderrun) {
      this.wasUnderrun = true;
      const online = this.targetLatencyMs >= 150;
      const recent = this.lastUnderrunCtxTime >= 0 && nowCtx - this.lastUnderrunCtxTime <= 4.0;
      this._bumpCushion(online ? (recent ? 48 : 32) : (recent ? 14 : 10));
      this.lastUnderrunCtxTime = nowCtx;
      this.lastLowMarginCtxTime = nowCtx;
    }

    if (this.wasUnderrun) {
      // Drop dead stale packets only while newer packets remain in queue
      const staleLimitSec = Math.max(0.25, Math.min(0.75, (this.targetLatencyMs / 1000) * 0.85));
      while (this.queue.length > 1) {
        const head = this.queue[0];
        const headEndCtx = this._targetCtxTimeFor(head, audioEpochServerMs) + head.frameCount / head.sampleRate;
        if (headEndCtx < nowCtx - staleLimitSec) {
          this.queue.shift();
        } else {
          break;
        }
      }

      const first = this.queue[0];
      if (!first) {
        this.status = 'buffering';
        this.bufferedMs = 0;
        return;
      }

      const firstTargetCtx = this._targetCtxTimeFor(first, audioEpochServerMs);
      let queuedAudioMs = 0;
      for (let i = 0; i < this.queue.length; i++) {
        queuedAudioMs += (this.queue[i].frameCount / this.queue[i].sampleRate) * 1000;
      }

      const isOnlineLatency = this.targetLatencyMs >= 150;
      const minResumeMs = isOnlineLatency
        ? Math.min(220, Math.max(72, this.targetLatencyMs * 0.16) + this.autoCushionMs * 0.42)
        : Math.min(34, 22 + this.autoCushionMs * 0.10);
      // Wait for pre-roll unless the first packet already holds healthy future lead
      if (firstTargetCtx < nowCtx + (isOnlineLatency ? 0.036 : 0.022) && queuedAudioMs < minResumeMs) {
        this.status = 'buffering';
        this.bufferedMs = queuedAudioMs;
        return;
      }

      const tail = this.queue[this.queue.length - 1];
      const tailEndCtx = this._targetCtxTimeFor(tail, audioEpochServerMs) + tail.frameCount / tail.sampleRate;
      const headroomMs = (tailEndCtx - (nowCtx + (isOnlineLatency ? 0.048 : 0.018))) * 1000;
      const maxCushion = this._maxCushionMs();
      if (headroomMs < (isOnlineLatency ? 110 : 14) && this.autoCushionMs < maxCushion) {
        const maxBump = isOnlineLatency ? 180 : 24;
        const targetHead = isOnlineLatency ? 140 : 20;
        this._bumpCushion(Math.max(8, Math.min(maxBump, targetHead - headroomMs)));
      }
      this.lastLowMarginCtxTime = nowCtx;
    }

    while (this.queue.length > 0) {
      const packet = this.queue.shift();
      this._schedulePacket(packet, audioEpochServerMs);
    }
  }

  _schedulePacket(packet, audioEpochServerMs) {
    const nowCtx = this.audioCtx.currentTime;
    const targetCtxTime = this._targetCtxTimeFor(packet, audioEpochServerMs);
    let startCtxTime;
    let isDiscontinuity = false;

    if (this.nextCtxTime === null || this.nextCtxTime < nowCtx - 0.012) {
      startCtxTime = Math.max(nowCtx + 0.020, targetCtxTime);
      if (this.nextCtxTime !== null) {
        this._bumpCushion(this.lastUnderrunCtxTime >= 0 && nowCtx - this.lastUnderrunCtxTime <= 3.0 ? 14 : 10);
        this.lastUnderrunCtxTime = nowCtx;
        startCtxTime = Math.max(startCtxTime, this._targetCtxTimeFor(packet, audioEpochServerMs));
      }
      this.wasUnderrun = true;
      isDiscontinuity = true;
      this.filteredErrorMs = 0;
      this.pitchLocked = false;
      this.speedRatio = 1.0;
    } else {
      const seqGap = packet.seq - this.scheduledSeq - 1;
      if (seqGap > 0) {
        const pktDurMs = (packet.frameCount / Math.max(8000, packet.sampleRate || 48000)) * 1000;
        const maxSeqGap = Math.max(14, Math.round(320 / Math.max(4, pktDurMs)));
        const stallThresholdSec = Math.max(0.35, Math.min(0.95, this.targetLatencyMs / 1000));
        if (seqGap > maxSeqGap || targetCtxTime > this.nextCtxTime + stallThresholdSec) {
          startCtxTime = Math.max(nowCtx + 0.020, targetCtxTime);
          this.wasUnderrun = true;
          isDiscontinuity = true;
          this.filteredErrorMs = 0;
          this.pitchLocked = false;
          this.speedRatio = 1.0;
        } else {
          const timedGapMs = Number.isFinite(this._lastScheduledEndServerMs) && Number.isFinite(packet.captureServerTimeMs)
            ? packet.captureServerTimeMs - this._lastScheduledEndServerMs
            : NaN;
          const gapMs = Number.isFinite(timedGapMs) && timedGapMs >= 0 && timedGapMs <= stallThresholdSec * 1250
            ? timedGapMs
            : Number.isFinite(timedGapMs) && timedGapMs >= -10 && timedGapMs < 0
              ? 0
              : (seqGap * packet.frameCount * 1000) / packet.sampleRate;
          const gapSec = gapMs / 1000;
          startCtxTime = Math.max(nowCtx + 0.012, this.nextCtxTime + gapSec);
          this.wasUnderrun = true;
          isDiscontinuity = true;
        }
      } else if (this.nextCtxTime < nowCtx + 0.004) {
        // Hardware cursor caught up close to end of queue: bump cushion tightly so playback stays continuous
        const gapFromPrev = nowCtx + 0.012 - this.nextCtxTime;
        startCtxTime = nowCtx + 0.012;
        if (gapFromPrev > 0.002) {
          isDiscontinuity = true;
          this._bumpCushion(this.lastUnderrunCtxTime >= 0 && nowCtx - this.lastUnderrunCtxTime <= 3.0 ? 14 : 10);
          this.lastUnderrunCtxTime = nowCtx;
        }
      } else {
        startCtxTime = this.nextCtxTime;
      }
    }

    if (startCtxTime - nowCtx > 2.8) {
      startCtxTime = nowCtx + (this.targetLatencyMs + this.autoCushionMs) / 1000;
    }

    let syncErrorMs = (startCtxTime - targetCtxTime) * 1000;
    let targetRate = 1.0;
    const isOnlineLatency = this.targetLatencyMs >= 150;
    const doManual = this._manualResyncRequested;
    this._manualResyncRequested = false;
    const wantResync = this.autoSync && this._resyncRequested;
    this._resyncRequested = false;
    const snapLimitMs = doManual
      ? 6.0
      : isOnlineLatency
        ? (this.autoSync ? 320 : 340)
        : wantResync
          ? 6.5
          : this.autoSync
            ? 16
            : 28;
    const isLargeStepJump = Math.abs(syncErrorMs) >= 160;
    const minLeadSec =
      doManual || !isOnlineLatency || isLargeStepJump
        ? (doManual || this.autoSync ? 0.010 : 0.022)
        : 0.120;
    const shouldHardSnap = doManual
      ? Math.abs(syncErrorMs) > snapLimitMs
      : isOnlineLatency
        ? (syncErrorMs > snapLimitMs || syncErrorMs < -850)
        : Math.abs(syncErrorMs) > snapLimitMs;

    let remainingQueueMs = 0;
    for (let qi = 0; qi < this.queue.length; qi++) {
      remainingQueueMs += (this.queue[qi].frameCount / this.queue[qi].sampleRate) * 1000;
    }
    const availableBufMs = Math.max(0, (startCtxTime - nowCtx) * 1000 + remainingQueueMs);

    if (shouldHardSnap && targetCtxTime >= nowCtx + minLeadSec) {
      startCtxTime = targetCtxTime;
      syncErrorMs = 0;
      this.filteredErrorMs = 0;
      this.pitchLocked = true;
      this.speedRatio = 1.0;
      this.wasUnderrun = true;
      isDiscontinuity = true;
      this.lateStreaks = 0;
      this.status = 'synced';
      this.resyncCount++;
    } else {
      if (syncErrorMs > 22 && availableBufMs < (isOnlineLatency ? 115 : 22)) {
        this.lateStreaks++;
        if (this.lateStreaks >= 12) {
          this._bumpCushion(isOnlineLatency ? 24 : 12);
          this.lateStreaks = 0;
        }
      } else {
        this.lateStreaks = 0;
        const decayWaitSec = isOnlineLatency ? 25.0 : 2.8;
        const lastTroubleCtx = Math.max(this.lastUnderrunCtxTime, this.lastLowMarginCtxTime);
        const sinceTroubleSec = nowCtx - lastTroubleCtx;
        if (syncErrorMs >= -8 && this.autoCushionMs > 0) {
          if (isOnlineLatency && availableBufMs > 195 && sinceTroubleSec > 6.0) {
            const pktSec = Math.max(0.004, packet.frameCount / Math.max(8000, packet.sampleRate || 48000));
            this.autoCushionMs = Math.max(0, this.autoCushionMs - pktSec * 24.0);
          } else if (
            startCtxTime - nowCtx > (isOnlineLatency ? 0.150 : 0.024) &&
            sinceTroubleSec > decayWaitSec
          ) {
            this.autoCushionMs = Math.max(0, this.autoCushionMs - (isOnlineLatency ? 0.05 : 0.06));
          }
        }
      }

      const emaAlpha = Math.abs(syncErrorMs) > 20 ? 0.22 : (isOnlineLatency && this.autoSync ? 0.15 : 0.12);
      this.filteredErrorMs = this.filteredErrorMs * (1 - emaAlpha) + Math.max(-450, Math.min(450, syncErrorMs)) * emaAlpha;
      const errMag = Math.abs(this.filteredErrorMs);
      const unlockLimit = isOnlineLatency ? (this.autoSync ? 1.0 : 3.0) : (this.autoSync ? 2.0 : 4.2);
      const lockLimit = isOnlineLatency ? (this.autoSync ? 0.4 : 1.5) : (this.autoSync ? 0.8 : 2.0);
      if (this.pitchLocked) {
        if (errMag > unlockLimit) this.pitchLocked = false;
      } else if (errMag <= lockLimit) {
        this.pitchLocked = true;
      }

      if (this.pitchLocked) {
        targetRate = 1.0;
        this.status = 'synced';
      } else {
        const errSign = this.filteredErrorMs >= 0 ? 1 : -1;
        let mag;
        if (this.autoSync && errMag > 18) {
          mag = Math.min(0.058, 0.014 + (Math.min(450, errMag) - 18) * 0.00042);
          if (errSign > 0) {
            const safeReserveMs = isOnlineLatency ? 85 : 16;
            const rampSpanMs = isOnlineLatency ? 70 : 18;
            const excessMs = Math.max(0, availableBufMs - safeReserveMs);
            const safeCap = excessMs <= 0
              ? 0.002
              : 0.008 + Math.min(1, excessMs / rampSpanMs) * (0.058 - 0.008);
            mag = Math.min(mag, safeCap);
          }
        } else {
          const slope = this.autoSync ? (isOnlineLatency ? 0.0014 : 0.0008) : (isOnlineLatency ? 0.0010 : 0.00045);
          const maxAdj = this.autoSync ? (isOnlineLatency ? 0.014 : 0.008) : (isOnlineLatency ? 0.012 : 0.0035);
          mag = Math.min(maxAdj, errMag * slope);
        }
        targetRate = 1.0 + errSign * mag;
        this.status = Math.abs(syncErrorMs) <= 10 ? 'synced' : 'syncing';
      }
    }

    this.speedRatio = this.speedRatio + (targetRate - this.speedRatio) * 0.14;
    if (this.pitchLocked && Math.abs(this.speedRatio - 1.0) < 0.0002) {
      this.speedRatio = 1.0;
    }
    const rate = this.speedRatio;

    const fc = packet.frameCount;
    const rateChanged = Math.abs(rate - 1.0) >= 0.0001;
    // Extra guard sample prevents Chrome AudioBufferSourceNode linear resampler from ramping toward 0 on the final frame
    const bufLen = rateChanged ? fc + 1 : fc;

    const audioBuf = this.audioCtx.createBuffer(2, bufLen, packet.sampleRate);
    const chL = audioBuf.getChannelData(0);
    const chR = audioBuf.getChannelData(1);

    chL.set(packet.left, 0);
    chR.set(packet.right, 0);
    if (rateChanged && fc > 0) {
      chL[fc] = packet.left[fc - 1];
      chR[fc] = packet.right[fc - 1];
    }

    if (isDiscontinuity || this.wasUnderrun) {
      const fadeInLen = Math.min(64, fc);
      for (let i = 0; i < fadeInLen; i++) {
        const g = i / fadeInLen;
        chL[i] *= g;
        chR[i] *= g;
      }
    }

    const src = this.audioCtx.createBufferSource();
    src.buffer = audioBuf;
    src.playbackRate.value = rate;
    src.connect(this.outputNode);
    src.onended = () => this.activeSources.delete(src);
    this.activeSources.add(src);
    if (rateChanged) {
      src.start(startCtxTime, 0, fc / packet.sampleRate);
    } else {
      src.start(startCtxTime);
    }

    this.scheduledSeq = packet.seq;
    if (Number.isFinite(packet.captureServerTimeMs)) {
      this._lastScheduledEndServerMs = packet.captureServerTimeMs + (fc * 1000) / Math.max(8000, packet.sampleRate || 48000);
    }
    this.nextCtxTime = startCtxTime + fc / packet.sampleRate / rate;
    this.wasUnderrun = false;
    this.syncErrorMs = syncErrorMs;
    this.speedRatio = rate;
    this.bufferedMs = Math.max(0, (this.nextCtxTime - nowCtx) * 1000);
  }

  refreshBufferMetric() {
    if (this.nextCtxTime === null) {
      let queuedMs = 0;
      for (let i = 0; i < this.queue.length; i++) {
        queuedMs += (this.queue[i].frameCount / this.queue[i].sampleRate) * 1000;
      }
      this.bufferedMs = queuedMs;
      return;
    }
    const remaining = (this.nextCtxTime - this.audioCtx.currentTime) * 1000;
    this.bufferedMs = Math.max(0, remaining);
    if (remaining <= -25 && this.status !== 'waiting') {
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
    this.spatialSplitter = null;
    this.spatialMerger = null;
    this.gainLL = null;
    this.gainRL = null;
    this.gainLR = null;
    this.gainRR = null;
    this.spatialDryGain = null;
    this.spatialSubFilter = null;
    this.spatialSubGain = null;
    this.limiter = null;
    this.masterGain = null;
    this.muteGain = null;
    this.analyser = null;

    this.enabled = false;
    this.muted = false;
    this.p2pTransport = false;
    this.spatialMode = 'stereo';
    this.volume = 1.4;
    this.masterVolume = 1.0;
    this.targetLatencyMs = 120;
    this.adaptiveBufferMs = 0;
    this.deviceTrimMs = 0;
    this.autoSync = true;
    this.resyncCount = 0;
    this._autoSyncTimer = null;
    this.eq = { ...EQ_PRESETS.flat };

    this.audioEpochServerMs = null;
    this.baseEpochServerMs = null;
    this.smoothedHwLatMs = 0;
    this._epochOutlierStreak = 0;
    this._pendingParamsPush = true;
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
    this._wasCtxInterrupted = false;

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
      ctx.onstatechange = () => {
        if (!this.enabled || this.audioCtx !== ctx) return;
        if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
          this._wasCtxInterrupted = true;
          ctx.resume().catch(() => {});
        } else if (ctx.state === 'running' && this._wasCtxInterrupted) {
          this._wasCtxInterrupted = false;
          this.clockSync?.recalibrateBurst?.();
          this.resyncNow(true);
        }
      };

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

      // Real-Time Spatial / Stereo Split Stage (Stereo | Left | Right | Sub <160Hz)
      this.spatialSplitter = ctx.createChannelSplitter(2);
      this.spatialMerger = ctx.createChannelMerger(2);
      this.gainLL = ctx.createGain();
      this.gainRL = ctx.createGain();
      this.gainLR = ctx.createGain();
      this.gainRR = ctx.createGain();

      this.spatialDryGain = ctx.createGain();
      this.spatialSubFilter = ctx.createBiquadFilter();
      this.spatialSubFilter.type = 'lowpass';
      this.spatialSubFilter.frequency.value = 160;
      this.spatialSubFilter.Q.value = 0.7071;
      this.spatialSubGain = ctx.createGain();

      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = this.volume;

      // Zero-latency soft-knee limiter matching Android softClipDsp (avoids DynamicsCompressorNode's +6ms lookahead lag)
      this.limiterPreGain = ctx.createGain();
      this.limiterPreGain.gain.value = 0.5;
      this.limiter = ctx.createWaveShaper();
      this.limiter.curve = createSoftClipCurve();
      this.limiter.oversample = 'none';
      this.limiterPostGain = ctx.createGain();
      this.limiterPostGain.gain.value = 2.0;

      this.muteGain = ctx.createGain();
      this.muteGain.gain.value = this.muted ? 0 : 1;

      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.72;

      this.lowShelf
        .connect(this.midPeak)
        .connect(this.highShelf)
        .connect(this.spatialSplitter);

      this.spatialSplitter.connect(this.gainLL, 0);
      this.spatialSplitter.connect(this.gainRL, 1);
      this.spatialSplitter.connect(this.gainLR, 0);
      this.spatialSplitter.connect(this.gainRR, 1);

      this.gainLL.connect(this.spatialMerger, 0, 0);
      this.gainRL.connect(this.spatialMerger, 0, 0);
      this.gainLR.connect(this.spatialMerger, 0, 1);
      this.gainRR.connect(this.spatialMerger, 0, 1);

      this.spatialMerger.connect(this.spatialDryGain);
      this.spatialDryGain.connect(this.masterGain);

      this.spatialMerger.connect(this.spatialSubFilter);
      this.spatialSubFilter.connect(this.spatialSubGain);
      this.spatialSubGain.connect(this.masterGain);

      this.masterGain
        .connect(this.limiterPreGain)
        .connect(this.limiter)
        .connect(this.limiterPostGain)
        .connect(this.analyser)
        .connect(this.muteGain)
        .connect(ctx.destination);

      this._updateAudioEpoch(true);

      let workletReady = false;
      if (window.isSecureContext && ctx.audioWorklet) {
        try {
          await ctx.audioWorklet.addModule('/js/player-worklet.js?v=36');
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
              this.adaptiveBufferMs = Number.isFinite(e.data.autoCushionMs) ? e.data.autoCushionMs : 0;
              this.resyncCount = Number(e.data.resyncCount) || this.resyncCount;
              this.latestStats = {
                ...e.data,
                adaptiveBufferMs: this.adaptiveBufferMs,
                resyncCount: this.resyncCount,
                engineMode: this.p2pTransport ? 'AudioWorklet P2P' : 'AudioWorklet',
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
        this.latestStats.engineMode = this.p2pTransport ? 'Native-Sync P2P' : 'Native-Sync';
        this.latestStats.sampleRate = ctx.sampleRate;

        this._statsTimer = setInterval(() => {
          if (!this.scheduledEngine) return;
          this.scheduledEngine.refreshBufferMetric();
          this.adaptiveBufferMs = this.scheduledEngine.autoCushionMs || 0;
          this.resyncCount = this.scheduledEngine.resyncCount || 0;
          const s = {
            syncErrorMs: this.scheduledEngine.syncErrorMs,
            bufferedMs: this.scheduledEngine.bufferedMs,
            status: this.scheduledEngine.status,
            speedRatio: this.scheduledEngine.speedRatio,
            resyncCount: this.resyncCount,
            engineMode: this.p2pTransport ? 'Native-Sync P2P' : 'Native-Sync',
            sampleRate: ctx.sampleRate,
          };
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
    this._startAutoSyncLoop();
    this._applyGain();
    this._applySpatialMode(true);
    this._requestWakeLock();
    return this.audioCtx.state;
  }

  async disable() {
    this.enabled = false;
    this._stopAutoSyncLoop();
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
    this.spatialSplitter = null;
    this.spatialMerger = null;
    this.gainLL = null;
    this.gainRL = null;
    this.gainLR = null;
    this.gainRR = null;
    this.spatialDryGain = null;
    this.spatialSubFilter = null;
    this.spatialSubGain = null;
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
    const nowWall = Date.now();
    const packetGapMs = this._lastPacketAt > 0 ? nowWall - this._lastPacketAt : 0;
    this._lastPacketAt = nowWall;
    if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
      this._wasCtxInterrupted = true;
      this.audioCtx.resume().catch(() => {});
    } else if (packetGapMs > 2200) {
      this.clockSync?.recalibrateBurst?.();
      this.resyncNow(true);
    }

    if (this.clockSync && !this.clockSync.initialized && this.clockSync.offsetMs === 0) {
      this._pendingParamsPush = true;
      return;
    }

    if (this._pendingParamsPush || (this.clockSync?.initialized && !this._clockLockedAtEpoch)) {
      this._updateAudioEpoch(false);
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

  setClockSync(clockSync) {
    if (!clockSync || this.clockSync === clockSync) return;
    this.clockSync = clockSync;
    this._clockLockedAtEpoch = Boolean(clockSync.initialized);
    this._epochOutlierStreak = 0;
    if (this.enabled && this.audioCtx) {
      this._updateAudioEpoch(false);
    }
  }

  setP2pTransport(active) {
    const next = Boolean(active);
    if (this.p2pTransport === next) return;
    this.p2pTransport = next;
    const base = this.useWorklet ? 'AudioWorklet' : 'Native-Sync';
    this.latestStats.engineMode = next ? `${base} P2P` : base;
    if (this.enabled && this.latestStats.status) {
      this.onStats?.(this.latestStats);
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

  setSpatialMode(mode) {
    const clean = typeof mode === 'string' ? mode.trim().toLowerCase() : 'stereo';
    const next = clean === 'left' || clean === 'right' || clean === 'sub' ? clean : 'stereo';
    this.spatialMode = next;
    this._applySpatialMode(false);
    return next;
  }

  _applySpatialMode(immediate = false) {
    if (!this.audioCtx || !this.gainLL || !this.spatialDryGain || !this.spatialSubGain) return;
    let ll = 1;
    let rl = 0;
    let lr = 0;
    let rr = 1;
    let dry = 1;
    let sub = 0;
    if (this.spatialMode === 'left') {
      ll = 1; rl = 0; lr = 1; rr = 0; dry = 1; sub = 0;
    } else if (this.spatialMode === 'right') {
      ll = 0; rl = 1; lr = 0; rr = 1; dry = 1; sub = 0;
    } else if (this.spatialMode === 'sub') {
      ll = 0.65; rl = 0.65; lr = 0.65; rr = 0.65; dry = 0; sub = 1;
    }
    const t = this.audioCtx.currentTime;
    const setNodeGain = (node, val) => {
      if (immediate) node.gain.setValueAtTime(val, t);
      else node.gain.setTargetAtTime(val, t, 0.02);
    };
    setNodeGain(this.gainLL, ll);
    setNodeGain(this.gainRL, rl);
    setNodeGain(this.gainLR, lr);
    setNodeGain(this.gainRR, rr);
    setNodeGain(this.spatialDryGain, dry);
    setNodeGain(this.spatialSubGain, sub);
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

  updateMediaSession(title, roomName, artworkData = '') {
    if (!('mediaSession' in navigator)) return;
    try {
      const metaInit = {
        title: title || 'Live Synced Audio',
        artist: roomName ? `WaveJam • ${roomName}` : 'WaveJam Sync',
        album: 'Multi-Device Jam Session',
      };
      if (artworkData && typeof artworkData === 'string' && artworkData.startsWith('data:image/')) {
        metaInit.artwork = [{ src: artworkData, sizes: '128x128', type: 'image/jpeg' }];
      }
      navigator.mediaSession.metadata = new MediaMetadata(metaInit);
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

  _seedHardwareLatencyMs() {
    if (!this.audioCtx) return 0;
    const sec = this.audioCtx.outputLatency || this.audioCtx.baseLatency || 0;
    return Math.min(180, Math.max(0, sec * 1000));
  }

  _getHardwareLatencyMs() {
    // Hardware output delay is folded smoothly into audioEpochServerMs to prevent epoch step jumps
    return 0;
  }

  _updateAudioEpoch(snap) {
    if (!this.audioCtx) return;

    const perfNow = performance.now();
    const ctxTime = this.audioCtx.currentTime;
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

    const measuredBaseEpoch = perfNow + this.clockSync.offsetMs - ctxTime * 1000;
    this._epochUpdates++;
    const clockJustLocked = Boolean(this.clockSync?.initialized && !this._clockLockedAtEpoch);
    if (this.clockSync?.initialized) {
      this._clockLockedAtEpoch = true;
    }

    const reportedOutMs = Math.min(220, Math.max(0, (this.audioCtx.outputLatency || 0) * 1000));
    if (snap || clockJustLocked || this.baseEpochServerMs === null) {
      this.baseEpochServerMs = measuredBaseEpoch;
      this.smoothedHwLatMs = tsValid
        ? Math.max(reportedOutMs, Math.min(220, (ts.performanceTime - perfNow) + (ctxTime - ts.contextTime) * 1000))
        : this._seedHardwareLatencyMs();
      this._epochOutlierStreak = 0;
    } else {
      const baseDiff = measuredBaseEpoch - this.baseEpochServerMs;
      if (Math.abs(baseDiff) > 110) {
        this._epochOutlierStreak++;
        if (this._epochOutlierStreak >= 4) {
          this.baseEpochServerMs = measuredBaseEpoch;
          this._epochOutlierStreak = 0;
        }
      } else {
        this._epochOutlierStreak = 0;
        this.baseEpochServerMs += Math.max(-1.5, Math.min(1.5, baseDiff * 0.04));
      }

      if (tsValid) {
        const measuredHwMs = Math.max(
          reportedOutMs,
          Math.min(220, (ts.performanceTime - perfNow) + (ctxTime - ts.contextTime) * 1000)
        );
        const hwDiff = measuredHwMs - this.smoothedHwLatMs;
        const streamingNow = this._lastPacketAt > 0 && Date.now() - this._lastPacketAt < 2000;
        if (streamingNow) {
          // Track Chrome hardware outputLatency cleanly without injecting sudden clock steps
          this.smoothedHwLatMs += Math.max(-2.0, Math.min(2.0, hwDiff * 0.12));
        } else {
          // Converge quickly during silent warmup before packets start arriving
          this.smoothedHwLatMs += Math.max(-8.0, Math.min(8.0, hwDiff * 0.30));
        }
      }
    }

    this._hasOutputTimestamp = tsValid;
    this.audioEpochServerMs = this.baseEpochServerMs + this.smoothedHwLatMs;

    if (this.clockSync && !this.clockSync.initialized && this.clockSync.offsetMs === 0) {
      this._pendingParamsPush = true;
      return;
    }

    if (clockJustLocked || this._pendingParamsPush) {
      this._pushParams();
    }

    if (this.useWorklet && this.playNode?.port) {
      this.playNode.port.postMessage({
        type: 'epoch',
        audioEpochServerMs: this.audioEpochServerMs,
      });
    }
  }

  _updateAdaptiveJitterCushion() {
    this.adaptiveBufferMs = this.useWorklet
      ? (this.latestStats?.adaptiveBufferMs || 0)
      : (this.scheduledEngine?.autoCushionMs || 0);
  }

  _pushParams() {
    if (this.clockSync && !this.clockSync.initialized && this.clockSync.offsetMs === 0) {
      this._pendingParamsPush = true;
      return;
    }

    const hwLatMs = this._getHardwareLatencyMs();
    this._lastPushedHwLatMs = hwLatMs;
    this._pendingParamsPush = false;
    const params = {
      targetLatencyMs: Math.min(2500, this.targetLatencyMs),
      deviceTrimMs: this.deviceTrimMs,
      hardwareLatencyMs: hwLatMs,
      autoSync: this.autoSync,
    };

    if (this.useWorklet && this.playNode?.port) {
      this.playNode.port.postMessage({ type: 'params', ...params });
    } else if (this.scheduledEngine) {
      this.scheduledEngine.setParams(params);
    }
  }

  setAutoSync(enabled) {
    this.autoSync = Boolean(enabled);
    this._pushParams();
    if (this.enabled) {
      if (this.autoSync) this._startAutoSyncLoop();
      else this._stopAutoSyncLoop();
    }
  }

  resyncNow(manual = true) {
    if (!this.enabled) return;
    this._updateAudioEpoch(Boolean(manual));
    if (this.useWorklet && this.playNode?.port) {
      this.playNode.port.postMessage({ type: 'resync', manual: Boolean(manual) });
    } else if (this.scheduledEngine) {
      this.scheduledEngine.resyncNow(Boolean(manual));
    }
  }

  _startAutoSyncLoop() {
    this._stopAutoSyncLoop();
    if (!this.autoSync) return;
    this._autoSyncTimer = setInterval(() => {
      if (!this.enabled || !this.autoSync) return;
      this._updateAudioEpoch(false);
      const err = Math.abs(this.latestStats?.syncErrorMs || 0);
      const auditLimitMs = this.targetLatencyMs >= 150 ? 320 : 6.5;
      if (err >= auditLimitMs && this.latestStats?.status !== 'waiting') {
        this.resyncNow(false);
      }
    }, 1000);
  }

  _stopAutoSyncLoop() {
    if (this._autoSyncTimer) {
      clearInterval(this._autoSyncTimer);
      this._autoSyncTimer = null;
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
