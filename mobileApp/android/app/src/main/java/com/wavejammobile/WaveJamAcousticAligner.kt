package com.wavejammobile

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Cross-phone differential acoustic aligner:
 * Stage 1 temporarily mutes Receiver output and listens to Host physical speaker audio via Receiver Mic,
 * correlating it against Host's timestamped incoming PCM reference.
 * Stage 2 emits a brief calibration chirp on the SAME continuous Mic recording stream so any OEM Mic HAL
 * latency cancels out identically, measuring exact Host-to-Receiver speaker delay down to sub-ms accuracy.
 */
object WaveJamAcousticAligner {
  private val running = AtomicBoolean(false)

  data class AlignResult(
    val trimMs: Int,
    val measuredDiffMs: Double,
    val confidencePct: Int,
    val message: String,
  )

  @SuppressLint("MissingPermission")
  fun runCalibration(
    player: WaveJamPlayerEngine,
    clockSync: ClockSyncClient,
    onResult: (Result<AlignResult>) -> Unit,
  ) {
    if (!player.isEnabled()) {
      onResult(Result.failure(IllegalStateException("Start Receiver audio playback first before calibrating.")))
      return
    }
    if (!running.compareAndSet(false, true)) {
      onResult(Result.failure(IllegalStateException("Acoustic calibration is already running.")))
      return
    }

    Thread({
      var record: AudioRecord? = null
      try {
        val micRate = 16000
        val minBytes = AudioRecord.getMinBufferSize(micRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
          .coerceAtLeast(320 * 2 * 4)

        val sources = intArrayOf(MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC)
        for (src in sources) {
          val rec = try {
            AudioRecord(src, micRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, minBytes)
          } catch (_: Exception) {
            null
          }
          if (rec != null && rec.state == AudioRecord.STATE_INITIALIZED) {
            try {
              rec.startRecording()
              if (rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                record = rec
                break
              }
            } catch (_: Exception) {
            }
            try { rec.release() } catch (_: Exception) {}
          } else {
            try { rec?.release() } catch (_: Exception) {}
          }
        }
        val activeRec = record ?: throw IllegalStateException("Unable to open Receiver microphone for calibration.")

        player.clearRefChunks()
        player.refRecordingEnabled = true
        player.calibrationMute = true

        val stage1Ms = 820
        val warmupMs = 140
        val totalStage1Samples = (micRate * stage1Ms) / 1000
        val warmupSamples = (micRate * warmupMs) / 1000

        // Emit soft 60ms chirp in Stage 2 right after Stage 1 completes (~420ms capture window)
        val outRate = player.currentOutputSampleRate().takeIf { it == 44100 || it == 48000 } ?: 48000
        val chirpDurMs = 60
        val chirpOutSamples = (outRate * chirpDurMs) / 1000
        val chirp16kSamples = (micRate * chirpDurMs) / 1000
        val chirpOut = buildChirp(outRate, chirpOutSamples)
        val chirp16k = buildChirp(micRate, chirp16kSamples)

        val stage2Ms = 460
        val totalSamplesTarget = totalStage1Samples + (micRate * stage2Ms) / 1000
        val micBuf = FloatArray(totalSamplesTarget)
        val readShort = ShortArray(320) // 20ms chunks @ 16kHz

        var filled = 0
        var t0Sum = 0.0
        var t0Count = 0
        var chirpQueued = false
        val chirpLatch = CountDownLatch(1)
        var chirpPredictedServerMs = Double.NaN

        while (filled < totalSamplesTarget) {
          val n = activeRec.read(readShort, 0, min(readShort.size, totalSamplesTarget - filled))
          if (n <= 0) break
          val nowServerMs = clockSync.monoMs() + clockSync.offsetMs
          for (i in 0 until n) {
            micBuf[filled + i] = readShort[i] / 32768f
          }
          filled += n
          if (filled > warmupSamples) {
            val estOriginMs = nowServerMs - (filled * 1000.0) / micRate
            t0Sum += estOriginMs
            t0Count++
          }

          if (!chirpQueued && filled >= totalStage1Samples) {
            chirpQueued = true
            player.queueCalibrationChirp(chirpOut) { predictedSpeakerMs ->
              chirpPredictedServerMs = predictedSpeakerMs
              chirpLatch.countDown()
            }
          }
        }

        player.calibrationMute = false
        player.refRecordingEnabled = false

        if (t0Count <= 0 || filled < totalStage1Samples + chirp16kSamples) {
          throw IllegalStateException("Microphone capture interrupted during calibration.")
        }
        if (!chirpLatch.await(450, TimeUnit.MILLISECONDS) || !chirpPredictedServerMs.isFinite()) {
          throw IllegalStateException("Audio output paused before calibration chirp played.")
        }

        val micOriginServerMs = t0Sum / t0Count
        val refChunks = player.snapshotRefChunks()
        if (refChunks.size < 8) {
          throw IllegalStateException("Play audio out loud on the Host phone so Mic Align can hear it.")
        }

        // Stage 1 analysis: find exact Host physical speaker arrival offset relative to Host capture timestamps
        val s1Len = totalStage1Samples - warmupSamples
        val s1Mic = FloatArray(s1Len) { idx -> micBuf[warmupSamples + idx] }
        highPassInPlace(s1Mic)
        if (rms(s1Mic) < 0.0045) {
          throw IllegalStateException("Host speaker sound too quiet. Raise Host speaker volume and hold phones nearby.")
        }

        val s1StartServerMs = micOriginServerMs + (warmupSamples * 1000.0) / micRate
        val lagStepMs = 0.25
        val minLagMs = -10.0
        val maxLagMs = 95.0
        var bestLag1Ms = 0.0
        var bestCorr1 = 0.0
        var secondCorr1 = 0.0
        val numSteps = ((maxLagMs - minLagMs) / lagStepMs).roundToInt()
        val corrCurve = DoubleArray(numSteps + 1)

        var refRmsOk = false
        for (s in 0..numSteps) {
          val lagMs = minLagMs + s * lagStepMs
          val c = correlateMicWithRef(s1Mic, s1StartServerMs, micRate, refChunks, lagMs)
          corrCurve[s] = c.corr
          if (c.refRms > 0.008) refRmsOk = true
          if (c.corr > bestCorr1) {
            bestCorr1 = c.corr
            bestLag1Ms = lagMs
          }
        }
        if (!refRmsOk) {
          throw IllegalStateException("Play music on Host while calibrating so Mic Align has an audio signal.")
        }

        // Check peak sharpness at least 12ms away
        val bestIdx1 = ((bestLag1Ms - minLagMs) / lagStepMs).roundToInt()
        val exclRadius = (12.0 / lagStepMs).roundToInt()
        for (s in 0..numSteps) {
          if (abs(s - bestIdx1) > exclRadius && corrCurve[s] > secondCorr1) {
            secondCorr1 = corrCurve[s]
          }
        }
        if (bestCorr1 < 0.24) {
          throw IllegalStateException("Could not clearly lock Host speaker echo. Hold phones closer and turn up Host volume.")
        }
        val refinedLag1Ms = refineParabolicPeak(corrCurve, bestIdx1, minLagMs, lagStepMs)

        // Stage 2 analysis: locate exact sample where our calibration chirp returned via Receiver Mic
        val s2Start = totalStage1Samples
        val s2Len = filled - s2Start
        val s2Mic = FloatArray(s2Len) { idx -> micBuf[s2Start + idx] }
        highPassInPlace(s2Mic)
        highPassInPlace(chirp16k)

        var bestPos2 = -1
        var bestCorr2 = 0.0
        val maxSearch = s2Len - chirp16kSamples
        val chirpNorm = energy(chirp16k)
        if (maxSearch > 0 && chirpNorm > 1e-9) {
          for (p in 0 until maxSearch) {
            var dot = 0.0
            var micE = 0.0
            for (k in 0 until chirp16kSamples) {
              val mv = s2Mic[p + k].toDouble()
              dot += mv * chirp16k[k]
              micE += mv * mv
            }
            val denom = sqrt(micE * chirpNorm)
            val c = if (denom > 1e-9) abs(dot) / denom else 0.0
            if (c > bestCorr2) {
              bestCorr2 = c
              bestPos2 = p
            }
          }
        }
        if (bestPos2 < 0 || bestCorr2 < 0.30) {
          throw IllegalStateException("Could not detect Receiver speaker pulse. Keep phones unmuted for 1s and retry.")
        }
        val chirpHeardServerMs = micOriginServerMs + ((s2Start + bestPos2) * 1000.0) / micRate
        val recvMeasuredBiasMs = chirpHeardServerMs - chirpPredictedServerMs

        // Differential speaker mismatch: mic HAL latency cancels out completely between Stage 1 & Stage 2!
        val currentEffOffsetMs = player.latestEffectiveOffsetMs.coerceAtLeast(player.latestHwDelayMs)
        val rawDeltaMs = refinedLag1Ms - (currentEffOffsetMs + recvMeasuredBiasMs)
        val newTrimMs = (player.deviceTrimMs + rawDeltaMs).roundToInt().coerceIn(-60, 200)
        player.deviceTrimMs = newTrimMs.toDouble()
        player.requestRealtimeAudit()

        val msg = if (newTrimMs <= -55 && rawDeltaMs < -4.0) {
          "At phone min latency (${newTrimMs}ms trim applied)"
        } else {
          "Aligned speakers (${if (newTrimMs >= 0) "+$newTrimMs" else "$newTrimMs"}ms trim)"
        }
        onResult(Result.success(AlignResult(
          trimMs = newTrimMs,
          measuredDiffMs = -rawDeltaMs,
          confidencePct = min(99, (bestCorr1 * 100.0).roundToInt()),
          message = msg,
        )))
      } catch (e: Exception) {
        onResult(Result.failure(e))
      } finally {
        player.calibrationMute = false
        player.refRecordingEnabled = false
        try { record?.stop() } catch (_: Exception) {}
        try { record?.release() } catch (_: Exception) {}
        running.set(false)
      }
    }, "WaveJamMicAlign").start()
  }

  private fun buildChirp(sampleRate: Int, numSamples: Int): FloatArray {
    val out = FloatArray(numSamples)
    val f0 = 1600.0
    val f1 = 4400.0
    val durSec = numSamples.toDouble() / sampleRate.toDouble()
    val taper = min(numSamples / 4, (sampleRate * 5) / 1000).coerceAtLeast(1)
    for (i in 0 until numSamples) {
      val t = i.toDouble() / sampleRate.toDouble()
      val phase = 2.0 * PI * (f0 * t + 0.5 * (f1 - f0) * (t * t) / durSec)
      var env = 1.0
      if (i < taper) env = 0.5 * (1.0 - cos(PI * i / taper))
      else if (i >= numSamples - taper) env = 0.5 * (1.0 - cos(PI * (numSamples - 1 - i) / taper))
      out[i] = (sin(phase) * env).toFloat()
    }
    return out
  }

  private fun highPassInPlace(arr: FloatArray) {
    var prevX = 0f
    var prevY = 0f
    for (i in arr.indices) {
      val x = arr[i]
      val y = x - prevX + 0.88f * prevY
      prevX = x
      prevY = y
      arr[i] = y
    }
  }

  private fun rms(arr: FloatArray): Double {
    if (arr.isEmpty()) return 0.0
    var s = 0.0
    for (v in arr) s += v * v
    return sqrt(s / arr.size)
  }

  private fun energy(arr: FloatArray): Double {
    var s = 0.0
    for (v in arr) s += v * v
    return s
  }

  private data class CorrEval(val corr: Double, val refRms: Double)

  private fun correlateMicWithRef(
    micHp: FloatArray,
    micStartServerMs: Double,
    micRate: Int,
    refChunks: List<WaveJamPlayerEngine.RefChunk>,
    lagMs: Double,
  ): CorrEval {
    // Evaluate every 2nd sample for fast ~3ms computation across 10k samples
    var dot = 0.0
    var micE = 0.0
    var refE = 0.0
    var matchedCount = 0
    var chunkHint = 0
    val numChunks = refChunks.size
    val msPerChunkSample = 1000.0 / 16000.0

    var prevR = 0.0
    var prevHpR = 0.0
    for (i in micHp.indices step 2) {
      val targetCaptureMs = micStartServerMs + (i * 1000.0) / micRate - lagMs
      while (chunkHint + 1 < numChunks &&
        refChunks[chunkHint].captureServerMs + refChunks[chunkHint].mono.size * msPerChunkSample < targetCaptureMs
      ) {
        chunkHint++
      }
      val ch = refChunks[chunkHint]
      val relMs = targetCaptureMs - ch.captureServerMs
      val fIdx = relMs / msPerChunkSample
      if (fIdx < 0.0 || fIdx >= ch.mono.size - 1) continue

      val i0 = floor(fIdx).toInt()
      val frac = fIdx - i0
      val rRaw = ch.mono[i0] + (ch.mono[min(ch.mono.size - 1, i0 + 1)] - ch.mono[i0]) * frac
      val rHp = rRaw - prevR + 0.82 * prevHpR
      prevR = rRaw
      prevHpR = rHp

      val m = micHp[i].toDouble()
      dot += m * rHp
      micE += m * m
      refE += rHp * rHp
      matchedCount++
    }
    if (matchedCount < 150) return CorrEval(0.0, 0.0)
    val denom = sqrt(micE * refE)
    val c = if (denom > 1e-9) abs(dot) / denom else 0.0
    return CorrEval(c, sqrt(refE / matchedCount))
  }

  private fun refineParabolicPeak(curve: DoubleArray, idx: Int, minLagMs: Double, stepMs: Double): Double {
    if (idx <= 0 || idx >= curve.lastIndex) return minLagMs + idx * stepMs
    val y0 = curve[idx - 1]
    val y1 = curve[idx]
    val y2 = curve[idx + 1]
    val denom = 2.0 * (y0 - 2.0 * y1 + y2)
    val shift = if (abs(denom) > 1e-12) ((y0 - y2) / denom).coerceIn(-0.5, 0.5) else 0.0
    return minLagMs + (idx + shift) * stepMs
  }
}
