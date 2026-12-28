package com.wavejammobile

import android.content.Context
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Native WebRTC DataChannel peer manager (unordered/unreliable UDP) for direct
 * low-latency Host <-> Receiver online audio transport and P2P clock sync.
 * Offline Wi-Fi / Hotspot mode does not use this class.
 */
class WaveJamRtcManager(
  private val appContext: Context,
  private val sendSignal: (JSONObject) -> Unit,
  private val getServerNowMs: () -> Double,
  private val getListenerP2pRttMs: () -> Double?,
  private val onBinaryPacket: (ByteArray) -> Unit,
  private val onP2pClockPong: (clientSendMs: Double, serverRecvMs: Double, serverSendMs: Double) -> Unit,
  private val onListenerP2pStateChange: (Boolean) -> Unit,
  private val onHostPeerStatsChange: () -> Unit,
) {
  companion object {
    private const val CHANNEL_LABEL = "wavejam-audio"
    private const val FAST_CHANNEL_LABEL = "wavejam-audio-fast"
    private const val CTRL_CHANNEL_LABEL = "wavejam-ctrl"
    private const val MAX_DC_BUFFER_BYTES = 64L * 1024L
    private const val MAX_PCM_DC_BUFFER_BYTES = 32L * 1024L
    private const val RETRY_DELAY_MS = 6000L
    private const val MAX_RETRY_COUNT = 2
    private const val OOO_HOLD_MS = 10L

    @Volatile private var webrtcInitialized = false
    private val initLock = Any()
  }

  private class PeerEntry(
    val peerId: String,
    val pc: PeerConnection,
  ) {
    @Volatile var dc: DataChannel? = null
    @Volatile var dcOpen: Boolean = false
    @Volatile var fastDc: DataChannel? = null
    @Volatile var fastDcOpen: Boolean = false
    @Volatile var ctrlDc: DataChannel? = null
    @Volatile var ctrlDcOpen: Boolean = false
    @Volatile var remoteDescSet: Boolean = false
    val iceQueue = ArrayList<IceCandidate>(16)
    @Volatile var iceHealthy: Boolean = true
    @Volatile var p2pRttMs: Double? = null
    @Volatile var lastP2pHeartbeatWallMs: Long = 0L
    @Volatile var retryCount: Int = 0
    @Volatile var closed: Boolean = false
    var retryFuture: ScheduledFuture<*>? = null
    var reorderGen: Int = -1
    var reorderExpectedSeq: Long = -1L
    val reorderStash = HashMap<Long, ByteArray>(16)
    var reorderFuture: ScheduledFuture<*>? = null
    val dcLock = Any()
  }

  private val executor = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "WaveJamRtc").apply { isDaemon = true }
  }
  private var factory: PeerConnectionFactory? = null
  @Volatile private var factoryFailed = false

  @Volatile private var role: String? = null
  @Volatile private var myId: String? = null
  @Volatile private var sessionEnabled: Boolean = false
  @Volatile private var offlineLocalOnly: Boolean = false
  @Volatile private var lastListenerP2pActive: Boolean = false
  @Volatile var lastBinaryRxWallMs: Long = 0L
  @Volatile var lastControlRxWallMs: Long = 0L
  @Volatile var listenerP2pOpenedWallMs: Long = 0L
  @Volatile var binaryRxCount: Long = 0L

  private val peers = ConcurrentHashMap<String, PeerEntry>()

  private fun ensureFactory(): PeerConnectionFactory? {
    factory?.let { return it }
    if (factoryFailed) return null
    synchronized(initLock) {
      factory?.let { return it }
      if (factoryFailed) return null
      return try {
        if (!webrtcInitialized) {
          val initOpts = PeerConnectionFactory.InitializationOptions.builder(appContext)
            .setEnableInternalTracer(false)
            .createInitializationOptions()
          PeerConnectionFactory.initialize(initOpts)
          webrtcInitialized = true
        }
        val created = PeerConnectionFactory.builder()
          .createPeerConnectionFactory()
        factory = created
        created
      } catch (_: Throwable) {
        factoryFailed = true
        null
      }
    }
  }

  fun setSession(role: String?, myId: String?, enabled: Boolean, offlineLocalOnly: Boolean = false) {
    executor.execute {
      if (!enabled || role.isNullOrEmpty()) {
        closeAllInternal()
        this.role = role
        this.myId = myId
        this.sessionEnabled = false
        this.offlineLocalOnly = false
        return@execute
      }
      val changed = this.role != role || this.myId != myId || !this.sessionEnabled || this.offlineLocalOnly != offlineLocalOnly
      if (changed) {
        closeAllInternal()
      }
      this.role = role
      this.myId = myId
      this.sessionEnabled = true
      this.offlineLocalOnly = offlineLocalOnly
    }
  }

  fun syncHostPeers(listenerIds: List<String>) {
    executor.execute {
      if (role != "host" || !sessionEnabled) {
        closeAllInternal()
        return@execute
      }
      val targetSet = listenerIds.toSet()
      for (id in targetSet) {
        if (id.isNotEmpty() && id != myId && !peers.containsKey(id)) {
          createHostPeer(id)
        }
      }
      for (existingId in peers.keys.toList()) {
        if (!targetSet.contains(existingId)) {
          closePeerInternal(existingId)
        }
      }
    }
  }

  fun handleSignal(type: String, msg: JSONObject) {
    val fromId = msg.optString("fromId", "")
    if (fromId.isEmpty()) return
    val sdp = msg.optString("sdp", "")
    val candObj = msg.optJSONObject("candidate")

    executor.execute {
      if (!sessionEnabled) return@execute
      when (type) {
        "rtc:offer" -> {
          if (role != "listener" || sdp.isEmpty()) return@execute
          handleOfferInternal(fromId, sdp)
        }
        "rtc:answer" -> {
          if (role != "host" || sdp.isEmpty()) return@execute
          handleAnswerInternal(fromId, sdp)
        }
        "rtc:ice" -> {
          if (candObj == null) return@execute
          val candStr = candObj.optString("candidate", "")
          if (candStr.isEmpty()) return@execute
          val sdpMid = candObj.optString("sdpMid", "")
          val sdpMLineIndex = candObj.optInt("sdpMLineIndex", 0)
          handleIceInternal(fromId, IceCandidate(sdpMid, sdpMLineIndex, candStr))
        }
      }
    }
  }

  fun broadcastBinary(bytes: ByteArray): Int {
    val codecId = if (bytes.size >= 5) (bytes[4].toInt() and 0xff) else 0
    val isPcm16 = codecId == 1
    // Route lossless PCM16 over fastDc (maxRetransmits=0); keep ADPCM over partial-retransmit dc for WAN reliability
    val preferFast = isPcm16
    val maxBufferBytes = if (isPcm16) MAX_PCM_DC_BUFFER_BYTES else MAX_DC_BUFFER_BYTES
    var sent = 0
    for (entry in peers.values) {
      val hasAnyAudioDc = entry.dcOpen || entry.fastDcOpen
      if (!hasAnyAudioDc || entry.closed) continue
      synchronized(entry.dcLock) {
        if (entry.closed) return@synchronized
        val targetDc = when {
          preferFast && entry.fastDcOpen && entry.fastDc != null -> entry.fastDc
          entry.dcOpen && entry.dc != null -> entry.dc
          entry.fastDcOpen && entry.fastDc != null -> entry.fastDc
          else -> null
        } ?: return@synchronized
        try {
          if (targetDc.state() != DataChannel.State.OPEN) return@synchronized
          if (targetDc.bufferedAmount() > maxBufferBytes) return@synchronized
          if (targetDc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), true))) {
            sent++
          }
        } catch (_: Throwable) {
        }
      }
    }
    return sent
  }

  fun sendBinaryToPeer(peerId: String, bytes: ByteArray): Boolean {
    val entry = peers[peerId] ?: return false
    if (entry.closed || (!entry.dcOpen && !entry.fastDcOpen)) return false
    val codecId = if (bytes.size >= 5) (bytes[4].toInt() and 0xff) else 0
    val isPcm16 = codecId == 1
    val preferFast = isPcm16
    val maxBufferBytes = if (isPcm16) MAX_PCM_DC_BUFFER_BYTES else MAX_DC_BUFFER_BYTES
    synchronized(entry.dcLock) {
      if (entry.closed) return false
      val targetDc = when {
        preferFast && entry.fastDcOpen && entry.fastDc != null -> entry.fastDc
        entry.fastDcOpen && entry.fastDc != null && offlineLocalOnly -> entry.fastDc
        entry.dcOpen && entry.dc != null -> entry.dc
        entry.fastDcOpen && entry.fastDc != null -> entry.fastDc
        else -> null
      } ?: return false
      return try {
        if (targetDc.state() != DataChannel.State.OPEN) false
        else if (targetDc.bufferedAmount() > maxBufferBytes) false
        else targetDc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), true))
      } catch (_: Throwable) {
        false
      }
    }
  }

  fun sendClockPing(clientSendMs: Double): Boolean {
    if (role != "listener" || !sessionEnabled) return false
    val json = JSONObject().apply {
      put("t", "wjp")
      put("c", clientSendMs)
      val rtt = getListenerP2pRttMs()
      if (rtt != null && rtt.isFinite() && rtt >= 0.0) {
        put("rtt", rtt)
      }
    }.toString()
    val payload = json.toByteArray(Charsets.UTF_8)
    for (entry in peers.values) {
      if (entry.closed) continue
      synchronized(entry.dcLock) {
        val activeCtrl = entry.ctrlDc?.takeIf { entry.ctrlDcOpen && it.state() == DataChannel.State.OPEN }
        val activeDc = activeCtrl ?: entry.dc?.takeIf { entry.dcOpen && it.state() == DataChannel.State.OPEN } ?: return@synchronized
        return try {
          activeDc.send(DataChannel.Buffer(ByteBuffer.wrap(payload), false))
        } catch (_: Throwable) {
          false
        }
      }
    }
    return false
  }

  fun needsWsFallback(listenerIds: List<String>): Boolean {
    if (factoryFailed || role != "host" || !sessionEnabled) return true
    val now = System.currentTimeMillis()
    for (id in listenerIds) {
      val entry = peers[id] ?: return true
      val hasAudioDc = (entry.dcOpen && entry.dc != null) || (entry.fastDcOpen && entry.fastDc != null)
      val heartbeatOk = offlineLocalOnly || (entry.lastP2pHeartbeatWallMs > 0L && (now - entry.lastP2pHeartbeatWallMs) <= 3500L)
      if (entry.closed || !hasAudioDc || !entry.iceHealthy || !heartbeatOk) return true
    }
    return false
  }

  fun hasRecentBinaryRx(windowMs: Long = 1400L): Boolean {
    val ts = lastBinaryRxWallMs
    return ts > 0L && (System.currentTimeMillis() - ts) <= windowMs
  }

  fun isListenerP2pHealthy(idleMs: Long = 1400L): Boolean {
    if (!isListenerP2pOpen()) return false
    val now = System.currentTimeMillis()
    if (listenerP2pOpenedWallMs > 0L && (now - listenerP2pOpenedWallMs) < 1500L) return true
    return (lastBinaryRxWallMs > 0L && (now - lastBinaryRxWallMs) <= idleMs) ||
      (lastControlRxWallMs > 0L && (now - lastControlRxWallMs) <= 3500L)
  }

  fun hasAnyOpenAudioDc(listenerIds: List<String>): Boolean {
    if (factoryFailed || role != "host" || !sessionEnabled) return false
    for (id in listenerIds) {
      val entry = peers[id] ?: continue
      if (!entry.closed && entry.iceHealthy && ((entry.dcOpen && entry.dc != null) || (entry.fastDcOpen && entry.fastDc != null))) {
        return true
      }
    }
    return false
  }

  fun isListenerP2pOpen(): Boolean {
    if (role != "listener" || !sessionEnabled) return false
    for (entry in peers.values) {
      val hasAudioDc = (entry.dcOpen && entry.dc != null) || (entry.fastDcOpen && entry.fastDc != null)
      if (!entry.closed && hasAudioDc && entry.iceHealthy) {
        return true
      }
    }
    return false
  }

  fun getBestHostP2pRttMs(listenerIds: List<String>): Double? {
    if (role != "host" || !sessionEnabled || listenerIds.isEmpty()) return null
    var minRtt = Double.POSITIVE_INFINITY
    for (id in listenerIds) {
      val entry = peers[id] ?: return null
      val hasAudioDc = (entry.dcOpen && entry.dc != null) || (entry.fastDcOpen && entry.fastDc != null)
      if (entry.closed || !hasAudioDc || !entry.iceHealthy) return null
      val rtt = entry.p2pRttMs
      if (rtt != null && rtt.isFinite() && rtt >= 0.0 && rtt < minRtt) {
        minRtt = rtt
      }
    }
    return if (minRtt.isFinite()) minRtt else null
  }

  fun closeAll() {
    executor.execute {
      closeAllInternal()
    }
  }

  private fun closeAllInternal() {
    for (id in peers.keys.toList()) {
      closePeerInternal(id)
    }
    emitListenerP2pStateIfChanged()
  }

  private fun closePeerInternal(peerId: String) {
    val entry = peers.remove(peerId) ?: return
    entry.closed = true
    entry.dcOpen = false
    entry.fastDcOpen = false
    entry.ctrlDcOpen = false
    try { entry.retryFuture?.cancel(false) } catch (_: Throwable) {}
    entry.retryFuture = null
    try { entry.reorderFuture?.cancel(false) } catch (_: Throwable) {}
    entry.reorderFuture = null
    entry.reorderStash.clear()
    synchronized(entry.dcLock) {
      val dc = entry.dc
      entry.dc = null
      if (dc != null) {
        try { dc.unregisterObserver() } catch (_: Throwable) {}
        try { dc.close() } catch (_: Throwable) {}
        try { dc.dispose() } catch (_: Throwable) {}
      }
      val fdc = entry.fastDc
      entry.fastDc = null
      if (fdc != null) {
        try { fdc.unregisterObserver() } catch (_: Throwable) {}
        try { fdc.close() } catch (_: Throwable) {}
        try { fdc.dispose() } catch (_: Throwable) {}
      }
      val cdc = entry.ctrlDc
      entry.ctrlDc = null
      if (cdc != null) {
        try { cdc.unregisterObserver() } catch (_: Throwable) {}
        try { cdc.close() } catch (_: Throwable) {}
        try { cdc.dispose() } catch (_: Throwable) {}
      }
    }
    try {
      entry.pc.close()
      entry.pc.dispose()
    } catch (_: Throwable) {}
  }

  private fun rtcConfig(): PeerConnection.RTCConfiguration {
    val iceServers = if (offlineLocalOnly) {
      emptyList()
    } else {
      listOf(
        PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
        PeerConnection.IceServer.builder("stun:stun1.l.google.com:19302").createIceServer(),
        PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer(),
      )
    }
    return PeerConnection.RTCConfiguration(iceServers).apply {
      sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
    }
  }

  private fun createHostPeer(peerId: String, retryAttempt: Int = 0) {
    val f = ensureFactory() ?: return
    var entryRef: PeerEntry? = null
    val observer = buildPeerObserver(peerId) { entryRef }
    val pc = f.createPeerConnection(rtcConfig(), observer) ?: return
    val entry = PeerEntry(peerId, pc).apply {
      retryCount = retryAttempt
    }
    entryRef = entry
    peers[peerId] = entry

    val dcInit = DataChannel.Init().apply {
      ordered = false
      maxRetransmits = 1
    }
    val dc = pc.createDataChannel(CHANNEL_LABEL, dcInit)
    if (dc != null) {
      attachDataChannel(entry, dc, isFast = false)
    }
    val fastInit = DataChannel.Init().apply {
      ordered = false
      maxRetransmits = 0
    }
    val fastDc = pc.createDataChannel(FAST_CHANNEL_LABEL, fastInit)
    if (fastDc != null) {
      attachDataChannel(entry, fastDc, isFast = true)
    }
    val ctrlInit = DataChannel.Init().apply {
      ordered = false
      maxRetransmits = 0
    }
    val ctrlDc = pc.createDataChannel(CTRL_CHANNEL_LABEL, ctrlInit)
    if (ctrlDc != null) {
      attachCtrlDataChannel(entry, ctrlDc)
    }

    pc.createOffer(object : SdpObserver {
      override fun onCreateSuccess(desc: SessionDescription?) {
        if (desc == null || entry.closed) return
        executor.execute {
          if (entry.closed) return@execute
          pc.setLocalDescription(object : SdpObserver {
            override fun onCreateSuccess(d: SessionDescription?) {}
            override fun onSetSuccess() {
              if (entry.closed) return
              val localSdp = pc.localDescription?.description ?: desc.description
              sendSignal(JSONObject().apply {
                put("type", "rtc:offer")
                put("toId", peerId)
                put("sdp", localSdp)
              })
            }
            override fun onCreateFailure(err: String?) {}
            override fun onSetFailure(err: String?) {
              scheduleHostRetry(peerId, entry)
            }
          }, desc)
        }
      }
      override fun onSetSuccess() {}
      override fun onCreateFailure(err: String?) {
        scheduleHostRetry(peerId, entry)
      }
      override fun onSetFailure(err: String?) {}
    }, MediaConstraints())
  }

  private fun scheduleHostRetry(peerId: String, entry: PeerEntry) {
    if (entry.closed || entry.retryFuture != null) return
    val nextAttempt = entry.retryCount + 1
    if (nextAttempt > MAX_RETRY_COUNT) return
    entry.retryFuture = executor.schedule({
      entry.retryFuture = null
      if (peers[peerId] !== entry || entry.closed) return@schedule
      closePeerInternal(peerId)
      if (role == "host" && sessionEnabled) {
        createHostPeer(peerId, nextAttempt)
      }
    }, RETRY_DELAY_MS, TimeUnit.MILLISECONDS)
  }

  private fun handleOfferInternal(peerId: String, sdp: String) {
    val f = ensureFactory() ?: return
    for (existingId in peers.keys.toList()) {
      closePeerInternal(existingId)
    }

    var entryRef: PeerEntry? = null
    val observer = buildPeerObserver(peerId) { entryRef }
    val pc = f.createPeerConnection(rtcConfig(), observer) ?: return
    val entry = PeerEntry(peerId, pc)
    entryRef = entry
    peers[peerId] = entry

    val offerDesc = SessionDescription(SessionDescription.Type.OFFER, sdp)
    pc.setRemoteDescription(object : SdpObserver {
      override fun onCreateSuccess(d: SessionDescription?) {}
      override fun onSetSuccess() {
        executor.execute {
          if (entry.closed) return@execute
          entry.remoteDescSet = true
          drainIceQueue(entry)
          pc.createAnswer(object : SdpObserver {
            override fun onCreateSuccess(ans: SessionDescription?) {
              if (ans == null || entry.closed) return
              executor.execute {
                if (entry.closed) return@execute
                pc.setLocalDescription(object : SdpObserver {
                  override fun onCreateSuccess(d: SessionDescription?) {}
                  override fun onSetSuccess() {
                    if (entry.closed) return
                    val localSdp = pc.localDescription?.description ?: ans.description
                    sendSignal(JSONObject().apply {
                      put("type", "rtc:answer")
                      put("toId", peerId)
                      put("sdp", localSdp)
                    })
                  }
                  override fun onCreateFailure(err: String?) {}
                  override fun onSetFailure(err: String?) {}
                }, ans)
              }
            }
            override fun onSetSuccess() {}
            override fun onCreateFailure(err: String?) {}
            override fun onSetFailure(err: String?) {}
          }, MediaConstraints())
        }
      }
      override fun onCreateFailure(err: String?) {}
      override fun onSetFailure(err: String?) {
        executor.execute {
          closePeerInternal(peerId)
          emitListenerP2pStateIfChanged()
        }
      }
    }, offerDesc)
  }

  private fun handleAnswerInternal(peerId: String, sdp: String) {
    val entry = peers[peerId] ?: return
    if (entry.closed) return
    val ansDesc = SessionDescription(SessionDescription.Type.ANSWER, sdp)
    entry.pc.setRemoteDescription(object : SdpObserver {
      override fun onCreateSuccess(d: SessionDescription?) {}
      override fun onSetSuccess() {
        executor.execute {
          if (entry.closed) return@execute
          entry.remoteDescSet = true
          drainIceQueue(entry)
        }
      }
      override fun onCreateFailure(err: String?) {}
      override fun onSetFailure(err: String?) {
        scheduleHostRetry(peerId, entry)
      }
    }, ansDesc)
  }

  private fun handleIceInternal(peerId: String, cand: IceCandidate) {
    val entry = peers[peerId] ?: return
    if (entry.closed) return
    if (!entry.remoteDescSet) {
      if (entry.iceQueue.size < 32) {
        entry.iceQueue.add(cand)
      }
      return
    }
    try {
      entry.pc.addIceCandidate(cand)
    } catch (_: Throwable) {
    }
  }

  private fun drainIceQueue(entry: PeerEntry) {
    while (entry.iceQueue.isNotEmpty() && !entry.closed) {
      val cand = entry.iceQueue.removeAt(0)
      try {
        entry.pc.addIceCandidate(cand)
      } catch (_: Throwable) {
      }
    }
  }

  private fun buildPeerObserver(peerId: String, entryProvider: () -> PeerEntry?): PeerConnection.Observer {
    return object : PeerConnection.Observer {
      override fun onSignalingChange(newState: PeerConnection.SignalingState?) {}

      override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState?) {
        val entry = entryProvider() ?: return
        if (entry.closed) return
        val healthy =
          newState != PeerConnection.IceConnectionState.DISCONNECTED &&
          newState != PeerConnection.IceConnectionState.FAILED &&
          newState != PeerConnection.IceConnectionState.CLOSED
        executor.execute {
          if (entry.closed) return@execute
          val changed = entry.iceHealthy != healthy
          entry.iceHealthy = healthy
          if (role == "host") {
            if (changed) onHostPeerStatsChange()
            if (newState == PeerConnection.IceConnectionState.FAILED) {
              scheduleHostRetry(peerId, entry)
            }
          } else if (role == "listener") {
            if (!healthy && (newState == PeerConnection.IceConnectionState.FAILED || newState == PeerConnection.IceConnectionState.CLOSED)) {
              entry.dcOpen = false
              entry.fastDcOpen = false
            }
            emitListenerP2pStateIfChanged()
          }
        }
      }

      override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
        val entry = entryProvider() ?: return
        if (entry.closed) return
        val healthy =
          newState != PeerConnection.PeerConnectionState.DISCONNECTED &&
          newState != PeerConnection.PeerConnectionState.FAILED &&
          newState != PeerConnection.PeerConnectionState.CLOSED
        executor.execute {
          if (entry.closed) return@execute
          val changed = entry.iceHealthy != healthy
          entry.iceHealthy = healthy
          if (role == "host") {
            if (changed) onHostPeerStatsChange()
            if (newState == PeerConnection.PeerConnectionState.FAILED) {
              scheduleHostRetry(peerId, entry)
            }
          } else if (role == "listener") {
            if (!healthy && (newState == PeerConnection.PeerConnectionState.FAILED || newState == PeerConnection.PeerConnectionState.CLOSED)) {
              entry.dcOpen = false
              entry.fastDcOpen = false
            }
            emitListenerP2pStateIfChanged()
          }
        }
      }

      override fun onIceConnectionReceivingChange(receiving: Boolean) {}
      override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState?) {}

      override fun onIceCandidate(candidate: IceCandidate?) {
        val entry = entryProvider() ?: return
        if (entry.closed || candidate == null) return
        sendSignal(JSONObject().apply {
          put("type", "rtc:ice")
          put("toId", peerId)
          put("candidate", JSONObject().apply {
            put("candidate", candidate.sdp)
            put("sdpMid", candidate.sdpMid ?: "")
            put("sdpMLineIndex", candidate.sdpMLineIndex)
          })
        })
      }

      override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
      override fun onAddStream(stream: MediaStream?) {}
      override fun onRemoveStream(stream: MediaStream?) {}

      override fun onDataChannel(dc: DataChannel?) {
        val entry = entryProvider() ?: return
        if (entry.closed || dc == null) return
        val label = dc.label()
        if (label != CHANNEL_LABEL && label != FAST_CHANNEL_LABEL && label != CTRL_CHANNEL_LABEL) return
        executor.execute {
          if (!entry.closed) {
            when (label) {
              CTRL_CHANNEL_LABEL -> attachCtrlDataChannel(entry, dc)
              FAST_CHANNEL_LABEL -> attachDataChannel(entry, dc, isFast = true)
              else -> attachDataChannel(entry, dc, isFast = false)
            }
          }
        }
      }

      override fun onRenegotiationNeeded() {}
      override fun onAddTrack(receiver: RtpReceiver?, mediaStreams: Array<out MediaStream>?) {}
    }
  }

  private fun attachDataChannel(entry: PeerEntry, dc: DataChannel, isFast: Boolean = false) {
    val openInit = dc.state() == DataChannel.State.OPEN
    if (isFast) {
      entry.fastDc = dc
      entry.fastDcOpen = openInit
    } else {
      entry.dc = dc
      entry.dcOpen = openInit
    }
    dc.registerObserver(object : DataChannel.Observer {
      override fun onBufferedAmountChange(previousAmount: Long) {}

      override fun onStateChange() {
        val state = try { dc.state() } catch (_: Throwable) { DataChannel.State.CLOSED }
        val openNow = !entry.closed && state == DataChannel.State.OPEN
        if (isFast) {
          entry.fastDcOpen = openNow
        } else {
          entry.dcOpen = openNow
        }
        executor.execute {
          if (role == "listener") {
            emitListenerP2pStateIfChanged()
          } else if (role == "host") {
            onHostPeerStatsChange()
          }
        }
      }

      override fun onMessage(buffer: DataChannel.Buffer?) {
        if (entry.closed || buffer == null) return
        val bb = buffer.data
        val bytes = ByteArray(bb.remaining())
        bb.get(bytes)
        if (buffer.binary) {
          if (role != "host") {
            lastBinaryRxWallMs = System.currentTimeMillis()
            binaryRxCount++
            handleIncomingBinaryPacket(entry, bytes, isFast)
          }
        } else {
          handleControlPayload(entry, String(bytes, Charsets.UTF_8))
        }
      }
    })
    if (role == "listener" && openInit) {
      emitListenerP2pStateIfChanged()
    }
  }

  private fun handleControlPayload(entry: PeerEntry, raw: String) {
    val msg = try {
      JSONObject(raw)
    } catch (_: Exception) {
      return
    }
    when (msg.optString("t", "")) {
      "wjp" -> {
        if (role != "host" || entry.closed) return
        val c = msg.optDouble("c", Double.NaN)
        if (!c.isFinite()) return
        entry.lastP2pHeartbeatWallMs = System.currentTimeMillis()
        if (msg.has("rtt") && !msg.isNull("rtt")) {
          val reported = msg.optDouble("rtt", -1.0)
          if (reported.isFinite() && reported >= 0.0) {
            entry.p2pRttMs = reported
            onHostPeerStatsChange()
          }
        }
        val srvNow = getServerNowMs()
        if (!srvNow.isFinite()) return
        val reply = JSONObject().apply {
          put("t", "wjq")
          put("c", c)
          put("r", srvNow)
          put("s", srvNow)
        }.toString().toByteArray(Charsets.UTF_8)
        val dc = entry.ctrlDc?.takeIf { entry.ctrlDcOpen && it.state() == DataChannel.State.OPEN } ?: entry.dc ?: return
        if ((dc === entry.ctrlDc || entry.dcOpen) && dc.state() == DataChannel.State.OPEN) {
          try {
            dc.send(DataChannel.Buffer(ByteBuffer.wrap(reply), false))
          } catch (_: Throwable) {
          }
        }
      }
      "wjq" -> {
        if (role != "listener") return
        val c = msg.optDouble("c", Double.NaN)
        val r = msg.optDouble("r", Double.NaN)
        val s = msg.optDouble("s", Double.NaN)
        if (c.isFinite() && r.isFinite() && s.isFinite()) {
          lastControlRxWallMs = System.currentTimeMillis()
          onP2pClockPong(c, r, s)
        }
      }
    }
  }

  private fun attachCtrlDataChannel(entry: PeerEntry, dc: DataChannel) {
    entry.ctrlDc = dc
    entry.ctrlDcOpen = dc.state() == DataChannel.State.OPEN
    dc.registerObserver(object : DataChannel.Observer {
      override fun onBufferedAmountChange(previousAmount: Long) {}

      override fun onStateChange() {
        val state = try { dc.state() } catch (_: Throwable) { DataChannel.State.CLOSED }
        entry.ctrlDcOpen = !entry.closed && state == DataChannel.State.OPEN
      }

      override fun onMessage(buffer: DataChannel.Buffer?) {
        if (entry.closed || buffer == null || buffer.binary) return
        val bb = buffer.data
        val bytes = ByteArray(bb.remaining())
        bb.get(bytes)
        handleControlPayload(entry, String(bytes, Charsets.UTF_8))
      }
    })
  }

  private fun handleIncomingBinaryPacket(entry: PeerEntry, bytes: ByteArray, isFast: Boolean) {
    if (bytes.size < JamProtocol.HEADER_BYTES) return
    val buf = ByteBuffer.wrap(bytes, 0, 12).order(java.nio.ByteOrder.LITTLE_ENDIAN)
    if (buf.getInt(0) != JamProtocol.MAGIC_JAM1) {
      onBinaryPacket(bytes)
      return
    }
    val codecId = bytes[4].toInt() and 0xff
    val gen = buf.getShort(6).toInt() and 0xffff
    val seq = buf.getInt(8).toLong() and 0xffffffffL

    synchronized(entry.dcLock) {
      if (entry.closed) return
      if (entry.reorderGen != gen || (entry.reorderExpectedSeq >= 0L && seq + 12L < entry.reorderExpectedSeq)) {
        clearReorderLocked(entry)
        entry.reorderGen = gen
        entry.reorderExpectedSeq = seq + 1L
        onBinaryPacket(bytes)
        return
      }
      if (isFast || codecId == JamProtocol.CODEC_PCM16) {
        clearReorderLocked(entry)
        if (seq >= entry.reorderExpectedSeq) {
          entry.reorderExpectedSeq = seq + 1L
          onBinaryPacket(bytes)
        }
        return
      }
      if (entry.reorderExpectedSeq < 0L || seq == entry.reorderExpectedSeq) {
        entry.reorderExpectedSeq = seq + 1L
        onBinaryPacket(bytes)
        while (true) {
          val nextBytes = entry.reorderStash.remove(entry.reorderExpectedSeq) ?: break
          entry.reorderExpectedSeq++
          onBinaryPacket(nextBytes)
        }
        if (entry.reorderStash.isEmpty()) {
          try { entry.reorderFuture?.cancel(false) } catch (_: Throwable) {}
          entry.reorderFuture = null
        }
        return
      }
      if (seq < entry.reorderExpectedSeq) return
      if (seq - entry.reorderExpectedSeq <= 8L) {
        entry.reorderStash[seq] = bytes
        if (entry.reorderFuture == null) {
          entry.reorderFuture = executor.schedule({
            flushReorder(entry)
          }, OOO_HOLD_MS, TimeUnit.MILLISECONDS)
        }
        return
      }
    }
    flushReorder(entry)
    synchronized(entry.dcLock) {
      entry.reorderExpectedSeq = seq + 1L
    }
    onBinaryPacket(bytes)
  }

  private fun flushReorder(entry: PeerEntry) {
    synchronized(entry.dcLock) {
      entry.reorderFuture = null
      if (entry.closed || entry.reorderStash.isEmpty()) return
      val keys = entry.reorderStash.keys.sorted()
      for (k in keys) {
        val bytes = entry.reorderStash.remove(k) ?: continue
        if (k >= entry.reorderExpectedSeq) {
          entry.reorderExpectedSeq = k + 1L
        }
        if (!entry.closed) onBinaryPacket(bytes)
      }
    }
  }

  private fun clearReorderLocked(entry: PeerEntry) {
    try { entry.reorderFuture?.cancel(false) } catch (_: Throwable) {}
    entry.reorderFuture = null
    entry.reorderStash.clear()
  }

  private fun emitListenerP2pStateIfChanged() {
    val active = isListenerP2pOpen()
    if (active != lastListenerP2pActive) {
      lastListenerP2pActive = active
      listenerP2pOpenedWallMs = if (active) System.currentTimeMillis() else 0L
      if (!active) {
        binaryRxCount = 0L
      }
      onListenerP2pStateChange(active)
    }
  }
}
