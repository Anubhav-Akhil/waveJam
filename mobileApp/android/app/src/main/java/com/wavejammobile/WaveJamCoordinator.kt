package com.wavejammobile

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Base64
import okhttp3.Dns
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.SocketFactory
import kotlin.math.roundToInt

/**
 * Native WebSocket, clock-sync, audio capture, and audio playout coordinator shared between
 * WaveJamModule (React Native UI) and WaveJamCaptureService (foreground service).
 */
class WaveJamCoordinator(
  private val appContext: Context,
  private val emitEvent: (String, Map<String, Any?>) -> Unit,
) {
  companion object {
    @Volatile var shared: WaveJamCoordinator? = null
  }

  private val onlineRouteCache = ConcurrentHashMap<String, Pair<InetAddress, Long>>()

  private val onlineFastDns = object : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
      val resolved = Dns.SYSTEM.lookup(hostname)
      if (resolved.size <= 1) return resolved

      val now = System.currentTimeMillis()
      val cached = onlineRouteCache[hostname]
      if (cached != null && now - cached.second < 90_000L && resolved.contains(cached.first)) {
        return listOf(cached.first) + resolved.filter { it != cached.first }
      }

      val v4 = resolved.filterIsInstance<Inet4Address>()
      val v6 = resolved.filter { it !is Inet4Address }
      val candidates = if (v4.isNotEmpty()) v4.take(4) else v6.take(4)

      val winnerRef = AtomicReference<InetAddress?>(null)
      val latch = CountDownLatch(candidates.size)
      val sockets = ArrayList<Socket>(candidates.size)
      for (addr in candidates) {
        val sock = Socket()
        sockets.add(sock)
        val t = Thread({
          try {
            sock.connect(InetSocketAddress(addr, 443), 450)
            if (winnerRef.compareAndSet(null, addr)) {
              onlineRouteCache[hostname] = addr to System.currentTimeMillis()
            }
          } catch (_: Exception) {
          } finally {
            try { sock.close() } catch (_: Exception) {}
            latch.countDown()
          }
        }, "WaveJamRouteProbe")
        t.isDaemon = true
        t.start()
      }
      val waitDeadline = System.currentTimeMillis() + 500L
      while (winnerRef.get() == null && latch.count > 0 && System.currentTimeMillis() < waitDeadline) {
        try {
          latch.await(30L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
          break
        }
      }
      for (s in sockets) {
        try { s.close() } catch (_: Exception) {}
      }

      val winner = winnerRef.get() ?: v4.firstOrNull()
      return if (winner != null) {
        listOf(winner) + resolved.filter { it != winner }
      } else {
        resolved
      }
    }
  }

  private fun createLowLatencySocketFactory(base: SocketFactory = SocketFactory.getDefault()): SocketFactory {
    return object : SocketFactory() {
      private fun tune(s: Socket): Socket {
        try { s.tcpNoDelay = true } catch (_: Exception) {}
        try { s.trafficClass = 0x10 } catch (_: Exception) {}
        return s
      }
      override fun createSocket(): Socket = tune(base.createSocket())
      override fun createSocket(host: String, port: Int): Socket = tune(base.createSocket(host, port))
      override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
        tune(base.createSocket(host, port, localHost, localPort))
      override fun createSocket(host: InetAddress, port: Int): Socket = tune(base.createSocket(host, port))
      override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
        tune(base.createSocket(address, port, localAddress, localPort))
    }
  }

  private val onlineLowLatencyInterceptor = Interceptor { chain ->
    try {
      chain.connection()?.socket()?.let { s ->
        try { s.tcpNoDelay = true } catch (_: Exception) {}
        try { s.trafficClass = 0x10 } catch (_: Exception) {}
      }
    } catch (_: Exception) {
    }
    // Strip permessage-deflate so Cloudflare Workers & OkHttp avoid compression buffering on pings and audio
    val req = chain.request().newBuilder()
      .removeHeader("Sec-WebSocket-Extensions")
      .build()
    chain.proceed(req)
  }

  private val client = OkHttpClient.Builder()
    .pingInterval(15, TimeUnit.SECONDS)
    .connectTimeout(12, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .build()

  private val onlineClient: OkHttpClient by lazy {
    client.newBuilder()
      .dns(onlineFastDns)
      .socketFactory(createLowLatencySocketFactory())
      .addNetworkInterceptor(onlineLowLatencyInterceptor)
      .build()
  }

  private val handler = Handler(Looper.getMainLooper())
  private val connectionGen = AtomicInteger(0)
  private val generationGen = AtomicInteger(((System.currentTimeMillis() and 0x7fffL).toInt()).coerceAtLeast(1))
  private val generationDirty = AtomicBoolean(false)

  private var ws: WebSocket? = null
  private var currentServerUrl: String = ""
  private var shouldReconnect = false
  private var backoffMs = 1600L

  @Volatile var clientId: String? = null
  @Volatile var role: String? = null
  @Volatile var roomCode: String? = null
  @Volatile var roomTitle: String? = null
  @Volatile var hostToken: String? = null
  @Volatile var isCapturing: Boolean = false
  @Volatile var captureSourceType: String = "none"
  @Volatile var captureNowPlaying: String = ""
  @Volatile var captureArtworkData: String = ""
  @Volatile var captureArtworkBitmap: Bitmap? = null
  @Volatile var remoteNowPlaying: String = ""
  @Volatile var remoteArtworkData: String = ""
  @Volatile var remoteArtworkBitmap: Bitmap? = null
  @Volatile var remoteSourceType: String = "system"
  @Volatile var roomMemberCount: Int = 1
  @Volatile var captureMuted: Boolean = false
  @Volatile var filePausedState: Boolean = false
  @Volatile private var floatingOverlayEnabled: Boolean = false
  @Volatile private var overlayDarkTheme: Boolean = false
  @Volatile private var overlayDismissedThisBg: Boolean = false
  @Volatile private var hostOverlayStyle: String = WaveJamFloatingOverlay.STYLE_SMOKED_GLASS
  @Volatile private var receiverOverlayStyle: String = WaveJamReceiverIsland.STYLE_ISLAND
  @Volatile private var islandCalibPreset: String = WaveJamReceiverIsland.CALIB_AUTO
  @Volatile private var islandCalibOffsetXdp: Float = 0f
  @Volatile private var islandCalibOffsetYdp: Float = 0f
  @Volatile private var islandCalibWidthDp: Float = 0f
  @Volatile private var demoOverlayRole: String? = null
  @Volatile private var demoHostVolPct: Int = 100
  @Volatile private var demoHostPlaying: Boolean = true
  @Volatile private var demoRecvVolPct: Int = 100
  @Volatile private var demoRecvMuted: Boolean = false
  @Volatile private var demoRecvPlaying: Boolean = true
  @Volatile private var lastConfigGeneration: Int = -1
  private val overlayPrefs by lazy {
    appContext.getSharedPreferences("wavejam_prefs", Context.MODE_PRIVATE)
  }
  @Volatile var externalMediaSnapshot: WaveJamNotificationListenerService.MediaSnapshot? = null
  private val floatingOverlay by lazy { WaveJamFloatingOverlay(appContext) }
  private val receiverIsland by lazy { WaveJamReceiverIsland(appContext) }
  private val hostWaveBars4 = FloatArray(4)
  private val artDecodeExecutor = Executors.newSingleThreadExecutor()
  val partyController: WaveJamPartyController by lazy {
    WaveJamPartyController(appContext) { intensity, isDrop, torchFired, hapticFired ->
      if (isUiForeground) {
        handler.post {
          if (!isUiForeground) return@post
          emitEvent("wj:party-beat", mapOf(
            "intensity" to intensity,
            "isDrop" to isDrop,
            "torchFired" to torchFired,
            "hapticFired" to hapticFired,
          ))
        }
      }
    }
  }
  @Volatile var inputGain: Float = 0.5f
  @Volatile var selectedCodec: String = "adpcm"
  @Volatile var effectiveCodec: String = "adpcm"
  @Volatile var remoteStreamCodec: String = "adpcm"
  @Volatile var autoAdaptMode: Boolean = false
  @Volatile var isOnlineMode: Boolean = true
  @Volatile var currentGeneration: Int = 1
  @Volatile var targetLatencyMs: Int = 480
  @Volatile var roomAutoSync: Boolean = true
  @Volatile var hostFileMonitor: Boolean = true
  @Volatile var isUiForeground: Boolean = true

  val localServer = WaveJamLocalServer(appContext) { running, port, ips, error ->
    emitEvent("wj:offline-server", mapOf(
      "running" to running,
      "port" to port,
      "ips" to ips.map { mapOf("name" to (it["name"] ?: ""), "address" to (it["address"] ?: "")) },
      "error" to error,
    ))
  }

  val nsdBrowser = WaveJamNsdBrowser(appContext) { list ->
    emitEvent("wj:offline-nearby", mapOf("rooms" to list))
  }

  private var lastPoorNetworkAt = 0L
  private var lastAdaptAt = 0L
  private var lastRttEmitAt = 0L
  private var roomWifiLock: WifiManager.WifiLock? = null
  private var roomWakeLock: PowerManager.WakeLock? = null
  private val udpTxExecutor = Executors.newSingleThreadExecutor()
  private var udpSocket: DatagramSocket? = null
  private var udpRxThread: Thread? = null
  @Volatile private var udpDestAddr: InetAddress? = null
  @Volatile private var remoteUdpPort: Int = 0
  @Volatile private var udpVerified: Boolean = false
  @Volatile private var lastUdpRxWallMs: Long = 0L
  @Volatile private var remoteStreamActive: Boolean = false
  @Volatile private var p2pActive: Boolean = false
  @Volatile private var p2pSuppressedUntilWallMs: Long = 0L
  @Volatile private var onlineListenerIds: List<String> = emptyList()
  @Volatile private var onlineWsFallbackListenerIds: Set<String> = emptySet()
  @Volatile private var p2pHandoffUntilWallMs: Long = 0L
  @Volatile private var onlineWsRelayActive: Boolean = false
  @Volatile private var wsCongestedStreak: Int = 0

  private fun maxOnlineP2pPeers(): Int {
    val activeCodec = if (role == "host") effectiveCodec else remoteStreamCodec
    return if (activeCodec == "pcm16") 2 else 4
  }

  fun shouldCoalesceOnlineWs(): Boolean = isOnlineMode && onlineWsRelayActive

  fun isWsOnlyOnline(): Boolean {
    if (!isOnlineMode || role != "host" || !onlineWsRelayActive) return false
    if (System.currentTimeMillis() < p2pHandoffUntilWallMs) return false
    if (onlineListenerIds.size > maxOnlineP2pPeers()) return true
    return !::rtcManager.isInitialized || !rtcManager.hasAnyOpenAudioDc(onlineListenerIds)
  }

  private val onlineP2pHandoffCloseRunnable = Runnable {
    p2pHandoffUntilWallMs = 0L
    if (isOnlineMode && role == "host" && onlineListenerIds.size > maxOnlineP2pPeers() && ::rtcManager.isInitialized) {
      rtcManager.syncHostPeers(emptyList())
      updateHostP2pStatus()
    }
  }

  val clockSync: ClockSyncClient = ClockSyncClient { clientSendMs ->
    if (!isOnlineMode && udpVerified) {
      sendUdpControlFast("WJP:$clientSendMs")
    } else if (!isOnlineMode && clockSync.localHostMode) {
      clockSync.lockLocalHost()
    } else {
      val msg = JSONObject()
      msg.put("type", "sync:ping")
      msg.put("clientSendMs", clientSendMs)
      sendJson(msg)
    }
  }

  val player: WaveJamPlayerEngine = WaveJamPlayerEngine(
    appContext = appContext,
    clockSync = clockSync,
    onStats = { status, errMs, bufMs ->
      if (!isUiForeground && status != "waiting") return@WaveJamPlayerEngine
      handler.post {
        emitEvent("wj:telemetry", mapOf(
          "status" to status,
          "syncErrorMs" to errMs,
          "bufferMs" to bufMs,
          "rttMs" to (displayedRttMs() ?: -1.0),
          "jitterMs" to displayedJitterMs(),
          "engine" to activeEngineLabel(),
          "autoSync" to player.autoSyncEnabled,
          "resyncCount" to player.autoResyncCount,
          "lastResyncAtMs" to player.lastResyncAtMs.toDouble(),
        ))
      }
    },
    onLevels = { peak, bins ->
      if (isUiForeground && (!isCapturing || (captureSourceType != "file" && player.isEnabled()))) {
        emitLevelsEvent(peak, bins)
      }
    }
  )

  private lateinit var rtcManager: WaveJamRtcManager

  val p2pClockSync: ClockSyncClient = ClockSyncClient { clientSendMs ->
    rtcManager.sendClockPing(clientSendMs)
  }

  init {
    rtcManager = WaveJamRtcManager(
      appContext = appContext,
      sendSignal = { obj -> sendJson(obj) },
      getServerNowMs = { clockSync.nowServerMs() },
      getListenerP2pRttMs = { p2pClockSync.rttMs },
      onBinaryPacket = { bytes ->
        if (role != "host" && player.isEnabled() && (isOnlineMode || !udpVerified)) {
          player.pushPacketBytes(bytes)
        }
      },
      onP2pClockPong = { cs, sr, ss ->
        p2pClockSync.handlePong(cs, sr, ss)
        val p2pChannelOpen = ::rtcManager.isInitialized && rtcManager.isListenerP2pOpen()
        val binaryVerified = !isOnlineMode || !remoteStreamActive || rtcManager.binaryRxCount >= 4L || rtcManager.hasRecentBinaryRx(1200L)
        if (
          p2pChannelOpen &&
          (!isOnlineMode || System.currentTimeMillis() >= p2pSuppressedUntilWallMs) &&
          binaryVerified &&
          (isOnlineMode || !udpVerified) &&
          p2pClockSync.initialized &&
          p2pClockSync.sampleCount() >= 4
        ) {
          if (!p2pActive) {
            p2pActive = true
            sendJson(JSONObject().put("type", "rtc:state").put("p2p", true))
          }
          player.p2pTransportActive = true
          if (kotlin.math.abs(p2pClockSync.offsetMs - clockSync.offsetMs) <= 25.0) {
            player.setActiveClockSync(p2pClockSync)
          }
        }
        emitClockSnapshotIfDue()
      },
      onListenerP2pStateChange = { active ->
        if (active && (isOnlineMode || !udpVerified) && (!isOnlineMode || System.currentTimeMillis() >= p2pSuppressedUntilWallMs)) {
          p2pClockSync.lowLatencyLanMode = !isOnlineMode
          p2pClockSync.backgroundIdleMode = !isUiForeground
          p2pClockSync.start()
          if (!isOnlineMode) {
            p2pActive = true
            sendJson(JSONObject().put("type", "rtc:state").put("p2p", true))
          }
        } else {
          p2pActive = false
          sendJson(JSONObject().put("type", "rtc:state").put("p2p", false))
          p2pClockSync.stop()
          p2pClockSync.clearSamplesForUdpLock()
          player.p2pTransportActive = false
          player.setActiveClockSync(clockSync)
        }
        emitClockSnapshotIfDue(force = true)
      },
      onHostPeerStatsChange = {
        updateHostP2pStatus()
        emitClockSnapshotIfDue()
      },
    )
  }

  private fun activeClock(): ClockSyncClient {
    return if (p2pActive && (isOnlineMode || !udpVerified) && p2pClockSync.initialized) p2pClockSync else clockSync
  }

  private fun displayedRttMs(): Double? {
    if (!isOnlineMode) {
      if (role == "host") return 0.0
      if (!udpVerified && p2pActive) {
        p2pClockSync.rttMs?.let { return it }
      }
      return clockSync.rttMs
    }
    if (isOnlineMode && p2pActive) {
      if (role == "host") {
        rtcManager.getBestHostP2pRttMs(onlineListenerIds)?.let { return it }
      } else {
        p2pClockSync.rttMs?.let { return it }
      }
    }
    return clockSync.rttMs
  }

  private fun displayedBestRttMs(): Double? {
    if (isOnlineMode && p2pActive && role != "host") {
      p2pClockSync.bestRttMs?.let { return it }
    }
    return clockSync.bestRttMs
  }

  private fun displayedJitterMs(): Double {
    if (isOnlineMode && p2pActive && role != "host") {
      return p2pClockSync.jitterMs
    }
    return clockSync.jitterMs
  }

  private fun activeEngineLabel(): String {
    val base = player.activeOutputEngine
    return when {
      !isOnlineMode && udpVerified -> "$base UDP"
      p2pActive -> "$base P2P"
      else -> base
    }
  }

  private fun emitClockSnapshotIfDue(force: Boolean = false) {
    if (!isUiForeground) return
    val now = System.currentTimeMillis()
    if (!force && now - lastRttEmitAt < 250L) return
    lastRttEmitAt = now
    emitEvent("wj:clock", mapOf(
      "rttMs" to (displayedRttMs() ?: 0.0),
      "bestRttMs" to (displayedBestRttMs() ?: 0.0),
      "jitterMs" to displayedJitterMs(),
      "offsetMs" to activeClock().offsetMs,
      "p2pActive" to (isOnlineMode && p2pActive),
    ))
  }

  private fun updateHostP2pStatus() {
    if (role != "host") return
    val listeners = onlineListenerIds
    val maxPeers = maxOnlineP2pPeers()
    val allowHostP2p = !isOnlineMode || listeners.size <= maxPeers
    val nextP2p = allowHostP2p && listeners.isNotEmpty() && !rtcManager.needsWsFallback(listeners)
    if (isOnlineMode) {
      onlineWsRelayActive = listeners.size > maxPeers || onlineWsFallbackListenerIds.isNotEmpty() || rtcManager.needsWsFallback(listeners)
    } else {
      onlineWsRelayActive = false
    }
    if (nextP2p != p2pActive) {
      p2pActive = nextP2p
      emitClockSnapshotIfDue(force = true)
    }
  }

  private val offlineP2pFallbackRunnable = Runnable {
    if (!isOnlineMode && role == "host") {
      val fallbackPeers = onlineListenerIds.filter { !localServer.isClientUdpConfirmed(it) }
      if (fallbackPeers.isNotEmpty()) {
        rtcManager.syncHostPeers(fallbackPeers)
        updateHostP2pStatus()
      }
    }
  }

  private fun updateOnlinePeersFromRoom(room: JSONObject?) {
    handler.removeCallbacks(offlineP2pFallbackRunnable)
    if (room == null) {
      onlineListenerIds = emptyList()
      roomMemberCount = 1
      resetP2pState()
      return
    }
    val members = room.optJSONArray("members")
    val nextMemberCount = members?.length()?.coerceAtLeast(1) ?: 1
    val prevMemberCount = roomMemberCount
    roomMemberCount = nextMemberCount
    val list = ArrayList<String>()
    val wsFallback = HashSet<String>()
    if (members != null) {
      for (i in 0 until members.length()) {
        val m = members.optJSONObject(i) ?: continue
        val id = m.optString("id", "")
        val mRole = m.optString("role", "")
        if (id.isNotEmpty() && id != clientId && mRole != "host") {
          list.add(id)
          if (m.optJSONObject("stats")?.optBoolean("p2pActive", false) != true) {
            wsFallback.add(id)
          }
        }
      }
    }
    val prevList = onlineListenerIds
    onlineListenerIds = list
    onlineWsFallbackListenerIds = wsFallback
    if (list != prevList || nextMemberCount != prevMemberCount) {
      syncFloatingOverlay()
    }
    val maxPeers = maxOnlineP2pPeers()
    if (isOnlineMode && role != "host" && (list.size + 1) > maxPeers && p2pActive) {
      // Room exceeded P2P cap -> switch listener back to Cloudflare relay clock immediately
      p2pActive = false
      p2pSuppressedUntilWallMs = System.currentTimeMillis() + 25_000L
      p2pClockSync.stop()
      p2pClockSync.clearSamplesForUdpLock()
      player.p2pTransportActive = false
      player.setActiveClockSync(clockSync)
      sendJson(JSONObject().put("type", "rtc:state").put("p2p", false))
      emitClockSnapshotIfDue(force = true)
    }
    rtcManager.setSession(role, clientId, true, offlineLocalOnly = !isOnlineMode)
    if (role == "host") {
      if (isOnlineMode) {
        // Keep direct WebRTC P2P active up to 4 ADPCM peers (2 for PCM16) with per-peer WS fallback;
        // above maxPeers, overlap P2P & Cloudflare DO Relay for 600ms before closing P2P fanout.
        if (list.size <= maxPeers) {
          handler.removeCallbacks(onlineP2pHandoffCloseRunnable)
          p2pHandoffUntilWallMs = 0L
          rtcManager.syncHostPeers(list)
        } else if (p2pActive || p2pHandoffUntilWallMs > System.currentTimeMillis()) {
          if (p2pHandoffUntilWallMs <= System.currentTimeMillis()) {
            p2pHandoffUntilWallMs = System.currentTimeMillis() + 600L
            handler.removeCallbacks(onlineP2pHandoffCloseRunnable)
            handler.postDelayed(onlineP2pHandoffCloseRunnable, 600L)
          }
        } else {
          handler.removeCallbacks(onlineP2pHandoffCloseRunnable)
          p2pHandoffUntilWallMs = 0L
          rtcManager.syncHostPeers(emptyList())
        }
        updateHostP2pStatus()
      } else {
        // Primary Offline P2P is direct raw LAN UDP (WJD3); only engage WebRTC fallback for peers whose raw UDP fails after 1.2s
        val unconfirmed = list.filter { !localServer.isClientUdpConfirmed(it) }
        val activeP2pTargets = list.filter { !localServer.isClientUdpConfirmed(it) && rtcManager.needsWsFallback(listOf(it)) == false }
        rtcManager.syncHostPeers(activeP2pTargets)
        updateHostP2pStatus()
        if (unconfirmed.isNotEmpty()) {
          handler.postDelayed(offlineP2pFallbackRunnable, 1200L)
        }
      }
    }
  }

  private fun resetP2pState() {
    handler.removeCallbacks(offlineP2pFallbackRunnable)
    handler.removeCallbacks(onlineP2pHandoffCloseRunnable)
    p2pHandoffUntilWallMs = 0L
    p2pActive = false
    p2pSuppressedUntilWallMs = 0L
    onlineWsRelayActive = false
    wsCongestedStreak = 0
    onlineListenerIds = emptyList()
    onlineWsFallbackListenerIds = emptySet()
    p2pClockSync.stop()
    p2pClockSync.clearSamplesForUdpLock()
    if (::rtcManager.isInitialized) {
      rtcManager.setSession(null, null, false)
      rtcManager.closeAll()
    }
    player.p2pTransportActive = false
    player.setActiveClockSync(clockSync)
  }

  @Volatile private var lastSentCushionMs: Double = 0.0
  @Volatile private var lastUrgentCushionSentAt: Long = 0L

  private fun buildClientStatsJson(includeCushion: Boolean = true): JSONObject {
    val msg = JSONObject().put("type", "client:stats")
    displayedRttMs()?.let { msg.put("rttMs", it) }
    msg.put("p2pActive", isOnlineMode && p2pActive)
    if (role != "host") {
      msg.put("syncErrorMs", if (player.isEnabled()) player.latestSyncErrorMs else JSONObject.NULL)
      msg.put("bufferMs", if (player.isEnabled()) player.latestBufferedMs else JSONObject.NULL)
      msg.put("trimMs", player.deviceTrimMs.toInt())
      msg.put("status", if (player.isEnabled()) player.latestStatus else "awaiting-tap")
      msg.put("autoSync", player.autoSyncEnabled)
      msg.put("resyncCount", player.autoResyncCount)
      if (player.isEnabled() && includeCushion) {
        lastSentCushionMs = player.latestAutoCushionMs
        msg.put("cushionMs", player.latestAutoCushionMs)
      }
    } else {
      msg.put("autoSync", player.autoSyncEnabled)
      msg.put("status", if (isCapturing) "broadcasting" else "ready")
    }
    return msg
  }

  private fun maybePushUrgentCushionStats() {
    if (ws == null || roomCode == null || role == "host" || !player.isEnabled()) return
    val curCushion = player.latestAutoCushionMs
    if (kotlin.math.abs(curCushion - lastSentCushionMs) < 10.0) return
    val now = System.currentTimeMillis()
    if (now - lastUrgentCushionSentAt < 500L) return
    lastUrgentCushionSentAt = now
    sendJson(buildClientStatsJson(includeCushion = true))
  }

  private val statsRunnable = object : Runnable {
    override fun run() {
      val code = roomCode
      if (ws != null && code != null) {
        if (isOnlineMode && role != "host" && p2pActive && remoteStreamActive && ::rtcManager.isInitialized) {
          val p2pStalled =
            !rtcManager.isListenerP2pHealthy(1400L) ||
              (player.latestStatus == "buffering" && !rtcManager.hasRecentBinaryRx(950L))
          if (p2pStalled) {
            p2pActive = false
            p2pSuppressedUntilWallMs = System.currentTimeMillis() + 25_000L
            p2pClockSync.stop()
            p2pClockSync.clearSamplesForUdpLock()
            player.p2pTransportActive = false
            player.setActiveClockSync(clockSync)
            sendJson(JSONObject().put("type", "rtc:state").put("p2p", false))
            emitClockSnapshotIfDue(force = true)
          }
        }
        sendJson(buildClientStatsJson(includeCushion = true))
      }
      handler.postDelayed(this, if (player.autoSyncEnabled) 1000L else 2000L)
    }
  }

  private val autoSyncAuditRunnable = object : Runnable {
    override fun run() {
      if (ws != null && roomCode != null && player.isEnabled()) {
        maybePushUrgentCushionStats()
        if (player.autoSyncEnabled) {
          // ClockSyncClient runs its own dedicated cadence; do not storm WebSocket with duplicate bursts here
          player.requestRealtimeAudit()
        }
        if (isUiForeground) {
          emitEvent("wj:telemetry", mapOf(
            "status" to player.latestStatus,
            "syncErrorMs" to player.latestSyncErrorMs,
            "bufferMs" to player.latestBufferedMs,
            "rttMs" to (displayedRttMs() ?: -1.0),
            "jitterMs" to displayedJitterMs(),
            "engine" to activeEngineLabel(),
            "autoSync" to player.autoSyncEnabled,
            "resyncCount" to player.autoResyncCount,
            "lastResyncAtMs" to player.lastResyncAtMs.toDouble(),
          ))
        }
      }
      handler.postDelayed(this, 1000L)
    }
  }

  private val reconnectRunnable = Runnable {
    if (shouldReconnect && currentServerUrl.isNotEmpty()) {
      openSocket(currentServerUrl)
    }
  }

  private val udpWatchdogRunnable = object : Runnable {
    override fun run() {
      if (isOnlineMode || role == "host" || roomCode == null || remoteUdpPort <= 0) return
      val cid = clientId
      if (!cid.isNullOrEmpty() && !udpVerified) {
        sendUdpControl("WJR:$cid")
      } else if (udpVerified && remoteStreamActive && player.isEnabled()) {
        val staleMs = System.currentTimeMillis() - lastUdpRxWallMs
        if (lastUdpRxWallMs > 0L && staleMs > 2200L) {
          udpVerified = false
          sendJson(JSONObject().put("type", "udp:fallback"))
          if (!cid.isNullOrEmpty()) sendUdpControl("WJR:$cid")
        }
      }
      handler.postDelayed(this, 600L)
    }
  }

  init {
    shared = this
    val p = overlayPrefs
    hostOverlayStyle = WaveJamFloatingOverlay.normalizeStyle(p.getString("wavejam_host_overlay_style", WaveJamFloatingOverlay.STYLE_SMOKED_GLASS))
    receiverOverlayStyle = WaveJamReceiverIsland.normalizeStyle(p.getString("wavejam_receiver_overlay_style", WaveJamReceiverIsland.STYLE_ISLAND))
    islandCalibPreset = p.getString("wavejam_island_calib_preset", WaveJamReceiverIsland.CALIB_AUTO) ?: WaveJamReceiverIsland.CALIB_AUTO
    islandCalibOffsetXdp = p.getFloat("wavejam_island_offset_x", 0f)
    islandCalibOffsetYdp = p.getFloat("wavejam_island_offset_y", 0f)
    islandCalibWidthDp = p.getFloat("wavejam_island_width", 0f)
    floatingOverlay.setStyle(hostOverlayStyle)
    receiverIsland.setStyle(receiverOverlayStyle)
    receiverIsland.applyCalibration(islandCalibPreset, islandCalibOffsetXdp, islandCalibOffsetYdp, islandCalibWidthDp)
    receiverIsland.onCalibrationMoved = { dx, dy ->
      islandCalibPreset = WaveJamReceiverIsland.CALIB_CUSTOM
      islandCalibOffsetXdp = dx
      islandCalibOffsetYdp = dy
      overlayPrefs.edit()
        .putString("wavejam_island_calib_preset", islandCalibPreset)
        .putFloat("wavejam_island_offset_x", dx)
        .putFloat("wavejam_island_offset_y", dy)
        .apply()
      if (isUiForeground) {
        emitEvent("wj:overlay-calibrated", mapOf(
          "preset" to islandCalibPreset,
          "offsetXdp" to dx.toDouble(),
          "offsetYdp" to dy.toDouble(),
          "widthDp" to islandCalibWidthDp.toDouble(),
        ))
      }
    }
    floatingOverlay.onDemoStateChanged = { active, collapsedNow ->
      if (!active) {
        if (demoOverlayRole == "host") demoOverlayRole = null
      }
      if (isUiForeground) {
        emitEvent("wj:demo-state", mapOf(
          "active" to active,
          "collapsed" to collapsedNow,
          "role" to "host",
        ))
      }
    }
    floatingOverlay.onDemoValuesChanged = { volPct, playingNow ->
      demoHostVolPct = volPct.coerceIn(0, 140)
      demoHostPlaying = playingNow
    }
    receiverIsland.onDemoStateChanged = { active, collapsedNow ->
      if (!active) {
        if (demoOverlayRole == "receiver") demoOverlayRole = null
      }
      if (isUiForeground) {
        emitEvent("wj:demo-state", mapOf(
          "active" to active,
          "collapsed" to collapsedNow,
          "role" to "receiver",
        ))
      }
    }
    receiverIsland.onDemoValuesChanged = { volPct, mutedNow, playingNow ->
      demoRecvVolPct = volPct.coerceIn(0, 150)
      demoRecvMuted = mutedNow
      demoRecvPlaying = playingNow
    }
  }

  private fun acquireRoomWifiLock() {
    if (roomWifiLock != null) return
    try {
      val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        @Suppress("DEPRECATION")
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      roomWifiLock = wm.createWifiLock(mode, "WaveJam::RoomWifiLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  private fun acquireRoomKeepAlive() {
    acquireRoomWifiLock()
    if (roomWakeLock == null) {
      try {
        val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
        roomWakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WaveJam::RoomWakeLock")?.apply {
          setReferenceCounted(false)
          acquire(6 * 60 * 60 * 1000L)
        }
      } catch (_: Exception) {
      }
    }
  }

  private fun releaseRoomKeepAlive() {
    try {
      roomWifiLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    roomWifiLock = null
    try {
      roomWakeLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    roomWakeLock = null
  }

  fun startRoomKeepAliveService(subtitle: String) {
    if (isCapturing || player.isEnabled()) return
    try {
      val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
        action = WaveJamCaptureService.ACTION_START_ROOM_KEEPALIVE
        putExtra(WaveJamCaptureService.EXTRA_SUBTITLE, subtitle)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        appContext.startForegroundService(i)
      } else {
        appContext.startService(i)
      }
    } catch (_: Exception) {
    }
  }

  fun onUiForegroundChanged(foreground: Boolean) {
    isUiForeground = foreground
    clockSync.backgroundIdleMode = !foreground
    p2pClockSync.backgroundIdleMode = !foreground
    if (foreground) {
      overlayDismissedThisBg = false
      if (demoOverlayRole == null) {
        floatingOverlay.hide()
        receiverIsland.hide(reset = false)
      }
      if (roomCode != null && !isLocalHostMode()) {
        activeClock().recalibrateBurst()
      }
      if (role != "host" && player.isEnabled()) {
        player.requestRealtimeAudit()
      }
    } else {
      syncFloatingOverlay()
    }
    if (foreground && isOnlineMode && ws != null) {
      acquireRoomWifiLock()
    } else if (!foreground && roomCode == null && !isCapturing && !player.isEnabled()) {
      releaseRoomKeepAlive()
    }
  }

  fun setFloatingOverlayEnabled(enabled: Boolean) {
    floatingOverlayEnabled = enabled
    if (!enabled) {
      overlayDismissedThisBg = false
      floatingOverlay.hide(reset = true)
      receiverIsland.hide(reset = true)
    } else {
      overlayDismissedThisBg = false
      syncFloatingOverlay()
    }
  }

  fun dismissOverlayForBackground() {
    overlayDismissedThisBg = true
    floatingOverlay.hide()
    receiverIsland.hide(reset = false)
  }

  fun setFloatingOverlayTheme(isDark: Boolean) {
    overlayDarkTheme = isDark
    syncFloatingOverlay()
  }

  fun setHostOverlayStyle(style: String) {
    val norm = WaveJamFloatingOverlay.normalizeStyle(style)
    hostOverlayStyle = norm
    overlayPrefs.edit().putString("wavejam_host_overlay_style", norm).apply()
    floatingOverlay.setStyle(norm)
    syncFloatingOverlay()
  }

  fun setReceiverOverlayStyle(style: String) {
    val norm = WaveJamReceiverIsland.normalizeStyle(style)
    receiverOverlayStyle = norm
    overlayPrefs.edit().putString("wavejam_receiver_overlay_style", norm).apply()
    receiverIsland.setStyle(norm)
    syncFloatingOverlay()
  }

  fun setIslandCalibration(preset: String, offsetXdp: Float, offsetYdp: Float, widthDp: Float) {
    val normPreset = when (preset.trim().lowercase()) {
      WaveJamReceiverIsland.CALIB_BELOW -> WaveJamReceiverIsland.CALIB_BELOW
      WaveJamReceiverIsland.CALIB_CUSTOM -> WaveJamReceiverIsland.CALIB_CUSTOM
      else -> WaveJamReceiverIsland.CALIB_AUTO
    }
    islandCalibPreset = normPreset
    islandCalibOffsetXdp = offsetXdp.coerceIn(-160f, 160f)
    islandCalibOffsetYdp = offsetYdp.coerceIn(-20f, 220f)
    islandCalibWidthDp = if (widthDp <= 1f) 0f else widthDp.coerceIn(114f, 240f)
    overlayPrefs.edit()
      .putString("wavejam_island_calib_preset", islandCalibPreset)
      .putFloat("wavejam_island_offset_x", islandCalibOffsetXdp)
      .putFloat("wavejam_island_offset_y", islandCalibOffsetYdp)
      .putFloat("wavejam_island_width", islandCalibWidthDp)
      .apply()
    receiverIsland.applyCalibration(islandCalibPreset, islandCalibOffsetXdp, islandCalibOffsetYdp, islandCalibWidthDp)
    syncFloatingOverlay()
  }

  fun getOverlayConfig(): Map<String, Any> {
    val summary = receiverIsland.getAutoCutoutSummary()
    return HashMap(summary).apply {
      put("hostStyle", hostOverlayStyle)
      put("receiverStyle", receiverOverlayStyle)
      put("preset", islandCalibPreset)
      put("offsetXdp", islandCalibOffsetXdp.toDouble())
      put("offsetYdp", islandCalibOffsetYdp.toDouble())
      put("widthDp", islandCalibWidthDp.toDouble())
    }
  }

  fun startOverlayDemo(roleDemo: String, collapsed: Boolean): Boolean {
    if (!WaveJamFloatingOverlay.canDrawOverlays(appContext)) return false
    val cleanRole = if (roleDemo.trim().lowercase() == "host") "host" else "receiver"
    if (demoOverlayRole == null) {
      demoHostVolPct = (player.masterVolume * 100f).roundToInt().coerceIn(25, 140)
      demoHostPlaying = if (isCapturing) (if (captureSourceType == "file") !filePausedState else !captureMuted) else true
      demoRecvVolPct = (player.volume * 100f).roundToInt().coerceIn(25, 150)
      demoRecvMuted = player.muted
      demoRecvPlaying = true
    }
    demoOverlayRole = cleanRole
    syncFloatingOverlay(forceCollapsed = collapsed)
    emitEvent("wj:demo-state", mapOf(
      "active" to true,
      "collapsed" to collapsed,
      "role" to cleanRole,
    ))
    return true
  }

  fun stopOverlayDemo() {
    val prevRole = demoOverlayRole
    demoOverlayRole = null
    syncFloatingOverlay()
    emitEvent("wj:demo-state", mapOf(
      "active" to false,
      "collapsed" to false,
      "role" to (prevRole ?: "receiver"),
    ))
  }

  fun setMasterVolumeFromOverlay(volPct: Int) {
    val clampedVol = (volPct.coerceIn(0, 140) / 100.0).coerceIn(0.0, 2.0)
    player.masterVolume = clampedVol.toFloat()
    sendJson(JSONObject().put("type", "host:master-volume").put("masterVolume", clampedVol))
    emitEvent("wj:master-volume", mapOf("masterVolume" to clampedVol))
    syncFloatingOverlay()
  }

  fun toggleReceiverMuteFromOverlay() {
    val nextMuted = !(player.muted || player.volume <= 0.005f)
    player.muted = nextMuted
    if (!nextMuted && player.volume <= 0.005f) {
      player.volume = 1.0f
    }
    val curPct = (player.volume * 100f).roundToInt().coerceIn(0, 150)
    emitEvent("wj:receiver-volume", mapOf(
      "volume" to if (nextMuted) 0.0 else player.volume.toDouble(),
      "muted" to nextMuted,
      "volumePct" to curPct,
    ))
    emitEvent("wj:media-action", mapOf("action" to "toggle-receiver-mute", "muted" to nextMuted))
    refreshCaptureServiceMedia()
    syncFloatingOverlay()
  }

  fun setReceiverVolumeFromOverlay(volPct: Int) {
    val pctClamped = volPct.coerceIn(0, 150)
    val clampedVol = (pctClamped / 100.0).coerceIn(0.0, 1.5)
    player.muted = pctClamped <= 0
    if (pctClamped > 0) {
      player.volume = clampedVol.toFloat()
    } else {
      player.volume = 0f
    }
    emitEvent("wj:receiver-volume", mapOf(
      "volume" to clampedVol,
      "muted" to (pctClamped <= 0),
    ))
    syncFloatingOverlay()
  }

  fun shouldFeedReceiverIslandLevels(): Boolean {
    return !isUiForeground &&
      floatingOverlayEnabled &&
      !overlayDismissedThisBg &&
      role != "host" &&
      roomCode != null &&
      receiverIsland.isMinimizedAndVisible()
  }

  fun shouldFeedHostFloatingLevels(): Boolean {
    return !isUiForeground &&
      floatingOverlayEnabled &&
      !overlayDismissedThisBg &&
      role == "host" &&
      isCapturing &&
      floatingOverlay.isMinimizedAndVisible()
  }

  fun onReceiverIslandLevels(levels4: FloatArray) {
    receiverIsland.updateWaveformLevels(levels4)
  }

  private fun splitTrackTitleAndArtist(raw: String): Pair<String, String> {
    val clean = raw.trim()
    if (clean.isEmpty()) return Pair("", "")
    for (sep in listOf(" — ", " - ")) {
      val idx = clean.indexOf(sep)
      if (idx > 0 && idx + sep.length < clean.length) {
        val t = clean.substring(0, idx).trim()
        val a = clean.substring(idx + sep.length).trim()
        if (t.isNotEmpty()) return Pair(t, a)
      }
    }
    return Pair(clean, "")
  }

  private fun updateRemoteArtwork(rawDataUri: String) {
    val clean = rawDataUri.trim()
    if (clean.isEmpty() || !clean.startsWith("data:image/", ignoreCase = true)) {
      if (remoteArtworkData.isNotEmpty() || remoteArtworkBitmap != null) {
        remoteArtworkData = ""
        remoteArtworkBitmap = null
        refreshCaptureServiceMedia()
        syncFloatingOverlay()
      }
      return
    }
    if (clean == remoteArtworkData && remoteArtworkBitmap != null) return
    remoteArtworkData = clean
    val commaIdx = clean.indexOf(',')
    if (commaIdx < 0 || commaIdx + 1 >= clean.length) return
    val b64 = clean.substring(commaIdx + 1)
    artDecodeExecutor.execute {
      try {
        val bytes = Base64.decode(b64, Base64.DEFAULT)
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        if (bmp != null && remoteArtworkData == clean) {
          remoteArtworkBitmap = bmp
          handler.post {
            refreshCaptureServiceMedia()
            syncFloatingOverlay()
          }
        }
      } catch (_: Exception) {
      }
    }
  }

  fun syncFloatingOverlay(forceCollapsed: Boolean? = null) {
    val demo = demoOverlayRole
    if (demo != null) {
      if (demo == "host") {
        receiverIsland.hide(reset = false)
        val snap = externalMediaSnapshot ?: WaveJamNotificationListenerService.latestSnapshot
        val artBmp = captureArtworkBitmap ?: remoteArtworkBitmap ?: snap?.artwork
        val demoTitle = captureNowPlaying.ifBlank { snap?.formatNowPlaying().orEmpty().ifBlank { "Sprint — Navaan Sandhu" } }
        val codecProfile = JamProtocol.getProfile(effectiveCodec)
        val codecText = codecProfile.label.uppercase().replaceFirst(" ", " • ")
        floatingOverlay.showOrUpdate(
          title = demoTitle,
          codecLabel = codecText,
          participantCount = (onlineListenerIds.size + 1).coerceAtLeast(2),
          isPlaying = demoHostPlaying,
          volumePct = demoHostVolPct,
          isDark = overlayDarkTheme,
          artwork = artBmp,
          demo = true,
          forceCollapsed = forceCollapsed,
        )
      } else {
        floatingOverlay.hide()
        val snap = externalMediaSnapshot ?: WaveJamNotificationListenerService.latestSnapshot
        val artBmp = remoteArtworkBitmap ?: captureArtworkBitmap ?: snap?.artwork
        val parsed = splitTrackTitleAndArtist(remoteNowPlaying.ifBlank { captureNowPlaying.ifBlank { snap?.formatNowPlaying().orEmpty() } })
        receiverIsland.showOrUpdate(
          title = parsed.first.ifBlank { "Sprint" },
          subtitle = parsed.second.ifBlank { "Navaan Sandhu" },
          participantCount = roomMemberCount.coerceAtLeast(2),
          isPlaying = demoRecvPlaying,
          streamActive = true,
          volumePct = demoRecvVolPct,
          isMuted = demoRecvMuted,
          artwork = artBmp,
          demo = true,
          forceCollapsed = forceCollapsed,
        )
      }
      return
    }
    if (!floatingOverlayEnabled || overlayDismissedThisBg || isUiForeground) {
      floatingOverlay.hide()
      receiverIsland.hide(reset = false)
      return
    }
    if (isCapturing && role == "host") {
      receiverIsland.hide(reset = false)
      val snap = externalMediaSnapshot ?: WaveJamNotificationListenerService.latestSnapshot
      val isPlayingOrUnmuted = if (captureSourceType == "file") !filePausedState else !captureMuted
      val appLabel = snap?.sourceApp
      val fallbackTitle = when (captureSourceType) {
        "file" -> roomTitle ?: roomCode ?: "Offline Song"
        "mic" -> "Live Microphone"
        else -> if (!appLabel.isNullOrBlank()) "$appLabel Audio" else "Whole Device Audio"
      }
      val codecProfile = JamProtocol.getProfile(effectiveCodec)
      val codecText = codecProfile.label.uppercase().replaceFirst(" ", " • ")
      val volPct = (player.masterVolume * 100f).roundToInt().coerceIn(0, 140)
      val participants = onlineListenerIds.size + 1
      val artBmp = captureArtworkBitmap ?: if (captureSourceType == "system") snap?.artwork else null
      floatingOverlay.showOrUpdate(
        title = captureNowPlaying.ifBlank { fallbackTitle },
        codecLabel = codecText,
        participantCount = participants,
        isPlaying = isPlayingOrUnmuted,
        volumePct = volPct,
        isDark = overlayDarkTheme,
        artwork = artBmp,
      )
      return
    }
    if (role != "host" && roomCode != null) {
      floatingOverlay.hide()
      val isPlayingOrUnmuted = remoteStreamActive && player.isEnabled() && !player.muted
      val parsed = splitTrackTitleAndArtist(remoteNowPlaying)
      val fallbackRoom = roomTitle?.takeIf { it.isNotBlank() } ?: roomCode ?: "WaveJam Live"
      val title = when {
        !remoteStreamActive -> fallbackRoom
        remoteSourceType == "mic" -> "Live Microphone"
        parsed.first.isNotBlank() -> parsed.first
        else -> "Live Device Audio"
      }
      val subtitle = when {
        !remoteStreamActive -> "Waiting for host audio"
        remoteSourceType == "mic" -> "Host Mic"
        parsed.second.isNotBlank() -> parsed.second
        remoteSourceType == "file" -> "Offline Song"
        else -> fallbackRoom
      }
      val volPct = (player.volume * 100f).roundToInt().coerceIn(0, 150)
      receiverIsland.showOrUpdate(
        title = title,
        subtitle = subtitle,
        participantCount = roomMemberCount.coerceAtLeast(1),
        isPlaying = isPlayingOrUnmuted,
        streamActive = remoteStreamActive,
        volumePct = volPct,
        isMuted = player.muted || volPct <= 0,
        artwork = remoteArtworkBitmap,
      )
      return
    }
    floatingOverlay.hide()
    receiverIsland.hide(reset = false)
  }

  fun connect(serverUrl: String) {
    stopOfflineUdpTransport()
    val wsUrl = toWebSocketUrl(serverUrl)
    val offlineSocket = wsUrl.startsWith("ws://", ignoreCase = true)
    isOnlineMode = !offlineSocket
    player.offlineDirectSync = offlineSocket
    clockSync.lowLatencyLanMode = offlineSocket
    clockSync.backgroundIdleMode = !isUiForeground
    if (offlineSocket || (isOnlineMode && isUiForeground)) {
      acquireRoomWifiLock()
    } else if (roomCode == null) {
      releaseRoomKeepAlive()
    }
    currentServerUrl = wsUrl
    shouldReconnect = true
    backoffMs = 1600L
    openSocket(wsUrl)
  }

  fun disconnect() {
    connectionGen.incrementAndGet()
    shouldReconnect = false
    handler.removeCallbacks(reconnectRunnable)
    handler.removeCallbacks(statsRunnable)
    handler.removeCallbacks(autoSyncAuditRunnable)
    stopOfflineUdpTransport()
    resetP2pState()
    remoteStreamActive = false
    remoteNowPlaying = ""
    remoteSourceType = "none"
    remoteArtworkData = ""
    remoteArtworkBitmap = null
    roomMemberCount = 1
    floatingOverlay.hide()
    receiverIsland.hide(reset = true)
    clockSync.stop()
    player.disable()
    stopCaptureService(keepRoomAlive = false)
    releaseRoomKeepAlive()
    ws?.close(1000, "Client disconnected")
    ws = null
    clientId = null
    roomCode = null
    role = null
    emitEvent("wj:connection", mapOf("status" to "disconnected", "text" to "Disconnected"))
  }

  private fun toWebSocketUrl(raw: String): String {
    val trimmed = raw.trim().trimEnd('/')
    return when {
      trimmed.startsWith("wss://", ignoreCase = true) || trimmed.startsWith("ws://", ignoreCase = true) -> trimmed
      trimmed.startsWith("https://", ignoreCase = true) -> "wss://" + trimmed.substring(8)
      trimmed.startsWith("http://", ignoreCase = true) -> "ws://" + trimmed.substring(7)
      else -> "wss://$trimmed"
    }
  }

  private fun isRemoteOfflineLanUrl(wsUrl: String): Boolean {
    if (!wsUrl.startsWith("ws://", ignoreCase = true)) return false
    val hostPort = wsUrl.substring(5).substringBefore('/').lowercase()
    return !hostPort.startsWith("127.0.0.1") && !hostPort.startsWith("localhost")
  }

  private fun selectSocketClient(wsUrl: String): OkHttpClient {
    if (isRemoteOfflineLanUrl(wsUrl)) {
      val wifiNet = nsdBrowser.getWifiNetwork()
      if (wifiNet != null) {
        return client.newBuilder().socketFactory(wifiNet.socketFactory).build()
      }
    }
    if (wsUrl.startsWith("wss://", ignoreCase = true)) {
      return onlineClient
    }
    return client
  }

  private fun openSocket(wsUrl: String) {
    val myConnGen = connectionGen.incrementAndGet()
    handler.removeCallbacks(reconnectRunnable)
    ws?.cancel()
    emitEvent("wj:connection", mapOf("status" to "connecting", "text" to "Connecting…"))

    val isLocalHostSocket = wsUrl.startsWith("ws://127.0.0.1", ignoreCase = true) ||
      wsUrl.startsWith("ws://localhost", ignoreCase = true)
    val req = Request.Builder().url(wsUrl).build()
    val activeClient = selectSocketClient(wsUrl)
    ws = activeClient.newWebSocket(req, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        if (webSocket !== ws || connectionGen.get() != myConnGen) return
        backoffMs = 1600L
        emitEvent("wj:connection", mapOf("status" to "connected", "text" to "Connected"))
        if (isLocalHostSocket) {
          clockSync.lockLocalHost()
          emitClockSnapshotIfDue(force = true)
        } else {
          clockSync.start()
        }
        handler.removeCallbacks(statsRunnable)
        handler.postDelayed(statsRunnable, if (player.autoSyncEnabled) 1000L else 2000L)
        handler.removeCallbacks(autoSyncAuditRunnable)
        handler.postDelayed(autoSyncAuditRunnable, 1000L)
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (webSocket !== ws || connectionGen.get() != myConnGen) return
        handleControlText(text)
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (webSocket !== ws || connectionGen.get() != myConnGen) return
        if (role != "host" && player.isEnabled()) {
          player.pushPacketBytes(bytes.toByteArray())
        }
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (webSocket !== ws || connectionGen.get() != myConnGen) return
        handleSocketDown()
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        if (webSocket !== ws || connectionGen.get() != myConnGen) return
        if (wsUrl.startsWith("ws://", ignoreCase = true) && roomCode == null) {
          shouldReconnect = false
          clockSync.stop()
          handler.removeCallbacks(statsRunnable)
          emitEvent("wj:connection", mapOf("status" to "disconnected", "text" to "Offline Ready"))
          emitEvent("wj:error", mapOf(
            "code" to "OFFLINE_CONNECT_FAILED",
            "message" to "Could not reach offline host (${t.localizedMessage ?: "connection failed"}). Verify Hotspot IP & that Host Jam is running."
          ))
          return
        }
        handleSocketDown()
      }
    })
  }

  private fun handleSocketDown() {
    onlineRouteCache.clear()
    resetP2pState()
    clockSync.stop()
    handler.removeCallbacks(statsRunnable)
    handler.removeCallbacks(autoSyncAuditRunnable)
    emitEvent("wj:connection", mapOf("status" to "disconnected", "text" to "Reconnecting…"))
    if (shouldReconnect) {
      val wait = backoffMs
      backoffMs = (backoffMs * 1.35).toLong().coerceAtMost(7000L)
      handler.postDelayed(reconnectRunnable, wait)
    }
  }

  fun sendJson(obj: JSONObject) {
    ws?.send(obj.toString())
  }

  fun sendBinaryPacket(bytes: ByteArray) {
    if (!isOnlineMode && role == "host" && localServer.isRunning()) {
      localServer.broadcastBinaryFromHost(roomCode, bytes)
      for (id in onlineListenerIds) {
        if (!localServer.isClientUdpConfirmed(id)) {
          rtcManager.sendBinaryToPeer(id, bytes)
        }
      }
      return
    }
    if (isOnlineMode && role == "host") {
      val maxPeers = maxOnlineP2pPeers()
      val wsNeededNow = onlineListenerIds.size > maxPeers || onlineWsFallbackListenerIds.isNotEmpty() || rtcManager.needsWsFallback(onlineListenerIds)
      onlineWsRelayActive = wsNeededNow
      if (onlineListenerIds.size <= maxPeers) {
        rtcManager.broadcastBinary(bytes)
        if (!wsNeededNow) {
          wsCongestedStreak = 0
          return
        }
      } else if (System.currentTimeMillis() < p2pHandoffUntilWallMs) {
        rtcManager.broadcastBinary(bytes)
      }
    }
    val socket = ws ?: return
    val isPcm16 = isOnlineMode && bytes.size >= 5 && bytes[4].toInt() == 1
    val maxQueueBytes = when {
      !isOnlineMode -> 48 * 1024L
      isPcm16 -> 256 * 1024L
      else -> 192 * 1024L
    }
    val warnQueueBytes = if (isPcm16) 144 * 1024L else 48 * 1024L
    val severeQueueBytes = if (isPcm16) 224 * 1024L else 96 * 1024L
    val queued = socket.queueSize()
    if (isOnlineMode && queued > warnQueueBytes) {
      wsCongestedStreak++
      if (wsCongestedStreak >= 6 || queued > severeQueueBytes) {
        maybeAdaptQuality(if (queued > severeQueueBytes) "poor" else "moderate", "adpcm-low")
      }
    } else {
      wsCongestedStreak = 0
    }
    if (queued > maxQueueBytes) {
      maybeAdaptQuality("poor", "adpcm-low")
      return
    }
    socket.send(bytes.toByteString(0, bytes.size))
  }

  private fun sendUdpControl(payloadStr: String) {
    val ds = udpSocket ?: return
    val addr = udpDestAddr ?: return
    val port = remoteUdpPort
    if (port <= 0) return
    val bytes = payloadStr.toByteArray(Charsets.UTF_8)
    udpTxExecutor.execute {
      try {
        if (!ds.isClosed) {
          ds.send(DatagramPacket(bytes, bytes.size, addr, port))
        }
      } catch (_: Exception) {
      }
    }
  }

  private fun sendUdpControlFast(payloadStr: String) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      sendUdpControl(payloadStr)
      return
    }
    val ds = udpSocket ?: return
    val addr = udpDestAddr ?: return
    val port = remoteUdpPort
    if (port <= 0 || ds.isClosed) return
    try {
      val bytes = payloadStr.toByteArray(Charsets.UTF_8)
      ds.send(DatagramPacket(bytes, bytes.size, addr, port))
    } catch (_: Exception) {
    }
  }

  private fun startOfflineUdpTransport(udpPort: Int) {
    if (isOnlineMode || role == "host" || udpPort <= 0) return
    val hostStr = try {
      Uri.parse(currentServerUrl).host ?: ""
    } catch (_: Exception) {
      ""
    }
    if (hostStr.isEmpty() || hostStr == "127.0.0.1" || hostStr == "localhost") return
    if (udpSocket != null && remoteUdpPort == udpPort) {
      val cid = clientId
      if (!cid.isNullOrEmpty() && !udpVerified) sendUdpControl("WJR:$cid")
      return
    }
    stopOfflineUdpTransport()
    remoteUdpPort = udpPort
    udpVerified = false
    lastUdpRxWallMs = 0L

    udpTxExecutor.execute {
      try {
        val ds = DatagramSocket()
        try { ds.trafficClass = 0xB8 } catch (_: Exception) {}
        try { ds.receiveBufferSize = 128 * 1024 } catch (_: Exception) {}
        if (isRemoteOfflineLanUrl(currentServerUrl)) {
          val wifiNet = nsdBrowser.getWifiNetwork()
          if (wifiNet != null) {
            try { wifiNet.bindSocket(ds) } catch (_: Exception) {}
          }
        }
        val addr = InetAddress.getByName(hostStr)
        udpDestAddr = addr
        udpSocket = ds
        udpRxThread = Thread({
          try {
            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
          } catch (_: Exception) {
          }
          val buf = ByteArray(2048)
          val pkt = DatagramPacket(buf, buf.size)
          while (!ds.isClosed && udpSocket === ds) {
            try {
              pkt.length = buf.size
              ds.receive(pkt)
              val len = pkt.length
              if (len <= 0) continue
              val nowUdpWallMs = System.currentTimeMillis()
              val udpGapMs = if (lastUdpRxWallMs > 0L) nowUdpWallMs - lastUdpRxWallMs else 0L
              lastUdpRxWallMs = nowUdpWallMs
              if (udpGapMs > 1500L && role != "host" && player.isEnabled()) {
                player.recoverAfterObstacle(reopenStream = false)
                clockSync.recalibrateBurst()
              }
              if (len >= 4 && buf[0] == 0x57.toByte() && buf[1] == 0x4A.toByte()) {
                if (buf[2] == 0x44.toByte() && buf[3] == 0x33.toByte() && len >= 8) {
                  val len1 = ((buf[4].toInt() and 0xff) shl 8) or (buf[5].toInt() and 0xff)
                  val len2 = ((buf[6].toInt() and 0xff) shl 8) or (buf[7].toInt() and 0xff)
                  if (len1 > 0 && len2 > 0 && 8 + len1 + len2 <= len && role != "host" && player.isEnabled()) {
                    player.pushPacketBytes(buf.copyOfRange(8, 8 + len1))
                    player.pushPacketBytes(buf.copyOfRange(8 + len1, 8 + len1 + len2))
                    if (8 + len1 + len2 < len) {
                      player.pushPacketBytes(buf.copyOfRange(8 + len1 + len2, len))
                    }
                  }
                  if (!udpVerified) {
                    udpVerified = true
                    sendJson(JSONObject().put("type", "udp:active"))
                  }
                } else if (buf[2] == 0x44.toByte() && buf[3] == 0x32.toByte() && len >= 6) {
                  val len1 = ((buf[4].toInt() and 0xff) shl 8) or (buf[5].toInt() and 0xff)
                  if (len1 > 0 && 6 + len1 <= len && role != "host" && player.isEnabled()) {
                    player.pushPacketBytes(buf.copyOfRange(6, 6 + len1))
                    if (6 + len1 < len) {
                      player.pushPacketBytes(buf.copyOfRange(6 + len1, len))
                    }
                  }
                  if (!udpVerified) {
                    udpVerified = true
                    sendJson(JSONObject().put("type", "udp:active"))
                  }
                } else {
                  val msgStr = String(buf, 0, len, Charsets.UTF_8)
                  if (msgStr == "WJA" && !udpVerified) {
                    udpVerified = true
                    sendJson(JSONObject().put("type", "udp:active"))
                    clockSync.recalibrateBurst(resetSamples = true)
                  } else if (msgStr.startsWith("WJQ:")) {
                    val parts = msgStr.split(":")
                    if (parts.size >= 4) {
                      val cs = parts[1].toDoubleOrNull()
                      val sr = parts[2].toDoubleOrNull()
                      val ss = parts[3].toDoubleOrNull()
                      if (cs != null && sr != null && ss != null) {
                        clockSync.handlePong(cs, sr, ss)
                        val nowEmit = System.currentTimeMillis()
                        if (nowEmit - lastRttEmitAt >= 450L) {
                          lastRttEmitAt = nowEmit
                          emitEvent("wj:clock", mapOf(
                            "rttMs" to (clockSync.rttMs ?: 0.0),
                            "bestRttMs" to (clockSync.bestRttMs ?: 0.0),
                            "jitterMs" to clockSync.jitterMs,
                            "offsetMs" to clockSync.offsetMs,
                          ))
                        }
                      }
                    }
                  }
                }
              } else if (len >= 28) {
                if (!udpVerified) {
                  udpVerified = true
                  sendJson(JSONObject().put("type", "udp:active"))
                }
                if (role != "host" && player.isEnabled()) {
                  player.pushPacketBytes(buf.copyOf(len))
                }
              }
            } catch (_: Exception) {
              if (ds.isClosed || udpSocket !== ds) break
            }
          }
        }, "WaveJamOfflineUdpClient").apply {
          isDaemon = true
          start()
        }
        val cid = clientId
        if (!cid.isNullOrEmpty()) {
          val reg = "WJR:$cid".toByteArray(Charsets.UTF_8)
          ds.send(DatagramPacket(reg, reg.size, addr, udpPort))
        }
      } catch (_: Exception) {
      }
    }
    handler.removeCallbacks(udpWatchdogRunnable)
    handler.postDelayed(udpWatchdogRunnable, 600L)
  }

  private fun stopOfflineUdpTransport() {
    handler.removeCallbacks(udpWatchdogRunnable)
    udpVerified = false
    remoteUdpPort = 0
    lastUdpRxWallMs = 0L
    udpDestAddr = null
    val ds = udpSocket
    udpSocket = null
    try { ds?.close() } catch (_: Exception) {}
    udpRxThread?.interrupt()
    udpRxThread = null
  }

  private fun handleControlText(rawText: String) {
    val msg = try {
      JSONObject(rawText)
    } catch (_: Exception) {
      return
    }
    val type = msg.optString("type", "")
    when (type) {
      "hello" -> {
        clientId = msg.optString("clientId", "")
        val hp = msg.optInt("udpPort", 0)
        if (hp > 0) remoteUdpPort = hp
        emitEvent("wj:hello", mapOf("clientId" to (clientId ?: "")))
      }
      "sync:pong" -> {
        clockSync.handlePong(
          msg.optDouble("clientSendMs"),
          msg.optDouble("serverRecvMs"),
          msg.optDouble("serverSendMs"),
        )
        emitClockSnapshotIfDue()
      }
      "rtc:offer", "rtc:answer", "rtc:ice" -> {
        rtcManager.handleSignal(type, msg)
      }
      "room:joined" -> {
        role = msg.optString("role", "listener")
        if (msg.has("hostToken")) hostToken = msg.optString("hostToken", "")
        val room = msg.optJSONObject("room")
        if (room != null) {
          val offlineFlag = room.optBoolean("offline", currentServerUrl.startsWith("ws://", ignoreCase = true))
          isOnlineMode = !offlineFlag
          player.offlineDirectSync = offlineFlag
          clockSync.lowLatencyLanMode = offlineFlag
          roomCode = room.optString("code")
          roomTitle = room.optString("title")
          targetLatencyMs = room.optInt("targetLatencyMs", if (offlineFlag) 0 else 480)
          player.updateTargetLatency(targetLatencyMs.toDouble())
          roomAutoSync = room.optBoolean("autoSync", true)
          player.autoSyncEnabled = roomAutoSync
          player.masterVolume = room.optDouble("masterVolume", 1.0).toFloat()
          syncPlayerSpatialFromRoom(room)
          val sc = room.optJSONObject("streamConfig")
          if (sc != null) {
            remoteStreamCodec = sc.optString("codec", remoteStreamCodec)
            player.offlineSourceType = sc.optString("sourceType", "system")
            remoteSourceType = player.offlineSourceType
            remoteStreamActive = sc.optBoolean("active", false)
            remoteNowPlaying = sc.optString("nowPlaying", "")
            if (sc.has("artworkData")) {
              updateRemoteArtwork(sc.optString("artworkData", ""))
            }
            lastConfigGeneration = sc.optInt("generation", -1)
          }
          val roomUdp = room.optInt("udpPort", remoteUdpPort)
          if (offlineFlag && role == "host") {
            clockSync.lockLocalHost()
            emitClockSnapshotIfDue(force = true)
          } else if (offlineFlag && role != "host" && roomUdp > 0) {
            startOfflineUdpTransport(roomUdp)
          }
          updateOnlinePeersFromRoom(room)
          syncFloatingOverlay()
        }
        acquireRoomKeepAlive()
        if (!isCapturing && !player.isEnabled()) {
          startRoomKeepAliveService(if (role == "host") "Hosting ${roomTitle ?: "jam room"}" else "Connected to ${roomTitle ?: "jam room"}")
        }
        emitEvent("wj:room", mapOf("json" to rawText))
        if (role != "host" && player.isEnabled()) {
          player.resetBuffer()
        }
        if (role == "host" && isCapturing) {
          broadcastStreamConfig()
        }
      }
      "room:state" -> {
        val room = msg.optJSONObject("room")
        if (room != null) {
          val offlineFlag = room.optBoolean("offline", currentServerUrl.startsWith("ws://", ignoreCase = true))
          isOnlineMode = !offlineFlag
          player.offlineDirectSync = offlineFlag
          clockSync.lowLatencyLanMode = offlineFlag
          roomCode = room.optString("code")
          roomTitle = room.optString("title")
          targetLatencyMs = room.optInt("targetLatencyMs", if (offlineFlag) 0 else 480)
          player.updateTargetLatency(targetLatencyMs.toDouble())
          roomAutoSync = room.optBoolean("autoSync", roomAutoSync)
          player.autoSyncEnabled = roomAutoSync
          player.masterVolume = room.optDouble("masterVolume", 1.0).toFloat()
          syncPlayerSpatialFromRoom(room)
          val sc = room.optJSONObject("streamConfig")
          if (sc != null) {
            remoteStreamCodec = sc.optString("codec", remoteStreamCodec)
            player.offlineSourceType = sc.optString("sourceType", player.offlineSourceType)
            remoteSourceType = player.offlineSourceType
            val prevActive = remoteStreamActive
            remoteStreamActive = sc.optBoolean("active", remoteStreamActive)
            val np = sc.optString("nowPlaying", "")
            val metaChanged = np != remoteNowPlaying || prevActive != remoteStreamActive
            if (np != remoteNowPlaying) {
              remoteNowPlaying = np
              refreshCaptureServiceMedia()
            }
            if (sc.has("artworkData")) {
              updateRemoteArtwork(sc.optString("artworkData", ""))
            }
            if (metaChanged && role != "host") {
              syncFloatingOverlay()
            }
          }
          updateOnlinePeersFromRoom(room)
        }
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:left" -> {
        roomCode = null
        role = null
        remoteStreamActive = false
        remoteNowPlaying = ""
        remoteSourceType = "none"
        remoteArtworkData = ""
        remoteArtworkBitmap = null
        roomMemberCount = 1
        lastConfigGeneration = -1
        floatingOverlay.hide()
        receiverIsland.hide(reset = true)
        stopOfflineUdpTransport()
        resetP2pState()
        player.disable()
        player.setSpatialMode("stereo")
        partyController.silence()
        stopCaptureService(keepRoomAlive = false)
        releaseRoomKeepAlive()
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:disbanded" -> {
        roomCode = null
        role = null
        remoteStreamActive = false
        remoteNowPlaying = ""
        remoteSourceType = "none"
        remoteArtworkData = ""
        remoteArtworkBitmap = null
        roomMemberCount = 1
        lastConfigGeneration = -1
        floatingOverlay.hide()
        receiverIsland.hide(reset = true)
        stopOfflineUdpTransport()
        resetP2pState()
        player.disable()
        player.setSpatialMode("stereo")
        partyController.silence()
        stopCaptureService(keepRoomAlive = false)
        releaseRoomKeepAlive()
        emitEvent("wj:disbanded", mapOf(
          "message" to msg.optString("message", "This room has been disbanded by the host.")
        ))
      }
      "room:error" -> {
        emitEvent("wj:error", mapOf(
          "code" to msg.optString("code", "ROOM_ERROR"),
          "message" to msg.optString("message", "Room error"),
        ))
      }
      "host:stream-config" -> {
        targetLatencyMs = msg.optInt("targetLatencyMs", targetLatencyMs)
        player.updateTargetLatency(targetLatencyMs.toDouble())
        val offlineFlag = msg.optBoolean("offline", currentServerUrl.startsWith("ws://", ignoreCase = true))
        isOnlineMode = !offlineFlag
        player.offlineDirectSync = offlineFlag
        clockSync.lowLatencyLanMode = offlineFlag
        val wasActive = remoteStreamActive
        remoteStreamActive = true
        lastUdpRxWallMs = System.currentTimeMillis()
        val sc = msg.optJSONObject("streamConfig")
        remoteStreamCodec = sc?.optString("codec") ?: msg.optString("codec", remoteStreamCodec)
        remoteSourceType = sc?.optString("sourceType") ?: msg.optString("sourceType", player.offlineSourceType)
        player.offlineSourceType = remoteSourceType
        val nextGen = sc?.optInt("generation", lastConfigGeneration) ?: msg.optInt("generation", lastConfigGeneration)
        val nextNp = sc?.optString("nowPlaying") ?: msg.optString("nowPlaying", remoteNowPlaying)
        val nextArt = sc?.optString("artworkData") ?: msg.optString("artworkData", "")
        val cfgReason = msg.optString("reason", sc?.optString("reason", "") ?: "")
        val genChanged = !wasActive || nextGen != lastConfigGeneration
        lastConfigGeneration = nextGen
        if (nextNp != remoteNowPlaying || genChanged) {
          remoteNowPlaying = nextNp
          if (role != "host") refreshCaptureServiceMedia()
        }
        updateRemoteArtwork(nextArt)
        if (role != "host") syncFloatingOverlay()
        if (wasActive && genChanged && role != "host" && player.isEnabled()) {
          player.onStreamGenerationRestarted(clearCushion = !isOnlineMode)
        }
        val cfgUdp = msg.optInt("udpPort", remoteUdpPort)
        if (offlineFlag && role != "host") {
          if (cfgUdp > 0) startOfflineUdpTransport(cfgUdp)
          if (genChanged || !udpVerified) {
            clockSync.recalibrateBurst()
          }
        }
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:target-latency" -> {
        targetLatencyMs = msg.optInt("targetLatencyMs", if (!isOnlineMode) 0 else 480)
        player.updateTargetLatency(targetLatencyMs.toDouble())
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:master-volume" -> {
        player.masterVolume = msg.optDouble("masterVolume", 1.0).toFloat()
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:spatial-split" -> {
        val myId = clientId ?: ""
        val assignments = msg.optJSONObject("assignments")
        val nextForMe = when {
          myId.isNotEmpty() && assignments != null && assignments.has(myId) -> assignments.optString(myId, "stereo")
          myId.isNotEmpty() && msg.optString("targetId", "") == myId -> msg.optString("spatialMode", "stereo")
          else -> null
        }
        val effectiveMode = if (nextForMe != null) player.setSpatialMode(nextForMe) else player.spatialMode
        emitEvent("wj:spatial", mapOf(
          "json" to rawText,
          "mySpatialMode" to effectiveMode,
          "updatedMe" to (nextForMe != null),
          "byHost" to msg.optBoolean("byHost", false),
          "preset" to msg.optString("preset", ""),
        ))
      }
      "room:auto-sync" -> {
        val enabled = msg.optBoolean("autoSync", true)
        roomAutoSync = enabled
        player.autoSyncEnabled = enabled
        if (enabled && player.isEnabled()) {
          activeClock().ping()
          player.requestRealtimeAudit()
        }
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "host:stream-stop" -> {
        remoteStreamActive = false
        remoteNowPlaying = ""
        remoteSourceType = "none"
        updateRemoteArtwork("")
        lastConfigGeneration = -1
        if (role != "host") {
          player.resetBuffer()
          refreshCaptureServiceMedia()
          syncFloatingOverlay()
        }
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:network-advisory" -> {
        if (role == "host" && isCapturing) {
          val q = msg.optString("quality", "good")
          val sug = if (msg.isNull("suggestedCodec")) null else msg.optString("suggestedCodec")
          maybeAdaptQuality(q, sug)
        }
      }
      "jam:reaction" -> {
        emitEvent("wj:reaction", mapOf(
          "emoji" to msg.optString("emoji", "🔥"),
          "fromName" to msg.optString("fromName", ""),
        ))
      }
      "jam:chat" -> {
        emitEvent("wj:chat", mapOf(
          "fromName" to msg.optString("fromName", "User"),
          "text" to msg.optString("text", ""),
        ))
      }
    }
  }

  fun resolveInitialCodec(selection: String, isOnline: Boolean): String {
    autoAdaptMode = selection == "auto"
    if (selection != "auto") {
      return JamProtocol.getProfile(selection).id
    }
    val rtt = clockSync.rttMs ?: 0.0
    if (rtt >= 220.0) return "adpcm-low"
    if (isOnline || rtt >= 110.0) return "adpcm-eco"
    return "adpcm"
  }

  private fun isLocalHostMode(): Boolean = !isOnlineMode && role == "host"

  fun onHostObstacleRecovered(reopenStream: Boolean = true): Int {
    val nextGen = nextCaptureGeneration()
    if (!isLocalHostMode()) {
      clockSync.recalibrateBurst(resetSamples = false)
    }
    if (player.isEnabled()) {
      player.recoverAfterObstacle(reopenStream = reopenStream)
    }
    if (isCapturing) {
      broadcastStreamConfig(reason = if (reopenStream) "recover" else "adapt")
    }
    return nextGen
  }

  private fun syncPlayerSpatialFromRoom(room: JSONObject) {
    val myId = clientId ?: return
    val members = room.optJSONArray("members") ?: return
    for (i in 0 until members.length()) {
      val m = members.optJSONObject(i) ?: continue
      if (m.optString("id", "") == myId) {
        val mode = m.optString("spatialMode", m.optJSONObject("stats")?.optString("spatialMode", "stereo") ?: "stereo")
        player.setSpatialMode(mode)
        return
      }
    }
  }

  fun setHostMemberSpatialMode(targetId: String, mode: String) {
    val sanitized = when (mode.trim().lowercase()) {
      "left", "right", "sub" -> mode.trim().lowercase()
      else -> "stereo"
    }
    if (targetId == clientId) {
      player.setSpatialMode(sanitized)
    }
    sendJson(
      JSONObject()
        .put("type", "host:spatial-split")
        .put("targetId", targetId)
        .put("spatialMode", sanitized)
    )
  }

  fun setHostSpatialBatch(assignments: Map<String, String>, preset: String = "") {
    if (assignments.isEmpty()) return
    val obj = JSONObject()
    val myId = clientId ?: ""
    for ((memberId, rawMode) in assignments) {
      val sanitized = when (rawMode.trim().lowercase()) {
        "left", "right", "sub" -> rawMode.trim().lowercase()
        else -> "stereo"
      }
      obj.put(memberId, sanitized)
      if (myId.isNotEmpty() && memberId == myId) {
        player.setSpatialMode(sanitized)
      }
    }
    sendJson(
      JSONObject()
        .put("type", "host:spatial-split")
        .put("assignments", obj)
        .put("preset", preset)
    )
  }

  fun setMySpatialMode(mode: String) {
    val normalized = player.setSpatialMode(mode)
    sendJson(
      JSONObject()
        .put("type", "client:spatial-mode")
        .put("spatialMode", normalized)
    )
  }

  fun setAutoSync(enabled: Boolean, asHost: Boolean) {
    player.autoSyncEnabled = enabled
    if (enabled && player.isEnabled()) {
      activeClock().ping()
      if (!isOnlineMode) {
        player.requestRealtimeAudit()
      }
    }
    if (asHost && role == "host") {
      roomAutoSync = enabled
      sendJson(JSONObject().put("type", "host:auto-sync").put("autoSync", enabled))
    }
    handler.post {
      emitEvent("wj:telemetry", mapOf(
        "status" to player.latestStatus,
        "syncErrorMs" to player.latestSyncErrorMs,
        "bufferMs" to player.latestBufferedMs,
        "rttMs" to (displayedRttMs() ?: -1.0),
        "jitterMs" to displayedJitterMs(),
        "engine" to activeEngineLabel(),
        "autoSync" to player.autoSyncEnabled,
        "resyncCount" to player.autoResyncCount,
        "lastResyncAtMs" to player.lastResyncAtMs.toDouble(),
      ))
    }
  }

  fun resyncNow() {
    clockSync.recalibrateBurst()
    if (isOnlineMode && p2pActive) {
      p2pClockSync.recalibrateBurst()
    }
    player.requestManualResync()
    handler.postDelayed({
      if (player.isEnabled()) {
        player.requestManualResync()
      }
      if (isUiForeground) {
        emitEvent("wj:telemetry", mapOf(
          "status" to player.latestStatus,
          "syncErrorMs" to player.latestSyncErrorMs,
          "bufferMs" to player.latestBufferedMs,
          "rttMs" to (displayedRttMs() ?: -1.0),
          "jitterMs" to displayedJitterMs(),
          "engine" to activeEngineLabel(),
          "autoSync" to player.autoSyncEnabled,
          "resyncCount" to player.autoResyncCount,
          "lastResyncAtMs" to player.lastResyncAtMs.toDouble(),
        ))
      }
    }, 240L)
  }

  fun setCodec(codecSelection: String, isOnline: Boolean = false) {
    isOnlineMode = isOnline
    player.offlineDirectSync = !isOnline
    selectedCodec = codecSelection
    val nextEffective = resolveInitialCodec(codecSelection, isOnline)
    if (nextEffective != effectiveCodec) {
      effectiveCodec = nextEffective
      currentGeneration = generationGen.incrementAndGet() and 0xffff
      if (currentGeneration == 0) currentGeneration = 1
      generationDirty.set(true)
      if (isOnlineMode && role == "host" && ::rtcManager.isInitialized) {
        if (onlineListenerIds.size > maxOnlineP2pPeers() && (p2pActive || p2pHandoffUntilWallMs <= System.currentTimeMillis())) {
          p2pHandoffUntilWallMs = System.currentTimeMillis() + 600L
          handler.removeCallbacks(onlineP2pHandoffCloseRunnable)
          handler.postDelayed(onlineP2pHandoffCloseRunnable, 600L)
        }
        updateHostP2pStatus()
      }
      if (isCapturing) {
        broadcastStreamConfig()
      }
    }
  }

  private fun maybeAdaptQuality(quality: String, suggested: String?) {
    if (!autoAdaptMode || !isCapturing) return
    val now = System.currentTimeMillis()
    val ladder = JamProtocol.ADAPTIVE_LADDER
    val idx = ladder.indexOf(effectiveCodec).let { if (it >= 0) it else 0 }

    if (quality == "poor" || quality == "moderate") {
      lastPoorNetworkAt = now
      if (now - lastAdaptAt < 10000L) return
      // Step down gently one codec notch at a time instead of jumping abruptly to 16kHz mono
      val nextIdx = (idx + 1).coerceAtMost(ladder.lastIndex)
      if (nextIdx > idx) {
        if (ladder[nextIdx] == "adpcm-ultra" && quality != "poor") return
        lastAdaptAt = now
        effectiveCodec = ladder[nextIdx]
        currentGeneration = generationGen.incrementAndGet() and 0xffff
        if (currentGeneration == 0) currentGeneration = 1
        generationDirty.set(true)
        broadcastStreamConfig(reason = "adapt")
        val p = JamProtocol.getProfile(effectiveCodec)
        emitEvent("wj:advisory", mapOf("message" to "Auto-adapted stream to ${p.label} for smooth sync"))
      }
    } else if (quality == "good" && idx > 0) {
      if (now - lastPoorNetworkAt > 36000L && now - lastAdaptAt > 24000L) {
        lastAdaptAt = now
        effectiveCodec = ladder[idx - 1]
        currentGeneration = generationGen.incrementAndGet() and 0xffff
        if (currentGeneration == 0) currentGeneration = 1
        generationDirty.set(true)
        broadcastStreamConfig(reason = "adapt")
      }
    }
  }

  fun nextCaptureGeneration(): Int {
    currentGeneration = generationGen.incrementAndGet() and 0xffff
    if (currentGeneration == 0) currentGeneration = 1
    generationDirty.set(false)
    return currentGeneration
  }

  fun consumeGenerationReset(): Boolean = generationDirty.getAndSet(false)

  fun onCaptureStarted(sourceType: String, title: String, srcSampleRate: Int) {
    isCapturing = true
    captureMuted = false
    filePausedState = false
    captureSourceType = sourceType
    var effectiveTitle = title
    var artData = ""
    var artBmp: Bitmap? = null
    if (sourceType == "system") {
      WaveJamNotificationListenerService.refreshNow(appContext)
      val snap = externalMediaSnapshot ?: WaveJamNotificationListenerService.latestSnapshot
      if (snap != null) {
        externalMediaSnapshot = snap
        val formatted = snap.formatNowPlaying()
        if (formatted.isNotBlank()) effectiveTitle = formatted
        artData = snap.artworkUri
        artBmp = snap.artwork
      }
    }
    captureNowPlaying = effectiveTitle
    captureArtworkData = artData
    captureArtworkBitmap = artBmp
    player.offlineDirectSync = !isOnlineMode
    player.offlineSourceType = sourceType
    if (sourceType == "file") {
      if (hostFileMonitor && !player.isEnabled()) {
        player.updateTargetLatency(targetLatencyMs.toDouble())
        player.enable()
      }
    } else if (role == "host" && player.isEnabled()) {
      player.disable()
    }
    broadcastStreamConfig(srcSampleRate)
    refreshCaptureServiceMedia()
    syncFloatingOverlay()
    emitEvent("wj:capture", mapOf(
      "active" to true,
      "muted" to false,
      "sourceType" to sourceType,
      "nowPlaying" to effectiveTitle,
      "artworkData" to artData,
    ))
  }

  fun onCaptureStopped(reason: String) {
    val wasFile = captureSourceType == "file"
    isCapturing = false
    captureMuted = false
    filePausedState = false
    captureSourceType = "none"
    captureNowPlaying = ""
    captureArtworkData = ""
    captureArtworkBitmap = null
    floatingOverlay.hide()
    if (!player.isEnabled()) {
      partyController.silence()
    }
    if (wasFile && role == "host" && player.isEnabled()) {
      player.disable()
    }
    sendJson(JSONObject().put("type", "host:stream-stop"))
    emitEvent("wj:capture", mapOf(
      "active" to false,
      "muted" to false,
      "sourceType" to "none",
      "nowPlaying" to "",
      "artworkData" to "",
      "reason" to reason,
    ))
  }

  fun onFileTrackMetaExtracted(title: String, artist: String, artBmp: Bitmap?, artData: String) {
    if (!isCapturing || captureSourceType != "file") return
    var nextNp = captureNowPlaying
    if (title.isNotBlank() && artist.isNotBlank()) {
      nextNp = "$title — $artist"
    } else if (title.isNotBlank()) {
      nextNp = title
    }
    val changed = nextNp != captureNowPlaying || artData != captureArtworkData
    captureArtworkBitmap = artBmp
    if (artData.isNotEmpty()) captureArtworkData = artData
    if (nextNp.isNotBlank()) captureNowPlaying = nextNp
    if (changed) {
      broadcastStreamConfig(48000)
      emitEvent("wj:capture", mapOf(
        "active" to true,
        "muted" to captureMuted,
        "sourceType" to "file",
        "nowPlaying" to captureNowPlaying,
        "artworkData" to captureArtworkData,
      ))
    }
    syncFloatingOverlay()
  }

  fun onExternalMediaChanged(snapshot: WaveJamNotificationListenerService.MediaSnapshot) {
    externalMediaSnapshot = snapshot
    val formatted = snapshot.formatNowPlaying()
    emitEvent("wj:media-metadata", mapOf(
      "title" to snapshot.title,
      "artist" to snapshot.artist,
      "album" to snapshot.album,
      "sourceApp" to snapshot.sourceApp,
      "playing" to snapshot.playing,
      "formatted" to formatted,
      "artworkUri" to snapshot.artworkUri,
      "enabled" to WaveJamNotificationListenerService.isNotificationAccessEnabled(appContext),
    ))
    if (isCapturing && captureSourceType == "system") {
      val nextNp = formatted.ifBlank { "Phone Device Audio" }
      val nextArt = snapshot.artworkUri
      captureArtworkBitmap = snapshot.artwork
      if (nextNp != captureNowPlaying || nextArt != captureArtworkData) {
        captureNowPlaying = nextNp
        captureArtworkData = nextArt
        broadcastStreamConfig(48000)
        emitEvent("wj:capture", mapOf(
          "active" to true,
          "muted" to captureMuted,
          "sourceType" to "system",
          "nowPlaying" to nextNp,
          "artworkData" to nextArt,
        ))
      }
      refreshCaptureServiceMedia()
      syncFloatingOverlay()
    }
  }

  fun onExternalMediaCleared() {
    externalMediaSnapshot = null
    emitEvent("wj:media-metadata", mapOf(
      "title" to "",
      "artist" to "",
      "album" to "",
      "sourceApp" to "",
      "playing" to false,
      "formatted" to "",
      "artworkUri" to "",
      "enabled" to WaveJamNotificationListenerService.isNotificationAccessEnabled(appContext),
    ))
    if (isCapturing && captureSourceType == "system" && (captureNowPlaying != "Phone Device Audio" || captureArtworkData.isNotEmpty())) {
      captureNowPlaying = "Phone Device Audio"
      captureArtworkData = ""
      captureArtworkBitmap = null
      broadcastStreamConfig(48000)
      emitEvent("wj:capture", mapOf(
        "active" to true,
        "muted" to captureMuted,
        "sourceType" to "system",
        "nowPlaying" to "Phone Device Audio",
        "artworkData" to "",
      ))
      refreshCaptureServiceMedia()
      syncFloatingOverlay()
    }
  }

  fun handleLockScreenAction(action: String) {
    when (action) {
      WaveJamCaptureService.ACTION_TOGGLE_PLAY -> {
        if (isCapturing && captureSourceType == "file") {
          val nextPaused = !filePausedState
          filePausedState = nextPaused
          WaveJamCaptureService.activeInstance?.setFilePaused(nextPaused)
          refreshCaptureServiceMedia()
          syncFloatingOverlay()
          emitEvent("wj:media-action", mapOf("action" to "toggle-file-pause", "paused" to nextPaused))
        } else if (isCapturing) {
          val nextMuted = !captureMuted
          captureMuted = nextMuted
          refreshCaptureServiceMedia()
          syncFloatingOverlay()
          emitEvent("wj:capture", mapOf(
            "active" to true,
            "muted" to nextMuted,
            "sourceType" to captureSourceType,
            "nowPlaying" to captureNowPlaying,
          ))
          emitEvent("wj:media-action", mapOf("action" to "toggle-capture-mute", "muted" to nextMuted))
        } else if (role != "host" && roomCode != null) {
          if (!player.isEnabled()) {
            player.enable()
            player.muted = false
            refreshCaptureServiceMedia()
            syncFloatingOverlay()
            emitEvent("wj:media-action", mapOf("action" to "enable-receiver-audio", "muted" to false))
          } else {
            val nextMuted = !player.muted
            player.muted = nextMuted
            refreshCaptureServiceMedia()
            syncFloatingOverlay()
            emitEvent("wj:media-action", mapOf("action" to "toggle-receiver-mute", "muted" to nextMuted))
          }
        }
      }
      WaveJamCaptureService.ACTION_PREV -> {
        emitEvent("wj:media-action", mapOf("action" to "prev"))
      }
      WaveJamCaptureService.ACTION_NEXT -> {
        emitEvent("wj:media-action", mapOf("action" to "next"))
      }
      WaveJamCaptureService.ACTION_RESYNC -> {
        resyncNow()
        emitEvent("wj:media-action", mapOf("action" to "resync"))
      }
    }
  }

  fun refreshCaptureServiceMedia() {
    WaveJamCaptureService.activeInstance?.refreshMediaFromCoordinator()
  }

  fun onCaptureError(message: String) {
    isCapturing = false
    emitEvent("wj:error", mapOf("code" to "CAPTURE_ERROR", "message" to message))
  }

  fun broadcastStreamConfig(baseRate: Int = 48000, reason: String = "") {
    if (!isCapturing) return
    val p = JamProtocol.getProfile(effectiveCodec)
    val effRate = (baseRate.toDouble() / p.downsampleFactor).toInt().coerceAtLeast(8000)
    val msg = JSONObject()
      .put("type", "host:stream-config")
      .put("generation", currentGeneration)
      .put("codec", p.id)
      .put("sampleRate", effRate)
      .put("channels", p.channels)
      .put("sourceType", captureSourceType)
      .put("nowPlaying", captureNowPlaying)
      .put("artworkData", captureArtworkData)
      .put("targetLatencyMs", targetLatencyMs)
    if (reason.isNotEmpty()) {
      msg.put("reason", reason)
    }
    sendJson(msg)
  }

  fun emitCaptureLevels(peak: Float, bins: FloatArray) {
    if (!isCapturing) return
    if (isUiForeground) {
      emitLevelsEvent(peak, bins)
    } else if (shouldFeedHostFloatingLevels() && bins.size >= 4) {
      var b0 = 0f
      var b1 = 0f
      var b2 = 0f
      var b3 = 0f
      val step = (bins.size / 4).coerceAtLeast(1)
      for (i in bins.indices) {
        val v = bins[i]
        when (i / step) {
          0 -> if (v > b0) b0 = v
          1 -> if (v > b1) b1 = v
          2 -> if (v > b2) b2 = v
          else -> if (v > b3) b3 = v
        }
      }
      hostWaveBars4[0] = b0
      hostWaveBars4[1] = b1
      hostWaveBars4[2] = b2
      hostWaveBars4[3] = b3
      floatingOverlay.updateWaveformLevels(hostWaveBars4)
    }
  }

  private fun emitLevelsEvent(peak: Float, bins: FloatArray) {
    if (!isUiForeground) return
    val copy = bins.copyOf()
    handler.post {
      if (!isUiForeground) return@post
      emitEvent("wj:levels", mapOf(
        "peak" to peak.toDouble(),
        "bins" to copy,
      ))
    }
  }

  fun emitFileProgress(title: String, posSec: Double, durationSec: Double, playing: Boolean, ended: Boolean) {
    if (!isUiForeground && !ended) return
    emitEvent("wj:file-progress", mapOf(
      "title" to title,
      "positionSec" to posSec,
      "durationSec" to durationSec,
      "playing" to playing,
      "ended" to ended,
    ))
  }

  fun startFileCaptureService(uriStr: String, title: String) {
    val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
      action = WaveJamCaptureService.ACTION_START_FILE
      putExtra(WaveJamCaptureService.EXTRA_FILE_URI, uriStr)
      putExtra(WaveJamCaptureService.EXTRA_FILE_TITLE, title)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      appContext.startForegroundService(i)
    } else {
      appContext.startService(i)
    }
  }

  fun setFilePaused(paused: Boolean) {
    filePausedState = paused
    if (paused) partyController.silence()
    WaveJamCaptureService.activeInstance?.setFilePaused(paused)
    refreshCaptureServiceMedia()
    syncFloatingOverlay()
  }

  fun seekFileSeconds(sec: Double) {
    WaveJamCaptureService.activeInstance?.seekFileSeconds(sec)
  }

  fun setHostFileMonitorEnabled(enabled: Boolean) {
    hostFileMonitor = enabled
    if (role == "host" && isCapturing && captureSourceType == "file") {
      if (enabled) {
        player.updateTargetLatency(targetLatencyMs.toDouble())
        player.enable()
      } else {
        player.disable()
      }
    }
  }

  fun startMicCaptureService() {
    val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
      action = WaveJamCaptureService.ACTION_START_MIC
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      appContext.startForegroundService(i)
    } else {
      appContext.startService(i)
    }
  }

  fun startSystemCaptureService(resultCode: Int, data: Intent) {
    val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
      action = WaveJamCaptureService.ACTION_START_SYSTEM
      putExtra(WaveJamCaptureService.EXTRA_RESULT_CODE, resultCode)
      putExtra(WaveJamCaptureService.EXTRA_RESULT_DATA, data)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      appContext.startForegroundService(i)
    } else {
      appContext.startService(i)
    }
  }

  fun stopCaptureService(keepRoomAlive: Boolean = false) {
    if (WaveJamCaptureService.activeInstance == null) return
    try {
      val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
        action = if (keepRoomAlive) {
          WaveJamCaptureService.ACTION_STOP_CAPTURE_ONLY
        } else {
          WaveJamCaptureService.ACTION_STOP
        }
        if (keepRoomAlive) {
          putExtra(
            WaveJamCaptureService.EXTRA_SUBTITLE,
            if (role == "host") "Hosting ${roomTitle ?: "jam room"}" else "Connected to ${roomTitle ?: "jam room"}",
          )
        }
      }
      appContext.startService(i)
    } catch (_: Exception) {
    }
  }
}
