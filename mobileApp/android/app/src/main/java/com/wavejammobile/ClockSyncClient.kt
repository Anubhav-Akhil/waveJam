package com.wavejammobile

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max

/**
 * Monotonic NTP-style clock sync client matching public/js/clock-sync.js.
 * Computes offsetMs such that serverTimeMs ≈ monoMs() + offsetMs.
 */
class ClockSyncClient(private val sendPingFn: (Double) -> Unit) {
  private data class Sample(val rtt: Double, val offset: Double)

  private val samples = ArrayList<Sample>(24)
  private val handler = Handler(Looper.getMainLooper())
  private var running = false
  private var pingIntervalMs = 800L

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

  private val burstRunnables = ArrayList<Runnable>()

  private val loopRunnable = object : Runnable {
    override fun run() {
      if (!running) return
      ping()
      val rtt = rttMs
      pingIntervalMs = if (rtt != null && rtt > 400.0) 1200L else 800L
      handler.postDelayed(this, pingIntervalMs)
    }
  }

  fun monoMs(): Double = System.nanoTime() / 1_000_000.0

  fun nowServerMs(): Double = monoMs() + offsetMs

  fun lockLocalHost() {
    stop()
    localHostMode = true
    offsetMs = 0.0
    rttMs = 0.5
    bestRttMs = 0.5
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
    for (i in 0 until 8) {
      val r = Runnable {
        if (running) ping()
      }
      burstRunnables.add(r)
      handler.postDelayed(r, i * 55L)
    }
    pingIntervalMs = 800L
    handler.postDelayed(loopRunnable, pingIntervalMs)
  }

  fun stop() {
    running = false
    localHostMode = false
    handler.removeCallbacks(loopRunnable)
    for (r in burstRunnables) {
      handler.removeCallbacks(r)
    }
    burstRunnables.clear()
  }

  fun ping() {
    sendPingFn(monoMs())
  }

  @Synchronized
  fun clearSamplesForUdpLock() {
    samples.clear()
    initialized = false
  }

  fun recalibrateBurst(resetSamples: Boolean = false) {
    if (!running || localHostMode) return
    if (resetSamples) {
      clearSamplesForUdpLock()
    }
    for (i in 0 until 6) {
      val r = Runnable {
        if (running && !localHostMode) ping()
      }
      burstRunnables.add(r)
      handler.postDelayed(r, i * 45L)
    }
  }

  @Synchronized
  fun handlePong(clientSendMs: Double, serverRecvMs: Double, serverSendMs: Double) {
    val clientRecvMs = monoMs()
    if (!clientSendMs.isFinite() || !serverRecvMs.isFinite() || !serverSendMs.isFinite()) return

    val rtt = max(0.0, clientRecvMs - clientSendMs - (serverSendMs - serverRecvMs))
    val offset = ((serverRecvMs - clientSendMs) + (serverSendMs - clientRecvMs)) / 2.0

    samples.add(Sample(rtt, offset))
    if (samples.size > 24) {
      samples.removeAt(0)
    }

    val sorted = samples.sortedBy { it.rtt }
    val keep = max(1, ceil(sorted.size * 0.25).toInt())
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
    rttMs = rtt

    val recent = samples.takeLast(8)
    if (recent.size >= 2) {
      val minR = recent.minOf { it.rtt }
      val maxR = recent.maxOf { it.rtt }
      jitterMs = max(0.0, maxR - minR)
    }

    // Reject asymmetric Wi-Fi power-save spikes once baseline offset is established
    if (initialized && samples.size >= 6 && rtt > bestRtt * 1.8 + 15.0) {
      return
    }

    if (!initialized || abs(targetOffset - offsetMs) > 120.0) {
      offsetMs = targetOffset
      initialized = true
    } else {
      val alpha = if (lowLatencyLanMode) {
        when {
          samples.size <= 16 -> 0.50
          bestRtt < 20.0 && rtt <= bestRtt * 1.4 + 1.5 -> 0.30
          else -> 0.14
        }
      } else {
        if (samples.size <= 8) 0.35 else 0.08
      }
      offsetMs = offsetMs * (1.0 - alpha) + targetOffset * alpha
    }
  }
}
