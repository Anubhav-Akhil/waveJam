import {
  CODEC_OPUS,
  CODEC_PCM16,
  downsampleAudioFrames,
  encodeAudioPacket,
  getStreamProfile,
} from './dsp-core.js';
import { OpusWebEncoder } from './opus-codec.js';

/**
 * Captures system audio, browser tab audio, local audio files, mic/line-in,
 * or a built-in beat synthesizer, encodes stereo frames with drift-free server
 * timestamps, and emits binary JAM1 packets.
 */
export class AudioCaptureEngine {
  constructor({ clockSync, onPacket, onStop, onLevels, onFileState }) {
    this.clockSync = clockSync;
    this.onPacket = onPacket;
    this.onStop = onStop;
    this.onLevels = onLevels;
    this.onFileState = onFileState;

    this.audioCtx = null;
    this.stream = null;
    this.sourceNode = null;
    this.captureNode = null;
    this.silentGain = null;
    this.analyser = null;
    this.audioElement = null;
    this.objectUrl = null;
    this.synthTimer = null;
    this.synthNodes = [];

    this.isCapturing = false;
    this.captureMuted = false;
    this.sourceType = 'none';
    this.nowPlaying = '';
    this.codec = 'adpcm';
    this.generation = 0;
    this.seq = 0;
    this.sampleRate = 48000;
    this.channels = 2;

    this.captureOriginServerMs = null;
    this.captureSampleCount = 0;
    this.adpcmState = new Int32Array(2);
    this._coalesceLeft = [];
    this._coalesceRight = [];
    this._coalesceFrames = 0;
    this._coalesceStartMs = null;
    this._opusEncoder?.close();
    this._levelTick = 0;
    this.inputGain = 1.4;
    this.gainNode = null;
    this.limiterNode = null;
    this.onCodecFallback = null;
    this._opusEncoder = new OpusWebEncoder({
      onPacket: (buf) => this.onPacket?.(buf),
      onError: () => {
        if (this.isCapturing && getStreamProfile(this.codec).codecId === CODEC_OPUS) {
          this.setCodec('adpcm');
          this.onCodecFallback?.('adpcm', 'Opus encoder unavailable on this browser; switched to ADPCM 398k');
        }
      },
    });
  }

  setInputGain(gain) {
    this.inputGain = Math.max(0.5, Math.min(4.0, Number(gain) || 1.0));
    if (this.gainNode && this.audioCtx && !this.captureMuted) {
      this.gainNode.gain.setTargetAtTime(this.inputGain, this.audioCtx.currentTime, 0.02);
    }
  }

  setCaptureMuted(muted) {
    this.captureMuted = Boolean(muted);
    if (this.gainNode && this.audioCtx) {
      const target = this.captureMuted ? 0 : this.inputGain;
      this.gainNode.gain.setTargetAtTime(target, this.audioCtx.currentTime, 0.015);
    }
    return this.captureMuted;
  }

  toggleCaptureMuted() {
    return this.setCaptureMuted(!this.captureMuted);
  }

  getAnalyserNode() {
    return this.analyser;
  }

  setCodec(codec) {
    const prev = getStreamProfile(this.codec);
    const next = getStreamProfile(codec);
    this.codec = next.id;

    if (
      this.isCapturing &&
      (prev.downsampleFactor !== next.downsampleFactor ||
        prev.channels !== next.channels ||
        prev.codecId !== next.codecId ||
        prev.bitrateBps !== next.bitrateBps)
    ) {
      this._coalesceLeft = [];
      this._coalesceRight = [];
      this._coalesceFrames = 0;
      this._coalesceStartMs = null;
      this.adpcmState.fill(0);
      if (next.codecId !== CODEC_OPUS) {
        this._opusEncoder?.reset();
      }
      this.generation = (this.generation + 1) & 0xffff || 1;
    }
    return this.getEffectiveStreamMeta();
  }

  getEffectiveStreamMeta() {
    const profile = getStreamProfile(this.codec);
    const baseRate = profile.codecId === CODEC_OPUS ? 48000 : (this.sampleRate || 48000);
    return {
      codec: profile.id,
      label: profile.label,
      kbps: profile.kbps,
      sampleRate: Math.max(8000, Math.round(baseRate / profile.downsampleFactor)),
      channels: profile.channels,
      generation: this.generation,
      sourceType: this.sourceType,
      nowPlaying: this.nowPlaying,
    };
  }

  async startSystemAudio({ suppressLocal = false } = {}) {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      const err = new Error(
        window.isSecureContext
          ? 'Your browser does not support system audio capture via getDisplayMedia. Try Chrome or Edge on desktop.'
          : 'System audio capture requires localhost or HTTPS. Open the host page at http://localhost:3000 (or HTTPS).'
      );
      err.code = 'UNSUPPORTED_DISPLAY_MEDIA';
      throw err;
    }

    const displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        sampleRate: 48000,
        suppressLocalAudioPlayback: Boolean(suppressLocal),
      },
      systemAudio: 'include',
      monitorTypeSurfaces: 'include',
      preferCurrentTab: false,
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });

    const audioTracks = displayStream.getAudioTracks();
    if (!audioTracks || audioTracks.length === 0) {
      for (const track of displayStream.getTracks()) {
        track.stop();
      }
      const err = new Error(
        suppressLocal
          ? 'No audio track shared. Pick a Chrome/Edge tab and ensure "Also share tab audio" is ON.'
          : 'No audio track shared. Select "Entire Screen" and turn ON "Also share system audio".'
      );
      err.code = 'NO_AUDIO_TRACK';
      throw err;
    }

    // Keep the video track alive (disabling avoids encoding/painting while preserving Windows loopback)
    for (const vTrack of displayStream.getVideoTracks()) {
      vTrack.enabled = false;
      vTrack.addEventListener('ended', () => {
        if (this.isCapturing) this.stop('Screen share ended');
      });
    }

    const primaryAudio = audioTracks[0];
    primaryAudio.addEventListener('ended', () => {
      if (this.isCapturing) this.stop('Audio share stopped');
    });

    const rawLabel = primaryAudio.label || '';
    const sourceType = suppressLocal ? 'tab' : 'system';
    const niceLabel =
      rawLabel && !/^system audio$/i.test(rawLabel)
        ? rawLabel
        : suppressLocal
          ? 'Browser Tab Audio'
          : 'Whole Device Audio';

    await this._beginCaptureGraph({
      sourceType,
      nowPlaying: niceLabel,
      stream: displayStream,
      makeSource: (ctx) => {
        const audioOnlyStream = new MediaStream(audioTracks);
        return ctx.createMediaStreamSource(audioOnlyStream);
      },
    });

    return {
      sourceType: this.sourceType,
      nowPlaying: this.nowPlaying,
      sampleRate: this.sampleRate,
      channels: this.channels,
      generation: this.generation,
    };
  }

  async startMicOrLineIn() {
    if (!navigator.mediaDevices?.getUserMedia) {
      const err = new Error('Microphone/Line-In capture requires localhost or HTTPS.');
      err.code = 'UNSUPPORTED_MIC';
      throw err;
    }

    const micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
      video: false,
    });

    const track = micStream.getAudioTracks()[0];
    if (track) {
      track.addEventListener('ended', () => {
        if (this.isCapturing) this.stop('Audio input disconnected');
      });
    }

    await this._beginCaptureGraph({
      sourceType: 'mic',
      nowPlaying: track?.label || 'Live Mic / Line-In',
      stream: micStream,
      makeSource: (ctx) => ctx.createMediaStreamSource(micStream),
    });

    return {
      sourceType: this.sourceType,
      nowPlaying: this.nowPlaying,
      sampleRate: this.sampleRate,
      channels: this.channels,
      generation: this.generation,
    };
  }

  async startLocalFile(file) {
    if (!file) throw new Error('No audio file selected');

    const url = URL.createObjectURL(file);
    const audioEl = new Audio();
    audioEl.src = url;
    audioEl.crossOrigin = 'anonymous';
    audioEl.preload = 'auto';

    await new Promise((resolve, reject) => {
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error(`Unable to decode audio file "${file.name}".`));
      };
      const cleanup = () => {
        audioEl.removeEventListener('canplay', onReady);
        audioEl.removeEventListener('error', onErr);
      };
      audioEl.addEventListener('canplay', onReady);
      audioEl.addEventListener('error', onErr);
      audioEl.load();
    });

    const cleanName = file.name.replace(/\.[^.]+$/, '');

    await this._beginCaptureGraph({
      sourceType: 'file',
      nowPlaying: cleanName,
      audioElement: audioEl,
      objectUrl: url,
      makeSource: (ctx) => ctx.createMediaElementSource(audioEl),
    });

    audioEl.addEventListener('timeupdate', () => {
      this.onFileState?.({
        playing: !audioEl.paused,
        currentTime: audioEl.currentTime || 0,
        duration: Number.isFinite(audioEl.duration) ? audioEl.duration : 0,
        title: cleanName,
      });
    });

    audioEl.addEventListener('ended', () => {
      this.onFileState?.({
        playing: false,
        currentTime: audioEl.duration || 0,
        duration: audioEl.duration || 0,
        ended: true,
        title: cleanName,
      });
    });

    await audioEl.play();
    this.onFileState?.({
      playing: true,
      currentTime: 0,
      duration: Number.isFinite(audioEl.duration) ? audioEl.duration : 0,
      title: cleanName,
    });

    return {
      sourceType: this.sourceType,
      nowPlaying: this.nowPlaying,
      sampleRate: this.sampleRate,
      channels: this.channels,
      generation: this.generation,
    };
  }

  async startDemoSynth() {
    await this._beginCaptureGraph({
      sourceType: 'synth',
      nowPlaying: 'WaveJam Groove Test (118 BPM)',
      makeSource: (ctx) => {
        const master = ctx.createGain();
        master.gain.value = 0.45;
        this._startGrooveLoop(ctx, master);
        return master;
      },
    });

    return {
      sourceType: this.sourceType,
      nowPlaying: this.nowPlaying,
      sampleRate: this.sampleRate,
      channels: this.channels,
      generation: this.generation,
    };
  }

  toggleFilePlayPause() {
    if (!this.audioElement) return null;
    if (this.audioElement.paused) {
      this.audioElement.play();
      return true;
    }
    this.audioElement.pause();
    return false;
  }

  seekFile(seconds) {
    if (!this.audioElement || !Number.isFinite(seconds)) return;
    const dur = Number.isFinite(this.audioElement.duration) ? this.audioElement.duration : 0;
    this.audioElement.currentTime = Math.max(0, Math.min(dur, seconds));
  }

  async _beginCaptureGraph({ sourceType, nowPlaying, stream = null, audioElement = null, objectUrl = null, makeSource }) {
    await this.stop(null, { silentCallback: true });

    const ctx = new (window.AudioContext || window.webkitAudioContext)({
      latencyHint: 'balanced',
    });
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    let captureInterrupted = false;
    ctx.onstatechange = () => {
      if (this.isCapturing && this.audioCtx === ctx) {
        if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
          captureInterrupted = true;
          ctx.resume().catch(() => {});
        } else if (ctx.state === 'running' && captureInterrupted) {
          captureInterrupted = false;
          this.captureOriginServerMs = null;
          this.captureSampleCount = 0;
          this._coalesceLeft = [];
          this._coalesceRight = [];
          this._coalesceFrames = 0;
          this._coalesceStartMs = null;
          this.adpcmState.fill(0);
          this._opusEncoder?.reset();
          this.clockSync?.recalibrateBurst?.();
        }
      }
    };

    this.audioCtx = ctx;
    this.stream = stream;
    this.audioElement = audioElement;
    this.objectUrl = objectUrl;
    this.sourceType = sourceType;
    this.nowPlaying = nowPlaying;
    this.sampleRate = ctx.sampleRate;
    this.channels = 2;
    this.generation = (this.generation + 1) & 0xffff || 1;
    this.seq = 0;
    this.captureOriginServerMs = null;
    this.captureSampleCount = 0;
    this.adpcmState.fill(0);
    this._coalesceLeft = [];
    this._coalesceRight = [];
    this._coalesceFrames = 0;
    this._coalesceStartMs = null;
    this._opusEncoder?.close();
    this.captureMuted = false;
    this.isCapturing = true;

    const source = makeSource(ctx);
    this.sourceNode = source;

    const gainNode = ctx.createGain();
    gainNode.gain.value = this.inputGain;
    this.gainNode = gainNode;

    const limiterNode = ctx.createDynamicsCompressor();
    limiterNode.threshold.value = -1.0;
    limiterNode.knee.value = 3;
    limiterNode.ratio.value = 18;
    limiterNode.attack.value = 0.001;
    limiterNode.release.value = 0.08;
    this.limiterNode = limiterNode;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.72;
    source.connect(gainNode);
    gainNode.connect(limiterNode);
    limiterNode.connect(analyser);
    this.analyser = analyser;

    // Align chunkFrames cleanly to 128-sample render quanta AND multiples of 2 & 3 (768 = 128 * 6 -> 16ms @ 48kHz)
    // so downsamplers (2x, 3x) never truncate fractional samples at 44.1kHz or 48kHz.
    const chunkFrames = 768;

    // Silent sink keeps Web Audio graph (including analyser) pulling without playing un-synced audio directly
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(ctx.destination);
    analyser.connect(silentGain);
    this.silentGain = silentGain;

    let attachedWorklet = false;
    if (window.isSecureContext && ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule('/js/capture-worklet.js');
        const worklet = new AudioWorkletNode(ctx, 'wavejam-capture-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 2,
          channelCountMode: 'explicit',
          processorOptions: { chunkFrames },
        });
        worklet.port.onmessage = (e) => {
          if (e.data?.type === 'chunk') {
            this._handleCapturedChunk(e.data.left, e.data.right, e.data.frameCount, e.data.audioTimeSec);
          }
        };
        limiterNode.connect(worklet);
        worklet.connect(silentGain);
        this.captureNode = worklet;
        attachedWorklet = true;
      } catch (err) {
        console.warn('Capture AudioWorklet unavailable, using fallback:', err);
      }
    }

    if (!attachedWorklet) {
      const scriptNode = ctx.createScriptProcessor(2048, 2, 2);
      scriptNode.onaudioprocess = (ev) => {
        if (!this.isCapturing) return;
        const inBuf = ev.inputBuffer;
        const left = new Float32Array(inBuf.getChannelData(0));
        const right =
          inBuf.numberOfChannels > 1
            ? new Float32Array(inBuf.getChannelData(1))
            : new Float32Array(left);
        this._handleCapturedChunk(left, right, left.length, ctx.currentTime);
      };
      limiterNode.connect(scriptNode);
      scriptNode.connect(silentGain);
      this.captureNode = scriptNode;
    }
  }

  _handleCapturedChunk(left, right, frameCount, audioTimeSec = null) {
    if (!this.isCapturing) return;

    const chunkDurMs = (frameCount / this.sampleRate) * 1000;
    const captureBaseLatMs = Math.min(60, Math.max(0, (this.audioCtx?.baseLatency || 0) * 1000));
    let chunkEndServerMs = this.clockSync.nowServerMs();
    if (Number.isFinite(audioTimeSec) && audioTimeSec > 0 && this.audioCtx) {
      const ts =
        typeof this.audioCtx.getOutputTimestamp === 'function'
          ? this.audioCtx.getOutputTimestamp()
          : null;
      const perfNow = typeof performance !== 'undefined' ? performance.now() : 0;
      const offsetMs = Number.isFinite(this.clockSync?.offsetMs) ? this.clockSync.offsetMs : 0;
      if (
        ts &&
        Number.isFinite(ts.contextTime) &&
        ts.contextTime > 0 &&
        Number.isFinite(ts.performanceTime) &&
        ts.performanceTime > 0 &&
        Math.abs(ts.performanceTime - perfNow) < 1000
      ) {
        chunkEndServerMs = ts.performanceTime + offsetMs + (audioTimeSec - ts.contextTime) * 1000;
      } else if (Number.isFinite(this.audioCtx.currentTime)) {
        chunkEndServerMs =
          perfNow + offsetMs - Math.max(0, (this.audioCtx.currentTime - audioTimeSec) * 1000);
      }
    }
    const measuredStartMs = chunkEndServerMs - chunkDurMs - captureBaseLatMs;

    if (this.captureOriginServerMs === null) {
      this.captureOriginServerMs = measuredStartMs;
      this.captureSampleCount = 0;
    }

    const expectedStartMs =
      this.captureOriginServerMs + (this.captureSampleCount / this.sampleRate) * 1000;
    const driftMs = measuredStartMs - expectedStartMs;

    if (Math.abs(driftMs) > 120) {
      this.captureOriginServerMs =
        measuredStartMs - (this.captureSampleCount / this.sampleRate) * 1000;
    } else {
      // Smoothly lock sample timeline to monotonic server time without deadband drift
      this.captureOriginServerMs += driftMs * 0.008;
    }

    const captureServerTimeMs =
      this.captureOriginServerMs + (this.captureSampleCount / this.sampleRate) * 1000;
    this.captureSampleCount += frameCount;

    const profile = getStreamProfile(this.codec);
    // Keep every Online packet comfortably below cellular/VPN UDP MTU (~1100 bytes) for zero IP fragmentation
    const onlineMultiple =
      profile.id === 'adpcm-eco' || profile.id === 'adpcm-low' || profile.id === 'adpcm-ultra'
        ? 2
        : 1;
    const targetMultiple = Math.max(profile.chunkMultiple || 1, onlineMultiple);
    if (targetMultiple > 1) {
      if (this._coalesceFrames === 0) {
        this._coalesceStartMs = captureServerTimeMs;
      }
      this._coalesceLeft.push(left);
      this._coalesceRight.push(right);
      this._coalesceFrames += frameCount;

      if (this._coalesceLeft.length >= targetMultiple) {
        const mergedL = new Float32Array(this._coalesceFrames);
        const mergedR = new Float32Array(this._coalesceFrames);
        let pos = 0;
        for (let i = 0; i < this._coalesceLeft.length; i++) {
          mergedL.set(this._coalesceLeft[i], pos);
          mergedR.set(this._coalesceRight[i], pos);
          pos += this._coalesceLeft[i].length;
        }
        const packetStartMs = this._coalesceStartMs ?? captureServerTimeMs;
        this._coalesceLeft = [];
        this._coalesceRight = [];
        this._coalesceFrames = 0;
        this._coalesceStartMs = null;
        this._encodeAndEmit(profile, mergedL, mergedR, packetStartMs);
      }
    } else {
      this._encodeAndEmit(profile, left, right, captureServerTimeMs);
    }

    // Compute stereo peak levels at ~25fps for input VU meters
    this._levelTick++;
    if (this.onLevels && (this._levelTick & 1) === 0) {
      let peakL = 0;
      let peakR = 0;
      for (let i = 0; i < frameCount; i += 4) {
        const al = Math.abs(left[i]);
        const ar = Math.abs(right[i]);
        if (al > peakL) peakL = al;
        if (ar > peakR) peakR = ar;
      }
      this.onLevels({ peakL: Math.min(1, peakL), peakR: Math.min(1, peakR) });
    }
  }

  _encodeAndEmit(profile, left, right, captureServerTimeMs) {
    if (profile.codecId === CODEC_OPUS) {
      if (!OpusWebEncoder.isSupported()) {
        this.setCodec('adpcm');
        this.onCodecFallback?.('adpcm', 'Opus requires HTTPS/localhost Chrome or Edge; using ADPCM 398k');
        const fallbackProfile = getStreamProfile('adpcm');
        this._encodeAndEmit(fallbackProfile, left, right, captureServerTimeMs);
        return;
      }
      this._opusEncoder.encodeFrames(left, right, this.sampleRate || 48000, captureServerTimeMs, {
        generation: this.generation,
        channels: profile.channels,
        bitrateBps: profile.bitrateBps || 128000,
        getNextSeq: () => this.seq++,
      });
      return;
    }

    const downsampled = downsampleAudioFrames({
      left,
      right,
      sampleRate: this.sampleRate,
      factor: profile.downsampleFactor,
      channels: profile.channels,
    });

    const totalFrames = downsampled.left.length;
    const maxPcmFramesPerPkt = 256; // 256 * 4 + 28 = 1052 bytes -> fits single UDP/SCTP datagram without fragmentation
    if (profile.codecId === CODEC_PCM16 && totalFrames > maxPcmFramesPerPkt) {
      for (let offset = 0; offset < totalFrames; offset += maxPcmFramesPerPkt) {
        const end = Math.min(totalFrames, offset + maxPcmFramesPerPkt);
        const subL = downsampled.left.subarray(offset, end);
        const subR = downsampled.right.subarray(offset, end);
        const subTimeMs = captureServerTimeMs + (offset / downsampled.sampleRate) * 1000;
        const packetBuffer = encodeAudioPacket({
          codec: profile.codecId,
          channels: downsampled.channels,
          generation: this.generation,
          seq: this.seq++,
          sampleRate: downsampled.sampleRate,
          captureServerTimeMs: subTimeMs,
          left: subL,
          right: subR,
          adpcmState: this.adpcmState,
        });
        this.onPacket?.(packetBuffer);
      }
      return;
    }

    const packetBuffer = encodeAudioPacket({
      codec: profile.codecId,
      channels: downsampled.channels,
      generation: this.generation,
      seq: this.seq++,
      sampleRate: downsampled.sampleRate,
      captureServerTimeMs,
      left: downsampled.left,
      right: downsampled.right,
      adpcmState: this.adpcmState,
    });

    this.onPacket?.(packetBuffer);
  }

  _startGrooveLoop(ctx, dest) {
    const stepMs = 127; // ~118 BPM 16th-ish pulse
    let step = 0;
    const bassNotes = [55, 55, 65.41, 55, 73.42, 55, 82.41, 73.42];
    const chordFreqs = [
      [220, 261.63, 329.63, 392],
      [174.61, 220, 261.63, 329.63],
      [196, 246.94, 293.66, 349.23],
      [164.81, 196, 246.94, 293.66],
    ];

    const tick = () => {
      if (!this.isCapturing || !this.audioCtx) return;
      const t = ctx.currentTime + 0.02;
      const barStep = step % 16;

      // Kick on 0, 4, 8, 12
      if (barStep % 4 === 0) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(135, t);
        osc.frequency.exponentialRampToValueAtTime(42, t + 0.14);
        g.gain.setValueAtTime(0.85, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.24);
        osc.connect(g).connect(dest);
        osc.start(t);
        osc.stop(t + 0.25);
      }

      // Snappy clap/hat on off-beats
      if (barStep % 2 === 1) {
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const g = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(barStep % 4 === 2 ? 950 : 4200, t);
        filter.type = 'highpass';
        filter.frequency.value = 1800;
        g.gain.setValueAtTime(0.18, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
        osc.connect(filter).connect(g).connect(dest);
        osc.start(t);
        osc.stop(t + 0.08);
      }

      // Bassline
      if (barStep % 2 === 0) {
        const freq = bassNotes[(step >> 1) % bassNotes.length];
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const g = ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(freq, t);
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(520, t);
        filter.frequency.exponentialRampToValueAtTime(160, t + 0.18);
        g.gain.setValueAtTime(0.32, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
        osc.connect(filter).connect(g).connect(dest);
        osc.start(t);
        osc.stop(t + 0.22);
      }

      // Warm stereo pad chord every 8 steps
      if (barStep % 8 === 0) {
        const chord = chordFreqs[Math.floor(step / 16) % chordFreqs.length];
        chord.forEach((f, idx) => {
          const osc = ctx.createOscillator();
          const pan = ctx.createStereoPanner();
          const g = ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(f, t);
          pan.pan.value = idx % 2 === 0 ? -0.45 : 0.45;
          g.gain.setValueAtTime(0.001, t);
          g.gain.linearRampToValueAtTime(0.1, t + 0.12);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.95);
          osc.connect(pan).connect(g).connect(dest);
          osc.start(t);
          osc.stop(t + 1.0);
        });
      }

      step++;
    };

    tick();
    this.synthTimer = setInterval(tick, stepMs);
  }

  async stop(reason = null, { silentCallback = false } = {}) {
    const wasCapturing = this.isCapturing;
    this.isCapturing = false;
    this.captureMuted = false;
    this.sourceType = 'none';
    this.nowPlaying = '';
    this._coalesceLeft = [];
    this._coalesceRight = [];
    this._coalesceFrames = 0;
    this._coalesceStartMs = null;
    this._opusEncoder?.close();

    if (this.synthTimer) {
      clearInterval(this.synthTimer);
      this.synthTimer = null;
    }

    if (this.audioElement) {
      try {
        this.audioElement.pause();
        this.audioElement.src = '';
      } catch {
        // ignore
      }
      this.audioElement = null;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }

    if (this.captureNode) {
      try {
        if (this.captureNode.port) {
          this.captureNode.port.postMessage({ type: 'stop' });
        }
        this.captureNode.disconnect();
      } catch {
        // ignore
      }
      this.captureNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }

    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch {
        // ignore
      }
      this.gainNode = null;
    }

    if (this.limiterNode) {
      try {
        this.limiterNode.disconnect();
      } catch {
        // ignore
      }
      this.limiterNode = null;
    }

    if (this.analyser) {
      try {
        this.analyser.disconnect();
      } catch {
        // ignore
      }
      this.analyser = null;
    }

    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // ignore
      }
      this.silentGain = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }

    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
    }

    this.onLevels?.({ peakL: 0, peakR: 0 });
    if (wasCapturing && !silentCallback) {
      this.onStop?.(reason);
    }
  }
}
