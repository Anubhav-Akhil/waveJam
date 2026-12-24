#include <aaudio/AAudio.h>
#include <android/api-level.h>
#include <dlfcn.h>
#include <jni.h>
#include <stdint.h>
#include <string.h>
#include <time.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <mutex>

namespace {

constexpr size_t kRingCapacity = 16384; // power of 2 (~341ms @ 48kHz)
constexpr size_t kRingMask = kRingCapacity - 1;
constexpr int32_t kMaxWriteFrames = 1024;

// Dynamic libaaudio.so symbol table so minSdk 24 links safely while API 27+ runs native AAudio.
struct AAudioLib {
  bool loaded = false;
  bool ready = false;
  void* handle = nullptr;

  aaudio_result_t (*createStreamBuilder)(AAudioStreamBuilder**) = nullptr;
  aaudio_result_t (*deleteBuilder)(AAudioStreamBuilder*) = nullptr;
  void (*setSampleRate)(AAudioStreamBuilder*, int32_t) = nullptr;
  void (*setChannelCount)(AAudioStreamBuilder*, int32_t) = nullptr;
  void (*setFormat)(AAudioStreamBuilder*, aaudio_format_t) = nullptr;
  void (*setSharingMode)(AAudioStreamBuilder*, aaudio_sharing_mode_t) = nullptr;
  void (*setPerformanceMode)(AAudioStreamBuilder*, aaudio_performance_mode_t) = nullptr;
  void (*setUsage)(AAudioStreamBuilder*, int32_t) = nullptr;
  void (*setContentType)(AAudioStreamBuilder*, int32_t) = nullptr;
  void (*setDataCallback)(AAudioStreamBuilder*, AAudioStream_dataCallback, void*) = nullptr;
  void (*setErrorCallback)(AAudioStreamBuilder*, AAudioStream_errorCallback, void*) = nullptr;
  aaudio_result_t (*openStream)(AAudioStreamBuilder*, AAudioStream**) = nullptr;

  aaudio_result_t (*closeStream)(AAudioStream*) = nullptr;
  aaudio_result_t (*requestStart)(AAudioStream*) = nullptr;
  aaudio_result_t (*requestStop)(AAudioStream*) = nullptr;
  int32_t (*getSampleRate)(AAudioStream*) = nullptr;
  aaudio_performance_mode_t (*getPerformanceMode)(AAudioStream*) = nullptr;
  int32_t (*getSharingMode)(AAudioStream*) = nullptr;
  int32_t (*getFramesPerBurst)(AAudioStream*) = nullptr;
  int32_t (*getBufferCapacityInFrames)(AAudioStream*) = nullptr;
  int32_t (*setBufferSizeInFrames)(AAudioStream*, int32_t) = nullptr;
  int32_t (*getBufferSizeInFrames)(AAudioStream*) = nullptr;
  int64_t (*getFramesWritten)(AAudioStream*) = nullptr;
  int64_t (*getFramesRead)(AAudioStream*) = nullptr;
  aaudio_result_t (*getTimestamp)(AAudioStream*, clockid_t, int64_t*, int64_t*) = nullptr;

  bool ensureLoaded() {
    if (loaded) return ready;
    loaded = true;
    if (android_get_device_api_level() < 27) {
      ready = false;
      return false;
    }
    handle = dlopen("libaaudio.so", RTLD_NOW);
    if (!handle) {
      ready = false;
      return false;
    }
    createStreamBuilder = reinterpret_cast<decltype(createStreamBuilder)>(dlsym(handle, "AAudio_createStreamBuilder"));
    deleteBuilder = reinterpret_cast<decltype(deleteBuilder)>(dlsym(handle, "AAudioStreamBuilder_delete"));
    setSampleRate = reinterpret_cast<decltype(setSampleRate)>(dlsym(handle, "AAudioStreamBuilder_setSampleRate"));
    setChannelCount = reinterpret_cast<decltype(setChannelCount)>(dlsym(handle, "AAudioStreamBuilder_setChannelCount"));
    setFormat = reinterpret_cast<decltype(setFormat)>(dlsym(handle, "AAudioStreamBuilder_setFormat"));
    setSharingMode = reinterpret_cast<decltype(setSharingMode)>(dlsym(handle, "AAudioStreamBuilder_setSharingMode"));
    setPerformanceMode = reinterpret_cast<decltype(setPerformanceMode)>(dlsym(handle, "AAudioStreamBuilder_setPerformanceMode"));
    // API 28+ attributes (optional on API 27)
    setUsage = reinterpret_cast<decltype(setUsage)>(dlsym(handle, "AAudioStreamBuilder_setUsage"));
    setContentType = reinterpret_cast<decltype(setContentType)>(dlsym(handle, "AAudioStreamBuilder_setContentType"));
    setDataCallback = reinterpret_cast<decltype(setDataCallback)>(dlsym(handle, "AAudioStreamBuilder_setDataCallback"));
    setErrorCallback = reinterpret_cast<decltype(setErrorCallback)>(dlsym(handle, "AAudioStreamBuilder_setErrorCallback"));
    openStream = reinterpret_cast<decltype(openStream)>(dlsym(handle, "AAudioStreamBuilder_openStream"));

    closeStream = reinterpret_cast<decltype(closeStream)>(dlsym(handle, "AAudioStream_close"));
    requestStart = reinterpret_cast<decltype(requestStart)>(dlsym(handle, "AAudioStream_requestStart"));
    requestStop = reinterpret_cast<decltype(requestStop)>(dlsym(handle, "AAudioStream_requestStop"));
    getSampleRate = reinterpret_cast<decltype(getSampleRate)>(dlsym(handle, "AAudioStream_getSampleRate"));
    getPerformanceMode = reinterpret_cast<decltype(getPerformanceMode)>(dlsym(handle, "AAudioStream_getPerformanceMode"));
    getSharingMode = reinterpret_cast<decltype(getSharingMode)>(dlsym(handle, "AAudioStream_getSharingMode"));
    getFramesPerBurst = reinterpret_cast<decltype(getFramesPerBurst)>(dlsym(handle, "AAudioStream_getFramesPerBurst"));
    getBufferCapacityInFrames = reinterpret_cast<decltype(getBufferCapacityInFrames)>(dlsym(handle, "AAudioStream_getBufferCapacityInFrames"));
    setBufferSizeInFrames = reinterpret_cast<decltype(setBufferSizeInFrames)>(dlsym(handle, "AAudioStream_setBufferSizeInFrames"));
    getBufferSizeInFrames = reinterpret_cast<decltype(getBufferSizeInFrames)>(dlsym(handle, "AAudioStream_getBufferSizeInFrames"));
    getFramesWritten = reinterpret_cast<decltype(getFramesWritten)>(dlsym(handle, "AAudioStream_getFramesWritten"));
    getFramesRead = reinterpret_cast<decltype(getFramesRead)>(dlsym(handle, "AAudioStream_getFramesRead"));
    getTimestamp = reinterpret_cast<decltype(getTimestamp)>(dlsym(handle, "AAudioStream_getTimestamp"));

    ready = createStreamBuilder && deleteBuilder && setSampleRate && setChannelCount &&
            setFormat && setSharingMode && setPerformanceMode && setDataCallback &&
            setErrorCallback && openStream && closeStream && requestStart && requestStop &&
            getSampleRate && getPerformanceMode && getFramesPerBurst &&
            getBufferCapacityInFrames && setBufferSizeInFrames && getBufferSizeInFrames &&
            getFramesWritten && getFramesRead && getTimestamp;
    return ready;
  }
};

struct AAudioEngineState {
  std::mutex lock;
  AAudioLib lib;
  AAudioStream* stream = nullptr;

  int32_t sampleRate = 48000;
  int32_t burstFrames = 192;
  int32_t halBufferFrames = 384;
  int32_t targetLeadFrames = 480;
  bool ultraLow = false;
  bool isExclusive = false;

  std::atomic<bool> active{false};
  std::atomic<bool> failed{false};
  std::atomic<bool> exclusiveDisabledForSession{false};
  std::atomic<bool> exclusivePrimed{false};
  std::atomic<int32_t> exclusiveUnderrunCount{0};
  int64_t streamOpenNs = 0;
  std::atomic<uint64_t> writeIdx{0};
  std::atomic<uint64_t> readIdx{0};

  int16_t ring[kRingCapacity * 2]{};
  int16_t lastL = 0;
  int16_t lastR = 0;
  double smoothedHalMs = 18.0;
  double smoothedRingMs = 15.0;
};

AAudioEngineState gState;

int64_t monotonicNowNs() {
  timespec ts{};
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return static_cast<int64_t>(ts.tv_sec) * 1000000000LL + static_cast<int64_t>(ts.tv_nsec);
}

aaudio_data_callback_result_t onDataCallback(
    AAudioStream* /*stream*/,
    void* /*userData*/,
    void* audioData,
    int32_t numFrames) {
  auto* out = static_cast<int16_t*>(audioData);
  if (!gState.active.load(std::memory_order_acquire) || numFrames <= 0) {
    if (numFrames > 0) memset(out, 0, static_cast<size_t>(numFrames) * 2 * sizeof(int16_t));
    gState.lastL = 0;
    gState.lastR = 0;
    return AAUDIO_CALLBACK_RESULT_CONTINUE;
  }

  const uint64_t r = gState.readIdx.load(std::memory_order_relaxed);
  const uint64_t w = gState.writeIdx.load(std::memory_order_acquire);
  const uint64_t avail = (w >= r) ? (w - r) : 0;
  const int32_t toCopy = static_cast<int32_t>(std::min<uint64_t>(avail, static_cast<uint64_t>(numFrames)));

  for (int32_t i = 0; i < toCopy; ++i) {
    const size_t idx = static_cast<size_t>((r + static_cast<uint64_t>(i)) & kRingMask);
    const int16_t l = gState.ring[idx * 2];
    const int16_t rCh = gState.ring[idx * 2 + 1];
    out[i * 2] = l;
    out[i * 2 + 1] = rCh;
    gState.lastL = l;
    gState.lastR = rCh;
  }
  if (toCopy > 0) {
    gState.readIdx.store(r + static_cast<uint64_t>(toCopy), std::memory_order_release);
  }
  if (gState.isExclusive) {
    if (toCopy == numFrames && w >= static_cast<uint64_t>(gState.targetLeadFrames / 2)) {
      gState.exclusivePrimed.store(true, std::memory_order_relaxed);
    } else if (toCopy < numFrames && gState.exclusivePrimed.load(std::memory_order_relaxed)) {
      const int32_t xruns = gState.exclusiveUnderrunCount.fetch_add(1, std::memory_order_relaxed) + 1;
      if (xruns >= 4 && (monotonicNowNs() - gState.streamOpenNs) < 4000000000LL) {
        gState.exclusiveDisabledForSession.store(true, std::memory_order_release);
        gState.failed.store(true, std::memory_order_release);
      }
    }
  }

  // Soft decay on gap to keep callback glitch-free
  if (toCopy < numFrames) {
    float fl = static_cast<float>(gState.lastL);
    float fr = static_cast<float>(gState.lastR);
    for (int32_t i = toCopy; i < numFrames; ++i) {
      fl *= 0.95f;
      fr *= 0.95f;
      out[i * 2] = static_cast<int16_t>(fl);
      out[i * 2 + 1] = static_cast<int16_t>(fr);
    }
    gState.lastL = static_cast<int16_t>(fl);
    gState.lastR = static_cast<int16_t>(fr);
  }

  return AAUDIO_CALLBACK_RESULT_CONTINUE;
}

void onErrorCallback(
    AAudioStream* /*stream*/,
    void* /*userData*/,
    aaudio_result_t /*error*/) {
  gState.failed.store(true, std::memory_order_release);
}

AAudioStream* openSingleStream(
    int32_t reqRate,
    int32_t usage,
    int32_t contentType,
    int32_t sharingMode = AAUDIO_SHARING_MODE_SHARED) {
  auto& lib = gState.lib;
  AAudioStreamBuilder* builder = nullptr;
  if (lib.createStreamBuilder(&builder) != AAUDIO_OK || !builder) {
    return nullptr;
  }
  lib.setSampleRate(builder, reqRate);
  lib.setChannelCount(builder, 2);
  lib.setFormat(builder, AAUDIO_FORMAT_PCM_I16);
  lib.setSharingMode(builder, sharingMode);
  lib.setPerformanceMode(builder, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
  if (lib.setUsage && usage > 0) lib.setUsage(builder, usage);
  if (lib.setContentType && contentType >= 0) lib.setContentType(builder, contentType);
  lib.setDataCallback(builder, onDataCallback, nullptr);
  lib.setErrorCallback(builder, onErrorCallback, nullptr);

  AAudioStream* s = nullptr;
  aaudio_result_t res = lib.openStream(builder, &s);
  lib.deleteBuilder(builder);
  if (res != AAUDIO_OK || !s) return nullptr;
  return s;
}

void closeLocked() {
  gState.active.store(false, std::memory_order_release);
  if (gState.stream) {
    gState.lib.requestStop(gState.stream);
    gState.lib.closeStream(gState.stream);
    gState.stream = nullptr;
  }
  gState.writeIdx.store(0, std::memory_order_relaxed);
  gState.readIdx.store(0, std::memory_order_relaxed);
  gState.exclusivePrimed.store(false, std::memory_order_relaxed);
  gState.exclusiveUnderrunCount.store(0, std::memory_order_relaxed);
  gState.lastL = 0;
  gState.lastR = 0;
}

} // namespace

extern "C" {

JNIEXPORT jint JNICALL
Java_com_wavejammobile_WaveJamAAudioBridge_nativeOpen(JNIEnv* /*env*/, jclass /*clazz*/, jint preferredSampleRate, jboolean ultraLowLatency) {
  std::lock_guard<std::mutex> guard(gState.lock);
  if (!gState.lib.ensureLoaded()) {
    return -1;
  }
  closeLocked();
  gState.failed.store(false, std::memory_order_release);

  const int32_t rate = (preferredSampleRate == 44100 || preferredSampleRate == 48000) ? preferredSampleRate : 48000;

  // In ultraLowLatency offline mode, try EXCLUSIVE MMAP USAGE_GAME first for minimum DAC latency,
  // with automatic session-scoped fallback to SHARED LOW_LATENCY USAGE_GAME on any OEM/DMA quirk.
  AAudioStream* s = nullptr;
  bool tryExclusive = ultraLowLatency && !gState.exclusiveDisabledForSession.load(std::memory_order_acquire);
  for (int attempt = 0; attempt < 2; ++attempt) {
    s = nullptr;
    if (tryExclusive && attempt == 0) {
      AAudioStream* exGame = openSingleStream(rate, 14, 2, AAUDIO_SHARING_MODE_EXCLUSIVE);
      if (exGame) {
        const bool isEx = (gState.lib.getSharingMode != nullptr) &&
                          (gState.lib.getSharingMode(exGame) == AAUDIO_SHARING_MODE_EXCLUSIVE);
        const bool isLowLat = gState.lib.getPerformanceMode(exGame) == AAUDIO_PERFORMANCE_MODE_LOW_LATENCY;
        const int32_t exBurst = gState.lib.getFramesPerBurst(exGame);
        if (isEx && isLowLat && exBurst >= 32 && exBurst <= 384) {
          s = exGame;
        } else {
          gState.lib.closeStream(exGame);
        }
      }
    }
    if (!s && ultraLowLatency) {
      AAudioStream* shGame = openSingleStream(rate, 14, 2, AAUDIO_SHARING_MODE_SHARED);
      if (shGame) {
        if (gState.lib.getPerformanceMode(shGame) == AAUDIO_PERFORMANCE_MODE_LOW_LATENCY) {
          s = shGame;
        } else {
          gState.lib.closeStream(shGame);
        }
      }
    }
    if (!s) {
      s = openSingleStream(rate, 1, 2, AAUDIO_SHARING_MODE_SHARED);
      if (s && gState.lib.getPerformanceMode(s) != AAUDIO_PERFORMANCE_MODE_LOW_LATENCY) {
        // Many OEMs route USAGE_MEDIA + MUSIC through 150-300ms deep_buffer; escape cleanly via USAGE_GAME (14)
        AAudioStream* gameStream = openSingleStream(rate, 14, 4, AAUDIO_SHARING_MODE_SHARED);
        if (gameStream) {
          if (gState.lib.getPerformanceMode(gameStream) == AAUDIO_PERFORMANCE_MODE_LOW_LATENCY) {
            gState.lib.closeStream(s);
            s = gameStream;
          } else {
            gState.lib.closeStream(gameStream);
          }
        }
      }
    }
    if (!s) {
      s = openSingleStream(48000, 14, 4, AAUDIO_SHARING_MODE_SHARED);
    }
    if (!s) {
      return -1;
    }

    const int32_t actualRate = gState.lib.getSampleRate(s);
    const int32_t burst = std::max<int32_t>(64, gState.lib.getFramesPerBurst(s));
    const int32_t cap = gState.lib.getBufferCapacityInFrames(s);
    const bool exclusive = (gState.lib.getSharingMode != nullptr) &&
                           (gState.lib.getSharingMode(s) == AAUDIO_SHARING_MODE_EXCLUSIVE);
    const int32_t targetHal = ultraLowLatency
      ? std::min(cap, std::max<int32_t>(burst * 2, exclusive ? (actualRate / 160) : (actualRate / 120)))
      : std::min(cap, std::max<int32_t>(burst * 2, actualRate / 55));
    gState.lib.setBufferSizeInFrames(s, targetHal);

    gState.stream = s;
    gState.ultraLow = (ultraLowLatency == JNI_TRUE);
    gState.isExclusive = exclusive;
    gState.sampleRate = actualRate > 0 ? actualRate : rate;
    gState.burstFrames = burst;
    gState.halBufferFrames = std::max(1, gState.lib.getBufferSizeInFrames(s));
    gState.targetLeadFrames = ultraLowLatency
      ? (exclusive ? std::max<int32_t>(burst * 2, gState.sampleRate / 150) : std::max<int32_t>(burst * 2, gState.sampleRate / 100))
      : std::max<int32_t>(burst * 2, gState.sampleRate / 65); // ~15ms SPSC ring headroom for Online Anywhere
    gState.smoothedHalMs = (static_cast<double>(gState.halBufferFrames) * 1000.0) / gState.sampleRate;
    gState.smoothedRingMs = ultraLowLatency
      ? (static_cast<double>(gState.targetLeadFrames) * 1000.0) / gState.sampleRate
      : (static_cast<double>(gState.targetLeadFrames) * 500.0) / gState.sampleRate;
    gState.writeIdx.store(0, std::memory_order_relaxed);
    gState.readIdx.store(0, std::memory_order_relaxed);
    gState.exclusivePrimed.store(false, std::memory_order_relaxed);
    gState.exclusiveUnderrunCount.store(0, std::memory_order_relaxed);
    gState.streamOpenNs = monotonicNowNs();
    gState.active.store(true, std::memory_order_release);

    if (gState.lib.requestStart(s) == AAUDIO_OK) {
      return gState.sampleRate;
    }
    if (exclusive && attempt == 0) {
      gState.exclusiveDisabledForSession.store(true, std::memory_order_release);
      tryExclusive = false;
      closeLocked();
      continue;
    }
    closeLocked();
    return -1;
  }
  return -1;
}

JNIEXPORT jboolean JNICALL
Java_com_wavejammobile_WaveJamAAudioBridge_nativeWrite(
    JNIEnv* env,
    jclass /*clazz*/,
    jshortArray pcm,
    jint frameCount) {
  if (frameCount <= 0 || frameCount > kMaxWriteFrames) return JNI_FALSE;
  if (!gState.active.load(std::memory_order_acquire) || gState.failed.load(std::memory_order_acquire)) {
    return JNI_FALSE;
  }

  int16_t tmp[kMaxWriteFrames * 2];
  env->GetShortArrayRegion(pcm, 0, frameCount * 2, tmp);

  // Pace writes gently so ring buffer holds ~11ms rather than ballooning latency
  int waitedLoops = 0;
  while (true) {
    if (!gState.active.load(std::memory_order_acquire) || gState.failed.load(std::memory_order_acquire)) {
      return JNI_FALSE;
    }
    const uint64_t r = gState.readIdx.load(std::memory_order_acquire);
    const uint64_t w = gState.writeIdx.load(std::memory_order_relaxed);
    const uint64_t queued = (w >= r) ? (w - r) : 0;
    const uint64_t freeSpace = (queued < kRingCapacity) ? (kRingCapacity - queued) : 0;
    if (queued <= static_cast<uint64_t>(gState.targetLeadFrames) &&
        freeSpace >= static_cast<uint64_t>(frameCount)) {
      break;
    }
    if (++waitedLoops > 1000) {
      // Stalled audio stream (~500ms) -> disable exclusive if active & signal reopen cleanly
      if (gState.isExclusive) {
        gState.exclusiveDisabledForSession.store(true, std::memory_order_release);
      }
      return JNI_FALSE;
    }
    timespec req{0, 500000L}; // 0.5ms wakeup prevents SPSC callback underruns cleanly
    nanosleep(&req, nullptr);
  }

  const uint64_t w = gState.writeIdx.load(std::memory_order_relaxed);
  for (int32_t i = 0; i < frameCount; ++i) {
    const size_t idx = static_cast<size_t>((w + static_cast<uint64_t>(i)) & kRingMask);
    gState.ring[idx * 2] = tmp[i * 2];
    gState.ring[idx * 2 + 1] = tmp[i * 2 + 1];
  }
  gState.writeIdx.store(w + static_cast<uint64_t>(frameCount), std::memory_order_release);
  return JNI_TRUE;
}

JNIEXPORT jdouble JNICALL
Java_com_wavejammobile_WaveJamAAudioBridge_nativeGetDelayMs(JNIEnv* /*env*/, jclass /*clazz*/) {
  AAudioStream* s = gState.stream;
  if (!s || !gState.active.load(std::memory_order_acquire)) return 24.0;

  const uint64_t r = gState.readIdx.load(std::memory_order_acquire);
  const uint64_t w = gState.writeIdx.load(std::memory_order_relaxed);
  const uint64_t ringQueued = (w >= r) ? (w - r) : 0;
  const double instantRingMs = (static_cast<double>(ringQueued) * 1000.0) / gState.sampleRate;
  const double ringAlpha = 0.14;
  gState.smoothedRingMs = gState.smoothedRingMs * (1.0 - ringAlpha) + instantRingMs * ringAlpha;

  const int64_t written = gState.lib.getFramesWritten(s);
  int64_t halPos = 0;
  int64_t halNs = 0;
  if (gState.lib.getTimestamp(s, CLOCK_MONOTONIC, &halPos, &halNs) == AAUDIO_OK &&
      halPos > 0 && written >= halPos) {
    const double ageMs = static_cast<double>(monotonicNowNs() - halNs) / 1e6;
    if (ageMs >= -15.0 && ageMs <= 1500.0) {
      const double queuedHalMs = (static_cast<double>(written - halPos) * 1000.0) / gState.sampleRate;
      const double halMs = std::max(0.0, queuedHalMs - std::max(0.0, ageMs));
      if (halMs >= 0.0 && halMs <= 450.0) {
        gState.smoothedHalMs = gState.smoothedHalMs * 0.80 + halMs * 0.20;
      }
    }
  } else {
    const int64_t read = gState.lib.getFramesRead(s);
    if (written >= read) {
      const double est = (static_cast<double>(written - read) * 1000.0) / gState.sampleRate + (gState.ultraLow ? 4.0 : 8.0);
      if (est >= 2.0 && est <= 450.0) {
        gState.smoothedHalMs = gState.smoothedHalMs * 0.85 + est * 0.15;
      }
    }
  }

  // Keep SmartPA DAC offset tight & return smoothed ring delay so callback burst sawtooth never triggers false snaps
  const double dacBiasMs = gState.isExclusive ? 1.0 : (gState.ultraLow ? 2.0 : 5.0);
  return gState.smoothedRingMs + gState.smoothedHalMs + dacBiasMs;
}

JNIEXPORT void JNICALL
Java_com_wavejammobile_WaveJamAAudioBridge_nativeSignalStop(JNIEnv* /*env*/, jclass /*clazz*/) {
  gState.active.store(false, std::memory_order_release);
}

JNIEXPORT void JNICALL
Java_com_wavejammobile_WaveJamAAudioBridge_nativeClose(JNIEnv* /*env*/, jclass /*clazz*/) {
  std::lock_guard<std::mutex> guard(gState.lock);
  closeLocked();
}

} // extern "C"
