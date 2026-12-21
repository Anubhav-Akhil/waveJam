package com.wavejammobile

import android.app.Activity
import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Base64
import androidx.core.app.NotificationManagerCompat
import java.io.ByteArrayOutputStream

/**
 * Listens to active Android MediaSessions and media transport notifications from external apps
 * (Spotify, YouTube Music, Apple Music, JioSaavn, browser media, etc.) so Whole-Device Audio
 * broadcasts display real Song Name & Artist on the Host UI, Lock Screen, and all Receivers.
 */
class WaveJamNotificationListenerService : NotificationListenerService() {
  data class MediaSnapshot(
    val title: String,
    val artist: String,
    val album: String,
    val sourceApp: String,
    val playing: Boolean,
    val artwork: Bitmap? = null,
    val artworkUri: String = "",
  ) {
    fun formatNowPlaying(): String {
      return when {
        title.isNotBlank() && artist.isNotBlank() -> "$title — $artist"
        title.isNotBlank() -> title
        else -> ""
      }
    }
  }

  companion object {
    @Volatile var activeInstance: WaveJamNotificationListenerService? = null
      private set
    @Volatile var latestSnapshot: MediaSnapshot? = null
      private set

    fun componentName(context: Context): ComponentName =
      ComponentName(context.applicationContext, WaveJamNotificationListenerService::class.java)

    fun isNotificationAccessEnabled(context: Context): Boolean {
      return try {
        if (NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)) {
          return true
        }
        val flat = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners") ?: ""
        val cn = componentName(context)
        flat.contains(cn.flattenToString()) || flat.contains(cn.flattenToShortString())
      } catch (_: Exception) {
        false
      }
    }

    fun openNotificationAccessSettings(activity: Activity): Boolean {
      val cn = componentName(activity)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        try {
          val detail = Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS).apply {
            putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, cn.flattenToString())
          }
          activity.startActivity(detail)
          return true
        } catch (_: Exception) {
        }
      }
      return try {
        activity.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        true
      } catch (_: Exception) {
        false
      }
    }

    fun openAppInfoSettings(activity: Activity): Boolean {
      return try {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
          data = Uri.fromParts("package", activity.packageName, null)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(intent)
        true
      } catch (_: Exception) {
        false
      }
    }

    fun refreshNow(context: Context) {
      val inst = activeInstance
      if (inst != null) {
        inst.scheduleRefresh(immediate = true)
        return
      }
      if (!isNotificationAccessEnabled(context)) return
      try {
        val msm = context.applicationContext.getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager
          ?: return
        val list = msm.getActiveSessions(componentName(context))
        val snap = extractFromControllers(context.applicationContext, list) ?: return
        publishSnapshot(snap)
      } catch (_: Exception) {
      }
    }

    private fun resolveAppLabel(context: Context, pkg: String?): String {
      if (pkg.isNullOrBlank()) return ""
      return try {
        val pm = context.packageManager
        val info = pm.getApplicationInfo(pkg, 0)
        pm.getApplicationLabel(info)?.toString()?.trim() ?: ""
      } catch (_: Exception) {
        ""
      }
    }

    fun bitmapToCompactDataUri(bmp: Bitmap?, maxDim: Int = 112, quality: Int = 70): String {
      if (bmp == null || bmp.isRecycled) return ""
      return try {
        val w = bmp.width
        val h = bmp.height
        if (w <= 0 || h <= 0) return ""
        val scaled = if (w > maxDim || h > maxDim) {
          val ratio = maxDim.toFloat() / maxOf(w, h).toFloat()
          Bitmap.createScaledBitmap(bmp, (w * ratio).toInt().coerceAtLeast(1), (h * ratio).toInt().coerceAtLeast(1), true)
        } else bmp
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, quality, baos)
        val bytes = baos.toByteArray()
        if (bytes.isEmpty() || bytes.size > 18000) return ""
        "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
      } catch (_: Exception) {
        ""
      }
    }

    private fun downscaleArtwork(bmp: Bitmap?): Bitmap? {
      if (bmp == null || bmp.isRecycled) return null
      val maxDim = 256
      val w = bmp.width
      val h = bmp.height
      if (w <= 0 || h <= 0) return null
      if (w <= maxDim && h <= maxDim) return bmp
      return try {
        val ratio = maxDim.toFloat() / maxOf(w, h).toFloat()
        Bitmap.createScaledBitmap(bmp, (w * ratio).toInt().coerceAtLeast(1), (h * ratio).toInt().coerceAtLeast(1), true)
      } catch (_: Exception) {
        null
      }
    }

    private fun extractFromControllers(
      context: Context,
      controllers: List<MediaController>?,
    ): MediaSnapshot? {
      if (controllers.isNullOrEmpty()) return null
      val candidates = controllers.filter { it.packageName != context.packageName }
      if (candidates.isEmpty()) return null

      var bestSnap: MediaSnapshot? = null
      var bestPlaying = false
      for (ctrl in candidates) {
        val meta = try { ctrl.metadata } catch (_: Exception) { null } ?: continue
        val title = (
          meta.getString(MediaMetadata.METADATA_KEY_TITLE)
            ?: meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE)
            ?: ""
          ).trim()
        if (title.isBlank()) continue
        val artist = (
          meta.getString(MediaMetadata.METADATA_KEY_ARTIST)
            ?: meta.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST)
            ?: meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE)
            ?: ""
          ).trim()
        val album = (meta.getString(MediaMetadata.METADATA_KEY_ALBUM) ?: "").trim()
        val state = try { ctrl.playbackState?.state } catch (_: Exception) { null }
        val isPlaying = state == PlaybackState.STATE_PLAYING || state == PlaybackState.STATE_BUFFERING
        val art = downscaleArtwork(
          meta.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART)
            ?: meta.getBitmap(MediaMetadata.METADATA_KEY_ART)
            ?: meta.getBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON)
        )
        val artUri = bitmapToCompactDataUri(art)
        val snap = MediaSnapshot(
          title = title,
          artist = artist,
          album = album,
          sourceApp = resolveAppLabel(context, ctrl.packageName),
          playing = isPlaying,
          artwork = art,
          artworkUri = artUri,
        )
        if (isPlaying && !bestPlaying) {
          bestSnap = snap
          bestPlaying = true
          break
        } else if (bestSnap == null) {
          bestSnap = snap
        }
      }
      return bestSnap
    }

    private fun publishSnapshot(snapshot: MediaSnapshot?) {
      latestSnapshot = snapshot
      if (snapshot != null && snapshot.title.isNotBlank()) {
        WaveJamCoordinator.shared?.onExternalMediaChanged(snapshot)
      }
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var sessionMgr: MediaSessionManager? = null
  private val trackedControllers = mutableListOf<MediaController>()
  private var lastEmittedKey = ""

  private val controllerCb = object : MediaController.Callback() {
    override fun onMetadataChanged(metadata: MediaMetadata?) {
      scheduleRefresh(immediate = false)
    }

    override fun onPlaybackStateChanged(state: PlaybackState?) {
      scheduleRefresh(immediate = false)
    }
  }

  private val sessionsChangedListener =
    MediaSessionManager.OnActiveSessionsChangedListener { controllers ->
      syncControllerCallbacks(controllers)
      scheduleRefresh(immediate = false)
    }

  private val refreshRunnable = Runnable {
    performRefresh()
  }

  override fun onListenerConnected() {
    super.onListenerConnected()
    activeInstance = this
    try {
      val msm = getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager
      sessionMgr = msm
      val cn = componentName(this)
      msm?.addOnActiveSessionsChangedListener(sessionsChangedListener, cn, mainHandler)
      val active = msm?.getActiveSessions(cn)
      syncControllerCallbacks(active)
    } catch (_: Exception) {
    }
    scheduleRefresh(immediate = true)
  }

  override fun onListenerDisconnected() {
    cleanupControllerCallbacks()
    try {
      sessionMgr?.removeOnActiveSessionsChangedListener(sessionsChangedListener)
    } catch (_: Exception) {
    }
    sessionMgr = null
    if (activeInstance === this) activeInstance = null
    super.onListenerDisconnected()
  }

  override fun onDestroy() {
    mainHandler.removeCallbacks(refreshRunnable)
    cleanupControllerCallbacks()
    try {
      sessionMgr?.removeOnActiveSessionsChangedListener(sessionsChangedListener)
    } catch (_: Exception) {
    }
    if (activeInstance === this) activeInstance = null
    super.onDestroy()
  }

  override fun onNotificationPosted(sbn: StatusBarNotification?) {
    if (sbn == null || sbn.packageName == packageName) return
    val n = sbn.notification ?: return
    val ex = n.extras ?: return
    val isMedia = n.category == Notification.CATEGORY_TRANSPORT ||
      ex.containsKey(Notification.EXTRA_MEDIA_SESSION)
    if (isMedia) {
      scheduleRefresh(immediate = false)
    }
  }

  override fun onNotificationRemoved(sbn: StatusBarNotification?) {
    if (sbn == null || sbn.packageName == packageName) return
    val n = sbn.notification ?: return
    val ex = n.extras ?: return
    if (n.category == Notification.CATEGORY_TRANSPORT || ex.containsKey(Notification.EXTRA_MEDIA_SESSION)) {
      scheduleRefresh(immediate = false)
    }
  }

  private fun syncControllerCallbacks(controllers: List<MediaController>?) {
    cleanupControllerCallbacks()
    if (controllers.isNullOrEmpty()) return
    for (c in controllers) {
      if (c.packageName == packageName) continue
      try {
        c.registerCallback(controllerCb, mainHandler)
        trackedControllers.add(c)
      } catch (_: Exception) {
      }
    }
  }

  private fun cleanupControllerCallbacks() {
    for (c in trackedControllers) {
      try {
        c.unregisterCallback(controllerCb)
      } catch (_: Exception) {
      }
    }
    trackedControllers.clear()
  }

  private fun scheduleRefresh(immediate: Boolean) {
    mainHandler.removeCallbacks(refreshRunnable)
    if (immediate) {
      mainHandler.post(refreshRunnable)
    } else {
      mainHandler.postDelayed(refreshRunnable, 340L)
    }
  }

  private fun extractFromNotifications(): MediaSnapshot? {
    val active = try { activeNotifications } catch (_: Exception) { null } ?: return null
    for (sbn in active) {
      if (sbn.packageName == packageName) continue
      val n = sbn.notification ?: continue
      val ex = n.extras ?: continue
      val isMedia = n.category == Notification.CATEGORY_TRANSPORT ||
        ex.containsKey(Notification.EXTRA_MEDIA_SESSION)
      if (!isMedia) continue
      val title = ex.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim() ?: ""
      if (title.isBlank()) continue
      val artist = (
        ex.getCharSequence(Notification.EXTRA_TEXT)?.toString()
          ?: ex.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()
          ?: ""
        ).trim()
      return MediaSnapshot(
        title = title,
        artist = artist,
        album = "",
        sourceApp = resolveAppLabel(this, sbn.packageName),
        playing = true,
        artwork = null,
        artworkUri = "",
      )
    }
    return null
  }

  private fun performRefresh() {
    val snap = try {
      val list = sessionMgr?.getActiveSessions(componentName(this))
      extractFromControllers(this, list) ?: extractFromNotifications()
    } catch (_: Exception) {
      extractFromNotifications()
    }

    if (snap == null) {
      latestSnapshot = null
      if (lastEmittedKey.isNotEmpty()) {
        lastEmittedKey = ""
        WaveJamCoordinator.shared?.onExternalMediaCleared()
      }
      return
    }

    val key = "${snap.title}|${snap.artist}|${snap.sourceApp}|${snap.playing}"
    latestSnapshot = snap
    if (key != lastEmittedKey) {
      lastEmittedKey = key
      publishSnapshot(snap)
    }
  }
}
