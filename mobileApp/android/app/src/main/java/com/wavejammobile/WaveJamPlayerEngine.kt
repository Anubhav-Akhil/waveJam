package com.wavejammobile

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.os.Build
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
    const val BLOCK_FRAMES = 240 // 5ms @ 48kHz
  }

  private val queue = ConcurrentLinkedDeque<JamProtocol.DecodedPacket>()
  private val enabledFlag = AtomicBoolean(false)
  private val runningFlag = AtomicBoolean(false)

  private var audioThread: Thread? = null
  private var audioTrack: AudioTrack? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var trackSampleRate: Int = 48000

  // Producer state (owned strictly by OkHttp thread inside pushPacketBytes)
  private var pushGen: Int = -1
  private var pushLastSeq: Long = -1L
  @Volatile private var resetRequested: Boolean = false

  // Synchronization & DSP parameters
  @Volatile var targetLatencyMs: Double = 120.0
  @Volatile var deviceTrimMs: Double = 0.0
  @Volatile var volume: Float = 1.4f
  @Volatile var masterVolume: Float = 1.0f
  @Volatile var muted: Boolean = false

  @Volatile var latestStatus: String = "waiting"
  @Volatile var latestSyncErrorMs: Double = 0.0
  @Volatile var latestBufferedMs: Double = 0.0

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
  private val fadeTotalSamples: Int = 480
  private var holdFramesRemaining: Int = 0

  // 3-band Biquad EQ state (stereo)
  private var eqBassDb: Float = 0f
  private var eqMidDb: Float = 0f
  private var eqTrebleDb: Float = 0f
  @Volatile private var eqDirty = true
  private val lowShelf = BiquadFilter()
  private val midPeak = BiquadFilter()
  private val highShelf = BiquadFilter()

  private var lastOutL = 0f
  private var lastOutR = 0f
  private val spectrumSmooth = FloatArray(32)

  fun isEnabled(): Boolean = enabledFlag.get()

  fun enable() {
    if (enabledFlag.getAndSet(true)) return
    resetBuffer()
    acquireWakeLock()
    startAudioThread()
  }

  fun disable() {
    enabledFlag.set(false)
    stopAudioThread()
    releaseWakeLock()
    resetBuffer()
    latestStatus = "waiting"
    latestBufferedMs = 0.0
    latestSyncErrorMs = 0.0
    onStats("waiting", 0.0, 0.0)
  }

  fun resetBuffer() {
    queue.clear()
    pushGen = -1
    pushLastSeq = -1L
    if (runningFlag.get()) {
      resetRequested = true
    }
    latestBufferedMs = 0.0
    latestSyncErrorMs = 0.0
    latestStatus = "waiting"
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

  fun pushPacketBytes(bytes: ByteArray) {
    if (!enabledFlag.get()) return
    val pkt = JamProtocol.decodePacket(bytes) ?: return
    val streamRestarted = pkt.generation != pushGen || (pkt.seq <= 5L && pushLastSeq > 20L)
    if (streamRestarted) {
      pushGen = pkt.generation
      pushLastSeq = -1L
      // Drop stale packets from any previous generation while preserving audio-thread isolation
      while (true) {
        val head = queue.peekFirst() ?: break
        if (head.generation == pkt.generation && head.seq >= pkt.seq) break
        queue.pollFirst()
      }
    }
    if (pkt.seq <= pushLastSeq) return
    pushLastSeq = pkt.seq
    queue.addLast(pkt)
    while (queue.size > 140) {
      queue.pollFirst()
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
    try {
      audioThread?.join(600)
    } catch (_: InterruptedException) {
    }
    audioThread = null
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

  private fun createTrack(rate: Int, lowLatency: Boolean): AudioTrack {
    val rawMin = AudioTrack.getMinBufferSize(
      rate,
      AudioFormat.CHANNEL_OUT_STEREO,
      AudioFormat.ENCODING_PCM_16BIT
    )
    val minBuf = if (rawMin > 0) {
      rawMin.coerceAtLeast(BLOCK_FRAMES * 4 * 4)
    } else {
      BLOCK_FRAMES * 4 * 8
    }

    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_MEDIA)
      .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
      .build()

    val fmt = AudioFormat.Builder()
      .setSampleRate(rate)
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
      .build()

    val builder = AudioTrack.Builder()
      .setAudioAttributes(attrs)
      .setAudioFormat(fmt)
      .setBufferSizeInBytes(minBuf)
      .setTransferMode(AudioTrack.MODE_STREAM)

    if (lowLatency && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
    }
    return builder.build()
  }

  private fun createInitializedTrack(): AudioTrack {
    val nativeRate = resolveNativeOutputSampleRate()
    val candidates = listOf(
      Pair(nativeRate, true),
      Pair(nativeRate, false),
      Pair(48000, false),
      Pair(44100, false),
    )
    for ((rate, lowLat) in candidates) {
      val t = try {
        createTrack(rate, lowLat)
      } catch (_: Exception) {
        null
      }
      if (t != null && t.state == AudioTrack.STATE_INITIALIZED) {
        trackSampleRate = rate
        return t
      }
      try {
        t?.release()
      } catch (_: Exception) {
      }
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

  private fun runAudioLoop() {
    val outPcm = ShortArray(BLOCK_FRAMES * 2)
    val floatL = FloatArray(BLOCK_FRAMES)
    val floatR = FloatArray(BLOCK_FRAMES)
    val ts = AudioTimestamp()

    while (runningFlag.get() && enabledFlag.get()) {
      // Reset consumer-owned playout state cleanly inside audio thread on each track init
      currPacket = null
      currPos = 0.0
      currGen = -1
      lastSeq = -1L
      wasUnderrun = true
      pitchLocked = false
      speedRatio = 1.0
      filteredErrorMs = 0.0
      fadeSamplesRemaining = 0
      holdFramesRemaining = 0
      eqDirty = true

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

      audioTrack = track
      totalFramesWritten = 0L
      try {
        track.play()
      } catch (_: Exception) {
        releaseTrack()
        continue
      }

      val bufMsFloor = (track.bufferSizeInFrames * 1000.0 / trackSampleRate).coerceIn(12.0, 220.0)
      var lastHwDelayMs = bufMsFloor.coerceIn(18.0, 120.0)

      while (runningFlag.get() && enabledFlag.get()) {
        if (eqDirty) {
          val fs = trackSampleRate.toDouble()
          lowShelf.configureLowShelf(fs, 110.0, eqBassDb.toDouble())
          midPeak.configurePeak(fs, 1000.0, 1.0, eqMidDb.toDouble())
          highShelf.configureHighShelf(fs, 5500.0, eqTrebleDb.toDouble())
          eqDirty = false
        }

        // Compute exact server time when the *next* sample written to AudioTrack reaches speakers
        val nowMonoMs = clockSync.monoMs()
        val nowServerMs = nowMonoMs + clockSync.offsetMs

        val hasTs = try {
          track.getTimestamp(ts)
        } catch (_: Exception) {
          false
        }

        val tsAgeMs = nowMonoMs - (ts.nanoTime / 1_000_000.0)
        if (hasTs && ts.framePosition > 0L && tsAgeMs in -20.0..500.0) {
          val framesQueued = max(0L, totalFramesWritten - ts.framePosition)
          val hwMs = (framesQueued * 1000.0 / trackSampleRate) - max(0.0, tsAgeMs)
          if (hwMs in 4.0..320.0) {
            lastHwDelayMs = lastHwDelayMs * 0.8 + hwMs * 0.2
          }
        } else {
          val headPos = track.playbackHeadPosition.toLong() and 0xffffffffL
          val queued = max(0L, totalFramesWritten - headPos)
          val est = queued * 1000.0 / trackSampleRate + 16.0
          if (est in 6.0..320.0) {
            lastHwDelayMs = lastHwDelayMs * 0.85 + est * 0.15
          }
        }

        val speakerOutServerMs = nowServerMs + lastHwDelayMs
        renderBlock(floatL, floatR, speakerOutServerMs, nowServerMs, lastHwDelayMs)

        val effGain = if (muted) 0f else volume * masterVolume
        var blockPeak = 0f
        for (i in 0 until BLOCK_FRAMES) {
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
          l = max(-1f, min(1f, l))
          r = max(-1f, min(1f, r))
          val al = abs(l)
          val ar = abs(r)
          if (al > blockPeak) blockPeak = al
          if (ar > blockPeak) blockPeak = ar

          outPcm[i * 2] = (if (l < 0f) l * 32768f else l * 32767f).roundToInt().coerceIn(-32768, 32767).toShort()
          outPcm[i * 2 + 1] = (if (r < 0f) r * 32768f else r * 32767f).roundToInt().coerceIn(-32768, 32767).toShort()
        }

        val written = try {
          track.write(outPcm, 0, outPcm.size, AudioTrack.WRITE_BLOCKING)
        } catch (_: Exception) {
          -1
        }
        if (written < 0) {
          // Dead audio route (e.g. Bluetooth / headset disconnect) — recreate AudioTrack cleanly
          break
        }
        if (written > 0) {
          totalFramesWritten += (written / 2)
        }

        val nowWall = System.currentTimeMillis()
        if (nowWall - lastLevelsReportMs >= 42L) {
          lastLevelsReportMs = nowWall
          computeSpectrumAndEmit(floatL, blockPeak)
        }
        if (nowWall - lastStatsReportMs >= 200L) {
          lastStatsReportMs = nowWall
          onStats(latestStatus, latestSyncErrorMs, latestBufferedMs)
        }
      }

      releaseTrack()
    }
  }

  private fun renderBlock(
    outL: FloatArray,
    outR: FloatArray,
    speakerOutServerMs: Double,
    nowServerMs: Double,
    hwDelayMs: Double,
  ) {
    outL.fill(0f)
    outR.fill(0f)

    if (resetRequested) {
      resetRequested = false
      currPacket = null
      currPos = 0.0
      currGen = -1
      lastSeq = -1L
      wasUnderrun = true
      pitchLocked = false
      speedRatio = 1.0
      filteredErrorMs = 0.0
      fadeSamplesRemaining = 0
      holdFramesRemaining = 0
    }

    if (holdFramesRemaining > 0) {
      val holdNow = min(BLOCK_FRAMES, holdFramesRemaining)
      holdFramesRemaining -= holdNow
      var fadeL = lastOutL
      var fadeR = lastOutR
      for (i in 0 until holdNow) {
        fadeL *= 0.88f
        fadeR *= 0.88f
        outL[i] = fadeL
        outR[i] = fadeR
      }
      lastOutL = fadeL
      lastOutR = fadeR
      latestBufferedMs = computeBufferedMs()
      latestSyncErrorMs = 0.0
      latestStatus = "synced"
      return
    }

    // Consume generation or sequence restart cleanly inside audio thread
    val nextHead = queue.peekFirst()
    if (nextHead != null && currPacket != null) {
      val cur = currPacket!!
      if (nextHead.generation != cur.generation || (nextHead.seq <= 5L && cur.seq > 20L)) {
        currPacket = null
        currPos = 0.0
        currGen = nextHead.generation
        wasUnderrun = true
        speedRatio = 1.0
        filteredErrorMs = 0.0
      }
    }

    if (currPacket == null && queue.isEmpty()) {
      latestStatus = "waiting"
      latestBufferedMs = 0.0
      latestSyncErrorMs = 0.0
      wasUnderrun = true
      return
    }

    // Guard against physical impossibility when OEM phone AudioTrack buffer > room targetLatencyMs:
    // keep playout physically achievable so slower-HAL phones play cleanly instead of dropping all packets.
    val requestedOffsetMs = targetLatencyMs + deviceTrimMs
    val minFeasibleOffsetMs = hwDelayMs + 22.0
    val desiredCaptureMs = (if (requestedOffsetMs < minFeasibleOffsetMs) {
      speakerOutServerMs - minFeasibleOffsetMs
    } else {
      speakerOutServerMs - requestedOffsetMs
    }).coerceAtMost(nowServerMs - 6.0)

    // On startup / underrun, anchor onto packet closest to desiredCaptureMs (pre-roll waiting if ahead)
    if (wasUnderrun || currPacket == null) {
      // Drop stale packets ONLY while newer packets exist in queue — never wipe queue to 0!
      while (queue.size > 1) {
        val head = queue.peekFirst() ?: break
        val headDurMs = (head.frameCount * 1000.0) / head.sampleRate
        if (head.captureServerTimeMs + headDurMs < desiredCaptureMs - 20.0) {
          queue.pollFirst()
        } else {
          break
        }
      }

      val first = queue.peekFirst()
      if (first == null) {
        latestStatus = "buffering"
        latestBufferedMs = 0.0
        return
      }

      val leadMs = first.captureServerTimeMs - desiredCaptureMs
      if (leadMs > 6.0 && leadMs < 1500.0) {
        // Not time yet — hold inside pre-roll buffer until exact moment!
        latestStatus = "buffering"
        latestBufferedMs = computeBufferedMs()
        return
      }

      val popped = queue.pollFirst() ?: return
      currPacket = popped
      currGen = popped.generation
      val offsetFrames = max(0.0, (-leadMs) * popped.sampleRate / 1000.0)
      currPos = min((popped.frameCount - 1).toDouble(), offsetFrames)
      wasUnderrun = false
      pitchLocked = true
      speedRatio = 1.0
      filteredErrorMs = 0.0
      fadeSamplesRemaining = fadeTotalSamples
    }

    var pkt = currPacket ?: return
    val baseRatio = pkt.sampleRate.toDouble() / trackSampleRate.toDouble()

    // Measure continuous synchronization drift vs desiredCaptureMs
    val playedServerTimeMs = pkt.captureServerTimeMs + (currPos * 1000.0) / pkt.sampleRate
    val rawErrorMs = desiredCaptureMs - playedServerTimeMs
    latestSyncErrorMs = rawErrorMs
    latestBufferedMs = computeBufferedMs()

    if (rawErrorMs > 32.0) {
      // Only snap forward if queue actually holds newer audio reaching desiredCaptureMs — never wipe empty!
      val tail = queue.peekLast()
      val tailEndMs = if (tail != null) tail.captureServerTimeMs + (tail.frameCount * 1000.0) / tail.sampleRate else Double.NEGATIVE_INFINITY
      if (tailEndMs > desiredCaptureMs) {
        var targetPkt: JamProtocol.DecodedPacket? = pkt
        while (targetPkt != null) {
          val endMs = targetPkt.captureServerTimeMs + (targetPkt.frameCount * 1000.0) / targetPkt.sampleRate
          if (endMs > desiredCaptureMs || queue.isEmpty()) {
            currPacket = targetPkt
            currPos = max(0.0, (desiredCaptureMs - targetPkt.captureServerTimeMs) * targetPkt.sampleRate / 1000.0)
            currPos = min((targetPkt.frameCount - 1).toDouble(), currPos)
            fadeSamplesRemaining = fadeTotalSamples
            filteredErrorMs = 0.0
            speedRatio = 1.0
            pitchLocked = true
            latestSyncErrorMs = 0.0
            latestStatus = "synced"
            pkt = targetPkt
            break
          }
          targetPkt = queue.pollFirst()
        }
      } else {
        // Network lagged behind desiredCaptureMs: keep playing smoothly at +0.28% micro catch-up without dropping audio
        filteredErrorMs = rawErrorMs.coerceAtMost(32.0)
      }
    } else if (rawErrorMs < -32.0) {
      // Playing early: fade cleanly to silence and hold for exact delta instead of slowing playback down
      val rawHold = ((-rawErrorMs * trackSampleRate) / 1000.0).roundToInt()
      val alignedBlocks = ((rawHold + BLOCK_FRAMES / 2) / BLOCK_FRAMES).coerceAtLeast(1)
      holdFramesRemaining = ((alignedBlocks - 1) * BLOCK_FRAMES).coerceAtLeast(0).coerceAtMost(trackSampleRate * 2)
      var fadeL = lastOutL
      var fadeR = lastOutR
      for (i in 0 until BLOCK_FRAMES) {
        fadeL *= 0.88f
        fadeR *= 0.88f
        outL[i] = fadeL
        outR[i] = fadeR
      }
      lastOutL = fadeL
      lastOutR = fadeR
      fadeSamplesRemaining = fadeTotalSamples
      filteredErrorMs = 0.0
      speedRatio = 1.0
      pitchLocked = true
      latestSyncErrorMs = 0.0
      latestStatus = "synced"
      return
    }

    filteredErrorMs = filteredErrorMs * 0.90 + rawErrorMs.coerceIn(-32.0, 32.0) * 0.10
    val errMag = abs(filteredErrorMs)
    if (pitchLocked) {
      if (errMag > 4.2) pitchLocked = false
    } else if (errMag <= 2.0) {
      pitchLocked = true
    }

    val targetSpeed = if (pitchLocked) {
      latestStatus = "synced"
      1.0
    } else {
      latestStatus = if (abs(rawErrorMs) <= 16.0) "synced" else "syncing"
      // Strictly inaudible ±0.28% micro-drift trim (<5 cents)
      val adj = (filteredErrorMs * 0.00035).coerceIn(-0.0028, 0.0028)
      1.0 + adj
    }

    speedRatio += (targetSpeed - speedRatio) * 0.08
    if (pitchLocked && abs(speedRatio - 1.0) < 0.0002) {
      speedRatio = 1.0
    }

    val step = baseRatio * speedRatio

    for (i in 0 until BLOCK_FRAMES) {
      while (currPos >= pkt.frameCount) {
        currPos -= pkt.frameCount
        val next = queue.pollFirst()
        if (next == null) {
          // Soft fade out on brief gap
          var fadeL = lastOutL
          var fadeR = lastOutR
          for (k in i until BLOCK_FRAMES) {
            fadeL *= 0.85f
            fadeR *= 0.85f
            outL[k] = fadeL
            outR[k] = fadeR
          }
          lastOutL = fadeL
          lastOutR = fadeR
          currPacket = null
          wasUnderrun = true
          fadeSamplesRemaining = fadeTotalSamples
          latestStatus = "buffering"
          return
        }
        pkt = next
        currPacket = next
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
        val fg = 1f - (fadeSamplesRemaining.toFloat() / fadeTotalSamples.toFloat())
        l *= fg
        r *= fg
        fadeSamplesRemaining--
      }
      outL[i] = l
      outR[i] = r
      lastOutL = l
      lastOutR = r
      currPos += step
    }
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

  private fun computeSpectrumAndEmit(blockL: FloatArray, peak: Float) {
    // Compute 32 lightweight pseudo-band energies across the 256-sample block for crisp 25fps RN circular visualizer
    val bands = FloatArray(32)
    val stride = BLOCK_FRAMES / 32
    for (b in 0 until 32) {
      var energy = 0f
      val base = b * stride
      var prev = blockL[base]
      for (k in 0 until stride) {
        val v = blockL[base + k]
        // Emphasize high frequencies in upper bands via first difference for natural spectrum tilt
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
