/**
 * 60fps reactive circular radial sunburst spectrum, beat detector, and polar waveform.
 */
export class AudioVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.miniCanvas = null;
    this.miniCtx = null;
    this.miniActive = true;
    this.analyser = null;
    this.pulseTarget = null;
    this.mode = 'bars'; // 'bars' | 'wave'
    this.rafId = null;

    this.barCount = 108;
    this.peaks = new Float32Array(this.barCount);
    this.smoothLevels = new Float32Array(this.barCount);
    this.wavePoints = 72;
    this.waveRadii = [
      new Float32Array(this.wavePoints),
      new Float32Array(this.wavePoints),
      new Float32Array(this.wavePoints),
    ];
    this.freqData = null;
    this.timeData = null;
    this.phase = 0;

    this.bassEnergy = 0;
    this.bassBaseline = 0.05;
    this.beatPulse = 0;
    this.rmsLevel = 0;
    this.externalPeak = 0;
    this.externalPeakTs = 0;
    this.bandEnergy = { subBass: 0, lowMid: 0, highMid: 0, air: 0 };
  }

  setMiniCanvas(canvas) {
    this.miniCanvas = canvas || null;
    this.miniCtx = canvas ? canvas.getContext('2d') : null;
  }

  setMiniActive(active) {
    this.miniActive = Boolean(active);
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

  _resizeCanvas(canvas) {
    if (!canvas) return { w: 0, h: 0, dpr: 1 };
    const rect = canvas.getBoundingClientRect();
    if (!rect || rect.width < 8 || rect.height < 8) {
      return { w: 0, h: 0, dpr: 1 };
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.max(1, Math.floor(rect.width * dpr));
    const targetH = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    return { w: targetW, h: targetH, dpr };
  }

  _resizeIfNeeded() {
    return this._resizeCanvas(this.canvas);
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
      this._drawCircularWave(ctx, w, h, dpr, hasEnergy, recentExt);
    } else {
      this._drawCircularMeter(ctx, w, h, dpr, hasEnergy, recentExt);
    }

    if (this.miniCanvas && this.miniCtx && this.miniActive) {
      this._drawMiniSpectrum(hasEnergy, recentExt);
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

  _drawCircularWave(ctx, w, h, dpr, hasEnergy, recentExt = 0) {
    const cx = w / 2;
    const cy = h / 2;
    const minDim = Math.min(w, h);
    const minSafeR = minDim * 0.292;
    const rBase = minDim * 0.342 + this.beatPulse * minDim * 0.014;
    const maxOffset = minDim * 0.115;
    const isLight = this._isLightTheme();
    const pts = this.wavePoints;

    // Extract multi-band energy so each harmonic wave dances to real instruments
    let subBass = recentExt * 0.6;
    let lowMid = recentExt * 0.5;
    let highMid = recentExt * 0.4;
    let air = recentExt * 0.25;

    if (hasEnergy && this.freqData && this.freqData.length > 0) {
      const bandAvg = (start, end) => {
        const s = Math.max(0, Math.min(this.freqData.length - 1, start));
        const e = Math.max(s + 1, Math.min(this.freqData.length, end));
        let sum = 0;
        for (let i = s; i < e; i++) sum += this.freqData[i] / 255;
        return sum / (e - s);
      };
      subBass = Math.max(subBass, bandAvg(1, 5));
      lowMid = Math.max(lowMid, bandAvg(5, 18));
      highMid = Math.max(highMid, bandAvg(18, 42));
      air = Math.max(air, bandAvg(42, 84));
    }
    this.bandEnergy = { subBass, lowMid, highMid, air };

    const ribbonConfigs = [
      {
        idx: 0,
        radiusScale: 1.0,
        speed: 1.0,
        phaseShift: 0,
        ampScale: 1.0,
        strokeWidth: 2.3,
        strokeColor: isLight
          ? `rgba(18, 18, 18, ${(0.84 + this.beatPulse * 0.14).toFixed(2)})`
          : `rgba(255, 255, 255, ${(0.90 + this.beatPulse * 0.10).toFixed(2)})`,
        fillColor: isLight
          ? `rgba(18, 18, 18, ${(0.045 + this.beatPulse * 0.04).toFixed(3)})`
          : `rgba(255, 255, 255, ${(0.06 + this.beatPulse * 0.055).toFixed(3)})`,
      },
      {
        idx: 1,
        radiusScale: 0.985,
        speed: -0.78,
        phaseShift: 1.9,
        ampScale: 0.82,
        strokeWidth: 1.65,
        strokeColor: isLight
          ? `rgba(24, 24, 24, ${(0.44 + this.rmsLevel * 0.26).toFixed(2)})`
          : `rgba(165, 225, 255, ${(0.56 + this.beatPulse * 0.28).toFixed(2)})`,
        fillColor: null,
      },
      {
        idx: 2,
        radiusScale: 1.022,
        speed: 0.54,
        phaseShift: 3.7,
        ampScale: 0.65,
        strokeWidth: 1.25,
        strokeColor: isLight
          ? `rgba(24, 24, 24, ${(0.22 + this.beatPulse * 0.22).toFixed(2)})`
          : `rgba(255, 255, 255, ${(0.28 + this.beatPulse * 0.24).toFixed(2)})`,
        fillColor: null,
      },
    ];

    // Subtle expanding beat halo circle on kick transients
    if (this.beatPulse > 0.08) {
      const rHalo = rBase + (0.04 + (1 - this.beatPulse) * 0.09) * minDim;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.min(minDim * 0.485, rHalo), 0, Math.PI * 2);
      ctx.strokeStyle = isLight
        ? `rgba(20, 20, 20, ${(this.beatPulse * 0.22).toFixed(2)})`
        : `rgba(255, 255, 255, ${(this.beatPulse * 0.26).toFixed(2)})`;
      ctx.lineWidth = Math.max(1, 1.2 * dpr);
      ctx.stroke();
    }

    for (const cfg of ribbonConfigs) {
      const stateBuf = this.waveRadii[cfg.idx];
      const baseR = rBase * cfg.radiusScale;
      const t = this.phase * cfg.speed + cfg.phaseShift;
      const coordsX = new Float32Array(pts);
      const coordsY = new Float32Array(pts);

      for (let i = 0; i < pts; i++) {
        const theta = (i / pts) * Math.PI * 2;
        let offset = 0;

        if (hasEnergy) {
          // Pure periodic harmonics guarantee f(0) == f(2pi) -> zero 12-o'clock seam
          const h2 = Math.sin(theta * 2 + t * 1.45) * (0.28 + subBass * 0.72);
          const h3 = Math.cos(theta * 3 - t * 1.15) * (0.20 + lowMid * 0.80);
          const h5 = Math.sin(theta * 5 + t * 1.85) * (highMid * 0.62);
          const h7 = Math.cos(theta * 7 - t * 2.3) * (air * 0.36);

          // Windowed symmetrical time-domain nuance (Hann-windowed so seam delta == 0)
          let tdNuance = 0;
          if (this.timeData && this.timeData.length > 0) {
            const halfSin = Math.sin(theta * 0.5); // 0 at 0 and 2pi
            const sampleIdx = Math.floor((i / pts) * (this.timeData.length - 1));
            const raw = (this.timeData[sampleIdx] - 128) / 128;
            tdNuance = raw * halfSin * 0.22;
          }

          const combined = (h2 * 0.42 + h3 * 0.32 + h5 * 0.18 + h7 * 0.08 + tdNuance) * cfg.ampScale;
          offset = combined * maxOffset * (0.72 + this.beatPulse * 0.42);
        } else {
          // Calm velvety ambient breathing wave when idle
          const idleWave =
            Math.sin(theta * 2 + t * 0.9) * 0.55 +
            Math.cos(theta * 3 - t * 0.65) * 0.45;
          offset = idleWave * minDim * 0.016 * cfg.ampScale;
        }

        const targetR = Math.max(minSafeR, Math.min(minDim * 0.478, baseR + offset));
        stateBuf[i] = stateBuf[i] === 0 ? targetR : stateBuf[i] * 0.68 + targetR * 0.32;

        const drawAngle = theta - Math.PI / 2;
        coordsX[i] = cx + Math.cos(drawAngle) * stateBuf[i];
        coordsY[i] = cy + Math.sin(drawAngle) * stateBuf[i];
      }

      // Draw closed C1-smooth spline using quadratic midpoint interpolation
      ctx.beginPath();
      const firstMidX = (coordsX[pts - 1] + coordsX[0]) * 0.5;
      const firstMidY = (coordsY[pts - 1] + coordsY[0]) * 0.5;
      ctx.moveTo(firstMidX, firstMidY);
      for (let i = 0; i < pts; i++) {
        const nextIdx = (i + 1) % pts;
        const midX = (coordsX[i] + coordsX[nextIdx]) * 0.5;
        const midY = (coordsY[i] + coordsY[nextIdx]) * 0.5;
        ctx.quadraticCurveTo(coordsX[i], coordsY[i], midX, midY);
      }
      ctx.closePath();

      if (cfg.fillColor) {
        ctx.fillStyle = cfg.fillColor;
        ctx.fill();
      }
      ctx.strokeStyle = cfg.strokeColor;
      ctx.lineWidth = cfg.strokeWidth * dpr;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }

  _drawMiniSpectrum(hasEnergy, recentExt) {
    const { w, h, dpr } = this._resizeCanvas(this.miniCanvas);
    if (w < 8 || h < 8) return;

    const ctx = this.miniCtx;
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2;
    const minDim = Math.min(w, h);
    const isLight = this._isLightTheme();
    const rBase = minDim * 0.235 + this.beatPulse * minDim * 0.014;

    // Subtle crisp inner baseline circle around miniature disc
    ctx.beginPath();
    ctx.arc(cx, cy, rBase, 0, Math.PI * 2);
    ctx.strokeStyle = isLight
      ? `rgba(18, 18, 18, ${(0.20 + this.beatPulse * 0.24).toFixed(2)})`
      : `rgba(255, 255, 255, ${(0.24 + this.beatPulse * 0.26).toFixed(2)})`;
    ctx.lineWidth = Math.max(1, 1 * dpr);
    ctx.stroke();

    if (this.mode === 'wave') {
      const pts = 32;
      const { subBass, lowMid } = this.bandEnergy;
      const maxOff = minDim * 0.14;
      const xs = new Float32Array(pts);
      const ys = new Float32Array(pts);
      const t = this.phase * 1.1;

      for (let i = 0; i < pts; i++) {
        const theta = (i / pts) * Math.PI * 2;
        const offset = hasEnergy
          ? (Math.sin(theta * 2 + t * 1.5) * (0.35 + subBass * 0.65) +
             Math.cos(theta * 3 - t * 1.2) * (0.25 + lowMid * 0.65)) * maxOff * 0.65
          : Math.sin(theta * 2 + t) * minDim * 0.025;
        const r = Math.max(rBase + 1.5 * dpr, Math.min(minDim * 0.46, rBase + minDim * 0.09 + offset));
        const a = theta - Math.PI / 2;
        xs[i] = cx + Math.cos(a) * r;
        ys[i] = cy + Math.sin(a) * r;
      }

      ctx.beginPath();
      ctx.moveTo((xs[pts - 1] + xs[0]) * 0.5, (ys[pts - 1] + ys[0]) * 0.5);
      for (let i = 0; i < pts; i++) {
        const next = (i + 1) % pts;
        ctx.quadraticCurveTo(xs[i], ys[i], (xs[i] + xs[next]) * 0.5, (ys[i] + ys[next]) * 0.5);
      }
      ctx.closePath();
      ctx.strokeStyle = isLight ? 'rgba(20, 20, 20, 0.88)' : 'rgba(248, 248, 250, 0.92)';
      ctx.lineWidth = Math.max(1.4 * dpr, 1.7 * dpr);
      ctx.stroke();
      return;
    }

    const miniBars = 32;
    const maxLen = minDim * 0.225;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1.35 * dpr, Math.min(2.1 * dpr, ((2 * Math.PI * rBase) / miniBars) * 0.46));

    for (let i = 0; i < miniBars; i++) {
      const sampleIdx = Math.floor((i / miniBars) * this.barCount);
      const norm = hasEnergy
        ? Math.max(0.14, Math.min(1, Math.max(this.smoothLevels[sampleIdx] || 0, recentExt * 0.45)))
        : 0.14 + 0.1 * (0.5 + 0.5 * Math.sin(this.phase * 1.4 + i * 0.4));

      const angle = (i / miniBars) * Math.PI * 2 - Math.PI / 2;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const barLen = Math.max(2.2 * dpr, norm * maxLen);

      ctx.beginPath();
      ctx.moveTo(cx + cos * rBase, cy + sin * rBase);
      ctx.lineTo(cx + cos * (rBase + barLen), cy + sin * (rBase + barLen));
      ctx.strokeStyle = isLight
        ? `rgba(22, 22, 22, ${Math.min(0.96, 0.62 + norm * 0.34).toFixed(2)})`
        : `rgba(248, 248, 250, ${Math.min(0.98, 0.58 + norm * 0.4).toFixed(2)})`;
      ctx.stroke();
    }
  }
}
