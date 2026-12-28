package com.wavejammobile

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import java.util.concurrent.ConcurrentLinkedDeque
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Low-latency synchronized AudioTrack playout engine with:
 * - Hardware AudioTimestamp clock alignment
 * - Lock-free packet queue & smooth linear fractional resampling (PLL speedRatio)
 * - 3-band Biquad EQ (Bass, Mid, Treble) + volume boost + master volume
 * - Real-time spectrum bar energy computation for React Native circular visualizer
 */
class WaveJamPlayerEngine(
  private val appContext: Context,
  private val clockSync: ClockSyncClient,
  private val onStats: (status: String, syncErrorMs: Double, bufferMs: Double) -> Unit,
  private val onLevels: (peak: Float, bins: FloatArray) -> Unit,
) {
  companion object {
    const val BLOCK_FRAMES = 240 // 5ms @ 48kHz (Online & File)
    const val ULTRA_LOW_BLOCK_FRAMES = 192 // 4ms @ 48kHz matches FastMixer burst cleanly with low thread churn
    private const val PLC_RING_SIZE = 1024
    private const val PLC_RING_MASK = PLC_RING_SIZE - 1
  }

  private val queue = ConcurrentLinkedDeque<JamProtocol.DecodedPacket>()
  private val enabledFlag = AtomicBoolean(false)
  private val runningFlag = AtomicBoolean(false)

  private var audioThread: Thread? = null
  private var audioTrack: AudioTrack? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var audioFocusRequest: AudioFocusRequest? = null
  @Suppress("DEPRECATION")
  private var legacyFocusListener: AudioManager.OnAudioFocusChangeListener? = null
  private var audioDeviceCallback: AudioDeviceCallback? = null
  @Volatile private var focusInterrupted: Boolean = false
  @Volatile private var clearCushionRequested: Boolean = false
  @Volatile private var streamReopenRequested: Boolean = false
  @Volatile private var enableStartedMonoMs: Double = 0.0
  @Volatile private var lastDeviceChangeRecoveryMonoMs: Double = 0.0
  @Volatile private var listenerServiceStarted: Boolean = false
  private var trackSampleRate: Int = 48000

  private val pushLock = Any()
  // Producer state (protected by pushLock across OkHttp & WebRTC threads)
  private var pushGen: Int = -1
  private var pushLastSeq: Long = -1L
  @Volatile private var lastConsumedGen: Int = -1
  @Volatile private var lastConsumedSeq: Long = -1L
  @Volatile private var resetRequested: Boolean = false
  @Volatile private var pendingCushionCreditMs: Double = 0.0

  // Synchronization & DSP parameters
  @Volatile var targetLatencyMs: Double = 120.0
  @Volatile var deviceTrimMs: Double = 0.0

  fun updateTargetLatency(nextMs: Double) {
    val clamped = nextMs.coerceIn(if (offlineDirectSync) 0.0 else 60.0, 2500.0)
    val delta = clamped - targetLatencyMs
    targetLatencyMs = clamped
    if (delta > 0.0) {
      pendingCushionCreditMs += delta
    }
  }
  @Volatile var volume: Float = 1.4f
  @Volatile var masterVolume: Float = 1.0f
  @Volatile var muted: Boolean = false
  @Volatile var spatialMode: String = "stereo"
    private set

  @Volatile var latestStatus: String = "waiting"
  @Volatile var latestSyncErrorMs: Double = 0.0
  @Volatile var latestBufferedMs: Double = 0.0
  @Volatile var latestAutoCushionMs: Double = 0.0
  @Volatile var latestEffectiveOffsetMs: Double = 0.0
  @Volatile var latestHwDelayMs: Double = 0.0
  @Volatile var activeOutputEngine: String = "AAudio"
  @Volatile var autoSyncEnabled: Boolean = true
  @Volatile var p2pTransportActive: Boolean = false
  @Volatile private var activeClockSync: ClockSyncClient = clockSync

  fun setActiveClockSync(nextClock: ClockSyncClient) {
    activeClockSync = nextClock
  }
  @Volatile var autoResyncRequested: Boolean = false
  @Volatile var manualResyncRequested: Boolean = false
  @Volatile var autoResyncCount: Int = 0
  @Volatile var lastResyncAtMs: Long = 0L
  @Volatile var offlineDirectSync: Boolean = false
  @Volatile var offlineSourceType: String = "system"

  // Continuous playback buffer state (owned by audioThread)
  private var currPacket: JamProtocol.DecodedPacket? = null
  private var currPos: Double = 0.0
  private var currGen: Int = -1
  private var lastSeq: Long = -1L
  private var nextStartFrameIndex: Long = 0L
  private var nextPacketStartServerMs: Double = Double.NaN
  private var speedRatio: Double = 1.0
  private var filteredErrorMs: Double = 0.0
  private var pitchLocked: Boolean = false
  private var wasUnderrun: Boolean = true
  private var totalFramesWritten: Long = 0L
  private var lastStatsReportMs: Long = 0L
  private var lastLevelsReportMs: Long = 0L
  private var fadeSamplesRemaining: Int = 0
  private var fadeDenomSamples: Int = 240
  private val fadeTotalSamples: Int = 240
  private var crossfadeBlend: Boolean = false
  private var crossfadeFromL: Float = 0f
  private var crossfadeFromR: Float = 0f
  private var holdFramesRemaining: Int = 0
  private var autoCushionMs: Double = 0.0
  private var lateStreaks: Int = 0
  private var lastUnderrunAtMs: Long = 0L
  @Volatile private var lastOnlineLowMarginMs: Long = 0L

  // 3-band Biquad EQ state (stereo)
  private var eqBassDb: Float = 0f
  private var eqMidDb: Float = 0f
  private var eqTrebleDb: Float = 0f
  @Volatile private var eqDirty = true
  private val lowShelf = BiquadFilter()
  private val midPeak = BiquadFilter()
  private val highShelf = BiquadFilter()
  private val subLowPass = BiquadFilter()
  private var subLpfConfiguredRate: Int = 0
  private var smoothLL: Float = 1f
  private var smoothRL: Float = 0f
  private var smoothLR: Float = 0f
  private var smoothRR: Float = 1f
  private var smoothSub: Float = 0f
  private val dspTelemetryFloat = FloatArray(1024)
  private val islandBars4 = FloatArray(4)
  private var lastIslandLevelsMs: Long = 0L
  private var islandSubLp: Float = 0f
  private var islandLowLp: Float = 0f
  private var islandMidLp: Float = 0f
  private var islandBassSlow: Float = 0.05f

  private var lastOutL = 0f
  private var lastOutR = 0f
  private val plcHistL = FloatArray(PLC_RING_SIZE)
  private val plcHistR = FloatArray(PLC_RING_SIZE)
  private var plcWriteIdx: Int = 0
  private var plcValidSamples: Int = 0
  private var plcPeriod: Int = 240
  private var plcReadOffset: Int = 0
  private var plcGapFrames: Int = 0
  private var plcGain: Float = 1f
  private var plcActive: Boolean = false
  private var smoothedOnlineHwDelayMs: Double = Double.NaN
  @Volatile private var lastOnlineBumpAtMs: Long = 0L
  @Volatile private var offlineArrivalEnvelopeMs: Double = 8.5
  private val spectrumSmooth = FloatArray(32)

  fun isEnabled(): Boolean = enabledFlag.get()

  fun currentOutputSampleRate(): Int = trackSampleRate

  fun enable() {
    if (enabledFlag.getAndSet(true)) return
    resetBuffer()
    autoResyncCount = 0
    lastResyncAtMs = 0L
    autoCushionMs = 0.0
    lastUnderrunAtMs = 0L
    focusInterrupted = false
    clearCushionRequested = false
    streamReopenRequested = false
    enableStartedMonoMs = activeClockSync.monoMs()
    lastDeviceChangeRecoveryMonoMs = 0.0
    acquireWakeLock()
    acquireWifiLock()
    requestMediaAudioFocus()
    registerAudioRouteCallback()
    startListenerForegroundService()
    startAudioThread()
  }

  fun disable() {
    enabledFlag.set(false)
    unregisterAudioRouteCallback()
    stopAudioThread()
    stopListenerForegroundService()
    abandonMediaAudioFocus()
    focusInterrupted = false
    clearCushionRequested = false
    streamReopenRequested = false
    releaseWifiLock()
    releaseWakeLock()
    resetBuffer()
    autoCushionMs = 0.0
    lastUnderrunAtMs = 0L
    latestStatus = "waiting"
    latestBufferedMs = 0.0
    latestSyncErrorMs = 0.0
    onStats("waiting", 0.0, 0.0)
  }

  fun requestRealtimeAudit() {
    if (autoSyncEnabled && enabledFlag.get()) {
      autoResyncRequested = true
    }
  }

  fun requestManualResync() {
    if (enabledFlag.get()) {
      manualResyncRequested = true
    }
  }

  fun onStreamGenerationRestarted(clearCushion: Boolean = true) {
    if (!enabledFlag.get()) return
    offlineArrivalEnvelopeMs = 8.5
    if (clearCushion) {
      clearCushionRequested = true
      manualResyncRequested = true
    }
  }

  fun recoverAfterObstacle(reopenStream: Boolean = true) {
    if (!enabledFlag.get()) return
    val cs = activeClockSync
    val keepWindowMs = max(
      targetLatencyMs + abs(deviceTrimMs) + latestHwDelayMs + 70.0,
      if (offlineDirectSync) 85.0 else 320.0,
    )
    synchronized(pushLock) {
      if (cs.initialized) {
        val nowMs = cs.nowServerMs()
        while (queue.isNotEmpty()) {
          val head = queue.peekFirst() ?: break
          val headEndMs = head.captureServerTimeMs + (head.frameCount * 1000.0) / head.sampleRate
          if (headEndMs < nowMs - keepWindowMs) {
            queue.pollFirst()
          } else {
            break
          }
        }
      } else {
        while (queue.size > 4) {
          queue.pollFirst()
        }
      }
    }
    offlineArrivalEnvelopeMs = 8.5
    clearCushionRequested = true
    resetRequested = true
    manualResyncRequested = true
    if (reopenStream) {
      streamReopenRequested = true
    }
    cs.recalibrateBurst(resetSamples = false)
  }

  fun resetBuffer() {
    queue.clear()
    pushGen = -1
    pushLastSeq = -1L
    lastConsumedGen = -1
    lastConsumedSeq = -1L
    autoCushionMs = 0.0
    offlineArrivalEnvelopeMs = 8.5
    autoResyncRequested = false
    manualResyncRequested = false
    lastUnderrunAtMs = 0L
    if (runningFlag.get()) {
      resetRequested = true
    }
    latestBufferedMs = 0.0
    latestSyncErrorMs = 0.0
    latestStatus = "waiting"
  }

  private fun startListenerForegroundService() {
    if (WaveJamCoordinator.shared?.isCapturing == true) return
    try {
      val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
        action = WaveJamCaptureService.ACTION_START_LISTENER
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        appContext.startForegroundService(i)
      } else {
        appContext.startService(i)
      }
      listenerServiceStarted = true
    } catch (_: Exception) {
    }
  }

  private fun stopListenerForegroundService() {
    if (!listenerServiceStarted && WaveJamCaptureService.activeInstance == null) return
    listenerServiceStarted = false
    if (WaveJamCoordinator.shared?.isCapturing == true) return
    try {
      val i = Intent(appContext, WaveJamCaptureService::class.java).apply {
        action = WaveJamCaptureService.ACTION_STOP_LISTENER
      }
      appContext.startService(i)
    } catch (_: Exception) {
    }
  }

  private fun acquireWifiLock() {
    if (wifiLock != null) return
    try {
      val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        @Suppress("DEPRECATION")
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      wifiLock = wm.createWifiLock(mode, "WaveJam::PlayerWifiLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseWifiLock() {
    try {
      wifiLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    wifiLock = null
  }

  private fun isCallAudioMode(mode: Int): Boolean {
    return mode == AudioManager.MODE_RINGTONE ||
      mode == AudioManager.MODE_IN_CALL ||
      mode == AudioManager.MODE_IN_COMMUNICATION ||
      (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && mode == AudioManager.MODE_COMMUNICATION_REDIRECT)
  }

  private fun registerAudioRouteCallback() {
    if (audioDeviceCallback != null) return
    try {
      val am = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      val cb = object : AudioDeviceCallback() {
        private var initialSnapshotSeen = false

        private fun handleRouteChange(devices: Array<out AudioDeviceInfo>?, isAddition: Boolean) {
          if (!enabledFlag.get() || devices == null || devices.isEmpty()) return
          if (isAddition && !initialSnapshotSeen) {
            initialSnapshotSeen = true
            return
          }
          if (!devices.any { it.isSink }) return
          val nowM = activeClockSync.monoMs()
          if (nowM - enableStartedMonoMs < 1500.0) return
          if (isCallAudioMode(try { am.mode } catch (_: Exception) { AudioManager.MODE_NORMAL })) return
          if (nowM - lastDeviceChangeRecoveryMonoMs < 1500.0) return
          lastDeviceChangeRecoveryMonoMs = nowM
          recoverAfterObstacle(reopenStream = true)
        }

        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
          handleRouteChange(addedDevices, isAddition = true)
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
          initialSnapshotSeen = true
          handleRouteChange(removedDevices, isAddition = false)
        }
      }
      audioDeviceCallback = cb
      am.registerAudioDeviceCallback(cb, Handler(Looper.getMainLooper()))
    } catch (_: Exception) {
    }
  }

  private fun unregisterAudioRouteCallback() {
    val cb = audioDeviceCallback ?: return
    audioDeviceCallback = null
    try {
      val am = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      am.unregisterAudioDeviceCallback(cb)
    } catch (_: Exception) {
    }
  }

  private fun requestMediaAudioFocus() {
    try {
      val am = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      val listener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
          AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
            focusInterrupted = true
          }
          AudioManager.AUDIOFOCUS_GAIN -> {
            val wasInterrupted = focusInterrupted
            focusInterrupted = false
            if (wasInterrupted && enabledFlag.get()) {
              recoverAfterObstacle(reopenStream = true)
            }
          }
        }
      }
      legacyFocusListener = listener
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
          .setAudioAttributes(
            AudioAttributes.Builder()
              .setUsage(AudioAttributes.USAGE_MEDIA)
              .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
              .build()
          )
          .setWillPauseWhenDucked(false)
          .setOnAudioFocusChangeListener(listener)
          .build()
        audioFocusRequest = req
        am.requestAudioFocus(req)
      } else {
        @Suppress("DEPRECATION")
        am.requestAudioFocus(listener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
      }
    } catch (_: Exception) {
    }
  }

  private fun abandonMediaAudioFocus() {
    try {
      val am = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
        audioFocusRequest = null
      } else {
        @Suppress("DEPRECATION")
        legacyFocusListener?.let { am.abandonAudioFocus(it) }
      }
    } catch (_: Exception) {
    }
    legacyFocusListener = null
  }

  private fun acquireWakeLock() {
    if (wakeLock != null) return
    try {
      val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
      wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WaveJam::PlayerWakeLock")?.apply {
        acquire(4 * 60 * 60 * 1000L)
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseWakeLock() {
    try {
      wakeLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    wakeLock = null
  }

  fun setEq(bass: Float, mid: Float, treble: Float) {
    eqBassDb = bass.coerceIn(-12f, 12f)
    eqMidDb = mid.coerceIn(-12f, 12f)
    eqTrebleDb = treble.coerceIn(-12f, 12f)
    eqDirty = true
  }

  fun setSpatialMode(mode: String?): String {
    val lowered = mode?.trim()?.lowercase()
    val clean = if (lowered == "left" || lowered == "right" || lowered == "sub") lowered else "stereo"
    spatialMode = clean
    return clean
  }

  fun pushPacketBytes(bytes: ByteArray) {
    if (!enabledFlag.get()) return
    if (bytes.size < JamProtocol.HEADER_BYTES) return
    val hdr = java.nio.ByteBuffer.wrap(bytes, 0, JamProtocol.HEADER_BYTES).order(java.nio.ByteOrder.LITTLE_ENDIAN)
    if (hdr.getInt(0) != JamProtocol.MAGIC_JAM1) return
    val hdrLen = JamProtocol.HEADER_BYTES
    val hdrGen = hdr.getShort(6).toInt() and 0xffff
    val hdrSeq = hdr.getInt(8).toLong() and 0xffffffffL
    val hdrCaptureMs = hdr.getDouble(20)
    // Reject redundant/already-consumed packets (e.g. WJD3 prev2/prev) before decoding or allocating
    if (hdrGen == lastConsumedGen && hdrSeq <= lastConsumedSeq) return
    synchronized(pushLock) {
      val last = queue.peekLast()
      val seqWentBackwards = pushLastSeq >= 0L && (hdrSeq + 8L < pushLastSeq)
      val timeWentBackwards = last != null && (hdrCaptureMs + 500.0 < last.captureServerTimeMs)
      val lastEndMs = if (last != null) last.captureServerTimeMs + (last.frameCount * 1000.0) / last.sampleRate else Double.NaN
      val continuousGenChange = hdrGen != pushGen && last != null && !timeWentBackwards && abs(hdrCaptureMs - lastEndMs) <= 350.0
      val streamRestarted = (hdrGen != pushGen && !continuousGenChange) || seqWentBackwards || timeWentBackwards
      if (!streamRestarted && hdrSeq <= pushLastSeq) {
        if (hdrGen != pushGen || (pushLastSeq - hdrSeq) !in 1L..6L) return
        if (queue.any { it.generation == hdrGen && it.seq == hdrSeq }) return
      }
    }
    if (bytes.size <= hdrLen) return
    val pkt = JamProtocol.decodePacket(bytes) ?: return
    enqueueDecodedPacket(pkt)
  }

  private fun enqueueDecodedPacket(pkt: JamProtocol.DecodedPacket) {
    if (pkt.generation == lastConsumedGen && pkt.seq <= lastConsumedSeq) return
    synchronized(pushLock) {
      val last = queue.peekLast()
      val seqWentBackwards = pushLastSeq >= 0L && (pkt.seq + 8L < pushLastSeq)
      val timeWentBackwards = last != null && (pkt.captureServerTimeMs + 500.0 < last.captureServerTimeMs)
      val lastEndMs = if (last != null) last.captureServerTimeMs + (last.frameCount * 1000.0) / last.sampleRate else Double.NaN
      val continuousGenChange = pkt.generation != pushGen && last != null && !timeWentBackwards && abs(pkt.captureServerTimeMs - lastEndMs) <= 350.0
      val streamRestarted = (pkt.generation != pushGen && !continuousGenChange) || seqWentBackwards || timeWentBackwards
      if (continuousGenChange) {
        pushGen = pkt.generation
        pushLastSeq = pkt.seq - 1L
      } else if (streamRestarted) {
        pushGen = pkt.generation
        pushLastSeq = -1L
        // Drop stale packets from any previous generation while preserving audio-thread isolation
        while (true) {
          val head = queue.peekFirst() ?: break
          if (head.generation == pkt.generation && head.seq >= pkt.seq && head.captureServerTimeMs + 500.0 >= pkt.captureServerTimeMs) break
          queue.pollFirst()
        }
      }
      if (pkt.seq <= pushLastSeq) {
        if (pkt.generation == pushGen && pushLastSeq - pkt.seq in 1L..6L && !(pkt.generation == lastConsumedGen && pkt.seq <= lastConsumedSeq)) {
          // Insert genuinely missed out-of-order UDP packet only if not already consumed
          val snapshot = queue.toList()
          if (snapshot.none { it.generation == pkt.generation && it.seq == pkt.seq }) {
            queue.clear()
            var inserted = false
            for (existing in snapshot) {
              if (!inserted && pkt.seq < existing.seq) {
                queue.addLast(pkt)
                inserted = true
              }
              queue.addLast(existing)
            }
            if (!inserted) queue.addLast(pkt)
          }
        }
        return
      }
      if (offlineDirectSync && !focusInterrupted) {
        val cs = activeClockSync
        if (cs.initialized) {
          val ageMs = cs.nowServerMs() - pkt.captureServerTimeMs
          val envCap = 22.0
          if (ageMs in 0.5..65.0) {
            val envAlpha = if (ageMs > offlineArrivalEnvelopeMs) 0.14 else 0.045
            offlineArrivalEnvelopeMs = (offlineArrivalEnvelopeMs * (1.0 - envAlpha) + ageMs * envAlpha).coerceIn(5.0, envCap)
          }
        }
      }
      if (!offlineDirectSync) {
        // Keep queue clean without injecting synthetic silent packets at push time; renderBlock bridges real gaps seamlessly
      }
      pushLastSeq = pkt.seq
      queue.addLast(pkt)
      while (queue.size > 140) {
        queue.pollFirst()
      }
    }
  }

  private fun startAudioThread() {
    if (runningFlag.getAndSet(true)) return
    audioThread = Thread({
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
      runAudioLoop()
    }, "WaveJamAudioOut").apply { start() }
  }

  private fun stopAudioThread() {
    runningFlag.set(false)
    WaveJamAAudioBridge.nativeSignalStop()
    try {
      audioThread?.join(600)
    } catch (_: InterruptedException) {
    }
    audioThread = null
    WaveJamAAudioBridge.nativeClose()
    releaseTrack()
  }

  private fun resolveNativeOutputSampleRate(): Int {
    return try {
      val mgr = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      val raw = mgr?.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE)?.toIntOrNull()
      if (raw == 44100 || raw == 48000) raw else 48000
    } catch (_: Exception) {
      48000
    }
  }

  private fun createTrack(
    rate: Int,
    lowLatency: Boolean,
    useNativeMinSize: Boolean,
    useGameUsage: Boolean,
  ): AudioTrack? {
    val attrs = AudioAttributes.Builder()
      .setUsage(if (useGameUsage) AudioAttributes.USAGE_GAME else AudioAttributes.USAGE_MEDIA)
      .setContentType(if (useGameUsage) AudioAttributes.CONTENT_TYPE_SONIFICATION else AudioAttributes.CONTENT_TYPE_MUSIC)
      .build()

    val fmt = AudioFormat.Builder()
      .setSampleRate(rate)
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
      .build()

    val builder = AudioTrack.Builder()
      .setAudioAttributes(attrs)
      .setAudioFormat(fmt)
      .setTransferMode(AudioTrack.MODE_STREAM)

    if (useNativeMinSize) {
      val rawMin = AudioTrack.getMinBufferSize(
        rate,
        AudioFormat.CHANNEL_OUT_STEREO,
        AudioFormat.ENCODING_PCM_16BIT
      )
      val minFloor = BLOCK_FRAMES * 4 * 4 // 20ms minimum HAL ring
      val minBuf = if (rawMin > 0) {
        rawMin.coerceAtLeast(minFloor)
      } else {
        BLOCK_FRAMES * 4 * 6
      }
      builder.setBufferSizeInBytes(minBuf)
    }

    if (lowLatency && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
    }
    val track = builder.build()
    if (!useNativeMinSize && track.state == AudioTrack.STATE_INITIALIZED && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      val targetFrames = (rate / 55).coerceAtLeast(BLOCK_FRAMES * 3) // ~18ms FastMixer ring
      val cap = track.bufferCapacityInFrames
      if (cap < BLOCK_FRAMES * 3) {
        track.release()
        return null
      }
      track.setBufferSizeInFrames(min(cap, targetFrames))
      if (track.bufferSizeInFrames < BLOCK_FRAMES * 3) {
        track.release()
        return null
      }
    }
    return track
  }

  private fun createInitializedTrack(): AudioTrack {
    val nativeRate = resolveNativeOutputSampleRate()
    // Escape OEM deep_buffer (120-320ms on USAGE_MEDIA+MUSIC) cleanly via USAGE_GAME if low-latency isn't granted
    val candidates = listOf(
      Triple(nativeRate, true, false),
      Triple(nativeRate, true, true),
      Triple(nativeRate, false, true),
      Triple(48000, false, true),
      Triple(44100, false, true),
    )
    var bestFallback: AudioTrack? = null
    var bestFallbackRate = 48000
    for ((rate, lowLat, useMin) in candidates) {
      for (useGame in listOf(false, true)) {
        val t = try {
          createTrack(rate, lowLat, useMin, useGame)
        } catch (_: Exception) {
          null
        }
        if (t != null && t.state == AudioTrack.STATE_INITIALIZED) {
          val lowLatGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            t.performanceMode == AudioTrack.PERFORMANCE_MODE_LOW_LATENCY
          val smallRing = Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
            t.bufferSizeInFrames <= rate / 20 // <= 50ms
          if ((lowLat && lowLatGranted) || smallRing) {
            bestFallback?.release()
            trackSampleRate = rate
            return t
          }
          if (bestFallback == null) {
            bestFallback = t
            bestFallbackRate = rate
          } else {
            try { t.release() } catch (_: Exception) {}
          }
        } else {
          try { t?.release() } catch (_: Exception) {}
        }
      }
    }
    if (bestFallback != null) {
      trackSampleRate = bestFallbackRate
      return bestFallback
    }
    throw IllegalStateException("Unable to initialize AudioTrack on device")
  }

  private fun releaseTrack() {
    try {
      audioTrack?.pause()
      audioTrack?.flush()
      audioTrack?.release()
    } catch (_: Exception) {
    }
    audioTrack = null
    totalFramesWritten = 0L
  }

  private fun processDspToPcm(
    floatL: FloatArray,
    floatR: FloatArray,
    outPcm: ShortArray,
    blockFrames: Int,
  ): Float {
    if (eqDirty || subLpfConfiguredRate != trackSampleRate) {
      val fs = trackSampleRate.toDouble()
      lowShelf.configureLowShelf(fs, 110.0, eqBassDb.toDouble())
      midPeak.configurePeak(fs, 1000.0, 1.0, eqMidDb.toDouble())
      highShelf.configureHighShelf(fs, 5500.0, eqTrebleDb.toDouble())
      if (subLpfConfiguredRate != trackSampleRate) {
        subLowPass.configureLowPass(fs, 160.0, 0.70710678)
        subLowPass.reset()
        subLpfConfiguredRate = trackSampleRate
      }
      eqDirty = false
    }
    val rawGain = volume * masterVolume
    val effGain = if (muted) 0f else rawGain
    val mode = spatialMode
    val tLL: Float
    val tRL: Float
    val tLR: Float
    val tRR: Float
    val tSub: Float
    when (mode) {
      "left" -> {
        tLL = 1f; tRL = 0f; tLR = 1f; tRR = 0f; tSub = 0f
      }
      "right" -> {
        tLL = 0f; tRL = 1f; tLR = 0f; tRR = 1f; tSub = 0f
      }
      "sub" -> {
        tLL = 0f; tRL = 0f; tLR = 0f; tRR = 0f; tSub = 1f
      }
      else -> {
        tLL = 1f; tRL = 0f; tLR = 0f; tRR = 1f; tSub = 0f
      }
    }
    if (tSub > 0f && smoothSub <= 0.0005f) {
      subLowPass.reset()
    }
    val ramp = 0.0022f
    val invEffGain = if (effGain > 0.05f) 1f / effGain else 0f
    var blockPeak = 0f
    for (i in 0 until blockFrames) {
      smoothLL += (tLL - smoothLL) * ramp
      smoothRL += (tRL - smoothRL) * ramp
      smoothLR += (tLR - smoothLR) * ramp
      smoothRR += (tRR - smoothRR) * ramp
      smoothSub += (tSub - smoothSub) * ramp

      var l = floatL[i] * effGain
      var r = floatR[i] * effGain
      if (eqBassDb != 0f) {
        l = lowShelf.processL(l)
        r = lowShelf.processR(r)
      }
      if (eqMidDb != 0f) {
        l = midPeak.processL(l)
        r = midPeak.processR(r)
      }
      if (eqTrebleDb != 0f) {
        l = highShelf.processL(l)
        r = highShelf.processR(r)
      }
      val subSample = if (tSub > 0f || smoothSub > 0.0005f) {
        subLowPass.processL(((l + r) * 0.5f) * 1.38f)
      } else {
        0f
      }
      var mixL = l * smoothLL + r * smoothRL + subSample * smoothSub
      var mixR = l * smoothLR + r * smoothRR + subSample * smoothSub

      // Smooth soft-knee limiter prevents hard-clipping creaks at >100% boost while preserving exact unity below 0.88
      mixL = softClipDsp(mixL)
      mixR = softClipDsp(mixR)
      val al = abs(mixL)
      val ar = abs(mixR)
      if (al > blockPeak) blockPeak = al
      if (ar > blockPeak) blockPeak = ar

      if (i < dspTelemetryFloat.size) {
        dspTelemetryFloat[i] = if (invEffGain > 0f) {
          ((mixL + mixR) * 0.5f * invEffGain).coerceIn(-1.5f, 1.5f)
        } else {
          val uL = floatL[i] * smoothLL + floatR[i] * smoothRL + floatL[i] * smoothSub
          val uR = floatL[i] * smoothLR + floatR[i] * smoothRR + floatR[i] * smoothSub
          ((uL + uR) * 0.5f).coerceIn(-1.5f, 1.5f)
        }
      }

      outPcm[i * 2] = (if (mixL < 0f) mixL * 32768f else mixL * 32767f).roundToInt().coerceIn(-32768, 32767).toShort()
      outPcm[i * 2 + 1] = (if (mixR < 0f) mixR * 32768f else mixR * 32767f).roundToInt().coerceIn(-32768, 32767).toShort()
    }
    return blockPeak
  }

  private fun emitTelemetryTick(floatL: FloatArray, blockFrames: Int, blockPeak: Float) {
    val signal = if (blockFrames <= dspTelemetryFloat.size) dspTelemetryFloat else floatL
    val coord = WaveJamCoordinator.shared
    if (coord != null && coord.partyController.isEnabled()) {
      coord.partyController.processFloat(signal, blockFrames, trackSampleRate, muted)
    }
    if (coord != null && !coord.isUiForeground) {
      if (coord.shouldFeedReceiverIslandLevels()) {
        val sr = trackSampleRate.coerceAtLeast(8000).toFloat()
        val subAlpha = min(0.35f, 750f / sr)
        val lowAlpha = min(0.55f, 2200f / sr)
        val midAlpha = min(0.75f, 7500f / sr)
        var subPeak = 0f
        var lowMidPeak = 0f
        var vocalPeak = 0f
        var highPeak = 0f
        for (k in 0 until blockFrames) {
          val x = signal[k]
          islandSubLp += (x - islandSubLp) * subAlpha
          islandLowLp += (x - islandLowLp) * lowAlpha
          islandMidLp += (x - islandMidLp) * midAlpha
          val subA = abs(islandSubLp)
          val lowMidA = abs(islandLowLp - islandSubLp)
          val vocalA = abs(islandMidLp - islandLowLp)
          val highA = abs(x - islandMidLp)
          if (subA > subPeak) subPeak = subA
          if (lowMidA > lowMidPeak) lowMidPeak = lowMidA
          if (vocalA > vocalPeak) vocalPeak = vocalA
          if (highA > highPeak) highPeak = highA
        }
        islandBassSlow = islandBassSlow * 0.94f + subPeak * 0.06f
        val kickRatio = ((subPeak - islandBassSlow * 0.85f) / (islandBassSlow + 0.06f)).coerceIn(0f, 1f)
        val b0 = if (muted) 0f else min(1f, sqrt(subPeak * 1.45f) * 0.72f + kickRatio * 0.42f)
        val b1 = if (muted) 0f else min(1f, sqrt(max(subPeak, lowMidPeak) * 1.65f) * 0.70f + kickRatio * 0.58f)
        val b2 = if (muted) 0f else min(1f, sqrt(vocalPeak * 1.9f) * 0.82f + kickRatio * 0.25f)
        val b3 = if (muted) 0f else min(1f, sqrt(highPeak * 2.4f) * 0.86f)
        islandBars4[0] = islandBars4[0] * (if (b0 > islandBars4[0]) 0.25f else 0.72f) + b0 * (if (b0 > islandBars4[0]) 0.75f else 0.28f)
        islandBars4[1] = islandBars4[1] * (if (b1 > islandBars4[1]) 0.22f else 0.74f) + b1 * (if (b1 > islandBars4[1]) 0.78f else 0.26f)
        islandBars4[2] = islandBars4[2] * (if (b2 > islandBars4[2]) 0.30f else 0.68f) + b2 * (if (b2 > islandBars4[2]) 0.70f else 0.32f)
        islandBars4[3] = islandBars4[3] * (if (b3 > islandBars4[3]) 0.25f else 0.62f) + b3 * (if (b3 > islandBars4[3]) 0.75f else 0.38f)

        val nowIsland = System.currentTimeMillis()
        if (nowIsland - lastIslandLevelsMs >= 35L) {
          lastIslandLevelsMs = nowIsland
          coord.onReceiverIslandLevels(islandBars4)
        }
      }
      return
    }
    val nowWall = System.currentTimeMillis()
    if (nowWall - lastLevelsReportMs >= 75L) {
      lastLevelsReportMs = nowWall
      computeSpectrumAndEmit(signal, blockFrames, blockPeak)
    }
    if (nowWall - lastStatsReportMs >= 400L) {
      lastStatsReportMs = nowWall
      onStats(latestStatus, latestSyncErrorMs, latestBufferedMs)
    }
  }

  private fun runAudioLoop() {
    val fallbackOutPcm = ShortArray(BLOCK_FRAMES * 2)
    val fallbackFloatL = FloatArray(BLOCK_FRAMES)
    val fallbackFloatR = FloatArray(BLOCK_FRAMES)
    val ts = AudioTimestamp()

    while (runningFlag.get() && enabledFlag.get()) {
      // Reset consumer-owned playout state cleanly inside audio thread on each stream init
      currPacket = null
      currPos = 0.0
      currGen = -1
      lastSeq = -1L
      lastConsumedGen = -1
      lastConsumedSeq = -1L
      wasUnderrun = true
      pitchLocked = false
      speedRatio = 1.0
      filteredErrorMs = 0.0
      fadeSamplesRemaining = 0
      holdFramesRemaining = 0
      eqDirty = true

      // Primary path: native C++ AAudio low-latency callback engine (API 27+), matching Chrome WebAudio
      val nativeRate = resolveNativeOutputSampleRate()
      val useUltraLow = offlineDirectSync && offlineSourceType != "file"
      val aaudioBlockFrames = if (useUltraLow) ULTRA_LOW_BLOCK_FRAMES else BLOCK_FRAMES
      val outPcm = ShortArray(aaudioBlockFrames * 2)
      val floatL = FloatArray(aaudioBlockFrames)
      val floatR = FloatArray(aaudioBlockFrames)
      val aaudioRate = if (WaveJamAAudioBridge.isSupported()) {
        try {
          WaveJamAAudioBridge.nativeOpen(nativeRate, useUltraLow)
        } catch (_: Exception) {
          -1
        }
      } else -1

      val am = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      var wasCallMode = false
      var callSettledSinceMonoMs = 0.0
      var prevLoopMonoMs = 0.0

      if (aaudioRate > 0) {
        activeOutputEngine = "AAudio"
        trackSampleRate = aaudioRate
        val streamOpenedMonoMs = activeClockSync.monoMs()
        while (runningFlag.get() && enabledFlag.get()) {
          if (useUltraLow != (offlineDirectSync && offlineSourceType != "file")) {
            break
          }
          val cs = activeClockSync
          val nowMonoMs = cs.monoMs()
          val loopGapMs = if (prevLoopMonoMs > 0.0) nowMonoMs - prevLoopMonoMs else 0.0
          prevLoopMonoMs = nowMonoMs
          val curAudioMode = try { am?.mode ?: AudioManager.MODE_NORMAL } catch (_: Exception) { AudioManager.MODE_NORMAL }
          val inCallNow = isCallAudioMode(curAudioMode)
          if (inCallNow) {
            wasCallMode = true
            callSettledSinceMonoMs = 0.0
          } else if (wasCallMode) {
            if (callSettledSinceMonoMs == 0.0) {
              callSettledSinceMonoMs = nowMonoMs
            } else if (nowMonoMs - callSettledSinceMonoMs >= 180.0) {
              wasCallMode = false
              callSettledSinceMonoMs = 0.0
              recoverAfterObstacle(reopenStream = true)
            }
          }
          if (loopGapMs > 450.0 && (nowMonoMs - streamOpenedMonoMs) > 800.0) {
            recoverAfterObstacle(reopenStream = true)
          }
          if (streamReopenRequested && !inCallNow && !focusInterrupted) {
            streamReopenRequested = false
            break
          }
          val nowServerMs = nowMonoMs + cs.offsetMs
          val rawHwMs = WaveJamAAudioBridge.nativeGetDelayMs()
          val hwDelayMs = if (!offlineDirectSync) {
            if (!smoothedOnlineHwDelayMs.isFinite()) {
              smoothedOnlineHwDelayMs = rawHwMs
            } else {
              smoothedOnlineHwDelayMs += (rawHwMs - smoothedOnlineHwDelayMs).coerceIn(-1.5, 1.5) * 0.25
            }
            smoothedOnlineHwDelayMs
          } else {
            rawHwMs
          }
          latestHwDelayMs = hwDelayMs
          val speakerOutServerMs = nowServerMs + hwDelayMs

          if (inCallNow || focusInterrupted) {
            outPcm.fill(0)
            floatL.fill(0f)
            synchronized(pushLock) {
              while (queue.size > 4) {
                queue.pollFirst()
              }
            }
            if (!WaveJamAAudioBridge.nativeWrite(outPcm, aaudioBlockFrames)) {
              break
            }
            emitTelemetryTick(floatL, aaudioBlockFrames, 0f)
            continue
          }

          renderBlock(floatL, floatR, aaudioBlockFrames, speakerOutServerMs, nowServerMs, hwDelayMs)
          val blockPeak = processDspToPcm(floatL, floatR, outPcm, aaudioBlockFrames)
          if (!WaveJamAAudioBridge.nativeWrite(outPcm, aaudioBlockFrames)) {
            break
          }
          emitTelemetryTick(floatL, aaudioBlockFrames, blockPeak)
        }
        WaveJamAAudioBridge.nativeClose()
        continue
      }

      // Fallback path: Java AudioTrack (API 24-26 or rare ROMs without AAudio)
      val track = try {
        createInitializedTrack()
      } catch (_: Exception) {
        try {
          Thread.sleep(250)
        } catch (_: InterruptedException) {
          break
        }
        continue
      }

      activeOutputEngine = "AudioTrack"
      audioTrack = track
      totalFramesWritten = 0L
      try {
        track.play()
      } catch (_: Exception) {
        releaseTrack()
        continue
      }

      val bufMsFloor = (track.bufferSizeInFrames * 1000.0 / trackSampleRate).coerceIn(15.0, 280.0)
      var lastHwDelayMs = (bufMsFloor + if (bufMsFloor < 110.0) 18.0 else 0.0).coerceIn(24.0, 300.0)
      var zeroWriteCount = 0

      while (runningFlag.get() && enabledFlag.get()) {
        // Compute exact server time when the *next* sample written to AudioTrack reaches speakers
        val cs = activeClockSync
        val nowMonoMs = cs.monoMs()
        val loopGapMs = if (prevLoopMonoMs > 0.0) nowMonoMs - prevLoopMonoMs else 0.0
        prevLoopMonoMs = nowMonoMs
        val curAudioMode = try { am?.mode ?: AudioManager.MODE_NORMAL } catch (_: Exception) { AudioManager.MODE_NORMAL }
        val inCallNow = isCallAudioMode(curAudioMode)
        if (inCallNow) {
          wasCallMode = true
          callSettledSinceMonoMs = 0.0
        } else if (wasCallMode) {
          if (callSettledSinceMonoMs == 0.0) {
            callSettledSinceMonoMs = nowMonoMs
          } else if (nowMonoMs - callSettledSinceMonoMs >= 180.0) {
            wasCallMode = false
            callSettledSinceMonoMs = 0.0
            recoverAfterObstacle(reopenStream = true)
          }
        }
        if (loopGapMs > 450.0) {
          recoverAfterObstacle(reopenStream = true)
        }
        if (streamReopenRequested && !inCallNow && !focusInterrupted) {
          streamReopenRequested = false
          break
        }
        val nowServerMs = nowMonoMs + cs.offsetMs

        if (totalFramesWritten >= track.bufferSizeInFrames) {
          val hasTs = try {
            track.getTimestamp(ts)
          } catch (_: Exception) {
            false
          }
          val tsAgeMs = nowMonoMs - (ts.nanoTime / 1_000_000.0)
          val maxPlausibleQueued = max(track.bufferSizeInFrames * 3L, (trackSampleRate * 0.65).toLong())
          if (hasTs && ts.framePosition > 0L && tsAgeMs in -15.0..1500.0 && totalFramesWritten >= ts.framePosition) {
            val framesQueued = totalFramesWritten - ts.framePosition
            if (framesQueued <= maxPlausibleQueued) {
              val baseHwMs = (framesQueued * 1000.0 / trackSampleRate) - max(0.0, tsAgeMs)
              // Include downstream kernel DMA / SmartPA speaker DSP pipeline (~18ms on phone speakers)
              val hwMs = baseHwMs + if (baseHwMs < 110.0) 18.0 else 0.0
              if (hwMs in 4.0..550.0) {
                lastHwDelayMs = lastHwDelayMs * 0.8 + hwMs * 0.2
              }
            }
          } else {
            val headPos = track.playbackHeadPosition.toLong() and 0xffffffffL
            if (totalFramesWritten >= headPos) {
              val queued = totalFramesWritten - headPos
              if (queued <= maxPlausibleQueued) {
                val est = queued * 1000.0 / trackSampleRate + 38.0
                if (est in 8.0..550.0) {
                  lastHwDelayMs = lastHwDelayMs * 0.85 + est * 0.15
                }
              }
            }
          }
        }

        val speakerOutServerMs = nowServerMs + lastHwDelayMs
        latestHwDelayMs = lastHwDelayMs
        if (inCallNow || focusInterrupted) {
          fallbackOutPcm.fill(0)
          fallbackFloatL.fill(0f)
          synchronized(pushLock) {
            while (queue.size > 4) {
              queue.pollFirst()
            }
          }
          try {
            track.write(fallbackOutPcm, 0, fallbackOutPcm.size, AudioTrack.WRITE_BLOCKING)
          } catch (_: Exception) {
            break
          }
          emitTelemetryTick(fallbackFloatL, BLOCK_FRAMES, 0f)
          continue
        }
        renderBlock(fallbackFloatL, fallbackFloatR, BLOCK_FRAMES, speakerOutServerMs, nowServerMs, lastHwDelayMs)
        val blockPeak = processDspToPcm(fallbackFloatL, fallbackFloatR, fallbackOutPcm, BLOCK_FRAMES)

        val written = try {
          track.write(fallbackOutPcm, 0, fallbackOutPcm.size, AudioTrack.WRITE_BLOCKING)
        } catch (_: Exception) {
          -1
        }
        if (written < 0) {
          // Dead audio route (e.g. Bluetooth / headset disconnect) — recreate AudioTrack cleanly
          break
        }
        if (written == 0) {
          zeroWriteCount++
          if (zeroWriteCount >= 10) {
            // AudioTrack stalled (e.g. OEM audio server pause/handoff) — recover track cleanly
            break
          }
          try {
            if (track.playState != AudioTrack.PLAYSTATE_PLAYING) track.play()
            Thread.sleep(5)
          } catch (_: Exception) {
            break
          }
        } else {
          zeroWriteCount = 0
          totalFramesWritten += (written / 2)
        }

        emitTelemetryTick(fallbackFloatL, BLOCK_FRAMES, blockPeak)
      }

      releaseTrack()
    }
  }

  private fun renderBlock(
    outL: FloatArray,
    outR: FloatArray,
    blockFrames: Int,
    speakerOutServerMs: Double,
    nowServerMs: Double,
    hwDelayMs: Double,
  ) {
    outL.fill(0f)
    outR.fill(0f)

    if (clearCushionRequested) {
      clearCushionRequested = false
      autoCushionMs = 0.0
      latestAutoCushionMs = 0.0
      filteredErrorMs = 0.0
      lateStreaks = 0
      lastUnderrunAtMs = 0L
      holdFramesRemaining = 0
    }
    if (resetRequested) {
      resetRequested = false
      currPacket = null
      currPos = 0.0
      currGen = -1
      lastSeq = -1L
      lastConsumedGen = -1
      lastConsumedSeq = -1L
      wasUnderrun = true
      pitchLocked = false
      speedRatio = 1.0
      filteredErrorMs = 0.0
      fadeSamplesRemaining = 0
      holdFramesRemaining = 0
      autoCushionMs = 0.0
      lateStreaks = 0
      lastUnderrunAtMs = 0L
      plcWriteIdx = 0
      plcValidSamples = 0
      plcActive = false
      plcGapFrames = 0
      plcGain = 1f
      smoothedOnlineHwDelayMs = Double.NaN
    }

    // Do not compute server-relative schedules or 2s hold before initial ClockSync lock
    val cs = activeClockSync
    val clockReady = cs.initialized || abs(cs.offsetMs) > 1_000_000.0
    if (!clockReady) {
      while (queue.size > 60) {
        queue.pollFirst()
      }
      currPacket = null
      wasUnderrun = true
      holdFramesRemaining = 0
      latestBufferedMs = computeBufferedMs()
      latestSyncErrorMs = 0.0
      latestStatus = if (queue.isEmpty()) "waiting" else "syncing"
      fillDecayingSilence(outL, outR, 0, blockFrames)
      return
    }

    if (holdFramesRemaining > 0) {
      val holdNow = min(blockFrames, holdFramesRemaining)
      holdFramesRemaining -= holdNow
      fillDecayingSilence(outL, outR, 0, blockFrames, holdNow)
      latestBufferedMs = computeBufferedMs()
      latestSyncErrorMs = 0.0
      latestStatus = "synced"
      return
    }

    // Consume true stream discontinuity cleanly while preserving seamless codec adaptation
    val nextHead = queue.peekFirst()
    if (nextHead != null && currPacket != null) {
      val cur = currPacket!!
      val curEndMs = cur.captureServerTimeMs + (cur.frameCount * 1000.0) / cur.sampleRate
      val timeJumped = nextHead.captureServerTimeMs + 500.0 < cur.captureServerTimeMs || abs(nextHead.captureServerTimeMs - curEndMs) > 500.0
      val sameGenWrap = nextHead.generation == cur.generation && nextHead.seq + 8L < cur.seq
      if (timeJumped || sameGenWrap) {
        currPacket = null
        currPos = 0.0
        currGen = nextHead.generation
        lastSeq = -1L
        lastConsumedGen = -1
        lastConsumedSeq = -1L
        wasUnderrun = true
        speedRatio = 1.0
        filteredErrorMs = 0.0
        autoCushionMs = 0.0
        lateStreaks = 0
        lastUnderrunAtMs = 0L
        plcValidSamples = 0
        plcActive = false
        plcGapFrames = 0
        plcGain = 1f
      }
    }

    // Discard ancient pre-disconnect packets when idle so fresh stream anchors immediately
    if (currPacket == null && queue.isNotEmpty()) {
      val deadThresholdMs = max(2400.0, targetLatencyMs + abs(deviceTrimMs) + hwDelayMs + 900.0)
      while (queue.isNotEmpty()) {
        val h = queue.peekFirst() ?: break
        val endMs = h.captureServerTimeMs + (h.frameCount * 1000.0) / h.sampleRate
        if (nowServerMs - endMs > deadThresholdMs) {
          queue.pollFirst()
        } else {
          break
        }
      }
    }

    if (currPacket == null && queue.isEmpty()) {
      val concealed = offlineDirectSync && offlineSourceType != "file" && concealGap(outL, outR, 0, blockFrames)
      if (!concealed) {
        fillDecayingSilence(outL, outR, 0, blockFrames)
        latestStatus = "waiting"
      } else {
        latestStatus = if (plcGapFrames < 480) "synced" else "waiting"
      }
      latestBufferedMs = 0.0
      latestSyncErrorMs = 0.0
      wasUnderrun = true
      return
    }

    val cushionCredit = pendingCushionCreditMs
    if (cushionCredit > 0.0) {
      pendingCushionCreditMs = 0.0
      if (autoCushionMs > 0.0) {
        autoCushionMs = max(0.0, autoCushionMs - cushionCredit)
        latestAutoCushionMs = autoCushionMs
      }
    }

    val isOfflineDirect = offlineDirectSync
    val isOfflineLive = isOfflineDirect && (offlineSourceType == "system" || offlineSourceType == "mic")
    val isOfflineFile = isOfflineDirect && offlineSourceType == "file"
    val liveQueueFloorMs = when {
      isOfflineLive -> max(15.0, offlineArrivalEnvelopeMs + 6.5)
      isOfflineFile -> max(12.0, offlineArrivalEnvelopeMs + 2.0)
      else -> 8.0
    }
    val maxAutoCushion = when {
      isOfflineLive -> 32.0
      isOfflineDirect -> 24.0
      else -> 360.0
    }
    val hostSystemAlignMs = if (isOfflineLive && offlineSourceType == "system") 2.0 else 0.0
    val requestedOffsetMs = when {
      isOfflineLive -> max(0.0, hwDelayMs + liveQueueFloorMs - hostSystemAlignMs + targetLatencyMs + deviceTrimMs)
      isOfflineFile -> max(16.0, hwDelayMs + liveQueueFloorMs + targetLatencyMs + deviceTrimMs)
      else -> max(60.0, targetLatencyMs + deviceTrimMs)
    }
    val offlineTrimFloor = if (isOfflineLive) max(3.2, liveQueueFloorMs - hostSystemAlignMs + min(0.0, deviceTrimMs)) else liveQueueFloorMs
    val onlineMinWanMargin = if (deviceTrimMs >= -20.0) 180.0 else max(8.0, 180.0 + deviceTrimMs)
    val minFeasibleOffsetMs = hwDelayMs + when {
      isOfflineLive -> offlineTrimFloor
      isOfflineDirect -> max(12.0, offlineArrivalEnvelopeMs + 2.0)
      else -> onlineMinWanMargin
    }
    val liveClampMargin = when {
      isOfflineLive -> offlineTrimFloor
      isOfflineDirect -> max(11.0, offlineArrivalEnvelopeMs + 2.0)
      else -> 18.0
    }
    var effectiveOffsetMs = max(requestedOffsetMs, minFeasibleOffsetMs) + autoCushionMs
    var desiredCaptureMs = (speakerOutServerMs - effectiveOffsetMs).coerceAtMost(nowServerMs - liveClampMargin)

    if (!isOfflineDirect && !wasUnderrun && currPacket != null && latestBufferedMs < 120.0) {
      val tailOnline = queue.peekLast()
      val tailOnlineEndMs = if (tailOnline != null) {
        tailOnline.captureServerTimeMs + (tailOnline.frameCount * 1000.0) / tailOnline.sampleRate
      } else {
        currPacket!!.captureServerTimeMs + (currPacket!!.frameCount * 1000.0) / currPacket!!.sampleRate
      }
      val tailMarginMs = tailOnlineEndMs - desiredCaptureMs + max(0.0, -deviceTrimMs)
      if (tailMarginMs < 115.0) {
        val nowMarginWallMs = System.currentTimeMillis()
        lastOnlineLowMarginMs = nowMarginWallMs
        if (tailMarginMs < 85.0 && autoCushionMs < maxAutoCushion && (nowMarginWallMs - lastOnlineBumpAtMs >= 160L)) {
          val lift = (125.0 - tailMarginMs).coerceIn(16.0, 90.0)
          autoCushionMs = min(maxAutoCushion, autoCushionMs + lift)
          lastOnlineBumpAtMs = nowMarginWallMs
          effectiveOffsetMs = max(requestedOffsetMs, minFeasibleOffsetMs) + autoCushionMs
          desiredCaptureMs = (speakerOutServerMs - effectiveOffsetMs).coerceAtMost(nowServerMs - liveClampMargin)
        }
      }
    }
    latestAutoCushionMs = autoCushionMs
    latestEffectiveOffsetMs = effectiveOffsetMs

    // Require healthy buffered hysteresis online vs real Wi-Fi arrival floor offline so playback never crackles
    if (wasUnderrun || currPacket == null) {
      val bufferedMs = computeBufferedMs()
      latestBufferedMs = bufferedMs
      val minResumeMs = when {
        isOfflineLive -> if (wasUnderrun) min(26.0, max(12.0, liveQueueFloorMs * 0.78) + autoCushionMs * 0.30) else 10.0
        isOfflineDirect -> min(42.0, 16.0 + autoCushionMs * 0.15)
        else -> if (wasUnderrun) min(220.0, max(68.0, requestedOffsetMs * 0.16) + autoCushionMs * 0.42) else 24.0
      }
      if (bufferedMs < minResumeMs) {
        val concealed = isOfflineLive && concealGap(outL, outR, 0, blockFrames)
        if (!concealed) fillDecayingSilence(outL, outR, 0, blockFrames)
        latestStatus = if (concealed && plcGapFrames < 480) "synced" else "buffering"
        latestSyncErrorMs = 0.0
        return
      }

      val tail = queue.peekLast()
      val tailEndMs = if (tail != null) tail.captureServerTimeMs + (tail.frameCount * 1000.0) / tail.sampleRate else Double.NEGATIVE_INFINITY
      val headroomMs = tailEndMs - desiredCaptureMs
      val bumpThreshold = when {
        isOfflineLive -> -2.0
        isOfflineDirect -> -2.5
        else -> if (wasUnderrun) (minResumeMs + 32.0) else 24.0
      }
      val wallNowBump = System.currentTimeMillis()
      val bumpCooldownOk = isOfflineDirect || wasUnderrun || (wallNowBump - lastOnlineBumpAtMs >= 160L)
      if (tail != null && headroomMs < bumpThreshold && autoCushionMs < maxAutoCushion && bumpCooldownOk) {
        val maxStep = when {
          isOfflineLive -> 8.0
          isOfflineDirect -> 14.0
          else -> 150.0
        }
        val targetHead = when {
          isOfflineLive -> 5.0
          isOfflineDirect -> 6.5
          else -> minResumeMs + 48.0
        }
        val bump = (targetHead - headroomMs).coerceIn(2.0, maxStep)
        autoCushionMs = min(maxAutoCushion, autoCushionMs + bump)
        lastUnderrunAtMs = wallNowBump
        lastOnlineBumpAtMs = wallNowBump
        lastOnlineLowMarginMs = wallNowBump
        latestAutoCushionMs = autoCushionMs
        effectiveOffsetMs = max(requestedOffsetMs, minFeasibleOffsetMs) + autoCushionMs
        latestEffectiveOffsetMs = effectiveOffsetMs
        desiredCaptureMs = (speakerOutServerMs - effectiveOffsetMs).coerceAtMost(nowServerMs - liveClampMargin)
      }

      // Drop stale packets ONLY while newer packets exist in queue — never wipe queue empty!
      val staleDropTol = if (isOfflineLive) 2.5 else if (isOfflineDirect) 6.0 else 30.0
      while (queue.size > 1) {
        val head = queue.peekFirst() ?: break
        val headDurMs = (head.frameCount * 1000.0) / head.sampleRate
        if (head.captureServerTimeMs + headDurMs <= desiredCaptureMs - staleDropTol) {
          queue.pollFirst()
        } else {
          break
        }
      }

      val firstCheck = queue.peekFirst()
      if (!isOfflineDirect && wasUnderrun && firstCheck != null) {
        val firstDurMs = (firstCheck.frameCount * 1000.0) / firstCheck.sampleRate
        val skipMs = max(0.0, desiredCaptureMs - firstCheck.captureServerTimeMs)
        val remAfterSkipMs = computeBufferedMs() - min(firstDurMs, skipMs)
        if (remAfterSkipMs < min(48.0, minResumeMs * 0.55)) {
          if (autoCushionMs < maxAutoCushion) {
            val liftNow = (64.0 - remAfterSkipMs).coerceIn(12.0, 80.0)
            autoCushionMs = min(maxAutoCushion, autoCushionMs + liftNow)
            latestAutoCushionMs = autoCushionMs
            lastOnlineLowMarginMs = System.currentTimeMillis()
          }
          fillDecayingSilence(outL, outR, 0, blockFrames)
          latestStatus = "buffering"
          latestBufferedMs = max(0.0, remAfterSkipMs)
          return
        }
      }

      val first = queue.peekFirst()
      if (first == null) {
        val concealed = isOfflineLive && concealGap(outL, outR, 0, blockFrames)
        if (!concealed) fillDecayingSilence(outL, outR, 0, blockFrames)
        latestStatus = if (concealed && plcGapFrames < 480) "synced" else "buffering"
        latestBufferedMs = 0.0
        return
      }

      val leadMs = first.captureServerTimeMs - desiredCaptureMs
      val leadHoldTol = if (isOfflineLive) 2.0 else if (isOfflineDirect) 6.0 else 24.0
      if (leadMs > leadHoldTol && leadMs < 1500.0) {
        val concealed = isOfflineLive && concealGap(outL, outR, 0, blockFrames)
        if (!concealed) fillDecayingSilence(outL, outR, 0, blockFrames)
        latestStatus = if (concealed && plcGapFrames < 480) "synced" else "buffering"
        latestBufferedMs = computeBufferedMs()
        return
      }

      val firstDurMs = (first.frameCount * 1000.0) / first.sampleRate
      val startSkipMs = max(0.0, -leadMs)
      val remAfterSkipMs = computeBufferedMs() - min(firstDurMs, startSkipMs)
      val minPostSkipMs = if (isOfflineLive) min(6.5, minResumeMs * 0.55) else 0.0
      if (isOfflineLive && remAfterSkipMs < minPostSkipMs && autoCushionMs < maxAutoCushion) {
        autoCushionMs = min(maxAutoCushion, autoCushionMs + 2.5)
        latestAutoCushionMs = autoCushionMs
        val concealed = concealGap(outL, outR, 0, blockFrames)
        if (!concealed) fillDecayingSilence(outL, outR, 0, blockFrames)
        latestStatus = if (concealed && plcGapFrames < 480) "synced" else "buffering"
        latestBufferedMs = computeBufferedMs()
        return
      }

      val popped = queue.pollFirst() ?: return
      currPacket = popped
      currGen = popped.generation
      lastSeq = popped.seq
      lastConsumedGen = popped.generation
      lastConsumedSeq = popped.seq
      val offsetFrames = max(0.0, (-leadMs) * popped.sampleRate / 1000.0)
      val maxSafePos = if (queue.isNotEmpty()) {
        max(0.0, (popped.frameCount - 16).toDouble())
      } else {
        max(0.0, (popped.frameCount - min(popped.frameCount, 120)).toDouble())
      }
      currPos = min(maxSafePos, offsetFrames)
      wasUnderrun = false
      pitchLocked = true
      speedRatio = 1.0
      filteredErrorMs = 0.0
      lateStreaks = 0
      val wasConcealing = plcActive
      plcActive = false
      plcGain = 1f
      plcGapFrames = 0
      if (abs(lastOutL) > 1e-4f || abs(lastOutR) > 1e-4f) {
        crossfadeFromL = lastOutL
        crossfadeFromR = lastOutR
        crossfadeBlend = true
        fadeDenomSamples = if (wasConcealing) 48 else 32
        fadeSamplesRemaining = fadeDenomSamples
      } else {
        crossfadeBlend = false
        fadeDenomSamples = if (isOfflineLive) 48 else fadeTotalSamples
        fadeSamplesRemaining = fadeDenomSamples
      }
    }

    var pkt = currPacket ?: return

    // Measure continuous synchronization drift vs desiredCaptureMs
    val playedServerTimeMs = pkt.captureServerTimeMs + (currPos * 1000.0) / pkt.sampleRate
    val rawErrorMs = desiredCaptureMs - playedServerTimeMs
    latestSyncErrorMs = rawErrorMs
    latestBufferedMs = computeBufferedMs()

    val doManual = manualResyncRequested
    if (doManual) manualResyncRequested = false
    val doAudit = autoSyncEnabled && autoResyncRequested
    if (autoResyncRequested) autoResyncRequested = false
    val trimFloor = if (isOfflineLive) 0.0 else 2.0
    if (doAudit && isOfflineDirect && autoCushionMs > trimFloor && (System.currentTimeMillis() - lastUnderrunAtMs >= 5000L)) {
      val tailCheck = queue.peekLast()
      val tailCheckEndMs = if (tailCheck != null) tailCheck.captureServerTimeMs + (tailCheck.frameCount * 1000.0) / tailCheck.sampleRate else playedServerTimeMs
      val minHeadroomForTrim = if (isOfflineLive) 10.0 else 12.0
      if (tailCheckEndMs - desiredCaptureMs > minHeadroomForTrim) {
        autoCushionMs = max(0.0, autoCushionMs - (if (isOfflineLive) 0.6 else 2.0))
        latestAutoCushionMs = autoCushionMs
        effectiveOffsetMs = max(requestedOffsetMs, minFeasibleOffsetMs) + autoCushionMs
        desiredCaptureMs = (speakerOutServerMs - effectiveOffsetMs).coerceAtMost(nowServerMs - liveClampMargin)
      }
    }

    val snapThresh = when {
      doManual -> if (isOfflineLive) 3.0 else 5.5
      !isOfflineDirect -> if (autoSyncEnabled) 320.0 else 340.0
      doAudit -> if (isOfflineLive) 28.0 else 20.0
      autoSyncEnabled -> if (isOfflineLive) 32.0 else 26.0
      else -> 30.0
    }
    val negSnapThresh = when {
      doManual -> if (isOfflineLive) 3.0 else 5.5
      !isOfflineDirect -> 850.0
      isOfflineLive -> 30.0
      else -> snapThresh
    }
    val snapLeadMin = when {
      doManual -> if (isOfflineLive) 5.0 else 7.5
      !isOfflineDirect -> if (abs(rawErrorMs) >= 160.0) 12.0 else 120.0
      doAudit -> if (isOfflineLive) 10.0 else 9.5
      else -> 14.0
    }

    if (rawErrorMs > snapThresh) {
      // Only snap forward when queue holds healthy future audio beyond desiredCaptureMs
      val tail = queue.peekLast()
      val tailEndMs = if (tail != null) tail.captureServerTimeMs + (tail.frameCount * 1000.0) / tail.sampleRate else Double.NEGATIVE_INFINITY
      if (tailEndMs > desiredCaptureMs + snapLeadMin) {
        var targetPkt: JamProtocol.DecodedPacket? = pkt
        while (targetPkt != null) {
          val endMs = targetPkt.captureServerTimeMs + (targetPkt.frameCount * 1000.0) / targetPkt.sampleRate
          if (endMs > desiredCaptureMs || queue.isEmpty()) {
            currPacket = targetPkt
            lastSeq = targetPkt.seq
            lastConsumedGen = targetPkt.generation
            lastConsumedSeq = targetPkt.seq
            val safeCap = max(0.0, (targetPkt.frameCount - 16).toDouble())
            currPos = max(0.0, (desiredCaptureMs - targetPkt.captureServerTimeMs) * targetPkt.sampleRate / 1000.0)
            currPos = min(safeCap, currPos)
            crossfadeFromL = lastOutL
            crossfadeFromR = lastOutR
            crossfadeBlend = true
            fadeDenomSamples = 64
            fadeSamplesRemaining = 64
            filteredErrorMs = 0.0
            speedRatio = 1.0
            pitchLocked = true
            lateStreaks = 0
            latestSyncErrorMs = 0.0
            latestStatus = "synced"
            if (doManual || autoSyncEnabled) {
              autoResyncCount++
              lastResyncAtMs = System.currentTimeMillis()
            }
            pkt = targetPkt
            break
          }
          targetPkt = queue.pollFirst()
        }
      } else {
        if (autoSyncEnabled && autoCushionMs > 0.0 && (isOfflineDirect || tailEndMs > desiredCaptureMs + 125.0)) {
          // Excess cushion blocked catching up -> trim softly so desiredCaptureMs returns toward room stream
          val trimAmt = min(autoCushionMs, if (isOfflineDirect) 1.5 else 3.0)
          autoCushionMs = max(0.0, autoCushionMs - trimAmt)
          latestAutoCushionMs = autoCushionMs
        } else {
          lateStreaks++
          val streakReq = if (isOfflineDirect) 24 else 12
          if (lateStreaks >= streakReq && autoCushionMs < maxAutoCushion && (isOfflineDirect || latestBufferedMs < 130.0)) {
            val bump = when {
              isOfflineLive -> 6.0
              isOfflineDirect -> 8.0
              else -> 14.0
            }
            autoCushionMs = min(maxAutoCushion, autoCushionMs + bump)
            lastUnderrunAtMs = System.currentTimeMillis()
            if (!isOfflineDirect) lastOnlineBumpAtMs = lastUnderrunAtMs
            latestAutoCushionMs = autoCushionMs
            lateStreaks = 0
          }
        }
        filteredErrorMs = rawErrorMs.coerceAtMost(450.0)
      }
    } else if (rawErrorMs < -negSnapThresh) {
      if (rawErrorMs < -450.0 || (!isOfflineDirect && !doManual)) {
        // Large offset jump (e.g. reconnect / clock rebase): re-anchor smoothly instead of stalling with silence
        fillDecayingSilence(outL, outR, 0, blockFrames)
        currPacket = null
        wasUnderrun = true
        crossfadeBlend = false
        fadeDenomSamples = fadeTotalSamples
        fadeSamplesRemaining = fadeTotalSamples
        latestSyncErrorMs = 0.0
        latestStatus = "syncing"
        if (doManual || autoSyncEnabled) {
          autoResyncCount++
          lastResyncAtMs = System.currentTimeMillis()
        }
        return
      }
      // Playing early beyond hold limit: fade cleanly to silence and hold exact delta
      val rawHold = ((-rawErrorMs * trackSampleRate) / 1000.0).roundToInt()
      val alignedBlocks = ((rawHold + blockFrames / 2) / blockFrames).coerceAtLeast(1)
      holdFramesRemaining = ((alignedBlocks - 1) * blockFrames).coerceAtLeast(0).coerceAtMost(trackSampleRate / 2)
      fillDecayingSilence(outL, outR, 0, blockFrames)
      crossfadeBlend = false
      fadeDenomSamples = if (isOfflineLive) 48 else fadeTotalSamples
      fadeSamplesRemaining = fadeDenomSamples
      filteredErrorMs = 0.0
      speedRatio = 1.0
      pitchLocked = true
      lateStreaks = 0
      latestSyncErrorMs = 0.0
      latestStatus = "synced"
      if (doManual || autoSyncEnabled) {
        autoResyncCount++
        lastResyncAtMs = System.currentTimeMillis()
      }
      return
    } else {
      lateStreaks = 0
      if (autoCushionMs > 0.0) {
        val lastTroubleMs = max(lastUnderrunAtMs, lastOnlineLowMarginMs)
        val sinceTroubleMs = System.currentTimeMillis() - lastTroubleMs
        val tail = queue.peekLast()
        val tailEndMs = if (tail != null) tail.captureServerTimeMs + (tail.frameCount * 1000.0) / tail.sampleRate else playedServerTimeMs
        val tailHeadroomMs = tailEndMs - desiredCaptureMs
        if (!isOfflineDirect && sinceTroubleMs >= 6000L && tailHeadroomMs > 195.0 && latestBufferedMs > 195.0) {
          // Excess private lag cushion safely idle for >=6s -> converge back smoothly (~10-12ms/s) so room stays tight
          autoCushionMs = max(0.0, autoCushionMs - 0.12)
          latestAutoCushionMs = autoCushionMs
        } else if (sinceTroubleMs >= (if (isOfflineLive) 5000L else if (isOfflineDirect) 3000L else 25000L)) {
          val recoveryThreshold = when {
            isOfflineLive -> 10.0
            isOfflineDirect -> 8.0
            else -> 140.0
          }
          val minBufOk = isOfflineDirect || latestBufferedMs > 150.0
          val decayStep = when {
            isOfflineLive -> 0.015
            isOfflineDirect -> 0.03
            else -> 0.008
          }
          if (minBufOk && tailHeadroomMs > recoveryThreshold) {
            autoCushionMs = max(0.0, autoCushionMs - decayStep)
            latestAutoCushionMs = autoCushionMs
          }
        }
      }
    }

    val errFilterAlpha = when {
      abs(rawErrorMs) > 20.0 -> 0.22
      isOfflineLive && autoSyncEnabled -> 0.10
      else -> 0.15
    }
    filteredErrorMs = filteredErrorMs * (1.0 - errFilterAlpha) + rawErrorMs.coerceIn(-450.0, 450.0) * errFilterAlpha
    val errMag = abs(filteredErrorMs)
    val unlockThresh = when {
      isOfflineLive && autoSyncEnabled -> 1.5
      isOfflineLive -> 2.0
      !isOfflineDirect -> if (autoSyncEnabled) 1.0 else 3.0
      autoSyncEnabled -> 1.5
      else -> 4.0
    }
    val lockThresh = when {
      isOfflineLive && autoSyncEnabled -> 0.5
      isOfflineLive -> 0.7
      !isOfflineDirect -> if (autoSyncEnabled) 0.4 else 1.5
      autoSyncEnabled -> 0.6
      else -> 1.8
    }
    if (pitchLocked) {
      if (errMag > unlockThresh) pitchLocked = false
    } else if (errMag <= lockThresh) {
      pitchLocked = true
    }

    val targetSpeed = if (pitchLocked) {
      latestStatus = "synced"
      1.0
    } else {
      latestStatus = if (abs(rawErrorMs) <= 10.0) "synced" else "syncing"
      // Continuous non-breaking Time-Warp Auto-Sync pulls off-track devices cleanly without silence holds or buffer-starving skips
      val mag = if (!isOfflineLive && autoSyncEnabled && errMag > 18.0) {
        val baseMag = min(0.058, 0.014 + (min(450.0, errMag) - 18.0) * 0.00042)
        if (filteredErrorMs > 0.0) {
          val safeReserveMs = if (isOfflineDirect) 16.0 else 85.0
          val rampSpanMs = if (isOfflineDirect) 18.0 else 70.0
          val excessMs = max(0.0, latestBufferedMs - safeReserveMs)
          val safeCap = if (excessMs <= 0.0) 0.002 else 0.008 + min(1.0, excessMs / rampSpanMs) * (0.058 - 0.008)
          min(baseMag, safeCap)
        } else {
          baseMag
        }
      } else {
        val pllSlope = when {
          isOfflineLive && autoSyncEnabled -> 0.0012
          isOfflineLive -> 0.0005
          !isOfflineDirect && autoSyncEnabled -> 0.0014
          autoSyncEnabled -> 0.0008
          else -> 0.00045
        }
        val maxAdj = when {
          isOfflineLive && autoSyncEnabled -> 0.004
          !isOfflineDirect && autoSyncEnabled -> 0.014
          !isOfflineDirect -> 0.012
          autoSyncEnabled -> 0.0085
          else -> 0.0035
        }
        min(maxAdj, errMag * pllSlope)
      }
      1.0 + (if (filteredErrorMs >= 0.0) mag else -mag)
    }

    speedRatio += (targetSpeed - speedRatio) * (if (isOfflineLive && autoSyncEnabled) 0.06 else 0.10)
    if (pitchLocked && abs(speedRatio - 1.0) < 0.0002) {
      speedRatio = 1.0
    }

    var step = (pkt.sampleRate.toDouble() / trackSampleRate.toDouble()) * speedRatio

    for (i in 0 until blockFrames) {
      while (currPos >= pkt.frameCount) {
        currPos -= pkt.frameCount
        val next = queue.pollFirst()
        if (next == null) {
          // Only conceal short gaps in direct Offline Hotspot mode; Online mode fades cleanly and rebuilds WAN buffer
          val concealed = isOfflineLive && concealGap(outL, outR, i, blockFrames)
          if (!concealed) {
            fillDecayingSilence(outL, outR, i, blockFrames)
          }
          currPacket = null
          val minorTailMiss = isOfflineLive && i >= (blockFrames * 7 / 10)
          wasUnderrun = !minorTailMiss
          crossfadeBlend = false
          fadeDenomSamples = if (minorTailMiss) 72 else fadeTotalSamples
          fadeSamplesRemaining = fadeDenomSamples
          latestStatus = if (minorTailMiss || (concealed && plcGapFrames < 480)) "synced" else "buffering"
          val nowWallMs = System.currentTimeMillis()
          val canBump = isOfflineDirect || (nowWallMs - lastOnlineBumpAtMs >= 160L)
          val shouldBump = if (!isOfflineDirect) {
            canBump && autoCushionMs < maxAutoCushion
          } else {
            (!minorTailMiss || (lastUnderrunAtMs > 0L && (nowWallMs - lastUnderrunAtMs) <= 4000L)) && autoCushionMs < maxAutoCushion
          }
          if (shouldBump) {
            val recent = lastUnderrunAtMs > 0L && (nowWallMs - lastUnderrunAtMs) <= 4000L
            val bump = when {
              isOfflineLive -> if (recent) 3.0 else 2.0
              isOfflineDirect -> 8.0
              recent -> 45.0
              else -> 30.0
            }
            autoCushionMs = min(maxAutoCushion, autoCushionMs + bump)
            latestAutoCushionMs = autoCushionMs
            if (!isOfflineDirect) {
              lastOnlineLowMarginMs = nowWallMs
            }
          }
          lastUnderrunAtMs = nowWallMs
          return
        }
        val seqGap = if (lastSeq >= 0L && next.generation == pkt.generation) next.seq - lastSeq - 1L else 0L
        if (!isOfflineDirect && seqGap >= 1L) {
          crossfadeFromL = lastOutL
          crossfadeFromR = lastOutR
          crossfadeBlend = true
          fadeDenomSamples = 32
          fadeSamplesRemaining = 32
        } else if (seqGap in 1L..2L) {
          crossfadeBlend = false
          fadeDenomSamples = fadeTotalSamples
          fadeSamplesRemaining = max(fadeSamplesRemaining, min(fadeTotalSamples, 128))
        } else if (seqGap in 3L..4L) {
          crossfadeBlend = false
          fadeDenomSamples = fadeTotalSamples
          fadeSamplesRemaining = max(fadeSamplesRemaining, min(fadeTotalSamples, 96))
        }
        pkt = next
        currPacket = next
        currGen = next.generation
        lastSeq = next.seq
        lastConsumedGen = next.generation
        lastConsumedSeq = next.seq
        step = (pkt.sampleRate.toDouble() / trackSampleRate.toDouble()) * speedRatio
      }

      val idx = floor(currPos).toInt().coerceIn(0, pkt.frameCount - 1)
      val frac = (currPos - idx).toFloat().coerceIn(0f, 1f)
      val nextL: Float
      val nextR: Float
      if (idx + 1 < pkt.frameCount) {
        nextL = pkt.left[idx + 1]
        nextR = pkt.right[idx + 1]
      } else {
        val peek = queue.peekFirst()
        if (peek != null && peek.frameCount > 0) {
          nextL = peek.left[0]
          nextR = peek.right[0]
        } else {
          nextL = pkt.left[idx]
          nextR = pkt.right[idx]
        }
      }
      var l = pkt.left[idx] + (nextL - pkt.left[idx]) * frac
      var r = pkt.right[idx] + (nextR - pkt.right[idx]) * frac
      if (fadeSamplesRemaining > 0) {
        val fg = 1f - (fadeSamplesRemaining.toFloat() / fadeDenomSamples.toFloat().coerceAtLeast(1f))
        if (crossfadeBlend) {
          l = crossfadeFromL * (1f - fg) + l * fg
          r = crossfadeFromR * (1f - fg) + r * fg
        } else {
          l *= fg
          r *= fg
        }
        fadeSamplesRemaining--
        if (fadeSamplesRemaining <= 0) {
          crossfadeBlend = false
        }
      }
      outL[i] = l
      outR[i] = r
      lastOutL = l
      lastOutR = r
      plcHistL[plcWriteIdx] = l
      plcHistR[plcWriteIdx] = r
      plcWriteIdx = (plcWriteIdx + 1) and PLC_RING_MASK
      if (plcValidSamples < PLC_RING_SIZE) plcValidSamples++
      plcActive = false
      plcGain = 1f
      plcGapFrames = 0
      currPos += step
    }
  }

  private fun findPlcPeriod(): Int {
    val minLag = 96
    val templateLen = 96
    val maxLag = min(576, plcValidSamples - templateLen)
    if (maxLag <= minLag) return minLag

    var bestLag = 240.coerceAtMost(maxLag)
    var bestScore = -2.0
    var lag = minLag
    while (lag <= maxLag) {
      var dot = 0.0
      var eA = 0.0
      var eB = 0.0
      var j = 0
      while (j < templateLen) {
        val idxA = (plcWriteIdx - templateLen + j) and PLC_RING_MASK
        val idxB = (plcWriteIdx - lag - templateLen + j) and PLC_RING_MASK
        val a = (plcHistL[idxA] + plcHistR[idxA]).toDouble()
        val b = (plcHistL[idxB] + plcHistR[idxB]).toDouble()
        dot += a * b
        eA += a * a
        eB += b * b
        j += 2
      }
      val denom = sqrt(eA * eB) + 1e-6
      val score = dot / denom
      if (score > bestScore) {
        bestScore = score
        bestLag = lag
      }
      lag += 2
    }
    return bestLag
  }

  private fun concealGap(
    outL: FloatArray,
    outR: FloatArray,
    startIndex: Int,
    blockFrames: Int,
  ): Boolean {
    if (plcValidSamples < 192 || plcGain <= 0.02f) {
      plcActive = false
      return false
    }
    if (!plcActive) {
      // Skip PLC entirely during silent audio pauses so silence stays digital zero
      var peak = 0f
      for (j in 1..192) {
        val idx = (plcWriteIdx - j) and PLC_RING_MASK
        val v = max(abs(plcHistL[idx]), abs(plcHistR[idx]))
        if (v > peak) peak = v
      }
      if (peak < 1e-4f) return false
      plcPeriod = findPlcPeriod().coerceAtLeast(64)
      plcReadOffset = 0
      plcGapFrames = 0
      plcGain = 1f
      plcActive = true
    }

    val period = plcPeriod.coerceAtLeast(64)
    val baseIdx = plcWriteIdx - period
    for (k in startIndex until blockFrames) {
      val phase = plcReadOffset % period
      val srcIdx = (baseIdx + phase) and PLC_RING_MASK
      var sL = plcHistL[srcIdx] * plcGain
      var sR = plcHistR[srcIdx] * plcGain
      if (plcGapFrames < 24) {
        val t = (plcGapFrames + 1) / 24f
        sL = lastOutL * (1f - t) + sL * t
        sR = lastOutR * (1f - t) + sR * t
      } else if (phase < 8) {
        val t = (phase + 1) / 8f
        sL = lastOutL * (1f - t) + sL * t
        sR = lastOutR * (1f - t) + sR * t
      }
      outL[k] = sL
      outR[k] = sR
      lastOutL = sL
      lastOutR = sR
      plcReadOffset++
      plcGapFrames++
      plcGain *= if (plcGapFrames < 384) 0.9985f else 0.991f
    }
    return true
  }

  private fun softClipDsp(v: Float): Float {
    val a = abs(v)
    if (a <= 0.88f) return v
    val sign = if (v < 0f) -1f else 1f
    val shaped = 0.88f + 0.12f * kotlin.math.tanh((a - 0.88f) * 5.0f)
    return sign * min(1f, shaped)
  }

  private fun fillDecayingSilence(
    outL: FloatArray,
    outR: FloatArray,
    startIndex: Int,
    blockFrames: Int,
    count: Int = blockFrames - startIndex,
  ) {
    var fadeL = lastOutL
    var fadeR = lastOutR
    val end = min(blockFrames, startIndex + count)
    val coeff = if (offlineDirectSync && offlineSourceType != "file") 0.97f else 0.94f
    for (k in startIndex until end) {
      fadeL *= coeff
      fadeR *= coeff
      outL[k] = fadeL
      outR[k] = fadeR
    }
    lastOutL = if (abs(fadeL) < 1e-5f) 0f else fadeL
    lastOutR = if (abs(fadeR) < 1e-5f) 0f else fadeR
  }

  private fun computeBufferedMs(): Double {
    var ms = 0.0
    val c = currPacket
    if (c != null) {
      val rem = max(0.0, c.frameCount - currPos)
      ms += (rem * 1000.0) / c.sampleRate
    }
    for (p in queue) {
      ms += (p.frameCount * 1000.0) / p.sampleRate
    }
    return ms
  }

  private fun computeSpectrumAndEmit(blockL: FloatArray, blockFrames: Int, peak: Float) {
    // Compute 32 lightweight pseudo-band energies for crisp 25fps RN circular visualizer
    val bands = FloatArray(32)
    val stride = (blockFrames / 32).coerceAtLeast(1)
    for (b in 0 until 32) {
      var energy = 0f
      val base = min(blockFrames - 1, b * stride)
      val end = min(blockFrames, base + stride)
      var prev = blockL[base]
      for (k in base until end) {
        // Emphasize high frequencies in upper bands via first difference for natural spectrum tilt
        val v = blockL[k]
        val diff = abs(v - prev)
        prev = v
        val blend = if (b < 10) abs(v) * 1.4f else (abs(v) * 0.5f + diff * (0.8f + b * 0.06f))
        if (blend > energy) energy = blend
      }
      val target = min(1f, energy * 1.35f)
      val coeff = if (target > spectrumSmooth[b]) 0.55f else 0.28f
      spectrumSmooth[b] = spectrumSmooth[b] * (1f - coeff) + target * coeff
      bands[b] = spectrumSmooth[b]
    }
    onLevels(peak, bands)
  }

  private class BiquadFilter {
    private var b0 = 1.0
    private var b1 = 0.0
    private var b2 = 0.0
    private var a1 = 0.0
    private var a2 = 0.0
    private var x1L = 0.0; private var x2L = 0.0; private var y1L = 0.0; private var y2L = 0.0
    private var x1R = 0.0; private var x2R = 0.0; private var y1R = 0.0; private var y2R = 0.0

    fun configureLowShelf(fs: Double, f0: Double, gainDb: Double) {
      val a = 10.0.pow(gainDb / 40.0)
      val w0 = 2.0 * PI * f0 / fs
      val cosW = cos(w0)
      val sinW = sin(w0)
      val alpha = sinW / 2.0 * sqrt(2.0)
      val twoSqrtAAlpha = 2.0 * sqrt(a) * alpha
      val a0 = (a + 1) + (a - 1) * cosW + twoSqrtAAlpha
      b0 = (a * ((a + 1) - (a - 1) * cosW + twoSqrtAAlpha)) / a0
      b1 = (2 * a * ((a - 1) - (a + 1) * cosW)) / a0
      b2 = (a * ((a + 1) - (a - 1) * cosW - twoSqrtAAlpha)) / a0
      a1 = (-2 * ((a - 1) + (a + 1) * cosW)) / a0
      a2 = ((a + 1) + (a - 1) * cosW - twoSqrtAAlpha) / a0
    }

    fun configureHighShelf(fs: Double, f0: Double, gainDb: Double) {
      val a = 10.0.pow(gainDb / 40.0)
      val w0 = 2.0 * PI * f0 / fs
      val cosW = cos(w0)
      val sinW = sin(w0)
      val alpha = sinW / 2.0 * sqrt(2.0)
      val twoSqrtAAlpha = 2.0 * sqrt(a) * alpha
      val a0 = (a + 1) - (a - 1) * cosW + twoSqrtAAlpha
      b0 = (a * ((a + 1) + (a - 1) * cosW + twoSqrtAAlpha)) / a0
      b1 = (-2 * a * ((a - 1) + (a + 1) * cosW)) / a0
      b2 = (a * ((a + 1) + (a - 1) * cosW - twoSqrtAAlpha)) / a0
      a1 = (2 * ((a - 1) - (a + 1) * cosW)) / a0
      a2 = ((a + 1) - (a - 1) * cosW - twoSqrtAAlpha) / a0
    }

    fun configurePeak(fs: Double, f0: Double, q: Double, gainDb: Double) {
      val a = 10.0.pow(gainDb / 40.0)
      val w0 = 2.0 * PI * f0 / fs
      val cosW = cos(w0)
      val alpha = sin(w0) / (2.0 * q)
      val a0 = 1.0 + alpha / a
      b0 = (1.0 + alpha * a) / a0
      b1 = (-2.0 * cosW) / a0
      b2 = (1.0 - alpha * a) / a0
      a1 = (-2.0 * cosW) / a0
      a2 = (1.0 - alpha / a) / a0
    }

    fun configureLowPass(fs: Double, f0: Double, q: Double = 0.70710678) {
      val w0 = 2.0 * PI * f0 / fs
      val cosW = cos(w0)
      val sinW = sin(w0)
      val alpha = sinW / (2.0 * q)
      val a0 = 1.0 + alpha
      b0 = ((1.0 - cosW) / 2.0) / a0
      b1 = (1.0 - cosW) / a0
      b2 = ((1.0 - cosW) / 2.0) / a0
      a1 = (-2.0 * cosW) / a0
      a2 = (1.0 - alpha) / a0
    }

    fun reset() {
      x1L = 0.0; x2L = 0.0; y1L = 0.0; y2L = 0.0
      x1R = 0.0; x2R = 0.0; y1R = 0.0; y2R = 0.0
    }

    fun processL(x: Float): Float {
      val y = b0 * x + b1 * x1L + b2 * x2L - a1 * y1L - a2 * y2L
      x2L = x1L; x1L = x.toDouble()
      y2L = y1L; y1L = y
      return y.toFloat()
    }

    fun processR(x: Float): Float {
      val y = b0 * x + b1 * x1R + b2 * x2R - a1 * y1R - a2 * y2R
      x2R = x1R; x1R = x.toDouble()
      y2R = y1R; y1R = y
      return y.toFloat()
    }
  }
}
