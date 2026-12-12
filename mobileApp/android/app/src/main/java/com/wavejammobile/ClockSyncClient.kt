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

  fun start() {
    stop()
    running = true
    samples.clear()
    initialized = false
    // Initial 6-ping burst for lock inside ~500ms
    for (i in 0 until 6) {
      val r = Runnable {
        if (running) ping()
      }
      burstRunnables.add(r)
      handler.postDelayed(r, i * 85L)
    }
    pingIntervalMs = 800L
    handler.postDelayed(loopRunnable, pingIntervalMs)
  }

  fun stop() {
    running = false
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

    if (!initialized || abs(targetOffset - offsetMs) > 200.0) {
      offsetMs = targetOffset
      initialized = true
    } else {
      offsetMs = offsetMs * 0.90 + targetOffset * 0.10
    }

    bestRttMs = bestRtt
    rttMs = rtt

    val recent = samples.takeLast(8)
    if (recent.size >= 2) {
      val minR = recent.minOf { it.rtt }
      val maxR = recent.maxOf { it.rtt }
      jitterMs = max(0.0, maxR - minR)
    }
  }
}
