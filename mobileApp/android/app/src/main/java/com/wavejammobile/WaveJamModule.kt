package com.wavejammobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaMetadataRetriever
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class WaveJamModule(private val reactCtx: ReactApplicationContext) : ReactContextBaseJavaModule(reactCtx) {
  companion object {
    const val REQ_MEDIA_PROJECTION = 8041
    const val REQ_AUDIO_PERMISSIONS = 8042
    const val REQ_PICK_AUDIO_FILES = 8043
    const val REQ_PICK_AUDIO_FOLDER = 8044
    const val REQ_INSTALL_UNKNOWN_APPS = 8045
    const val REQ_SCAN_QR = 8046
    const val PREF_OFFLINE_FOLDER_URI = "wavejam_offline_folder_uri"
    private const val DEFAULT_RELEASE_MANIFEST_URL =
      "https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-release.json"
    private const val DEFAULT_GITHUB_API_RELEASE_URL =
      "https://api.github.com/repos/Anubhav-Akhil/waveJam/releases/latest"
    private const val DEFAULT_APK_DOWNLOAD_URL =
      "https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk"
  }

  private var pendingProjectionPromise: Promise? = null
  private var pendingMicPromise: Promise? = null
  private var pendingFilePickerPromise: Promise? = null
  private var pendingFolderPickerPromise: Promise? = null
  private var pendingQrPromise: Promise? = null
  private var pendingInstallApkUri: Uri? = null
  private var pendingInstallFilePath: String = ""
  private var pendingSysCodec: String = "adpcm"
  private var pendingSysOnline: Boolean = true
  private val downloadingUpdate = AtomicBoolean(false)
  private val manifestHttpClient by lazy {
    OkHttpClient.Builder()
      .followRedirects(true)
      .followSslRedirects(true)
      .retryOnConnectionFailure(true)
      .connectTimeout(8, TimeUnit.SECONDS)
      .readTimeout(10, TimeUnit.SECONDS)
      .build()
  }
  private val updateHttpClient by lazy {
    OkHttpClient.Builder()
      .followRedirects(true)
      .followSslRedirects(true)
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(90, TimeUnit.SECONDS)
      .build()
  }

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
      } else if (requestCode == REQ_PICK_AUDIO_FILES) {
        val promise = pendingFilePickerPromise
        pendingFilePickerPromise = null
        if (resultCode != Activity.RESULT_OK || data == null) {
          promise?.reject("CANCELLED", "Audio file selection was cancelled.")
          return
        }
        val uris = ArrayList<Uri>()
        val clip = data.clipData
        if (clip != null) {
          for (i in 0 until clip.itemCount) {
            clip.getItemAt(i)?.uri?.let { uris.add(it) }
          }
        } else {
          data.data?.let { uris.add(it) }
        }
        if (uris.isEmpty()) {
          promise?.reject("NO_FILES", "No audio files were selected.")
          return
        }
        val cr = reactCtx.contentResolver
        val arr = Arguments.createArray()
        for (u in uris) {
          try {
            cr.takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION)
          } catch (_: Exception) {
          }
          var displayName = "Offline Song"
          try {
            cr.query(u, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
              if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                  displayName = cursor.getString(idx) ?: displayName
                }
              }
            }
          } catch (_: Exception) {
          }
          val item = Arguments.createMap()
          item.putString("uri", u.toString())
          val meta = readAudioMetaMap(u)
          val id3Title = meta.title
          val fallbackName = displayName.replace(Regex("\\.[^.]+$"), "")
          item.putString("name", fallbackName)
          if (id3Title.isNotEmpty()) item.putString("title", id3Title)
          if (meta.artist.isNotEmpty()) item.putString("artist", meta.artist)
          if (meta.album.isNotEmpty()) item.putString("album", meta.album)
          if (meta.artworkUri.isNotEmpty()) item.putString("artworkUri", meta.artworkUri)
          if (meta.durationSec > 0.0) item.putDouble("durationSec", meta.durationSec)
          arr.pushMap(item)
        }
        promise?.resolve(arr)
      } else if (requestCode == REQ_PICK_AUDIO_FOLDER) {
        val promise = pendingFolderPickerPromise
        pendingFolderPickerPromise = null
        val treeUri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (treeUri == null) {
          promise?.reject("CANCELLED", "Music folder selection was cancelled.")
          return
        }
        try {
          reactCtx.contentResolver.takePersistableUriPermission(
            treeUri,
            Intent.FLAG_GRANT_READ_URI_PERMISSION
          )
        } catch (_: Exception) {
        }
        prefs.edit().putString(PREF_OFFLINE_FOLDER_URI, treeUri.toString()).apply()
        Thread({
          try {
            val arr = scanAudioTreeUri(treeUri)
            if (arr.size() == 0) {
              promise?.reject("NO_FILES", "No audio files found in that folder.")
            } else {
              promise?.resolve(arr)
            }
          } catch (err: Exception) {
            promise?.reject("FOLDER_ERR", err.localizedMessage ?: "Unable to read audio folder.")
          }
        }, "WaveJamFolderScan").start()
      } else if (requestCode == REQ_INSTALL_UNKNOWN_APPS) {
        val apkUri = pendingInstallApkUri
        val apkPath = pendingInstallFilePath
        pendingInstallApkUri = null
        pendingInstallFilePath = ""
        if (apkUri != null) {
          if (canInstallPackagesCompat()) {
            try {
              openApkInstallerIntent(apkUri)
              emitToJs("wj:update-progress", mapOf(
                "phase" to "installing",
                "progress" to 100,
                "filePath" to apkPath,
              ))
            } catch (err: Exception) {
              emitToJs("wj:update-progress", mapOf(
                "phase" to "error",
                "progress" to 100,
                "filePath" to apkPath,
                "message" to (err.localizedMessage ?: "Unable to launch package installer."),
              ))
            }
          } else {
            emitToJs("wj:update-progress", mapOf(
              "phase" to "permission_denied",
              "progress" to 100,
              "filePath" to apkPath,
              "message" to "Allow 'Install unknown apps' for waveJam to complete installation.",
            ))
          }
        }
      } else if (requestCode == REQ_SCAN_QR) {
        val promise = pendingQrPromise
        pendingQrPromise = null
        if (resultCode == Activity.RESULT_OK) {
          val raw = data?.getStringExtra(WaveJamQrScannerActivity.EXTRA_QR_TEXT)?.trim().orEmpty()
          if (raw.isNotEmpty()) {
            promise?.resolve(raw)
          } else {
            promise?.reject("SCAN_FAILED", "QR code was empty.")
          }
        } else {
          val errMsg = data?.getStringExtra(WaveJamQrScannerActivity.EXTRA_QR_ERROR)
          if (!errMsg.isNullOrBlank()) {
            promise?.reject("SCAN_FAILED", errMsg)
          } else {
            promise?.reject("CANCELLED", "QR scan cancelled")
          }
        }
      }
    }
  }

  private fun isSupportedAudioFile(name: String, mime: String?): Boolean {
    if (!mime.isNullOrBlank() && mime.startsWith("audio/", ignoreCase = true)) return true
    val lower = name.lowercase()
    return lower.endsWith(".mp3") ||
      lower.endsWith(".m4a") ||
      lower.endsWith(".aac") ||
      lower.endsWith(".wav") ||
      lower.endsWith(".flac") ||
      lower.endsWith(".ogg") ||
      lower.endsWith(".opus") ||
      lower.endsWith(".wma") ||
      lower.endsWith(".m4b") ||
      lower.endsWith(".aiff")
  }

  private fun scanAudioTreeUri(treeUri: Uri): WritableArray {
    val cr = reactCtx.contentResolver
    val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
    val queue = ArrayDeque<Pair<String, Int>>()
    val visited = HashSet<String>()
    val found = ArrayList<Pair<String, String>>()
    queue.add(rootDocId to 0)
    visited.add(rootDocId)

    val projection = arrayOf(
      DocumentsContract.Document.COLUMN_DOCUMENT_ID,
      DocumentsContract.Document.COLUMN_DISPLAY_NAME,
      DocumentsContract.Document.COLUMN_MIME_TYPE,
    )

    while (queue.isNotEmpty() && found.size < 500) {
      val (docId, depth) = queue.removeFirst()
      val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId)
      try {
        cr.query(childrenUri, projection, null, null, null)?.use { cursor ->
          val idCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
          val nameCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
          val mimeCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
          while (cursor.moveToNext() && found.size < 500) {
            val childId = if (idCol >= 0) cursor.getString(idCol) else null
            if (childId.isNullOrEmpty() || !visited.add(childId)) continue
            val rawName = if (nameCol >= 0) cursor.getString(nameCol) ?: "Audio" else "Audio"
            val mime = if (mimeCol >= 0) cursor.getString(mimeCol) else null
            if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
              if (depth < 4) queue.add(childId to (depth + 1))
            } else if (isSupportedAudioFile(rawName, mime)) {
              val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childId)
              val cleanName = rawName.replace(Regex("\\.[^.]+$"), "")
              found.add(docUri.toString() to cleanName)
            }
          }
        }
      } catch (_: Exception) {
      }
    }

    found.sortBy { it.second.lowercase() }
    val arr = Arguments.createArray()
    for ((uStr, cleanName) in found) {
      val item = Arguments.createMap()
      item.putString("uri", uStr)
      item.putString("name", cleanName)
      arr.pushMap(item)
    }
    return arr
  }

  init {
    reactCtx.addActivityEventListener(activityListener)
  }

  override fun getName(): String = "WaveJamNative"

  override fun invalidate() {
    reactCtx.removeActivityEventListener(activityListener)
    coordinator.partyController.release()
    coordinator.nsdBrowser.stopDiscovery()
    coordinator.localServer.stop()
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
    val isOnline = if (opts.hasKey("isOnline")) opts.getBoolean("isOnline") else true
    val lat = if (opts.hasKey("targetLatencyMs")) opts.getInt("targetLatencyMs") else if (isOnline) 260 else 0
    msg.put("targetLatencyMs", lat)
    coordinator.setCodec(codec, isOnline)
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
    coordinator.stopCaptureService(keepRoomAlive = false)
  }

  @ReactMethod
  fun closeRoom() {
    coordinator.stopCaptureService(keepRoomAlive = false)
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
    coordinator.stopCaptureService(keepRoomAlive = coordinator.roomCode != null)
  }

  @ReactMethod
  fun setUiForeground(foreground: Boolean) {
    coordinator.onUiForegroundChanged(foreground)
  }

  @ReactMethod
  fun setCaptureMuted(muted: Boolean) {
    coordinator.captureMuted = muted
    if (muted && (!coordinator.player.isEnabled() || coordinator.player.muted)) {
      coordinator.partyController.silence()
    }
    coordinator.refreshCaptureServiceMedia()
    coordinator.syncFloatingOverlay()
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
    coordinator.syncFloatingOverlay()
  }

  @ReactMethod
  fun setHostMemberSpatialMode(targetId: String, mode: String) {
    coordinator.setHostMemberSpatialMode(targetId, mode)
  }

  @ReactMethod
  fun setHostSpatialBatch(assignmentsMap: ReadableMap, preset: String) {
    val map = LinkedHashMap<String, String>()
    val iter = assignmentsMap.keySetIterator()
    while (iter.hasNextKey()) {
      val key = iter.nextKey()
      val valStr = assignmentsMap.getString(key)
      if (valStr != null) {
        map[key] = valStr
      }
    }
    coordinator.setHostSpatialBatch(map, preset)
  }

  @ReactMethod
  fun setMySpatialMode(mode: String) {
    coordinator.setMySpatialMode(mode)
  }

  @ReactMethod
  fun setAutoSync(enabled: Boolean, asHost: Boolean) {
    coordinator.setAutoSync(enabled, asHost)
  }

  @ReactMethod
  fun resyncNow() {
    coordinator.resyncNow()
  }

  @ReactMethod
  fun enableReceiverAudio() {
    coordinator.player.enable()
    coordinator.refreshCaptureServiceMedia()
    coordinator.syncFloatingOverlay()
  }

  @ReactMethod
  fun disableReceiverAudio() {
    coordinator.player.disable()
    if (!coordinator.isCapturing || coordinator.captureMuted) {
      coordinator.partyController.silence()
    }
    coordinator.refreshCaptureServiceMedia()
    coordinator.syncFloatingOverlay()
  }

  @ReactMethod
  fun setReceiverMuted(muted: Boolean) {
    coordinator.player.muted = muted
    if (muted && (!coordinator.isCapturing || coordinator.captureMuted)) {
      coordinator.partyController.silence()
    }
    coordinator.refreshCaptureServiceMedia()
    coordinator.syncFloatingOverlay()
  }

  @ReactMethod
  fun getPartyCapabilities(promise: Promise) {
    val caps = coordinator.partyController.getCapabilities()
    val map = Arguments.createMap()
    map.putBoolean("hasFlash", caps.hasFlash)
    map.putBoolean("hasHaptics", caps.hasHaptics)
    map.putBoolean("hasAmplitudeControl", caps.hasAmplitudeControl)
    promise.resolve(map)
  }

  @ReactMethod
  fun setPartyConfig(cfg: ReadableMap) {
    val enabled = if (cfg.hasKey("enabled")) cfg.getBoolean("enabled") else false
    val torch = if (cfg.hasKey("torchEnabled")) cfg.getBoolean("torchEnabled") else true
    val haptics = if (cfg.hasKey("hapticsEnabled")) cfg.getBoolean("hapticsEnabled") else true
    val screenGlow = if (cfg.hasKey("screenGlowEnabled")) cfg.getBoolean("screenGlowEnabled") else true
    val pattern = (if (cfg.hasKey("pattern")) cfg.getString("pattern") else null) ?: "beat"
    val sensitivity = if (cfg.hasKey("sensitivity")) cfg.getDouble("sensitivity").toInt() else 65
    val pulseMs = if (cfg.hasKey("pulseDurationMs")) cfg.getDouble("pulseDurationMs").toInt() else 65
    val strength = if (cfg.hasKey("hapticStrength")) cfg.getDouble("hapticStrength").toInt() else 80
    coordinator.partyController.configure(
      enabled = enabled,
      torch = torch,
      haptics = haptics,
      screenGlow = screenGlow,
      pattern = pattern,
      sensitivity = sensitivity,
      pulseMs = pulseMs,
      hapticStrength = strength,
    )
  }

  @ReactMethod
  fun isMediaListenerEnabled(promise: Promise) {
    promise.resolve(WaveJamNotificationListenerService.isNotificationAccessEnabled(reactCtx))
  }

  @ReactMethod
  fun openMediaListenerSettings(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.resolve(false)
      return
    }
    promise.resolve(WaveJamNotificationListenerService.openNotificationAccessSettings(activity))
  }

  @ReactMethod
  fun openAppInfoSettings(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.resolve(false)
      return
    }
    promise.resolve(WaveJamNotificationListenerService.openAppInfoSettings(activity))
  }

  @ReactMethod
  fun canDrawFloatingOverlay(promise: Promise) {
    promise.resolve(WaveJamFloatingOverlay.canDrawOverlays(reactCtx))
  }

  @ReactMethod
  fun openOverlaySettings(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.resolve(false)
      return
    }
    promise.resolve(WaveJamFloatingOverlay.openOverlayPermissionSettings(activity))
  }

  @ReactMethod
  fun setFloatingOverlayEnabled(enabled: Boolean) {
    coordinator.setFloatingOverlayEnabled(enabled)
  }

  @ReactMethod
  fun setFloatingOverlayTheme(isDark: Boolean) {
    coordinator.setFloatingOverlayTheme(isDark)
  }

  @ReactMethod
  fun setHostOverlayStyle(style: String) {
    coordinator.setHostOverlayStyle(style)
  }

  @ReactMethod
  fun setReceiverOverlayStyle(style: String) {
    coordinator.setReceiverOverlayStyle(style)
  }

  @ReactMethod
  fun setIslandCalibration(preset: String, offsetXdp: Double, offsetYdp: Double, widthDp: Double) {
    coordinator.setIslandCalibration(preset, offsetXdp.toFloat(), offsetYdp.toFloat(), widthDp.toFloat())
  }

  @ReactMethod
  fun getOverlayConfig(promise: Promise) {
    promise.resolve(toWritableMap(coordinator.getOverlayConfig()))
  }

  @ReactMethod
  fun startOverlayDemo(roleDemo: String, collapsed: Boolean, promise: Promise) {
    promise.resolve(coordinator.startOverlayDemo(roleDemo, collapsed))
  }

  @ReactMethod
  fun stopOverlayDemo() {
    coordinator.stopOverlayDemo()
  }

  @ReactMethod
  fun getDetectedMediaMetadata(promise: Promise) {
    val enabled = WaveJamNotificationListenerService.isNotificationAccessEnabled(reactCtx)
    if (enabled) {
      WaveJamNotificationListenerService.refreshNow(reactCtx)
    }
    val snap = coordinator.externalMediaSnapshot ?: WaveJamNotificationListenerService.latestSnapshot
    val map = Arguments.createMap()
    map.putBoolean("enabled", enabled)
    map.putString("title", snap?.title ?: "")
    map.putString("artist", snap?.artist ?: "")
    map.putString("album", snap?.album ?: "")
    map.putString("sourceApp", snap?.sourceApp ?: "")
    map.putBoolean("playing", snap?.playing ?: false)
    map.putString("formatted", snap?.formatNowPlaying() ?: "")
    map.putString("artworkUri", snap?.artworkUri ?: "")
    promise.resolve(map)
  }

  @ReactMethod
  fun setReceiverVolume(vol: Double) {
    coordinator.player.volume = vol.toFloat().coerceIn(0f, 2.5f)
    coordinator.syncFloatingOverlay()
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
    activity.runOnUiThread {
      try {
        pendingQrPromise?.reject("CANCELLED", "QR scan cancelled")
        pendingQrPromise = promise
        val intent = Intent(activity, WaveJamQrScannerActivity::class.java)
        activity.startActivityForResult(intent, REQ_SCAN_QR)
      } catch (err: Exception) {
        pendingQrPromise = null
        promise.reject("SCAN_FAILED", err.localizedMessage ?: "QR scanner unavailable on this device")
      }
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

  // --- Offline Wi-Fi / Hotspot Mode & Offline Song Streaming ---

  @ReactMethod
  fun startOfflineServer(preferredPort: Int, promise: Promise) {
    try {
      val boundPort = coordinator.localServer.start(if (preferredPort > 0) preferredPort else 3000)
      val ips = coordinator.localServer.getLocalIpAddresses()
      val res = Arguments.createMap()
      res.putInt("port", boundPort)
      res.putArray("ips", toWritableArray(ips))
      promise.resolve(res)
    } catch (err: Exception) {
      promise.reject("OFFLINE_SERVER_ERR", err.localizedMessage ?: "Unable to start offline hotspot server.")
    }
  }

  @ReactMethod
  fun stopOfflineServer() {
    coordinator.localServer.stop()
  }

  @ReactMethod
  fun getOfflineIps(promise: Promise) {
    val ips = coordinator.localServer.getLocalIpAddresses()
    promise.resolve(toWritableArray(ips))
  }

  @ReactMethod
  fun getSuggestedOfflineIps(promise: Promise) {
    val ips = coordinator.nsdBrowser.getSuggestedHostIps()
    promise.resolve(toWritableArray(ips))
  }

  @ReactMethod
  fun startOfflineDiscovery() {
    coordinator.nsdBrowser.startDiscovery()
  }

  @ReactMethod
  fun stopOfflineDiscovery() {
    coordinator.nsdBrowser.stopDiscovery()
  }

  @ReactMethod
  fun pickOfflineAudioFiles(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "App UI is not active.")
      return
    }
    pendingFilePickerPromise = promise
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = "audio/*"
      putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
    }
    try {
      activity.startActivityForResult(intent, REQ_PICK_AUDIO_FILES)
    } catch (err: Exception) {
      pendingFilePickerPromise = null
      promise.reject("PICKER_ERR", err.localizedMessage ?: "Unable to open audio file picker.")
    }
  }

  @ReactMethod
  fun pickOfflineAudioFolder(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "App UI is not active.")
      return
    }
    pendingFolderPickerPromise = promise
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
    }
    try {
      activity.startActivityForResult(intent, REQ_PICK_AUDIO_FOLDER)
    } catch (err: Exception) {
      pendingFolderPickerPromise = null
      promise.reject("FOLDER_ERR", err.localizedMessage ?: "Unable to open folder picker.")
    }
  }

  @ReactMethod
  fun loadSavedOfflineFolder(promise: Promise) {
    val saved = prefs.getString(PREF_OFFLINE_FOLDER_URI, "") ?: ""
    if (saved.isBlank()) {
      val res = Arguments.createMap()
      res.putString("folderUri", "")
      res.putArray("tracks", Arguments.createArray())
      promise.resolve(res)
      return
    }
    Thread({
      try {
        val arr = scanAudioTreeUri(Uri.parse(saved))
        val res = Arguments.createMap()
        res.putString("folderUri", saved)
        res.putArray("tracks", arr)
        promise.resolve(res)
      } catch (_: Exception) {
        val res = Arguments.createMap()
        res.putString("folderUri", "")
        res.putArray("tracks", Arguments.createArray())
        promise.resolve(res)
      }
    }, "WaveJamFolderReload").start()
  }

  private data class AudioTrackMeta(
    val durationSec: Double,
    val title: String,
    val artist: String,
    val album: String,
    val artworkUri: String,
  )

  private fun readAudioMetaMap(uri: Uri): AudioTrackMeta {
    val mmr = MediaMetadataRetriever()
    return try {
      mmr.setDataSource(reactCtx, uri)
      val rawDur = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
      val ms = rawDur?.toDoubleOrNull() ?: 0.0
      val durSec = if (ms > 0.0 && ms.isFinite()) ms / 1000.0 else 0.0
      val title = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)?.trim().orEmpty()
      val artist = (
        mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST)
          ?: mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST)
          ?: ""
        ).trim()
      val album = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM)?.trim().orEmpty()
      var artUri = ""
      val artBytes = mmr.embeddedPicture
      if (artBytes != null && artBytes.isNotEmpty()) {
        val opts = android.graphics.BitmapFactory.Options().apply { inSampleSize = 4 }
        val decoded = android.graphics.BitmapFactory.decodeByteArray(artBytes, 0, artBytes.size, opts)
        if (decoded != null) {
          artUri = WaveJamNotificationListenerService.bitmapToCompactDataUri(decoded, maxDim = 112, quality = 68)
          if (!decoded.isRecycled) decoded.recycle()
        }
      }
      AudioTrackMeta(durSec, title, artist, album, artUri)
    } catch (_: Exception) {
      AudioTrackMeta(0.0, "", "", "", "")
    } finally {
      try {
        mmr.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun readAudioDurationSec(uri: Uri): Double = readAudioMetaMap(uri).durationSec

  @ReactMethod
  fun getOfflineTrackDurations(uris: ReadableArray, promise: Promise) {
    val targets = ArrayList<String>(uris.size())
    for (i in 0 until uris.size()) {
      val s = uris.getString(i)
      if (!s.isNullOrBlank()) targets.add(s)
    }
    if (targets.isEmpty()) {
      promise.resolve(Arguments.createMap())
      return
    }
    Thread({
      val map = Arguments.createMap()
      for (uStr in targets) {
        val dur = readAudioDurationSec(Uri.parse(uStr))
        if (dur > 0.0) {
          map.putDouble(uStr, dur)
        }
      }
      promise.resolve(map)
    }, "WaveJamTrackDurations").start()
  }

  @ReactMethod
  fun getOfflineTrackMetadata(uris: ReadableArray, promise: Promise) {
    val targets = ArrayList<String>(uris.size())
    for (i in 0 until uris.size()) {
      val s = uris.getString(i)
      if (!s.isNullOrBlank()) targets.add(s)
    }
    if (targets.isEmpty()) {
      promise.resolve(Arguments.createMap())
      return
    }
    Thread({
      val map = Arguments.createMap()
      for (uStr in targets) {
        val meta = readAudioMetaMap(Uri.parse(uStr))
        if (meta.durationSec > 0.0 || meta.title.isNotEmpty() || meta.artist.isNotEmpty() || meta.artworkUri.isNotEmpty()) {
          val entry = Arguments.createMap()
          if (meta.durationSec > 0.0) entry.putDouble("durationSec", meta.durationSec)
          if (meta.title.isNotEmpty()) entry.putString("title", meta.title)
          if (meta.artist.isNotEmpty()) entry.putString("artist", meta.artist)
          if (meta.album.isNotEmpty()) entry.putString("album", meta.album)
          if (meta.artworkUri.isNotEmpty()) entry.putString("artworkUri", meta.artworkUri)
          map.putMap(uStr, entry)
        }
      }
      promise.resolve(map)
    }, "WaveJamTrackMeta").start()
  }

  @ReactMethod
  fun startOfflineFileStream(uri: String, title: String, codec: String, hostSpeaker: Boolean, promise: Promise) {
    coordinator.setHostFileMonitorEnabled(hostSpeaker)
    coordinator.setCodec(codec, false)
    val activity = reactCtx.currentActivity
    val permAct = activity as? PermissionAwareActivity
    if (permAct != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(reactCtx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      permAct.requestPermissions(
        arrayOf(Manifest.permission.POST_NOTIFICATIONS),
        REQ_AUDIO_PERMISSIONS,
        PermissionListener { reqCode, _, _ ->
          if (reqCode == REQ_AUDIO_PERMISSIONS) {
            coordinator.startFileCaptureService(uri, title)
            promise.resolve(true)
            true
          } else {
            false
          }
        }
      )
      return
    }
    coordinator.startFileCaptureService(uri, title)
    promise.resolve(true)
  }

  @ReactMethod
  fun setOfflineFilePaused(paused: Boolean) {
    coordinator.setFilePaused(paused)
  }

  @ReactMethod
  fun seekOfflineFile(seconds: Double) {
    coordinator.seekFileSeconds(seconds)
  }

  @ReactMethod
  fun setHostFileMonitor(enabled: Boolean) {
    coordinator.setHostFileMonitorEnabled(enabled)
  }

  // --- In-App Update Checker, Downloader & Self-Installer ---

  private fun getInstalledVersionPair(): Pair<Long, String> {
    return try {
      val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        reactCtx.packageManager.getPackageInfo(reactCtx.packageName, PackageManager.PackageInfoFlags.of(0))
      } else {
        @Suppress("DEPRECATION")
        reactCtx.packageManager.getPackageInfo(reactCtx.packageName, 0)
      }
      val code = PackageInfoCompat.getLongVersionCode(info)
      val name = info.versionName ?: "1.0"
      code to name
    } catch (_: Exception) {
      1L to "1.0"
    }
  }

  private fun canInstallPackagesCompat(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        reactCtx.packageManager.canRequestPackageInstalls()
      } catch (_: Exception) {
        true
      }
    } else {
      true
    }
  }

  private fun fetchReleaseJson(url: String): JSONObject? {
    return try {
      val req = Request.Builder()
        .url(url)
        .header("Accept", "application/json")
        .header("Cache-Control", "no-cache")
        .header("User-Agent", "waveJam-Android")
        .build()
      manifestHttpClient.newCall(req).execute().use { resp ->
        if (!resp.isSuccessful) return null
        val raw = resp.body?.string() ?: return null
        JSONObject(raw)
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun fetchGitHubApiReleaseFallback(): JSONObject? {
    val apiObj = fetchReleaseJson(DEFAULT_GITHUB_API_RELEASE_URL) ?: return null
    val tag = apiObj.optString("tag_name", "").trim()
    val cleanVer = tag.removePrefix("v").removePrefix("V")
    val match = Regex("(\\d+)\\s*$").find(cleanVer) ?: return null
    val verCode = match.groupValues[1].toLongOrNull() ?: return null
    var dlUrl = DEFAULT_APK_DOWNLOAD_URL
    var apkSize: Long? = null
    var arm64Url: String? = null
    var arm64Size: Long? = null
    var armv7Url: String? = null
    var armv7Size: Long? = null
    val assets = apiObj.optJSONArray("assets")
    if (assets != null) {
      for (i in 0 until assets.length()) {
        val asset = assets.optJSONObject(i) ?: continue
        val aName = asset.optString("name", "")
        if (!aName.endsWith(".apk", ignoreCase = true)) continue
        val u = asset.optString("browser_download_url", "").trim()
        val sz = asset.optLong("size", 0L).let { if (it > 0L) it else null }
        when {
          aName.contains("arm64", ignoreCase = true) && u.startsWith("https://", ignoreCase = true) -> {
            arm64Url = u
            arm64Size = sz
          }
          aName.contains("armv7", ignoreCase = true) && u.startsWith("https://", ignoreCase = true) -> {
            armv7Url = u
            armv7Size = sz
          }
          else -> {
            if (u.startsWith("https://", ignoreCase = true)) dlUrl = u
            if (sz != null) apkSize = sz
          }
        }
      }
    }
    return JSONObject().apply {
      put("versionCode", verCode)
      put("versionName", cleanVer.ifBlank { "1.0.$verCode" })
      put("downloadUrl", dlUrl)
      if (apkSize != null) put("sizeBytes", apkSize)
      if (arm64Url != null) put("arm64DownloadUrl", arm64Url)
      if (arm64Size != null) put("arm64SizeBytes", arm64Size)
      if (armv7Url != null) put("armv7DownloadUrl", armv7Url)
      if (armv7Size != null) put("armv7SizeBytes", armv7Size)
      put("notes", apiObj.optString("body", "").ifBlank { apiObj.optString("name", "Performance & sync improvements") })
      put("publishedAt", apiObj.optString("published_at", ""))
      put("source", "github-api")
    }
  }

  private fun openApkInstallerIntent(apkUri: Uri) {
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(apkUri, "application/vnd.android.package-archive")
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    reactCtx.startActivity(intent)
  }

  private fun installApkUriOrRequestPermission(apkUri: Uri, filePath: String): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !canInstallPackagesCompat()) {
      pendingInstallApkUri = apkUri
      pendingInstallFilePath = filePath
      emitToJs("wj:update-progress", mapOf(
        "phase" to "needs_permission",
        "progress" to 100,
        "filePath" to filePath,
        "message" to "Enable 'Allow from this source' for waveJam, then return to install.",
      ))
      val settingsIntent = Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:${reactCtx.packageName}")
      )
      val activity = reactCtx.currentActivity
      if (activity != null) {
        activity.startActivityForResult(settingsIntent, REQ_INSTALL_UNKNOWN_APPS)
      } else {
        settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        reactCtx.startActivity(settingsIntent)
      }
      return "needs_permission"
    }
    openApkInstallerIntent(apkUri)
    emitToJs("wj:update-progress", mapOf(
      "phase" to "installing",
      "progress" to 100,
      "filePath" to filePath,
    ))
    return "installing"
  }

  @ReactMethod
  fun getAppVersionInfo(promise: Promise) {
    val (code, name) = getInstalledVersionPair()
    val map = Arguments.createMap()
    map.putInt("versionCode", code.toInt())
    map.putString("versionName", name)
    map.putString("packageName", reactCtx.packageName)
    map.putBoolean("canInstall", canInstallPackagesCompat())
    promise.resolve(map)
  }

  @ReactMethod
  fun checkAppUpdate(serverUrl: String, forceRefresh: Boolean, promise: Promise) {
    Thread({
      try {
        val (curCode, curName) = getInstalledVersionPair()
        val cleanServer = serverUrl.trim().trimEnd('/')
        val isUsableHttp = cleanServer.startsWith("https://", ignoreCase = true) ||
          (cleanServer.startsWith("http://", ignoreCase = true) && !cleanServer.contains("127.0.0.1"))

        val serverJsonRef = AtomicReference<JSONObject?>(null)
        val ghJsonRef = AtomicReference<JSONObject?>(null)

        val serverThread = if (isUsableHttp) {
          Thread({
            val qs = "?refresh=1"
            val parsed = fetchReleaseJson("$cleanServer/api/app/latest$qs")
            if (parsed != null && parsed.optLong("versionCode", 0L) > 0L) {
              serverJsonRef.set(parsed)
            }
          }, "WaveJamUpdateSrv").apply { start() }
        } else null

        val ghThread = Thread({
          val ghUrl = if (forceRefresh) {
            "$DEFAULT_RELEASE_MANIFEST_URL?t=${System.currentTimeMillis()}"
          } else {
            DEFAULT_RELEASE_MANIFEST_URL
          }
          val parsed = fetchReleaseJson(ghUrl)
          if (parsed != null && parsed.optLong("versionCode", 0L) > 0L) {
            ghJsonRef.set(parsed)
          }
        }, "WaveJamUpdateGh").apply { start() }

        ghThread.join(11000L)
        serverThread?.join(if (ghJsonRef.get() != null) 1500L else 11000L)

        var bestJson: JSONObject? = null
        var bestBase = ""
        val sObj = serverJsonRef.get()
        val gObj = ghJsonRef.get()
        if (sObj != null && (gObj == null || sObj.optLong("versionCode", 0L) > gObj.optLong("versionCode", 0L))) {
          bestJson = sObj
          bestBase = cleanServer
        } else if (gObj != null) {
          bestJson = gObj
          bestBase = ""
        }

        if (bestJson == null) {
          bestJson = fetchGitHubApiReleaseFallback()
          bestBase = ""
        }

        if (bestJson == null) {
          promise.reject("UPDATE_CHECK_FAILED", "Unable to reach waveJam update server right now.")
          return@Thread
        }

        val latestCode = bestJson.optLong("versionCode", curCode)
        val latestName = bestJson.optString("versionName", curName).ifBlank { curName }
        val abis = Build.SUPPORTED_ABIS?.toList() ?: emptyList()
        val prefersArm64 = abis.any { it.equals("arm64-v8a", ignoreCase = true) }
        val prefersArmv7 = !prefersArm64 && abis.any { it.equals("armeabi-v7a", ignoreCase = true) }
        val arm64Url = bestJson.optString("arm64DownloadUrl", "").trim()
        val armv7Url = bestJson.optString("armv7DownloadUrl", "").trim()

        var rawDl = when {
          prefersArm64 && arm64Url.startsWith("http", ignoreCase = true) -> arm64Url
          prefersArmv7 && armv7Url.startsWith("http", ignoreCase = true) -> armv7Url
          else -> bestJson.optString("downloadUrl", "").trim()
        }
        if (rawDl.isBlank() && bestJson.has("downloadPath") && bestBase.isNotEmpty()) {
          val suffix = when {
            prefersArm64 -> "&arch=arm64"
            prefersArmv7 -> "&arch=armv7"
            else -> ""
          }
          rawDl = "$bestBase${bestJson.optString("downloadPath")}?v=$latestName$suffix"
        }
        if (!rawDl.startsWith("http://", ignoreCase = true) && !rawDl.startsWith("https://", ignoreCase = true)) {
          rawDl = DEFAULT_APK_DOWNLOAD_URL
        }

        val pickedSize = when {
          prefersArm64 && bestJson.optLong("arm64SizeBytes", 0L) > 0L -> bestJson.optLong("arm64SizeBytes")
          prefersArmv7 && bestJson.optLong("armv7SizeBytes", 0L) > 0L -> bestJson.optLong("armv7SizeBytes")
          else -> bestJson.optLong("sizeBytes", -1L)
        }

        val res = Arguments.createMap()
        res.putBoolean("ok", true)
        res.putBoolean("hasUpdate", latestCode > curCode)
        res.putInt("currentVersionCode", curCode.toInt())
        res.putString("currentVersionName", curName)
        res.putInt("latestVersionCode", latestCode.toInt())
        res.putString("latestVersionName", latestName)
        res.putString("downloadUrl", rawDl)
        if (pickedSize > 0L) {
          res.putDouble("sizeBytes", pickedSize.toDouble())
        } else {
          res.putNull("sizeBytes")
        }
        res.putString("notes", bestJson.optString("notes", "Performance & sync improvements"))
        if (bestJson.has("publishedAt") && !bestJson.isNull("publishedAt")) {
          res.putString("publishedAt", bestJson.optString("publishedAt"))
        } else {
          res.putNull("publishedAt")
        }
        res.putBoolean("canInstall", canInstallPackagesCompat())
        promise.resolve(res)
      } catch (err: Exception) {
        promise.reject("UPDATE_CHECK_FAILED", err.localizedMessage ?: "Unable to check waveJam updates.")
      }
    }, "WaveJamUpdateCheck").start()
  }

  @ReactMethod
  fun downloadAndInstallUpdate(downloadUrl: String, versionName: String, promise: Promise) {
    val cleanUrl = downloadUrl.trim()
    if (!cleanUrl.startsWith("https://", ignoreCase = true) && !cleanUrl.startsWith("http://", ignoreCase = true)) {
      promise.reject("INVALID_URL", "Invalid APK update download URL.")
      return
    }
    if (!downloadingUpdate.compareAndSet(false, true)) {
      promise.reject("ALREADY_DOWNLOADING", "An update download is already in progress.")
      return
    }

    Thread({
      try {
        val updatesDir = File(reactCtx.cacheDir, "updates").apply { mkdirs() }
        updatesDir.listFiles()?.forEach { old ->
          if (old.isFile && old.name.endsWith(".apk")) {
            try { old.delete() } catch (_: Exception) {}
          }
        }

        val safeVer = versionName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "latest" }
        val apkFile = File(updatesDir, "waveJam-update-$safeVer.apk")

        emitToJs("wj:update-progress", mapOf(
          "phase" to "downloading",
          "progress" to 0,
          "downloadedBytes" to 0.0,
          "totalBytes" to 0.0,
        ))

        val req = Request.Builder()
          .url(cleanUrl)
          .header("User-Agent", "waveJam-Android")
          .build()

        updateHttpClient.newCall(req).execute().use { resp ->
          if (!resp.isSuccessful) {
            throw IllegalStateException("Download failed (HTTP ${resp.code})")
          }
          val body = resp.body ?: throw IllegalStateException("Empty update response")
          val totalBytes = body.contentLength()
          val buf = ByteArray(16 * 1024)
          var downloaded = 0L
          var lastEmitAt = 0L
          var lastPct = -1

          body.byteStream().use { input ->
            FileOutputStream(apkFile).use { output ->
              while (true) {
                val n = input.read(buf)
                if (n == -1) break
                output.write(buf, 0, n)
                downloaded += n
                val pct = if (totalBytes > 0L) ((downloaded * 100L) / totalBytes).toInt().coerceIn(0, 99) else 0
                val now = System.currentTimeMillis()
                if (now - lastEmitAt >= 90L || pct - lastPct >= 2) {
                  lastEmitAt = now
                  lastPct = pct
                  emitToJs("wj:update-progress", mapOf(
                    "phase" to "downloading",
                    "progress" to pct,
                    "downloadedBytes" to downloaded.toDouble(),
                    "totalBytes" to if (totalBytes > 0L) totalBytes.toDouble() else 0.0,
                  ))
                }
              }
              output.flush()
            }
          }
        }

        emitToJs("wj:update-progress", mapOf(
          "phase" to "verifying",
          "progress" to 100,
          "filePath" to apkFile.absolutePath,
        ))

        if (!apkFile.exists() || apkFile.length() < 65536L) {
          throw IllegalStateException("Downloaded APK appears incomplete.")
        }
        val header = ByteArray(2)
        apkFile.inputStream().use { ins ->
          if (ins.read(header) != 2 || header[0] != 0x50.toByte() || header[1] != 0x4B.toByte()) {
            throw IllegalStateException("Downloaded file is not a valid Android APK package.")
          }
        }

        val apkUri = FileProvider.getUriForFile(
          reactCtx,
          "${reactCtx.packageName}.fileprovider",
          apkFile
        )
        val status = installApkUriOrRequestPermission(apkUri, apkFile.absolutePath)
        val res = Arguments.createMap()
        res.putString("status", status)
        res.putString("filePath", apkFile.absolutePath)
        promise.resolve(res)
      } catch (err: Exception) {
        val msg = err.localizedMessage ?: "Failed to download app update."
        emitToJs("wj:update-progress", mapOf(
          "phase" to "error",
          "progress" to 0,
          "message" to msg,
        ))
        promise.reject("UPDATE_DOWNLOAD_ERR", msg)
      } finally {
        downloadingUpdate.set(false)
      }
    }, "WaveJamApkDownloader").start()
  }

  @ReactMethod
  fun installDownloadedUpdate(filePath: String, promise: Promise) {
    try {
      val file = File(filePath)
      val updatesDir = File(reactCtx.cacheDir, "updates").canonicalFile
      if (!file.exists() || !file.canonicalPath.startsWith(updatesDir.canonicalPath)) {
        promise.reject("APK_MISSING", "Downloaded update file was not found. Please download again.")
        return
      }
      val apkUri = FileProvider.getUriForFile(
        reactCtx,
        "${reactCtx.packageName}.fileprovider",
        file
      )
      val status = installApkUriOrRequestPermission(apkUri, file.absolutePath)
      val res = Arguments.createMap()
      res.putString("status", status)
      res.putString("filePath", file.absolutePath)
      promise.resolve(res)
    } catch (err: Exception) {
      promise.reject("INSTALL_ERR", err.localizedMessage ?: "Unable to open APK installer.")
    }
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
    try {
      if (!reactCtx.hasActiveReactInstance()) return
      reactCtx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        ?.emit(eventName, toWritableMap(data))
    } catch (_: Throwable) {
    }
  }

  private fun toWritableMap(data: Map<*, *>): WritableMap {
    val map: WritableMap = Arguments.createMap()
    for ((rawKey, v) in data) {
      val k = rawKey?.toString() ?: continue
      when (v) {
        null -> map.putNull(k)
        is Boolean -> map.putBoolean(k, v)
        is Int -> map.putInt(k, v)
        is Long -> map.putDouble(k, v.toDouble())
        is Double -> map.putDouble(k, v)
        is Float -> map.putDouble(k, v.toDouble())
        is String -> map.putString(k, v)
        is FloatArray -> {
          val arr = Arguments.createArray()
          for (f in v) arr.pushDouble(f.toDouble())
          map.putArray(k, arr)
        }
        is DoubleArray -> {
          val arr = Arguments.createArray()
          for (d in v) arr.pushDouble(d)
          map.putArray(k, arr)
        }
        is Map<*, *> -> map.putMap(k, toWritableMap(v))
        is List<*> -> map.putArray(k, toWritableArray(v))
      }
    }
    return map
  }

  private fun toWritableArray(items: List<*>): WritableArray {
    val arr = Arguments.createArray()
    for (item in items) {
      when (item) {
        null -> arr.pushNull()
        is Boolean -> arr.pushBoolean(item)
        is Int -> arr.pushInt(item)
        is Long -> arr.pushDouble(item.toDouble())
        is Double -> arr.pushDouble(item)
        is Float -> arr.pushDouble(item.toDouble())
        is String -> arr.pushString(item)
        is Map<*, *> -> arr.pushMap(toWritableMap(item))
        is List<*> -> arr.pushArray(toWritableArray(item))
      }
    }
    return arr
  }
}
