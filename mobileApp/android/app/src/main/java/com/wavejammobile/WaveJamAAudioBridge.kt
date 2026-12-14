package com.wavejammobile

/**
 * JNI wrapper over native AAudio low-latency playout (libwavejam_aaudio.so) on Android 8.1+ (API 27+),
 * bypassing OEM AudioTrack deep_buffer paths and matching Chrome WebAudio AAudio latency.
 */
object WaveJamAAudioBridge {
  @Volatile private var libraryLoaded = false

  init {
    try {
      System.loadLibrary("wavejam_aaudio")
      libraryLoaded = true
    } catch (_: UnsatisfiedLinkError) {
      libraryLoaded = false
    }
  }

  fun isSupported(): Boolean = libraryLoaded && android.os.Build.VERSION.SDK_INT >= 27

  @JvmStatic external fun nativeOpen(preferredSampleRate: Int, ultraLowLatency: Boolean): Int

  fun nativeOpen(preferredSampleRate: Int): Int = nativeOpen(preferredSampleRate, false)

  @JvmStatic external fun nativeWrite(pcm: ShortArray, frameCount: Int): Boolean

  @JvmStatic external fun nativeGetDelayMs(): Double

  @JvmStatic external fun nativeSignalStop()

  @JvmStatic external fun nativeClose()
}
