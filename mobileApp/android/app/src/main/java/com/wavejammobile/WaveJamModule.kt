package com.wavejammobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import org.json.JSONObject

class WaveJamModule(private val reactCtx: ReactApplicationContext) : ReactContextBaseJavaModule(reactCtx) {
  companion object {
    const val REQ_MEDIA_PROJECTION = 8041
    const val REQ_AUDIO_PERMISSIONS = 8042
  }

  private var pendingProjectionPromise: Promise? = null
  private var pendingMicPromise: Promise? = null
  private var pendingSysCodec: String = "adpcm"
  private var pendingSysOnline: Boolean = true

  private val prefs by lazy {
    reactCtx.getSharedPreferences("wavejam_prefs", Context.MODE_PRIVATE)
  }

  private val coordinator = WaveJamCoordinator(reactCtx.applicationContext) { eventName, data ->
    emitToJs(eventName, data)
  }

  private val activityListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode == REQ_MEDIA_PROJECTION) {
        val promise = pendingProjectionPromise
        pendingProjectionPromise = null
        if (resultCode == Activity.RESULT_OK && data != null) {
          coordinator.setCodec(pendingSysCodec, pendingSysOnline)
          coordinator.startSystemCaptureService(resultCode, data)
          promise?.resolve(true)
        } else {
          promise?.reject("CANCELLED", "Screen audio capture permission was cancelled.")
        }
      }
    }
  }

  init {
    reactCtx.addActivityEventListener(activityListener)
  }

  override fun getName(): String = "WaveJamNative"

  override fun invalidate() {
    reactCtx.removeActivityEventListener(activityListener)
    coordinator.disconnect()
    super.invalidate()
  }

  @ReactMethod
  fun addListener(eventName: String) {
    // Required for NativeEventEmitter compatibility
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    // Required for NativeEventEmitter compatibility
  }

  @ReactMethod
  fun connect(serverUrl: String) {
    coordinator.connect(serverUrl)
  }

  @ReactMethod
  fun disconnect() {
    coordinator.disconnect()
  }

  @ReactMethod
  fun createRoom(opts: ReadableMap) {
    val msg = JSONObject().put("type", "room:create")
    if (opts.hasKey("roomTitle")) msg.put("roomTitle", opts.getString("roomTitle"))
    if (opts.hasKey("roomCode") && !opts.isNull("roomCode")) {
      val c = opts.getString("roomCode")?.trim()
      if (!c.isNullOrEmpty()) msg.put("roomCode", c)
    }
    if (opts.hasKey("name")) msg.put("name", opts.getString("name"))
    msg.put("deviceType", "mobile")
    val codec = if (opts.hasKey("codec")) opts.getString("codec") ?: "adpcm" else "adpcm"
    msg.put("codec", codec)
    val lat = if (opts.hasKey("targetLatencyMs")) opts.getInt("targetLatencyMs") else 400
    msg.put("targetLatencyMs", lat)
    coordinator.setCodec(codec, true)
    coordinator.targetLatencyMs = lat
    coordinator.sendJson(msg)
  }

  @ReactMethod
  fun joinRoom(opts: ReadableMap) {
    val msg = JSONObject().put("type", "room:join")
    msg.put("roomCode", opts.getString("roomCode") ?: "")
    msg.put("name", opts.getString("name") ?: "Listener")
    msg.put("deviceType", "mobile")
    coordinator.sendJson(msg)
  }

  @ReactMethod
  fun reclaimRoom(opts: ReadableMap) {
    val msg = JSONObject().put("type", "room:reclaim")
    msg.put("roomCode", opts.getString("roomCode") ?: "")
    msg.put("hostToken", opts.getString("hostToken") ?: "")
    if (opts.hasKey("roomTitle")) msg.put("roomTitle", opts.getString("roomTitle"))
    if (opts.hasKey("name")) msg.put("name", opts.getString("name"))
    msg.put("deviceType", "mobile")
    coordinator.sendJson(msg)
  }

  @ReactMethod
  fun leaveRoom() {
    coordinator.sendJson(JSONObject().put("type", "room:leave"))
    coordinator.player.disable()
    coordinator.stopCaptureService()
  }

  @ReactMethod
  fun closeRoom() {
    coordinator.stopCaptureService()
    coordinator.player.disable()
    coordinator.sendJson(JSONObject().put("type", "room:close"))
  }

  @ReactMethod
  fun requestSystemAudioCapture(codec: String, isOnline: Boolean, promise: Promise) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      promise.reject("UNSUPPORTED_ANDROID", "Whole-device audio capture requires Android 10 or newer.")
      return
    }
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "App UI is not active.")
      return
    }
    pendingSysCodec = codec
    pendingSysOnline = isOnline
    ensurePermissions(activity) { granted ->
      if (!granted) {
        promise.reject("PERMISSION_DENIED", "Audio/notification permission was denied.")
        return@ensurePermissions
      }
      pendingProjectionPromise = promise
      val mgr = activity.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
      activity.startActivityForResult(mgr.createScreenCaptureIntent(), REQ_MEDIA_PROJECTION)
    }
  }

  @ReactMethod
  fun startMicCapture(codec: String, isOnline: Boolean, promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "App UI is not active.")
      return
    }
    pendingMicPromise = promise
    ensurePermissions(activity) { granted ->
      val p = pendingMicPromise
      pendingMicPromise = null
      if (!granted) {
        p?.reject("PERMISSION_DENIED", "Microphone permission is required for mic streaming.")
        return@ensurePermissions
      }
      coordinator.setCodec(codec, isOnline)
      coordinator.startMicCaptureService()
      p?.resolve(true)
    }
  }

  @ReactMethod
  fun stopCapture() {
    coordinator.stopCaptureService()
  }

  @ReactMethod
  fun setCaptureMuted(muted: Boolean) {
    coordinator.captureMuted = muted
    emitToJs("wj:capture", mapOf(
      "active" to coordinator.isCapturing,
      "muted" to muted,
      "sourceType" to coordinator.captureSourceType,
      "nowPlaying" to coordinator.captureNowPlaying,
    ))
  }

  @ReactMethod
  fun setInputGain(gain: Double) {
    coordinator.inputGain = gain.toFloat().coerceIn(0.5f, 4.0f)
  }

  @ReactMethod
  fun setCodec(codec: String, isOnline: Boolean) {
    coordinator.setCodec(codec, isOnline)
  }

  @ReactMethod
  fun setHostTargetLatency(ms: Int) {
    coordinator.targetLatencyMs = ms
    coordinator.player.targetLatencyMs = ms.toDouble()
    coordinator.sendJson(JSONObject().put("type", "host:target-latency").put("targetLatencyMs", ms))
  }

  @ReactMethod
  fun setHostMasterVolume(vol: Double) {
    val clamped = vol.coerceIn(0.0, 2.0)
    coordinator.player.masterVolume = clamped.toFloat()
    coordinator.sendJson(JSONObject().put("type", "host:master-volume").put("masterVolume", clamped))
  }

  @ReactMethod
  fun enableReceiverAudio() {
    coordinator.player.enable()
  }

  @ReactMethod
  fun disableReceiverAudio() {
    coordinator.player.disable()
  }

  @ReactMethod
  fun setReceiverMuted(muted: Boolean) {
    coordinator.player.muted = muted
  }

  @ReactMethod
  fun setReceiverVolume(vol: Double) {
    coordinator.player.volume = vol.toFloat().coerceIn(0f, 2.5f)
  }

  @ReactMethod
  fun setDeviceTrim(ms: Int) {
    coordinator.player.deviceTrimMs = ms.toDouble().coerceIn(-300.0, 300.0)
  }

  @ReactMethod
  fun setEq(bass: Double, mid: Double, treble: Double) {
    coordinator.player.setEq(bass.toFloat(), mid.toFloat(), treble.toFloat())
  }

  @ReactMethod
  fun sendChat(text: String) {
    val clean = text.trim()
    if (clean.isEmpty()) return
    coordinator.sendJson(JSONObject().put("type", "jam:chat").put("text", clean))
  }

  @ReactMethod
  fun sendReaction(emoji: String) {
    val clean = emoji.trim().ifEmpty { "🔥" }
    coordinator.sendJson(JSONObject().put("type", "jam:reaction").put("emoji", clean))
  }

  @ReactMethod
  fun scanQrCode(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "Activity unavailable")
      return
    }
    try {
      val options = GmsBarcodeScannerOptions.Builder()
        .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
        .enableAutoZoom()
        .build()
      val scanner = GmsBarcodeScanning.getClient(activity, options)
      scanner.startScan()
        .addOnSuccessListener { barcode ->
          promise.resolve(barcode.rawValue ?: "")
        }
        .addOnCanceledListener {
          promise.reject("CANCELLED", "QR scan cancelled")
        }
        .addOnFailureListener { err ->
          promise.reject("SCAN_FAILED", err.localizedMessage ?: "QR scanner unavailable on this device")
        }
    } catch (err: Exception) {
      promise.reject("SCAN_FAILED", err.localizedMessage ?: "QR scanner error")
    }
  }

  @ReactMethod
  fun getPref(key: String, promise: Promise) {
    promise.resolve(prefs.getString(key, "") ?: "")
  }

  @ReactMethod
  fun setPref(key: String, value: String) {
    prefs.edit().putString(key, value).apply()
  }

  @ReactMethod
  fun copyText(text: String) {
    val cb = reactCtx.getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
    cb.setPrimaryClip(android.content.ClipData.newPlainText("WaveJam", text))
  }

  private fun ensurePermissions(activity: Activity, onDone: (Boolean) -> Unit) {
    val needed = ArrayList<String>()
    if (ContextCompat.checkSelfPermission(reactCtx, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      needed.add(Manifest.permission.RECORD_AUDIO)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(reactCtx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      needed.add(Manifest.permission.POST_NOTIFICATIONS)
    }
    if (needed.isEmpty()) {
      onDone(true)
      return
    }
    val permActivity = activity as? PermissionAwareActivity
    if (permActivity == null) {
      onDone(false)
      return
    }
    permActivity.requestPermissions(
      needed.toTypedArray(),
      REQ_AUDIO_PERMISSIONS,
      PermissionListener { requestCode, _, grantResults ->
        if (requestCode == REQ_AUDIO_PERMISSIONS) {
          val ok = ContextCompat.checkSelfPermission(reactCtx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
          onDone(ok)
          true
        } else {
          false
        }
      }
    )
  }

  private fun emitToJs(eventName: String, data: Map<String, Any?>) {
    if (!reactCtx.hasActiveReactInstance()) return
    val map: WritableMap = Arguments.createMap()
    for ((k, v) in data) {
      when (v) {
        null -> map.putNull(k)
        is Boolean -> map.putBoolean(k, v)
        is Int -> map.putInt(k, v)
        is Long -> map.putDouble(k, v.toDouble())
        is Double -> map.putDouble(k, v)
        is Float -> map.putDouble(k, v.toDouble())
        is String -> map.putString(k, v)
        is List<*> -> {
          val arr = Arguments.createArray()
          for (item in v) {
            if (item is Number) arr.pushDouble(item.toDouble())
          }
          map.putArray(k, arr)
        }
      }
    }
    reactCtx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      ?.emit(eventName, map)
  }
}
