/**
 * NTP-style monotonic clock synchronization over WebSocket.
 * Estimates `offsetMs` such that `serverTimeMs ≈ performance.now() + offsetMs`.
 */
export class ClockSync {
  constructor(sendFn) {
    this.sendFn = sendFn;
    this.samples = [];
    this.maxSamples = 24;
    this.offsetMs = 0;
    this.rttMs = null;
    this.jitterMs = 0;
    this.initialized = false;
    this._timer = null;
    this._burstTimers = [];
    this._pingIntervalMs = 1500;
  }

  start() {
    this.stop();
    // Initial burst for quick lock within ~500ms even over slower networks
    for (let i = 0; i < 6; i++) {
      const id = setTimeout(() => this.ping(), i * 95);
      this._burstTimers.push(id);
    }
    this._pingIntervalMs = 1500;
    this._scheduleLoop();
  }

  _scheduleLoop() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this.ping();
      // Back off ping frequency slightly on very slow links so pings don't compete with audio
      this._pingIntervalMs = this.rttMs && this.rttMs > 350 ? 2500 : 1500;
      this._scheduleLoop();
    }, this._pingIntervalMs);
  }

  stop() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    for (const id of this._burstTimers) {
      clearTimeout(id);
    }
    this._burstTimers = [];
  }

  ping() {
    this.sendFn({
      type: 'sync:ping',
      clientSendMs: performance.now(),
    });
  }

  handlePong(msg) {
    const clientRecvMs = performance.now();
    const clientSendMs = Number(msg.clientSendMs);
    const serverRecvMs = Number(msg.serverRecvMs);
    const serverSendMs = Number(msg.serverSendMs);

    if (
      !Number.isFinite(clientSendMs) ||
      !Number.isFinite(serverRecvMs) ||
      !Number.isFinite(serverSendMs)
    ) {
      return;
    }

    const rtt = Math.max(0, clientRecvMs - clientSendMs - (serverSendMs - serverRecvMs));
    const offset = ((serverRecvMs - clientSendMs) + (serverSendMs - clientRecvMs)) / 2;

    this.samples.push({ rtt, offset, ts: clientRecvMs });
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }

    // Keep the lowest-RTT 25% samples to reject asymmetric Wi-Fi queuing delays
    const sorted = [...this.samples].sort((a, b) => a.rtt - b.rtt);
    const keepCount = Math.max(1, Math.ceil(sorted.length * 0.25));
    const best = sorted.slice(0, keepCount);

    let sumOffset = 0;
    let sumRtt = 0;
    for (const s of best) {
      sumOffset += s.offset;
      sumRtt += s.rtt;
    }

    const targetOffset = sumOffset / best.length;
    const bestRtt = sumRtt / best.length;

    if (!this.initialized || Math.abs(targetOffset - this.offsetMs) > 250) {
      this.offsetMs = targetOffset;
      this.initialized = true;
    } else {
      // Gentle smoothing prevents Wi-Fi ping jitter from pulling playback pitch
      this.offsetMs = this.offsetMs * 0.95 + targetOffset * 0.05;
    }

    this.rttMs = bestRtt;
    const recent = this.samples.slice(-8);
    if (recent.length >= 2) {
      let minR = Infinity;
      let maxR = 0;
      for (const s of recent) {
        if (s.rtt < minR) minR = s.rtt;
        if (s.rtt > maxR) maxR = s.rtt;
      }
      this.jitterMs = Math.max(0, maxR - minR);
    }
  }

  nowServerMs() {
    return performance.now() + this.offsetMs;
  }
}
