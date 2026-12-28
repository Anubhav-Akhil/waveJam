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
    this.bestRttMs = null;
    this.jitterMs = 0;
    this.initialized = false;
    this._timer = null;
    this._burstTimers = [];
    this._pingIntervalMs = 800;
    this._largeDiffStreak = 0;
  }

  start() {
    this.stop();
    // Fast initial burst for sub-millisecond lock within ~450ms
    for (let i = 0; i < 8; i++) {
      const id = setTimeout(() => this.ping(), i * 55);
      this._burstTimers.push(id);
    }
    this._pingIntervalMs = 800;
    this._scheduleLoop();
  }

  _scheduleLoop() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this.ping();
      // Realtime 800ms ping updates (1200ms on very high RTT > 400ms)
      this._pingIntervalMs = this.rttMs && this.rttMs > 400 ? 1200 : 800;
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

  reset() {
    this.stop();
    this.samples = [];
    this.offsetMs = 0;
    this.rttMs = null;
    this.bestRttMs = null;
    this.jitterMs = 0;
    this.initialized = false;
    this._largeDiffStreak = 0;
  }

  ping() {
    this.sendFn({
      type: 'sync:ping',
      clientSendMs: performance.now(),
    });
  }

  recalibrateBurst(resetSamples = false) {
    if (resetSamples) {
      this.samples = [];
      this.initialized = false;
    } else if (this.samples.length > 6) {
      this.samples = this.samples.slice(-4);
    }
    for (let i = 0; i < 6; i++) {
      const id = setTimeout(() => this.ping(), i * 45);
      this._burstTimers.push(id);
    }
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
    // Evict expired (>120s) samples or highest-RTT older congested sample so WS upload spikes never wipe quiet baseline anchors
    while (this.samples.length > 6 && (clientRecvMs - this.samples[0].ts) > 120000) {
      this.samples.shift();
    }
    if (this.samples.length > this.maxSamples) {
      let dropIdx = 0;
      let dropRtt = -1;
      const evictEnd = Math.max(1, this.samples.length - 6);
      for (let i = 0; i < evictEnd; i++) {
        if (this.samples[i].rtt > dropRtt) {
          dropRtt = this.samples[i].rtt;
          dropIdx = i;
        }
      }
      this.samples.splice(dropIdx, 1);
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

    // Real-time live RTT for UI ping readout & fast network adaptation,
    // while bestRttMs tracks minimum-queue path baseline.
    this.bestRttMs = bestRtt;
    this.rttMs = rtt;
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

    // Reject asymmetric high-latency spike packets from skewing clock offset once baseline is established
    if (this.initialized && this.samples.length >= 6 && rtt > bestRtt * 1.85 + 25) {
      return;
    }

    if (!this.initialized) {
      this.offsetMs = targetOffset;
      this.initialized = true;
      this._largeDiffStreak = 0;
    } else if (Math.abs(targetOffset - this.offsetMs) > 120) {
      this._largeDiffStreak++;
      if (this._largeDiffStreak >= 4) {
        this.offsetMs = targetOffset;
        this._largeDiffStreak = 0;
      }
    } else {
      this._largeDiffStreak = 0;
      // Converge quickly during startup, then smooth gently once settled
      const alpha = this.samples.length <= 8 ? 0.35 : 0.04;
      this.offsetMs = this.offsetMs * (1 - alpha) + targetOffset * alpha;
    }
  }

  nowServerMs() {
    return performance.now() + this.offsetMs;
  }
}
