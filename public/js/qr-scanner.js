import jsQR from './vendor/jsqr.js';

/**
 * Extracts a normalized room code and optional URL from a scanned QR payload.
 * Supports full WaveJam invite URLs (`https://.../?room=ABC123`) and bare codes (`ABC123`).
 */
export function parseScannedQrPayload(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  try {
    if (/^https?:\/\//i.test(text)) {
      const url = new URL(text);
      const roomParam = (url.searchParams.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
      if (roomParam.length >= 2) {
        return {
          roomCode: roomParam,
          url: url.toString(),
          origin: url.origin,
        };
      }
    }
  } catch {
    // Fall through to bare code check
  }

  const codeCandidate = text.toUpperCase().replace(/^ROOM[:=\s]+/, '').trim();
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
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 720 },
          height: { ideal: 720 },
        },
        audio: false,
      });
    } catch (err) {
      const msg = err?.name === 'NotAllowedError'
        ? 'Camera permission denied. Allow camera access or tap "Upload / Snap QR Photo" below.'
        : 'Could not open camera. Use "Upload / Snap QR Photo" below instead.';
      this.onStatus(msg, 'warn');
      return false;
    }

    this.videoEl.srcObject = this.stream;
    this.videoEl.setAttribute('playsinline', 'true');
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

    const maxDim = 960;
    const scale = Math.min(1, maxDim / Math.max(1, width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    const ctx = this._ensureCanvas(targetW, targetH);
    ctx.drawImage(source, 0, 0, targetW, targetH);
    if (typeof source.close === 'function') source.close();

    const raw = await this._decodeCanvas(targetW, targetH);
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
          const maxDim = 640;
          const scale = Math.min(1, maxDim / Math.max(1, vw, vh));
          const w = Math.max(1, Math.round(vw * scale));
          const h = Math.max(1, Math.round(vh * scale));
          const ctx = this._ensureCanvas(w, h);
          ctx.drawImage(this.videoEl, 0, 0, w, h);
          const raw = await this._decodeCanvas(w, h);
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
