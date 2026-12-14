package com.wavejammobile

import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.InetAddress
import java.net.Socket
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.net.SocketFactory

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

  private val client = OkHttpClient.Builder()
    .pingInterval(15, TimeUnit.SECONDS)
    .connectTimeout(12, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .build()

  private val handler = Handler(Looper.getMainLooper())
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
  @Volatile var captureMuted: Boolean = false
  @Volatile var inputGain: Float = 1.4f
  @Volatile var selectedCodec: String = "adpcm"
  @Volatile var effectiveCodec: String = "adpcm"
  @Volatile var autoAdaptMode: Boolean = false
  @Volatile var isOnlineMode: Boolean = true
  @Volatile var currentGeneration: Int = 1
  @Volatile var targetLatencyMs: Int = 80
  @Volatile var hostFileMonitor: Boolean = true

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
  private var offlineWifiLock: WifiManager.WifiLock? = null

  val clockSync: ClockSyncClient = ClockSyncClient { clientSendMs ->
    val msg = JSONObject()
    msg.put("type", "sync:ping")
    msg.put("clientSendMs", clientSendMs)
    sendJson(msg)
  }

  val player: WaveJamPlayerEngine = WaveJamPlayerEngine(
    appContext = appContext,
    clockSync = clockSync,
    onStats = { status, errMs, bufMs ->
      handler.post {
        emitEvent("wj:telemetry", mapOf(
          "status" to status,
          "syncErrorMs" to errMs,
          "bufferMs" to bufMs,
          "rttMs" to (clockSync.rttMs ?: -1.0),
          "jitterMs" to clockSync.jitterMs,
        ))
      }
    },
    onLevels = { peak, bins ->
      if (!isCapturing || (captureSourceType != "file" && player.isEnabled())) {
        emitLevelsEvent(peak, bins)
      }
    }
  )

  private val statsRunnable = object : Runnable {
    override fun run() {
      val code = roomCode
      if (ws != null && code != null) {
        val msg = JSONObject().put("type", "client:stats")
        clockSync.rttMs?.let { msg.put("rttMs", it) }
        if (role != "host") {
          msg.put("syncErrorMs", if (player.isEnabled()) player.latestSyncErrorMs else JSONObject.NULL)
          msg.put("bufferMs", if (player.isEnabled()) player.latestBufferedMs else JSONObject.NULL)
          msg.put("trimMs", player.deviceTrimMs.toInt())
          msg.put("status", if (player.isEnabled()) player.latestStatus else "awaiting-tap")
          if (!isOnlineMode && player.isEnabled()) {
            msg.put("cushionMs", player.latestAutoCushionMs)
          }
        } else {
          msg.put("status", if (isCapturing) "broadcasting" else "ready")
        }
        sendJson(msg)
      }
      handler.postDelayed(this, 2000L)
    }
  }

  private val reconnectRunnable = Runnable {
    if (shouldReconnect && currentServerUrl.isNotEmpty()) {
      openSocket(currentServerUrl)
    }
  }

  init {
    shared = this
  }

  private fun acquireOfflineWifiLock() {
    if (offlineWifiLock != null) return
    try {
      val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        @Suppress("DEPRECATION")
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      offlineWifiLock = wm.createWifiLock(mode, "WaveJam::OfflineClockWifiLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseOfflineWifiLock() {
    try {
      offlineWifiLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    offlineWifiLock = null
  }

  fun connect(serverUrl: String) {
    val wsUrl = toWebSocketUrl(serverUrl)
    val offlineSocket = wsUrl.startsWith("ws://", ignoreCase = true)
    isOnlineMode = !offlineSocket
    player.offlineDirectSync = offlineSocket
    clockSync.lowLatencyLanMode = offlineSocket
    if (offlineSocket) acquireOfflineWifiLock() else releaseOfflineWifiLock()
    currentServerUrl = wsUrl
    shouldReconnect = true
    backoffMs = 1600L
    openSocket(wsUrl)
  }

  fun disconnect() {
    shouldReconnect = false
    handler.removeCallbacks(reconnectRunnable)
    handler.removeCallbacks(statsRunnable)
    clockSync.stop()
    player.disable()
    stopCaptureService()
    releaseOfflineWifiLock()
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

  private fun wrapLowLatencySocketFactory(base: SocketFactory): SocketFactory {
    fun tune(sock: Socket): Socket = sock.apply {
      try { tcpNoDelay = true } catch (_: Exception) {}
      try { trafficClass = 0x10 } catch (_: Exception) {}
    }
    return object : SocketFactory() {
      override fun createSocket(): Socket = tune(base.createSocket())
      override fun createSocket(host: String?, port: Int): Socket = tune(base.createSocket(host, port))
      override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket =
        tune(base.createSocket(host, port, localHost, localPort))
      override fun createSocket(host: InetAddress?, port: Int): Socket = tune(base.createSocket(host, port))
      override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
        tune(base.createSocket(address, port, localAddress, localPort))
    }
  }

  private fun selectSocketClient(wsUrl: String): OkHttpClient {
    if (!wsUrl.startsWith("ws://", ignoreCase = true)) {
      return client
    }
    val wifiNet = if (isRemoteOfflineLanUrl(wsUrl)) nsdBrowser.getWifiNetwork() else null
    val baseFactory = wifiNet?.socketFactory ?: SocketFactory.getDefault()
    return client.newBuilder().socketFactory(wrapLowLatencySocketFactory(baseFactory)).build()
  }

  private fun openSocket(wsUrl: String) {
    handler.removeCallbacks(reconnectRunnable)
    ws?.cancel()
    emitEvent("wj:connection", mapOf("status" to "connecting", "text" to "Connecting…"))

    val isLocalHostSocket = wsUrl.startsWith("ws://127.0.0.1", ignoreCase = true) ||
      wsUrl.startsWith("ws://localhost", ignoreCase = true)
    val req = Request.Builder().url(wsUrl).build()
    val activeClient = selectSocketClient(wsUrl)
    ws = activeClient.newWebSocket(req, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        if (webSocket !== ws) return
        backoffMs = 1600L
        emitEvent("wj:connection", mapOf("status" to "connected", "text" to "Connected"))
        if (isLocalHostSocket) {
          clockSync.lockLocalHost()
        } else {
          clockSync.start()
        }
        handler.removeCallbacks(statsRunnable)
        handler.postDelayed(statsRunnable, 2000L)
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (webSocket !== ws) return
        handleControlText(text)
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (webSocket !== ws) return
        if (role != "host" && player.isEnabled()) {
          player.pushPacketBytes(bytes.toByteArray())
        }
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (webSocket !== ws) return
        handleSocketDown()
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        if (webSocket !== ws) return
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
    clockSync.stop()
    handler.removeCallbacks(statsRunnable)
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
      return
    }
    val socket = ws ?: return
    if (socket.queueSize() > 48 * 1024L) {
      maybeAdaptQuality("poor", "adpcm-ultra")
      return
    }
    socket.send(bytes.toByteString(0, bytes.size))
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
        emitEvent("wj:hello", mapOf("clientId" to (clientId ?: "")))
      }
      "sync:pong" -> {
        clockSync.handlePong(
          msg.optDouble("clientSendMs"),
          msg.optDouble("serverRecvMs"),
          msg.optDouble("serverSendMs"),
        )
        val now = System.currentTimeMillis()
        if (now - lastRttEmitAt >= 450L) {
          lastRttEmitAt = now
          emitEvent("wj:clock", mapOf(
            "rttMs" to (clockSync.rttMs ?: 0.0),
            "bestRttMs" to (clockSync.bestRttMs ?: 0.0),
            "jitterMs" to clockSync.jitterMs,
            "offsetMs" to clockSync.offsetMs,
          ))
        }
      }
      "room:joined" -> {
        role = msg.optString("role", "listener")
        if (msg.has("hostToken")) hostToken = msg.optString("hostToken", "")
        val room = msg.optJSONObject("room")
        if (room != null) {
          val offlineFlag = room.optBoolean("offline", currentServerUrl.startsWith("ws://", ignoreCase = true))
          isOnlineMode = !offlineFlag
          player.offlineDirectSync = offlineFlag
          roomCode = room.optString("code")
          roomTitle = room.optString("title")
          targetLatencyMs = room.optInt("targetLatencyMs", 120)
          player.targetLatencyMs = targetLatencyMs.toDouble()
          player.masterVolume = room.optDouble("masterVolume", 1.0).toFloat()
          val sc = room.optJSONObject("streamConfig")
          if (sc != null) {
            player.offlineSourceType = sc.optString("sourceType", "system")
          }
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
          roomCode = room.optString("code")
          roomTitle = room.optString("title")
          targetLatencyMs = room.optInt("targetLatencyMs", 120)
          player.targetLatencyMs = targetLatencyMs.toDouble()
          player.masterVolume = room.optDouble("masterVolume", 1.0).toFloat()
          val sc = room.optJSONObject("streamConfig")
          if (sc != null) {
            player.offlineSourceType = sc.optString("sourceType", player.offlineSourceType)
          }
        }
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:left" -> {
        roomCode = null
        role = null
        player.disable()
        stopCaptureService()
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:disbanded" -> {
        roomCode = null
        role = null
        player.disable()
        stopCaptureService()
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
        player.targetLatencyMs = targetLatencyMs.toDouble()
        val offlineFlag = msg.optBoolean("offline", currentServerUrl.startsWith("ws://", ignoreCase = true))
        isOnlineMode = !offlineFlag
        player.offlineDirectSync = offlineFlag
        val sc = msg.optJSONObject("streamConfig")
        player.offlineSourceType = sc?.optString("sourceType") ?: msg.optString("sourceType", player.offlineSourceType)
        if (offlineFlag && role != "host") {
          clockSync.recalibrateBurst()
        }
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:target-latency" -> {
        targetLatencyMs = msg.optInt("targetLatencyMs", 120)
        player.targetLatencyMs = targetLatencyMs.toDouble()
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "room:master-volume" -> {
        player.masterVolume = msg.optDouble("masterVolume", 1.0).toFloat()
        emitEvent("wj:room", mapOf("json" to rawText))
      }
      "host:stream-stop" -> {
        if (role != "host") {
          player.resetBuffer()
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
    if (selection != "auto") return selection
    val rtt = clockSync.rttMs ?: 0.0
    if (rtt >= 260.0) return "adpcm-low"
    if (isOnline || rtt >= 130.0) return "adpcm-eco"
    return "adpcm"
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
      if (now - lastAdaptAt < 4000L) return
      var nextIdx = (idx + 1).coerceAtMost(ladder.lastIndex)
      if (quality == "poor" && suggested != null) {
        val sugIdx = ladder.indexOf(suggested)
        if (sugIdx > idx) nextIdx = (idx + 2).coerceAtMost(ladder.lastIndex).coerceAtMost(sugIdx)
      }
      if (nextIdx > idx) {
        lastAdaptAt = now
        effectiveCodec = ladder[nextIdx]
        currentGeneration = generationGen.incrementAndGet() and 0xffff
        if (currentGeneration == 0) currentGeneration = 1
        generationDirty.set(true)
        broadcastStreamConfig()
        val p = JamProtocol.getProfile(effectiveCodec)
        emitEvent("wj:advisory", mapOf("message" to "Auto-adapted stream to ${p.label} for smooth sync"))
      }
    } else if (quality == "good" && idx > 0) {
      if (now - lastPoorNetworkAt > 18000L && now - lastAdaptAt > 12000L) {
        lastAdaptAt = now
        effectiveCodec = ladder[idx - 1]
        currentGeneration = generationGen.incrementAndGet() and 0xffff
        if (currentGeneration == 0) currentGeneration = 1
        generationDirty.set(true)
        broadcastStreamConfig()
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
    captureSourceType = sourceType
    captureNowPlaying = title
    player.offlineDirectSync = !isOnlineMode
    player.offlineSourceType = sourceType
    if (sourceType == "file") {
      if (hostFileMonitor && !player.isEnabled()) {
        player.targetLatencyMs = targetLatencyMs.toDouble()
        player.enable()
      }
    } else if (role == "host" && player.isEnabled()) {
      player.disable()
    }
    broadcastStreamConfig(srcSampleRate)
    emitEvent("wj:capture", mapOf(
      "active" to true,
      "muted" to false,
      "sourceType" to sourceType,
      "nowPlaying" to title,
    ))
  }

  fun onCaptureStopped(reason: String) {
    val wasFile = captureSourceType == "file"
    isCapturing = false
    captureMuted = false
    captureSourceType = "none"
    captureNowPlaying = ""
    if (wasFile && role == "host" && player.isEnabled()) {
      player.disable()
    }
    sendJson(JSONObject().put("type", "host:stream-stop"))
    emitEvent("wj:capture", mapOf(
      "active" to false,
      "muted" to false,
      "sourceType" to "none",
      "nowPlaying" to "",
      "reason" to reason,
    ))
  }

  fun onCaptureError(message: String) {
    isCapturing = false
    emitEvent("wj:error", mapOf("code" to "CAPTURE_ERROR", "message" to message))
  }

  fun broadcastStreamConfig(baseRate: Int = 48000) {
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
      .put("targetLatencyMs", targetLatencyMs)
    sendJson(msg)
  }

  fun emitCaptureLevels(peak: Float, bins: FloatArray) {
    if (isCapturing) {
      emitLevelsEvent(peak, bins)
    }
  }

  private fun emitLevelsEvent(peak: Float, bins: FloatArray) {
    val copy = bins.copyOf()
    handler.post {
      emitEvent("wj:levels", mapOf(
        "peak" to peak.toDouble(),
        "bins" to copy.map { it.toDouble() },
      ))
    }
  }

  fun emitFileProgress(title: String, posSec: Double, durationSec: Double, playing: Boolean, ended: Boolean) {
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
    WaveJamCaptureService.activeInstance?.setFilePaused(paused)
  }

  fun seekFileSeconds(sec: Double) {
    WaveJamCaptureService.activeInstance?.seekFileSeconds(sec)
  }

  fun setHostFileMonitorEnabled(enabled: Boolean) {
    hostFileMonitor = enabled
    if (role == "host" && isCapturing && captureSourceType == "file") {
      if (enabled) {
        player.targetLatencyMs = targetLatencyMs.toDouble()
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

  fun stopCaptureService() {
    if (WaveJamCaptureService.activeInstance == null) return
    try {
      val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
        action = WaveJamCaptureService.ACTION_STOP
      }
      appContext.startService(i)
    } catch (_: Exception) {
    }
  }
}
