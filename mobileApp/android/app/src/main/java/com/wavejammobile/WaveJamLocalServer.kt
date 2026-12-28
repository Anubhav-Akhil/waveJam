package com.wavejammobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.Looper
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketAddress
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Embedded pure-Kotlin HTTP + RFC-6455 WebSocket server + NSD discovery helper for
 * completely offline Wi-Fi / Mobile Hotspot jams on Android without internet access.
 * Strictly isolated from Online Anywhere cloud connections.
 */
class WaveJamLocalServer(
  private val appContext: Context,
  private val onServerState: (running: Boolean, port: Int, ips: List<Map<String, String>>, error: String?) -> Unit,
) {
  companion object {
    const val SERVICE_TYPE = "_wavejam._tcp."
    const val DISCOVERY_UDP_PORT = 45889
    private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val MAX_BACKPRESSURE_BYTES = 128 * 1024
    private val CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  }

  private val running = AtomicBoolean(false)
  private var serverSocket: ServerSocket? = null
  private var acceptThread: Thread? = null
  private var beaconThread: Thread? = null
  private var udpAudioSocket: DatagramSocket? = null
  private var udpRxThread: Thread? = null
  private var udpTxThread: Thread? = null
  private val udpTxQueue = LinkedBlockingQueue<Pair<List<SocketAddress>, ByteArray>>(16)
  @Volatile var port: Int = 0
    private set
  @Volatile var udpAudioPort: Int = 0
    private set

  private val clients = ConcurrentHashMap<String, ClientConn>()
  private val clientMeta = ConcurrentHashMap<String, ClientMeta>()
  private val rooms = ConcurrentHashMap<String, OfflineRoom>()
  private val clientSeq = AtomicInteger(0)

  private val nsdManager by lazy {
    appContext.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
  }
  private var registrationListener: NsdManager.RegistrationListener? = null
  private var multicastLock: WifiManager.MulticastLock? = null

  private data class WsFrame(val isBinary: Boolean, val textBytes: ByteArray?, val binBytes: ByteArray?)

  private inner class ClientConn(val id: String, val socket: Socket, val out: OutputStream) {
    val closed = AtomicBoolean(false)
    val writeQueue = ArrayBlockingQueue<WsFrame>(240)
    val queuedBytes = AtomicInteger(0)
    val writeLock = Any()
    var writerThread: Thread? = null
    @Volatile var udpAddress: SocketAddress? = null
    @Volatile var udpConfirmed: Boolean = false
    @Volatile var p2pActive: Boolean = false

    fun sendFrameDirect(opcode: Int, payload: ByteArray) {
      val len = payload.size
      val headerLen = when {
        len < 126 -> 2
        len <= 65535 -> 4
        else -> 10
      }
      val frame = ByteArray(headerLen + len)
      frame[0] = (0x80 or (opcode and 0x0f)).toByte()
      when {
        len < 126 -> frame[1] = len.toByte()
        len <= 65535 -> {
          frame[1] = 126.toByte()
          frame[2] = ((len ushr 8) and 0xff).toByte()
          frame[3] = (len and 0xff).toByte()
        }
        else -> {
          frame[1] = 127.toByte()
          val l64 = len.toLong()
          for (idx in 0 until 8) {
            val shift = (7 - idx) * 8
            frame[2 + idx] = ((l64 ushr shift) and 0xffL).toByte()
          }
        }
      }
      if (len > 0) {
        System.arraycopy(payload, 0, frame, headerLen, len)
      }
      synchronized(writeLock) {
        out.write(frame)
        out.flush()
      }
    }

    fun enqueueText(json: String) {
      if (closed.get()) return
      val data = json.toByteArray(Charsets.UTF_8)
      queuedBytes.addAndGet(data.size)
      if (!writeQueue.offer(WsFrame(false, data, null))) {
        // Evict oldest binary packet if queue is saturated so control messages never drop
        var dropped: WsFrame? = null
        for (item in writeQueue) {
          if (item.isBinary && writeQueue.remove(item)) {
            dropped = item
            queuedBytes.addAndGet(-(item.binBytes?.size ?: 0))
            break
          }
        }
        if (dropped == null || !writeQueue.offer(WsFrame(false, data, null))) {
          queuedBytes.addAndGet(-data.size)
        }
      }
    }

    fun enqueueBinary(data: ByteArray): Boolean {
      if (closed.get()) return false
      if (queuedBytes.get() > MAX_BACKPRESSURE_BYTES) {
        return false
      }
      queuedBytes.addAndGet(data.size)
      if (!writeQueue.offer(WsFrame(true, null, data))) {
        queuedBytes.addAndGet(-data.size)
        return false
      }
      return true
    }

    fun close() {
      if (!closed.compareAndSet(false, true)) return
      writeQueue.clear()
      try {
        socket.close()
      } catch (_: Exception) {
      }
      writerThread?.interrupt()
    }
  }

  private data class ClientStats(
    var rttMs: Double? = null,
    var syncErrorMs: Double? = null,
    var bufferMs: Double? = null,
    var trimMs: Double = 0.0,
    var status: String = "idle",
    var cushionMs: Double = 0.0,
    var autoSync: Boolean = true,
    var resyncCount: Int = 0,
    var updatedAt: Long = 0L,
  )

  private data class ClientMeta(
    val conn: ClientConn,
    var name: String = "Listener",
    var role: String = "listener",
    var deviceType: String = "mobile",
    var roomCode: String? = null,
    var spatialMode: String = "stereo",
    var joinedAt: Long = System.currentTimeMillis(),
    val stats: ClientStats = ClientStats(),
  )

  private data class StreamConfig(
    var active: Boolean = false,
    var generation: Int = 0,
    var codec: String = "adpcm",
    var sampleRate: Int = 48000,
    var channels: Int = 2,
    var sourceType: String = "none",
    var nowPlaying: String = "",
    var artworkData: String = "",
  )

  private data class OfflineRoom(
    val code: String,
    var title: String,
    var hostName: String,
    var hostId: String,
    val hostToken: String,
    val members: MutableSet<String> = ConcurrentHashMap.newKeySet(),
    var targetLatencyMs: Int = 0,
    var baseTargetLatencyMs: Int = 0,
    var lastLatencyAdjustAt: Long = 0L,
    @Volatile var lastStateBroadcastAt: Long = 0L,
    var autoSync: Boolean = true,
    var masterVolume: Double = 1.0,
    @Volatile var prevBinaryPayload: ByteArray? = null,
    @Volatile var prev2BinaryPayload: ByteArray? = null,
    val streamConfig: StreamConfig = StreamConfig(),
  )

  fun isRunning(): Boolean = running.get()

  fun start(preferredPort: Int = 3000): Int {
    if (running.get() && port > 0) {
      onServerState(true, port, getLocalIpAddresses(), null)
      return port
    }
    stop()

    var boundSocket: ServerSocket? = null
    val candidates = intArrayOf(preferredPort, 3001, 3002, 3003, 3004, 3005, 0)
    for (cand in candidates) {
      try {
        val ss = ServerSocket()
        ss.reuseAddress = true
        ss.bind(java.net.InetSocketAddress(InetAddress.getByName("0.0.0.0"), cand), 32)
        boundSocket = ss
        break
      } catch (_: Exception) {
      }
    }

    if (boundSocket == null) {
      val msg = "Unable to bind local offline server socket."
      onServerState(false, 0, getLocalIpAddresses(), msg)
      throw IllegalStateException(msg)
    }

    serverSocket = boundSocket
    port = boundSocket.localPort
    running.set(true)
    acquireMulticastLock()

    acceptThread = Thread({
      while (running.get()) {
        val sock = try {
          boundSocket.accept()
        } catch (_: Exception) {
          if (!running.get()) break
          continue
        }
        handleIncomingSocket(sock)
      }
    }, "WaveJamOfflineAccept").apply {
      isDaemon = true
      start()
    }

    beaconThread = Thread({ runUdpBeaconLoop() }, "WaveJamOfflineBeacon").apply {
      isDaemon = true
      start()
    }

    startUdpAudioTransport()
    onServerState(true, port, getLocalIpAddresses(), null)
    return port
  }

  fun stop() {
    running.set(false)
    stopNsdAdvertise()
    releaseMulticastLock()
    stopUdpAudioTransport()
    try {
      serverSocket?.close()
    } catch (_: Exception) {
    }
    serverSocket = null
    acceptThread = null
    beaconThread?.interrupt()
    beaconThread = null
    port = 0

    for (room in rooms.values) {
      broadcastToRoom(room, JSONObject().put("type", "room:disbanded").put("roomCode", room.code).put("message", "Offline host stopped."))
    }
    rooms.clear()
    for (c in clients.values) {
      c.close()
    }
    clients.clear()
    clientMeta.clear()
    onServerState(false, 0, getLocalIpAddresses(), null)
  }

  private fun monoMs(): Double = System.nanoTime() / 1_000_000.0

  private fun handleIncomingSocket(sock: Socket) {
    Thread({ serveSocketClient(sock) }, "WaveJamOfflineConn").apply {
      isDaemon = true
      start()
    }
  }

  private fun serveSocketClient(sock: Socket) {
    try {
      sock.tcpNoDelay = true
      try {
        sock.trafficClass = 0xB8 // DSCP EF (WMM Voice queue) for sub-ms LAN pacing
      } catch (_: Exception) {
      }
      sock.soTimeout = 20000
      val bis = BufferedInputStream(sock.getInputStream(), 16384)
      val out = sock.getOutputStream()

      val headerBytes = ByteArrayOutputStream()
      var matched = 0
      var reqCount = 0
      while (reqCount < 16384) {
        val b = bis.read()
        if (b == -1) {
          sock.close()
          return
        }
        headerBytes.write(b)
        reqCount++
        matched = when {
          (matched == 0 || matched == 2) && b == '\r'.code -> matched + 1
          matched == 1 && b == '\n'.code -> 2
          matched == 3 && b == '\n'.code -> 4
          else -> 0
        }
        if (matched == 4) break
      }

      val reqStr = headerBytes.toString(Charsets.UTF_8.name())
      val lines = reqStr.split("\r\n")
      val headers = HashMap<String, String>()
      for (i in 1 until lines.size) {
        val line = lines[i]
        val colon = line.indexOf(':')
        if (colon > 0) {
          headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
        }
      }

      val upgrade = headers["upgrade"]?.lowercase()
      val wsKey = headers["sec-websocket-key"]
      if (upgrade != "websocket" || wsKey.isNullOrEmpty()) {
        val ipsJson = JSONArray()
        for (ip in getLocalIpAddresses()) {
          ipsJson.put(JSONObject(ip))
        }
        val health = JSONObject()
          .put("ok", true)
          .put("mode", "offline-hotspot")
          .put("port", port)
          .put("ips", ipsJson)
          .put("rooms", serializeActiveRooms())
          .toString()
        val resp = (
          "HTTP/1.1 200 OK\r\n" +
            "Content-Type: application/json\r\n" +
            "Content-Length: ${health.toByteArray(Charsets.UTF_8).size}\r\n" +
            "Connection: close\r\n\r\n" +
            health
          ).toByteArray(Charsets.UTF_8)
        out.write(resp)
        out.flush()
        sock.close()
        return
      }

      val sha1 = MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).toByteArray(Charsets.UTF_8))
      val accept = Base64.encodeToString(sha1, Base64.NO_WRAP)
      val upgradeResp = (
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Accept: $accept\r\n\r\n"
        ).toByteArray(Charsets.UTF_8)
      out.write(upgradeResp)
      out.flush()

      sock.soTimeout = 0
      runWsClient(sock, bis, out)
    } catch (_: Exception) {
      try { sock.close() } catch (_: Exception) {}
    }
  }

  private fun runWsClient(sock: Socket, bis: BufferedInputStream, out: OutputStream) {
    val clientId = "off_${clientSeq.incrementAndGet()}_${UUID.randomUUID().toString().take(4)}"
    val conn = ClientConn(clientId, sock, out)
    clients[clientId] = conn
    clientMeta[clientId] = ClientMeta(conn = conn)

    conn.writerThread = Thread({
      try {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
      } catch (_: Exception) {
      }
      try {
        while (!conn.closed.get() && running.get()) {
          val frame = conn.writeQueue.take()
          val bytes = if (frame.isBinary) frame.binBytes!! else frame.textBytes!!
          conn.queuedBytes.addAndGet(-bytes.size)
          conn.sendFrameDirect(if (frame.isBinary) 0x2 else 0x1, bytes)
        }
      } catch (_: InterruptedException) {
      } catch (_: Exception) {
        conn.close()
      }
    }, "WaveJamOfflineWriter-$clientId").apply {
      isDaemon = true
      start()
    }

    conn.enqueueText(
      JSONObject()
        .put("type", "hello")
        .put("clientId", clientId)
        .put("udpPort", udpAudioPort)
        .toString()
    )

    try {
      val din = DataInputStream(bis)
      var fragBuf: ByteArrayOutputStream? = null
      var fragOpcode = 0

      while (running.get() && !conn.closed.get()) {
        val b0 = try {
          din.readUnsignedByte()
        } catch (_: EOFException) {
          break
        }
        val b1 = din.readUnsignedByte()
        val fin = (b0 and 0x80) != 0
        val opcode = b0 and 0x0f
        val masked = (b1 and 0x80) != 0
        var len = (b1 and 0x7f).toLong()
        if (len == 126L) {
          len = din.readUnsignedShort().toLong()
        } else if (len == 127L) {
          len = din.readLong()
        }
        if (len < 0 || len > 4 * 1024 * 1024) break

        val maskKey = if (masked) ByteArray(4).also { din.readFully(it) } else null
        val payload = ByteArray(len.toInt())
        if (len > 0) din.readFully(payload)
        if (maskKey != null) {
          for (i in payload.indices) {
            payload[i] = (payload[i].toInt() xor (maskKey[i and 3].toInt() and 0xff)).toByte()
          }
        }

        when (opcode) {
          0x8 -> { // Close
            try { conn.sendFrameDirect(0x8, ByteArray(0)) } catch (_: Exception) {}
            break
          }
          0x9 -> { // Ping -> Pong
            try { conn.sendFrameDirect(0xA, payload) } catch (_: Exception) {}
          }
          0xA -> { // Pong
          }
          0x0 -> { // Continuation
            fragBuf?.write(payload)
            if (fin && fragBuf != null) {
              val complete = fragBuf.toByteArray()
              fragBuf = null
              dispatchFrame(conn, fragOpcode, complete)
            }
          }
          0x1, 0x2 -> {
            if (fin) {
              dispatchFrame(conn, opcode, payload)
            } else {
              fragOpcode = opcode
              fragBuf = ByteArrayOutputStream().apply { write(payload) }
            }
          }
        }
      }
    } catch (_: Exception) {
    } finally {
      handleClientDisconnect(conn)
      conn.close()
      clients.remove(clientId)
      clientMeta.remove(clientId)
    }
  }

  private fun dispatchFrame(conn: ClientConn, opcode: Int, payload: ByteArray) {
    if (opcode == 0x2) {
      val meta = clientMeta[conn.id] ?: return
      val roomCode = meta.roomCode ?: return
      val room = rooms[roomCode] ?: return
      if (room.hostId != conn.id) return
      for (memberId in room.members) {
        if (memberId == conn.id) continue
        clients[memberId]?.enqueueBinary(payload)
      }
      return
    }

    val msg = try {
      JSONObject(String(payload, Charsets.UTF_8))
    } catch (_: Exception) {
      return
    }
    when (msg.optString("type", "")) {
      "sync:ping" -> {
        val serverRecvMs = monoMs()
        conn.enqueueText(
          JSONObject()
            .put("type", "sync:pong")
            .put("clientSendMs", msg.optDouble("clientSendMs", 0.0))
            .put("serverRecvMs", serverRecvMs)
            .put("serverSendMs", monoMs())
            .toString()
        )
      }
      "room:create" -> createRoom(conn, msg)
      "room:join" -> joinRoom(conn, msg)
      "room:reclaim" -> reclaimRoom(conn, msg)
      "room:leave" -> leaveRoom(conn)
      "room:close" -> closeRoom(conn)
      "host:stream-config" -> updateStreamConfig(conn, msg)
      "host:stream-stop" -> stopStream(conn)
      "host:target-latency" -> updateTargetLatency(conn, msg)
      "host:auto-sync" -> updateAutoSync(conn, msg)
      "host:master-volume" -> updateMasterVolume(conn, msg)
      "host:spatial-split" -> updateSpatialSplit(conn, msg)
      "client:spatial-mode" -> updateClientSpatialMode(conn, msg)
      "client:stats" -> updateClientStats(conn, msg)
      "client:rename" -> renameClient(conn, msg)
      "udp:active" -> conn.udpConfirmed = true
      "udp:fallback" -> conn.udpConfirmed = false
      "rtc:state" -> conn.p2pActive = msg.optBoolean("p2p", false)
      "rtc:offer", "rtc:answer", "rtc:ice" -> relayRtcSignal(conn, msg.optString("type", ""), msg)
      "jam:reaction" -> {
        val meta = clientMeta[conn.id] ?: return
        val room = meta.roomCode?.let { rooms[it] } ?: return
        broadcastToRoom(
          room,
          JSONObject()
            .put("type", "jam:reaction")
            .put("emoji", sanitizeText(msg.optString("emoji"), 8, "🔥"))
            .put("fromName", meta.name)
        )
      }
      "jam:chat" -> {
        val meta = clientMeta[conn.id] ?: return
        val room = meta.roomCode?.let { rooms[it] } ?: return
        val text = sanitizeText(msg.optString("text"), 180, "")
        if (text.isNotEmpty()) {
          broadcastToRoom(
            room,
            JSONObject()
              .put("type", "jam:chat")
              .put("text", text)
              .put("fromName", meta.name)
          )
        }
      }
    }
  }

  private fun generateRoomCode(): String {
    val sb = StringBuilder(6)
    val rng = java.security.SecureRandom()
    for (i in 0 until 6) {
      sb.append(CODE_ALPHABET[rng.nextInt(CODE_ALPHABET.length)])
    }
    return sb.toString()
  }

  private fun createRoom(conn: ClientConn, msg: JSONObject) {
    leaveRoom(conn)
    var code = sanitizeRoomCode(msg.optString("roomCode"))
    if (code.length < 3 || rooms.containsKey(code)) {
      do {
        code = generateRoomCode()
      } while (rooms.containsKey(code))
    }

    val hostName = sanitizeText(msg.optString("name"), 28, "Host")
    val hasCustomName = msg.optString("name").trim().isNotEmpty()
    val defaultTitle = if (hasCustomName) "$hostName's Jam" else "Offline Jam $code"
    val title = sanitizeText(msg.optString("roomTitle"), 48, defaultTitle)
    val targetLat = msg.optInt("targetLatencyMs", 0).coerceIn(0, 2000)
    val masterVol = msg.optDouble("masterVolume", 1.0).coerceIn(0.0, 2.0)
    val codec = msg.optString("codec", "adpcm").ifEmpty { "adpcm" }
    val hostToken = UUID.randomUUID().toString().replace("-", "").take(24)

    val room = OfflineRoom(
      code = code,
      title = title,
      hostName = hostName,
      hostId = conn.id,
      hostToken = hostToken,
      targetLatencyMs = targetLat,
      baseTargetLatencyMs = targetLat,
      masterVolume = masterVol,
      streamConfig = StreamConfig(codec = codec),
    )
    room.members.add(conn.id)
    rooms[code] = room

    clientMeta[conn.id]?.apply {
      roomCode = code
      role = "host"
      name = hostName
      deviceType = sanitizeText(msg.optString("deviceType"), 16, "mobile")
      spatialMode = "stereo"
      joinedAt = System.currentTimeMillis()
      stats.status = "ready"
    }

    conn.enqueueText(
      JSONObject()
        .put("type", "room:joined")
        .put("role", "host")
        .put("hostToken", hostToken)
        .put("room", serializeRoom(room))
        .toString()
    )

    startNsdAdvertise(code, title, port)
    Thread({
      var sock: DatagramSocket? = null
      try {
        sock = DatagramSocket().apply { broadcast = true }
        sendUdpBeaconBurst(sock)
      } catch (_: Exception) {
      } finally {
        try { sock?.close() } catch (_: Exception) {}
      }
    }, "WaveJamImmediateBeacon").apply {
      isDaemon = true
      start()
    }
  }

  private fun joinRoom(conn: ClientConn, msg: JSONObject) {
    val reqCode = sanitizeRoomCode(msg.optString("roomCode"))
    val room = if (reqCode.isNotEmpty()) {
      rooms[reqCode] ?: rooms.values.firstOrNull()
    } else {
      rooms.values.firstOrNull()
    }
    if (room == null) {
      conn.enqueueText(
        JSONObject()
          .put("type", "room:error")
          .put("code", "ROOM_NOT_FOUND")
          .put("message", "No live offline jam found on this hotspot host.")
          .toString()
      )
      return
    }
    leaveRoom(conn)
    val name = sanitizeText(msg.optString("name"), 28, "Listener")
    room.members.add(conn.id)
    clientMeta[conn.id]?.apply {
      roomCode = room.code
      role = "listener"
      this.name = name
      deviceType = sanitizeText(msg.optString("deviceType"), 16, "mobile")
      spatialMode = "stereo"
      joinedAt = System.currentTimeMillis()
      stats.status = if (room.streamConfig.active) "syncing" else "waiting"
    }

    conn.enqueueText(
      JSONObject()
        .put("type", "room:joined")
        .put("role", "listener")
        .put("room", serializeRoom(room))
        .toString()
    )
    broadcastRoomState(room)
  }

  private fun reclaimRoom(conn: ClientConn, msg: JSONObject) {
    val code = sanitizeRoomCode(msg.optString("roomCode"))
    val room = rooms[code]
    if (room != null && msg.optString("hostToken") == room.hostToken) {
      leaveRoom(conn)
      room.hostId = conn.id
      room.members.add(conn.id)
      clientMeta[conn.id]?.apply {
        roomCode = code
        role = "host"
        name = sanitizeText(msg.optString("name"), 28, room.hostName)
        stats.status = if (room.streamConfig.active) "broadcasting" else "ready"
      }
      conn.enqueueText(
        JSONObject()
          .put("type", "room:joined")
          .put("role", "host")
          .put("hostToken", room.hostToken)
          .put("room", serializeRoom(room))
          .toString()
      )
      broadcastRoomState(room)
    } else {
      createRoom(conn, msg)
    }
  }

  private fun leaveRoom(conn: ClientConn) {
    val meta = clientMeta[conn.id] ?: return
    val code = meta.roomCode ?: return
    val room = rooms[code]
    meta.roomCode = null
    meta.role = "listener"
    meta.spatialMode = "stereo"
    meta.stats.status = "idle"
    if (room == null) return

    room.members.remove(conn.id)
    conn.enqueueText(JSONObject().put("type", "room:left").put("roomCode", code).toString())

    if (room.hostId == conn.id) {
      disbandRoom(room, "Offline host closed the jam room.")
    } else {
      broadcastRoomState(room)
    }
  }

  private fun closeRoom(conn: ClientConn) {
    val meta = clientMeta[conn.id] ?: return
    val code = meta.roomCode ?: return
    val room = rooms[code] ?: return
    if (room.hostId != conn.id) return
    disbandRoom(room, "This offline jam room has been disbanded by the host.")
    conn.enqueueText(JSONObject().put("type", "room:left").put("disbanded", true).put("roomCode", code).toString())
  }

  private fun disbandRoom(room: OfflineRoom, message: String) {
    rooms.remove(room.code)
    stopNsdAdvertise()
    for (memberId in room.members.toList()) {
      val m = clientMeta[memberId] ?: continue
      m.roomCode = null
      m.role = "listener"
      m.stats.status = "idle"
      if (memberId != room.hostId) {
        clients[memberId]?.enqueueText(
          JSONObject()
            .put("type", "room:disbanded")
            .put("roomCode", room.code)
            .put("message", message)
            .toString()
        )
      }
    }
    room.members.clear()
  }

  private fun handleClientDisconnect(conn: ClientConn) {
    val meta = clientMeta[conn.id] ?: return
    val code = meta.roomCode ?: return
    val room = rooms[code] ?: return
    room.members.remove(conn.id)
    if (room.hostId == conn.id) {
      disbandRoom(room, "Host disconnected from the offline jam.")
    } else {
      broadcastRoomState(room)
    }
  }

  private fun updateStreamConfig(conn: ClientConn, msg: JSONObject) {
    val room = getHostRoom(conn) ?: return
    room.streamConfig.apply {
      active = true
      generation = msg.optInt("generation", generation + 1)
      codec = msg.optString("codec", codec).ifEmpty { "adpcm" }
      sampleRate = msg.optInt("sampleRate", 48000).coerceIn(8000, 192000)
      channels = if (msg.optInt("channels", 2) == 1) 1 else 2
      sourceType = sanitizeText(msg.optString("sourceType"), 24, "system")
      nowPlaying = sanitizeText(msg.optString("nowPlaying"), 96, "Offline Audio")
      val rawArt = msg.optString("artworkData", "").trim()
      artworkData = if (rawArt.length <= 24000 && rawArt.startsWith("data:image/")) rawArt else ""
    }
    if (msg.has("targetLatencyMs")) {
      val lat = msg.optInt("targetLatencyMs", room.targetLatencyMs).coerceIn(0, 2000)
      room.baseTargetLatencyMs = lat
      room.targetLatencyMs = lat
      room.lastLatencyAdjustAt = System.currentTimeMillis()
    }
    broadcastToRoom(
      room,
      JSONObject()
        .put("type", "host:stream-config")
        .put("offline", true)
        .put("udpPort", udpAudioPort)
        .put("streamConfig", serializeStreamConfig(room.streamConfig))
        .put("targetLatencyMs", room.targetLatencyMs)
    )
    broadcastRoomState(room)
  }

  private fun stopStream(conn: ClientConn) {
    val room = getHostRoom(conn) ?: return
    room.streamConfig.active = false
    room.streamConfig.nowPlaying = ""
    room.streamConfig.artworkData = ""
    broadcastToRoom(
      room,
      JSONObject()
        .put("type", "host:stream-stop")
        .put("reason", "Host stopped audio")
    )
    broadcastRoomState(room)
  }

  private fun updateTargetLatency(conn: ClientConn, msg: JSONObject) {
    val room = getHostRoom(conn) ?: return
    val lat = msg.optInt("targetLatencyMs", room.targetLatencyMs).coerceIn(0, 2000)
    room.baseTargetLatencyMs = lat
    room.targetLatencyMs = lat
    room.lastLatencyAdjustAt = System.currentTimeMillis()
    broadcastToRoom(
      room,
      JSONObject()
        .put("type", "room:target-latency")
        .put("targetLatencyMs", lat)
        .put("baseTargetLatencyMs", lat)
        .put("autoAdjusted", false)
    )
    broadcastRoomState(room)
  }

  private fun updateMasterVolume(conn: ClientConn, msg: JSONObject) {
    val room = getHostRoom(conn) ?: return
    val vol = msg.optDouble("masterVolume", room.masterVolume).coerceIn(0.0, 2.0)
    room.masterVolume = vol
    broadcastToRoom(
      room,
      JSONObject()
        .put("type", "room:master-volume")
        .put("masterVolume", vol)
    )
  }

  private fun updateAutoSync(conn: ClientConn, msg: JSONObject) {
    val room = getHostRoom(conn) ?: return
    room.autoSync = msg.optBoolean("autoSync", true)
    broadcastToRoom(
      room,
      JSONObject()
        .put("type", "room:auto-sync")
        .put("autoSync", room.autoSync)
    )
    broadcastRoomState(room)
  }

  private fun sanitizeSpatialMode(raw: String?): String {
    val lowered = raw?.trim()?.lowercase()
    return if (lowered == "left" || lowered == "right" || lowered == "sub") lowered else "stereo"
  }

  private fun updateSpatialSplit(conn: ClientConn, msg: JSONObject) {
    val room = getHostRoom(conn) ?: return
    val applied = JSONObject()
    val assignmentsObj = msg.optJSONObject("assignments")
    if (assignmentsObj != null) {
      val keys = assignmentsObj.keys()
      while (keys.hasNext()) {
        val rawId = keys.next()?.trim().orEmpty()
        if (rawId.isEmpty() || !room.members.contains(rawId)) continue
        val m = clientMeta[rawId] ?: continue
        val mode = sanitizeSpatialMode(assignmentsObj.optString(rawId, "stereo"))
        m.spatialMode = mode
        applied.put(rawId, mode)
      }
    } else {
      val targetId = msg.optString("targetId", "").trim()
      if (targetId.isEmpty() || !room.members.contains(targetId)) return
      val m = clientMeta[targetId] ?: return
      val mode = sanitizeSpatialMode(msg.optString("spatialMode", "stereo"))
      m.spatialMode = mode
      applied.put(targetId, mode)
    }
    if (applied.length() == 0) return

    val broadcastPayload = JSONObject()
      .put("type", "room:spatial-split")
      .put("assignments", applied)
      .put("preset", sanitizeText(msg.optString("preset"), 24, ""))
      .put("byHost", true)
    if (msg.has("targetId") && !msg.isNull("targetId")) {
      broadcastPayload.put("targetId", msg.optString("targetId", "").trim())
    }
    if (msg.has("spatialMode") && !msg.isNull("spatialMode")) {
      broadcastPayload.put("spatialMode", sanitizeSpatialMode(msg.optString("spatialMode", "stereo")))
    }
    broadcastToRoom(room, broadcastPayload)
    broadcastRoomState(room)
  }

  private fun updateClientSpatialMode(conn: ClientConn, msg: JSONObject) {
    val meta = clientMeta[conn.id] ?: return
    val room = meta.roomCode?.let { rooms[it] } ?: return
    if (!room.members.contains(conn.id)) return
    val mode = sanitizeSpatialMode(msg.optString("spatialMode", "stereo"))
    meta.spatialMode = mode
    val applied = JSONObject().put(conn.id, mode)
    broadcastToRoom(
      room,
      JSONObject()
        .put("type", "room:spatial-split")
        .put("targetId", conn.id)
        .put("spatialMode", mode)
        .put("assignments", applied)
        .put("preset", "")
        .put("byHost", false)
    )
    broadcastRoomState(room)
  }

  private fun updateClientStats(conn: ClientConn, msg: JSONObject) {
    val meta = clientMeta[conn.id] ?: return
    val room = meta.roomCode?.let { rooms[it] } ?: return
    val now = System.currentTimeMillis()
    meta.stats.apply {
      rttMs = if (msg.isNull("rttMs")) null else msg.optDouble("rttMs")
      syncErrorMs = if (msg.isNull("syncErrorMs")) null else msg.optDouble("syncErrorMs")
      bufferMs = if (msg.isNull("bufferMs")) null else msg.optDouble("bufferMs")
      trimMs = msg.optDouble("trimMs", trimMs).coerceIn(-500.0, 500.0)
      status = sanitizeText(msg.optString("status"), 24, status)
      cushionMs = msg.optDouble("cushionMs", 0.0).coerceIn(0.0, 120.0)
      autoSync = if (msg.has("autoSync")) msg.optBoolean("autoSync", autoSync) else autoSync
      resyncCount = msg.optInt("resyncCount", resyncCount).coerceIn(0, 999999)
      updatedAt = now
    }
    syncSharedRoomLatency(room, now)
    if (now - room.lastStateBroadcastAt >= 850L) {
      room.lastStateBroadcastAt = now
      broadcastRoomState(room, includeArtwork = false)
    }
  }

  private fun syncSharedRoomLatency(room: OfflineRoom, now: Long) {
    // Only synchronized file playback monitors through Receiver pipeline on Host;
    // system/mic Host output stays at fixed hardware latency, so auto-lifting target would push Receivers late.
    if (room.streamConfig.sourceType != "file") return
    val baseMs = room.baseTargetLatencyMs
    val multiListener = room.members.size > 2
    var maxNeeded = 0.0
    var activeCount = 0
    for (id in room.members) {
      val m = clientMeta[id] ?: continue
      val st = m.stats.status
      if (st != "synced" && st != "syncing" && st != "buffering") continue
      if (m.stats.updatedAt > 0 && now - m.stats.updatedAt > 8000L) continue
      // Ignore newly joined listener's initial pre-roll when other listeners are already locked
      if (multiListener && m.role != "host" && m.joinedAt > 0L && now - m.joinedAt < 3500L) continue
      activeCount++
      if (m.stats.cushionMs > maxNeeded) maxNeeded = m.stats.cushionMs
    }
    if (activeCount == 0) return

    val desiredLift = if (maxNeeded >= 8.0) min(40, (ceil(maxNeeded / 10.0) * 10.0).toInt()) else 0
    val desiredTarget = (baseMs + desiredLift).coerceIn(0, 2000)
    val cur = room.targetLatencyMs
    val since = now - room.lastLatencyAdjustAt
    var nextTarget = cur
    if (desiredTarget >= cur + 10 && since >= 800L) {
      nextTarget = desiredTarget
    } else if (desiredLift == 0 && cur > baseMs && since >= (if (room.autoSync) 2000L else 6000L)) {
      nextTarget = max(baseMs, cur - 10)
    }

    if (nextTarget != cur) {
      room.targetLatencyMs = nextTarget
      room.lastLatencyAdjustAt = now
      broadcastToRoom(
        room,
        JSONObject()
          .put("type", "room:target-latency")
          .put("targetLatencyMs", nextTarget)
          .put("baseTargetLatencyMs", baseMs)
          .put("autoAdjusted", nextTarget != baseMs)
      )
    }
  }

  private fun renameClient(conn: ClientConn, msg: JSONObject) {
    val meta = clientMeta[conn.id] ?: return
    meta.name = sanitizeText(msg.optString("name"), 28, meta.name)
    meta.roomCode?.let { rooms[it] }?.let { broadcastRoomState(it) }
  }

  private fun getHostRoom(conn: ClientConn): OfflineRoom? {
    val meta = clientMeta[conn.id] ?: return null
    val room = meta.roomCode?.let { rooms[it] } ?: return null
    return if (room.hostId == conn.id) room else null
  }

  private fun serializeStreamConfig(sc: StreamConfig, includeArtwork: Boolean = true): JSONObject =
    JSONObject()
      .put("active", sc.active)
      .put("generation", sc.generation)
      .put("codec", sc.codec)
      .put("sampleRate", sc.sampleRate)
      .put("channels", sc.channels)
      .put("sourceType", sc.sourceType)
      .put("nowPlaying", sc.nowPlaying).apply {
        if (includeArtwork) {
          put("artworkData", sc.artworkData)
        } else {
          put("artworkUnchanged", true)
        }
      }

  private fun serializeRoom(room: OfflineRoom, includeArtwork: Boolean = true): JSONObject {
    val arr = JSONArray()
    for (id in room.members) {
      val m = clientMeta[id] ?: continue
      val statsJson = JSONObject()
        .put("rttMs", m.stats.rttMs ?: JSONObject.NULL)
        .put("syncErrorMs", m.stats.syncErrorMs ?: JSONObject.NULL)
        .put("bufferMs", m.stats.bufferMs ?: JSONObject.NULL)
        .put("trimMs", m.stats.trimMs)
        .put("status", m.stats.status)
        .put("autoSync", m.stats.autoSync)
        .put("resyncCount", m.stats.resyncCount)
        .put("spatialMode", m.spatialMode)
      arr.put(
        JSONObject()
          .put("id", id)
          .put("name", m.name)
          .put("role", m.role)
          .put("deviceType", m.deviceType)
          .put("spatialMode", m.spatialMode)
          .put("stats", statsJson)
      )
    }
    return JSONObject()
      .put("code", room.code)
      .put("title", room.title)
      .put("hostName", room.hostName)
      .put("hostId", room.hostId)
      .put("offline", true)
      .put("udpPort", udpAudioPort)
      .put("targetLatencyMs", room.targetLatencyMs)
      .put("baseTargetLatencyMs", room.baseTargetLatencyMs)
      .put("autoSync", room.autoSync)
      .put("masterVolume", room.masterVolume)
      .put("streamConfig", serializeStreamConfig(room.streamConfig, includeArtwork))
      .put("members", arr)
  }

  private fun broadcastRoomState(room: OfflineRoom, includeArtwork: Boolean = true) {
    room.lastStateBroadcastAt = System.currentTimeMillis()
    broadcastToRoom(room, JSONObject().put("type", "room:state").put("room", serializeRoom(room, includeArtwork)))
  }

  private fun broadcastToRoom(room: OfflineRoom, payload: JSONObject) {
    val txt = payload.toString()
    for (memberId in room.members) {
      clients[memberId]?.enqueueText(txt)
    }
  }

  private fun startUdpAudioTransport() {
    stopUdpAudioTransport()
    try {
      val ds = DatagramSocket()
      try { ds.trafficClass = 0xB8 } catch (_: Exception) {}
      try {
        ds.sendBufferSize = 128 * 1024
        ds.receiveBufferSize = 64 * 1024
      } catch (_: Exception) {
      }
      udpAudioSocket = ds
      udpAudioPort = ds.localPort
      udpRxThread = Thread({
        try {
          android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
        } catch (_: Exception) {
        }
        val buf = ByteArray(512)
        val pkt = DatagramPacket(buf, buf.size)
        while (running.get() && !ds.isClosed) {
          try {
            pkt.length = buf.size
            ds.receive(pkt)
            if (pkt.length <= 0) continue
            val text = String(buf, 0, pkt.length, Charsets.UTF_8)
            val sender = pkt.socketAddress ?: continue
            if (text.startsWith("WJP:")) {
              val recvMs = monoMs()
              val csStr = text.substring(4)
              val reply = "WJQ:$csStr:$recvMs:${monoMs()}".toByteArray(Charsets.UTF_8)
              ds.send(DatagramPacket(reply, reply.size, sender))
            } else if (text.startsWith("WJR:")) {
              val cid = text.substring(4).trim()
              clients[cid]?.let { c ->
                c.udpAddress = sender
                c.udpConfirmed = true
                val ack = "WJA".toByteArray(Charsets.UTF_8)
                ds.send(DatagramPacket(ack, ack.size, sender))
              }
            }
          } catch (_: Exception) {
            if (!running.get() || ds.isClosed) break
          }
        }
      }, "WaveJamOfflineUdpRx").apply {
        isDaemon = true
        start()
      }
      udpTxThread = Thread({
        try {
          android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
        } catch (_: Exception) {
        }
        while (running.get() && !ds.isClosed) {
          try {
            val item = udpTxQueue.take()
            val dgram = item.second
            for (dest in item.first) {
              try {
                ds.send(DatagramPacket(dgram, dgram.size, dest))
              } catch (_: Exception) {
              }
            }
          } catch (_: InterruptedException) {
            break
          } catch (_: Exception) {
            if (!running.get() || ds.isClosed) break
          }
        }
      }, "WaveJamOfflineUdpTx").apply {
        isDaemon = true
        start()
      }
    } catch (_: Exception) {
      udpAudioPort = 0
    }
  }

  private fun stopUdpAudioTransport() {
    udpAudioPort = 0
    udpTxQueue.clear()
    udpTxThread?.interrupt()
    udpTxThread = null
    try {
      udpAudioSocket?.close()
    } catch (_: Exception) {
    }
    udpAudioSocket = null
    udpRxThread?.interrupt()
    udpRxThread = null
  }

  private fun relayRtcSignal(sender: ClientConn, type: String, msg: JSONObject) {
    val meta = clientMeta[sender.id] ?: return
    val room = meta.roomCode?.let { rooms[it] } ?: return
    val toId = msg.optString("toId", "")
    if (toId.isEmpty() || toId == sender.id || !room.members.contains(toId)) return
    val target = clients[toId] ?: return
    val fwd = JSONObject().apply {
      put("type", type)
      put("fromId", sender.id)
      if (msg.has("sdp")) put("sdp", msg.optString("sdp"))
      if (msg.has("candidate")) put("candidate", msg.opt("candidate"))
    }
    target.enqueueText(fwd.toString())
  }

  fun isClientUdpConfirmed(clientId: String): Boolean = clients[clientId]?.udpConfirmed == true

  fun broadcastBinaryFromHost(roomCode: String?, payload: ByteArray): Boolean {
    val room = if (!roomCode.isNullOrEmpty()) rooms[roomCode] else rooms.values.firstOrNull()
    room ?: return false
    val udpSock = udpAudioSocket
    val prev2 = room.prev2BinaryPayload
    val prev = room.prevBinaryPayload
    room.prev2BinaryPayload = if (prev != null && prev.size <= 460) prev else null
    room.prevBinaryPayload = if (payload.size <= 680) payload else null

    var udpCount = 0
    val udpTargets = ArrayList<SocketAddress>(room.members.size)
    for (memberId in room.members) {
      if (memberId == room.hostId) continue
      val conn = clients[memberId] ?: continue
      val addr = conn.udpAddress
      if (conn.udpConfirmed && udpSock != null && addr != null) {
        udpCount++
        udpTargets.add(addr)
      } else if (!conn.p2pActive) {
        conn.enqueueBinary(payload)
      }
    }

    var udpDatagram: ByteArray? = null
    if (udpSock != null && udpTargets.isNotEmpty() && payload.size <= 1400) {
      udpDatagram = when {
        // Use WJD3 (2 prior copies) for single-listener max loss healing; drop to WJD2 for 2-3 listeners and single packet for 4+ so 2.4GHz SoftAP airtime never saturates
        udpCount <= 1 && prev2 != null && prev != null && (8 + prev2.size + prev.size + payload.size <= 1320) -> {
          val bundled = ByteArray(8 + prev2.size + prev.size + payload.size)
          bundled[0] = 0x57.toByte() // 'W'
          bundled[1] = 0x4A.toByte() // 'J'
          bundled[2] = 0x44.toByte() // 'D'
          bundled[3] = 0x33.toByte() // '3'
          bundled[4] = ((prev2.size ushr 8) and 0xff).toByte()
          bundled[5] = (prev2.size and 0xff).toByte()
          bundled[6] = ((prev.size ushr 8) and 0xff).toByte()
          bundled[7] = (prev.size and 0xff).toByte()
          System.arraycopy(prev2, 0, bundled, 8, prev2.size)
          System.arraycopy(prev, 0, bundled, 8 + prev2.size, prev.size)
          System.arraycopy(payload, 0, bundled, 8 + prev2.size + prev.size, payload.size)
          bundled
        }
        udpCount <= 3 && prev != null && (6 + prev.size + payload.size <= 1360) -> {
          val bundled = ByteArray(6 + prev.size + payload.size)
          bundled[0] = 0x57.toByte() // 'W'
          bundled[1] = 0x4A.toByte() // 'J'
          bundled[2] = 0x44.toByte() // 'D'
          bundled[3] = 0x32.toByte() // '2'
          bundled[4] = ((prev.size ushr 8) and 0xff).toByte()
          bundled[5] = (prev.size and 0xff).toByte()
          System.arraycopy(prev, 0, bundled, 6, prev.size)
          System.arraycopy(payload, 0, bundled, 6 + prev.size, payload.size)
          bundled
        }
        else -> payload
      }
      if (!udpTxQueue.offer(udpTargets to udpDatagram)) {
        udpTxQueue.poll()
        udpTxQueue.offer(udpTargets to udpDatagram)
      }
    }
    return true
  }

  private fun sanitizeRoomCode(raw: String?): String =
    (raw ?: "").trim().uppercase().replace(Regex("[^A-Z0-9_-]"), "").take(12)

  private fun sanitizeText(raw: String?, maxLen: Int, fallback: String): String {
    val s = (raw ?: "").trim().take(maxLen)
    return s.ifEmpty { fallback }
  }

  private fun serializeActiveRooms(): JSONArray {
    val arr = JSONArray()
    for (r in rooms.values) {
      arr.put(
        JSONObject()
          .put("roomCode", r.code)
          .put("title", r.title)
          .put("hostName", r.hostName)
          .put("port", port)
          .put("memberCount", r.members.size)
          .put("active", r.streamConfig.active)
          .put("sourceType", r.streamConfig.sourceType)
          .put("nowPlaying", r.streamConfig.nowPlaying)
      )
    }
    return arr
  }

  private fun sendUdpBeaconBurst(ds: DatagramSocket) {
    val room = rooms.values.firstOrNull() ?: return
    val p = port
    if (p <= 0) return

    val payload = JSONObject()
      .put("app", "wavejam-offline")
      .put("roomCode", room.code)
      .put("title", room.title)
      .put("hostName", room.hostName)
      .put("port", p)
      .put("memberCount", room.members.size)
      .put("active", room.streamConfig.active)
      .put("nowPlaying", room.streamConfig.nowPlaying)
      .toString()
      .toByteArray(Charsets.UTF_8)

    val targets = LinkedHashSet<InetAddress>()
    try {
      targets.add(InetAddress.getByName("255.255.255.255"))
    } catch (_: Exception) {
    }
    try {
      val ifaces = NetworkInterface.getNetworkInterfaces()
      while (ifaces != null && ifaces.hasMoreElements()) {
        val iface = ifaces.nextElement()
        if (!iface.isUp || iface.isLoopback) continue
        val ifName = (iface.name ?: "").lowercase()
        if (ifName.startsWith("rmnet") || ifName.startsWith("ccmni") || ifName.startsWith("pdp") || ifName.startsWith("tun")) {
          continue
        }
        for (ia in iface.interfaceAddresses) {
          val addr = ia.address
          if (addr is Inet4Address && !addr.isLoopbackAddress && addr.isSiteLocalAddress) {
            ia.broadcast?.let { targets.add(it) }
            val bytes = addr.address
            if (bytes.size == 4) {
              val bcast = byteArrayOf(bytes[0], bytes[1], bytes[2], (-1).toByte())
              try {
                targets.add(InetAddress.getByAddress(bcast))
              } catch (_: Exception) {
              }
            }
          }
        }
      }
    } catch (_: Exception) {
    }

    for (dest in targets) {
      try {
        ds.send(DatagramPacket(payload, payload.size, dest, DISCOVERY_UDP_PORT))
      } catch (_: Exception) {
      }
    }
  }

  private fun runUdpBeaconLoop() {
    var ds: DatagramSocket? = null
    try {
      ds = DatagramSocket().apply { broadcast = true }
      while (running.get()) {
        sendUdpBeaconBurst(ds)
        val anyStreaming = rooms.values.any { it.streamConfig.active }
        try {
          Thread.sleep(if (anyStreaming) 4500L else 1100L)
        } catch (_: InterruptedException) {
          break
        }
      }
    } catch (_: Exception) {
    } finally {
      try { ds?.close() } catch (_: Exception) {}
    }
  }

  fun getLocalIpAddresses(): List<Map<String, String>> {
    val list = ArrayList<Pair<Int, Map<String, String>>>()
    try {
      val ifaces = NetworkInterface.getNetworkInterfaces()
      while (ifaces != null && ifaces.hasMoreElements()) {
        val iface = ifaces.nextElement()
        if (!iface.isUp || iface.isLoopback) continue
        val ifName = (iface.name ?: "").lowercase()
        // Skip cellular rmnet/ccmni mobile data interfaces so only Hotspot / Wi-Fi / LAN appear
        if (ifName.startsWith("rmnet") || ifName.contains("rmnet") || ifName.startsWith("ccmni") || ifName.startsWith("pdp") || ifName.startsWith("tun") || ifName.startsWith("dummy")) {
          continue
        }
        val addrs = iface.inetAddresses
        while (addrs.hasMoreElements()) {
          val addr = addrs.nextElement()
          if (addr is Inet4Address && !addr.isLoopbackAddress && addr.isSiteLocalAddress) {
            val ip = addr.hostAddress ?: continue
            val priority = when {
              ifName.contains("ap") || ifName.contains("swlan") || ifName.contains("softap") || ip.endsWith(".43.1") || ip.endsWith(".1") -> 0
              ifName.contains("wlan") || ifName.contains("wifi") -> 1
              else -> 2
            }
            val label = when (priority) {
              0 -> "Hotspot"
              1 -> "Wi-Fi"
              else -> "LAN"
            }
            list.add(priority to mapOf("name" to label, "address" to ip))
          }
        }
      }
    } catch (_: Exception) {
    }
    val sorted = list.sortedBy { it.first }
    val hasPrimary = sorted.any { it.first <= 1 }
    return sorted
      .filter { !hasPrimary || it.first <= 1 }
      .map { it.second }
      .distinctBy { it["address"] }
  }

  private fun acquireMulticastLock() {
    if (multicastLock != null) return
    try {
      val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
      multicastLock = wm.createMulticastLock("WaveJam::NsdLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseMulticastLock() {
    try {
      multicastLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    multicastLock = null
  }

  private fun startNsdAdvertise(roomCode: String, title: String, tcpPort: Int) {
    stopNsdAdvertise()
    if (tcpPort <= 0) return
    try {
      val cleanTitle = title.replace(Regex("[^A-Za-z0-9 _]"), "").trim().take(28).ifEmpty { "Jam" }
      val safeCode = roomCode.replace("-", "_")
      val info = NsdServiceInfo().apply {
        serviceName = "WJ-$safeCode-$cleanTitle".take(55)
        serviceType = SERVICE_TYPE
        port = tcpPort
      }
      val listener = object : NsdManager.RegistrationListener {
        override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {}
        override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
        override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) {}
        override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
      }
      registrationListener = listener
      nsdManager?.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
    } catch (_: Exception) {
    }
  }

  private fun stopNsdAdvertise() {
    val l = registrationListener ?: return
    registrationListener = null
    try {
      nsdManager?.unregisterService(l)
    } catch (_: Exception) {
    }
  }
}

/**
 * Discovers offline WaveJam rooms advertised over Wi-Fi / Hotspot using three parallel channels:
 * 1) UDP LAN/Hotspot broadcast beacons, 2) Active Wi-Fi/Hotspot Gateway HTTP probes, and 3) NsdManager mDNS.
 */
class WaveJamNsdBrowser(
  private val appContext: Context,
  private val onRoomsChanged: (List<Map<String, Any>>) -> Unit,
) {
  private data class DiscoveredEntry(val lastSeenMs: Long, val payload: Map<String, Any>)

  private val nsdManager by lazy {
    appContext.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
  }
  private val handler = Handler(Looper.getMainLooper())
  private val discovered = ConcurrentHashMap<String, DiscoveredEntry>()
  private val resolveQueue = ConcurrentLinkedQueue<NsdServiceInfo>()
  private val resolving = AtomicBoolean(false)
  private val browsing = AtomicBoolean(false)
  private var discoveryListener: NsdManager.DiscoveryListener? = null
  private var multicastLock: WifiManager.MulticastLock? = null
  private var udpThread: Thread? = null
  private var probeThread: Thread? = null
  private var udpSocket: DatagramSocket? = null

  fun getWifiNetwork(): Network? {
    try {
      val cm = appContext.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
      @Suppress("DEPRECATION")
      for (net in cm.allNetworks) {
        val caps = cm.getNetworkCapabilities(net)
        if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
          return net
        }
      }
    } catch (_: Exception) {
    }
    return null
  }

  fun getSuggestedHostIps(): List<Map<String, String>> {
    val list = ArrayList<Map<String, String>>()
    val seen = HashSet<String>()
    fun addIp(name: String, addr: String?) {
      if (addr.isNullOrEmpty() || addr == "0.0.0.0" || !seen.add(addr)) return
      list.add(mapOf("name" to name, "address" to addr))
    }

    try {
      val cm = appContext.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      if (cm != null) {
        @Suppress("DEPRECATION")
        for (net in cm.allNetworks) {
          val caps = cm.getNetworkCapabilities(net) ?: continue
          if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) continue
          val lp = cm.getLinkProperties(net) ?: continue
          for (route in lp.routes) {
            val gw = route.gateway
            if (gw is Inet4Address && !gw.isLoopbackAddress && !gw.isAnyLocalAddress && gw.isSiteLocalAddress) {
              addIp("Connected Wi-Fi / Hotspot", gw.hostAddress)
            }
          }
        }
      }
    } catch (_: Exception) {
    }

    if (list.isEmpty()) {
      try {
        val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        @Suppress("DEPRECATION")
        val gwInt = wm?.dhcpInfo?.gateway ?: 0
        if (gwInt != 0) {
          val gwIp = "${gwInt and 0xff}.${(gwInt ushr 8) and 0xff}.${(gwInt ushr 16) and 0xff}.${(gwInt ushr 24) and 0xff}"
          addIp("Connected Wi-Fi / Hotspot", gwIp)
        }
      } catch (_: Exception) {
      }
    }

    if (list.isEmpty()) {
      try {
        val ifaces = NetworkInterface.getNetworkInterfaces()
        while (ifaces != null && ifaces.hasMoreElements()) {
          val iface = ifaces.nextElement()
          if (!iface.isUp || iface.isLoopback) continue
          val ifName = (iface.name ?: "").lowercase()
          if (!ifName.contains("wlan") && !ifName.contains("wifi") && !ifName.contains("ap") && !ifName.contains("swlan")) {
            continue
          }
          val addrs = iface.inetAddresses
          while (addrs.hasMoreElements()) {
            val addr = addrs.nextElement()
            if (addr is Inet4Address && !addr.isLoopbackAddress && addr.isSiteLocalAddress) {
              val raw = addr.address
              if (raw.size == 4 && (raw[3].toInt() and 0xff) != 1) {
                val gwGuess = "${raw[0].toInt() and 0xff}.${raw[1].toInt() and 0xff}.${raw[2].toInt() and 0xff}.1"
                addIp("Gateway", gwGuess)
              }
            }
          }
        }
      } catch (_: Exception) {
      }
    }

    return list
  }

  fun startDiscovery() {
    stopDiscovery()
    discovered.clear()
    resolveQueue.clear()
    browsing.set(true)
    emitList()

    try {
      val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      multicastLock = wm?.createMulticastLock("WaveJam::NsdBrowseLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }

    udpThread = Thread({ runUdpListenerLoop() }, "WaveJamOfflineUdpScan").apply {
      isDaemon = true
      start()
    }
    probeThread = Thread({ runHttpProbeLoop() }, "WaveJamOfflineHttpProbe").apply {
      isDaemon = true
      start()
    }

    try {
      val listener = object : NsdManager.DiscoveryListener {
        override fun onDiscoveryStarted(regType: String) {}
        override fun onServiceFound(service: NsdServiceInfo) {
          if (service.serviceType.contains("_wavejam") && service.serviceName.startsWith("WJ-")) {
            resolveQueue.add(service)
            drainResolveQueue()
          }
        }
        override fun onServiceLost(service: NsdServiceInfo) {
          val targetName = service.serviceName
          for ((k, entry) in discovered.entries) {
            if (entry.payload["serviceName"] == targetName) {
              discovered.remove(k)
            }
          }
          emitList()
        }
        override fun onDiscoveryStopped(serviceType: String) {}
        override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
          val l = discoveryListener
          discoveryListener = null
          if (l != null) {
            try { nsdManager?.stopServiceDiscovery(l) } catch (_: Exception) {}
          }
        }
        override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
      }
      discoveryListener = listener
      nsdManager?.discoverServices(WaveJamLocalServer.SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
    } catch (_: Exception) {
    }
  }

  fun stopDiscovery() {
    browsing.set(false)
    val l = discoveryListener
    discoveryListener = null
    if (l != null) {
      try {
        nsdManager?.stopServiceDiscovery(l)
      } catch (_: Exception) {
      }
    }
    try { udpSocket?.close() } catch (_: Exception) {}
    udpSocket = null
    udpThread?.interrupt()
    udpThread = null
    probeThread?.interrupt()
    probeThread = null
    try {
      multicastLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    multicastLock = null
    resolveQueue.clear()
    resolving.set(false)
  }

  private fun upsertRoom(
    hostIp: String,
    port: Int,
    roomCode: String,
    title: String,
    hostName: String,
    active: Boolean,
    nowPlaying: String,
    memberCount: Int,
    serviceName: String = "WJ-$hostIp:$port",
  ) {
    val key = "$hostIp:$port"
    discovered[key] = DiscoveredEntry(
      lastSeenMs = System.currentTimeMillis(),
      payload = mapOf(
        "serviceName" to serviceName,
        "roomCode" to roomCode,
        "title" to title,
        "hostName" to hostName,
        "hostIp" to hostIp,
        "port" to port,
        "url" to "http://$hostIp:$port",
        "active" to active,
        "nowPlaying" to nowPlaying,
        "memberCount" to memberCount,
      ),
    )
    emitList()
  }

  private fun pruneExpired() {
    val cutoff = System.currentTimeMillis() - 9500L
    var removed = false
    for ((k, entry) in discovered.entries) {
      if (entry.lastSeenMs < cutoff) {
        if (discovered.remove(k) != null) removed = true
      }
    }
    if (removed) emitList()
  }

  private fun runUdpListenerLoop() {
    var sock: DatagramSocket? = null
    try {
      sock = DatagramSocket(null).apply {
        reuseAddress = true
        broadcast = true
        bind(InetSocketAddress(WaveJamLocalServer.DISCOVERY_UDP_PORT))
        soTimeout = 1400
      }
      udpSocket = sock
      try {
        getWifiNetwork()?.bindSocket(sock)
      } catch (_: Exception) {
      }
      val buf = ByteArray(2048)
      while (browsing.get()) {
        try {
          val pkt = DatagramPacket(buf, buf.size)
          sock.receive(pkt)
          val senderIp = pkt.address?.hostAddress ?: continue
          val raw = String(pkt.data, pkt.offset, pkt.length, Charsets.UTF_8)
          val obj = JSONObject(raw)
          if (obj.optString("app") != "wavejam-offline") continue
          val p = obj.optInt("port", 3000)
          if (p <= 0) continue
          val code = obj.optString("roomCode", "JAM")
          val title = obj.optString("title", "Offline Jam")
          val hostName = obj.optString("hostName", "Host")
          val active = obj.optBoolean("active", false)
          val nowPlaying = obj.optString("nowPlaying", "")
          val memberCount = obj.optInt("memberCount", 1)
          upsertRoom(senderIp, p, code, title, hostName, active, nowPlaying, memberCount)
        } catch (_: Exception) {
        }
      }
    } catch (_: Exception) {
    } finally {
      try { sock?.close() } catch (_: Exception) {}
      if (udpSocket === sock) udpSocket = null
    }
  }

  private fun runHttpProbeLoop() {
    while (browsing.get()) {
      val candidates = LinkedHashSet<String>()
      for (sug in getSuggestedHostIps()) {
        sug["address"]?.let { candidates.add(it) }
      }
      candidates.add("192.168.43.1")
      candidates.add("192.168.137.1")
      val wifiNet = getWifiNetwork()

      for (ip in candidates) {
        if (!browsing.get()) break
        for (p in intArrayOf(3000, 3001)) {
          if (!browsing.get()) break
          var conn: HttpURLConnection? = null
          try {
            val url = URL("http://$ip:$p/offline-rooms")
            conn = (if (wifiNet != null) wifiNet.openConnection(url) else url.openConnection()) as HttpURLConnection
            conn.connectTimeout = 350
            conn.readTimeout = 400
            conn.requestMethod = "GET"
            if (conn.responseCode == 200) {
              val text = conn.inputStream.bufferedReader().use { it.readText() }
              val root = JSONObject(text)
              val roomsArr = root.optJSONArray("rooms")
              if (roomsArr != null && roomsArr.length() > 0) {
                for (i in 0 until roomsArr.length()) {
                  val r = roomsArr.optJSONObject(i) ?: continue
                  upsertRoom(
                    hostIp = ip,
                    port = r.optInt("port", p),
                    roomCode = r.optString("roomCode", "JAM"),
                    title = r.optString("title", "Offline Jam"),
                    hostName = r.optString("hostName", "Host"),
                    active = r.optBoolean("active", false),
                    nowPlaying = r.optString("nowPlaying", ""),
                    memberCount = r.optInt("memberCount", 1),
                  )
                }
              }
              break
            }
          } catch (_: Exception) {
          } finally {
            try { conn?.disconnect() } catch (_: Exception) {}
          }
        }
      }

      pruneExpired()
      try {
        Thread.sleep(1800L)
      } catch (_: InterruptedException) {
        break
      }
    }
  }

  private fun drainResolveQueue() {
    if (!resolving.compareAndSet(false, true)) return
    val next = resolveQueue.poll()
    if (next == null) {
      resolving.set(false)
      return
    }
    try {
      @Suppress("DEPRECATION")
      nsdManager?.resolveService(next, object : NsdManager.ResolveListener {
        override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
          resolving.set(false)
          handler.postDelayed({ drainResolveQueue() }, 120L)
        }

        override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
          @Suppress("DEPRECATION")
          val hostAddr = serviceInfo.host?.hostAddress
          val resolvedPort = serviceInfo.port
          if (!hostAddr.isNullOrEmpty() && resolvedPort > 0) {
            val parts = serviceInfo.serviceName.split("-", limit = 3)
            val code = if (parts.size >= 2) parts[1] else "JAM"
            val title = if (parts.size >= 3) parts[2] else "Offline Jam"
            upsertRoom(
              hostIp = hostAddr,
              port = resolvedPort,
              roomCode = code,
              title = title,
              hostName = title,
              active = false,
              nowPlaying = "",
              memberCount = 1,
              serviceName = serviceInfo.serviceName,
            )
          }
          resolving.set(false)
          handler.post { drainResolveQueue() }
        }
      })
    } catch (_: Exception) {
      resolving.set(false)
    }
  }

  private fun emitList() {
    handler.post {
      onRoomsChanged(discovered.values.map { it.payload })
    }
  }
}
