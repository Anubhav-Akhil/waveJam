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
 * Host Floating Controller supporting four selectable styles from Floating_player_code.zip:
 * 1) "smoked-glass" (`smoked-glass.html`) — Translucent smoked glass panel + small cover pill
 * 2) "cover-colour" (`cover-colour.html`) — Dynamic album-art palette panel & mini art+count pill
 * 3) "hardware" (`hardware.html`) — Tactile silver chassis, amber OLED display & working rotary knob
 * 4) "felt-tile" (`felt-tile.html`) — Sculpted white tile housing warm caramel felt bed & pebble keys
 */
class WaveJamFloatingOverlay(private val appContext: Context) {
  companion object {
    const val STYLE_SMOKED_GLASS = "smoked-glass"
    const val STYLE_COVER_COLOUR = "cover-colour"
    const val STYLE_HARDWARE = "hardware"
    const val STYLE_FELT_TILE = "felt-tile"

    fun normalizeStyle(raw: String?): String = when (raw?.trim()?.lowercase()) {
      STYLE_COVER_COLOUR, "cover-color", "cover", "color-cover" -> STYLE_COVER_COLOUR
      STYLE_HARDWARE -> STYLE_HARDWARE
      STYLE_FELT_TILE, "felt" -> STYLE_FELT_TILE
      else -> STYLE_SMOKED_GLASS
    }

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
  private var rootContainer: FrameLayout? = null
  private var bubbleView: View? = null
  private var expandedCard: View? = null
  private var params: WindowManager.LayoutParams? = null

  @Volatile private var currentStyle: String = STYLE_SMOKED_GLASS
  private var attachedStyle: String = ""
  @Volatile private var collapsed: Boolean = false
  @Volatile private var attachedFlag: Boolean = false
  @Volatile private var demoMode: Boolean = false

  // Persistent corner/side coordinates preserved across minimize/expand & close/reopen
  private var hasSavedPos: Boolean = false
  private var savedBubbleX: Int = 0
  private var savedBubbleY: Int = 0
  private var savedBubbleRightAligned: Boolean = true

  // Shared views across active Host style
  private var bubbleArtView: ImageView? = null
  private var bubbleWaveView: HostWaveBarsView? = null
  private var bubbleCountView: TextView? = null
  private var bubbleTitleView: TextView? = null
  private var bubblePlayPauseBtn: ImageView? = null
  private var bubbleMiniKnob: WjHardwareMiniKnobView? = null
  private var bubbleBgFrame: View? = null

  private var cardBgContainer: View? = null
  private var openArtView: ImageView? = null
  private var titleView: TextView? = null
  private var subtitleView: TextView? = null
  private var listeningDotView: View? = null
  private var listeningTextView: TextView? = null
  private var codecView: TextView? = null
  private var smokedSlider: SmokedVolumeBar? = null
  private var linearSlider: StyledLinearSlider? = null
  private var hardwareKnob: WjHardwareKnobView? = null
  private var oledMeterView: OledSegmentMeterView? = null
  private var volPctLabelView: TextView? = null
  private var playPauseBtn: ImageView? = null
  private var muteBtn: ImageView? = null

  private var curCoverTheme: WjCoverTheme = WjCoverPalette.DEFAULT_COVER_THEME
  private var curVolPct: Int = 100
  private var prevVolPct: Int = 100
  private var isMutedState: Boolean = false
  private var lastAppliedArtBmp: Bitmap? = null
  private var lastAppliedOpenArtBmp: Bitmap? = null
  private var lastPaletteBmp: Bitmap? = null
  private var lastState = OverlayState(
    title = "WaveJam Live",
    subtitle = "Whole Device Audio",
    codecLabel = "ADPCM, 398K",
    participantCount = 1,
    isPlaying = true,
    volumePct = 100,
    artwork = null,
  )

  private val appLogoBitmap: Bitmap? by lazy {
    resolveAppLogoBitmap()
  }

  private data class OverlayState(
    val title: String,
    val subtitle: String,
    val codecLabel: String,
    val participantCount: Int,
    val isPlaying: Boolean,
    val volumePct: Int,
    val artwork: Bitmap?,
  )

  private val touchSlopPx: Int by lazy {
    val sysSlop = try { ViewConfiguration.get(appContext).scaledTouchSlop } catch (_: Exception) { 24 }
    maxOf(sysSlop, dp(14f))
  }

  private fun dp(v: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, appContext.resources.displayMetrics).toInt()

  private fun dpf(v: Float): Float =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, appContext.resources.displayMetrics)

  private fun statusBarHeightPx(): Int {
    return try {
      val resId = appContext.resources.getIdentifier("status_bar_height", "dimen", "android")
      if (resId > 0) appContext.resources.getDimensionPixelSize(resId).coerceIn(dp(20f), dp(52f))
      else dp(32f)
    } catch (_: Exception) {
      dp(32f)
    }
  }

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

  private fun smokedCardDrawable(): GradientDrawable {
    return GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.argb(206, 38, 41, 54), Color.argb(226, 20, 22, 31)),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(32f)
      setStroke(dp(1f).coerceAtLeast(1), Color.argb(46, 255, 255, 255))
    }
  }

  private fun smokedBubbleDrawable(): GradientDrawable {
    return GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.argb(214, 38, 41, 54), Color.argb(232, 20, 22, 31)),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(25f)
      setStroke(dp(1f).coerceAtLeast(1), Color.argb(46, 255, 255, 255))
    }
  }

  private fun splitTitleAndSubtitle(rawTitle: String, fallbackSub: String): Pair<String, String> {
    val clean = rawTitle.trim()
    for (sep in listOf(" — ", " - ")) {
      val idx = clean.indexOf(sep)
      if (idx > 0 && idx + sep.length < clean.length) {
        val t = clean.substring(0, idx).trim()
        val a = clean.substring(idx + sep.length).trim()
        if (t.isNotEmpty()) return Pair(t, a.ifEmpty { fallbackSub })
      }
    }
    return Pair(clean.ifEmpty { "WaveJam Live" }, fallbackSub)
  }

  private fun resolveAppLogoBitmap(): Bitmap? {
    return try {
      val drawable = ContextCompat.getDrawable(appContext, R.mipmap.ic_launcher)
        ?: appContext.packageManager.getApplicationIcon(appContext.packageName)
      if (drawable is BitmapDrawable && drawable.bitmap != null && !drawable.bitmap.isRecycled) {
        drawable.bitmap
      } else {
        val size = dp(56f).coerceAtLeast(96)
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

  fun isMinimizedAndVisible(): Boolean = attachedFlag && collapsed

  fun setStyle(style: String) {
    val normalized = normalizeStyle(style)
    if (normalized == currentStyle) return
    currentStyle = normalized
    mainHandler.post {
      if (attachedFlag) {
        detachInternal()
        ensureAttached()
        applyState(lastState)
      }
    }
  }

  fun setCollapsedState(nextCollapsed: Boolean) {
    collapsed = nextCollapsed
    if (attachedFlag) {
      mainHandler.post {
        if (attachedFlag) switchCollapsedState(nextCollapsed, animate = true)
      }
    }
  }

  fun showOrUpdate(
    title: String,
    codecLabel: String,
    participantCount: Int,
    isPlaying: Boolean,
    volumePct: Int,
    @Suppress("UNUSED_PARAMETER") isDark: Boolean,
    artwork: Bitmap? = null,
    demo: Boolean = false,
  ) {
    if (!canDrawOverlays(appContext)) {
      hide()
      return
    }
    demoMode = demo
    val parsed = splitTitleAndSubtitle(title.ifBlank { "WaveJam Live" }, "waveJam Host")
    val formattedCodec = codecLabel.ifBlank { "ADPCM, 398K" }.replace(" • ", ", ")
    val nextState = OverlayState(
      title = parsed.first,
      subtitle = parsed.second,
      codecLabel = formattedCodec,
      participantCount = participantCount.coerceAtLeast(1),
      isPlaying = isPlaying,
      volumePct = volumePct.coerceIn(0, 140),
      artwork = artwork,
    )
    mainHandler.post {
      if (!canDrawOverlays(appContext)) return@post
      lastState = nextState
      ensureAttached()
      applyState(nextState)
    }
  }

  fun updateWaveformLevels(levels4: FloatArray) {
    if (!attachedFlag || !collapsed) return
    mainHandler.post {
      if (!attachedFlag || !collapsed) return@post
      bubbleWaveView?.pushLevels(levels4, active = lastState.isPlaying && lastState.volumePct > 0)
    }
  }

  fun hide(reset: Boolean = false) {
    demoMode = false
    if (reset) {
      collapsed = false
      hasSavedPos = false
    }
    mainHandler.post {
      detachInternal()
    }
  }

  private fun cardWidthPx(): Int {
    val screenW = appContext.resources.displayMetrics.widthPixels
    val wantedDp = when (currentStyle) {
      STYLE_COVER_COLOUR -> 356f
      STYLE_HARDWARE -> 352f
      STYLE_FELT_TILE -> 348f
      else -> 344f
    }
    return min(dp(wantedDp), screenW - dp(24f))
  }

  private fun estBubbleWidthPx(): Int {
    val w = bubbleView?.width ?: 0
    if (w > dp(48f)) return w
    return when (currentStyle) {
      STYLE_HARDWARE -> dp(74f)
      STYLE_FELT_TILE -> dp(76f)
      STYLE_COVER_COLOUR -> dp(104f)
      else -> dp(96f)
    }
  }

  private fun openAppFromOverlay() {
    if (demoMode) return
    try {
      val i = Intent(appContext, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      appContext.startActivity(i)
    } catch (_: Exception) {
    }
  }

  private fun handlePlayPauseTap() {
    if (demoMode) {
      val nextPlay = !lastState.isPlaying
      lastState = lastState.copy(isPlaying = nextPlay)
      applyState(lastState)
      return
    }
    WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_TOGGLE_PLAY)
  }

  private fun handleVolumeChanged(pct: Int, finalRelease: Boolean) {
    curVolPct = pct
    isMutedState = pct <= 0
    if (pct > 0) prevVolPct = pct
    refreshVolReadouts()
    if (demoMode) {
      lastState = lastState.copy(volumePct = pct)
      applyState(lastState)
      return
    }
    if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
      WaveJamCoordinator.shared?.setMasterVolumeFromOverlay(pct)
    }
  }

  private fun handleToggleMute() {
    val nextVol = if (curVolPct > 0 && !isMutedState) {
      prevVolPct = curVolPct
      0
    } else {
      if (prevVolPct > 0) prevVolPct else 100
    }
    curVolPct = nextVol
    isMutedState = nextVol <= 0
    refreshVolReadouts()
    if (demoMode) {
      lastState = lastState.copy(volumePct = nextVol)
      applyState(lastState)
      return
    }
    WaveJamCoordinator.shared?.setMasterVolumeFromOverlay(nextVol)
  }

  private fun handleCloseTap() {
    if (!demoMode) WaveJamCoordinator.shared?.dismissOverlayForBackground()
    hide()
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun ensureAttached() {
    if (rootContainer != null && attachedStyle == currentStyle) return
    if (rootContainer != null) detachInternal()

    val wm = appContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
    windowMgr = wm

    val screenW = appContext.resources.displayMetrics.widthPixels
    val winWidth = cardWidthPx()
    val safeTopY = statusBarHeightPx() + dp(4f)

    if (!hasSavedPos) {
      savedBubbleX = (screenW - estBubbleWidthPx() - dp(12f)).coerceAtLeast(dp(8f))
      savedBubbleY = safeTopY
      savedBubbleRightAligned = true
      hasSavedPos = true
    }

    val container = FrameLayout(appContext)
    when (currentStyle) {
      STYLE_COVER_COLOUR -> buildCoverColourStyle(container, winWidth)
      STYLE_HARDWARE -> buildHardwareStyle(container, winWidth)
      STYLE_FELT_TILE -> buildFeltTileStyle(container, winWidth)
      else -> buildSmokedGlassStyle(container, winWidth)
    }

    val typeFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    } else {
      @Suppress("DEPRECATION")
      WindowManager.LayoutParams.TYPE_PHONE
    }
    val initialX = computeTargetX(winWidth)
    val initialY = savedBubbleY.coerceAtLeast(safeTopY)

    val lp = WindowManager.LayoutParams(
      if (collapsed) WindowManager.LayoutParams.WRAP_CONTENT else winWidth,
      WindowManager.LayoutParams.WRAP_CONTENT,
      typeFlag,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      x = initialX
      y = initialY
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }

    expandedCard?.setOnTouchListener(makeDragTouchListener(container, wm, lp, isBubble = false))
    bubbleView?.setOnTouchListener(makeDragTouchListener(container, wm, lp, isBubble = true) {
      switchCollapsedState(nextCollapsed = false, animate = true)
    })

    try {
      wm.addView(container, lp)
      rootContainer = container
      params = lp
      attachedFlag = true
      attachedStyle = currentStyle
      switchCollapsedState(collapsed, animate = false)
    } catch (_: Exception) {
    }
  }

  private fun buildSmokedGlassStyle(container: FrameLayout, winWidth: Int) {
    val bubble = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = smokedBubbleDrawable()
      setPadding(dp(6f), dp(6f), dp(12f), dp(6f))
      elevation = dpf(14f)
      isClickable = true
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, dp(50f))
      visibility = View.GONE
    }

    val artBadge = FrameLayout(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(38f), dp(38f)).apply { rightMargin = dp(8f) }
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
    }

    val bArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
      scaleType = ImageView.ScaleType.CENTER_CROP
      setImageBitmap(appLogoBitmap)
    }
    val bScrim = View(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
      setBackgroundColor(Color.argb(115, 0, 0, 0))
    }
    val bWave = HostWaveBarsView(appContext, Color.parseColor("#B9F24A")).apply {
      layoutParams = FrameLayout.LayoutParams(dp(22f), dp(18f), Gravity.CENTER)
    }
    artBadge.addView(bArt)
    artBadge.addView(bScrim)
    artBadge.addView(bWave)

    val bPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(17f), dp(17f)).apply { rightMargin = dp(5f) }
      scaleType = ImageView.ScaleType.FIT_CENTER
      setImageDrawable(WjPeopleDrawable(Color.WHITE, dpf(17f)))
    }
    val bCount = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      text = "1"
    }
    bubble.addView(artBadge)
    bubble.addView(bPeople)
    bubble.addView(bCount)

    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = smokedCardDrawable()
      setPadding(dp(14f), dp(14f), dp(14f), dp(14f))
      elevation = dpf(18f)
      layoutParams = FrameLayout.LayoutParams(winWidth, FrameLayout.LayoutParams.WRAP_CONTENT)
    }

    val topRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val oArt = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(56f), dp(56f)).apply { rightMargin = dp(12f) }
      scaleType = ImageView.ScaleType.CENTER_CROP
      background = pillDrawable(Color.parseColor("#242834"), 18f)
      elevation = dpf(4f)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, view.width, view.height, dpf(18f))
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }
    val centerCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    val titleTv = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      letterSpacing = -0.02f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }
    val subTv = TextView(appContext).apply {
      setTextColor(Color.argb(199, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(3f)
      }
      text = "waveJam Host"
    }
    centerCol.addView(titleTv)
    centerCol.addView(subTv)

    val topActions = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        gravity = Gravity.TOP
        topMargin = -dp(4f)
        rightMargin = -dp(2f)
      }
    }
    val actionIconColor = Color.argb(217, 255, 255, 255)
    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(36f), dp(36f))
      scaleType = ImageView.ScaleType.CENTER
      setImageDrawable(WjMinimizeDrawable(actionIconColor, dpf(20f)))
      setOnClickListener { switchCollapsedState(nextCollapsed = true, animate = true) }
    }
    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(36f), dp(36f))
      scaleType = ImageView.ScaleType.CENTER
      setImageDrawable(WjCloseDrawable(actionIconColor, dpf(20f)))
      setOnClickListener { handleCloseTap() }
    }
    topActions.addView(mBtn)
    topActions.addView(cBtn)
    topRow.addView(oArt)
    topRow.addView(centerCol)
    topRow.addView(topActions)

    val slider = SmokedVolumeBar(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(46f)).apply {
        topMargin = dp(14f)
        bottomMargin = dp(14f)
      }
      onToggleMute = { handleToggleMute() }
      onChanged = { pct, finalRelease -> handleVolumeChanged(pct, finalRelease) }
    }

    val botRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val statusCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(2f), 0, 0, 0)
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        rightMargin = dp(10f)
      }
    }
    val listRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    val dotView = View(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(7f), dp(7f)).apply { rightMargin = dp(7f) }
      background = pillDrawable(Color.parseColor("#B9F24A"), 9f)
    }
    val listTv = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      maxLines = 1
      text = "1 listening"
    }
    listRow.addView(dotView)
    listRow.addView(listTv)

    val cdTv = TextView(appContext).apply {
      setTextColor(Color.argb(184, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(3f)
      }
      text = "ADPCM, 398K"
    }
    statusCol.addView(listRow)
    statusCol.addView(cdTv)

    val oBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(48f), dp(48f)).apply { rightMargin = dp(10f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(36, 255, 255, 255), 24f)
      setImageDrawable(WjOpenAppDrawable(Color.WHITE, dpf(20f)))
      setOnClickListener { openAppFromOverlay() }
    }
    val ppBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(72f), dp(48f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.WHITE, 24f)
      elevation = dpf(4f)
      setOnClickListener { handlePlayPauseTap() }
    }
    botRow.addView(statusCol)
    botRow.addView(oBtn)
    botRow.addView(ppBtn)

    card.addView(topRow)
    card.addView(slider)
    card.addView(botRow)
    container.addView(bubble)
    container.addView(card)

    bubbleView = bubble
    expandedCard = card
    bubbleArtView = bArt
    bubbleWaveView = bWave
    bubbleCountView = bCount
    bubbleTitleView = null
    bubblePlayPauseBtn = null
    bubbleMiniKnob = null
    bubbleBgFrame = bubble
    cardBgContainer = card
    openArtView = oArt
    titleView = titleTv
    subtitleView = subTv
    listeningDotView = dotView
    listeningTextView = listTv
    codecView = cdTv
    smokedSlider = slider
    linearSlider = null
    hardwareKnob = null
    oledMeterView = null
    volPctLabelView = null
    playPauseBtn = ppBtn
    muteBtn = null
  }

  private fun buildCoverColourStyle(container: FrameLayout, winWidth: Int) {
    val theme = WjCoverPalette.fromBitmap(lastState.artwork)
    curCoverTheme = theme

    // 1. Mini Cover Colour pill (`cover-colour.html`: 54dp tall, cover circle + gold count badge + Play button)
    val miniWrap = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(106f), dp(58f))
      visibility = View.GONE
      isClickable = true
    }
    val miniBg = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(5f), dp(5f), dp(6f), dp(5f))
      elevation = dpf(14f)
      layoutParams = FrameLayout.LayoutParams(dp(102f), dp(54f), Gravity.BOTTOM or Gravity.START)
    }
    val bArt = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(44f), dp(44f)).apply { rightMargin = dp(6f) }
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }
    val bPlay = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(38, 255, 255, 255), 21f)
      setOnClickListener { handlePlayPauseTap() }
    }
    miniBg.addView(bArt)
    miniBg.addView(bPlay)

    val bBadge = TextView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(20f), dp(20f), Gravity.TOP or Gravity.START).apply {
        leftMargin = dp(34f)
        topMargin = dp(1f)
      }
      gravity = Gravity.CENTER
      setTextColor(theme.pillDark)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      background = pillDrawable(theme.accentColor, 10f)
      elevation = dpf(16f)
      text = "1"
    }
    miniWrap.addView(miniBg)
    miniWrap.addView(bBadge)

    // 2. Expanded Cover Colour card (`cover-colour.html`: 356x202dp, left 124dp art + right column)
    val cardH = dp(202f)
    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      elevation = dpf(18f)
      layoutParams = FrameLayout.LayoutParams(winWidth, cardH)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, view.width, view.height, dpf(30f))
        }
      }
      clipToOutline = true
    }

    val leftArtCol = FrameLayout(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(122f), LinearLayout.LayoutParams.MATCH_PARENT)
    }
    val oArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
      scaleType = ImageView.ScaleType.CENTER_CROP
      setImageBitmap(appLogoBitmap)
    }
    val artPill = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(8f), dp(4f), dp(9f), dp(4f))
      background = pillDrawable(Color.argb(205, 58, 18, 10), 12f)
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.START).apply {
        leftMargin = dp(8f)
        bottomMargin = dp(8f)
      }
    }
    val dotView = View(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(6f), dp(6f)).apply { rightMargin = dp(5f) }
      background = pillDrawable(theme.accentColor, 3f)
    }
    val listTv = TextView(appContext).apply {
      setTextColor(theme.inkColor)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      text = "1 listening"
    }
    artPill.addView(dotView)
    artPill.addView(listTv)
    leftArtCol.addView(oArt)
    leftArtCol.addView(artPill)

    val rightCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(15f), dp(14f), dp(14f), dp(14f))
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f)
    }

    val topMetaRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val titleTv = TextView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
      setTextColor(theme.inkColor)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 19.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      letterSpacing = -0.02f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }
    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(30f), dp(30f)).apply { rightMargin = dp(2f) }
      scaleType = ImageView.ScaleType.CENTER
      setImageDrawable(WjMinimizeDrawable(theme.inkColor, dpf(16f)))
      setOnClickListener { switchCollapsedState(nextCollapsed = true, animate = true) }
    }
    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(30f), dp(30f))
      scaleType = ImageView.ScaleType.CENTER
      setImageDrawable(WjCloseDrawable(theme.inkColor, dpf(16f)))
      setOnClickListener { handleCloseTap() }
    }
    topMetaRow.addView(titleTv)
    topMetaRow.addView(mBtn)
    topMetaRow.addView(cBtn)

    val subTv = TextView(appContext).apply {
      setTextColor(theme.subInkColor)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(1f)
      }
      text = "waveJam Host"
    }

    val cdTv = TextView(appContext).apply {
      setTextColor(Color.argb(188, Color.red(theme.subInkColor), Color.green(theme.subInkColor), Color.blue(theme.subInkColor)))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(2f)
      }
      text = "ADPCM, 398K"
    }

    val sliderRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(34f)).apply {
        topMargin = dp(10f)
        bottomMargin = dp(10f)
      }
    }
    val slider = StyledLinearSlider(
      appContext,
      maxPct = 140,
      trackColor = Color.argb(66, 255, 255, 255),
      fillColor = theme.inkColor,
      thumbColor = theme.inkColor,
      trackHeightDp = 4.5f,
      thumbRadiusDp = 9f,
    ).apply {
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply { rightMargin = dp(8f) }
      onChanged = { pct, finalRelease -> handleVolumeChanged(pct, finalRelease) }
    }
    val pctTv = TextView(appContext).apply {
      setTextColor(theme.inkColor)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      gravity = Gravity.END
      layoutParams = LinearLayout.LayoutParams(dp(38f), LinearLayout.LayoutParams.WRAP_CONTENT)
      text = "100%"
    }
    sliderRow.addView(slider)
    sliderRow.addView(pctTv)

    val actionRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val muteB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f)).apply { rightMargin = dp(8f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(38, 255, 255, 255), 21f)
      setOnClickListener { handleToggleMute() }
    }
    val appB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(38, 255, 255, 255), 21f)
      setImageDrawable(WjOpenAppDrawable(theme.inkColor, dpf(19f)))
      setOnClickListener { openAppFromOverlay() }
    }
    val spacer = View(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, 1, 1f)
    }
    val ppB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(68f), dp(44f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(theme.inkColor, 22f)
      elevation = dpf(4f)
      setOnClickListener { handlePlayPauseTap() }
    }
    actionRow.addView(muteB)
    actionRow.addView(appB)
    actionRow.addView(spacer)
    actionRow.addView(ppB)

    rightCol.addView(topMetaRow)
    rightCol.addView(subTv)
    rightCol.addView(cdTv)
    rightCol.addView(sliderRow)
    rightCol.addView(actionRow)

    card.addView(leftArtCol)
    card.addView(rightCol)
    container.addView(miniWrap)
    container.addView(card)

    bubbleView = miniWrap
    expandedCard = card
    bubbleArtView = bArt
    bubbleWaveView = null
    bubbleCountView = bBadge
    bubbleTitleView = null
    bubblePlayPauseBtn = bPlay
    bubbleMiniKnob = null
    bubbleBgFrame = miniBg
    cardBgContainer = card
    openArtView = oArt
    titleView = titleTv
    subtitleView = subTv
    listeningDotView = dotView
    listeningTextView = listTv
    codecView = cdTv
    smokedSlider = null
    linearSlider = slider
    hardwareKnob = null
    oledMeterView = null
    volPctLabelView = pctTv
    playPauseBtn = ppB
    muteBtn = muteB

    applyCoverPaletteDrawables(theme)
  }

  private fun applyCoverPaletteDrawables(theme: WjCoverTheme) {
    val cardGrad = GradientDrawable(
      GradientDrawable.Orientation.TL_BR,
      intArrayOf(theme.topColor, theme.bottomColor),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(30f)
    }
    cardBgContainer?.background = cardGrad

    val miniGrad = GradientDrawable(
      GradientDrawable.Orientation.TL_BR,
      intArrayOf(theme.topColor, theme.bottomColor),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(27f)
      setStroke(dp(1f).coerceAtLeast(1), Color.argb(46, 255, 255, 255))
    }
    bubbleBgFrame?.background = miniGrad
    bubbleCountView?.apply {
      setTextColor(theme.pillDark)
      background = pillDrawable(theme.accentColor, 10f)
    }
    listeningDotView?.background = pillDrawable(theme.accentColor, 3f)
    linearSlider?.updateColors(Color.argb(66, 255, 255, 255), theme.inkColor, theme.inkColor)
  }

  private fun buildHardwareStyle(container: FrameLayout, winWidth: Int) {
    val chassisGrad = GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.parseColor("#F1F1EC"), Color.parseColor("#CDCEC8")),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(28f)
      setStroke(dp(1.2f).coerceAtLeast(1), Color.parseColor("#F8F8F4"))
    }
    val miniChassisGrad = GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.parseColor("#F1F1EC"), Color.parseColor("#CDCEC8")),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(32f)
      setStroke(dp(1.5f).coerceAtLeast(1), Color.parseColor("#FFFFFF"))
    }

    // 1. Mini Hardware Dial (`hardware.html`: 64x64 circular silver knob + `#17130d` / `#ffb547` badge)
    val miniWrap = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(72f), dp(68f))
      visibility = View.GONE
      isClickable = true
    }
    val miniBg = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(64f), dp(64f), Gravity.TOP or Gravity.START)
      background = miniChassisGrad
      elevation = dpf(14f)
    }
    val mKnob = WjHardwareMiniKnobView(appContext, maxPct = 140).apply {
      layoutParams = FrameLayout.LayoutParams(dp(46f), dp(46f), Gravity.CENTER)
    }
    miniBg.addView(mKnob)

    val bCount = TextView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, dp(22f), Gravity.BOTTOM or Gravity.END).apply {
        setPadding(dp(7f), 0, dp(7f), 0)
      }
      gravity = Gravity.CENTER
      setTextColor(Color.parseColor("#FFB547"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      typeface = Typeface.MONOSPACE
      background = pillDrawable(Color.parseColor("#17130D"), 8f, Color.parseColor("#E4E4DF"), 1.6f)
      elevation = dpf(16f)
      text = "1"
    }
    miniWrap.addView(miniBg)
    miniWrap.addView(bCount)

    // 2. Expanded Hardware Chassis (`hardware.html`: 352x204dp, OLED display + 3 bevel buttons + working 114dp Rotary Knob)
    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      background = chassisGrad
      setPadding(dp(16f), dp(14f), dp(14f), dp(14f))
      elevation = dpf(20f)
      layoutParams = FrameLayout.LayoutParams(winWidth, FrameLayout.LayoutParams.WRAP_CONTENT)
    }

    val leftCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        rightMargin = dp(10f)
      }
    }

    val amber = Color.parseColor("#FFB547")
    val amberDim = Color.parseColor("#C78E38")
    val oledScreen = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = pillDrawable(Color.parseColor("#17130D"), 11f, Color.parseColor("#3B3328"), 1.2f)
      setPadding(dp(11f), dp(9f), dp(11f), dp(9f))
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        bottomMargin = dp(11f)
      }
    }

    val titleTv = TextView(appContext).apply {
      setTextColor(amber)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }
    val subTv = TextView(appContext).apply {
      setTextColor(amberDim)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      typeface = Typeface.MONOSPACE
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(1f)
      }
      text = "waveJam Host"
    }

    val meterRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(16f)).apply {
        topMargin = dp(7f)
        bottomMargin = dp(6f)
      }
    }
    val meterView = OledSegmentMeterView(appContext, maxPct = 140).apply {
      layoutParams = LinearLayout.LayoutParams(0, dp(10f), 1f).apply { rightMargin = dp(7f) }
    }
    val pctTv = TextView(appContext).apply {
      setTextColor(amber)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      typeface = Typeface.MONOSPACE
      gravity = Gravity.END
      text = "100%"
    }
    meterRow.addView(meterView)
    meterRow.addView(pctTv)

    val footerRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val cdTv = TextView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
      setTextColor(amberDim)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
      typeface = Typeface.MONOSPACE
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "ADPCM 398K"
    }
    val oledPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(11.5f), dp(11.5f)).apply {
        leftMargin = dp(4f)
        rightMargin = dp(3f)
      }
      setImageDrawable(WjPeopleDrawable(amber, dpf(11.5f)))
    }
    val listTv = TextView(appContext).apply {
      setTextColor(amber)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      typeface = Typeface.MONOSPACE
      text = "1"
    }
    footerRow.addView(cdTv)
    footerRow.addView(oledPeople)
    footerRow.addView(listTv)

    oledScreen.addView(titleTv)
    oledScreen.addView(subTv)
    oledScreen.addView(meterRow)
    oledScreen.addView(footerRow)

    // 3 tactile hardware buttons (`48x44` white Mute, `48x44` white OpenApp, `66x44` orange Play/Pause)
    val hwBtnRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val keyColor = Color.parseColor("#FAFAF6")
    val keyStroke = Color.parseColor("#B8B9B2")
    val keyInk = Color.parseColor("#1D1E22")
    val muteB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(46f), dp(42f)).apply { rightMargin = dp(7f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(keyColor, 11f, keyStroke, 1.1f)
      elevation = dpf(3f)
      setOnClickListener { handleToggleMute() }
    }
    val appB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(46f), dp(42f)).apply { rightMargin = dp(7f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(keyColor, 11f, keyStroke, 1.1f)
      elevation = dpf(3f)
      setImageDrawable(WjOpenAppDrawable(keyInk, dpf(19f)))
      setOnClickListener { openAppFromOverlay() }
    }
    val orangeBg = GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.parseColor("#F8683A"), Color.parseColor("#D8420F")),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(11f)
      setStroke(dp(1f).coerceAtLeast(1), Color.parseColor("#B5350A"))
    }
    val ppB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, dp(42f), 1f)
      scaleType = ImageView.ScaleType.CENTER
      background = orangeBg
      elevation = dpf(3f)
      setOnClickListener { handlePlayPauseTap() }
    }
    hwBtnRow.addView(muteB)
    hwBtnRow.addView(appB)
    hwBtnRow.addView(ppB)

    leftCol.addView(oledScreen)
    leftCol.addView(hwBtnRow)

    // Right Column: top utility `-`/`x` + 114dp working Rotary Knob!
    val rightCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      layoutParams = LinearLayout.LayoutParams(dp(122f), LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val topBar = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.END or Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        bottomMargin = dp(6f)
      }
    }
    val hwMicro = Color.parseColor("#1D1E22")
    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(24f)).apply { rightMargin = dp(4f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(26, 0, 0, 0), 12f)
      setImageDrawable(WjMinimizeDrawable(hwMicro, dpf(13f)))
      setOnClickListener { switchCollapsedState(nextCollapsed = true, animate = true) }
    }
    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(24f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(26, 0, 0, 0), 12f)
      setImageDrawable(WjCloseDrawable(hwMicro, dpf(13f)))
      setOnClickListener { handleCloseTap() }
    }
    topBar.addView(mBtn)
    topBar.addView(cBtn)

    val dialKnob = WjHardwareKnobView(appContext, maxPct = 140).apply {
      layoutParams = LinearLayout.LayoutParams(dp(114f), dp(114f))
      onVolumeChange = { pct, finalRelease -> handleVolumeChanged(pct, finalRelease) }
    }
    rightCol.addView(topBar)
    rightCol.addView(dialKnob)

    card.addView(leftCol)
    card.addView(rightCol)
    container.addView(miniWrap)
    container.addView(card)

    bubbleView = miniWrap
    expandedCard = card
    bubbleArtView = null
    bubbleWaveView = null
    bubbleCountView = bCount
    bubbleTitleView = null
    bubblePlayPauseBtn = null
    bubbleMiniKnob = mKnob
    bubbleBgFrame = miniBg
    cardBgContainer = card
    openArtView = null
    titleView = titleTv
    subtitleView = subTv
    listeningDotView = null
    listeningTextView = listTv
    codecView = cdTv
    smokedSlider = null
    linearSlider = null
    hardwareKnob = dialKnob
    oledMeterView = meterView
    volPctLabelView = pctTv
    playPauseBtn = ppB
    muteBtn = muteB
  }

  private fun buildFeltTileStyle(container: FrameLayout, winWidth: Int) {
    val bezelGrad = GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.parseColor("#FFFFFF"), Color.parseColor("#DDE0E8")),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(38f)
      setStroke(dp(1.2f).coerceAtLeast(1), Color.WHITE)
    }
    val miniBezelGrad = GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.parseColor("#FFFFFF"), Color.parseColor("#DDE0E8")),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(20f)
      setStroke(dp(1f).coerceAtLeast(1), Color.WHITE)
    }

    // 1. Mini Felt Tile (`felt-tile.html`: 58x58 cream bezel + warm felt + 4 white eq bars + #1f7a3f count badge + title caption)
    val miniCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      visibility = View.GONE
      isClickable = true
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT)
    }
    val tileBox = FrameLayout(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(64f), dp(62f))
    }
    val miniTile = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(58f), dp(58f), Gravity.BOTTOM or Gravity.START)
      background = miniBezelGrad
      setPadding(dp(5f), dp(5f), dp(5f), dp(5f))
      elevation = dpf(14f)
    }
    val miniFelt = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
      background = WjFeltBedDrawable(14f, appContext.resources.displayMetrics.density)
    }
    val bWave = HostWaveBarsView(appContext, Color.WHITE).apply {
      layoutParams = FrameLayout.LayoutParams(dp(26f), dp(18f), Gravity.CENTER)
    }
    miniFelt.addView(bWave)
    miniTile.addView(miniFelt)

    val bCount = TextView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(20f), dp(20f), Gravity.TOP or Gravity.END)
      gravity = Gravity.CENTER
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      background = pillDrawable(Color.parseColor("#1F7A3F"), 10f, Color.WHITE, 1.4f)
      elevation = dpf(16f)
      text = "1"
    }
    tileBox.addView(miniTile)
    tileBox.addView(bCount)

    val bTitle = TextView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(3f)
      }
      setPadding(dp(7f), dp(2f), dp(7f), dp(2f))
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      background = pillDrawable(Color.argb(150, 18, 20, 28), 8f)
      maxLines = 1
      maxWidth = dp(78f)
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam"
    }
    miniCol.addView(tileBox)
    miniCol.addView(bTitle)

    // 2. Expanded Felt Tile (`felt-tile.html`: outer cream bezel framing caramel felt bed + brown ink `#3b2300`)
    val outerCard = FrameLayout(appContext).apply {
      background = bezelGrad
      setPadding(dp(11f), dp(11f), dp(11f), dp(11f))
      elevation = dpf(18f)
      layoutParams = FrameLayout.LayoutParams(winWidth, FrameLayout.LayoutParams.WRAP_CONTENT)
    }
    val feltBed = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = WjFeltBedDrawable(28f, appContext.resources.displayMetrics.density)
      setPadding(dp(16f), dp(15f), dp(16f), dp(15f))
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT)
    }

    val espresso = Color.parseColor("#3B2300")
    val espressoSub = Color.parseColor("#543400")
    val pebbleWhite = Color.parseColor("#FBFBFD")

    val topRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val pebbleArtWrap = FrameLayout(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(48f), dp(48f)).apply { rightMargin = dp(11f) }
      background = pillDrawable(pebbleWhite, 24f)
      setPadding(dp(3f), dp(3f), dp(3f), dp(3f))
      elevation = dpf(4f)
    }
    val oArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }
    pebbleArtWrap.addView(oArt)

    val centerCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    val titleTv = TextView(appContext).apply {
      setTextColor(espresso)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 17.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }
    val subTv = TextView(appContext).apply {
      setTextColor(espressoSub)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "waveJam Host"
    }
    centerCol.addView(titleTv)
    centerCol.addView(subTv)

    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(28f), dp(28f)).apply { rightMargin = dp(6f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(190, 255, 255, 255), 14f)
      setImageDrawable(WjMinimizeDrawable(espresso, dpf(14f)))
      setOnClickListener { switchCollapsedState(nextCollapsed = true, animate = true) }
    }
    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(28f), dp(28f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(190, 255, 255, 255), 14f)
      setImageDrawable(WjCloseDrawable(espresso, dpf(14f)))
      setOnClickListener { handleCloseTap() }
    }
    topRow.addView(pebbleArtWrap)
    topRow.addView(centerCol)
    topRow.addView(mBtn)
    topRow.addView(cBtn)

    val sliderRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(34f)).apply {
        topMargin = dp(12f)
        bottomMargin = dp(12f)
      }
    }
    val slider = StyledLinearSlider(
      appContext,
      maxPct = 140,
      trackColor = Color.parseColor("#9B5E04"),
      fillColor = Color.parseColor("#734202"),
      thumbColor = Color.WHITE,
      trackHeightDp = 12f,
      thumbRadiusDp = 12.5f,
    ).apply {
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply { rightMargin = dp(9f) }
      onChanged = { pct, finalRelease -> handleVolumeChanged(pct, finalRelease) }
    }
    val pctTv = TextView(appContext).apply {
      setTextColor(espresso)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      gravity = Gravity.END
      layoutParams = LinearLayout.LayoutParams(dp(38f), LinearLayout.LayoutParams.WRAP_CONTENT)
      text = "100%"
    }
    sliderRow.addView(slider)
    sliderRow.addView(pctTv)

    val botRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }
    val metaCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = dp(8f) }
    }
    val listTv = TextView(appContext).apply {
      setTextColor(espresso)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      text = "1 listening"
    }
    val cdTv = TextView(appContext).apply {
      setTextColor(espressoSub)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "ADPCM, 398K"
    }
    metaCol.addView(listTv)
    metaCol.addView(cdTv)

    val muteB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f)).apply { rightMargin = dp(7f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pebbleWhite, 21f)
      elevation = dpf(4f)
      setOnClickListener { handleToggleMute() }
    }
    val appB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f)).apply { rightMargin = dp(7f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pebbleWhite, 21f)
      elevation = dpf(4f)
      setImageDrawable(WjOpenAppDrawable(espresso, dpf(19f)))
      setOnClickListener { openAppFromOverlay() }
    }
    val ppB = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(64f), dp(44f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(pebbleWhite, 22f)
      elevation = dpf(5f)
      setOnClickListener { handlePlayPauseTap() }
    }
    botRow.addView(metaCol)
    botRow.addView(muteB)
    botRow.addView(appB)
    botRow.addView(ppB)

    feltBed.addView(topRow)
    feltBed.addView(sliderRow)
    feltBed.addView(botRow)
    outerCard.addView(feltBed)

    container.addView(miniCol)
    container.addView(outerCard)

    bubbleView = miniCol
    expandedCard = outerCard
    bubbleArtView = null
    bubbleWaveView = bWave
    bubbleCountView = bCount
    bubbleTitleView = bTitle
    bubblePlayPauseBtn = null
    bubbleMiniKnob = null
    bubbleBgFrame = miniTile
    cardBgContainer = outerCard
    openArtView = oArt
    titleView = titleTv
    subtitleView = subTv
    listeningDotView = null
    listeningTextView = listTv
    codecView = cdTv
    smokedSlider = null
    linearSlider = slider
    hardwareKnob = null
    oledMeterView = null
    volPctLabelView = pctTv
    playPauseBtn = ppB
    muteBtn = muteB
  }

  private fun computeTargetX(targetWidth: Int): Int {
    val screenW = appContext.resources.displayMetrics.widthPixels
    val minX = dp(8f)
    val maxX = (screenW - targetWidth - dp(8f)).coerceAtLeast(minX)
    return if (collapsed) {
      if (savedBubbleRightAligned && savedBubbleX + targetWidth > screenW - dp(8f)) {
        maxX
      } else {
        savedBubbleX.coerceIn(minX, maxX)
      }
    } else {
      if (savedBubbleRightAligned) {
        (savedBubbleX + estBubbleWidthPx() - targetWidth).coerceIn(minX, maxX)
      } else {
        savedBubbleX.coerceIn(minX, maxX)
      }
    }
  }

  private fun switchCollapsedState(nextCollapsed: Boolean, animate: Boolean) {
    collapsed = nextCollapsed
    val bubble = bubbleView ?: return
    val card = expandedCard ?: return
    val rv = rootContainer ?: return
    val lp = params ?: return
    val dm = appContext.resources.displayMetrics
    val screenH = dm.heightPixels
    val minY = statusBarHeightPx() + dp(2f)

    bubble.animate().cancel()
    card.animate().cancel()

    if (nextCollapsed) {
      val bW = estBubbleWidthPx()
      lp.width = WindowManager.LayoutParams.WRAP_CONTENT
      lp.height = WindowManager.LayoutParams.WRAP_CONTENT
      lp.x = computeTargetX(bW)
      lp.y = savedBubbleY.coerceIn(minY, (screenH - dp(68f) - dp(16f)).coerceAtLeast(minY))
      card.visibility = View.GONE
      card.scaleX = 1f
      card.scaleY = 1f
      card.alpha = 1f
      bubble.visibility = View.VISIBLE
      if (animate) {
        bubble.scaleX = 0.9f
        bubble.scaleY = 0.9f
        bubble.alpha = 0.72f
        bubble.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(220L)
          .setInterpolator(DecelerateInterpolator(1.6f))
          .start()
      } else {
        bubble.scaleX = 1f
        bubble.scaleY = 1f
        bubble.alpha = 1f
      }
    } else {
      val targetW = cardWidthPx()
      lp.width = targetW
      lp.height = WindowManager.LayoutParams.WRAP_CONTENT
      lp.x = computeTargetX(targetW)
      lp.y = savedBubbleY.coerceIn(minY, (screenH - dp(210f) - dp(16f)).coerceAtLeast(minY))
      bubble.visibility = View.GONE
      bubble.scaleX = 1f
      bubble.scaleY = 1f
      bubble.alpha = 1f
      card.visibility = View.VISIBLE
      if (animate) {
        card.scaleX = 0.72f
        card.scaleY = 0.72f
        card.alpha = 0.75f
        card.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(240L)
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
  private fun makeDragTouchListener(
    targetView: View,
    wm: WindowManager,
    lp: WindowManager.LayoutParams,
    isBubble: Boolean,
    onTap: (() -> Unit)? = null,
  ): View.OnTouchListener {
    var initX = 0
    var initY = 0
    var touchX = 0f
    var touchY = 0f
    var moved = false
    return View.OnTouchListener { _, ev ->
      val dm = appContext.resources.displayMetrics
      val screenW = dm.widthPixels
      val screenH = dm.heightPixels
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
            val viewW = if (targetView.width > 0) targetView.width else if (isBubble) estBubbleWidthPx() else cardWidthPx()
            val viewH = if (targetView.height > 0) targetView.height else dp(196f)
            val minX = dp(6f)
            val maxX = (screenW - viewW - dp(6f)).coerceAtLeast(minX)
            val minY = dp(8f)
            val maxY = (screenH - viewH - dp(16f)).coerceAtLeast(minY)
            lp.x = (initX + dx).coerceIn(minX, maxX)
            lp.y = (initY + dy).coerceIn(minY, maxY)
            try { wm.updateViewLayout(targetView, lp) } catch (_: Exception) {}
          }
          moved
        }
        MotionEvent.ACTION_UP -> {
          val totalDx = ev.rawX - touchX
          val totalDy = ev.rawY - touchY
          val tinyJitter = abs(totalDx) + abs(totalDy) < dp(24f)
          if (moved && !tinyJitter) {
            val viewW = if (targetView.width > 0) targetView.width else if (isBubble) estBubbleWidthPx() else cardWidthPx()
            savedBubbleY = lp.y
            savedBubbleRightAligned = (lp.x + viewW / 2) >= (screenW / 2)
            hasSavedPos = true
            savedBubbleX = if (isBubble) {
              lp.x
            } else if (savedBubbleRightAligned) {
              (lp.x + viewW - estBubbleWidthPx()).coerceIn(dp(8f), (screenW - estBubbleWidthPx() - dp(8f)).coerceAtLeast(dp(8f)))
            } else {
              lp.x.coerceAtLeast(dp(8f))
            }
            true
          } else if (onTap != null && (!moved || tinyJitter)) {
            if (moved) {
              lp.x = initX
              lp.y = initY
            }
            onTap()
            true
          } else {
            false
          }
        }
        MotionEvent.ACTION_CANCEL -> {
          if (moved) {
            lp.x = initX
            lp.y = initY
            try { wm.updateViewLayout(targetView, lp) } catch (_: Exception) {}
          }
          false
        }
        else -> false
      }
    }
  }

  private fun refreshVolReadouts() {
    val muted = isMutedState || curVolPct <= 0
    val shown = if (muted) 0 else curVolPct
    smokedSlider?.setValue(shown)
    linearSlider?.setValue(shown)
    hardwareKnob?.setVolumeState(shown, muted)
    bubbleMiniKnob?.setVolumeState(shown, muted)
    oledMeterView?.setVolumeState(shown, muted)
    volPctLabelView?.text = if (currentStyle == STYLE_HARDWARE && muted) "MUTED" else "${shown}%"

    val muteInk = when (currentStyle) {
      STYLE_COVER_COLOUR -> if (muted) curCoverTheme.accentColor else curCoverTheme.inkColor
      STYLE_HARDWARE -> if (muted) Color.parseColor("#D8420F") else Color.parseColor("#1D1E22")
      STYLE_FELT_TILE -> if (muted) Color.parseColor("#9E2A0E") else Color.parseColor("#3B2300")
      else -> Color.WHITE
    }
    muteBtn?.setImageDrawable(
      if (muted) WjSpeakerMutedDrawable(muteInk, dpf(19f))
      else WjSpeakerWaveDrawable(muteInk, if (shown > 70) 2 else 1, dpf(19f)),
    )
    muteBtn?.contentDescription = if (muted) "Unmute broadcast" else "Mute broadcast"
  }

  private fun applyState(s: OverlayState) {
    curVolPct = s.volumePct
    isMutedState = s.volumePct <= 0
    if (s.volumePct > 0) prevVolPct = s.volumePct

    val hasActiveOutput = s.isPlaying && s.volumePct > 0
    val songArt = s.artwork
    val activeBmp = if (hasActiveOutput && songArt != null && !songArt.isRecycled) songArt else appLogoBitmap
    val openBmp = if (songArt != null && !songArt.isRecycled) songArt else appLogoBitmap

    if (currentStyle == STYLE_COVER_COLOUR && songArt !== lastPaletteBmp) {
      lastPaletteBmp = songArt
      val nextTheme = WjCoverPalette.fromBitmap(songArt)
      curCoverTheme = nextTheme
      applyCoverPaletteDrawables(nextTheme)
    }

    if (activeBmp != null && !activeBmp.isRecycled && activeBmp !== lastAppliedArtBmp) {
      lastAppliedArtBmp = activeBmp
      bubbleArtView?.setImageBitmap(activeBmp)
    }
    if (openBmp != null && !openBmp.isRecycled && openBmp !== lastAppliedOpenArtBmp) {
      lastAppliedOpenArtBmp = openBmp
      openArtView?.setImageBitmap(openBmp)
    }

    bubbleWaveView?.setActiveState(hasActiveOutput)
    bubbleCountView?.text = s.participantCount.toString()
    bubbleTitleView?.text = s.title
    bubblePlayPauseBtn?.setImageDrawable(WjPlayPauseDrawable(curCoverTheme.inkColor, s.isPlaying, dpf(20f)))

    titleView?.text = s.title
    subtitleView?.text = if (s.isPlaying) s.subtitle else "Paused • ${s.subtitle}"
    if (currentStyle == STYLE_SMOKED_GLASS) {
      listeningDotView?.background = pillDrawable(Color.parseColor(if (hasActiveOutput) "#B9F24A" else "#9CA3AF"), 9f)
    }
    listeningTextView?.text = when (currentStyle) {
      STYLE_HARDWARE -> s.participantCount.toString()
      else -> "${s.participantCount} listening"
    }
    codecView?.text = s.codecLabel

    val ppInk = when (currentStyle) {
      STYLE_COVER_COLOUR -> curCoverTheme.pillDark
      STYLE_HARDWARE -> Color.WHITE
      STYLE_FELT_TILE -> Color.parseColor("#3B2300")
      else -> Color.parseColor("#171922")
    }
    playPauseBtn?.setImageDrawable(WjPlayPauseDrawable(ppInk, s.isPlaying, dpf(23f)))
    refreshVolReadouts()
  }

  private fun detachInternal() {
    val rv = rootContainer ?: return
    attachedFlag = false
    attachedStyle = ""
    lastAppliedArtBmp = null
    lastAppliedOpenArtBmp = null
    lastPaletteBmp = null
    rootContainer = null
    bubbleView = null
    expandedCard = null
    params = null
    bubbleArtView = null
    bubbleWaveView = null
    bubbleCountView = null
    bubbleTitleView = null
    bubblePlayPauseBtn = null
    bubbleMiniKnob = null
    bubbleBgFrame = null
    cardBgContainer = null
    openArtView = null
    titleView = null
    subtitleView = null
    listeningDotView = null
    listeningTextView = null
    codecView = null
    smokedSlider = null
    linearSlider = null
    hardwareKnob = null
    oledMeterView = null
    volPctLabelView = null
    playPauseBtn = null
    muteBtn = null
    try {
      windowMgr?.removeView(rv)
    } catch (_: Exception) {
    }
  }

  /**
   * 4 animated equalizer bars (`#B9F24A` on Smoked Glass, `#FFFFFF` on Felt Tile).
   */
  private inner class HostWaveBarsView(ctx: Context, private val barColor: Int) : View(ctx) {
    private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.FILL
      color = barColor
    }
    private val rect = RectF()
    private val baseHeights = floatArrayOf(9f / 16f, 16f / 16f, 12f / 16f, 7f / 16f)
    private val current = floatArrayOf(9f / 16f, 16f / 16f, 12f / 16f, 7f / 16f)
    private var playing: Boolean = false

    fun setActiveState(active: Boolean) {
      val wasPlaying = playing
      playing = active
      if (!active) {
        for (i in 0 until 4) current[i] = baseHeights[i] * 0.38f
        barPaint.color = barColor
        barPaint.alpha = 140
        invalidate()
      } else {
        barPaint.color = barColor
        barPaint.alpha = 255
        if (!wasPlaying) {
          for (i in 0 until 4) current[i] = baseHeights[i]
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
      barPaint.color = barColor
      barPaint.alpha = 255
      for (i in 0 until 4) {
        val raw = if (i < levels4.size) levels4[i] else 0.35f
        val target = (baseHeights[i] * 0.45f + raw * 0.85f).coerceIn(0.28f, 1.0f)
        current[i] = current[i] * 0.45f + target * 0.55f
      }
      invalidate()
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val h = height.toFloat().coerceAtLeast(1f)
      val barW = dpf(3.2f)
      val gap = dpf(3f)
      val maxH = min(h, dpf(16f))
      val minH = dpf(3f)
      val cy = h / 2f
      val startX = ((width - (barW * 4f + gap * 3f)) / 2f).coerceAtLeast(0f)

      for (i in 0 until 4) {
        val amp = if (playing) current[i].coerceIn(0.28f, 1f) else (baseHeights[i] * 0.38f)
        val bh = (minH + (maxH - minH) * amp).coerceAtMost(maxH)
        val x = startX + i * (barW + gap)
        rect.set(x, cy - bh / 2f, x + barW, cy + bh / 2f)
        canvas.drawRoundRect(rect, dpf(2f), dpf(2f), barPaint)
      }
    }
  }

  /**
   * 16 discrete Amber OLED LED segments for Hardware Host screen (`hardware.html`).
   */
  private inner class OledSegmentMeterView(ctx: Context, private val maxPct: Int = 140) : View(ctx) {
    private var valPct: Int = 100
    private var mutedState: Boolean = false
    private val unlitPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#3B3328")
      style = Paint.Style.FILL
    }
    private val litPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#FFB547")
      style = Paint.Style.FILL
    }
    private val rect = RectF()

    fun setVolumeState(pct: Int, muted: Boolean) {
      val c = pct.coerceIn(0, maxPct)
      if (c != valPct || muted != mutedState) {
        valPct = c
        mutedState = muted
        invalidate()
      }
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val segCount = 16
      val gap = dpf(2.2f)
      val totalW = width.toFloat().coerceAtLeast(16f)
      val segW = ((totalW - gap * (segCount - 1)) / segCount).coerceAtLeast(2f)
      val segH = height.toFloat().coerceAtLeast(4f)
      val ratio = if (mutedState) 0f else (valPct / maxPct.toFloat()).coerceIn(0f, 1f)
      val litCount = (ratio * segCount).roundToInt()
      for (i in 0 until segCount) {
        val x = i * (segW + gap)
        rect.set(x, 0f, x + segW, segH)
        canvas.drawRoundRect(rect, dpf(1.2f), dpf(1.2f), if (i < litCount) litPaint else unlitPaint)
      }
    }
  }

  /**
   * Custom tactile horizontal slider used by Color Cover (thin 4.5dp track + thumb) and Felt Tile (12dp groove + 25dp pebble thumb).
   */
  private inner class StyledLinearSlider(
    ctx: Context,
    private val maxPct: Int,
    private var trackColor: Int,
    private var fillColor: Int,
    private var thumbColor: Int,
    private val trackHeightDp: Float,
    private val thumbRadiusDp: Float,
  ) : View(ctx) {
    private var valPct: Int = 100
    private var dragging: Boolean = false
    private var lastDispatchedAt: Long = 0L
    var onChanged: ((Int, Boolean) -> Unit)? = null

    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = trackColor; style = Paint.Style.FILL }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = fillColor; style = Paint.Style.FILL }
    private val thumbShadowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(66, 0, 0, 0); style = Paint.Style.FILL }
    private val thumbPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = thumbColor; style = Paint.Style.FILL }
    private val rect = RectF()

    fun updateColors(track: Int, fill: Int, thumb: Int) {
      trackColor = track; fillColor = fill; thumbColor = thumb
      trackPaint.color = track; fillPaint.color = fill; thumbPaint.color = thumb
      invalidate()
    }

    fun setValue(nextPct: Int) {
      val c = nextPct.coerceIn(0, maxPct)
      if (!dragging && c != valPct) {
        valPct = c
        invalidate()
      }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          dragging = true
          parent?.requestDisallowInterceptTouchEvent(true)
          updateFromX(event.x, false)
          return true
        }
        MotionEvent.ACTION_MOVE -> {
          updateFromX(event.x, false)
          return true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          updateFromX(event.x, true)
          dragging = false
          parent?.requestDisallowInterceptTouchEvent(false)
          return true
        }
      }
      return super.onTouchEvent(event)
    }

    private fun updateFromX(rawX: Float, finalRelease: Boolean) {
      val pad = dpf(thumbRadiusDp)
      val span = (width.toFloat() - pad * 2f).coerceAtLeast(1f)
      val norm = ((rawX - pad) / span).coerceIn(0f, 1f)
      val next = (norm * maxPct).roundToInt().coerceIn(0, maxPct)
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
      val pad = dpf(thumbRadiusDp)
      val th = dpf(trackHeightDp)
      val cy = height / 2f
      val startX = pad
      val endX = (width.toFloat() - pad).coerceAtLeast(startX + 4f)
      val span = (endX - startX).coerceAtLeast(1f)

      rect.set(startX - dpf(2f), cy - th / 2f, endX + dpf(2f), cy + th / 2f)
      canvas.drawRoundRect(rect, th / 2f, th / 2f, trackPaint)

      val ratio = (valPct / maxPct.toFloat()).coerceIn(0f, 1f)
      val cx = startX + span * ratio
      rect.set(startX - dpf(2f), cy - th / 2f, cx, cy + th / 2f)
      canvas.drawRoundRect(rect, th / 2f, th / 2f, fillPaint)

      val r = dpf(thumbRadiusDp)
      canvas.drawCircle(cx, cy + dpf(1.5f), r, thumbShadowPaint)
      canvas.drawCircle(cx, cy, r, thumbPaint)
    }
  }

  /**
   * Smoked-glass volume layer (`46dp` tall, `18dp` radius, `6dp` fill corner,
   * dynamic contrast flip at >9% for speaker and >93% for numeric `%`) matching `smoked-glass.html`.
   */
  private inner class SmokedVolumeBar(ctx: Context) : View(ctx) {
    private var valPct: Int = 100
    private var dragging: Boolean = false
    private var movedOnTouch: Boolean = false
    private var downX: Float = 0f
    private var lastDispatchedAt: Long = 0L
    var onChanged: ((Int, Boolean) -> Unit)? = null
    var onToggleMute: (() -> Unit)? = null

    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.argb(42, 255, 255, 255)
      style = Paint.Style.FILL
    }
    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.argb(30, 255, 255, 255)
      style = Paint.Style.STROKE
      strokeWidth = dpf(1f)
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.argb(240, 255, 255, 255)
      style = Paint.Style.FILL
    }
    private val pctPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 14f, resources.displayMetrics)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      textAlign = Paint.Align.RIGHT
    }
    private val rect = RectF()
    private val fillRect = RectF()
    private val clipPath = Path()
    private val darkInk = Color.parseColor("#171922")
    private val spkDrawable = SpeakerDrawable(Color.WHITE, 2, dpf(20f))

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
          movedOnTouch = false
          downX = event.x
          parent?.requestDisallowInterceptTouchEvent(true)
          if (event.x > dp(44f)) {
            updateFromX(event.x, finalRelease = false)
          }
          return true
        }
        MotionEvent.ACTION_MOVE -> {
          if (abs(event.x - downX) > dp(6f)) {
            movedOnTouch = true
          }
          if (movedOnTouch || downX > dp(44f)) {
            updateFromX(event.x, finalRelease = false)
          }
          return true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          if (!movedOnTouch && downX <= dp(44f)) {
            dragging = false
            parent?.requestDisallowInterceptTouchEvent(false)
            onToggleMute?.invoke()
            return true
          }
          updateFromX(event.x, finalRelease = true)
          dragging = false
          parent?.requestDisallowInterceptTouchEvent(false)
          return true
        }
      }
      return super.onTouchEvent(event)
    }

    private fun updateFromX(rawX: Float, finalRelease: Boolean) {
      val usable = width.toFloat().coerceAtLeast(1f)
      val norm = (rawX / usable).coerceIn(0f, 1f)
      val next = (norm * 140f).roundToInt().coerceIn(0, 140)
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
      val w = width.toFloat().coerceAtLeast(1f)
      val h = height.toFloat().coerceAtLeast(1f)
      val r = dpf(18f)

      rect.set(0f, 0f, w, h)
      canvas.drawRoundRect(rect, r, r, trackPaint)

      val ratio = (valPct / 140f).coerceIn(0f, 1f)
      canvas.save()
      clipPath.reset()
      clipPath.addRoundRect(rect, r, r, Path.Direction.CW)
      canvas.clipPath(clipPath)
      if (ratio > 0.004f) {
        val fillW = (w * ratio).coerceIn(0f, w)
        fillRect.set(0f, 0f, fillW, h)
        canvas.drawRoundRect(fillRect, dpf(6f), dpf(6f), fillPaint)
      }
      canvas.restore()

      canvas.drawRoundRect(rect, r, r, borderPaint)

      val normPct = (ratio * 100f)
      val leftDark = normPct > 9f
      val rightDark = normPct > 93f
      val spkLevel = when {
        valPct <= 0 -> 0
        valPct <= 60 -> 1
        else -> 2
      }
      spkDrawable.setStyle(if (leftDark) darkInk else Color.WHITE, spkLevel)
      val iconSz = dp(20f)
      val iconLeft = dp(14f)
      val iconTop = ((h - iconSz) / 2f).roundToInt()
      spkDrawable.setBounds(iconLeft, iconTop, iconLeft + iconSz, iconTop + iconSz)
      spkDrawable.draw(canvas)

      pctPaint.color = if (rightDark) darkInk else Color.WHITE
      val textY = h / 2f - (pctPaint.descent() + pctPaint.ascent()) / 2f
      canvas.drawText("${valPct}%", w - dp(16f), textY, pctPaint)
    }
  }

  private abstract class SvgDrawable(private val sizePx: Float) : Drawable() {
    override fun getIntrinsicWidth(): Int = sizePx.roundToInt()
    override fun getIntrinsicHeight(): Int = sizePx.roundToInt()
    override fun setAlpha(alpha: Int) {}
    override fun setColorFilter(cf: android.graphics.ColorFilter?) {}
    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sizePx) / 24f
      canvas.save()
      canvas.translate(bounds.left.toFloat(), bounds.top.toFloat())
      drawSvg(canvas, s)
      canvas.restore()
    }

    abstract fun drawSvg(canvas: Canvas, s: Float)
  }

  private class SpeakerDrawable(color: Int, private var level: Int, private val sz: Float) : SvgDrawable(sz) {
    private val fillP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }
    private val strokeP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.1f
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
    }
    private val bodyPath = Path()
    private val arc1 = RectF()
    private val arc2 = RectF()

    fun setStyle(color: Int, nextLevel: Int) {
      fillP.color = color
      strokeP.color = color
      level = nextLevel
    }

    override fun drawSvg(canvas: Canvas, s: Float) {
      bodyPath.reset()
      bodyPath.moveTo(4f * s, 9.5f * s)
      bodyPath.lineTo(7.5f * s, 9.5f * s)
      bodyPath.lineTo(12f * s, 5.5f * s)
      bodyPath.lineTo(12f * s, 18.5f * s)
      bodyPath.lineTo(7.5f * s, 14.5f * s)
      bodyPath.lineTo(4f * s, 14.5f * s)
      bodyPath.close()
      canvas.drawPath(bodyPath, fillP)
      canvas.drawPath(bodyPath, strokeP)
      if (level == 0) {
        canvas.drawLine(16f * s, 9.5f * s, 21f * s, 14.5f * s, strokeP)
        canvas.drawLine(21f * s, 9.5f * s, 16f * s, 14.5f * s, strokeP)
      } else {
        arc1.set(13.5f * s, 9f * s, 17f * s, 15f * s)
        canvas.drawArc(arc1, -55f, 110f, false, strokeP)
        if (level >= 2) {
          arc2.set(15.2f * s, 6.5f * s, 20.5f * s, 17.5f * s)
          canvas.drawArc(arc2, -58f, 116f, false, strokeP)
        }
      }
    }
  }
}
