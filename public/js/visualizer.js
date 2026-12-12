/**
 * 60fps reactive circular radial sunburst spectrum, beat detector, and polar waveform.
 */
export class AudioVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.analyser = null;
    this.pulseTarget = null;
    this.mode = 'bars'; // 'bars' | 'wave'
    this.rafId = null;

    this.barCount = 108;
    this.peaks = new Float32Array(this.barCount);
    this.smoothLevels = new Float32Array(this.barCount);
    this.freqData = null;
    this.timeData = null;
    this.phase = 0;

    this.bassEnergy = 0;
    this.bassBaseline = 0.05;
    this.beatPulse = 0;
    this.rmsLevel = 0;
    this.externalPeak = 0;
    this.externalPeakTs = 0;
  }

  setAnalyser(analyser) {
    this.analyser = analyser;
    if (analyser) {
      this.freqData = new Uint8Array(analyser.frequencyBinCount);
      this.timeData = new Uint8Array(analyser.fftSize);
    } else {
      this.freqData = null;
      this.timeData = null;
    }
  }

  setPulseTarget(el) {
    this.pulseTarget = el;
  }

  setLivePeak(peak) {
    this.externalPeak = Math.max(0, Math.min(1, Number(peak) || 0));
    this.externalPeakTs = performance.now();
  }

  setMode(mode) {
    this.mode = mode === 'wave' ? 'wave' : 'bars';
  }

  start() {
    if (this.rafId) return;
    const render = () => {
      // Schedule next frame first so any transient DOM state cannot stall animation
      this.rafId = requestAnimationFrame(render);
      try {
        this._draw();
      } catch (err) {
        console.warn('Visualizer render frame skipped:', err);
      }
    };
    this.rafId = requestAnimationFrame(render);
  }

  stop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _resizeIfNeeded() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect || rect.width < 8 || rect.height < 8) {
      return { w: 0, h: 0, dpr: 1 };
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.max(1, Math.floor(rect.width * dpr));
    const targetH = Math.max(1, Math.floor(rect.height * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    return { w: targetW, h: targetH, dpr };
  }

  _isLightTheme() {
    return Boolean(document?.body?.classList?.contains('theme-receiver'));
  }

  _draw() {
    const { w, h, dpr } = this._resizeIfNeeded();
    if (w < 8 || h < 8) return;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);
    this.phase += 0.032;

    let hasEnergy = false;
    let bassSum = 0;
    let totalSum = 0;

    if (this.analyser && this.freqData && this.timeData) {
      this.analyser.getByteFrequencyData(this.freqData);
      this.analyser.getByteTimeDomainData(this.timeData);

      const freqLen = this.freqData.length;
      const bassBins = Math.max(4, Math.min(10, Math.floor(freqLen * 0.05)));
      const scanBins = Math.min(freqLen, 96);

      for (let i = 0; i < freqLen; i++) {
        const v = this.freqData[i];
        if (v > 2) hasEnergy = true;
        if (i < bassBins) bassSum += v / 255;
        if (i < scanBins) totalSum += v / 255;
      }
      if (!hasEnergy) {
        for (let i = 0; i < this.timeData.length; i += 2) {
          if (Math.abs(this.timeData[i] - 128) > 2) {
            hasEnergy = true;
            break;
          }
        }
      }

      bassSum /= bassBins;
      totalSum /= Math.max(1, Math.min(64, scanBins));
    }

    // Fallback to live PCM chunk peak if Analyser hasn't ramped yet
    const recentExt = (performance.now() - this.externalPeakTs) < 260 ? this.externalPeak : 0;
    if (!hasEnergy && recentExt > 0.01) {
      hasEnergy = true;
    }

    const rawBass = hasEnergy ? Math.max(bassSum, recentExt * 0.85) : 0.03;
    const rawRms = hasEnergy ? Math.max(totalSum, recentExt) : 0.03;

    this.bassEnergy = this.bassEnergy * 0.62 + rawBass * 0.38;
    this.bassBaseline = this.bassBaseline * 0.95 + rawBass * 0.05;
    this.rmsLevel = this.rmsLevel * 0.68 + rawRms * 0.32;

    // Beat transient detection: flare when kick energy exceeds rolling baseline
    const delta = Math.max(0, rawBass - this.bassBaseline * 1.07);
    if (delta > 0.04 && hasEnergy) {
      this.beatPulse = Math.min(1, Math.max(this.beatPulse, delta * 3.6));
    } else {
      this.beatPulse *= 0.83;
    }

    if (this.pulseTarget) {
      const scale = 1 + this.beatPulse * 0.042;
      this.pulseTarget.style.transform = `scale(${scale.toFixed(3)})`;
    }

    if (this.mode === 'wave') {
      this._drawCircularWave(ctx, w, h, dpr, hasEnergy);
    } else {
      this._drawCircularMeter(ctx, w, h, dpr, hasEnergy, recentExt);
    }
  }

  _sampleBarTarget(i, barCount, recentExt) {
    const freqLen = this.freqData ? this.freqData.length : 0;
    if (freqLen === 0) {
      // Peak-driven reactive burst when stream telemetry arrives before FFT buffer fills
      const ripple = 0.55 + 0.45 * Math.sin(i * 0.72 + this.phase * 3.1) * Math.cos(i * 0.29 - this.phase * 1.7);
      return Math.min(1, recentExt * (0.45 + 0.75 * ripple));
    }

    // Map 108 circular spokes across 4 organically shifted triangle frequency sweeps
    // so bass, vocals, and percussion form natural spikes all around the circle
    const sectorCount = 4;
    const sectorSize = barCount / sectorCount;
    const sectorIdx = Math.floor(i / sectorSize);
    const localPos = (i % sectorSize) / sectorSize; // 0..1
    const tri = 1 - Math.abs(localPos * 2 - 1);     // 0 -> 1 -> 0 triangle sweep

    const maxUsefulBin = Math.min(freqLen - 1, Math.max(24, Math.floor(freqLen * 0.46)));
    const sectorShift = [0, 3, 1, 4][sectorIdx % 4];
    const curved = Math.pow(tri, 1.35);
    const binIdx = Math.min(freqLen - 1, Math.max(1, Math.round(1 + curved * (maxUsefulBin - 5) + sectorShift)));

    const c = (this.freqData[binIdx] || 0) / 255;
    const prev = (this.freqData[Math.max(0, binIdx - 1)] || 0) / 255;
    const next = (this.freqData[Math.min(freqLen - 1, binIdx + 1)] || 0) / 255;
    const harmonic = (this.freqData[Math.min(freqLen - 1, binIdx * 2)] || 0) / 255;

    // Emphasize transient local peaks vs neighbor average for sharp sunburst silhouettes
    const localAvg = (c + prev + next) / 3;
    const contrast = Math.max(0, c - localAvg * 0.82);
    const blended = Math.max(c * 0.92 + contrast * 0.55 + harmonic * 0.14, recentExt * 0.38);

    // Slight crisp alternating micro-texture on adjacent spokes like equalizer needles
    const needleFactor = 0.88 + 0.12 * Math.sin(i * 1.9 + sectorIdx * 1.3);
    return Math.min(1, Math.pow(blended, 0.78) * needleFactor * (1 + this.beatPulse * 0.28));
  }

  _drawCircularMeter(ctx, w, h, dpr, hasEnergy, recentExt) {
    const barCount = this.barCount;
    const cx = w / 2;
    const cy = h / 2;
    const minDim = Math.min(w, h);
    const rBase = minDim * 0.296 + this.beatPulse * minDim * 0.008;
    const maxLen = minDim * 0.174;
    const isLight = this._isLightTheme();

    // Subtle crisp inner baseline circle from which radial spectrum bars emerge
    ctx.beginPath();
    ctx.arc(cx, cy, rBase, 0, Math.PI * 2);
    ctx.strokeStyle = isLight
      ? `rgba(18, 18, 18, ${(0.18 + this.beatPulse * 0.22).toFixed(2)})`
      : `rgba(255, 255, 255, ${(0.20 + this.beatPulse * 0.25).toFixed(2)})`;
    ctx.lineWidth = Math.max(1, 1.15 * dpr);
    ctx.stroke();

    // Crisp radial sunburst bars (butt caps & tight spacing around 360°)
    ctx.lineCap = 'butt';
    const barThickness = Math.max(1.5 * dpr, Math.min(2.6 * dpr, ((2 * Math.PI * rBase) / barCount) * 0.44));
    ctx.lineWidth = barThickness;

    for (let i = 0; i < barCount; i++) {
      let target = 0;
      if (hasEnergy) {
        target = this._sampleBarTarget(i, barCount, recentExt);
      } else {
        // Clean living standby sunburst ring so circular meter is immediately visible
        const wave = 0.5 + 0.5 * Math.sin(this.phase * 1.35 + i * 0.34);
        const crest = 0.5 + 0.5 * Math.cos(i * 0.72 - this.phase * 0.7);
        target = 0.08 + 0.075 * wave * crest;
      }

      target = Math.max(0.05, Math.min(1, target));
      const coeff = target > this.smoothLevels[i] ? 0.52 : 0.26;
      this.smoothLevels[i] = this.smoothLevels[i] * (1 - coeff) + target * coeff;
      const norm = this.smoothLevels[i];

      if (norm > this.peaks[i]) {
        this.peaks[i] = norm;
      } else {
        this.peaks[i] = Math.max(norm, this.peaks[i] - 0.02);
      }

      const angle = (i / barCount) * Math.PI * 2 - Math.PI / 2;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);

      const barLen = Math.max(3.5 * dpr, norm * maxLen);
      const rStart = rBase;
      const rEnd = rBase + barLen;

      ctx.beginPath();
      ctx.moveTo(cx + cos * rStart, cy + sin * rStart);
      ctx.lineTo(cx + cos * rEnd, cy + sin * rEnd);

      if (isLight) {
        const alpha = Math.min(0.96, 0.58 + norm * 0.38);
        ctx.strokeStyle = `rgba(22, 22, 22, ${alpha.toFixed(2)})`;
      } else {
        const alpha = Math.min(0.98, 0.54 + norm * 0.44);
        ctx.strokeStyle = `rgba(248, 248, 250, ${alpha.toFixed(2)})`;
      }
      ctx.stroke();
    }
  }

  _drawCircularWave(ctx, w, h, dpr, hasEnergy) {
    const cx = w / 2;
    const cy = h / 2;
    const minDim = Math.min(w, h);
    const rBase = minDim * 0.355 + this.beatPulse * minDim * 0.012;
    const amp = minDim * (0.095 + this.beatPulse * 0.032);
    const isLight = this._isLightTheme();
    const pts = 108;

    const drawRing = (scale, color, widthMul) => {
      ctx.beginPath();
      for (let i = 0; i <= pts; i++) {
        const idx = i % pts;
        const angle = (idx / pts) * Math.PI * 2 - Math.PI / 2;
        let sample = 0;
        if (hasEnergy && this.timeData) {
          const sampleIdx = Math.floor((idx / pts) * (this.timeData.length - 1));
          sample = (this.timeData[sampleIdx] - 128) / 128;
        } else {
          sample = 0.09 * Math.sin(this.phase * 1.6 + idx * 0.26);
        }
        const r = rBase + sample * amp * scale;
        const x = cx + Math.cos(angle) * r;
        const y = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = color;
      ctx.lineWidth = widthMul * dpr;
      ctx.stroke();
    };

    drawRing(1.0, isLight ? 'rgba(20, 20, 20, 0.9)' : 'rgba(250, 250, 252, 0.94)', 2.4);
    drawRing(0.52, isLight ? 'rgba(20, 20, 20, 0.34)' : 'rgba(255, 255, 255, 0.42)', 1.35);
  }
}
