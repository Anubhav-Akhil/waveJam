package com.wavejammobile

import android.media.MediaCodec
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/**
 * Capability detector for Android native MediaCodec Opus encoder/decoder.
 * Decoding (`audio/opus`) is built into Android 5.0+ (API 21+); encoding
 * (`c2.android.opus.encoder`) is available starting Android 10 (API 29+).
 */
object WaveJamOpusSupport {
  @Volatile private var cachedEncSupported: Boolean? = null
  @Volatile private var cachedDecSupported: Boolean? = null
  @Volatile private var encoderDisabledRuntime: Boolean = false

  fun isEncoderSupported(): Boolean {
    if (encoderDisabledRuntime || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
    cachedEncSupported?.let { return it }
    val supported = try {
      val infos = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
      infos.any { info ->
        info.isEncoder && info.supportedTypes.any { it.equals(MediaFormat.MIMETYPE_AUDIO_OPUS, ignoreCase = true) }
      }
    } catch (_: Exception) {
      false
    }
    cachedEncSupported = supported
    return supported
  }

  fun isDecoderSupported(): Boolean {
    cachedDecSupported?.let { return it }
    val supported = try {
      val infos = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
      infos.any { info ->
        !info.isEncoder && info.supportedTypes.any { it.equals(MediaFormat.MIMETYPE_AUDIO_OPUS, ignoreCase = true) }
      }
    } catch (_: Exception) {
      false
    }
    cachedDecSupported = supported
    return supported
  }

  fun markEncoderUnsupported() {
    encoderDisabledRuntime = true
    cachedEncSupported = false
  }
}

/**
 * Real-time Opus encoder wrapping Android MediaCodec (`audio/opus`, API 29+).
 * Accumulates PCM16 input into exact 48kHz 10ms (480) or 20ms (960) frames,
 * compensates timestamp for Opus lookahead pre-skip, and wraps raw RFC 6716
 * payloads inside wire-compatible JAM1 packets.
 */
class WaveJamOpusEncoder(
  private val onPacket: (ByteArray) -> Unit,
) {
  private var codec: MediaCodec? = null
  private var curGeneration: Int = -1
  private var curChannels: Int = 0
  private var curBitrateBps: Int = 0
  private var curTargetFrames: Int = 960
  private var curSeq: Long = 0L
  private var preSkipSamples: Int = 312
  private var ptsUs: Long = 0L
  private val info = MediaCodec.BufferInfo()

  private var stageCap = 4096
  private var stageL = ShortArray(stageCap)
  private var stageR = ShortArray(stageCap)
  private var stageCount = 0
  private var stageStartMs = Double.NaN
  private var pcmStagingBytes = ByteArray(960 * 2 * 2)

  private var resamplePos = 0.0
  private var resamplePrevL = 0
  private var resamplePrevR = 0
  private var resampleHasPrev = false

  private val pendingMeta = ArrayDeque<Pair<Long, Double>>()

  fun encodeAndEmit(
    left: ShortArray,
    right: ShortArray,
    frameCount: Int,
    srcSampleRate: Int,
    channels: Int,
    bitrateBps: Int,
    targetFrameCount: Int,
    generation: Int,
    startSeq: Long,
    captureServerTimeMs: Double,
  ): Long? {
    val ch = if (channels == 1) 1 else 2
    val targetFrames = 960 // AOSP C2SoftOpusEnc encodes 20ms (960 @ 48kHz) frames; keep exact wire framing
    val rateBps = bitrateBps.coerceIn(24000, 256000)

    if (!ensureEncoder(generation, ch, rateBps, targetFrames)) {
      return null
    }
    if (startSeq > curSeq) {
      curSeq = startSeq
    }

    val srcLen = min(frameCount, left.size)
    if (srcLen <= 0) return curSeq

    val inL: ShortArray
    val inR: ShortArray
    val inLen: Int
    if (srcSampleRate == 48000 || srcSampleRate <= 0) {
      inL = left
      inR = if (ch == 2) right else left
      inLen = srcLen
    } else {
      val ratio = srcSampleRate.toDouble() / 48000.0
      val estOut = max(1, (srcLen / ratio).toInt() + 4)
      val outL = ShortArray(estOut)
      val outR = if (ch == 2) ShortArray(estOut) else outL
      var n = 0
      var pos = resamplePos
      val pL = if (resampleHasPrev) resamplePrevL else left[0].toInt()
      val pR = if (resampleHasPrev) resamplePrevR else (if (ch == 2) right[0].toInt() else left[0].toInt())
      while (pos < srcLen - 1 && n < estOut) {
        val s0L: Int
        val s1L: Int
        val s0R: Int
        val s1R: Int
        val frac: Double
        if (pos < 0.0) {
          frac = pos + 1.0
          s0L = pL; s1L = left[0].toInt()
          s0R = pR; s1R = if (ch == 2) right[0].toInt() else s1L
        } else {
          val idx = floor(pos).toInt()
          frac = pos - idx
          s0L = left[idx].toInt(); s1L = left[idx + 1].toInt()
          if (ch == 2) {
            s0R = right[idx].toInt(); s1R = right[idx + 1].toInt()
          } else {
            s0R = s0L; s1R = s1L
          }
        }
        outL[n] = (s0L + (s1L - s0L) * frac).toInt().coerceIn(-32768, 32767).toShort()
        if (ch == 2) {
          outR[n] = (s0R + (s1R - s0R) * frac).toInt().coerceIn(-32768, 32767).toShort()
        }
        n++
        pos += ratio
      }
      resamplePrevL = left[srcLen - 1].toInt()
      resamplePrevR = if (ch == 2) right[srcLen - 1].toInt() else resamplePrevL
      resampleHasPrev = true
      resamplePos = pos - srcLen
      inL = outL
      inR = outR
      inLen = n
    }
    if (inLen <= 0) return curSeq

    if (stageCount + inLen > stageCap) {
      stageCap = max(stageCap * 2, stageCount + inLen + targetFrames)
      stageL = stageL.copyOf(stageCap)
      stageR = stageR.copyOf(stageCap)
    }
    if (stageCount == 0 || !stageStartMs.isFinite()) {
      stageStartMs = captureServerTimeMs
    } else {
      val expectedNextMs = stageStartMs + (stageCount * 1000.0) / 48000.0
      if (kotlin.math.abs(captureServerTimeMs - expectedNextMs) > 80.0) {
        stageStartMs = captureServerTimeMs - (stageCount * 1000.0) / 48000.0
      }
    }
    System.arraycopy(inL, 0, stageL, stageCount, inLen)
    System.arraycopy(inR, 0, stageR, stageCount, inLen)
    stageCount += inLen

    val activeCodec = codec ?: return null
    val blockDurUs = (targetFrames * 1_000_000L) / 48000L
    val neededBytes = targetFrames * ch * 2
    if (pcmStagingBytes.size < neededBytes) {
      pcmStagingBytes = ByteArray(neededBytes)
    }

    val baseStartMs = if (stageStartMs.isFinite()) stageStartMs else captureServerTimeMs
    var consumed = 0
    while (stageCount - consumed >= targetFrames) {
      var inIdx = try {
        activeCodec.dequeueInputBuffer(10000)
      } catch (_: Exception) {
        release()
        return null
      }
      if (inIdx < 0) {
        drainOutput(activeCodec, ch, targetFrames, generation, timeoutUs = 4000L)
        inIdx = try {
          activeCodec.dequeueInputBuffer(5000)
        } catch (_: Exception) {
          release()
          return null
        }
        if (inIdx < 0) break
      }

      val inBuf = activeCodec.getInputBuffer(inIdx) ?: break
      inBuf.clear()
      val leWrap = ByteBuffer.wrap(pcmStagingBytes, 0, neededBytes).order(ByteOrder.LITTLE_ENDIAN)
      if (ch == 2) {
        for (i in 0 until targetFrames) {
          leWrap.putShort(stageL[consumed + i])
          leWrap.putShort(stageR[consumed + i])
        }
      } else {
        for (i in 0 until targetFrames) {
          leWrap.putShort(stageL[consumed + i])
        }
      }
      inBuf.put(pcmStagingBytes, 0, neededBytes)

      val blockCapMs = baseStartMs + (consumed * 1000.0) / 48000.0
      val curPts = ptsUs
      ptsUs += blockDurUs
      pendingMeta.addLast(curPts to blockCapMs)
      while (pendingMeta.size > 40) pendingMeta.removeFirst()

      try {
        activeCodec.queueInputBuffer(inIdx, 0, neededBytes, curPts, 0)
      } catch (_: Exception) {
        release()
        return null
      }

      consumed += targetFrames
      drainOutput(activeCodec, ch, targetFrames, generation, timeoutUs = if (curSeq == 0L) 8000L else 4000L)
    }

    if (consumed > 0) {
      val rem = stageCount - consumed
      if (rem > 0) {
        System.arraycopy(stageL, consumed, stageL, 0, rem)
        System.arraycopy(stageR, consumed, stageR, 0, rem)
        stageStartMs = baseStartMs + (consumed * 1000.0) / 48000.0
      } else {
        stageStartMs = Double.NaN
      }
      stageCount = rem
    }

    return curSeq
  }

  private fun drainOutput(
    activeCodec: MediaCodec,
    channels: Int,
    targetFrames: Int,
    generation: Int,
    timeoutUs: Long,
  ) {
    var waitUs = timeoutUs
    while (true) {
      val outIdx = try {
        activeCodec.dequeueOutputBuffer(info, waitUs)
      } catch (_: Exception) {
        break
      }
      waitUs = 0L
      if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
        break
      } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        try {
          val csd0 = activeCodec.outputFormat.getByteBuffer("csd-0")
          if (csd0 != null && csd0.remaining() >= 19) {
            val dup = ByteArray(csd0.remaining())
            csd0.duplicate().get(dup)
            val ps = JamProtocol.parseOpusHeadPreSkip(dup)
            if (ps in 1..4096) preSkipSamples = ps
          }
        } catch (_: Exception) {
        }
        continue
      } else if (outIdx < 0) {
        continue
      }

      try {
        val outBuf = activeCodec.getOutputBuffer(outIdx)
        if (outBuf != null && info.size > 0) {
          outBuf.position(info.offset)
          outBuf.limit(info.offset + info.size)
          val payload = ByteArray(info.size)
          outBuf.get(payload)

          if ((info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
            val ps = JamProtocol.parseOpusHeadPreSkip(payload)
            if (ps in 1..4096) preSkipSamples = ps
          } else {
            var matchedCapMs: Double? = null
            while (pendingMeta.isNotEmpty()) {
              val head = pendingMeta.first()
              if (kotlin.math.abs(head.first - info.presentationTimeUs) <= 1000L) {
                matchedCapMs = pendingMeta.removeFirst().second
                break
              } else if (head.first < info.presentationTimeUs - 1000L) {
                pendingMeta.removeFirst()
              } else {
                break
              }
            }
            if (matchedCapMs == null && pendingMeta.isNotEmpty()) {
              matchedCapMs = pendingMeta.removeFirst().second
            }
            if (matchedCapMs != null) {
              val preSkipMs = (preSkipSamples * 1000.0) / 48000.0
              val pkt = JamProtocol.wrapRawPayloadPacket(
                codecId = JamProtocol.CODEC_OPUS,
                channels = channels,
                generation = generation,
                seq = curSeq++,
                sampleRate = 48000,
                frameCount = targetFrames,
                captureServerTimeMs = matchedCapMs - preSkipMs,
                payload = payload,
              )
              onPacket(pkt)
            }
          }
        }
      } finally {
        try {
          activeCodec.releaseOutputBuffer(outIdx, false)
        } catch (_: Exception) {
        }
      }
    }
  }

  private fun ensureEncoder(generation: Int, channels: Int, bitrateBps: Int, targetFrames: Int): Boolean {
    if (
      codec != null &&
      generation == curGeneration &&
      channels == curChannels &&
      bitrateBps == curBitrateBps &&
      targetFrames == curTargetFrames
    ) {
      return true
    }
    release()
    if (!WaveJamOpusSupport.isEncoderSupported()) return false
    return try {
      val enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
      val fmt = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, 48000, channels).apply {
        setInteger(MediaFormat.KEY_BIT_RATE, bitrateBps)
        setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, max(8192, targetFrames * channels * 4))
      }
      enc.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      enc.start()
      codec = enc
      curGeneration = generation
      curChannels = channels
      curBitrateBps = bitrateBps
      curTargetFrames = targetFrames
      curSeq = 0L
      preSkipSamples = 312
      ptsUs = 0L
      pendingMeta.clear()
      stageCount = 0
      stageStartMs = Double.NaN
      resamplePos = 0.0
      resampleHasPrev = false
      true
    } catch (_: Exception) {
      release()
      false
    }
  }

  fun release() {
    val c = codec
    codec = null
    if (c != null) {
      try { c.stop() } catch (_: Exception) {}
      try { c.release() } catch (_: Exception) {}
    }
    curGeneration = -1
    stageCount = 0
    stageStartMs = Double.NaN
    pendingMeta.clear()
  }
}

/**
 * Thread-safe MediaCodec Opus decoder for Android API 24+ receivers.
 * Configures `OpusHead` with pre-skip = 0 so every wire frame yields exact
 * synchronized PCM output regardless of mid-song join timing.
 */
class WaveJamOpusDecoder {
  private val lock = Any()
  private var codec: MediaCodec? = null
  private var curGeneration = -1
  private var curChannels = 0
  private var curSampleRate = 0
  private var outChannels = 2
  private var outSampleRate = 48000
  private var ptsUs = 0L
  private val info = MediaCodec.BufferInfo()
  private val pendingMeta = ArrayDeque<Pair<Long, JamProtocol.PacketHeader>>()

  fun decodePackets(bytes: ByteArray, onDecoded: (JamProtocol.DecodedPacket) -> Unit) {
    val hdr = JamProtocol.parseHeader(bytes) ?: return
    if (hdr.codec != JamProtocol.CODEC_OPUS || hdr.payloadLength <= 0) return

    val decodedList = mutableListOf<JamProtocol.DecodedPacket>()
    synchronized(lock) {
      if (!ensureDecoder(hdr.generation, hdr.channels, hdr.sampleRate)) {
        return
      }
      val activeCodec = codec ?: return

      var inIdx = try {
        activeCodec.dequeueInputBuffer(10000)
      } catch (_: Exception) {
        releaseLocked()
        return
      }
      if (inIdx < 0) {
        drainOutputLocked(activeCodec, hdr, initialWaitUs = 4000L, outList = decodedList)
        inIdx = try {
          activeCodec.dequeueInputBuffer(8000)
        } catch (_: Exception) {
          releaseLocked()
          return
        }
        if (inIdx < 0) {
          for (p in decodedList) onDecoded(p)
          return
        }
      }

      val inBuf = activeCodec.getInputBuffer(inIdx) ?: return
      inBuf.clear()
      if (inBuf.remaining() < hdr.payloadLength) {
        return
      }
      inBuf.put(bytes, hdr.payloadOffset, hdr.payloadLength)
      val curPts = ptsUs
      val durUs = max(1000L, (hdr.frameCount * 1_000_000L) / hdr.sampleRate)
      ptsUs += durUs
      pendingMeta.addLast(curPts to hdr)
      while (pendingMeta.size > 32) pendingMeta.removeFirst()

      try {
        activeCodec.queueInputBuffer(inIdx, 0, hdr.payloadLength, curPts, 0)
      } catch (_: Exception) {
        releaseLocked()
        return
      }

      val initialWait = if (ptsUs <= durUs * 2L) 15000L else 6000L
      drainOutputLocked(activeCodec, hdr, initialWaitUs = initialWait, outList = decodedList)
    }

    for (pkt in decodedList) {
      onDecoded(pkt)
    }
  }

  private fun drainOutputLocked(
    activeCodec: MediaCodec,
    fallbackHdr: JamProtocol.PacketHeader,
    initialWaitUs: Long,
    outList: MutableList<JamProtocol.DecodedPacket>,
  ) {
    var gotAudio = false
    var retryCount = 0
    val maxMissRetries = if (initialWaitUs > 8000L) 7 else 4

    while (true) {
      val waitUs = if (gotAudio) 0L else 2000L
      val outIdx = try {
        activeCodec.dequeueOutputBuffer(info, waitUs)
      } catch (_: Exception) {
        releaseLocked()
        break
      }

      if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
        if (gotAudio || retryCount >= maxMissRetries) {
          break
        }
        retryCount++
        continue
      }
      if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        try {
          val outFmt = activeCodec.outputFormat
          if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
            outChannels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceIn(1, 2)
          }
          if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
            outSampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE).coerceIn(8000, 192000)
          }
        } catch (_: Exception) {
        }
        continue
      }
      if (outIdx < 0) continue

      try {
        val outBuf = activeCodec.getOutputBuffer(outIdx) ?: continue
        if (info.size <= 0) continue
        outBuf.position(info.offset)
        outBuf.limit(info.offset + info.size)
        outBuf.order(ByteOrder.LITTLE_ENDIAN)

        val totalShorts = info.size / 2
        val frames = (totalShorts / outChannels).coerceAtLeast(1)
        val left = FloatArray(frames)
        val right = if (outChannels == 2) FloatArray(frames) else left

        if (outChannels == 2) {
          for (i in 0 until frames) {
            left[i] = outBuf.short / 32768f
            right[i] = outBuf.short / 32768f
          }
        } else {
          for (i in 0 until frames) {
            left[i] = outBuf.short / 32768f
          }
        }

        var matchedHdr: JamProtocol.PacketHeader? = null
        while (pendingMeta.isNotEmpty()) {
          val head = pendingMeta.first()
          if (kotlin.math.abs(head.first - info.presentationTimeUs) <= 1000L) {
            matchedHdr = pendingMeta.removeFirst().second
            break
          } else if (head.first < info.presentationTimeUs - 1000L) {
            pendingMeta.removeFirst()
          } else {
            break
          }
        }
        if (matchedHdr == null && pendingMeta.isNotEmpty()) {
          matchedHdr = pendingMeta.removeFirst().second
        }
        val resolvedHdr = matchedHdr ?: fallbackHdr

        outList.add(
          JamProtocol.DecodedPacket(
            codec = JamProtocol.CODEC_OPUS,
            channels = outChannels,
            generation = resolvedHdr.generation,
            seq = resolvedHdr.seq,
            sampleRate = outSampleRate,
            frameCount = frames,
            captureServerTimeMs = resolvedHdr.captureServerTimeMs,
            left = left,
            right = right,
          )
        )
        gotAudio = true
      } finally {
        try {
          activeCodec.releaseOutputBuffer(outIdx, false)
        } catch (_: Exception) {
        }
      }
    }
  }

  private fun ensureDecoder(generation: Int, channels: Int, sampleRate: Int): Boolean {
    val ch = if (channels == 1) 1 else 2
    val sr = if (sampleRate > 0) sampleRate else 48000
    if (codec != null && generation == curGeneration && ch == curChannels && sr == curSampleRate) {
      return true
    }
    releaseLocked()
    return try {
      val dec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
      val fmt = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, sr, ch)
      fmt.setByteBuffer("csd-0", ByteBuffer.wrap(JamProtocol.buildOpusHead(sr, ch, preSkipSamples = 0)))
      fmt.setByteBuffer("csd-1", ByteBuffer.wrap(ByteArray(8)))
      val csd2Bytes = ByteArray(8)
      ByteBuffer.wrap(csd2Bytes).order(ByteOrder.LITTLE_ENDIAN).putLong(80_000_000L)
      fmt.setByteBuffer("csd-2", ByteBuffer.wrap(csd2Bytes))
      fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 8192)
      dec.configure(fmt, null, null, 0)
      dec.start()
      codec = dec
      curGeneration = generation
      curChannels = ch
      curSampleRate = sr
      outChannels = ch
      outSampleRate = sr
      ptsUs = 0L
      true
    } catch (_: Exception) {
      releaseLocked()
      false
    }
  }

  fun release() {
    synchronized(lock) {
      releaseLocked()
    }
  }

  private fun releaseLocked() {
    val c = codec
    codec = null
    if (c != null) {
      try { c.stop() } catch (_: Exception) {}
      try { c.release() } catch (_: Exception) {}
    }
    curGeneration = -1
    pendingMeta.clear()
  }
}
