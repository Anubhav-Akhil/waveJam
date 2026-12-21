package com.wavejammobile

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Native real-time beat detector that drives Camera2 Torch flashlight strobes and hardware
 * haptic pulses directly from Host/Receiver PCM audio streams without UI/JS bridge lag.
 */
class WaveJamPartyController(
  private val appContext: Context,
  private val onBeatUi: (intensity: Double, isDrop: Boolean, torchFired: Boolean, hapticFired: Boolean) -> Unit,
) {
  data class Capabilities(
    val hasFlash: Boolean,
    val hasHaptics: Boolean,
    val hasAmplitudeControl: Boolean,
  )

  private val workerThread = HandlerThread("WaveJamPartyThread").apply { start() }
  private val workerHandler = Handler(workerThread.looper)

  private val cameraManager: CameraManager? by lazy {
    try {
      appContext.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
    } catch (_: Exception) {
      null
    }
  }

  private val torchCameraId: String? by lazy {
    findFlashCameraId()
  }

  private val vibrator: Vibrator? by lazy {
    resolveVibrator()
  }

  @Suppress("DEPRECATION")
  private fun resolveVibrator(): Vibrator? {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val vm = appContext.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        vm?.defaultVibrator
      } else {
        appContext.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      }
    } catch (_: Exception) {
      null
    }
  }

  @Volatile private var partyEnabled: Boolean = false
  @Volatile private var torchEnabled: Boolean = true
  @Volatile private var hapticsEnabled: Boolean = true
  @Volatile private var screenGlowEnabled: Boolean = true
  @Volatile private var patternMode: String = "beat" // beat | drop | pulse
  @Volatile private var sensitivityPct: Int = 65
  @Volatile private var pulseDurationMs: Int = 65
  @Volatile private var hapticStrengthPct: Int = 80

  @Volatile private var torchIsOn: Boolean = false
  @Volatile private var released: Boolean = false

  // Beat detector state (audio thread confined with benign volatile resets)
  private var lpState: Float = 0f
  private var avgBassEma: Float = 0.015f
  private var fastBassEma: Float = 0f
  private var lastBeatAtMs: Long = 0L
  private var lastUiBeatAtMs: Long = 0L
  private var silenceFramesCount: Int = 0

  private val torchOffRunnable = Runnable {
    setTorchHw(false)
  }

  fun isEnabled(): Boolean = partyEnabled && !released

  fun getCapabilities(): Capabilities {
    val hasFlash = !torchCameraId.isNullOrEmpty()
    val vib = vibrator
    val hasVib = try { vib?.hasVibrator() == true } catch (_: Exception) { false }
    val hasAmp = if (hasVib && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try { vib?.hasAmplitudeControl() == true } catch (_: Exception) { false }
    } else {
      false
    }
    return Capabilities(hasFlash = hasFlash, hasHaptics = hasVib, hasAmplitudeControl = hasAmp)
  }

  fun configure(
    enabled: Boolean,
    torch: Boolean,
    haptics: Boolean,
    screenGlow: Boolean,
    pattern: String,
    sensitivity: Int,
    pulseMs: Int,
    hapticStrength: Int,
  ) {
    val wasTorchActive = partyEnabled && torchEnabled
    partyEnabled = enabled
    torchEnabled = torch
    hapticsEnabled = haptics
    screenGlowEnabled = screenGlow
    patternMode = when (pattern) {
      "drop", "pulse" -> pattern
      else -> "beat"
    }
    sensitivityPct = sensitivity.coerceIn(20, 100)
    pulseDurationMs = pulseMs.coerceIn(35, 130)
    hapticStrengthPct = hapticStrength.coerceIn(25, 100)

    if (!enabled || !torch) {
      if (wasTorchActive || torchIsOn) {
        silence()
      }
    }
    if (!enabled) {
      lpState = 0f
      avgBassEma = 0.015f
      fastBassEma = 0f
    }
  }

  fun processPcm16(left: ShortArray, frameCount: Int, sampleRate: Int, muted: Boolean) {
    if (!partyEnabled || released) return
    if (muted || frameCount <= 0 || left.isEmpty()) {
      handleSilenceBlock()
      return
    }
    val n = min(frameCount, left.size)
    // 1st-order IIR low-pass around ~150 Hz for kick / sub-bass envelope
    val alpha = if (sampleRate <= 24000) 0.042f else 0.022f
    var lp = lpState
    var bassSumSq = 0.0
    var totalSumSq = 0.0
    var peak = 0f

    for (i in 0 until n) {
      val s = left[i] / 32768f
      val absS = abs(s)
      if (absS > peak) peak = absS
      lp += alpha * (s - lp)
      bassSumSq += (lp * lp).toDouble()
      totalSumSq += (s * s).toDouble()
    }
    lpState = lp

    val bassRms = sqrt(bassSumSq / n).toFloat()
    val totalRms = sqrt(totalSumSq / n).toFloat()
    evaluateBeat(bassRms, totalRms, peak)
  }

  fun processFloat(left: FloatArray, frameCount: Int, sampleRate: Int, muted: Boolean) {
    if (!partyEnabled || released) return
    if (muted || frameCount <= 0 || left.isEmpty()) {
      handleSilenceBlock()
      return
    }
    val n = min(frameCount, left.size)
    val alpha = if (sampleRate <= 24000) 0.042f else 0.022f
    var lp = lpState
    var bassSumSq = 0.0
    var totalSumSq = 0.0
    var peak = 0f

    for (i in 0 until n) {
      val s = left[i]
      val absS = abs(s)
      if (absS > peak) peak = absS
      lp += alpha * (s - lp)
      bassSumSq += (lp * lp).toDouble()
      totalSumSq += (s * s).toDouble()
    }
    lpState = lp

    val bassRms = sqrt(bassSumSq / n).toFloat()
    val totalRms = sqrt(totalSumSq / n).toFloat()
    evaluateBeat(bassRms, totalRms, peak)
  }

  fun silence() {
    workerHandler.removeCallbacks(torchOffRunnable)
    workerHandler.post { setTorchHw(false) }
    try {
      vibrator?.cancel()
    } catch (_: Exception) {
    }
  }

  fun release() {
    released = true
    partyEnabled = false
    workerHandler.removeCallbacksAndMessages(null)
    try {
      setTorchHw(false)
    } catch (_: Exception) {
    }
    try {
      vibrator?.cancel()
    } catch (_: Exception) {
    }
    try {
      workerThread.quitSafely()
    } catch (_: Exception) {
    }
  }

  private fun handleSilenceBlock() {
    silenceFramesCount++
    if (silenceFramesCount > 6 && torchIsOn) {
      silence()
    }
  }

  private fun evaluateBeat(bassRms: Float, totalRms: Float, peak: Float) {
    // Combine kick bass with transient broadband energy for vocals/snares when bass is light
    val hybridEnergy = bassRms * 1.45f + totalRms * 0.45f
    if (peak < 0.008f || hybridEnergy < 0.006f) {
      handleSilenceBlock()
      return
    }
    silenceFramesCount = 0

    // Adaptive baseline
    val avgCoeff = if (hybridEnergy > avgBassEma) 0.08f else 0.055f
    avgBassEma = (avgBassEma * (1f - avgCoeff) + hybridEnergy * avgCoeff).coerceAtLeast(0.012f)
    fastBassEma = fastBassEma * 0.4f + hybridEnergy * 0.6f

    // Sensitivity 20..100 maps threshold multiplier from 1.65 (strict) down to 1.16 (sensitive)
    val sensNorm = (sensitivityPct - 20) / 80f
    val ratioThreshold = when (patternMode) {
      "drop" -> 1.72f - sensNorm * 0.36f
      "pulse" -> 1.38f - sensNorm * 0.24f
      else -> 1.56f - sensNorm * 0.38f
    }
    val energyFloor = when (patternMode) {
      "drop" -> 0.055f - sensNorm * 0.025f
      "pulse" -> 0.022f - sensNorm * 0.012f
      else -> 0.032f - sensNorm * 0.016f
    }

    val now = System.currentTimeMillis()
    val elapsed = now - lastBeatAtMs
    val minCooldown = when (patternMode) {
      "drop" -> (pulseDurationMs + 95).coerceAtLeast(155)
      "pulse" -> (pulseDurationMs + 135).coerceAtLeast(210)
      else -> (pulseDurationMs + 70).coerceAtLeast(130)
    }
    if (elapsed < minCooldown) return

    val onsetBeat = fastBassEma > avgBassEma * ratioThreshold && hybridEnergy > energyFloor
    val steadyPulseBeat =
      patternMode == "pulse" && elapsed >= 380L && hybridEnergy > avgBassEma * 0.92f && hybridEnergy > energyFloor
    if (!onsetBeat && !steadyPulseBeat) return

    lastBeatAtMs = now
    val rawRatio = (hybridEnergy / avgBassEma.coerceAtLeast(0.01f)).coerceIn(1.0f, 3.0f)
    val intensity = ((rawRatio - 1.0f) / 1.4f + peak * 0.35f).coerceIn(0.25f, 1.0f)
    val isDrop = rawRatio >= 1.75f || peak >= 0.72f

    fireBeatOutputs(intensity, isDrop, now)
  }

  private fun fireBeatOutputs(intensity: Float, isDrop: Boolean, nowMs: Long) {
    val doTorch = partyEnabled && torchEnabled && !torchCameraId.isNullOrEmpty()
    val doHaptic = partyEnabled && hapticsEnabled

    if (doTorch) {
      val durMs = if (patternMode == "drop" && isDrop) {
        (pulseDurationMs * 1.25f).toLong().coerceIn(45L, 160L)
      } else {
        pulseDurationMs.toLong()
      }
      workerHandler.removeCallbacks(torchOffRunnable)
      workerHandler.post {
        setTorchHw(true)
      }
      workerHandler.postDelayed(torchOffRunnable, durMs)
    }

    if (doHaptic) {
      triggerHaptic(intensity, isDrop)
    }

    if (screenGlowEnabled && nowMs - lastUiBeatAtMs >= 85L) {
      lastUiBeatAtMs = nowMs
      onBeatUi(intensity.toDouble(), isDrop, doTorch, doHaptic)
    }
  }

  @Suppress("DEPRECATION")
  private fun triggerHaptic(intensity: Float, isDrop: Boolean) {
    val vib = vibrator ?: return
    workerHandler.post {
      try {
        if (!vib.hasVibrator()) return@post
        val strNorm = hapticStrengthPct / 100f
        val scaledDur = (16f + (22f * strNorm) + if (isDrop) 12f else 0f).toLong().coerceIn(14L, 58L)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          val amp = (65f + 190f * (strNorm * (0.65f + 0.35f * intensity))).toInt().coerceIn(40, 255)
          vib.vibrate(VibrationEffect.createOneShot(scaledDur, amp))
        } else {
          vib.vibrate(scaledDur)
        }
      } catch (_: Exception) {
      }
    }
  }

  private fun findFlashCameraId(): String? {
    val cm = cameraManager ?: return null
    return try {
      var fallbackId: String? = null
      for (id in cm.cameraIdList) {
        val chars = cm.getCameraCharacteristics(id)
        val hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
        if (!hasFlash) continue
        val facing = chars.get(CameraCharacteristics.LENS_FACING)
        if (facing == CameraCharacteristics.LENS_FACING_BACK) return id
        if (fallbackId == null) fallbackId = id
      }
      fallbackId
    } catch (_: Exception) {
      null
    }
  }

  private fun setTorchHw(on: Boolean) {
    val camId = torchCameraId ?: return
    val cm = cameraManager ?: return
    if (on == torchIsOn) return
    try {
      cm.setTorchMode(camId, on)
      torchIsOn = on
    } catch (_: Exception) {
      torchIsOn = false
    }
  }
}
