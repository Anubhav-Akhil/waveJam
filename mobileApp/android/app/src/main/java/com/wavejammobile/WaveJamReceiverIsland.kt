package com.wavejammobile

import android.annotation.SuppressLint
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
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Dynamic Island-style floating mini player overlay exclusively for WaveJam Receivers:
 * - Minimized Island: top-center black capsule clearing the camera cutout with rounded-square
 *   album artwork (left) and 4 live warm-orange audio equalizer bars (right).
 * - Open Island: wide sleek pitch-black top card with squircle album art, Song Title +
 *   Artist + Participant icon/count, crisp Play/Pause toggle, smooth 0-150% capsule volume
 *   slider flanked by speaker glyphs, and matching monochrome Minimize (−) / Close (✕) buttons.
 */
class WaveJamReceiverIsland(private val appContext: Context) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var windowMgr: WindowManager? = null
  private var rootContainer: FrameLayout? = null
  private var minimizedPill: LinearLayout? = null
  private var openCard: LinearLayout? = null
  private var params: WindowManager.LayoutParams? = null

  @Volatile private var collapsed: Boolean = false
  @Volatile private var attachedFlag: Boolean = false

  private var hasCustomMiniPos: Boolean = false
  private var savedMiniX: Int = 0
  private var savedMiniY: Int = 0

  // Minimized Island views
  private var miniArtView: ImageView? = null
  private var miniWaveView: IslandWaveBarsView? = null

  // Open Island views
  private var openMinBtn: ImageView? = null
  private var openCloseBtn: ImageView? = null
  private var openArtView: ImageView? = null
  private var openTitleView: TextView? = null
  private var openSubTextView: TextView? = null
  private var openPeopleIcon: ImageView? = null
  private var openCountView: TextView? = null
  private var openPlayPauseBtn: ImageView? = null
  private var volLowBtn: ImageView? = null
  private var volHighBtn: ImageView? = null
  private var volSlider: CapsuleVolumeBar? = null

  private var curVolPct: Int = 140
  private var prevVolPct: Int = 100
  private var lastAppliedArtBmp: Bitmap? = null
  private var lastState = IslandState(
    title = "WaveJam Live",
    subtitle = "Waiting for host audio",
    participantCount = 1,
    isPlaying = false,
    streamActive = false,
    volumePct = 140,
    artwork = null,
  )

  private val appLogoBitmap: Bitmap? by lazy {
    resolveAppLogoBitmap()
  }

  private data class IslandState(
    val title: String,
    val subtitle: String,
    val participantCount: Int,
    val isPlaying: Boolean,
    val streamActive: Boolean,
    val volumePct: Int,
    val artwork: Bitmap?,
  )

  private val touchSlopPx: Int by lazy {
    val sysSlop = try { ViewConfiguration.get(appContext).scaledTouchSlop } catch (_: Exception) { 24 }
    maxOf(sysSlop, dp(16f))
  }

  private fun dp(v: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, appContext.resources.displayMetrics).toInt()

  private fun dpf(v: Float): Float =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, appContext.resources.displayMetrics)

  private fun pillDrawable(fillHex: Int, radiusDp: Float, strokeHex: Int? = null, strokeDp: Float = 0.85f): GradientDrawable {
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
        val size = dp(48f).coerceAtLeast(96)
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

  private fun statusBarHeightPx(): Int {
    return try {
      val resId = appContext.resources.getIdentifier("status_bar_height", "dimen", "android")
      if (resId > 0) appContext.resources.getDimensionPixelSize(resId).coerceIn(dp(20f), dp(52f))
      else dp(32f)
    } catch (_: Exception) {
      dp(32f)
    }
  }

  fun isMinimizedAndVisible(): Boolean = attachedFlag && collapsed

  fun resetMode() {
    collapsed = false
    hasCustomMiniPos = false
  }

  fun showOrUpdate(
    title: String,
    subtitle: String,
    participantCount: Int,
    isPlaying: Boolean,
    streamActive: Boolean,
    volumePct: Int,
    artwork: Bitmap? = null,
  ) {
    if (!WaveJamFloatingOverlay.canDrawOverlays(appContext)) {
      hide(reset = false)
      return
    }
    val nextState = IslandState(
      title = title.ifBlank { "WaveJam Live" },
      subtitle = subtitle.ifBlank { "Live Jam" },
      participantCount = participantCount.coerceAtLeast(1),
      isPlaying = isPlaying,
      streamActive = streamActive,
      volumePct = volumePct.coerceIn(0, 150),
      artwork = artwork,
    )
    mainHandler.post {
      if (!WaveJamFloatingOverlay.canDrawOverlays(appContext)) return@post
      lastState = nextState
      ensureAttached()
      applyState(nextState)
    }
  }

  fun updateWaveformLevels(levels4: FloatArray) {
    if (!attachedFlag || !collapsed) return
    mainHandler.post {
      if (!attachedFlag || !collapsed) return@post
      miniWaveView?.pushLevels(levels4, active = lastState.isPlaying && lastState.volumePct > 0)
    }
  }

  fun hide(reset: Boolean = false) {
    if (reset) {
      collapsed = false
      hasCustomMiniPos = false
    }
    mainHandler.post {
      detachInternal()
    }
  }

  private fun openWidthPx(): Int {
    val screenW = appContext.resources.displayMetrics.widthPixels
    return min(dp(352f), screenW - dp(20f))
  }

  private fun miniWidthPx(): Int {
    val w = minimizedPill?.width ?: 0
    return if (w > dp(70f)) w else dp(136f)
  }

  private fun openAppFromIsland() {
    try {
      val i = Intent(appContext, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      appContext.startActivity(i)
    } catch (_: Exception) {
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun ensureAttached() {
    if (rootContainer != null) return
    val wm = appContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
    windowMgr = wm

    val screenW = appContext.resources.displayMetrics.widthPixels
    val openW = openWidthPx()
    val pillBg = Color.parseColor("#000000")
    val pillBorder = Color.parseColor("#24FFFFFF")
    val ink = Color.parseColor("#FFFFFF")
    val muted = Color.parseColor("#A1A1AA")
    val microBtnFill = Color.parseColor("#18181B")
    val microBtnStroke = Color.parseColor("#2E2E34")
    val microBtnInk = Color.parseColor("#E4E4E7")
    val handleHex = Color.parseColor("#38383C")

    if (!hasCustomMiniPos) {
      savedMiniX = ((screenW - dp(136f)) / 2).coerceAtLeast(dp(8f))
      savedMiniY = statusBarHeightPx() + dp(2f)
    }

    val container = FrameLayout(appContext)

    // 1. Minimized Top Dynamic Island Pill: [Squircle Art] [Camera Cutout Gap] [4 Orange Bars]
    val mini = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = pillDrawable(pillBg, 999f, pillBorder, 0.75f)
      setPadding(dp(7f), dp(5f), dp(10f), dp(5f))
      elevation = dpf(14f)
      isClickable = true
      layoutParams = FrameLayout.LayoutParams(dp(136f), dp(32f))
      visibility = View.GONE
    }

    val mArt = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(22f), dp(22f))
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, view.width, view.height, dpf(6f))
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }

    val cutoutSpacer = View(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, dp(1f), 1f)
    }

    val mWave = IslandWaveBarsView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(22f), dp(18f))
    }

    mini.addView(mArt)
    mini.addView(cutoutSpacer)
    mini.addView(mWave)

    // 2. Open Dynamic Island Card matching uploaded design + compact monochrome Minimize & Close buttons
    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = pillDrawable(pillBg, 30f, pillBorder, 0.85f)
      setPadding(dp(16f), dp(9f), dp(16f), dp(15f))
      elevation = dpf(20f)
      layoutParams = FrameLayout.LayoutParams(openW, FrameLayout.LayoutParams.WRAP_CONTENT)
    }

    // Subtle monochrome top utility row: [spacer] [center drag bar] [(−) (✕)]
    val topBar = FrameLayout(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(22f)).apply {
        bottomMargin = dp(4f)
      }
    }

    val grabHandle = View(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(30f), dp(3.5f), Gravity.CENTER)
      background = pillDrawable(handleHex, 999f)
    }

    val miniCloseRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.MATCH_PARENT, Gravity.END or Gravity.CENTER_VERTICAL)
    }

    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(20f), dp(20f)).apply { rightMargin = dp(6f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microBtnFill, 10f, microBtnStroke, 0.8f)
      contentDescription = "Minimize receiver island"
      setImageDrawable(MinimizeDrawable(microBtnInk, dpf(11f)))
      setOnClickListener {
        switchCollapsedState(nextCollapsed = true, animate = true)
      }
    }

    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(20f), dp(20f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microBtnFill, 10f, microBtnStroke, 0.8f)
      contentDescription = "Close receiver island"
      setImageDrawable(CloseDrawable(microBtnInk, dpf(10.5f)))
      setOnClickListener {
        WaveJamCoordinator.shared?.dismissOverlayForBackground()
        hide(reset = false)
      }
    }

    miniCloseRow.addView(mBtn)
    miniCloseRow.addView(cBtn)
    topBar.addView(grabHandle)
    topBar.addView(miniCloseRow)

    // Middle track row: [Squircle Art] [Title / Artist 👥 Count] [Crisp White Play/Pause]
    val mediaRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    val oArt = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(50f), dp(50f)).apply { rightMargin = dp(13f) }
      scaleType = ImageView.ScaleType.CENTER_CROP
      background = pillDrawable(Color.parseColor("#161618"), 13f)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, view.width, view.height, dpf(13f))
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }

    val metaCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        rightMargin = dp(10f)
      }
    }

    val oTitle = TextView(appContext).apply {
      setTextColor(ink)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }

    val subRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(2f)
      }
    }

    val oSub = TextView(appContext).apply {
      setTextColor(muted)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      maxWidth = (openW - dp(182f)).coerceAtLeast(dp(90f))
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        rightMargin = dp(8f)
      }
      text = "Waiting for host"
    }

    val oPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(12f), dp(12f)).apply { rightMargin = dp(3.5f) }
      scaleType = ImageView.ScaleType.FIT_CENTER
      setImageDrawable(PeopleDrawable(muted, dpf(12f)))
    }

    val oCount = TextView(appContext).apply {
      setTextColor(muted)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      text = "1"
    }

    subRow.addView(oSub)
    subRow.addView(oPeople)
    subRow.addView(oCount)
    metaCol.addView(oTitle)
    metaCol.addView(subRow)

    val ppBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(38f), dp(38f))
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Play or pause WaveJam receiver audio"
      setOnClickListener {
        WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_TOGGLE_PLAY)
      }
    }

    mediaRow.addView(oArt)
    mediaRow.addView(metaCol)
    mediaRow.addView(ppBtn)

    // Bottom volume slider row: [Speaker Low] [Capsule Bar 0..150%] [Speaker High]
    val volRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(13f)
      }
    }

    val vLow = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(26f)).apply { rightMargin = dp(8f) }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Mute receiver volume"
      setOnClickListener {
        val nextPct = if (curVolPct > 0) {
          prevVolPct = curVolPct
          0
        } else {
          if (prevVolPct > 0) prevVolPct else 100
        }
        curVolPct = nextPct
        volSlider?.setValue(nextPct)
        refreshSpeakerIcons()
        WaveJamCoordinator.shared?.setReceiverVolumeFromOverlay(nextPct)
      }
    }

    val slider = CapsuleVolumeBar(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, dp(24f), 1f)
      onChanged = { pct, finalRelease ->
        curVolPct = pct
        if (pct > 0) prevVolPct = pct
        refreshSpeakerIcons()
        if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
          WaveJamCoordinator.shared?.setReceiverVolumeFromOverlay(pct)
        }
      }
    }

    val vHigh = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(26f)).apply { leftMargin = dp(8f) }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Increase receiver volume"
      setImageDrawable(SpeakerDrawable(muted, level = 2, dpf(16f)))
      setOnClickListener {
        val nextPct = (curVolPct + 10).coerceAtMost(150)
        curVolPct = nextPct
        if (nextPct > 0) prevVolPct = nextPct
        volSlider?.setValue(nextPct)
        refreshSpeakerIcons()
        WaveJamCoordinator.shared?.setReceiverVolumeFromOverlay(nextPct)
      }
    }

    volRow.addView(vLow)
    volRow.addView(slider)
    volRow.addView(vHigh)

    card.addView(topBar)
    card.addView(mediaRow)
    card.addView(volRow)

    container.addView(mini)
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
      gravity = Gravity.TOP or Gravity.START
      x = ((screenW - openW) / 2).coerceAtLeast(dp(10f))
      y = statusBarHeightPx() + dp(4f)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }

    mini.setOnTouchListener(makeIslandTouchListener(container, wm, lp, isMini = true) {
      switchCollapsedState(nextCollapsed = false, animate = true)
    })
    card.setOnTouchListener(makeIslandTouchListener(
      container,
      wm,
      lp,
      isMini = false,
      onSwipeUp = { switchCollapsedState(nextCollapsed = true, animate = true) },
      onTap = { openAppFromIsland() },
    ))

    try {
      wm.addView(container, lp)
      rootContainer = container
      minimizedPill = mini
      openCard = card
      params = lp
      attachedFlag = true

      miniArtView = mArt
      miniWaveView = mWave
      openMinBtn = mBtn
      openCloseBtn = cBtn
      openArtView = oArt
      openTitleView = oTitle
      openSubTextView = oSub
      openPeopleIcon = oPeople
      openCountView = oCount
      openPlayPauseBtn = ppBtn
      volLowBtn = vLow
      volHighBtn = vHigh
      volSlider = slider

      switchCollapsedState(collapsed, animate = false)
    } catch (_: Exception) {
    }
  }

  private fun switchCollapsedState(nextCollapsed: Boolean, animate: Boolean) {
    collapsed = nextCollapsed
    val mini = minimizedPill ?: return
    val card = openCard ?: return
    val rv = rootContainer ?: return
    val lp = params ?: return
    val dm = appContext.resources.displayMetrics
    val screenW = dm.widthPixels
    val screenH = dm.heightPixels

    mini.animate().cancel()
    card.animate().cancel()

    if (nextCollapsed) {
      val targetW = miniWidthPx().coerceAtLeast(dp(136f))
      lp.width = targetW
      lp.height = WindowManager.LayoutParams.WRAP_CONTENT
      lp.x = if (hasCustomMiniPos) {
        savedMiniX.coerceIn(dp(6f), (screenW - targetW - dp(6f)).coerceAtLeast(dp(6f)))
      } else {
        ((screenW - targetW) / 2).coerceAtLeast(dp(6f))
      }
      lp.y = if (hasCustomMiniPos) {
        savedMiniY.coerceIn(dp(4f), (screenH - dp(40f)).coerceAtLeast(dp(4f)))
      } else {
        statusBarHeightPx() + dp(2f)
      }
      card.visibility = View.GONE
      card.scaleX = 1f
      card.scaleY = 1f
      card.alpha = 1f
      mini.visibility = View.VISIBLE
      if (animate) {
        mini.scaleX = 1.18f
        mini.scaleY = 1.18f
        mini.alpha = 0.78f
        mini.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(190L)
          .setInterpolator(DecelerateInterpolator(1.6f))
          .start()
      } else {
        mini.scaleX = 1f
        mini.scaleY = 1f
        mini.alpha = 1f
      }
    } else {
      val openW = openWidthPx()
      lp.width = openW
      lp.height = WindowManager.LayoutParams.WRAP_CONTENT
      lp.x = ((screenW - openW) / 2).coerceAtLeast(dp(10f))
      lp.y = statusBarHeightPx() + dp(4f)
      mini.visibility = View.GONE
      mini.scaleX = 1f
      mini.scaleY = 1f
      mini.alpha = 1f
      card.visibility = View.VISIBLE
      if (animate) {
        card.scaleX = 0.78f
        card.scaleY = 0.78f
        card.alpha = 0.78f
        card.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(210L)
          .setInterpolator(OvershootInterpolator(0.85f))
          .start()
      } else {
        card.scaleX = 1f
        card.scaleY = 1f
        card.alpha = 1f
      }
    }
    try {
      windowMgr?.updateViewLayout(rv, lp)
    } catch (_: Exception) {
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun makeIslandTouchListener(
    root: View,
    wm: WindowManager,
    lp: WindowManager.LayoutParams,
    isMini: Boolean,
    onSwipeUp: (() -> Unit)? = null,
    onTap: (() -> Unit)? = null,
  ): View.OnTouchListener {
    var initX = 0
    var initY = 0
    var downRawX = 0f
    var downRawY = 0f
    var moved = false
    return View.OnTouchListener { _, ev ->
      val dm = appContext.resources.displayMetrics
      val screenW = dm.widthPixels
      val screenH = dm.heightPixels
      when (ev.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          initX = lp.x
          initY = lp.y
          downRawX = ev.rawX
          downRawY = ev.rawY
          moved = false
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = (ev.rawX - downRawX).toInt()
          val dy = (ev.rawY - downRawY).toInt()
          if (abs(dx) > touchSlopPx || abs(dy) > touchSlopPx) {
            moved = true
          }
          if (moved && isMini) {
            val w = miniWidthPx()
            val h = dp(32f)
            lp.x = (initX + dx).coerceIn(dp(6f), (screenW - w - dp(6f)).coerceAtLeast(dp(6f)))
            lp.y = (initY + dy).coerceIn(dp(4f), (screenH - h - dp(20f)).coerceAtLeast(dp(4f)))
            try { wm.updateViewLayout(root, lp) } catch (_: Exception) {}
          }
          moved
        }
        MotionEvent.ACTION_UP -> {
          val totalDy = ev.rawY - downRawY
          val totalDx = ev.rawX - downRawX
          if (!isMini && onSwipeUp != null && totalDy < -dp(24f) && abs(totalDy) > abs(totalDx)) {
            onSwipeUp()
            true
          } else if (moved && isMini && (abs(totalDx) + abs(totalDy) >= dp(26f))) {
            hasCustomMiniPos = true
            savedMiniX = lp.x
            savedMiniY = lp.y
            true
          } else if (onTap != null && (!moved || (isMini && abs(totalDx) + abs(totalDy) < dp(26f)))) {
            if (isMini && moved) {
              lp.x = initX
              lp.y = initY
            }
            onTap()
            true
          } else {
            moved
          }
        }
        MotionEvent.ACTION_CANCEL -> {
          if (isMini && moved) {
            lp.x = initX
            lp.y = initY
            try { wm.updateViewLayout(root, lp) } catch (_: Exception) {}
          }
          false
        }
        else -> false
      }
    }
  }

  private fun applyState(s: IslandState) {
    curVolPct = s.volumePct
    if (s.volumePct > 0) prevVolPct = s.volumePct

    val artBmp = if (s.artwork != null && !s.artwork.isRecycled) s.artwork else appLogoBitmap
    if (artBmp != null && !artBmp.isRecycled && artBmp !== lastAppliedArtBmp) {
      lastAppliedArtBmp = artBmp
      miniArtView?.setImageBitmap(artBmp)
      openArtView?.setImageBitmap(artBmp)
    }

    miniWaveView?.setActiveState(s.isPlaying && s.volumePct > 0)
    openTitleView?.text = s.title
    openSubTextView?.text = s.subtitle
    openCountView?.text = s.participantCount.toString()

    openPlayPauseBtn?.setImageDrawable(
      PlayPauseDrawable(Color.WHITE, s.isPlaying, dpf(20f)),
    )
    volSlider?.setValue(s.volumePct)
    refreshSpeakerIcons()
  }

  private fun refreshSpeakerIcons() {
    val mutedIconColor = Color.parseColor("#A1A1AA")
    val level = if (curVolPct <= 0) 0 else 1
    volLowBtn?.setImageDrawable(SpeakerDrawable(mutedIconColor, level, dpf(15f)))
    volHighBtn?.setImageDrawable(SpeakerDrawable(mutedIconColor, 2, dpf(16f)))
  }

  private fun detachInternal() {
    val rv = rootContainer ?: return
    attachedFlag = false
    lastAppliedArtBmp = null
    rootContainer = null
    minimizedPill = null
    openCard = null
    params = null
    miniArtView = null
    miniWaveView = null
    openMinBtn = null
    openCloseBtn = null
    openArtView = null
    openTitleView = null
    openSubTextView = null
    openPeopleIcon = null
    openCountView = null
    openPlayPauseBtn = null
    volLowBtn = null
    volHighBtn = null
    volSlider = null
    try {
      windowMgr?.removeView(rv)
    } catch (_: Exception) {
    }
  }

  /**
   * 4 warm-orange animated waveform bars on the right side of the minimized Island pill.
   */
  private inner class IslandWaveBarsView(ctx: Context) : View(ctx) {
    private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.FILL
      color = Color.parseColor("#FF9F38")
    }
    private val rect = RectF()
    private val target = floatArrayOf(0.45f, 0.92f, 0.65f, 0.84f)
    private val current = floatArrayOf(0.24f, 0.24f, 0.24f, 0.24f)
    private var playing: Boolean = false

    fun setActiveState(active: Boolean) {
      val wasPlaying = playing
      playing = active
      if (!active) {
        for (i in 0 until 4) {
          target[i] = 0.22f
          current[i] = 0.22f
        }
        barPaint.color = Color.parseColor("#6E6E73")
        invalidate()
      } else {
        barPaint.color = Color.parseColor("#FF9F38")
        if (!wasPlaying) {
          current[0] = 0.42f; current[1] = 0.88f; current[2] = 0.62f; current[3] = 0.80f
          invalidate()
        }
      }
    }

    fun pushLevels(levels4: FloatArray, active: Boolean) {
      playing = active
      if (!active) {
        setActiveState(false)
        return
      }
      barPaint.color = Color.parseColor("#FF9F38")
      for (i in 0 until 4) {
        val raw = if (i < levels4.size) levels4[i] else 0.35f
        val base = raw.coerceIn(0.22f, 1.0f)
        target[i] = base
        current[i] = current[i] * 0.45f + base * 0.55f
      }
      invalidate()
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val w = width.toFloat().coerceAtLeast(1f)
      val h = height.toFloat().coerceAtLeast(1f)
      val count = 4
      val gap = w * 0.14f
      val barW = ((w - gap * (count - 1)) / count).coerceAtLeast(dpf(2f))
      val maxH = h * 0.88f
      val minH = dpf(3.2f)
      val cy = h / 2f

      for (i in 0 until count) {
        val amp = if (playing) current[i].coerceIn(0.24f, 1f) else 0.22f
        val bh = (minH + (maxH - minH) * amp).coerceAtMost(maxH)
        val x = i * (barW + gap)
        rect.set(x, cy - bh / 2f, x + barW, cy + bh / 2f)
        canvas.drawRoundRect(rect, barW / 2f, barW / 2f, barPaint)
      }
    }
  }

  /**
   * Seamless white-on-slate capsule volume bar (0% - 150%) matching the mockup design.
   */
  private inner class CapsuleVolumeBar(ctx: Context) : View(ctx) {
    private var valPct: Int = 140
    private var dragging: Boolean = false
    private var lastDispatchedAt: Long = 0L
    var onChanged: ((Int, Boolean) -> Unit)? = null

    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#3A3A3C")
      style = Paint.Style.FILL
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.FILL
    }
    private val rect = RectF()

    fun setValue(nextPct: Int) {
      val clamped = nextPct.coerceIn(0, 150)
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
          invalidate()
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
          invalidate()
          return true
        }
      }
      return super.onTouchEvent(event)
    }

    private fun updateFromX(rawX: Float, finalRelease: Boolean) {
      val usable = width.toFloat().coerceAtLeast(1f)
      val norm = (rawX / usable).coerceIn(0f, 1f)
      val next = (norm * 150f).roundToInt().coerceIn(0, 150)
      val changed = next != valPct
      valPct = next
      invalidate()
      val now = System.currentTimeMillis()
      if (finalRelease || (changed && now - lastDispatchedAt >= 45L)) {
        lastDispatchedAt = now
        onChanged?.invoke(next, finalRelease)
      }
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val barH = dpf(if (dragging) 8.5f else 6.5f)
      val cy = height / 2f
      val w = width.toFloat().coerceAtLeast(barH)
      val radius = barH / 2f

      rect.set(0f, cy - barH / 2f, w, cy + barH / 2f)
      canvas.drawRoundRect(rect, radius, radius, trackPaint)

      val ratio = (valPct / 150f).coerceIn(0f, 1f)
      if (ratio > 0.005f) {
        val fillW = (w * ratio).coerceAtLeast(barH)
        rect.set(0f, cy - barH / 2f, fillW.coerceAtMost(w), cy + barH / 2f)
        canvas.drawRoundRect(rect, radius, radius, fillPaint)
      }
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
      strokeWidth = sz * 0.14f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      canvas.drawLine(6f * s, 12f * s, 18f * s, 12f * s, p)
    }
  }

  private class CloseDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.14f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      canvas.drawLine(6.5f * s, 6.5f * s, 17.5f * s, 17.5f * s, p)
      canvas.drawLine(17.5f * s, 6.5f * s, 6.5f * s, 17.5f * s, p)
    }
  }

  private class PeopleDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      canvas.drawCircle(9.2f * s, 7.8f * s, 3.2f * s, p)
      val body1 = Path().apply {
        moveTo(2.4f * s, 19.5f * s)
        quadTo(2.4f * s, 14f * s, 9.2f * s, 14f * s)
        quadTo(16f * s, 14f * s, 16f * s, 19.5f * s)
        close()
      }
      canvas.drawPath(body1, p)
      canvas.drawCircle(16.6f * s, 8.8f * s, 2.4f * s, p)
      val body2 = Path().apply {
        moveTo(16.2f * s, 14.3f * s)
        quadTo(21.4f * s, 14.6f * s, 21.8f * s, 19.5f * s)
        lineTo(17.4f * s, 19.5f * s)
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
      strokeWidth = sz * 0.11f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      val body = Path().apply {
        moveTo(3f * s, 9.2f * s)
        lineTo(7f * s, 9.2f * s)
        lineTo(12f * s, 5.2f * s)
        lineTo(12f * s, 18.8f * s)
        lineTo(7f * s, 14.8f * s)
        lineTo(3f * s, 14.8f * s)
        close()
      }
      canvas.drawPath(body, fillP)
      if (level == 0) {
        canvas.drawLine(15.5f * s, 9.2f * s, 20.8f * s, 14.8f * s, strokeP)
        canvas.drawLine(20.8f * s, 9.2f * s, 15.5f * s, 14.8f * s, strokeP)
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
        val r1 = RectF(6.2f * s, 4.5f * s, 10.1f * s, 19.5f * s)
        val r2 = RectF(13.9f * s, 4.5f * s, 17.8f * s, 19.5f * s)
        canvas.drawRoundRect(r1, 1.4f * s, 1.4f * s, p)
        canvas.drawRoundRect(r2, 1.4f * s, 1.4f * s, p)
      } else {
        val tri = Path().apply {
          moveTo(7.5f * s, 4.5f * s)
          lineTo(19.5f * s, 12f * s)
          lineTo(7.5f * s, 19.5f * s)
          close()
        }
        canvas.drawPath(tri, p)
      }
    }
  }
}
