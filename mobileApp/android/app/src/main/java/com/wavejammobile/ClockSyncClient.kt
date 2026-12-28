package com.wavejammobile

import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Monotonic NTP-style clock sync client matching public/js/clock-sync.js.
 * Runs on a dedicated high-priority background looper so UI rendering never skews RTT or clock phase.
 */
class ClockSyncClient(private val sendPingFn: (Double) -> Unit) {
  private data class Sample(val rtt: Double, val offset: Double, val atMonoMs: Double)

  private val samples = ArrayList<Sample>(40)
  private var lastPongMonoMs: Double = 0.0
  private val clockThread = HandlerThread("WaveJamClockSync", Process.THREAD_PRIORITY_AUDIO).apply {
    isDaemon = true
    start()
  }
  private val handler = Handler(clockThread.looper)
  private val burstLock = Any()
  @Volatile private var running = false
  private var pingIntervalMs = 1000L
  private var largeDiffStreak = 0

  @Volatile var offsetMs: Double = 0.0
    private set
  @Volatile var rttMs: Double? = null
    private set
  @Volatile var bestRttMs: Double? = null
    private set
  @Volatile var jitterMs: Double = 0.0
    private set
  @Volatile var initialized: Boolean = false
    private set
  @Volatile var localHostMode: Boolean = false
    private set
  @Volatile var lowLatencyLanMode: Boolean = false
  @Volatile var backgroundIdleMode: Boolean = false

  private val burstRunnables = ArrayList<Runnable>(8)

  private val loopRunnable = object : Runnable {
    override fun run() {
      if (!running) return
      ping()
      pingIntervalMs = when {
        lowLatencyLanMode -> 150L
        backgroundIdleMode -> 1800L
        else -> 800L
      }
      handler.postDelayed(this, pingIntervalMs)
    }
  }

  private fun clearPendingBursts() {
    synchronized(burstLock) {
      for (r in burstRunnables) {
        handler.removeCallbacks(r)
      }
      burstRunnables.clear()
    }
  }

  private fun scheduleBurst(count: Int, stepMs: Long) {
    clearPendingBursts()
    synchronized(burstLock) {
      for (i in 0 until count) {
        val r = object : Runnable {
          override fun run() {
            synchronized(burstLock) {
              burstRunnables.remove(this)
            }
            if (running && !localHostMode) ping()
          }
        }
        burstRunnables.add(r)
        handler.postDelayed(r, i * stepMs)
      }
    }
  }

  fun monoMs(): Double = System.nanoTime() / 1_000_000.0

  fun nowServerMs(): Double = monoMs() + offsetMs

  fun lockLocalHost() {
    stop()
    localHostMode = true
    offsetMs = 0.0
    rttMs = 0.0
    bestRttMs = 0.0
    jitterMs = 0.0
    initialized = true
  }

  fun start() {
    stop()
    if (localHostMode) {
      lockLocalHost()
      return
    }
    running = true
    samples.clear()
    initialized = false
    // Fast initial 8-ping burst for lock inside ~450ms
    scheduleBurst(count = 8, stepMs = 55L)
    pingIntervalMs = if (lowLatencyLanMode) 150L else if (backgroundIdleMode) 1800L else 800L
    handler.postDelayed(loopRunnable, pingIntervalMs)
  }

  fun stop() {
    running = false
    localHostMode = false
    handler.removeCallbacks(loopRunnable)
    clearPendingBursts()
  }

  fun ping() {
    sendPingFn(monoMs())
  }

  @Synchronized
  fun sampleCount(): Int = samples.size

  @Synchronized
  fun clearSamplesForUdpLock() {
    samples.clear()
    lastPongMonoMs = 0.0
    largeDiffStreak = 0
    initialized = false
  }

  fun recalibrateBurst(resetSamples: Boolean = false) {
    if (!running || localHostMode) return
    if (resetSamples) {
      clearSamplesForUdpLock()
    }
    scheduleBurst(count = 6, stepMs = 45L)
  }

  @Synchronized
  fun handlePong(clientSendMs: Double, serverRecvMs: Double, serverSendMs: Double) {
    val clientRecvMs = monoMs()
    if (!clientSendMs.isFinite() || !serverRecvMs.isFinite() || !serverSendMs.isFinite()) return

    val rtt = max(0.0, clientRecvMs - clientSendMs - (serverSendMs - serverRecvMs))
    val offset = ((serverRecvMs - clientSendMs) + (serverSendMs - clientRecvMs)) / 2.0

    val hadLongGap = lastPongMonoMs > 0.0 && (clientRecvMs - lastPongMonoMs) > 3000.0
    lastPongMonoMs = clientRecvMs
    if (hadLongGap) {
      samples.removeAll { (clientRecvMs - it.atMonoMs) > 3000.0 }
      recalibrateBurst(resetSamples = false)
    }

    samples.add(Sample(rtt, offset, clientRecvMs))
    val maxAgeMs = if (lowLatencyLanMode) 18_000.0 else 120_000.0
    while (samples.size > 6 && (clientRecvMs - samples.first().atMonoMs) > maxAgeMs) {
      samples.removeAt(0)
    }
    val maxCap = if (lowLatencyLanMode) 32 else 24
    if (samples.size > maxCap) {
      if (lowLatencyLanMode) {
        while (samples.size > maxCap) samples.removeAt(0)
      } else {
        // Evict highest-RTT older congested sample rather than quiet baseline anchors
        val evictEnd = max(1, samples.size - 6)
        var dropIdx = 0
        var dropRtt = -1.0
        for (i in 0 until evictEnd) {
          if (samples[i].rtt > dropRtt) {
            dropRtt = samples[i].rtt
            dropIdx = i
          }
        }
        samples.removeAt(dropIdx)
      }
    }

    val sorted = samples.sortedBy { it.rtt }
    val keepFrac = if (lowLatencyLanMode) 0.20 else 0.25
    val keep = max(1, ceil(sorted.size * keepFrac).toInt())
    val best = sorted.take(keep)

    var sumOffset = 0.0
    var sumRtt = 0.0
    for (s in best) {
      sumOffset += s.offset
      sumRtt += s.rtt
    }
    val targetOffset = sumOffset / best.size
    val bestRtt = sumRtt / best.size

    bestRttMs = bestRtt
    rttMs = if (lowLatencyLanMode && samples.size >= 4) {
      // On direct LAN/Hotspot, ignore single AP DTIM beacon wake spikes so steady link latency reports clean baseline
      val prevRtt = rttMs ?: bestRtt
      val cleanSample = if (rtt <= bestRtt * 1.45 + 0.8) rtt else bestRtt
      val blended = prevRtt * 0.55 + cleanSample * 0.45
      if (bestRtt <= 1.6 && blended <= 2.2) min(1.0, bestRtt) else blended
    } else {
      rtt
    }

    val recent = samples.takeLast(8)
    if (recent.size >= 2) {
      val minR = recent.minOf { it.rtt }
      val maxR = recent.maxOf { it.rtt }
      jitterMs = max(0.0, maxR - minR)
    }

    // Reject asymmetric power-save or transient queuing spikes once baseline offset is established
    val spikeMult = if (lowLatencyLanMode && samples.size >= 10) 1.35 else 1.85
    val spikePad = if (lowLatencyLanMode && samples.size >= 10) 1.5 else 25.0
    if (initialized && samples.size >= 6 && rtt > bestRtt * spikeMult + spikePad) {
      return
    }

    if (!initialized || hadLongGap) {
      offsetMs = targetOffset
      initialized = true
      largeDiffStreak = 0
    } else if (abs(targetOffset - offsetMs) > 120.0) {
      if (lowLatencyLanMode) {
        offsetMs = targetOffset
        largeDiffStreak = 0
      } else {
        largeDiffStreak++
        if (largeDiffStreak >= 4) {
          offsetMs = targetOffset
          largeDiffStreak = 0
        }
      }
    } else {
      largeDiffStreak = 0
      val alpha = if (lowLatencyLanMode) {
        when {
          samples.size <= 16 -> 0.40
          bestRtt < 25.0 && abs(targetOffset - offsetMs) > 6.0 && rtt <= bestRtt * 1.45 + 1.5 -> 0.22
          bestRtt < 20.0 && rtt <= bestRtt * 1.30 + 1.0 -> 0.08
          else -> 0.04
        }
      } else {
        when {
          samples.size <= 8 -> 0.35
          abs(targetOffset - offsetMs) > 25.0 -> 0.12
          else -> 0.04
        }
      }
      offsetMs = offsetMs * (1.0 - alpha) + targetOffset * alpha
    }
  }
}
