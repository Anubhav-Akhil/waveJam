package com.wavejammobile

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.MediaMetadataRetriever
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.app.NotificationCompat.MediaStyle
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Foreground service responsible for live Android 10+ system audio capture (Spotify / YT Music / device speakers)
 * via MediaProjection + AudioPlaybackCapture, as well as Microphone capture, encoding JAM1 packets in native Kotlin.
 */
class WaveJamCaptureService : Service() {
  companion object {
    const val CHANNEL_ID = "wavejam_media_player_v2"
    const val LEGACY_CHANNEL_ID = "wavejam_capture_channel"
    const val NOTIF_ID = 4091
    const val ACTION_START_SYSTEM = "com.wavejammobile.ACTION_START_SYSTEM"
    const val ACTION_START_MIC = "com.wavejammobile.ACTION_START_MIC"
    const val ACTION_START_FILE = "com.wavejammobile.ACTION_START_FILE"
    const val ACTION_START_LISTENER = "com.wavejammobile.ACTION_START_LISTENER"
    const val ACTION_START_ROOM_KEEPALIVE = "com.wavejammobile.ACTION_START_ROOM_KEEPALIVE"
    const val ACTION_STOP_LISTENER = "com.wavejammobile.ACTION_STOP_LISTENER"
    const val ACTION_STOP_CAPTURE_ONLY = "com.wavejammobile.ACTION_STOP_CAPTURE_ONLY"
    const val ACTION_TOGGLE_PLAY = "com.wavejammobile.ACTION_TOGGLE_PLAY"
    const val ACTION_PREV = "com.wavejammobile.ACTION_PREV"
    const val ACTION_NEXT = "com.wavejammobile.ACTION_NEXT"
    const val ACTION_RESYNC = "com.wavejammobile.ACTION_RESYNC"
    const val ACTION_STOP = "com.wavejammobile.ACTION_STOP"
    const val EXTRA_RESULT_CODE = "resultCode"
    const val EXTRA_RESULT_DATA = "resultData"
    const val EXTRA_FILE_URI = "fileUri"
    const val EXTRA_FILE_TITLE = "fileTitle"
    const val EXTRA_SUBTITLE = "subtitle"

    @Volatile var activeInstance: WaveJamCaptureService? = null
      private set
  }

  private val capturing = AtomicBoolean(false)
  @Volatile private var listeningForeground = false
  @Volatile private var activeFilePlayer: WaveJamFilePlayer? = null
  private val mainHandler = Handler(Looper.getMainLooper())
  private var mediaSession: MediaSessionCompat? = null
  @Volatile private var activeSourceMode: String = "none"
  @Volatile private var fileTrackTitle: String = ""
  @Volatile private var fileTrackArtist: String = ""
  @Volatile private var fileTrackArt: Bitmap? = null
  @Volatile private var filePosMs: Long = 0L
  @Volatile private var fileDurMs: Long = 0L
  @Volatile private var filePlaying: Boolean = true
  @Volatile private var lastNotifRenderKey: String = ""
  @Volatile private var lastNotifUpdateMs: Long = 0L
  private val defaultLogoArt: Bitmap? by lazy {
    try {
      BitmapFactory.decodeResource(resources, R.mipmap.ic_launcher)
    } catch (_: Exception) {
      null
    }
  }
  private var captureThread: Thread? = null
  private var mediaProjection: MediaProjection? = null
  private var projectionCallback: MediaProjection.Callback? = null
  private var audioRecord: AudioRecord? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    activeInstance = this
    ensureNotificationChannel()
    initMediaSession()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_TOGGLE_PLAY -> {
        WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_TOGGLE_PLAY)
        return START_NOT_STICKY
      }
      ACTION_PREV -> {
        WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_PREV)
        return START_NOT_STICKY
      }
      ACTION_NEXT -> {
        WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_NEXT)
        return START_NOT_STICKY
      }
      ACTION_RESYNC -> {
        WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_RESYNC)
        return START_NOT_STICKY
      }
      ACTION_STOP -> {
        listeningForeground = false
        stopCaptureInternal(notifyEngine = true)
        stopForegroundCompat()
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_STOP_CAPTURE_ONLY -> {
        stopCaptureInternal(notifyEngine = true)
        if (WaveJamCoordinator.shared?.roomCode != null) {
          startListenerForeground(intent.getStringExtra(EXTRA_SUBTITLE) ?: "WaveJam room active")
        } else {
          listeningForeground = false
          stopForegroundCompat()
          stopSelf()
        }
        return START_NOT_STICKY
      }
      ACTION_START_LISTENER, ACTION_START_ROOM_KEEPALIVE -> {
        startListenerForeground(intent.getStringExtra(EXTRA_SUBTITLE) ?: "Receiving synchronized room audio")
      }
      ACTION_STOP_LISTENER -> {
        stopListenerForeground()
        return START_NOT_STICKY
      }
      ACTION_START_SYSTEM -> {
        listeningForeground = false
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
        val resultData = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(EXTRA_RESULT_DATA)
        }
        startSystemForegroundAndCapture(resultCode, resultData)
      }
      ACTION_START_MIC -> {
        listeningForeground = false
        startMicForegroundAndCapture()
      }
      ACTION_START_FILE -> {
        listeningForeground = false
        val uriStr = intent.getStringExtra(EXTRA_FILE_URI)
        val title = intent.getStringExtra(EXTRA_FILE_TITLE) ?: "Offline Audio"
        startFileForegroundAndStream(uriStr, title)
      }
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    listeningForeground = false
    stopCaptureInternal(notifyEngine = false)
    releaseMediaSession()
    if (activeInstance === this) activeInstance = null
    super.onDestroy()
  }

  private fun initMediaSession() {
    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val openPending = PendingIntent.getActivity(
      this, 10, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    mediaSession = MediaSessionCompat(this, "WaveJamMediaSession").apply {
      setSessionActivity(openPending)
      setCallback(object : MediaSessionCompat.Callback() {
        override fun onPlay() {
          WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_TOGGLE_PLAY)
        }

        override fun onPause() {
          WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_TOGGLE_PLAY)
        }

        override fun onSkipToNext() {
          WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_NEXT)
        }

        override fun onSkipToPrevious() {
          WaveJamCoordinator.shared?.handleLockScreenAction(ACTION_PREV)
        }

        override fun onSeekTo(pos: Long) {
          if (activeSourceMode == "file") {
            val sec = (pos.coerceAtLeast(0L) / 1000.0)
            seekFileSeconds(sec)
            filePosMs = pos.coerceAtLeast(0L)
            refreshMediaFromCoordinator(force = false)
          }
        }

        override fun onStop() {
          stopCaptureInternal(notifyEngine = true)
          if (WaveJamCoordinator.shared?.roomCode != null && !listeningForeground) {
            startListenerForeground("WaveJam room active")
          } else {
            listeningForeground = false
            stopForegroundCompat()
            stopSelf()
          }
        }
      }, mainHandler)
      isActive = false
    }
  }

  private fun releaseMediaSession() {
    try {
      mediaSession?.isActive = false
      mediaSession?.release()
    } catch (_: Exception) {
    }
    mediaSession = null
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      try {
        mgr.deleteNotificationChannel(LEGACY_CHANNEL_ID)
      } catch (_: Exception) {
      }
      if (mgr.getNotificationChannel(CHANNEL_ID) == null) {
        val ch = NotificationChannel(
          CHANNEL_ID,
          "WaveJam Media Player",
          NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
          description = "Lock-screen media controls and live synchronized playback status"
          setShowBadge(false)
          setSound(null, null)
          enableVibration(false)
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        mgr.createNotificationChannel(ch)
      }
    }
  }

  private fun serviceActionIntent(action: String, reqCode: Int): PendingIntent {
    val i = Intent(this, WaveJamCaptureService::class.java).apply {
      this.action = action
    }
    return PendingIntent.getService(
      this,
      reqCode,
      i,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun splitTitleAndArtist(raw: String, fallbackArtist: String): Pair<String, String> {
    val clean = raw.trim()
    val seps = listOf(" — ", " - ")
    for (sep in seps) {
      val idx = clean.indexOf(sep)
      if (idx > 0 && idx + sep.length < clean.length) {
        val t = clean.substring(0, idx).trim()
        val a = clean.substring(idx + sep.length).trim()
        if (t.isNotEmpty()) return Pair(t, a.ifEmpty { fallbackArtist })
      }
    }
    return Pair(clean, fallbackArtist)
  }

  private fun buildMediaNotificationAndSyncSession(overrideSubtitle: String? = null): Notification {
    val coord = WaveJamCoordinator.shared
    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val openPending = PendingIntent.getActivity(
      this, 10, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val isFile = capturing.get() && activeSourceMode == "file"
    val isSystem = capturing.get() && activeSourceMode == "system"
    val isMic = capturing.get() && activeSourceMode == "mic"
    val isReceiver = !capturing.get() && listeningForeground

    var title = "waveJam"
    var artist = overrideSubtitle ?: "Synchronized Audio"
    var art: Bitmap? = null
    var durationMs = 0L
    var posMs = 0L
    var isPlayingState = true

    when {
      isFile -> {
        val rawTitle = fileTrackTitle.ifBlank { coord?.captureNowPlaying ?: "Offline Track" }
        val cleanName = rawTitle.replace(Regex("\\.[A-Za-z0-9]{2,5}$"), "")
        title = cleanName.ifBlank { rawTitle }
        artist = if (fileTrackArtist.isNotBlank()) "$fileTrackArtist • Offline Jam" else "waveJam Offline Player"
        art = fileTrackArt
        durationMs = fileDurMs.coerceAtLeast(0L)
        posMs = filePosMs.coerceAtLeast(0L)
        isPlayingState = filePlaying && coord?.captureMuted != true
      }
      isSystem -> {
        val snap = coord?.externalMediaSnapshot ?: WaveJamNotificationListenerService.latestSnapshot
        val roomLabel = coord?.roomTitle?.takeIf { it.isNotBlank() } ?: "Live Jam"
        if (snap != null && snap.title.isNotBlank()) {
          title = snap.title
          val appSuffix = if (snap.sourceApp.isNotBlank()) " • ${snap.sourceApp}" else " • $roomLabel"
          artist = (if (snap.artist.isNotBlank()) snap.artist else "Whole Device Audio") + appSuffix
          art = snap.artwork
        } else {
          val rawNp = coord?.captureNowPlaying?.ifBlank { "Phone Device Audio" } ?: "Phone Device Audio"
          val parsed = splitTitleAndArtist(rawNp, "Sharing Whole Device Audio")
          title = parsed.first
          artist = "${parsed.second} • $roomLabel"
        }
        isPlayingState = coord?.captureMuted != true
      }
      isMic -> {
        title = "Live Microphone"
        artist = if (coord?.captureMuted == true) "Mic Muted • waveJam" else "Broadcasting Mic • waveJam"
        isPlayingState = coord?.captureMuted != true
      }
      isReceiver -> {
        val np = coord?.remoteNowPlaying?.trim().orEmpty()
        val roomLabel = coord?.roomTitle?.takeIf { it.isNotBlank() } ?: "waveJam Room"
        art = coord?.remoteArtworkBitmap
        if (np.isNotBlank()) {
          val parsed = splitTitleAndArtist(np, roomLabel)
          title = parsed.first
          artist = if (coord?.player?.muted == true) "${parsed.second} • Muted" else parsed.second
        } else {
          title = roomLabel
          artist = overrideSubtitle ?: if (coord?.player?.muted == true) "Speaker Muted" else "Synced Audio Ready"
        }
        isPlayingState = coord?.player?.isEnabled() == true && coord.player.muted != true
      }
      else -> {
        title = "waveJam Active"
        artist = overrideSubtitle ?: "Synchronized Audio"
        isPlayingState = false
      }
    }

    val effectiveArt = if (art != null && !art.isRecycled) art else defaultLogoArt
    val ms = mediaSession
    if (ms != null) {
      val metaBuilder = MediaMetadataCompat.Builder()
        .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
        .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, artist)
        .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_TITLE, title)
        .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, artist)
      if (durationMs > 0L) {
        metaBuilder.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs)
      }
      if (effectiveArt != null && !effectiveArt.isRecycled) {
        metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, effectiveArt)
      }
      ms.setMetadata(metaBuilder.build())

      var actions = PlaybackStateCompat.ACTION_PLAY_PAUSE or
        PlaybackStateCompat.ACTION_PLAY or
        PlaybackStateCompat.ACTION_PAUSE or
        PlaybackStateCompat.ACTION_STOP
      if (isFile) {
        actions = actions or
          PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
          PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
          PlaybackStateCompat.ACTION_SEEK_TO
      }
      val stateInt = if (isPlayingState) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED
      val pb = PlaybackStateCompat.Builder()
        .setActions(actions)
        .setState(stateInt, posMs, if (isPlayingState) 1.0f else 0f)
        .build()
      ms.setPlaybackState(pb)
      ms.isActive = capturing.get() || listeningForeground
    }

    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle(title)
      .setContentText(artist)
      .setSmallIcon(R.drawable.ic_wavejam_notif)
      .setLargeIcon(effectiveArt)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setOngoing(true)
      .setContentIntent(openPending)

    val compactIndices: IntArray
    if (isFile) {
      builder.addAction(
        android.R.drawable.ic_media_previous,
        "Previous",
        serviceActionIntent(ACTION_PREV, 21),
      )
      builder.addAction(
        if (isPlayingState) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
        if (isPlayingState) "Pause" else "Play",
        serviceActionIntent(ACTION_TOGGLE_PLAY, 22),
      )
      builder.addAction(
        android.R.drawable.ic_media_next,
        "Next",
        serviceActionIntent(ACTION_NEXT, 23),
      )
      builder.addAction(
        android.R.drawable.ic_menu_close_clear_cancel,
        "Stop",
        serviceActionIntent(ACTION_STOP_CAPTURE_ONLY, 24),
      )
      compactIndices = intArrayOf(0, 1, 2)
    } else if (isSystem || isMic) {
      builder.addAction(
        if (isPlayingState) android.R.drawable.ic_lock_silent_mode else android.R.drawable.ic_lock_silent_mode_off,
        if (isPlayingState) "Mute" else "Unmute",
        serviceActionIntent(ACTION_TOGGLE_PLAY, 25),
      )
      builder.addAction(
        android.R.drawable.ic_menu_close_clear_cancel,
        "Stop",
        serviceActionIntent(ACTION_STOP_CAPTURE_ONLY, 26),
      )
      compactIndices = intArrayOf(0, 1)
    } else {
      builder.addAction(
        if (coord?.player?.muted == true) android.R.drawable.ic_media_play else android.R.drawable.ic_lock_silent_mode,
        if (coord?.player?.muted == true) "Unmute" else "Mute",
        serviceActionIntent(ACTION_TOGGLE_PLAY, 27),
      )
      builder.addAction(
        android.R.drawable.ic_popup_sync,
        "Resync",
        serviceActionIntent(ACTION_RESYNC, 28),
      )
      compactIndices = intArrayOf(0, 1)
    }

    val mediaStyle = MediaStyle().setShowActionsInCompactView(*compactIndices)
    ms?.sessionToken?.let { token -> mediaStyle.setMediaSession(token) }
    builder.setStyle(mediaStyle)
    return builder.build()
  }

  fun refreshMediaFromCoordinator(force: Boolean = true) {
    if (!capturing.get() && !listeningForeground) return
    val key = "${capturing.get()}|$activeSourceMode|$fileTrackTitle|$filePlaying|${WaveJamCoordinator.shared?.captureNowPlaying}|${WaveJamCoordinator.shared?.captureMuted}|${WaveJamCoordinator.shared?.remoteNowPlaying}|${WaveJamCoordinator.shared?.player?.muted}"
    val now = System.currentTimeMillis()
    if (!force && key == lastNotifRenderKey && now - lastNotifUpdateMs < 950L) {
      return
    }
    lastNotifRenderKey = key
    lastNotifUpdateMs = now
    mainHandler.post {
      if (!capturing.get() && !listeningForeground) return@post
      try {
        val notif = buildMediaNotificationAndSyncSession()
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        mgr.notify(NOTIF_ID, notif)
      } catch (_: Exception) {
      }
    }
  }

  private fun buildNotification(subtitle: String): Notification =
    buildMediaNotificationAndSyncSession(subtitle)

  private fun buildListenerNotification(subtitle: String): Notification =
    buildMediaNotificationAndSyncSession(subtitle)

  private fun stopForegroundCompat() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    } catch (_: Exception) {
    }
  }

  private fun startForegroundCompat(notification: Notification, typeFlags: Int) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(NOTIF_ID, notification, typeFlags)
      } else {
        startForeground(NOTIF_ID, notification)
      }
    } catch (_: Exception) {
    }
  }

  private fun startListenerForeground(subtitle: String = "Receiving synchronized room audio") {
    if (capturing.get()) return
    listeningForeground = true
    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    } else 0
    startForegroundCompat(buildListenerNotification(subtitle), fgType)
    acquireWakeLock()
  }

  private fun stopListenerForeground() {
    listeningForeground = false
    if (capturing.get()) return
    releaseWakeLock()
    stopForegroundCompat()
    stopSelf()
  }

  @SuppressLint("MissingPermission")
  private fun startSystemForegroundAndCapture(resultCode: Int, resultData: Intent?) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      WaveJamCoordinator.shared?.onCaptureError("Whole-device audio capture requires Android 10 or newer.")
      stopSelf()
      return
    }
    if (resultCode != Activity.RESULT_OK || resultData == null) {
      WaveJamCoordinator.shared?.onCaptureError("Screen audio capture permission was cancelled.")
      stopSelf()
      return
    }

    activeSourceMode = "system"
    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
    } else 0
    startForegroundCompat(buildNotification("Sharing Whole Device Audio…"), fgType)

    val projMgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
    val projection = projMgr.getMediaProjection(resultCode, resultData)
    if (projection == null) {
      WaveJamCoordinator.shared?.onCaptureError("Could not acquire MediaProjection session.")
      stopSelf()
      return
    }

    stopCaptureInternal(notifyEngine = false)
    mediaProjection = projection
    val cb = object : MediaProjection.Callback() {
      override fun onStop() {
        // Ignore stale callbacks from a previously stopped projection (e.g. switching to Live Mic)
        if (mediaProjection !== projection || !capturing.get()) return
        stopCaptureInternal(notifyEngine = true)
        stopSelf()
      }
    }
    projectionCallback = cb
    projection.registerCallback(cb, Handler(Looper.getMainLooper()))

    val config = AudioPlaybackCaptureConfiguration.Builder(projection)
      .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
      .addMatchingUsage(AudioAttributes.USAGE_GAME)
      .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
      .excludeUid(android.os.Process.myUid())
      .build()

    val sampleRate = 48000
    val format = AudioFormat.Builder()
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setSampleRate(sampleRate)
      .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
      .build()

    val isOffline = WaveJamCoordinator.shared?.isOnlineMode == false
    val rawMinBytes = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT)
    val minBytes = rawMinBytes.coerceAtLeast(if (isOffline) 240 * 4 * 8 else 1920 * 4 * 4)

    val record = AudioRecord.Builder()
      .setAudioFormat(format)
      .setBufferSizeInBytes(minBytes)
      .setAudioPlaybackCaptureConfig(config)
      .build()

    if (record.state != AudioRecord.STATE_INITIALIZED) {
      record.release()
      WaveJamCoordinator.shared?.onCaptureError("Failed to initialize system AudioPlaybackCapture.")
      stopSelf()
      return
    }

    beginCaptureLoop(record, sampleRate, channels = 2, sourceType = "system", title = "Phone Device Audio")
  }

  @SuppressLint("MissingPermission")
  private fun startMicForegroundAndCapture() {
    activeSourceMode = "mic"
    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    } else 0
    try {
      startForegroundCompat(buildNotification("Streaming Live Microphone…"), fgType)
    } catch (err: Exception) {
      WaveJamCoordinator.shared?.onCaptureError(err.localizedMessage ?: "Microphone foreground service was blocked.")
      stopSelf()
      return
    }

    stopCaptureInternal(notifyEngine = false)

    val attempts = listOf(
      Pair(MediaRecorder.AudioSource.MIC, 48000),
      Pair(MediaRecorder.AudioSource.VOICE_RECOGNITION, 48000),
      Pair(MediaRecorder.AudioSource.MIC, 44100),
      Pair(MediaRecorder.AudioSource.CAMCORDER, 48000),
    )

    var selectedRecord: AudioRecord? = null
    var selectedRate = 48000
    val micIsOffline = WaveJamCoordinator.shared?.isOnlineMode == false
    for ((source, rate) in attempts) {
      val minBytes = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
      if (minBytes <= 0) continue
      val rec = try {
        AudioRecord(
          source,
          rate,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          minBytes.coerceAtLeast(if (micIsOffline) 480 * 2 * 4 else 1920 * 2 * 4)
        )
      } catch (_: Exception) {
        null
      }
      if (rec != null && rec.state == AudioRecord.STATE_INITIALIZED) {
        val started = try {
          rec.startRecording()
          rec.recordingState == AudioRecord.RECORDSTATE_RECORDING
        } catch (_: Exception) {
          false
        }
        if (started) {
          selectedRecord = rec
          selectedRate = rate
          break
        }
      }
      try {
        rec?.release()
      } catch (_: Exception) {
      }
    }

    val record = selectedRecord
    if (record == null) {
      WaveJamCoordinator.shared?.onCaptureError("Could not open microphone audio input on this device.")
      stopForegroundCompat()
      stopSelf()
      return
    }

    beginCaptureLoop(
      record = record,
      sampleRate = selectedRate,
      channels = 1,
      sourceType = "mic",
      title = "Phone Live Mic",
      alreadyRecording = true,
    )
  }

  private fun beginCaptureLoop(
    record: AudioRecord,
    sampleRate: Int,
    channels: Int,
    sourceType: String,
    title: String,
    alreadyRecording: Boolean = false,
  ) {
    acquireWakeLock()
    acquireCaptureWifiLock()
    audioRecord = record
    capturing.set(true)

    val coord = WaveJamCoordinator.shared
    val generationInit = coord?.nextCaptureGeneration() ?: 1
    coord?.onCaptureStarted(sourceType, title, sampleRate)

    val isOfflineSystem = sourceType == "system" && coord?.isOnlineMode == false
    val isOfflineLive = coord?.isOnlineMode == false
    val chunkFrames = when {
      isOfflineSystem -> 240 // 5.0ms exact @ 48kHz; cuts Wi-Fi packet churn 40% while fitting WJD3 & PCM16 under UDP MTU
      isOfflineLive -> 480   // 10ms over LAN/Hotspot mic
      else -> 960            // 20ms Online (~990 B ADPCM fits inside 1 unfragmented cellular UDP packet)
    }
    val readBuf = ShortArray(chunkFrames * channels)
    val stereoInterleaved = ShortArray(chunkFrames * 2)

    if (!alreadyRecording) {
      try {
        record.startRecording()
      } catch (err: Exception) {
        stopCaptureInternal(notifyEngine = false)
        WaveJamCoordinator.shared?.onCaptureError(err.localizedMessage ?: "Failed to start audio recording.")
        stopForegroundCompat()
        stopSelf()
        return
      }
    }

    captureThread = Thread({
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
      var generation = generationInit
      var seq = 0L
      var adpcmState = intArrayOf(0, 0)
      var originServerMs: Double? = null
      val coalesceBuf = OnlineCoalesceBuffer(monitorLocally = false)
      var totalSrcFrames = 0L
      var totalHardwareFrames = 0L
      var prevReadEndMonoMs = System.nanoTime() / 1_000_000.0
      var flushedChunks = 0
      var realTimeStreak = 0
      var warmupFlushing = sourceType == "system"
      var lockChunks = 0
      var lastLevelEmit = 0L
      var readErrors = 0
      val recTs = AudioTimestamp()
      val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      var wasInCallMode = false
      var settledNormalSinceMonoMs = 0.0
      var pendingCallReset = false
      var pendingStallReset = false
      var lastObstacleResetMonoMs = 0.0
      var consecutiveFastBurstReads = 0
      var totalCapturedChunks = 0
      val fastBurstThreshold = if (isOfflineSystem) 28 else 55

      fun isCallAudioMode(m: Int): Boolean {
        return m == AudioManager.MODE_RINGTONE ||
          m == AudioManager.MODE_IN_CALL ||
          m == AudioManager.MODE_IN_COMMUNICATION ||
          (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && m == AudioManager.MODE_COMMUNICATION_REDIRECT)
      }

      while (capturing.get()) {
        val readShorts = record.read(readBuf, 0, readBuf.size)
        if (readShorts < 0) {
          if (++readErrors >= 25) {
            WaveJamCoordinator.shared?.onCaptureError("Audio capture interrupted by system.")
            Handler(Looper.getMainLooper()).post {
              stopCaptureInternal(notifyEngine = true)
              if (WaveJamCoordinator.shared?.roomCode == null) {
                stopForegroundCompat()
                stopSelf()
              }
            }
            break
          }
          try { Thread.sleep(10) } catch (_: InterruptedException) { break }
          continue
        }
        if (readShorts == 0) continue
        readErrors = 0

        val framesRead = readShorts / channels
        if (channels == 1) {
          for (i in 0 until framesRead) {
            val s = readBuf[i]
            stereoInterleaved[i * 2] = s
            stereoInterleaved[i * 2 + 1] = s
          }
        } else {
          System.arraycopy(readBuf, 0, stereoInterleaved, 0, framesRead * 2)
        }

        val readDoneMonoMs = System.nanoTime() / 1_000_000.0
        val readElapsedMs = readDoneMonoMs - prevReadEndMonoMs
        prevReadEndMonoMs = readDoneMonoMs
        val chunkDurMsNow = (framesRead * 1000.0) / sampleRate

        val curAudioMode = try { am?.mode ?: AudioManager.MODE_NORMAL } catch (_: Exception) { AudioManager.MODE_NORMAL }
        if (isCallAudioMode(curAudioMode)) {
          wasInCallMode = true
          settledNormalSinceMonoMs = 0.0
        } else if (wasInCallMode) {
          if (settledNormalSinceMonoMs == 0.0) {
            settledNormalSinceMonoMs = readDoneMonoMs
          } else if (readDoneMonoMs - settledNormalSinceMonoMs >= 160.0) {
            wasInCallMode = false
            settledNormalSinceMonoMs = 0.0
            pendingCallReset = true
          }
        }

        if (warmupFlushing) {
          flushedChunks++
          if (isOfflineSystem) {
            if (flushedChunks >= 10) {
              if (readElapsedMs >= 1.6) realTimeStreak++ else realTimeStreak = 0
              if (realTimeStreak >= 2 || flushedChunks >= 32) {
                warmupFlushing = false
              }
            }
          } else {
            if (flushedChunks >= 3) {
              if (readElapsedMs >= 10.0) realTimeStreak++ else realTimeStreak = 0
              if (realTimeStreak >= 2 || flushedChunks >= 8) {
                warmupFlushing = false
              }
            }
          }
          continue
        }

        totalCapturedChunks++
        if (readElapsedMs > 450.0) {
          pendingStallReset = true
          consecutiveFastBurstReads = 0
        } else if (totalCapturedChunks > 40 && readElapsedMs < max(0.8, chunkDurMsNow * 0.20)) {
          consecutiveFastBurstReads++
          if (consecutiveFastBurstReads >= fastBurstThreshold) {
            pendingCallReset = true
          }
        } else {
          consecutiveFastBurstReads = 0
        }

        val c = WaveJamCoordinator.shared ?: continue
        if ((pendingCallReset || pendingStallReset) && (readDoneMonoMs - lastObstacleResetMonoMs) >= 800.0) {
          val doRestartRecord = pendingCallReset
          pendingCallReset = false
          pendingStallReset = false
          consecutiveFastBurstReads = 0
          lastObstacleResetMonoMs = readDoneMonoMs
          if (doRestartRecord) {
            try {
              record.stop()
              try { Thread.sleep(12) } catch (_: InterruptedException) {}
              record.startRecording()
            } catch (_: Exception) {
            }
            // Discard any stale backed-up pre-call kernel PCM chunks so only fresh live audio flows
            for (drainStep in 0 until 8) {
              if (!capturing.get()) break
              val d0 = System.nanoTime() / 1_000_000.0
              val drained = record.read(readBuf, 0, readBuf.size)
              val dMs = (System.nanoTime() / 1_000_000.0) - d0
              if (drained <= 0 || dMs >= max(1.8, chunkDurMsNow * 0.4)) break
            }
          }
          coalesceBuf.reset()
          originServerMs = null
          totalSrcFrames = 0L
          totalHardwareFrames = 0L
          lockChunks = 0
          adpcmState[0] = 0
          adpcmState[1] = 0
          generation = if (doRestartRecord) {
            c.onHostObstacleRecovered()
          } else {
            c.onHostObstacleRecovered(reopenStream = false)
          }
          prevReadEndMonoMs = System.nanoTime() / 1_000_000.0
          continue
        }
        pendingCallReset = false
        pendingStallReset = false
        val monoNowMs = readDoneMonoMs
        val clockNowMs = monoNowMs + c.clockSync.offsetMs
        val chunkDurMs = (framesRead * 1000.0) / sampleRate
        val measuredStartMs = if (sourceType == "system") {
          clockNowMs - chunkDurMs
        } else {
          val hasRecTs = try {
            record.getTimestamp(recTs, AudioTimestamp.TIMEBASE_MONOTONIC) == AudioRecord.SUCCESS && recTs.nanoTime > 0L
          } catch (_: Exception) {
            false
          }
          if (hasRecTs) {
            val tsMonoMs = recTs.nanoTime / 1_000_000.0
            val frameDiffMs = ((totalHardwareFrames - recTs.framePosition) * 1000.0) / sampleRate
            val candMonoMs = tsMonoMs + frameDiffMs
            val tsGateMs = if (c.isOnlineMode) 150.0 else 180.0
            if (abs(candMonoMs - (monoNowMs - chunkDurMs)) < tsGateMs) {
              candMonoMs + c.clockSync.offsetMs
            } else {
              clockNowMs - chunkDurMs - 14.0
            }
          } else {
            clockNowMs - chunkDurMs - 14.0
          }
        }

        var baseOrigin = originServerMs
        if (baseOrigin == null) {
          baseOrigin = measuredStartMs
          originServerMs = baseOrigin
          totalSrcFrames = 0L
        }
        val expectedTs = baseOrigin + (totalSrcFrames * 1000.0) / sampleRate
        val driftMs = measuredStartMs - expectedTs
        val resetThreshold = when {
          isOfflineSystem -> 60.0
          c.isOnlineMode -> 420.0
          else -> 120.0
        }
        val pllGain = when {
          isOfflineSystem && lockChunks < 40 -> 0.05
          isOfflineSystem -> 0.004
          c.isOnlineMode -> 0.005
          else -> 0.015
        }
        lockChunks++
        val chunkCaptureServerMs: Double
        if (abs(driftMs) > resetThreshold) {
          baseOrigin = measuredStartMs
          originServerMs = baseOrigin
          totalSrcFrames = 0L
          chunkCaptureServerMs = measuredStartMs
        } else {
          baseOrigin += driftMs * pllGain
          originServerMs = baseOrigin
          chunkCaptureServerMs = baseOrigin + (totalSrcFrames * 1000.0) / sampleRate
        }
        totalSrcFrames += framesRead
        totalHardwareFrames += framesRead

        val profile = JamProtocol.getProfile(c.effectiveCodec)
        if (c.consumeGenerationReset()) {
          seq = coalesceBuf.flush(c, seq, adpcmState)
          generation = c.currentGeneration
          adpcmState[0] = 0
          adpcmState[1] = 0
        }

        val resampled = JamProtocol.preparePlanarFromInterleaved(
          interleaved = stereoInterleaved,
          srcFrames = framesRead,
          srcSampleRate = sampleRate,
          factor = profile.downsampleFactor,
          targetChannels = profile.channels,
          gain = c.inputGain,
          muted = c.captureMuted,
        )

        seq = coalesceBuf.pushOrDispatch(
          coord = c,
          profile = profile,
          channels = resampled.channels,
          sampleRate = resampled.sampleRate,
          frameCount = resampled.frameCount,
          left = resampled.left,
          right = resampled.right,
          generation = generation,
          startSeq = seq,
          captureServerTimeMs = chunkCaptureServerMs,
          adpcmState = adpcmState,
        )

        val nowMs = System.currentTimeMillis()
        if (c.partyController.isEnabled() && (activeSourceMode != "file" || !c.hostFileMonitor)) {
          c.partyController.processPcm16(resampled.left, resampled.frameCount, resampled.sampleRate, c.captureMuted)
        }
        if ((c.isUiForeground || c.shouldFeedHostFloatingLevels()) && nowMs - lastLevelEmit >= 75L) {
          lastLevelEmit = nowMs
          emitCaptureLevels(resampled.left, resampled.frameCount, c.captureMuted)
        }
      }
      coalesceBuf.reset()
    }, "WaveJamCaptureThread").apply { start() }
  }

  private inner class OnlineCoalesceBuffer(private val monitorLocally: Boolean) {
    private var bufProfile: JamProtocol.StreamProfile? = null
    private var bufChannels: Int = 0
    private var bufSampleRate: Int = 0
    private var bufGeneration: Int = 0
    private var bufStartServerMs: Double = 0.0
    private var totalFrames: Int = 0
    private val leftParts = ArrayList<ShortArray>(4)
    private val rightParts = ArrayList<ShortArray>(4)

    fun reset() {
      bufProfile = null
      totalFrames = 0
      leftParts.clear()
      rightParts.clear()
    }

    fun flush(coord: WaveJamCoordinator, startSeq: Long, adpcmState: IntArray): Long {
      val profile = bufProfile
      if (profile == null || totalFrames <= 0) {
        reset()
        return startSeq
      }
      val mergedL = ShortArray(totalFrames)
      val mergedR = if (bufChannels > 1) ShortArray(totalFrames) else ShortArray(0)
      var offset = 0
      for (idx in 0 until leftParts.size) {
        val partL = leftParts[idx]
        val len = partL.size
        System.arraycopy(partL, 0, mergedL, offset, len)
        if (bufChannels > 1 && idx < rightParts.size) {
          System.arraycopy(rightParts[idx], 0, mergedR, offset, len)
        }
        offset += len
      }
      val startMs = bufStartServerMs
      val gen = bufGeneration
      val ch = bufChannels
      val sr = bufSampleRate
      reset()
      return dispatchEncodedAudio(
        coord = coord,
        profile = profile,
        channels = ch,
        sampleRate = sr,
        frameCount = offset,
        left = mergedL,
        right = mergedR,
        generation = gen,
        startSeq = startSeq,
        captureServerTimeMs = startMs,
        adpcmState = adpcmState,
        monitorLocally = monitorLocally,
      )
    }

    fun pushOrDispatch(
      coord: WaveJamCoordinator,
      profile: JamProtocol.StreamProfile,
      channels: Int,
      sampleRate: Int,
      frameCount: Int,
      left: ShortArray,
      right: ShortArray,
      generation: Int,
      startSeq: Long,
      captureServerTimeMs: Double,
      adpcmState: IntArray,
    ): Long {
      var curSeq = startSeq
      val wsOnlyPcm = profile.codecId == JamProtocol.CODEC_PCM16 && coord.isWsOnlyOnline()
      val coalesce = (coord.shouldCoalesceOnlineWs() && profile.codecId != JamProtocol.CODEC_PCM16) || wsOnlyPcm
      if (!coalesce) {
        if (totalFrames > 0) {
          curSeq = flush(coord, curSeq, adpcmState)
        }
        return dispatchEncodedAudio(
          coord = coord,
          profile = profile,
          channels = channels,
          sampleRate = sampleRate,
          frameCount = frameCount,
          left = left,
          right = right,
          generation = generation,
          startSeq = curSeq,
          captureServerTimeMs = captureServerTimeMs,
          adpcmState = adpcmState,
          monitorLocally = monitorLocally,
        )
      }
      val existing = bufProfile
      if (existing != null &&
        (existing.codecId != profile.codecId || bufChannels != channels || bufSampleRate != sampleRate || bufGeneration != generation)
      ) {
        curSeq = flush(coord, curSeq, adpcmState)
      }
      if (totalFrames == 0) {
        bufProfile = profile
        bufChannels = channels
        bufSampleRate = sampleRate
        bufGeneration = generation
        bufStartServerMs = captureServerTimeMs
      }
      leftParts.add(left)
      if (channels > 1) {
        rightParts.add(right)
      }
      totalFrames += frameCount
      // Pace Online WS ADPCM frames to ~40ms (~25 pkt/s) to prevent Cloudflare DO TCP burst stalls
      val targetFrames = (sampleRate * 40) / 1000
      if (totalFrames >= targetFrames) {
        curSeq = flush(coord, curSeq, adpcmState)
      }
      return curSeq
    }
  }

  private fun dispatchEncodedAudio(
    coord: WaveJamCoordinator,
    profile: JamProtocol.StreamProfile,
    channels: Int,
    sampleRate: Int,
    frameCount: Int,
    left: ShortArray,
    right: ShortArray,
    generation: Int,
    startSeq: Long,
    captureServerTimeMs: Double,
    adpcmState: IntArray,
    monitorLocally: Boolean,
  ): Long {
    var curSeq = startSeq
    // Keep P2P PCM16 packets <= 240 frames (988B) for single UDP/SCTP MTU; batch up to 40ms over pure WS TCP
    val maxSubFrames = if (coord.isOnlineMode && profile.codecId == JamProtocol.CODEC_PCM16 && !coord.isWsOnlyOnline()) 240 else frameCount
    if (maxSubFrames > 0 && frameCount > maxSubFrames) {
      var offset = 0
      while (offset < frameCount) {
        val len = min(maxSubFrames, frameCount - offset)
        val subL = left.copyOfRange(offset, offset + len)
        val subR = right.copyOfRange(offset, offset + len)
        val subTimeMs = captureServerTimeMs + (offset * 1000.0) / sampleRate
        val pkt = JamProtocol.encodePacket(
          codecId = profile.codecId,
          channels = channels,
          generation = generation,
          seq = curSeq++,
          sampleRate = sampleRate,
          captureServerTimeMs = subTimeMs,
          left = subL,
          right = subR,
          adpcmState = adpcmState,
        )
        coord.sendBinaryPacket(pkt)
        if (monitorLocally && coord.hostFileMonitor && coord.player.isEnabled()) {
          coord.player.pushPacketBytes(pkt)
        }
        offset += len
      }
      return curSeq
    }
    val packet = JamProtocol.encodePacket(
      codecId = profile.codecId,
      channels = channels,
      generation = generation,
      seq = curSeq++,
      sampleRate = sampleRate,
      captureServerTimeMs = captureServerTimeMs,
      left = left,
      right = right,
      adpcmState = adpcmState,
    )
    coord.sendBinaryPacket(packet)
    if (monitorLocally && coord.hostFileMonitor && coord.player.isEnabled()) {
      coord.player.pushPacketBytes(packet)
    }
    return curSeq
  }

  private fun emitCaptureLevels(left: ShortArray, frameCount: Int, muted: Boolean) {
    if (muted || frameCount <= 0) {
      WaveJamCoordinator.shared?.emitCaptureLevels(0f, FloatArray(32))
      return
    }
    val bins = FloatArray(32)
    val step = (frameCount / 32).coerceAtLeast(1)
    var peak = 0f
    for (b in 0 until 32) {
      var maxAmp = 0f
      val start = b * step
      val end = min(frameCount, start + step)
      for (i in start until end) {
        val v = abs(left[i] / 32768f)
        if (v > maxAmp) maxAmp = v
        if (v > peak) peak = v
      }
      bins[b] = min(1f, maxAmp * 1.25f)
    }
    WaveJamCoordinator.shared?.emitCaptureLevels(peak, bins)
  }

  fun setFilePaused(pause: Boolean) {
    filePlaying = !pause
    activeFilePlayer?.setPaused(pause)
    refreshMediaFromCoordinator(force = true)
  }

  fun seekFileSeconds(sec: Double) {
    activeFilePlayer?.seekToSeconds(sec)
  }

  private fun extractOfflineFileMeta(uri: Uri) {
    Thread({
      val mmr = MediaMetadataRetriever()
      try {
        mmr.setDataSource(applicationContext, uri)
        val metaTitle = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)?.trim().orEmpty()
        val metaArtist = (
          mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST)
            ?: mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST)
            ?: ""
          ).trim()
        val artBytes = mmr.embeddedPicture
        var artBmp: Bitmap? = null
        if (artBytes != null && artBytes.isNotEmpty()) {
          val opts = BitmapFactory.Options().apply { inSampleSize = 2 }
          val decoded = BitmapFactory.decodeByteArray(artBytes, 0, artBytes.size, opts)
          if (decoded != null && !decoded.isRecycled) {
            val maxDim = 256
            artBmp = if (decoded.width > maxDim || decoded.height > maxDim) {
              val ratio = maxDim.toFloat() / maxOf(decoded.width, decoded.height).toFloat()
              Bitmap.createScaledBitmap(
                decoded,
                (decoded.width * ratio).toInt().coerceAtLeast(1),
                (decoded.height * ratio).toInt().coerceAtLeast(1),
                true,
              )
            } else decoded
          }
        }
        if (activeSourceMode == "file") {
          if (metaTitle.isNotEmpty()) fileTrackTitle = metaTitle
          fileTrackArtist = metaArtist
          fileTrackArt = artBmp
          val compactData = WaveJamNotificationListenerService.bitmapToCompactDataUri(artBmp, maxDim = 112, quality = 68)
          WaveJamCoordinator.shared?.onFileTrackMetaExtracted(metaTitle, metaArtist, artBmp, compactData)
          refreshMediaFromCoordinator(force = true)
        }
      } catch (_: Exception) {
      } finally {
        try { mmr.release() } catch (_: Exception) {}
      }
    }, "WaveJamFileMeta").start()
  }

  private fun startFileForegroundAndStream(uriStr: String?, title: String) {
    if (uriStr.isNullOrBlank()) {
      WaveJamCoordinator.shared?.onCaptureError("No offline audio file selected.")
      stopSelf()
      return
    }
    activeSourceMode = "file"
    fileTrackTitle = title
    fileTrackArtist = ""
    fileTrackArt = null
    filePosMs = 0L
    fileDurMs = 0L
    filePlaying = true
    val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    } else 0
    try {
      startForegroundCompat(buildNotification("Playing $title (Offline Jam)"), fgType)
    } catch (err: Exception) {
      WaveJamCoordinator.shared?.onCaptureError(err.localizedMessage ?: "Offline playback foreground service was blocked.")
      stopSelf()
      return
    }

    stopCaptureInternal(notifyEngine = false)
    activeSourceMode = "file"
    fileTrackTitle = title
    filePlaying = true
    acquireWakeLock()
    acquireCaptureWifiLock()

    val coord = WaveJamCoordinator.shared
    if (coord == null) {
      stopSelf()
      return
    }
    val uri = Uri.parse(uriStr)
    extractOfflineFileMeta(uri)
    val generationInit = coord.nextCaptureGeneration()
    capturing.set(true)
    coord.onCaptureStarted("file", title, 48000)

    var generation = generationInit
    var seq = 0L
    val adpcmState = intArrayOf(0, 0)
    val fileCoalesceBuf = OnlineCoalesceBuffer(monitorLocally = true)

    val player = WaveJamFilePlayer(
      appContext = applicationContext,
      uri = uri,
      title = title,
      generationInit = generationInit,
      runningFlag = capturing,
      onStarted = { durSec ->
        fileDurMs = (durSec * 1000.0).toLong().coerceAtLeast(0L)
        filePosMs = 0L
        filePlaying = true
        refreshMediaFromCoordinator(force = true)
        coord.emitFileProgress(title = title, posSec = 0.0, durationSec = durSec, playing = true, ended = false)
      },
      onChunk = { stereoInterleaved, framesRead, chunkCaptureServerMs, obstacleReset, isSilent, emitLvl ->
        val c = WaveJamCoordinator.shared
        if (c != null) {
          if (obstacleReset) {
            fileCoalesceBuf.reset()
            adpcmState[0] = 0
            adpcmState[1] = 0
            generation = c.onHostObstacleRecovered(reopenStream = false)
          }
          val profile = JamProtocol.getProfile(c.effectiveCodec)
          if (c.consumeGenerationReset()) {
            seq = fileCoalesceBuf.flush(c, seq, adpcmState)
            generation = c.currentGeneration
            adpcmState[0] = 0
            adpcmState[1] = 0
          }
          val resampled = JamProtocol.preparePlanarFromInterleaved(
            interleaved = stereoInterleaved,
            srcFrames = framesRead,
            srcSampleRate = 48000,
            factor = profile.downsampleFactor,
            targetChannels = profile.channels,
            gain = c.inputGain,
            muted = isSilent,
          )
          seq = fileCoalesceBuf.pushOrDispatch(
            coord = c,
            profile = profile,
            channels = resampled.channels,
            sampleRate = resampled.sampleRate,
            frameCount = resampled.frameCount,
            left = resampled.left,
            right = resampled.right,
            generation = generation,
            startSeq = seq,
            captureServerTimeMs = chunkCaptureServerMs,
            adpcmState = adpcmState,
          )
          if (c.partyController.isEnabled() && !c.hostFileMonitor) {
            c.partyController.processPcm16(resampled.left, resampled.frameCount, resampled.sampleRate, isSilent)
          }
          if (emitLvl) {
            emitCaptureLevels(resampled.left, resampled.frameCount, isSilent)
          }
        }
      },
      onProgress = { posSec, durSec, playing, ended ->
        filePosMs = (posSec * 1000.0).toLong().coerceAtLeast(0L)
        fileDurMs = (durSec * 1000.0).toLong().coerceAtLeast(0L)
        filePlaying = playing && !ended
        refreshMediaFromCoordinator(force = false)
        coord.emitFileProgress(title = title, posSec = posSec, durationSec = durSec, playing = playing, ended = ended)
      },
      onError = { errMsg ->
        capturing.set(false)
        activeFilePlayer = null
        releaseWakeLock()
        coord.onCaptureStopped(errMsg)
        coord.onCaptureError(errMsg)
        stopForegroundCompat()
        stopSelf()
      }
    )
    activeFilePlayer = player
    captureThread = Thread({
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
      player.runBlocking()
    }, "WaveJamOfflineFileThread").apply { start() }
  }

  private fun stopCaptureInternal(notifyEngine: Boolean) {
    val wasCapturing = capturing.getAndSet(false)
    activeFilePlayer = null
    if (!listeningForeground) {
      activeSourceMode = "none"
    }
    fileTrackTitle = ""
    fileTrackArtist = ""
    fileTrackArt = null
    filePosMs = 0L
    fileDurMs = 0L
    filePlaying = false
    try {
      audioRecord?.stop()
    } catch (_: Exception) {
    }
    try {
      captureThread?.join(500)
    } catch (_: InterruptedException) {
    }
    captureThread = null
    try {
      audioRecord?.release()
    } catch (_: Exception) {
    }
    audioRecord = null
    val proj = mediaProjection
    val cb = projectionCallback
    mediaProjection = null
    projectionCallback = null
    try {
      if (proj != null && cb != null) {
        proj.unregisterCallback(cb)
      }
      proj?.stop()
    } catch (_: Exception) {
    }
    releaseWakeLock()
    releaseCaptureWifiLock()
    if (notifyEngine && wasCapturing) {
      WaveJamCoordinator.shared?.onCaptureStopped("Broadcast capture stopped")
    }
  }

  private fun acquireWakeLock() {
    if (wakeLock != null) return
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
      wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WaveJam::CaptureWakeLock").apply {
        acquire(6 * 60 * 60 * 1000L)
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseWakeLock() {
    try {
      wakeLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    wakeLock = null
  }

  private fun acquireCaptureWifiLock() {
    if (wifiLock != null) return
    try {
      val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        @Suppress("DEPRECATION")
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      wifiLock = wm.createWifiLock(mode, "WaveJam::CaptureWifiLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseCaptureWifiLock() {
    try {
      wifiLock?.let { if (it.isHeld) it.release() }
    } catch (_: Exception) {
    }
    wifiLock = null
  }
}
