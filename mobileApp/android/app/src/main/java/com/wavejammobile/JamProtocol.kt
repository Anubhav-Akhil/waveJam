package com.wavejammobile

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Binary JAM1 protocol & IMA-ADPCM codec — wire-compatible with public/js/dsp-core.js.
 */
object JamProtocol {
  const val MAGIC_JAM1: Int = 0x4a414d31
  const val HEADER_BYTES: Int = 28
  const val CODEC_PCM16: Int = 1
  const val CODEC_ADPCM: Int = 2
  const val CODEC_OPUS: Int = 3

  data class StreamProfile(
    val id: String,
    val codecId: Int,
    val downsampleFactor: Int,
    val channels: Int,
    val kbps: Int,
    val label: String,
    val bitrateBps: Int = 0,
  )

  val STREAM_PROFILES: Map<String, StreamProfile> = mapOf(
    "opus-hd" to StreamProfile("opus-hd", CODEC_OPUS, 1, 2, 192, "Opus Studio 192k", 192000),
    "opus" to StreamProfile("opus", CODEC_OPUS, 1, 2, 128, "Opus Music 128k", 128000),
    "opus-eco" to StreamProfile("opus-eco", CODEC_OPUS, 1, 2, 64, "Opus Saver 64k", 64000),
    "pcm16" to StreamProfile("pcm16", CODEC_PCM16, 1, 2, 1536, "Hi-Fi PCM 1.5M"),
    "adpcm" to StreamProfile("adpcm", CODEC_ADPCM, 1, 2, 398, "ADPCM 398k"),
    "adpcm-eco" to StreamProfile("adpcm-eco", CODEC_ADPCM, 2, 2, 206, "Eco Stereo 206k"),
    "adpcm-low" to StreamProfile("adpcm-low", CODEC_ADPCM, 2, 1, 109, "Low-Data Mono 109k"),
    "adpcm-ultra" to StreamProfile("adpcm-ultra", CODEC_ADPCM, 3, 1, 77, "Ultra-Slow 77k"),
  )

  val ADAPTIVE_LADDER = listOf("adpcm", "adpcm-eco", "adpcm-low", "adpcm-ultra")
  val OPUS_ADAPTIVE_LADDER = listOf("opus-hd", "opus", "opus-eco", "adpcm-low", "adpcm-ultra")

  fun buildOpusHead(sampleRate: Int = 48000, channels: Int = 2, preSkipSamples: Int = 0): ByteArray {
    val out = ByteArray(19)
    val buf = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
    out[0] = 0x4f; out[1] = 0x70; out[2] = 0x75; out[3] = 0x73
    out[4] = 0x48; out[5] = 0x65; out[6] = 0x61; out[7] = 0x64
    out[8] = 1
    out[9] = (if (channels == 1) 1 else 2).toByte()
    buf.putShort(10, preSkipSamples.coerceAtLeast(0).toShort())
    buf.putInt(12, sampleRate.coerceAtLeast(8000))
    buf.putShort(16, 0.toShort())
    out[18] = 0
    return out
  }

  fun parseOpusHeadPreSkip(csd0: ByteArray?): Int {
    if (csd0 == null || csd0.size < 19) return 0
    if (
      csd0[0].toInt() != 0x4f || csd0[1].toInt() != 0x70 || csd0[2].toInt() != 0x75 || csd0[3].toInt() != 0x73 ||
      csd0[4].toInt() != 0x48 || csd0[5].toInt() != 0x65 || csd0[6].toInt() != 0x61 || csd0[7].toInt() != 0x64
    ) {
      return 0
    }
    val buf = ByteBuffer.wrap(csd0).order(ByteOrder.LITTLE_ENDIAN)
    return buf.getShort(10).toInt() and 0xffff
  }

  fun wrapRawPayloadPacket(
    codecId: Int,
    channels: Int,
    generation: Int,
    seq: Long,
    sampleRate: Int,
    frameCount: Int,
    captureServerTimeMs: Double,
    payload: ByteArray,
    payloadOffset: Int = 0,
    payloadLen: Int = payload.size - payloadOffset,
  ): ByteArray {
    val safeLen = payloadLen.coerceAtLeast(0)
    val out = ByteArray(HEADER_BYTES + safeLen)
    val buf = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
    buf.putInt(0, MAGIC_JAM1)
    out[4] = codecId.toByte()
    out[5] = (if (channels == 1) 1 else 2).toByte()
    buf.putShort(6, (generation and 0xffff).toShort())
    buf.putInt(8, (seq and 0xffffffffL).toInt())
    buf.putInt(12, sampleRate)
    buf.putInt(16, frameCount)
    buf.putDouble(20, captureServerTimeMs)
    if (safeLen > 0) {
      System.arraycopy(payload, payloadOffset, out, HEADER_BYTES, safeLen)
    }
    return out
  }

  data class PacketHeader(
    val codec: Int,
    val channels: Int,
    val generation: Int,
    val seq: Long,
    val sampleRate: Int,
    val frameCount: Int,
    val captureServerTimeMs: Double,
    val payloadOffset: Int,
    val payloadLength: Int,
  )

  fun parseHeader(bytes: ByteArray): PacketHeader? {
    if (bytes.size <= HEADER_BYTES) return null
    val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    if (buf.getInt(0) != MAGIC_JAM1) return null
    val codec = bytes[4].toInt() and 0xff
    val channels = if ((bytes[5].toInt() and 0xff) == 1) 1 else 2
    val generation = buf.getShort(6).toInt() and 0xffff
    val seq = buf.getInt(8).toLong() and 0xffffffffL
    val sampleRate = buf.getInt(12)
    val frameCount = buf.getInt(16)
    val captureServerTimeMs = buf.getDouble(20)
    if (sampleRate <= 0 || frameCount <= 0 || frameCount > 65536) return null
    return PacketHeader(
      codec = codec,
      channels = channels,
      generation = generation,
      seq = seq,
      sampleRate = sampleRate,
      frameCount = frameCount,
      captureServerTimeMs = captureServerTimeMs,
      payloadOffset = HEADER_BYTES,
      payloadLength = bytes.size - HEADER_BYTES,
    )
  }

  fun getProfile(id: String?): StreamProfile =
    STREAM_PROFILES[id] ?: STREAM_PROFILES.getValue("adpcm")

  private val IMA_STEP_TABLE = intArrayOf(
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
    19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
    130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
    337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
    876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
    2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
    5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
    15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
  )

  private val IMA_INDEX_TABLE = intArrayOf(
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8
  )

  private fun clampInt16(v: Int): Int = when {
    v > 32767 -> 32767
    v < -32768 -> -32768
    else -> v
  }

  private fun clampStepIndex(idx: Int): Int = when {
    idx < 0 -> 0
    idx > 88 -> 88
    else -> idx
  }

  data class ResampledPlanar(
    val left: ShortArray,
    val right: ShortArray,
    val sampleRate: Int,
    val channels: Int,
    val frameCount: Int,
  )

  /**
   * Converts interleaved PCM16 stereo frames with optional gain, downsampling FIR, and mono mixdown.
   */
  fun preparePlanarFromInterleaved(
    interleaved: ShortArray,
    srcFrames: Int,
    srcSampleRate: Int,
    factor: Int,
    targetChannels: Int,
    gain: Float,
    muted: Boolean,
  ): ResampledPlanar {
    val chCount = if (targetChannels == 1) 1 else 2
    val f = max(1, factor)
    val inL = FloatArray(srcFrames)
    val inR = FloatArray(srcFrames)

    if (muted) {
      // Emit true silence when host broadcast is muted
      val outLen = max(1, srcFrames / f)
      val zL = ShortArray(outLen)
      val zR = if (chCount == 2) ShortArray(outLen) else zL
      return ResampledPlanar(zL, zR, max(8000, (srcSampleRate.toDouble() / f).roundToInt()), chCount, outLen)
    }

    for (i in 0 until srcFrames) {
      val base = i * 2
      var l = (interleaved[base] / 32768f) * gain
      var r = (interleaved[base + 1] / 32768f) * gain
      // Soft knee limiter to match WebCapture dynamics
      l = softClip(l)
      r = softClip(r)
      inL[i] = l
      inR[i] = r
    }

    val outLen = max(1, srcFrames / f)
    val outRate = max(8000, (srcSampleRate.toDouble() / f).roundToInt())
    val outL = ShortArray(outLen)
    val outR = if (chCount == 2) ShortArray(outLen) else outL

    if (f == 1 && chCount == 2) {
      for (i in 0 until outLen) {
        outL[i] = floatToShort(inL[i])
        outR[i] = floatToShort(inR[i])
      }
      return ResampledPlanar(outL, outR, srcSampleRate, 2, outLen)
    }

    if (f == 1) {
      for (i in 0 until outLen) {
        outL[i] = floatToShort(0.5f * (inL[i] + inR[i]))
      }
      return ResampledPlanar(outL, outL, outRate, 1, outLen)
    }

    fun at(arr: FloatArray, idx: Int): Float =
      arr[min(srcFrames - 1, max(0, idx))]

    for (i in 0 until outLen) {
      val c = i * f
      val l: Float
      val r: Float
      if (f == 2) {
        l = 0.25f * at(inL, c - 1) + 0.5f * at(inL, c) + 0.25f * at(inL, c + 1)
        r = 0.25f * at(inR, c - 1) + 0.5f * at(inR, c) + 0.25f * at(inR, c + 1)
      } else {
        l = 0.1f * at(inL, c - 2) + 0.25f * at(inL, c - 1) + 0.3f * at(inL, c) + 0.25f * at(inL, c + 1) + 0.1f * at(inL, c + 2)
        r = 0.1f * at(inR, c - 2) + 0.25f * at(inR, c - 1) + 0.3f * at(inR, c) + 0.25f * at(inR, c + 1) + 0.1f * at(inR, c + 2)
      }
      if (chCount == 1) {
        outL[i] = floatToShort(0.5f * (l + r))
      } else {
        outL[i] = floatToShort(l)
        outR[i] = floatToShort(r)
      }
    }

    return ResampledPlanar(outL, outR, outRate, chCount, outLen)
  }

  private fun softClip(v: Float): Float {
    val a = kotlin.math.abs(v)
    return if (a <= 0.92f) v else kotlin.math.sign(v) * (0.92f + 0.08f * kotlin.math.tanh((a - 0.92f) * 6f))
  }

  private fun floatToShort(v: Float): Short {
    val c = max(-1f, min(1f, v))
    return (if (c < 0f) (c * 32768f).roundToInt() else (c * 32767f).roundToInt()).coerceIn(-32768, 32767).toShort()
  }

  fun encodePacket(
    codecId: Int,
    channels: Int,
    generation: Int,
    seq: Long,
    sampleRate: Int,
    captureServerTimeMs: Double,
    left: ShortArray,
    right: ShortArray,
    adpcmState: IntArray,
  ): ByteArray {
    val frameCount = left.size
    val chCount = if (channels == 1) 1 else 2

    val payloadBytes = if (codecId == CODEC_ADPCM) {
      val nibbleBytesPerCh = ceil(max(0, frameCount - 1) / 2.0).toInt()
      chCount * (4 + nibbleBytesPerCh)
    } else {
      frameCount * chCount * 2
    }

    val out = ByteArray(HEADER_BYTES + payloadBytes)
    val buf = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)

    buf.putInt(0, MAGIC_JAM1)
    out[4] = codecId.toByte()
    out[5] = chCount.toByte()
    buf.putShort(6, (generation and 0xffff).toShort())
    buf.putInt(8, (seq and 0xffffffffL).toInt())
    buf.putInt(12, sampleRate)
    buf.putInt(16, frameCount)
    buf.putDouble(20, captureServerTimeMs)

    if (codecId == CODEC_ADPCM) {
      var offset = HEADER_BYTES
      val nibbleBytesPerCh = ceil(max(0, frameCount - 1) / 2.0).toInt()

      for (ch in 0 until chCount) {
        val src = if (ch == 0) left else right
        var predictor = if (frameCount > 0) src[0].toInt() else 0
        var stepIndex = clampStepIndex(adpcmState[ch])

        buf.putShort(offset, predictor.toShort())
        out[offset + 2] = stepIndex.toByte()
        out[offset + 3] = 0
        offset += 4

        var outByte = 0
        for (i in 1 until frameCount) {
          val sample = src[i].toInt()
          var diff = sample - predictor
          var sign = 0
          if (diff < 0) {
            sign = 8
            diff = -diff
          }

          val step = IMA_STEP_TABLE[stepIndex]
          var nibble = 0
          var vpdiff = step shr 3

          if (diff >= step) {
            nibble = nibble or 4
            diff -= step
            vpdiff += step
          }
          if (diff >= (step shr 1)) {
            nibble = nibble or 2
            diff -= (step shr 1)
            vpdiff += (step shr 1)
          }
          if (diff >= (step shr 2)) {
            nibble = nibble or 1
            vpdiff += (step shr 2)
          }

          predictor = clampInt16(if (sign != 0) predictor - vpdiff else predictor + vpdiff)
          nibble = nibble or sign
          stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble])

          if ((i and 1) == 1) {
            outByte = nibble and 0x0f
          } else {
            out[offset++] = (outByte or ((nibble and 0x0f) shl 4)).toByte()
          }
        }

        if (frameCount > 1 && ((frameCount - 1) and 1) == 1) {
          out[offset++] = outByte.toByte()
        }
        if (frameCount <= 1) {
          offset += nibbleBytesPerCh
        }
        adpcmState[ch] = stepIndex
      }
    } else {
      var bytePos = HEADER_BYTES
      if (chCount == 2) {
        for (i in 0 until frameCount) {
          buf.putShort(bytePos, left[i])
          buf.putShort(bytePos + 2, right[i])
          bytePos += 4
        }
      } else {
        for (i in 0 until frameCount) {
          buf.putShort(bytePos, left[i])
          bytePos += 2
        }
      }
    }

    return out
  }

  data class DecodedPacket(
    val codec: Int,
    val channels: Int,
    val generation: Int,
    val seq: Long,
    val sampleRate: Int,
    val frameCount: Int,
    val captureServerTimeMs: Double,
    val left: FloatArray,
    val right: FloatArray,
  )

  fun decodePacket(bytes: ByteArray): DecodedPacket? {
    if (bytes.size < HEADER_BYTES) return null
    val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    if (buf.getInt(0) != MAGIC_JAM1) return null

    val codec = bytes[4].toInt() and 0xff
    val channels = if ((bytes[5].toInt() and 0xff) == 1) 1 else 2
    val generation = buf.getShort(6).toInt() and 0xffff
    val seq = buf.getInt(8).toLong() and 0xffffffffL
    val sampleRate = buf.getInt(12)
    val frameCount = buf.getInt(16)
    val captureServerTimeMs = buf.getDouble(20)

    if (sampleRate <= 0 || frameCount <= 0 || frameCount > 65536) return null

    val left = FloatArray(frameCount)
    val right = if (channels == 2) FloatArray(frameCount) else left

    if (codec == CODEC_PCM16) {
      val expected = HEADER_BYTES + frameCount * channels * 2
      if (bytes.size < expected) return null
      var pos = HEADER_BYTES
      if (channels == 2) {
        for (i in 0 until frameCount) {
          left[i] = buf.getShort(pos) / 32768f
          right[i] = buf.getShort(pos + 2) / 32768f
          pos += 4
        }
      } else {
        for (i in 0 until frameCount) {
          left[i] = buf.getShort(pos) / 32768f
          pos += 2
        }
      }
    } else if (codec == CODEC_ADPCM) {
      val nibbleBytesPerCh = ceil(max(0, frameCount - 1) / 2.0).toInt()
      val expected = HEADER_BYTES + channels * (4 + nibbleBytesPerCh)
      if (bytes.size < expected) return null

      var offset = HEADER_BYTES
      for (ch in 0 until channels) {
        val out = if (ch == 0) left else right
        var predictor = buf.getShort(offset).toInt()
        var stepIndex = clampStepIndex(bytes[offset + 2].toInt() and 0xff)
        out[0] = predictor / 32768f
        offset += 4

        for (i in 1 until frameCount) {
          val byteVal = bytes[offset + ((i - 1) shr 1)].toInt() and 0xff
          val nibble = if ((i and 1) == 1) (byteVal and 0x0f) else ((byteVal shr 4) and 0x0f)

          val step = IMA_STEP_TABLE[stepIndex]
          var vpdiff = step shr 3
          if ((nibble and 4) != 0) vpdiff += step
          if ((nibble and 2) != 0) vpdiff += (step shr 1)
          if ((nibble and 1) != 0) vpdiff += (step shr 2)

          predictor = clampInt16(if ((nibble and 8) != 0) predictor - vpdiff else predictor + vpdiff)
          stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble])
          out[i] = predictor / 32768f
        }
        offset += nibbleBytesPerCh
      }
    } else {
      return null
    }

    return DecodedPacket(
      codec = codec,
      channels = channels,
      generation = generation,
      seq = seq,
      sampleRate = sampleRate,
      frameCount = frameCount,
      captureServerTimeMs = captureServerTimeMs,
      left = left,
      right = right,
    )
  }
}
