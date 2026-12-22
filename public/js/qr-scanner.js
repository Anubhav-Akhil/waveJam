import jsQR from './vendor/jsqr.js';

/**
 * Extracts a normalized room code and optional URL from a scanned QR payload.
 * Supports full WaveJam invite URLs (`https://.../?room=ABC123`) and bare codes (`ABC123`).
 */
export function parseScannedQrPayload(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  if (/^(?:javascript|data|vbscript):/i.test(text)) return null;

  try {
    const hasHttp = /^https?:\/\//i.test(text);
    const hasCustomScheme = /^wavejam:\/\//i.test(text);
    const hasBareHost = !hasHttp && !hasCustomScheme && /^[^\s/?#]+\.[^\s/?#]+([/?#]|$)/i.test(text) && /[?&#]room=/i.test(text);
    if (hasHttp || hasCustomScheme || hasBareHost) {
      const candidate = hasHttp ? text : hasBareHost ? `https://${text}` : text;
      const url = new URL(candidate);
      let rawRoom = url.searchParams.get('room') || '';
      if (!rawRoom && url.hash) {
        const hashMatch = url.hash.match(/[?&#]room=([A-Za-z0-9_-]{2,16})/i);
        if (hashMatch) rawRoom = hashMatch[1];
      }
      const roomParam = rawRoom.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
      if (roomParam.length >= 2) {
        return {
          roomCode: roomParam,
          url: hasCustomScheme ? null : url.toString(),
          origin: hasCustomScheme ? null : url.origin,
        };
      }
      const deepMatch = candidate.match(/^wavejam:\/\/(?:room|join)\/([A-Za-z0-9_-]{2,16})/i);
      if (deepMatch) {
        return {
          roomCode: deepMatch[1].toUpperCase(),
          url: null,
          origin: null,
        };
      }
      return null;
    }
  } catch {
    // Fall through to bare code check
  }

  const codeCandidate = text.toUpperCase().replace(/^(?:ROOM|CODE)[:=\s]+/, '').trim();
  if (/^[A-Z0-9_-]{2,16}$/.test(codeCandidate)) {
    return {
      roomCode: codeCandidate,
      url: null,
      origin: null,
    };
  }

  return null;
}

/**
 * Decodes a QR code string from an RGBA ImageData-like object `{ data, width, height }`.
 */
export function decodeQrFromImageData(imageData) {
  if (!imageData || !imageData.data || !imageData.width || !imageData.height) {
    return null;
  }
  const result = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'attemptBoth',
  });
  return result?.data || null;
}

/**
 * Live camera + photo-upload QR scanner for the Join section.
 * Uses native BarcodeDetector when available and falls back to offline jsQR everywhere.
 */
export class QrCameraScanner {
  constructor({ videoEl, onStatus, onDetected }) {
    this.videoEl = videoEl;
    this.onStatus = onStatus || (() => {});
    this.onDetected = onDetected || (() => {});
    this.stream = null;
    this.rafId = null;
    this.lastScanTs = 0;
    this.active = false;
    this._canvas = null;
    this._ctx = null;
    this._detector = null;

    if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
      try {
        this._detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      } catch {
        this._detector = null;
      }
    }
  }

  async start() {
    this.stop();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.onStatus(
        window.isSecureContext
          ? 'Camera API unavailable in this browser. Use "Upload / Snap QR Photo" below.'
          : 'Live camera requires HTTPS on mobile browsers. Tap "Upload / Snap QR Photo" below to snap the QR!',
        'warn'
      );
      return false;
    }

    this.onStatus('Requesting camera permission…', 'info');
    try {
      const attempts = [
        { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
        { video: { facingMode: { ideal: 'environment' } }, audio: false },
        { video: true, audio: false },
      ];
      let lastErr = null;
      for (const constraints of attempts) {
        try {
          this.stream = await navigator.mediaDevices.getUserMedia(constraints);
          break;
        } catch (err) {
          lastErr = err;
          if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
            throw err;
          }
        }
      }
      if (!this.stream && lastErr) throw lastErr;
    } catch (err) {
      const msg = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError'
        ? 'Camera permission denied. Allow camera access or tap "Upload / Snap QR Photo" below.'
        : 'Could not open camera. Use "Upload / Snap QR Photo" below instead.';
      this.onStatus(msg, 'warn');
      return false;
    }

    this.videoEl.srcObject = this.stream;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    this.videoEl.autoplay = true;
    this.videoEl.setAttribute('playsinline', 'true');
    this.videoEl.setAttribute('muted', 'true');
    await this.videoEl.play().catch(() => {});
    this.active = true;
    this.onStatus('Point camera at the Host QR code…', 'info');
    this._scheduleLoop();
    return true;
  }

  stop() {
    this.active = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }

  async scanImageFile(file) {
    if (!file) return;
    this.stop();
    this.onStatus('Reading QR image…', 'info');

    let source = null;
    let width = 0;
    let height = 0;

    if (typeof createImageBitmap === 'function') {
      try {
        source = await createImageBitmap(file);
        width = source.width;
        height = source.height;
      } catch {
        source = null;
      }
    }

    if (!source) {
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        const objectUrl = URL.createObjectURL(file);
        img.onload = () => {
          URL.revokeObjectURL(objectUrl);
          resolve(img);
        };
        img.onerror = (e) => {
          URL.revokeObjectURL(objectUrl);
          reject(e);
        };
        img.src = objectUrl;
      });
      width = source.naturalWidth || source.width;
      height = source.naturalHeight || source.height;
    }

    const maxDim = 1400;
    const scale = Math.min(1, maxDim / Math.max(1, width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    const ctx = this._ensureCanvas(targetW, targetH);
    ctx.drawImage(source, 0, 0, targetW, targetH);

    let raw = await this._decodeCanvas(targetW, targetH);
    if (!raw && width >= 300 && height >= 300) {
      const side = Math.round(Math.min(width, height) * 0.72);
      const sx = Math.round((width - side) / 2);
      const sy = Math.round((height - side) / 2);
      const cropDim = Math.min(960, Math.max(480, side));
      const cropCtx = this._ensureCanvas(cropDim, cropDim);
      cropCtx.drawImage(source, sx, sy, side, side, 0, 0, cropDim, cropDim);
      raw = await this._decodeCanvas(cropDim, cropDim);
    }
    if (typeof source.close === 'function') source.close();

    if (raw) {
      this._handleRawText(raw);
    } else {
      this.onStatus('No QR code detected in that photo. Try getting closer or brighter lighting.', 'warn');
    }
  }

  _ensureCanvas(width, height) {
    if (!this._canvas) {
      this._canvas = document.createElement('canvas');
      this._ctx = this._canvas.getContext('2d', { willReadFrequently: true });
    }
    if (this._canvas.width !== width || this._canvas.height !== height) {
      this._canvas.width = width;
      this._canvas.height = height;
    }
    return this._ctx;
  }

  async _decodeCanvas(width, height) {
    if (this._detector) {
      try {
        const found = await this._detector.detect(this._canvas);
        if (found && found.length > 0 && found[0].rawValue) {
          return found[0].rawValue;
        }
      } catch {
        // Fallback to jsQR cleanly
      }
    }
    const imageData = this._ctx.getImageData(0, 0, width, height);
    return decodeQrFromImageData(imageData);
  }

  _scheduleLoop() {
    const tick = async (ts) => {
      if (!this.active) return;
      if (ts - this.lastScanTs >= 90 && this.videoEl.readyState >= 2 && this.videoEl.videoWidth > 0) {
        this.lastScanTs = ts;
        try {
          const vw = this.videoEl.videoWidth;
          const vh = this.videoEl.videoHeight;
          const maxDim = 960;
          const scale = Math.min(1, maxDim / Math.max(1, vw, vh));
          const w = Math.max(1, Math.round(vw * scale));
          const h = Math.max(1, Math.round(vh * scale));
          const ctx = this._ensureCanvas(w, h);
          ctx.drawImage(this.videoEl, 0, 0, w, h);
          let raw = await this._decodeCanvas(w, h);
          if (!raw && vw >= 320 && vh >= 320) {
            const side = Math.round(Math.min(vw, vh) * 0.68);
            const sx = Math.round((vw - side) / 2);
            const sy = Math.round((vh - side) / 2);
            const cropSize = Math.min(720, side);
            const cropCtx = this._ensureCanvas(cropSize, cropSize);
            cropCtx.drawImage(this.videoEl, sx, sy, side, side, 0, 0, cropSize, cropSize);
            raw = await this._decodeCanvas(cropSize, cropSize);
          }
          if (raw && this._handleRawText(raw)) {
            return;
          }
        } catch {
          // Ignore transient frame read errors
        }
      }
      if (this.active) {
        this.rafId = requestAnimationFrame(tick);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _handleRawText(raw) {
    const parsed = parseScannedQrPayload(raw);
    if (!parsed) {
      this.onStatus('Scanned QR is not a WaveJam room link.', 'warn');
      return false;
    }
    this.stop();
    this.onDetected(parsed);
    return true;
  }
}
