package com.wavejammobile

import android.content.Context
import android.media.AudioFormat
import android.media.AudioManager
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/**
 * Hardware-accelerated offline audio file decoder (MP3, M4A, AAC, WAV, FLAC, OGG)
 * using MediaExtractor + MediaCodec. Converts decoded audio into exact 48kHz stereo
 * 20ms JAM1 packets synchronized to the active room clock so every device plays in lockstep.
 */
class WaveJamFilePlayer(
  private val appContext: Context,
  private val uri: Uri,
  private val title: String,
  private val generationInit: Int,
  private val runningFlag: AtomicBoolean,
  private val onStarted: (durationSec: Double) -> Unit,
  private val onChunk: (stereoInterleaved: ShortArray, frames: Int, captureServerMs: Double, generationReset: Boolean, isSilent: Boolean, emitLevels: Boolean) -> Unit,
  private val onProgress: (posSec: Double, durationSec: Double, playing: Boolean, ended: Boolean) -> Unit,
  private val onError: (message: String) -> Unit,
) {
  val paused = AtomicBoolean(false)
  private val pendingSeekUs = AtomicReference<Long?>(null)

  fun setPaused(pause: Boolean) {
    paused.set(pause)
  }

  fun seekToSeconds(sec: Double) {
    val us = (sec * 1_000_000.0).toLong().coerceAtLeast(0L)
    pendingSeekUs.set(us)
  }

  fun runBlocking() {
    val extractor = MediaExtractor()
    var codec: MediaCodec? = null
    try {
      extractor.setDataSource(appContext, uri, null)
      var trackIdx = -1
      var trackFormat: MediaFormat? = null
      var mime = ""
      for (i in 0 until extractor.trackCount) {
        val fmt = extractor.getTrackFormat(i)
        val m = fmt.getString(MediaFormat.KEY_MIME) ?: ""
        if (m.startsWith("audio/")) {
          trackIdx = i
          trackFormat = fmt
          mime = m
          break
        }
      }
      if (trackIdx < 0 || trackFormat == null) {
        onError("Selected file contains no supported audio track.")
        return
      }
      extractor.selectTrack(trackIdx)

      val durationUs = if (trackFormat.containsKey(MediaFormat.KEY_DURATION)) {
        trackFormat.getLong(MediaFormat.KEY_DURATION)
      } else 0L
      val durationSec = if (durationUs > 0L) durationUs / 1_000_000.0 else 0.0

      var srcRate = if (trackFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
        trackFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE).coerceIn(8000, 192000)
      } else 44100
      var srcChannels = if (trackFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
        trackFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceIn(1, 8)
      } else 2
      var pcmEncoding = AudioFormat.ENCODING_PCM_16BIT

      codec = MediaCodec.createDecoderByType(mime)
      codec.configure(trackFormat, null, null, 0)
      codec.start()

      onStarted(durationSec)

      val targetRate = 48000
      val chunkFrames = 480 // 10ms @ 48kHz for snappy offline Hotspot sync & immediate Host/Receiver alignment
      val chunkDurMs = 10.0
      val chunkDurNs = 10_000_000L
      val outInterleaved = ShortArray(chunkFrames * 2)
      var fillFrames = 0

      var prevL = 0f
      var prevR = 0f
      var resampleCarry = 0.0

      val bufInfo = MediaCodec.BufferInfo()
      var inputDone = false
      var outputDone = false
      var currentPosUs = 0L

      var startMonoNs = System.nanoTime()
      var emittedChunks = 0L
      var originServerMs: Double? = null
      var lastProgressWall = 0L
      var lastLevelsWall = 0L
      val am = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      var wasInCallMode = false
      var callSettledSinceMonoMs = 0L
      var prevChunkLoopMonoMs = 0L

      fun paceAndSendChunk(silentChunk: Boolean) {
        val targetNs = startMonoNs + emittedChunks * chunkDurNs
        val nowNs = System.nanoTime()
        var needsObstacleReset = false
        val waitNs = targetNs - nowNs
        if (waitNs > 1_500_000L) {
          val waitMs = waitNs / 1_000_000L
          val remNs = (waitNs % 1_000_000L).toInt()
          try {
            Thread.sleep(waitMs, remNs)
          } catch (_: InterruptedException) {
            runningFlag.set(false)
            return
          }
        } else if (waitNs < -120_000_000L) {
          // Re-align wall pacing cleanly if CPU stalled >120ms so chunks never flood burst
          startMonoNs = System.nanoTime() - emittedChunks * chunkDurNs
          originServerMs = null
          needsObstacleReset = true
        }
        val afterSleepMonoMs = System.nanoTime() / 1_000_000L
        if (prevChunkLoopMonoMs > 0L && (afterSleepMonoMs - prevChunkLoopMonoMs) > 450L) {
          startMonoNs = System.nanoTime() - emittedChunks * chunkDurNs
          originServerMs = null
          needsObstacleReset = true
        }
        prevChunkLoopMonoMs = afterSleepMonoMs
        val curMode = try { am?.mode ?: AudioManager.MODE_NORMAL } catch (_: Exception) { AudioManager.MODE_NORMAL }
        val inCallNow = curMode == AudioManager.MODE_RINGTONE ||
          curMode == AudioManager.MODE_IN_CALL ||
          curMode == AudioManager.MODE_IN_COMMUNICATION ||
          (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && curMode == AudioManager.MODE_COMMUNICATION_REDIRECT)
        if (inCallNow) {
          wasInCallMode = true
          callSettledSinceMonoMs = 0L
        } else if (wasInCallMode) {
          if (callSettledSinceMonoMs == 0L) {
            callSettledSinceMonoMs = afterSleepMonoMs
          } else if (afterSleepMonoMs - callSettledSinceMonoMs >= 180L) {
            wasInCallMode = false
            callSettledSinceMonoMs = 0L
            startMonoNs = System.nanoTime() - emittedChunks * chunkDurNs
            originServerMs = null
            needsObstacleReset = true
          }
        }

        val c = WaveJamCoordinator.shared
        val clockNowMs = (System.nanoTime() / 1_000_000.0) + (c?.clockSync?.offsetMs ?: 0.0)
        val curOrigin = originServerMs ?: (clockNowMs - emittedChunks * chunkDurMs).also { originServerMs = it }
        val expectedCaptureMs = curOrigin + emittedChunks * chunkDurMs
        val driftMs = clockNowMs - expectedCaptureMs
        val isOnlineMode = c?.isOnlineMode == true
        val fileResetThresh = if (isOnlineMode) 420.0 else 90.0
        val filePllGain = if (isOnlineMode) 0.005 else 0.02
        val adjOrigin = if (kotlin.math.abs(driftMs) > fileResetThresh) {
          clockNowMs - emittedChunks * chunkDurMs
        } else {
          curOrigin + driftMs * filePllGain
        }
        originServerMs = adjOrigin
        val captureServerMs = adjOrigin + emittedChunks * chunkDurMs
        val nowWall = System.currentTimeMillis()
        val emitLvl = nowWall - lastLevelsWall >= 45L
        if (emitLvl) lastLevelsWall = nowWall

        onChunk(
          outInterleaved,
          chunkFrames,
          captureServerMs,
          needsObstacleReset,
          silentChunk || inCallNow || (c?.captureMuted == true),
          emitLvl
        )
        emittedChunks++

        if (nowWall - lastProgressWall >= 250L) {
          lastProgressWall = nowWall
          val posSec = min(if (durationSec > 0) durationSec else 86400.0, currentPosUs / 1_000_000.0)
          onProgress(posSec, durationSec, !paused.get(), false)
        }
      }

      while (runningFlag.get() && !outputDone) {
        // Apply pending seek immediately
        val seekTarget = pendingSeekUs.getAndSet(null)
        if (seekTarget != null) {
          extractor.seekTo(seekTarget, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
          codec.flush()
          inputDone = false
          outputDone = false
          fillFrames = 0
          resampleCarry = 0.0
          startMonoNs = System.nanoTime() - emittedChunks * chunkDurNs
          originServerMs = null
          prevChunkLoopMonoMs = 0L
          WaveJamCoordinator.shared?.onHostObstacleRecovered(reopenStream = false)
          currentPosUs = extractor.sampleTime.coerceAtLeast(seekTarget)
          onProgress(currentPosUs / 1_000_000.0, durationSec, !paused.get(), false)
        }

        // Hold cleanly while paused without advancing track position, keeping clock & links live
        if (paused.get()) {
          outInterleaved.fill(0)
          paceAndSendChunk(silentChunk = true)
          continue
        }

        if (!inputDone) {
          val inIdx = codec.dequeueInputBuffer(8_000L)
          if (inIdx >= 0) {
            val inBuf = codec.getInputBuffer(inIdx)
            if (inBuf != null) {
              val sampleSize = extractor.readSampleData(inBuf, 0)
              if (sampleSize < 0) {
                codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                inputDone = true
              } else {
                val ptsUs = extractor.sampleTime.coerceAtLeast(0L)
                codec.queueInputBuffer(inIdx, 0, sampleSize, ptsUs, 0)
                extractor.advance()
              }
            }
          }
        }

        val outIdx = codec.dequeueOutputBuffer(bufInfo, 8_000L)
        if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          val outFmt = codec.outputFormat
          if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
            srcRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE).coerceIn(8000, 192000)
          }
          if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
            srcChannels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceIn(1, 8)
          }
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && outFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
            pcmEncoding = outFmt.getInteger(MediaFormat.KEY_PCM_ENCODING)
          }
          continue
        } else if (outIdx >= 0) {
          val isConfig = (bufInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
          if (!isConfig && bufInfo.size > 0) {
            currentPosUs = bufInfo.presentationTimeUs.coerceAtLeast(currentPosUs)
            val outBuf = codec.getOutputBuffer(outIdx)
            if (outBuf != null) {
              outBuf.position(bufInfo.offset)
              outBuf.limit(bufInfo.offset + bufInfo.size)
              outBuf.order(ByteOrder.LITTLE_ENDIAN)

              val isFloat = pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT
              val bytesPerSample = if (isFloat) 4 else 2
              val totalSrcSamples = bufInfo.size / bytesPerSample
              val srcFrames = totalSrcSamples / srcChannels

              if (srcFrames > 0) {
                val srcL = FloatArray(srcFrames)
                val srcR = FloatArray(srcFrames)
                if (isFloat) {
                  val fb = outBuf.asFloatBuffer()
                  for (i in 0 until srcFrames) {
                    val l = fb.get(i * srcChannels).coerceIn(-1f, 1f)
                    val r = if (srcChannels > 1) fb.get(i * srcChannels + 1).coerceIn(-1f, 1f) else l
                    srcL[i] = l
                    srcR[i] = r
                  }
                } else {
                  val sb = outBuf.asShortBuffer()
                  for (i in 0 until srcFrames) {
                    val l = sb.get(i * srcChannels) / 32768f
                    val r = if (srcChannels > 1) sb.get(i * srcChannels + 1) / 32768f else l
                    srcL[i] = l
                    srcR[i] = r
                  }
                }

                // Linearly resample decoded frames to exact 48000 Hz stereo chunks
                val step = srcRate.toDouble() / targetRate.toDouble()
                var pos = resampleCarry
                while (pos < srcFrames && runningFlag.get()) {
                  if (pendingSeekUs.get() != null) break
                  val i0 = floor(pos).toInt()
                  val frac = (pos - i0).toFloat()
                  val l0 = if (i0 < 0) prevL else srcL[min(i0, srcFrames - 1)]
                  val r0 = if (i0 < 0) prevR else srcR[min(i0, srcFrames - 1)]
                  val i1 = i0 + 1
                  val l1 = if (i1 < 0) prevL else if (i1 >= srcFrames) srcL[srcFrames - 1] else srcL[i1]
                  val r1 = if (i1 < 0) prevR else if (i1 >= srcFrames) srcR[srcFrames - 1] else srcR[i1]

                  val sL = ((l0 + (l1 - l0) * frac) * 32767f).toInt().coerceIn(-32768, 32767).toShort()
                  val sR = ((r0 + (r1 - r0) * frac) * 32767f).toInt().coerceIn(-32768, 32767).toShort()

                  outInterleaved[fillFrames * 2] = sL
                  outInterleaved[fillFrames * 2 + 1] = sR
                  fillFrames++
                  pos += step

                  if (fillFrames == chunkFrames) {
                    paceAndSendChunk(silentChunk = false)
                    fillFrames = 0
                  }
                }
                resampleCarry = pos - srcFrames
                prevL = srcL[srcFrames - 1]
                prevR = srcR[srcFrames - 1]
              }
            }
          }
          codec.releaseOutputBuffer(outIdx, false)
          if ((bufInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
            outputDone = true
          }
        }
      }

      if (outputDone && runningFlag.get()) {
        if (fillFrames > 0) {
          for (i in fillFrames until chunkFrames) {
            outInterleaved[i * 2] = 0
            outInterleaved[i * 2 + 1] = 0
          }
          paceAndSendChunk(silentChunk = false)
        }
        onProgress(durationSec, durationSec, false, true)
      }
    } catch (e: Exception) {
      if (runningFlag.get()) {
        onError(e.localizedMessage ?: "Failed to decode offline song.")
      }
    } finally {
      try { codec?.stop() } catch (_: Exception) {}
      try { codec?.release() } catch (_: Exception) {}
      try { extractor.release() } catch (_: Exception) {}
    }
  }
}
