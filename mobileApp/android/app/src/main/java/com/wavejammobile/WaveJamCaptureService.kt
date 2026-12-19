package com.wavejammobile

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.min

/**
 * Foreground service responsible for live Android 10+ system audio capture (Spotify / YT Music / device speakers)
 * via MediaProjection + AudioPlaybackCapture, as well as Microphone capture, encoding JAM1 packets in native Kotlin.
 */
class WaveJamCaptureService : Service() {
  companion object {
    const val CHANNEL_ID = "wavejam_capture_channel"
    const val NOTIF_ID = 4091
    const val ACTION_START_SYSTEM = "com.wavejammobile.ACTION_START_SYSTEM"
    const val ACTION_START_MIC = "com.wavejammobile.ACTION_START_MIC"
    const val ACTION_START_FILE = "com.wavejammobile.ACTION_START_FILE"
    const val ACTION_START_LISTENER = "com.wavejammobile.ACTION_START_LISTENER"
    const val ACTION_START_ROOM_KEEPALIVE = "com.wavejammobile.ACTION_START_ROOM_KEEPALIVE"
    const val ACTION_STOP_LISTENER = "com.wavejammobile.ACTION_STOP_LISTENER"
    const val ACTION_STOP_CAPTURE_ONLY = "com.wavejammobile.ACTION_STOP_CAPTURE_ONLY"
    const val ACTION_STOP = "com.wavejammobile.ACTION_STOP"
    const val EXTRA_RESULT_CODE = "resultCode"
    const val EXTRA_RESULT_DATA = "resultData"
    const val EXTRA_FILE_URI = "fileUri"
    const val EXTRA_FILE_TITLE = "fileTitle"
    const val EXTRA_SUBTITLE = "subtitle"

    @Volatile var activeInstance: WaveJamCaptureService? = null
      private set
  }

  private val capturing = AtomicBoolean(false)
  @Volatile private var listeningForeground = false
  @Volatile private var activeFilePlayer: WaveJamFilePlayer? = null
  private var captureThread: Thread? = null
  private var mediaProjection: MediaProjection? = null
  private var projectionCallback: MediaProjection.Callback? = null
  private var audioRecord: AudioRecord? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    activeInstance = this
    ensureNotificationChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        listeningForeground = false
        stopCaptureInternal(notifyEngine = true)
        stopForegroundCompat()
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_STOP_CAPTURE_ONLY -> {
        stopCaptureInternal(notifyEngine = true)
        if (WaveJamCoordinator.shared?.roomCode != null) {
          startListenerForeground(intent.getStringExtra(EXTRA_SUBTITLE) ?: "WaveJam room active")
        } else {
          listeningForeground = false
          stopForegroundCompat()
          stopSelf()
        }
        return START_NOT_STICKY
      }
      ACTION_START_LISTENER, ACTION_START_ROOM_KEEPALIVE -> {
        startListenerForeground(intent.getStringExtra(EXTRA_SUBTITLE) ?: "Receiving synchronized room audio")
      }
      ACTION_STOP_LISTENER -> {
        stopListenerForeground()
        return START_NOT_STICKY
      }
      ACTION_START_SYSTEM -> {
        listeningForeground = false
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
        val resultData = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(EXTRA_RESULT_DATA)
        }
        startSystemForegroundAndCapture(resultCode, resultData)
      }
      ACTION_START_MIC -> {
        listeningForeground = false
        startMicForegroundAndCapture()
      }
      ACTION_START_FILE -> {
        listeningForeground = false
        val uriStr = intent.getStringExtra(EXTRA_FILE_URI)
        val title = intent.getStringExtra(EXTRA_FILE_TITLE) ?: "Offline Audio"
        startFileForegroundAndStream(uriStr, title)
      }
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    listeningForeground = false
    stopCaptureInternal(notifyEngine = false)
    if (activeInstance === this) activeInstance = null
    super.onDestroy()
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (mgr.getNotificationChannel(CHANNEL_ID) == null) {
        val ch = NotificationChannel(
          CHANNEL_ID,
          "WaveJam Audio Broadcast",
          NotificationManager.IMPORTANCE_LOW
        ).apply {
          description = "Active while capturing and streaming synchronized device audio"
        }
        mgr.createNotificationChannel(ch)
      }
    }
  }

  private fun buildNotification(subtitle: String): Notification {
    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val openPending = PendingIntent.getActivity(
      this, 10, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val stopIntent = Intent(this, WaveJamCaptureService::class.java).apply {
      action = ACTION_STOP
    }
    val stopPending = PendingIntent.getService(
      this, 11, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle("waveJam Live Broadcast")
      .setContentText(subtitle)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setOngoing(true)
      .setContentIntent(openPending)
      .addAction(android.R.drawable.ic_media_pause, "Stop", stopPending)
      .build()
  }

  private fun buildListenerNotification(subtitle: String): Notification {
    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val openPending = PendingIntent.getActivity(
      this, 12, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle("waveJam Active")
      .setContentText(subtitle)
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setOngoing(true)
      .setContentIntent(openPending)
      .build()
  }

  private fun stopForegroundCompat() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    } catch (_: Exception) {
    }
  }

  private fun startForegroundCompat(notification: Notification, typeFlags: Int) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(NOTIF_ID, notification, typeFlags)
      } else {
        startForeground(NOTIF_ID, notification)
      }
    } catch (_: Exception) {
    }
  }

  private fun startListenerForeground(subtitle: String = "Receiving synchronized room audio") {
    if (capturing.get()) return
    listeningForeground = true
    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    } else 0
    startForegroundCompat(buildListenerNotification(subtitle), fgType)
    acquireWakeLock()
  }

  private fun stopListenerForeground() {
    listeningForeground = false
    if (capturing.get()) return
    releaseWakeLock()
    stopForegroundCompat()
    stopSelf()
  }

  @SuppressLint("MissingPermission")
  private fun startSystemForegroundAndCapture(resultCode: Int, resultData: Intent?) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      WaveJamCoordinator.shared?.onCaptureError("Whole-device audio capture requires Android 10 or newer.")
      stopSelf()
      return
    }
    if (resultCode != Activity.RESULT_OK || resultData == null) {
      WaveJamCoordinator.shared?.onCaptureError("Screen audio capture permission was cancelled.")
      stopSelf()
      return
    }

    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
    } else 0
    startForegroundCompat(buildNotification("Sharing Whole Device Audio…"), fgType)

    val projMgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
    val projection = projMgr.getMediaProjection(resultCode, resultData)
    if (projection == null) {
      WaveJamCoordinator.shared?.onCaptureError("Could not acquire MediaProjection session.")
      stopSelf()
      return
    }

    stopCaptureInternal(notifyEngine = false)
    mediaProjection = projection
    val cb = object : MediaProjection.Callback() {
      override fun onStop() {
        // Ignore stale callbacks from a previously stopped projection (e.g. switching to Live Mic)
        if (mediaProjection !== projection || !capturing.get()) return
        stopCaptureInternal(notifyEngine = true)
        stopSelf()
      }
    }
    projectionCallback = cb
    projection.registerCallback(cb, Handler(Looper.getMainLooper()))

    val config = AudioPlaybackCaptureConfiguration.Builder(projection)
      .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
      .addMatchingUsage(AudioAttributes.USAGE_GAME)
      .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
      .excludeUid(android.os.Process.myUid())
      .build()

    val sampleRate = 48000
    val format = AudioFormat.Builder()
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setSampleRate(sampleRate)
      .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
      .build()

    val isOffline = WaveJamCoordinator.shared?.isOnlineMode == false
    val rawMinBytes = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT)
    val minBytes = rawMinBytes.coerceAtLeast(if (isOffline) 192 * 4 * 5 else 1920 * 4 * 4)

    val record = AudioRecord.Builder()
      .setAudioFormat(format)
      .setBufferSizeInBytes(minBytes)
      .setAudioPlaybackCaptureConfig(config)
      .build()

    if (record.state != AudioRecord.STATE_INITIALIZED) {
      record.release()
      WaveJamCoordinator.shared?.onCaptureError("Failed to initialize system AudioPlaybackCapture.")
      stopSelf()
      return
    }

    beginCaptureLoop(record, sampleRate, channels = 2, sourceType = "system", title = "Phone Device Audio")
  }

  @SuppressLint("MissingPermission")
  private fun startMicForegroundAndCapture() {
    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    } else 0
    try {
      startForegroundCompat(buildNotification("Streaming Live Microphone…"), fgType)
    } catch (err: Exception) {
      WaveJamCoordinator.shared?.onCaptureError(err.localizedMessage ?: "Microphone foreground service was blocked.")
      stopSelf()
      return
    }

    stopCaptureInternal(notifyEngine = false)

    val attempts = listOf(
      Pair(MediaRecorder.AudioSource.MIC, 48000),
      Pair(MediaRecorder.AudioSource.VOICE_RECOGNITION, 48000),
      Pair(MediaRecorder.AudioSource.MIC, 44100),
      Pair(MediaRecorder.AudioSource.CAMCORDER, 48000),
    )

    var selectedRecord: AudioRecord? = null
    var selectedRate = 48000
    val micIsOffline = WaveJamCoordinator.shared?.isOnlineMode == false
    for ((source, rate) in attempts) {
      val minBytes = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
      if (minBytes <= 0) continue
      val rec = try {
        AudioRecord(
          source,
          rate,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          minBytes.coerceAtLeast(if (micIsOffline) 480 * 2 * 4 else 1920 * 2 * 4)
        )
      } catch (_: Exception) {
        null
      }
      if (rec != null && rec.state == AudioRecord.STATE_INITIALIZED) {
        val started = try {
          rec.startRecording()
          rec.recordingState == AudioRecord.RECORDSTATE_RECORDING
        } catch (_: Exception) {
          false
        }
        if (started) {
          selectedRecord = rec
          selectedRate = rate
          break
        }
      }
      try {
        rec?.release()
      } catch (_: Exception) {
      }
    }

    val record = selectedRecord
    if (record == null) {
      WaveJamCoordinator.shared?.onCaptureError("Could not open microphone audio input on this device.")
      stopForegroundCompat()
      stopSelf()
      return
    }

    beginCaptureLoop(
      record = record,
      sampleRate = selectedRate,
      channels = 1,
      sourceType = "mic",
      title = "Phone Live Mic",
      alreadyRecording = true,
    )
  }

  private fun beginCaptureLoop(
    record: AudioRecord,
    sampleRate: Int,
    channels: Int,
    sourceType: String,
    title: String,
    alreadyRecording: Boolean = false,
  ) {
    acquireWakeLock()
    acquireCaptureWifiLock()
    audioRecord = record
    capturing.set(true)

    val coord = WaveJamCoordinator.shared
    val generationInit = coord?.nextCaptureGeneration() ?: 1
    coord?.onCaptureStarted(sourceType, title, sampleRate)

    val isOfflineSystem = sourceType == "system" && coord?.isOnlineMode == false
    val isOfflineLive = coord?.isOnlineMode == false
    val chunkFrames = when {
      isOfflineSystem -> 144 // 3.0ms exact @ 48kHz; divides by 1,2,3 and fits WJD2 2x UDP bundling even in pcm16
      isOfflineLive -> 480   // 10ms over LAN/Hotspot mic
      else -> 960            // 20ms Online (~990 B ADPCM fits inside 1 unfragmented cellular UDP packet)
    }
    val readBuf = ShortArray(chunkFrames * channels)
    val stereoInterleaved = ShortArray(chunkFrames * 2)

    if (!alreadyRecording) {
      try {
        record.startRecording()
      } catch (err: Exception) {
        stopCaptureInternal(notifyEngine = false)
        WaveJamCoordinator.shared?.onCaptureError(err.localizedMessage ?: "Failed to start audio recording.")
        stopForegroundCompat()
        stopSelf()
        return
      }
    }

    captureThread = Thread({
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
      var generation = generationInit
      var seq = 0L
      val adpcmState = intArrayOf(0, 0)
      var originServerMs: Double? = null
      var totalSrcFrames = 0L
      var totalHardwareFrames = 0L
      var prevReadEndMonoMs = System.nanoTime() / 1_000_000.0
      var flushedChunks = 0
      var realTimeStreak = 0
      var warmupFlushing = sourceType == "system"
      var lockChunks = 0
      var lastLevelEmit = 0L
      var readErrors = 0
      val recTs = AudioTimestamp()

      while (capturing.get()) {
        val readShorts = record.read(readBuf, 0, readBuf.size)
        if (readShorts < 0) {
          if (++readErrors >= 25) {
            WaveJamCoordinator.shared?.onCaptureError("Audio capture interrupted by system.")
            Handler(Looper.getMainLooper()).post {
              stopCaptureInternal(notifyEngine = true)
              if (WaveJamCoordinator.shared?.roomCode == null) {
                stopForegroundCompat()
                stopSelf()
              }
            }
            break
          }
          try { Thread.sleep(10) } catch (_: InterruptedException) { break }
          continue
        }
        if (readShorts == 0) continue
        readErrors = 0

        val framesRead = readShorts / channels
        if (channels == 1) {
          for (i in 0 until framesRead) {
            val s = readBuf[i]
            stereoInterleaved[i * 2] = s
            stereoInterleaved[i * 2 + 1] = s
          }
        } else {
          System.arraycopy(readBuf, 0, stereoInterleaved, 0, framesRead * 2)
        }

        val readDoneMonoMs = System.nanoTime() / 1_000_000.0
        val readElapsedMs = readDoneMonoMs - prevReadEndMonoMs
        prevReadEndMonoMs = readDoneMonoMs

        if (warmupFlushing) {
          flushedChunks++
          if (isOfflineSystem) {
            if (flushedChunks >= 10) {
              if (readElapsedMs >= 1.6) realTimeStreak++ else realTimeStreak = 0
              if (realTimeStreak >= 2 || flushedChunks >= 32) {
                warmupFlushing = false
              }
            }
          } else {
            if (flushedChunks >= 3) {
              if (readElapsedMs >= 10.0) realTimeStreak++ else realTimeStreak = 0
              if (realTimeStreak >= 2 || flushedChunks >= 8) {
                warmupFlushing = false
              }
            }
          }
          continue
        }

        val c = WaveJamCoordinator.shared ?: continue
        val monoNowMs = readDoneMonoMs
        val clockNowMs = monoNowMs + c.clockSync.offsetMs
        val chunkDurMs = (framesRead * 1000.0) / sampleRate
        val measuredStartMs = if (isOfflineSystem) {
          // Anchor offline AudioPlaybackCapture to Host audio timeline (+1.0ms HAL lead without starving 3ms Wi-Fi arrival)
          clockNowMs - chunkDurMs + 1.0
        } else {
          val hasRecTs = try {
            record.getTimestamp(recTs, AudioTimestamp.TIMEBASE_MONOTONIC) == AudioRecord.SUCCESS && recTs.nanoTime > 0L
          } catch (_: Exception) {
            false
          }
          if (hasRecTs) {
            val tsMonoMs = recTs.nanoTime / 1_000_000.0
            val frameDiffMs = ((totalHardwareFrames - recTs.framePosition) * 1000.0) / sampleRate
            val candMonoMs = tsMonoMs + frameDiffMs
            val tsGateMs = if (c.isOnlineMode) 45.0 else 180.0
            if (abs(candMonoMs - (monoNowMs - chunkDurMs)) < tsGateMs) {
              candMonoMs + c.clockSync.offsetMs
            } else {
              clockNowMs - chunkDurMs - 10.0
            }
          } else {
            clockNowMs - chunkDurMs - 10.0
          }
        }

        var baseOrigin = originServerMs
        if (baseOrigin == null) {
          baseOrigin = measuredStartMs
          originServerMs = baseOrigin
          totalSrcFrames = 0L
        }
        val expectedTs = baseOrigin + (totalSrcFrames * 1000.0) / sampleRate
        val driftMs = measuredStartMs - expectedTs
        val resetThreshold = if (isOfflineSystem) 16.0 else 120.0
        // Asymmetric minimum-envelope clock anchor: OS wakeup jitter is strictly >= 0ms late,
        // so follow true lower edge cleanly and resist upward wakeup creep (+2ms rebound).
        val pllGain = when {
          isOfflineSystem && lockChunks < 30 -> if (driftMs < 0.0) 0.22 else 0.05
          isOfflineSystem -> if (driftMs < 0.0) 0.12 else 0.004
          else -> 0.015
        }
        lockChunks++
        val chunkCaptureServerMs: Double
        if (abs(driftMs) > resetThreshold) {
          baseOrigin = measuredStartMs
          originServerMs = baseOrigin
          totalSrcFrames = 0L
          chunkCaptureServerMs = measuredStartMs
        } else {
          baseOrigin += driftMs * pllGain
          originServerMs = baseOrigin
          val rawTs = baseOrigin + (totalSrcFrames * 1000.0) / sampleRate
          chunkCaptureServerMs = if (isOfflineSystem) {
            rawTs.coerceIn(measuredStartMs - 10.0, measuredStartMs + 1.5)
          } else {
            rawTs
          }
        }
        totalSrcFrames += framesRead
        totalHardwareFrames += framesRead

        val profile = JamProtocol.getProfile(c.effectiveCodec)
        if (c.consumeGenerationReset()) {
          generation = c.currentGeneration
          adpcmState[0] = 0
          adpcmState[1] = 0
        }

        val resampled = JamProtocol.preparePlanarFromInterleaved(
          interleaved = stereoInterleaved,
          srcFrames = framesRead,
          srcSampleRate = sampleRate,
          factor = profile.downsampleFactor,
          targetChannels = profile.channels,
          gain = c.inputGain,
          muted = c.captureMuted,
        )

        seq = dispatchEncodedAudio(
          coord = c,
          profile = profile,
          channels = resampled.channels,
          sampleRate = resampled.sampleRate,
          frameCount = resampled.frameCount,
          left = resampled.left,
          right = resampled.right,
          generation = generation,
          startSeq = seq,
          captureServerTimeMs = chunkCaptureServerMs,
          adpcmState = adpcmState,
          monitorLocally = false,
        )

        val nowMs = System.currentTimeMillis()
        if (c.isUiForeground && nowMs - lastLevelEmit >= 75L) {
          lastLevelEmit = nowMs
          emitCaptureLevels(resampled.left, resampled.frameCount, c.captureMuted)
        }
      }
    }, "WaveJamCaptureThread").apply { start() }
  }

  private fun dispatchEncodedAudio(
    coord: WaveJamCoordinator,
    profile: JamProtocol.StreamProfile,
    channels: Int,
    sampleRate: Int,
    frameCount: Int,
    left: ShortArray,
    right: ShortArray,
    generation: Int,
    startSeq: Long,
    captureServerTimeMs: Double,
    adpcmState: IntArray,
    monitorLocally: Boolean,
  ): Long {
    var curSeq = startSeq
    // Keep Online PCM16 packets <= 240 frames (988 bytes) so every datagram fits 1 unfragmented UDP/SCTP MTU
    val maxSubFrames = if (coord.isOnlineMode && profile.codecId == JamProtocol.CODEC_PCM16) 240 else frameCount
    if (maxSubFrames > 0 && frameCount > maxSubFrames) {
      var offset = 0
      while (offset < frameCount) {
        val len = min(maxSubFrames, frameCount - offset)
        val subL = left.copyOfRange(offset, offset + len)
        val subR = right.copyOfRange(offset, offset + len)
        val subTimeMs = captureServerTimeMs + (offset * 1000.0) / sampleRate
        val pkt = JamProtocol.encodePacket(
          codecId = profile.codecId,
          channels = channels,
          generation = generation,
          seq = curSeq++,
          sampleRate = sampleRate,
          captureServerTimeMs = subTimeMs,
          left = subL,
          right = subR,
          adpcmState = adpcmState,
        )
        coord.sendBinaryPacket(pkt)
        if (monitorLocally && coord.hostFileMonitor && coord.player.isEnabled()) {
          coord.player.pushPacketBytes(pkt)
        }
        offset += len
      }
      return curSeq
    }
    val packet = JamProtocol.encodePacket(
      codecId = profile.codecId,
      channels = channels,
      generation = generation,
      seq = curSeq++,
      sampleRate = sampleRate,
      captureServerTimeMs = captureServerTimeMs,
      left = left,
      right = right,
      adpcmState = adpcmState,
    )
    coord.sendBinaryPacket(packet)
    if (monitorLocally && coord.hostFileMonitor && coord.player.isEnabled()) {
      coord.player.pushPacketBytes(packet)
    }
    return curSeq
  }

  private fun emitCaptureLevels(left: ShortArray, frameCount: Int, muted: Boolean) {
    if (muted || frameCount <= 0) {
      WaveJamCoordinator.shared?.emitCaptureLevels(0f, FloatArray(32))
      return
    }
    val bins = FloatArray(32)
    val step = (frameCount / 32).coerceAtLeast(1)
    var peak = 0f
    for (b in 0 until 32) {
      var maxAmp = 0f
      val start = b * step
      val end = min(frameCount, start + step)
      for (i in start until end) {
        val v = abs(left[i] / 32768f)
        if (v > maxAmp) maxAmp = v
        if (v > peak) peak = v
      }
      bins[b] = min(1f, maxAmp * 1.25f)
    }
    WaveJamCoordinator.shared?.emitCaptureLevels(peak, bins)
  }

  fun setFilePaused(pause: Boolean) {
    activeFilePlayer?.setPaused(pause)
  }

  fun seekFileSeconds(sec: Double) {
    activeFilePlayer?.seekToSeconds(sec)
  }

  private fun startFileForegroundAndStream(uriStr: String?, title: String) {
    if (uriStr.isNullOrBlank()) {
      WaveJamCoordinator.shared?.onCaptureError("No offline audio file selected.")
      stopSelf()
      return
    }
    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    } else 0
    try {
      startForegroundCompat(buildNotification("Playing $title (Offline Jam)"), fgType)
    } catch (err: Exception) {
      WaveJamCoordinator.shared?.onCaptureError(err.localizedMessage ?: "Offline playback foreground service was blocked.")
      stopSelf()
      return
    }

    stopCaptureInternal(notifyEngine = false)
    acquireWakeLock()
    acquireCaptureWifiLock()

    val coord = WaveJamCoordinator.shared
    if (coord == null) {
      stopSelf()
      return
    }
    val uri = Uri.parse(uriStr)
    val generationInit = coord.nextCaptureGeneration()
    capturing.set(true)
    coord.onCaptureStarted("file", title, 48000)

    var generation = generationInit
    var seq = 0L
    val adpcmState = intArrayOf(0, 0)

    val player = WaveJamFilePlayer(
      appContext = applicationContext,
      uri = uri,
      title = title,
      generationInit = generationInit,
      runningFlag = capturing,
      onStarted = { durSec ->
        coord.emitFileProgress(title = title, posSec = 0.0, durationSec = durSec, playing = true, ended = false)
      },
      onChunk = { stereoInterleaved, framesRead, chunkCaptureServerMs, _, isSilent, emitLvl ->
        val c = WaveJamCoordinator.shared
        if (c != null) {
          val profile = JamProtocol.getProfile(c.effectiveCodec)
          if (c.consumeGenerationReset()) {
            generation = c.currentGeneration
            adpcmState[0] = 0
            adpcmState[1] = 0
          }
          val resampled = JamProtocol.preparePlanarFromInterleaved(
            interleaved = stereoInterleaved,
            srcFrames = framesRead,
            srcSampleRate = 48000,
            factor = profile.downsampleFactor,
            targetChannels = profile.channels,
            gain = c.inputGain,
            muted = isSilent,
          )
          seq = dispatchEncodedAudio(
            coord = c,
            profile = profile,
            channels = resampled.channels,
            sampleRate = resampled.sampleRate,
            frameCount = resampled.frameCount,
            left = resampled.left,
            right = resampled.right,
            generation = generation,
            startSeq = seq,
            captureServerTimeMs = chunkCaptureServerMs,
            adpcmState = adpcmState,
            monitorLocally = true,
          )
          if (emitLvl) {
            emitCaptureLevels(resampled.left, resampled.frameCount, isSilent)
          }
        }
      },
      onProgress = { posSec, durSec, playing, ended ->
        coord.emitFileProgress(title = title, posSec = posSec, durationSec = durSec, playing = playing, ended = ended)
      },
      onError = { errMsg ->
        capturing.set(false)
        activeFilePlayer = null
        releaseWakeLock()
        coord.onCaptureStopped(errMsg)
        coord.onCaptureError(errMsg)
        stopForegroundCompat()
        stopSelf()
      }
    )
    activeFilePlayer = player
    captureThread = Thread({
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
      player.runBlocking()
    }, "WaveJamOfflineFileThread").apply { start() }
  }

  private fun stopCaptureInternal(notifyEngine: Boolean) {
    val wasCapturing = capturing.getAndSet(false)
    activeFilePlayer = null
    try {
      audioRecord?.stop()
    } catch (_: Exception) {
    }
    try {
      captureThread?.join(500)
    } catch (_: InterruptedException) {
    }
    captureThread = null
    try {
      audioRecord?.release()
    } catch (_: Exception) {
    }
    audioRecord = null
    val proj = mediaProjection
    val cb = projectionCallback
    mediaProjection = null
    projectionCallback = null
    try {
      if (proj != null && cb != null) {
        proj.unregisterCallback(cb)
      }
      proj?.stop()
    } catch (_: Exception) {
    }
    releaseWakeLock()
    releaseCaptureWifiLock()
    if (notifyEngine && wasCapturing) {
      WaveJamCoordinator.shared?.onCaptureStopped("Broadcast capture stopped")
    }
  }

  private fun acquireWakeLock() {
    if (wakeLock != null) return
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
      wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WaveJam::CaptureWakeLock").apply {
        acquire(6 * 60 * 60 * 1000L)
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

  private fun acquireCaptureWifiLock() {
    if (wifiLock != null) return
    try {
      val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        @Suppress("DEPRECATION")
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      wifiLock = wm.createWifiLock(mode, "WaveJam::CaptureWifiLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseCaptureWifiLock() {
    try {
      wifiLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    wifiLock = null
  }
}
