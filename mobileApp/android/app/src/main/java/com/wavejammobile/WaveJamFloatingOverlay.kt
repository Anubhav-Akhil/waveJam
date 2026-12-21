package com.wavejammobile

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Compact glass-style floating window for the WaveJam Host app:
 * - Minimized Bubble Mode: circular song artwork (when unmuted/playing) or WaveJam logo + participant count pill
 * - Expanded Mode:
 *   Top row: [Minimize −] [Track Title + Codec & Participants Pill] [Close ✕]
 *   Middle row: [Volume SeekBar 0..140%] [%]
 *   Bottom row: [Speaker Mute] [Play / Pause] [Open App]
 */
class WaveJamFloatingOverlay(private val appContext: Context) {
  companion object {
    fun canDrawOverlays(context: Context): Boolean {
      return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        Settings.canDrawOverlays(context)
      } else {
        true
      }
    }

    fun openOverlayPermissionSettings(activity: Activity): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
      return try {
        val intent = Intent(
          Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
          Uri.parse("package:${activity.packageName}"),
        ).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(intent)
        true
      } catch (_: Exception) {
        try {
          activity.startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION))
          true
        } catch (_: Exception) {
          false
        }
      }
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var windowMgr: WindowManager? = null
  private var rootContainer: LinearLayout? = null
  private var bubbleView: LinearLayout? = null
  private var expandedCard: LinearLayout? = null
  private var params: WindowManager.LayoutParams? = null

  private var collapsed: Boolean = false

  // Minimized bubble views
  private var bubbleArtView: ImageView? = null
  private var bubblePeopleView: ImageView? = null
  private var bubbleCountView: TextView? = null
  private var bubbleDotView: View? = null

  // Expanded window views
  private var minBtn: ImageView? = null
  private var closeBtn: ImageView? = null
  private var titleView: TextView? = null
  private var codecView: TextView? = null
  private var participantsPill: LinearLayout? = null
  private var peopleIconView: ImageView? = null
  private var countView: TextView? = null
  private var liveDotView: View? = null
  private var volSlider: VolumeSeekView? = null
  private var volOutputView: TextView? = null
  private var speakerBtn: ImageView? = null
  private var playPauseBtn: ImageView? = null
  private var openBtn: ImageView? = null

  private var curDark: Boolean = false
  private var curVolPct: Int = 100
  private var prevVolPct: Int = 105
  private var lastState = OverlayState(
    title = "WAVEJAM LIVE",
    codecLabel = "ADPCM • 398K",
    participantCount = 1,
    isPlaying = true,
    volumePct = 100,
    isDark = false,
    artwork = null,
  )

  private val appLogoBitmap: Bitmap? by lazy {
    resolveAppLogoBitmap()
  }

  private data class OverlayState(
    val title: String,
    val codecLabel: String,
    val participantCount: Int,
    val isPlaying: Boolean,
    val volumePct: Int,
    val isDark: Boolean,
    val artwork: Bitmap?,
  )

  private data class Palette(
    val glassBg: Int,
    val glassBorder: Int,
    val ink: Int,
    val onInk: Int,
    val muted: Int,
    val softBg: Int,
    val trackBg: Int,
    val good: Int,
    val thumbRing: Int,
  )

  private fun paletteFor(dark: Boolean): Palette {
    return if (dark) {
      Palette(
        glassBg = Color.parseColor("#E31C1C1E"),
        glassBorder = Color.parseColor("#28FFFFFF"),
        ink = Color.parseColor("#F2F2F2"),
        onInk = Color.parseColor("#111111"),
        muted = Color.parseColor("#A3A3A8"),
        softBg = Color.parseColor("#1CFFFFFF"),
        trackBg = Color.parseColor("#34FFFFFF"),
        good = Color.parseColor("#C8F33C"),
        thumbRing = Color.parseColor("#EB1C1C1E"),
      )
    } else {
      Palette(
        glassBg = Color.parseColor("#EEFAF9F6"),
        glassBorder = Color.parseColor("#1A000000"),
        ink = Color.parseColor("#16161A"),
        onInk = Color.parseColor("#FFFFFF"),
        muted = Color.parseColor("#5F5E5A"),
        softBg = Color.parseColor("#13000000"),
        trackBg = Color.parseColor("#24000000"),
        good = Color.parseColor("#1E8A4C"),
        thumbRing = Color.parseColor("#F7FFFFFF"),
      )
    }
  }

  private val touchSlopPx: Int by lazy {
    val sysSlop = try { ViewConfiguration.get(appContext).scaledTouchSlop } catch (_: Exception) { 24 }
    maxOf(sysSlop, dp(10f))
  }

  private fun dp(v: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, appContext.resources.displayMetrics).toInt()

  private fun dpf(v: Float): Float =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, appContext.resources.displayMetrics)

  private fun pillDrawable(fillHex: Int, radiusDp: Float, strokeHex: Int? = null, strokeDp: Float = 1f): GradientDrawable {
    return GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(radiusDp)
      setColor(fillHex)
      if (strokeHex != null) {
        setStroke(dp(strokeDp).coerceAtLeast(1), strokeHex)
      }
    }
  }

  private fun resolveAppLogoBitmap(): Bitmap? {
    return try {
      val drawable = ContextCompat.getDrawable(appContext, R.mipmap.ic_launcher)
        ?: appContext.packageManager.getApplicationIcon(appContext.packageName)
      if (drawable is BitmapDrawable && drawable.bitmap != null && !drawable.bitmap.isRecycled) {
        drawable.bitmap
      } else {
        val size = dp(36f).coerceAtLeast(64)
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        drawable.setBounds(0, 0, size, size)
        drawable.draw(canvas)
        bmp
      }
    } catch (_: Exception) {
      null
    }
  }

  fun showOrUpdate(
    title: String,
    codecLabel: String,
    participantCount: Int,
    isPlaying: Boolean,
    volumePct: Int,
    isDark: Boolean,
    artwork: Bitmap? = null,
  ) {
    if (!canDrawOverlays(appContext)) {
      hide()
      return
    }
    val nextState = OverlayState(
      title = title.ifBlank { "WaveJam Live" },
      codecLabel = codecLabel.ifBlank { "ADPCM • 398K" },
      participantCount = participantCount.coerceAtLeast(1),
      isPlaying = isPlaying,
      volumePct = volumePct.coerceIn(0, 140),
      isDark = isDark,
      artwork = artwork,
    )
    mainHandler.post {
      if (!canDrawOverlays(appContext)) return@post
      lastState = nextState
      ensureAttached()
      applyState(nextState)
    }
  }

  fun hide() {
    mainHandler.post {
      detachInternal()
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun ensureAttached() {
    if (rootContainer != null) return
    val wm = appContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
    windowMgr = wm

    val pal = paletteFor(lastState.isDark)
    val screenW = appContext.resources.displayMetrics.widthPixels
    val winWidth = min(dp(266f), screenW - dp(24f))

    val container = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }

    // 1. Minimized Bubble Pill: Circular Art/Logo + Participant Count + Live Dot
    val bubble = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = pillDrawable(pal.glassBg, 24f, pal.glassBorder, 1.4f)
      setPadding(dp(6f), dp(5f), dp(10f), dp(5f))
      elevation = dpf(10f)
      isClickable = true
      visibility = View.GONE
    }
    val bArt = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(28f), dp(28f)).apply { rightMargin = dp(7f) }
      scaleType = ImageView.ScaleType.CENTER_CROP
      background = pillDrawable(pal.softBg, 14f)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }
    val bPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(13f), dp(13f)).apply { rightMargin = dp(4f) }
      scaleType = ImageView.ScaleType.FIT_CENTER
    }
    val bCount = TextView(appContext).apply {
      setTextColor(pal.ink)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
      text = "1"
    }
    val bDot = View(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(6f), dp(6f)).apply { leftMargin = dp(5f) }
      background = pillDrawable(pal.good, 3f)
    }
    bubble.addView(bArt)
    bubble.addView(bPeople)
    bubble.addView(bCount)
    bubble.addView(bDot)

    // 2. Compact Expanded Glass Window
    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = pillDrawable(pal.glassBg, 24f, pal.glassBorder, 1.4f)
      setPadding(dp(13f), dp(11f), dp(13f), dp(12f))
      elevation = dpf(12f)
      layoutParams = LinearLayout.LayoutParams(winWidth, LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    // Top row: [Minimize −] [Track Title + Codec & Participants Pill] [Close ✕]
    val topRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(30f), dp(30f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pal.softBg, 15f)
      contentDescription = "Minimize floating window"
      setOnClickListener {
        collapsed = true
        syncModeVisibility()
      }
    }

    val centerCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        leftMargin = dp(6f)
        rightMargin = dp(6f)
      }
    }

    val titleTv = TextView(appContext).apply {
      setTextColor(pal.ink)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      letterSpacing = 0.02f
      text = "WAVEJAM LIVE"
    }

    val subRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(2f)
      }
    }

    val cdTv = TextView(appContext).apply {
      setTextColor(pal.muted)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
      typeface = Typeface.MONOSPACE
      maxLines = 1
      text = "ADPCM • 398K"
    }

    val pcPill = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = pillDrawable(pal.softBg, 999f)
      setPadding(dp(7f), dp(2f), dp(7f), dp(2f))
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        leftMargin = dp(6f)
      }
    }

    val peopleIv = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(11f), dp(11f)).apply { rightMargin = dp(4f) }
      scaleType = ImageView.ScaleType.FIT_CENTER
    }

    val countTv = TextView(appContext).apply {
      setTextColor(pal.ink)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
      typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
      text = "1"
    }

    val dotView = View(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(5f), dp(5f)).apply { leftMargin = dp(4f) }
      background = pillDrawable(pal.good, 2.5f)
    }

    pcPill.addView(peopleIv)
    pcPill.addView(countTv)
    pcPill.addView(dotView)
    subRow.addView(cdTv)
    subRow.addView(pcPill)
    centerCol.addView(titleTv)
    centerCol.addView(subRow)

    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(30f), dp(30f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pal.softBg, 15f)
      contentDescription = "Close floating window"
      setOnClickListener {
        WaveJamCoordinator.shared?.dismissOverlayForBackground()
        hide()
      }
    }

    topRow.addView(mBtn)
    topRow.addView(centerCol)
    topRow.addView(cBtn)

    // Middle row: [Volume SeekBar 0..140%] [100% Output] (NO mute button here)
    val volRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(10f)
        bottomMargin = dp(10f)
      }
    }

    val slider = VolumeSeekView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, dp(24f), 1f).apply {
        rightMargin = dp(6f)
      }
      onChanged = { pct, finalRelease ->
        curVolPct = pct
        if (pct > 0) prevVolPct = pct
        volOutputView?.text = "${pct}%"
        refreshSpeakerGlyph()
        if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
          WaveJamCoordinator.shared?.setMasterVolumeFromOverlay(pct)
        }
      }
    }

    val outTv = TextView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(38f), LinearLayout.LayoutParams.WRAP_CONTENT)
      gravity = Gravity.END
      setTextColor(pal.ink)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
      text = "100%"
    }

    volRow.addView(slider)
    volRow.addView(outTv)

    // Bottom row: [Speaker Mute]  [48dp Play/Pause]  [Open App]
    val botRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    val spkBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(36f), dp(36f)).apply { rightMargin = dp(14f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pal.softBg, 18f)
      contentDescription = "Mute volume"
      setOnClickListener {
        val nextVol = if (curVolPct > 0) {
          prevVolPct = curVolPct
          0
        } else {
          if (prevVolPct > 0) prevVolPct else 105
        }
        curVolPct = nextVol
        volSlider?.setValue(nextVol)
        volOutputView?.text = "${nextVol}%"
        refreshSpeakerGlyph()
        WaveJamCoordinator.shared?.setMasterVolumeFromOverlay(nextVol)
      }
    }

    val ppBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(48f), dp(48f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pal.ink, 24f)
      elevation = dpf(3f)
      contentDescription = "Pause or resume broadcast"
      setOnClickListener {
        WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_TOGGLE_PLAY)
      }
    }

    val oBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(36f), dp(36f)).apply { leftMargin = dp(14f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pal.softBg, 18f)
      contentDescription = "Open WaveJam app"
      setOnClickListener {
        try {
          val i = Intent(appContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
          }
          appContext.startActivity(i)
        } catch (_: Exception) {
        }
      }
    }

    botRow.addView(spkBtn)
    botRow.addView(ppBtn)
    botRow.addView(oBtn)

    card.addView(topRow)
    card.addView(volRow)
    card.addView(botRow)

    container.addView(bubble)
    container.addView(card)

    val typeFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    } else {
      @Suppress("DEPRECATION")
      WindowManager.LayoutParams.TYPE_PHONE
    }
    val lp = WindowManager.LayoutParams(
      WindowManager.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.WRAP_CONTENT,
      typeFlag,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
      x = 0
      y = dp(76f)
    }

    card.setOnTouchListener(makeDragTouchListener(container, wm, lp))
    bubble.setOnTouchListener(makeDragTouchListener(container, wm, lp) {
      collapsed = false
      syncModeVisibility()
    })

    try {
      wm.addView(container, lp)
      rootContainer = container
      bubbleView = bubble
      expandedCard = card
      params = lp

      bubbleArtView = bArt
      bubblePeopleView = bPeople
      bubbleCountView = bCount
      bubbleDotView = bDot

      minBtn = mBtn
      closeBtn = cBtn
      titleView = titleTv
      codecView = cdTv
      participantsPill = pcPill
      peopleIconView = peopleIv
      countView = countTv
      liveDotView = dotView
      volSlider = slider
      volOutputView = outTv
      speakerBtn = spkBtn
      playPauseBtn = ppBtn
      openBtn = oBtn
      syncModeVisibility()
    } catch (_: Exception) {
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun makeDragTouchListener(
    targetView: View,
    wm: WindowManager,
    lp: WindowManager.LayoutParams,
    onTap: (() -> Unit)? = null,
  ): View.OnTouchListener {
    var initX = 0
    var initY = 0
    var touchX = 0f
    var touchY = 0f
    var moved = false
    return View.OnTouchListener { _, ev ->
      when (ev.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          initX = lp.x
          initY = lp.y
          touchX = ev.rawX
          touchY = ev.rawY
          moved = false
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = (ev.rawX - touchX).toInt()
          val dy = (ev.rawY - touchY).toInt()
          if (abs(dx) > touchSlopPx || abs(dy) > touchSlopPx) moved = true
          if (moved) {
            val maxShift = (appContext.resources.displayMetrics.widthPixels - targetView.width).coerceAtLeast(0) / 2
            lp.x = (initX + dx).coerceIn(-maxShift, maxShift)
            lp.y = (initY + dy).coerceAtLeast(dp(24f))
            try { wm.updateViewLayout(targetView, lp) } catch (_: Exception) {}
          }
          moved
        }
        MotionEvent.ACTION_UP -> {
          if (!moved && onTap != null) {
            onTap()
            true
          } else {
            moved
          }
        }
        else -> false
      }
    }
  }

  private fun syncModeVisibility() {
    bubbleView?.visibility = if (collapsed) View.VISIBLE else View.GONE
    expandedCard?.visibility = if (collapsed) View.GONE else View.VISIBLE
    val rv = rootContainer
    val lp = params
    if (rv != null && lp != null) {
      if (!collapsed) {
        val screenW = appContext.resources.displayMetrics.widthPixels
        val estCardW = min(dp(266f), screenW - dp(24f))
        val maxShift = (screenW - estCardW).coerceAtLeast(0) / 2
        lp.x = lp.x.coerceIn(-maxShift, maxShift)
      }
      try {
        windowMgr?.updateViewLayout(rv, lp)
      } catch (_: Exception) {
      }
    }
  }

  private fun applyState(s: OverlayState) {
    val pal = paletteFor(s.isDark)
    curDark = s.isDark
    curVolPct = s.volumePct
    if (s.volumePct > 0) prevVolPct = s.volumePct

    // Bubble styling & song art vs app logo
    bubbleView?.background = pillDrawable(pal.glassBg, 24f, pal.glassBorder, 1.4f)
    bubblePeopleView?.setImageDrawable(PeopleDrawable(pal.ink, dpf(13f)))
    bubbleCountView?.apply {
      setTextColor(pal.ink)
      text = s.participantCount.toString()
    }
    val hasActiveOutput = s.isPlaying && s.volumePct > 0
    val songArt = s.artwork
    val bubbleBmp = if (hasActiveOutput && songArt != null && !songArt.isRecycled) songArt else appLogoBitmap
    if (bubbleBmp != null && !bubbleBmp.isRecycled) {
      bubbleArtView?.setImageBitmap(bubbleBmp)
    }
    bubbleDotView?.background = pillDrawable(if (hasActiveOutput) pal.good else pal.muted, 3f)

    // Expanded card styling
    expandedCard?.background = pillDrawable(pal.glassBg, 24f, pal.glassBorder, 1.4f)
    minBtn?.apply {
      background = pillDrawable(pal.softBg, 15f)
      setImageDrawable(MinimizeDrawable(pal.ink, dpf(14f)))
    }
    closeBtn?.apply {
      background = pillDrawable(pal.softBg, 15f)
      setImageDrawable(CloseDrawable(pal.ink, dpf(14f)))
    }
    titleView?.apply {
      setTextColor(pal.ink)
      text = s.title.uppercase()
    }
    codecView?.apply {
      setTextColor(pal.muted)
      text = if (s.isPlaying) s.codecLabel.uppercase() else "PAUSED • ${s.codecLabel.uppercase()}"
    }
    participantsPill?.background = pillDrawable(pal.softBg, 999f)
    peopleIconView?.setImageDrawable(PeopleDrawable(pal.ink, dpf(11f)))
    countView?.apply {
      setTextColor(pal.ink)
      text = s.participantCount.toString()
    }
    liveDotView?.background = pillDrawable(if (hasActiveOutput) pal.good else pal.muted, 2.5f)

    volSlider?.apply {
      setPalette(pal.ink, pal.trackBg, pal.thumbRing)
      setValue(s.volumePct)
    }
    volOutputView?.apply {
      setTextColor(pal.ink)
      text = "${s.volumePct}%"
    }
    refreshSpeakerGlyph()

    playPauseBtn?.apply {
      background = pillDrawable(pal.ink, 24f)
      setImageDrawable(PlayPauseDrawable(pal.onInk, s.isPlaying, dpf(20f)))
    }
    openBtn?.apply {
      background = pillDrawable(pal.softBg, 18f)
      setImageDrawable(OpenAppDrawable(pal.ink, dpf(16f)))
    }
    syncModeVisibility()
  }

  private fun refreshSpeakerGlyph() {
    val pal = paletteFor(curDark)
    val level = when {
      curVolPct <= 0 -> 0
      curVolPct < 50 -> 1
      else -> 2
    }
    speakerBtn?.apply {
      background = pillDrawable(pal.softBg, 18f)
      setImageDrawable(SpeakerDrawable(if (curVolPct <= 0) pal.muted else pal.ink, level, dpf(17f)))
    }
  }

  private fun detachInternal() {
    val rv = rootContainer ?: return
    rootContainer = null
    bubbleView = null
    expandedCard = null
    params = null
    bubbleArtView = null
    bubblePeopleView = null
    bubbleCountView = null
    bubbleDotView = null
    minBtn = null
    closeBtn = null
    titleView = null
    codecView = null
    participantsPill = null
    peopleIconView = null
    countView = null
    liveDotView = null
    volSlider = null
    volOutputView = null
    speakerBtn = null
    playPauseBtn = null
    openBtn = null
    try {
      windowMgr?.removeView(rv)
    } catch (_: Exception) {
    }
  }

  private inner class VolumeSeekView(ctx: Context) : View(ctx) {
    private var valPct: Int = 100
    private var fillHex: Int = Color.parseColor("#16161A")
    private var trackHex: Int = Color.parseColor("#24000000")
    private var ringHex: Int = Color.WHITE
    private var dragging: Boolean = false
    private var lastDispatchedAt: Long = 0L
    var onChanged: ((Int, Boolean) -> Unit)? = null

    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val thumbPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rect = RectF()

    fun setPalette(ink: Int, track: Int, ring: Int) {
      fillHex = ink
      trackHex = track
      ringHex = ring
      invalidate()
    }

    fun setValue(nextPct: Int) {
      val clamped = nextPct.coerceIn(0, 140)
      if (!dragging && clamped != valPct) {
        valPct = clamped
        invalidate()
      }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          dragging = true
          parent?.requestDisallowInterceptTouchEvent(true)
          updateFromX(event.x, finalRelease = false)
          return true
        }
        MotionEvent.ACTION_MOVE -> {
          updateFromX(event.x, finalRelease = false)
          return true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          updateFromX(event.x, finalRelease = true)
          dragging = false
          parent?.requestDisallowInterceptTouchEvent(false)
          return true
        }
      }
      return super.onTouchEvent(event)
    }

    private fun updateFromX(rawX: Float, finalRelease: Boolean) {
      val pad = dpf(8f)
      val usable = (width - pad * 2f).coerceAtLeast(1f)
      val norm = ((rawX - pad) / usable).coerceIn(0f, 1f)
      val next = (norm * 140f).roundToInt().coerceIn(0, 140)
      val changed = next != valPct
      valPct = next
      invalidate()
      val now = System.currentTimeMillis()
      if (finalRelease || (changed && now - lastDispatchedAt >= 50L)) {
        lastDispatchedAt = now
        onChanged?.invoke(next, finalRelease)
      }
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val pad = dpf(8f)
      val cy = height / 2f
      val trackH = dpf(5f)
      val usable = (width - pad * 2f).coerceAtLeast(1f)
      val ratio = valPct / 140f
      val thumbX = pad + usable * ratio

      trackPaint.color = trackHex
      rect.set(pad, cy - trackH / 2f, width - pad, cy + trackH / 2f)
      canvas.drawRoundRect(rect, trackH / 2f, trackH / 2f, trackPaint)

      fillPaint.color = fillHex
      rect.set(pad, cy - trackH / 2f, thumbX.coerceAtLeast(pad + trackH / 2f), cy + trackH / 2f)
      canvas.drawRoundRect(rect, trackH / 2f, trackH / 2f, fillPaint)

      ringPaint.color = ringHex
      canvas.drawCircle(thumbX, cy, dpf(8f), ringPaint)

      thumbPaint.color = fillHex
      canvas.drawCircle(thumbX, cy, dpf(5.8f), thumbPaint)
    }
  }

  private abstract class SvgDrawable(private val sizePx: Float) : Drawable() {
    override fun getIntrinsicWidth(): Int = sizePx.roundToInt()
    override fun getIntrinsicHeight(): Int = sizePx.roundToInt()
    override fun setAlpha(alpha: Int) {}
    override fun setColorFilter(cf: android.graphics.ColorFilter?) {}
    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
  }

  private class MinimizeDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.13f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      canvas.drawLine(6f * s, 12f * s, 18f * s, 12f * s, p)
    }
  }

  private class OpenAppDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.105f
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      val path = Path().apply {
        moveTo(14f * s, 4f * s); lineTo(20f * s, 4f * s); lineTo(20f * s, 10f * s)
        moveTo(20f * s, 4f * s); lineTo(11f * s, 13f * s)
        moveTo(18f * s, 14f * s); lineTo(18f * s, 19f * s)
        quadTo(18f * s, 20f * s, 17f * s, 20f * s)
        lineTo(5f * s, 20f * s)
        quadTo(4f * s, 20f * s, 4f * s, 19f * s)
        lineTo(4f * s, 7f * s)
        quadTo(4f * s, 6f * s, 5f * s, 6f * s)
        lineTo(10f * s, 6f * s)
      }
      canvas.drawPath(path, p)
    }
  }

  private class CloseDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.12f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      canvas.drawLine(6f * s, 6f * s, 18f * s, 18f * s, p)
      canvas.drawLine(18f * s, 6f * s, 6f * s, 18f * s, p)
    }
  }

  private class PeopleDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      canvas.drawCircle(9.5f * s, 8f * s, 3.3f * s, p)
      val body1 = Path().apply {
        moveTo(2.5f * s, 19.5f * s)
        quadTo(2.5f * s, 14.2f * s, 9.5f * s, 14.2f * s)
        quadTo(16.5f * s, 14.2f * s, 16.5f * s, 19.5f * s)
        close()
      }
      canvas.drawPath(body1, p)
      canvas.drawCircle(16.5f * s, 9f * s, 2.5f * s, p)
      val body2 = Path().apply {
        moveTo(16f * s, 14.5f * s)
        quadTo(21.5f * s, 14.8f * s, 21.8f * s, 19.5f * s)
        lineTo(17.5f * s, 19.5f * s)
        close()
      }
      canvas.drawPath(body2, p)
    }
  }

  private class SpeakerDrawable(color: Int, private val level: Int, private val sz: Float) : SvgDrawable(sz) {
    private val fillP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }
    private val strokeP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.1f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      val body = Path().apply {
        moveTo(3f * s, 9f * s)
        lineTo(7f * s, 9f * s)
        lineTo(12f * s, 5f * s)
        lineTo(12f * s, 19f * s)
        lineTo(7f * s, 15f * s)
        lineTo(3f * s, 15f * s)
        close()
      }
      canvas.drawPath(body, fillP)
      if (level == 0) {
        canvas.drawLine(16f * s, 9f * s, 21f * s, 15f * s, strokeP)
        canvas.drawLine(21f * s, 9f * s, 16f * s, 15f * s, strokeP)
      } else {
        val arc1 = RectF(13f * s, 8.2f * s, 17f * s, 15.8f * s)
        canvas.drawArc(arc1, -55f, 110f, false, strokeP)
        if (level >= 2) {
          val arc2 = RectF(14.8f * s, 5.5f * s, 20.5f * s, 18.5f * s)
          canvas.drawArc(arc2, -58f, 116f, false, strokeP)
        }
      }
    }
  }

  private class PlayPauseDrawable(color: Int, private val playing: Boolean, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      if (playing) {
        val r1 = RectF(6.5f * s, 5f * s, 10.2f * s, 19f * s)
        val r2 = RectF(13.8f * s, 5f * s, 17.5f * s, 19f * s)
        canvas.drawRoundRect(r1, 1.4f * s, 1.4f * s, p)
        canvas.drawRoundRect(r2, 1.4f * s, 1.4f * s, p)
      } else {
        val tri = Path().apply {
          moveTo(8f * s, 5f * s)
          lineTo(19f * s, 12f * s)
          lineTo(8f * s, 19f * s)
          close()
        }
        canvas.drawPath(tri, p)
      }
    }
  }
}
