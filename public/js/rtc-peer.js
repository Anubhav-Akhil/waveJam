const ICE_SERVERS = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ],
  },
];

const CHANNEL_LABEL = 'wavejam-audio';
const FAST_CHANNEL_LABEL = 'wavejam-audio-fast';
const CTRL_CHANNEL_LABEL = 'wavejam-ctrl';
const DATA_CHANNEL_OPTIONS = { ordered: false, maxRetransmits: 1 };
const FAST_DATA_CHANNEL_OPTIONS = { ordered: false, maxRetransmits: 0 };
const CTRL_CHANNEL_OPTIONS = { ordered: false, maxRetransmits: 0 };
const MAX_DC_BUFFER_BYTES = 64 * 1024;
const MAX_PCM_DC_BUFFER_BYTES = 16 * 1024;
const RETRY_DELAY_MS = 6000;
const MAX_RETRY_COUNT = 2;
const OOO_HOLD_MS = 10;

/**
 * WebRTC DataChannel peer manager for low-latency direct P2P audio & P2P clock sync.
 * Host initiates unreliable/unordered DataChannels to every online listener;
 * WebSocket remains the signaling plane and automatic NAT-traversal fallback.
 */
export class WaveJamRtcPeer {
  constructor({
    sendSignal,
    getServerNowMs,
    onBinaryPacket,
    onP2pClockPong,
    onP2pStateChange,
    onPeerStats,
  }) {
    this.sendSignal = sendSignal;
    this.getServerNowMs = getServerNowMs;
    this.onBinaryPacket = onBinaryPacket;
    this.onP2pClockPong = onP2pClockPong;
    this.onP2pStateChange = onP2pStateChange;
    this.onPeerStats = onPeerStats;

    this.supported = typeof RTCPeerConnection === 'function';
    this.role = null;
    this.myId = null;
    this.isOnlineMode = false;
    this.peers = new Map();
    this._lastListenerP2pActive = false;
    this._getLocalP2pRttMs = () => null;
    this.lastBinaryRxWallMs = 0;
    this.lastControlRxWallMs = 0;
    this._listenerP2pOpenedWallMs = 0;
    this.binaryRxCount = 0;
    this.retryCounts = new Map();
  }

  setRttProvider(fn) {
    this._getLocalP2pRttMs = typeof fn === 'function' ? fn : () => null;
  }

  setSession({ role, myId, isOnlineMode }) {
    const nextOnline = Boolean(isOnlineMode);
    if (this.role !== role || this.myId !== myId || this.isOnlineMode !== nextOnline) {
      if (!nextOnline || !role) {
        this.closeAll();
      }
      this.role = role;
      this.myId = myId;
      this.isOnlineMode = nextOnline;
    }
  }

  syncHostPeers(members = []) {
    if (!this.supported || this.role !== 'host' || !this.isOnlineMode) {
      this.closeAll();
      return;
    }

    const activeIds = new Set();
    for (const m of members) {
      if (!m?.id || m.id === this.myId || m.role === 'host') continue;
      activeIds.add(m.id);
      if (!this.peers.has(m.id)) {
        this._createHostPeer(m.id);
      }
    }

    for (const peerId of Array.from(this.peers.keys())) {
      if (!activeIds.has(peerId)) {
        this.retryCounts.delete(peerId);
        this._closePeer(peerId);
      }
    }
  }

  handleSignal(msg) {
    if (!this.supported || !this.isOnlineMode || !msg?.fromId) return;
    const peerId = msg.fromId;

    if (msg.type === 'rtc:offer') {
      if (this.role !== 'listener' || !msg.sdp) return;
      this._handleOffer(peerId, msg.sdp);
    } else if (msg.type === 'rtc:answer') {
      if (this.role !== 'host' || !msg.sdp) return;
      this._handleAnswer(peerId, msg.sdp);
    } else if (msg.type === 'rtc:ice' && msg.candidate?.candidate) {
      this._handleIce(peerId, msg.candidate);
    }
  }

  sendClockPing(clientSendMs) {
    if (this.role !== 'listener') return false;
    const payload = JSON.stringify({
      t: 'wjp',
      c: clientSendMs,
      rtt: this._getLocalP2pRttMs(),
    });
    for (const entry of this.peers.values()) {
      const targetDc =
        entry.ctrlDc && entry.ctrlDc.readyState === 'open'
          ? entry.ctrlDc
          : entry.dc && entry.dc.readyState === 'open'
            ? entry.dc
            : null;
      if (targetDc) {
        try {
          targetDc.send(payload);
          return true;
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  broadcastBinary(arrayBuffer) {
    const view = arrayBuffer instanceof ArrayBuffer ? new Uint8Array(arrayBuffer) : null;
    const codecId = view && view.byteLength >= 5 ? view[4] : 0;
    const isPcm16 = codecId === 1;
    // Route lossless PCM16 over fastDc (maxRetransmits=0); keep ADPCM over partial-retransmit dc for WAN reliability
    const preferFast = isPcm16;
    const maxBufferBytes = isPcm16 ? MAX_PCM_DC_BUFFER_BYTES : MAX_DC_BUFFER_BYTES;
    let openCount = 0;
    let sentCount = 0;
    for (const entry of this.peers.values()) {
      const fastOpen = entry.fastDc && entry.fastDc.readyState === 'open';
      const dcOpen = entry.dc && entry.dc.readyState === 'open';
      const targetDc = preferFast && fastOpen ? entry.fastDc : dcOpen ? entry.dc : fastOpen ? entry.fastDc : null;
      if (!targetDc) continue;
      openCount++;
      if (targetDc.bufferedAmount > maxBufferBytes) continue;
      try {
        targetDc.send(arrayBuffer);
        sentCount++;
      } catch {
        // ignore transient DC backpressure or closing errors
      }
    }
    return { openCount, sentCount };
  }

  needsWsFallback(members = []) {
    if (!this.supported || this.role !== 'host' || !this.isOnlineMode) {
      return true;
    }
    const now = Date.now();
    for (const m of members) {
      if (!m?.id || m.id === this.myId || m.role === 'host') continue;
      const entry = this.peers.get(m.id);
      const hasAudioDc =
        (entry?.dc && entry.dc.readyState === 'open') ||
        (entry?.fastDc && entry.fastDc.readyState === 'open');
      const heartbeatOk =
        entry?.lastP2pHeartbeatWallMs > 0 && now - entry.lastP2pHeartbeatWallMs <= 8000;
      if (!hasAudioDc || !entry.iceHealthy || !heartbeatOk) {
        return true;
      }
    }
    return false;
  }

  hasRecentBinaryRx(idleMs = 1400) {
    return this.lastBinaryRxWallMs > 0 && Date.now() - this.lastBinaryRxWallMs <= idleMs;
  }

  isListenerP2pHealthy(idleMs = 1400) {
    if (!this.isListenerP2pOpen()) return false;
    const now = Date.now();
    if (this._listenerP2pOpenedWallMs > 0 && now - this._listenerP2pOpenedWallMs < 1500) {
      return true;
    }
    return (
      (this.lastBinaryRxWallMs > 0 && now - this.lastBinaryRxWallMs <= idleMs) ||
      (this.lastControlRxWallMs > 0 && now - this.lastControlRxWallMs <= 3500)
    );
  }

  isListenerP2pOpen() {
    if (this.role !== 'listener' || !this.isOnlineMode) return false;
    for (const entry of this.peers.values()) {
      const hasAudioDc =
        (entry.dc && entry.dc.readyState === 'open') ||
        (entry.fastDc && entry.fastDc.readyState === 'open');
      if (hasAudioDc && entry.iceHealthy) return true;
    }
    return false;
  }

  getBestHostP2pRttMs(members = []) {
    if (this.role !== 'host' || !this.isOnlineMode) return null;
    const listenerIds = members.filter((m) => m?.id && m.id !== this.myId && m.role !== 'host');
    if (listenerIds.length === 0) return null;
    let minRtt = Infinity;
    for (const m of listenerIds) {
      const entry = this.peers.get(m.id);
      const hasAudioDc =
        (entry?.dc && entry.dc.readyState === 'open') ||
        (entry?.fastDc && entry.fastDc.readyState === 'open');
      if (!hasAudioDc || !entry.iceHealthy) return null;
      if (Number.isFinite(entry.p2pRttMs) && entry.p2pRttMs >= 0) {
        if (entry.p2pRttMs < minRtt) minRtt = entry.p2pRttMs;
      }
    }
    return Number.isFinite(minRtt) ? minRtt : null;
  }

  closeAll() {
    for (const peerId of Array.from(this.peers.keys())) {
      this._closePeer(peerId);
    }
    this._emitListenerP2pState();
  }

  _createEntry(peerId, pc) {
    const entry = {
      peerId,
      pc,
      dc: null,
      fastDc: null,
      ctrlDc: null,
      remoteDescSet: false,
      iceQueue: [],
      iceHealthy: true,
      p2pRttMs: null,
      lastP2pHeartbeatWallMs: 0,
      retryTimer: null,
      reorderGen: -1,
      reorderExpectedSeq: -1,
      reorderStash: new Map(),
      reorderTimer: null,
      closed: false,
    };
    this.peers.set(peerId, entry);
    return entry;
  }

  _createHostPeer(peerId) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const entry = this._createEntry(peerId, pc);
    const dc = pc.createDataChannel(CHANNEL_LABEL, DATA_CHANNEL_OPTIONS);
    this._attachDataChannel(entry, dc, false);
    const fastDc = pc.createDataChannel(FAST_CHANNEL_LABEL, FAST_DATA_CHANNEL_OPTIONS);
    this._attachDataChannel(entry, fastDc, true);
    const ctrlDc = pc.createDataChannel(CTRL_CHANNEL_LABEL, CTRL_CHANNEL_OPTIONS);
    this._attachCtrlDataChannel(entry, ctrlDc);

    pc.onicecandidate = (event) => {
      if (entry.closed || !event.candidate?.candidate) return;
      this.sendSignal({
        type: 'rtc:ice',
        toId: peerId,
        candidate: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    pc.oniceconnectionstatechange = () => {
      if (entry.closed) return;
      const st = pc.iceConnectionState;
      const healthy = st !== 'disconnected' && st !== 'failed' && st !== 'closed';
      if (entry.iceHealthy !== healthy) {
        entry.iceHealthy = healthy;
        this.onPeerStats?.();
      }
      if (st === 'failed' || st === 'closed') {
        this._scheduleHostRetry(peerId, entry);
      }
    };

    pc.onconnectionstatechange = () => {
      if (entry.closed) return;
      const st = pc.connectionState;
      const healthy = st !== 'disconnected' && st !== 'failed' && st !== 'closed';
      if (entry.iceHealthy !== healthy) {
        entry.iceHealthy = healthy;
        this.onPeerStats?.();
      }
      if (st === 'failed' || st === 'closed') {
        this._scheduleHostRetry(peerId, entry);
      }
    };

    pc.createOffer()
      .then((offer) => {
        if (entry.closed) return null;
        return pc.setLocalDescription(offer).then(() => offer);
      })
      .then((offer) => {
        if (!offer || entry.closed) return;
        const sdp = pc.localDescription?.sdp || offer.sdp;
        this.sendSignal({ type: 'rtc:offer', toId: peerId, sdp });
      })
      .catch(() => {
        if (!entry.closed) {
          this._scheduleHostRetry(peerId, entry);
        }
      });
  }

  _scheduleHostRetry(peerId, entry) {
    if (entry.retryTimer || entry.closed) return;
    const attempts = this.retryCounts.get(peerId) || 0;
    if (attempts >= MAX_RETRY_COUNT) return;
    this.retryCounts.set(peerId, attempts + 1);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (this.peers.get(peerId) !== entry) return;
      this._closePeer(peerId);
      if (this.role === 'host' && this.isOnlineMode) {
        this._createHostPeer(peerId);
      }
    }, RETRY_DELAY_MS);
  }

  async _handleOffer(peerId, sdp) {
    // Only keep one connection to the active room host
    for (const existingId of Array.from(this.peers.keys())) {
      this._closePeer(existingId);
    }

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const entry = this._createEntry(peerId, pc);

    pc.onicecandidate = (event) => {
      if (entry.closed || !event.candidate?.candidate) return;
      this.sendSignal({
        type: 'rtc:ice',
        toId: peerId,
        candidate: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    pc.ondatachannel = (event) => {
      if (entry.closed || !event.channel) return;
      if (event.channel.label === CHANNEL_LABEL) {
        this._attachDataChannel(entry, event.channel, false);
      } else if (event.channel.label === FAST_CHANNEL_LABEL) {
        this._attachDataChannel(entry, event.channel, true);
      } else if (event.channel.label === CTRL_CHANNEL_LABEL) {
        this._attachCtrlDataChannel(entry, event.channel);
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (entry.closed) return;
      const st = pc.iceConnectionState;
      entry.iceHealthy = st !== 'disconnected' && st !== 'failed' && st !== 'closed';
      this._emitListenerP2pState();
    };

    pc.onconnectionstatechange = () => {
      if (entry.closed) return;
      const st = pc.connectionState;
      entry.iceHealthy = st !== 'disconnected' && st !== 'failed' && st !== 'closed';
      this._emitListenerP2pState();
    };

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      if (entry.closed) return;
      entry.remoteDescSet = true;
      await this._drainIceQueue(entry);
      const answer = await pc.createAnswer();
      if (entry.closed) return;
      await pc.setLocalDescription(answer);
      if (entry.closed) return;
      this.sendSignal({
        type: 'rtc:answer',
        toId: peerId,
        sdp: pc.localDescription?.sdp || answer.sdp,
      });
    } catch {
      this._closePeer(peerId);
      this._emitListenerP2pState();
    }
  }

  async _handleAnswer(peerId, sdp) {
    const entry = this.peers.get(peerId);
    if (!entry || entry.closed) return;
    try {
      await entry.pc.setRemoteDescription({ type: 'answer', sdp });
      if (entry.closed) return;
      entry.remoteDescSet = true;
      await this._drainIceQueue(entry);
    } catch {
      this._scheduleHostRetry(peerId, entry);
    }
  }

  async _handleIce(peerId, candidate) {
    const entry = this.peers.get(peerId);
    if (!entry || entry.closed) return;
    if (!entry.remoteDescSet) {
      if (entry.iceQueue.length < 32) {
        entry.iceQueue.push(candidate);
      }
      return;
    }
    try {
      await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {
      // ignore stale ICE candidates
    }
  }

  async _drainIceQueue(entry) {
    while (entry.iceQueue.length > 0 && !entry.closed) {
      const cand = entry.iceQueue.shift();
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // ignore stale queued ICE candidates
      }
    }
  }

  _attachDataChannel(entry, dc, isFast = false) {
    if (isFast) {
      entry.fastDc = dc;
    } else {
      entry.dc = dc;
    }
    dc.binaryType = 'arraybuffer';

    dc.onopen = () => {
      if (entry.closed) return;
      if (this.role === 'listener') {
        this._emitListenerP2pState();
      } else if (this.role === 'host') {
        this.onPeerStats?.();
      }
    };

    dc.onclose = () => {
      if (entry.closed) return;
      if (this.role === 'listener') {
        this._emitListenerP2pState();
      }
    };

    dc.onerror = () => {
      if (entry.closed) return;
      if (this.role === 'listener') {
        this._emitListenerP2pState();
      }
    };

    dc.onmessage = (event) => {
      if (entry.closed) return;
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        this._handleIncomingBinary(entry, data, isFast);
        return;
      }
      if (data instanceof Blob) {
        data.arrayBuffer().then((buf) => {
          if (!entry.closed) this._handleIncomingBinary(entry, buf, isFast);
        }).catch(() => {});
        return;
      }
      if (typeof data === 'string') {
        this._handleControlMessage(entry, data);
      }
    };
  }

  _attachCtrlDataChannel(entry, dc) {
    entry.ctrlDc = dc;
    dc.onmessage = (event) => {
      if (entry.closed) return;
      if (typeof event.data === 'string') {
        this._handleControlMessage(entry, event.data);
      }
    };
  }

  _handleIncomingBinary(entry, buf, isFast = false) {
    if (!(buf instanceof ArrayBuffer) || buf.byteLength < 12) return;
    this.lastBinaryRxWallMs = Date.now();
    this.binaryRxCount++;
    const view = new DataView(buf);
    if (view.getUint32(0, true) !== 0x4a414d31) {
      this.onBinaryPacket?.(buf);
      return;
    }
    const codecId = view.getUint8(4);
    const gen = view.getUint16(6, true);
    const seq = view.getUint32(8, true);

    if (entry.reorderGen !== gen || (entry.reorderExpectedSeq >= 0 && seq + 12 < entry.reorderExpectedSeq)) {
      this._clearReorder(entry);
      entry.reorderGen = gen;
      entry.reorderExpectedSeq = seq + 1;
      this.onBinaryPacket?.(buf);
      return;
    }

    // Pure unreliable PCM16 / fast channel never gets retransmitted, so deliver immediately without 28ms hold
    if (isFast || codecId === 1) {
      this._clearReorder(entry);
      if (seq >= entry.reorderExpectedSeq) {
        entry.reorderExpectedSeq = seq + 1;
        this.onBinaryPacket?.(buf);
      }
      return;
    }

    if (entry.reorderExpectedSeq < 0 || seq === entry.reorderExpectedSeq) {
      entry.reorderExpectedSeq = seq + 1;
      this.onBinaryPacket?.(buf);
      while (entry.reorderStash.has(entry.reorderExpectedSeq)) {
        const nextBuf = entry.reorderStash.get(entry.reorderExpectedSeq);
        entry.reorderStash.delete(entry.reorderExpectedSeq);
        entry.reorderExpectedSeq++;
        this.onBinaryPacket?.(nextBuf);
      }
      if (entry.reorderStash.size === 0 && entry.reorderTimer) {
        clearTimeout(entry.reorderTimer);
        entry.reorderTimer = null;
      }
      return;
    }

    if (seq < entry.reorderExpectedSeq) {
      return; // Late duplicate already skipped or delivered
    }

    // Out-of-order future packet inside small window -> briefly wait for retransmitted missing packet
    if (seq - entry.reorderExpectedSeq <= 8) {
      entry.reorderStash.set(seq, buf);
      if (!entry.reorderTimer) {
        entry.reorderTimer = setTimeout(() => {
          entry.reorderTimer = null;
          this._flushReorder(entry);
        }, OOO_HOLD_MS);
      }
      return;
    }

    // Larger jump -> flush stash and advance cleanly
    this._flushReorder(entry);
    entry.reorderExpectedSeq = seq + 1;
    this.onBinaryPacket?.(buf);
  }

  _flushReorder(entry) {
    if (entry.closed || entry.reorderStash.size === 0) return;
    const seqs = Array.from(entry.reorderStash.keys()).sort((a, b) => a - b);
    for (const s of seqs) {
      const b = entry.reorderStash.get(s);
      entry.reorderStash.delete(s);
      this.onBinaryPacket?.(b);
      if (s >= entry.reorderExpectedSeq) {
        entry.reorderExpectedSeq = s + 1;
      }
    }
  }

  _clearReorder(entry) {
    if (entry.reorderTimer) {
      clearTimeout(entry.reorderTimer);
      entry.reorderTimer = null;
    }
    entry.reorderStash.clear();
  }

  _handleControlMessage(entry, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'wjp' && this.role === 'host') {
      entry.lastP2pHeartbeatWallMs = Date.now();
      const srvNow = this.getServerNowMs?.();
      const targetDc =
        entry.ctrlDc && entry.ctrlDc.readyState === 'open'
          ? entry.ctrlDc
          : entry.dc && entry.dc.readyState === 'open'
            ? entry.dc
            : null;
      if (!Number.isFinite(srvNow) || !targetDc) return;
      if (Number.isFinite(msg.rtt) && msg.rtt >= 0) {
        entry.p2pRttMs = Number(msg.rtt);
        this.onPeerStats?.();
      }
      try {
        targetDc.send(JSON.stringify({
          t: 'wjq',
          c: msg.c,
          r: srvNow,
          s: srvNow,
        }));
      } catch {
        // ignore transient DC write failure
      }
    } else if (msg.t === 'wjq' && this.role === 'listener') {
      this.lastControlRxWallMs = Date.now();
      this.onP2pClockPong?.({
        clientSendMs: msg.c,
        serverRecvMs: msg.r,
        serverSendMs: msg.s,
      });
    }
  }

  _emitListenerP2pState() {
    const active = this.isListenerP2pOpen();
    if (active !== this._lastListenerP2pActive) {
      this._lastListenerP2pActive = active;
      this._listenerP2pOpenedWallMs = active ? Date.now() : 0;
      if (!active) {
        this.binaryRxCount = 0;
      }
      this.onP2pStateChange?.(active);
    }
  }

  _closePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.closed = true;
    this.peers.delete(peerId);
    this._clearReorder(entry);
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    try {
      if (entry.ctrlDc) {
        entry.ctrlDc.onmessage = null;
        entry.ctrlDc.close();
      }
    } catch {
      // ignore
    }
    try {
      if (entry.fastDc) {
        entry.fastDc.onopen = null;
        entry.fastDc.onclose = null;
        entry.fastDc.onerror = null;
        entry.fastDc.onmessage = null;
        entry.fastDc.close();
      }
    } catch {
      // ignore
    }
    try {
      if (entry.dc) {
        entry.dc.onopen = null;
        entry.dc.onclose = null;
        entry.dc.onerror = null;
        entry.dc.onmessage = null;
        entry.dc.close();
      }
    } catch {
      // ignore
    }
    try {
      entry.pc.onicecandidate = null;
      entry.pc.ondatachannel = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.close();
    } catch {
      // ignore
    }
  }
}
