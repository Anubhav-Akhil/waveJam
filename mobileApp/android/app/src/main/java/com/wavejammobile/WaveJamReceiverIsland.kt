package com.wavejammobile

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.BitmapDrawable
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
 * Receiver Floating Player supporting three selectable styles from Floating_player_code.zip:
 * 1) "island" (`island.html`) — Dynamic Island around center punch-hole cutout + calibration/demo offsets
 * 2) "clear-bar" (`clear-bar.html`) — Frosted horizontal bar rolling smoothly out from circular cover art
 * 3) "ring" (`ring.html`) — Circular rotary volume ring player with widening arc & mini progress circle
 */
class WaveJamReceiverIsland(private val appContext: Context) {
  companion object {
    const val STYLE_ISLAND = "island"
    const val STYLE_CLEAR_BAR = "clear-bar"
    const val STYLE_RING = "ring"

    const val CALIB_AUTO = "auto"
    const val CALIB_BELOW = "below"
    const val CALIB_CUSTOM = "custom"

    fun normalizeStyle(raw: String?): String = when (raw?.trim()?.lowercase()) {
      STYLE_CLEAR_BAR, "clearbar", "clear" -> STYLE_CLEAR_BAR
      STYLE_RING -> STYLE_RING
      else -> STYLE_ISLAND
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var windowMgr: WindowManager? = null
  private var rootContainer: FrameLayout? = null
  private var miniHitWrap: FrameLayout? = null
  private var miniShell: FrameLayout? = null
  private var openWrap: View? = null
  private var params: WindowManager.LayoutParams? = null

  @Volatile private var currentStyle: String = STYLE_ISLAND
  private var attachedStyle: String = ""
  @Volatile private var collapsed: Boolean = false
  @Volatile private var attachedFlag: Boolean = false
  @Volatile private var demoMode: Boolean = false
  var onCalibrationMoved: ((offsetXdp: Float, offsetYdp: Float) -> Unit)? = null

  // Calibration for punch-hole / notch / custom placement (dp relative to auto anchor)
  private var calibPreset: String = CALIB_AUTO
  private var calibOffsetXdp: Float = 0f
  private var calibOffsetYdp: Float = 0f
  private var calibWidthDp: Float = 0f // 0 = auto cutout width

  private var hasCustomMiniPos: Boolean = false
  private var savedMiniX: Int = 0
  private var savedMiniY: Int = 0

  // Shared views across current style
  private var miniArtView: ImageView? = null
  private var miniWaveView: IslandWaveBarsView? = null
  private var miniRingView: WjRingDialView? = null

  private var openArtView: ImageView? = null
  private var openTitleView: TextView? = null
  private var openArtistRow: LinearLayout? = null
  private var openSubTextView: TextView? = null
  private var openCountView: TextView? = null
  private var openDragVolTextView: TextView? = null
  private var openPlayPauseBtn: ImageView? = null
  private var openMuteBtn: ImageView? = null
  private var islandSlider: CapsuleVolumeBar? = null
  private var clearBarFill: WjClearBarFillView? = null
  private var ringDial: WjRingDialView? = null

  private var curVolPct: Int = 140
  private var prevVolPct: Int = 100
  private var isMutedState: Boolean = false
  private var lastAppliedArtBmp: Bitmap? = null
  private var lastState = IslandState(
    title = "WaveJam Live",
    subtitle = "Waiting for host audio",
    participantCount = 1,
    isPlaying = false,
    streamActive = false,
    volumePct = 140,
    isMuted = false,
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
    val isMuted: Boolean,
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

  private fun pillDrawable(fillHex: Int, radiusDp: Float, strokeHex: Int? = null, strokeDp: Float = 0.8f): GradientDrawable {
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
        val size = dp(62f).coerceAtLeast(96)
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

  fun isMinimizedAndVisible(): Boolean = attachedFlag && collapsed && currentStyle == STYLE_ISLAND

  fun resetMode() {
    collapsed = false
    hasCustomMiniPos = false
  }

  fun setCollapsedState(nextCollapsed: Boolean) {
    collapsed = nextCollapsed
    if (attachedFlag) {
      mainHandler.post {
        if (attachedFlag) switchCollapsedState(nextCollapsed, animate = true)
      }
    }
  }

  fun setStyle(style: String) {
    val normalized = normalizeStyle(style)
    if (normalized == currentStyle) return
    currentStyle = normalized
    hasCustomMiniPos = false
    mainHandler.post {
      if (attachedFlag) {
        detachInternal()
        ensureAttached()
        applyState(lastState)
      }
    }
  }

  fun applyCalibration(preset: String, offsetXdp: Float, offsetYdp: Float, widthDp: Float) {
    calibPreset = when (preset.trim().lowercase()) {
      CALIB_BELOW -> CALIB_BELOW
      CALIB_CUSTOM -> CALIB_CUSTOM
      else -> CALIB_AUTO
    }
    calibOffsetXdp = offsetXdp.coerceIn(-160f, 160f)
    calibOffsetYdp = offsetYdp.coerceIn(-20f, 220f)
    calibWidthDp = if (widthDp <= 1f) 0f else widthDp.coerceIn(114f, 240f)
    hasCustomMiniPos = false
    mainHandler.post {
      if (attachedFlag && currentStyle == STYLE_ISLAND) {
        if (collapsed) {
          switchCollapsedState(nextCollapsed = true, animate = false)
        } else {
          val lp = params ?: return@post
          val rv = rootContainer ?: return@post
          val openW = openWidthPx()
          val screenW = appContext.resources.displayMetrics.widthPixels
          val anchor = computeIslandBaseOrigin(openW, openHeightPx())
          lp.x = anchor.first.coerceIn(dp(8f), (screenW - openW - dp(8f)).coerceAtLeast(dp(8f)))
          lp.y = anchor.second
          try { windowMgr?.updateViewLayout(rv, lp) } catch (_: Exception) {}
        }
      }
    }
  }

  fun getAutoCutoutSummary(): Map<String, Any> {
    val cutout = findCenterPunchCutout()
    val density = appContext.resources.displayMetrics.density
    return mapOf(
      "hasPunchHole" to (cutout != null),
      "cutoutWidthDp" to if (cutout != null) (cutout.width() / density).roundToInt() else 0,
      "cutoutHeightDp" to if (cutout != null) (cutout.height() / density).roundToInt() else 0,
      "statusBarDp" to (statusBarHeightPx() / density).roundToInt(),
      "style" to currentStyle,
      "preset" to calibPreset,
      "offsetXdp" to calibOffsetXdp,
      "offsetYdp" to calibOffsetYdp,
      "widthDp" to calibWidthDp,
    )
  }

  fun showOrUpdate(
    title: String,
    subtitle: String,
    participantCount: Int,
    isPlaying: Boolean,
    streamActive: Boolean,
    volumePct: Int,
    isMuted: Boolean = false,
    artwork: Bitmap? = null,
    demo: Boolean = false,
  ) {
    if (!WaveJamFloatingOverlay.canDrawOverlays(appContext)) {
      hide(reset = false)
      return
    }
    demoMode = demo
    val nextState = IslandState(
      title = title.ifBlank { "WaveJam Live" },
      subtitle = subtitle.ifBlank { "Live Jam" },
      participantCount = participantCount.coerceAtLeast(1),
      isPlaying = isPlaying,
      streamActive = streamActive,
      volumePct = volumePct.coerceIn(0, 150),
      isMuted = isMuted || volumePct <= 0,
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
    if (!attachedFlag || !collapsed || currentStyle != STYLE_ISLAND) return
    val l0 = if (levels4.isNotEmpty()) levels4[0] else 0.25f
    val l1 = if (levels4.size > 1) levels4[1] else 0.25f
    val l2 = if (levels4.size > 2) levels4[2] else 0.25f
    val l3 = if (levels4.size > 3) levels4[3] else 0.25f
    mainHandler.post {
      if (!attachedFlag || !collapsed) return@post
      miniWaveView?.pushBandLevels(l0, l1, l2, l3, active = lastState.isPlaying && !lastState.isMuted && lastState.volumePct > 0)
    }
  }

  fun hide(reset: Boolean = false) {
    demoMode = false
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
    return when (currentStyle) {
      STYLE_RING -> dp(244f)
      else -> min(dp(366f), screenW - dp(24f))
    }
  }

  private fun openHeightPx(): Int = when (currentStyle) {
    STYLE_CLEAR_BAR -> dp(68f)
    STYLE_RING -> dp(308f)
    else -> dp(156f)
  }

  private data class MiniGeometry(
    val shellW: Int,
    val shellH: Int,
    val shellX: Int,
    val shellY: Int,
    val artSize: Int,
    val sidePad: Int,
    val hitW: Int,
    val hitH: Int,
  )

  private fun findCenterPunchCutout(): Rect? {
    val screenW = appContext.resources.displayMetrics.widthPixels
    val rects: List<Rect>? = try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        windowMgr?.currentWindowMetrics?.windowInsets?.displayCutout?.boundingRects
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        rootContainer?.rootWindowInsets?.displayCutout?.boundingRects
      } else {
        null
      }
    } catch (_: Exception) {
      null
    }
    if (rects.isNullOrEmpty()) return null
    val statusFloor = statusBarHeightPx() + dp(14f)
    return rects.firstOrNull { r ->
      r.width() > 0 &&
        r.height() > 0 &&
        r.top <= statusFloor &&
        abs(r.centerX() - screenW / 2) <= dp(24f)
    }
  }

  private fun computeAutoIslandOrigin(targetW: Int): Pair<Int, Int> {
    val screenW = appContext.resources.displayMetrics.widthPixels
    val cutout = findCenterPunchCutout()
    return if (calibPreset == CALIB_BELOW) {
      ((screenW - targetW) / 2) to (statusBarHeightPx() + dp(8f))
    } else if (cutout != null) {
      val shellH = maxOf(cutout.height() + dp(10f), dp(34f)).coerceIn(dp(34f), dp(42f))
      val x = cutout.centerX() - targetW / 2
      val y = (cutout.centerY() - shellH / 2).coerceIn(dp(4f), dp(26f))
      x to y
    } else {
      ((screenW - targetW) / 2) to (statusBarHeightPx() + dp(4f))
    }
  }

  private fun computeIslandBaseOrigin(targetW: Int, targetH: Int): Pair<Int, Int> {
    val dm = appContext.resources.displayMetrics
    val screenW = dm.widthPixels
    val screenH = dm.heightPixels
    val auto = computeAutoIslandOrigin(targetW)
    val extraX = if (calibPreset == CALIB_CUSTOM) dp(calibOffsetXdp) else dp(calibOffsetXdp)
    val extraY = if (calibPreset == CALIB_BELOW) 0 else dp(calibOffsetYdp)
    val x = (auto.first + extraX).coerceIn(dp(6f), (screenW - targetW - dp(6f)).coerceAtLeast(dp(6f)))
    val y = (auto.second + extraY).coerceIn(dp(2f), (screenH - targetH - dp(8f)).coerceAtLeast(dp(4f)))
    return x to y
  }

  private fun computeMiniGeometry(): MiniGeometry {
    val dm = appContext.resources.displayMetrics
    val screenW = dm.widthPixels
    val screenH = dm.heightPixels
    if (currentStyle == STYLE_CLEAR_BAR || currentStyle == STYLE_RING) {
      val shell = dp(58f)
      val art = if (currentStyle == STYLE_CLEAR_BAR) dp(48f) else dp(44f)
      val defaultX = (screenW - shell - dp(16f)).coerceAtLeast(dp(12f))
      val defaultY = if (currentStyle == STYLE_CLEAR_BAR) {
        (screenH - shell - dp(84f)).coerceAtLeast(statusBarHeightPx() + dp(20f))
      } else {
        (screenH - shell - dp(136f)).coerceAtLeast(statusBarHeightPx() + dp(20f))
      }
      return MiniGeometry(
        shellW = shell,
        shellH = shell,
        shellX = defaultX,
        shellY = defaultY,
        artSize = art,
        sidePad = (shell - art) / 2,
        hitW = shell + dp(6f),
        hitH = shell + dp(6f),
      )
    }

    val cutout = findCenterPunchCutout()
    val shellH = if (cutout != null && calibPreset != CALIB_BELOW) {
      maxOf(cutout.height() + dp(10f), dp(34f)).coerceIn(dp(34f), dp(42f))
    } else {
      dp(36f)
    }
    val artSize = if (shellH >= dp(38f)) dp(24f) else dp(22f)
    val sidePad = ((shellH - artSize) / 2f).roundToInt().coerceAtLeast(dp(6f))
    val autoWidth = if (cutout != null) {
      val equalWingW = sidePad + artSize + dp(8f)
      val centerGap = maxOf(cutout.width() + dp(18f), dp(34f))
      (equalWingW * 2 + centerGap).coerceIn(dp(126f), dp(188f))
    } else {
      dp(138f)
    }
    val shellW = if (calibWidthDp > 1f) dp(calibWidthDp).coerceIn(dp(114f), dp(240f)) else autoWidth
    val hitW = shellW + dp(20f)
    // Extend downward touch apron so SystemUI status-bar intercept above the cutout cannot block taps
    val hitH = shellH + dp(26f)
    val origin = computeIslandBaseOrigin(hitW, hitH)
    return MiniGeometry(
      shellW = shellW,
      shellH = shellH,
      shellX = origin.first,
      shellY = origin.second,
      artSize = artSize,
      sidePad = sidePad,
      hitW = hitW,
      hitH = hitH,
    )
  }

  private fun miniHitWidthPx(): Int = computeMiniGeometry().hitW

  private fun miniHitHeightPx(): Int = computeMiniGeometry().hitH

  @SuppressLint("ClickableViewAccessibility")
  private fun ensureAttached() {
    if (rootContainer != null && attachedStyle == currentStyle) return
    if (rootContainer != null) detachInternal()

    val wm = appContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
    windowMgr = wm

    val dm = appContext.resources.displayMetrics
    val screenW = dm.widthPixels
    val screenH = dm.heightPixels
    val openW = openWidthPx()
    val openH = openHeightPx()
    val miniGeom = computeMiniGeometry()

    if (!hasCustomMiniPos) {
      savedMiniX = miniGeom.shellX
      savedMiniY = miniGeom.shellY
    }

    val container = FrameLayout(appContext)
    val miniHit = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.hitW, miniGeom.hitH)
      isClickable = true
      isFocusable = false
      // 1/255 alpha ensures InputDispatcher treats the full extended hit target as touchable
      setBackgroundColor(Color.argb(1, 0, 0, 0))
      visibility = View.GONE
    }

    when (currentStyle) {
      STYLE_CLEAR_BAR -> buildClearBarViews(container, miniHit, miniGeom, openW, openH)
      STYLE_RING -> buildRingViews(container, miniHit, miniGeom, openW, openH)
      else -> buildIslandViews(container, miniHit, miniGeom, openW, openH)
    }

    val typeFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    } else {
      @Suppress("DEPRECATION")
      WindowManager.LayoutParams.TYPE_PHONE
    }

    val initialOrigin = if (currentStyle == STYLE_ISLAND) {
      computeIslandBaseOrigin(openW, openH)
    } else {
      val openX = ((screenW - openW) / 2).coerceAtLeast(dp(12f))
      val openY = if (currentStyle == STYLE_CLEAR_BAR) {
        (screenH - openH - dp(80f)).coerceAtLeast(statusBarHeightPx() + dp(16f))
      } else {
        (screenH - openH) / 2
      }
      openX to openY
    }

    val lp = WindowManager.LayoutParams(
      openW,
      openH,
      typeFlag,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      x = initialOrigin.first
      y = initialOrigin.second
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }

    miniHit.setOnTouchListener(makeIslandTouchListener(container, wm, lp, isMini = true) {
      switchCollapsedState(nextCollapsed = false, animate = true)
    })
    openWrap?.setOnTouchListener(makeIslandTouchListener(
      container,
      wm,
      lp,
      isMini = false,
      onSwipeUp = { switchCollapsedState(nextCollapsed = true, animate = true) },
      onSwipeDownDismiss = if (currentStyle == STYLE_CLEAR_BAR) {
        {
          if (!demoMode) WaveJamCoordinator.shared?.dismissOverlayForBackground()
          hide(reset = false)
        }
      } else null,
      onTap = null,
    ))

    try {
      wm.addView(container, lp)
      rootContainer = container
      miniHitWrap = miniHit
      params = lp
      attachedFlag = true
      attachedStyle = currentStyle
      switchCollapsedState(collapsed, animate = false)
    } catch (_: Exception) {
    }
  }

  private fun buildIslandViews(
    container: FrameLayout,
    miniHit: FrameLayout,
    miniGeom: MiniGeometry,
    openW: Int,
    openH: Int,
  ) {
    val mutedText = Color.argb(168, 255, 255, 255)
    val microBtnFill = Color.parseColor("#18181B")
    val microBtnStroke = Color.parseColor("#2A2A2E")
    val microBtnInk = Color.argb(210, 255, 255, 255)

    val shellRadiusDp = miniGeom.shellH / (2f * appContext.resources.displayMetrics.density)
    val miniShellView = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.shellW, miniGeom.shellH, Gravity.TOP or Gravity.CENTER_HORIZONTAL)
      background = pillDrawable(Color.BLACK, shellRadiusDp, Color.parseColor("#1EFFFFFF"), 0.7f)
      elevation = dpf(14f)
    }

    val artRadiusDp = miniGeom.artSize * 0.29f / appContext.resources.displayMetrics.density
    val mArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.artSize, miniGeom.artSize, Gravity.START or Gravity.CENTER_VERTICAL).apply {
        leftMargin = miniGeom.sidePad
      }
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, view.width, view.height, dpf(artRadiusDp))
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }

    val mWave = IslandWaveBarsView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.artSize, dp(16f), Gravity.END or Gravity.CENTER_VERTICAL).apply {
        rightMargin = miniGeom.sidePad
      }
    }

    miniShellView.addView(mArt)
    miniShellView.addView(mWave)
    miniHit.addView(miniShellView)
    miniShell = miniShellView

    val card = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(openW, openH)
      background = pillDrawable(Color.BLACK, 42f, Color.parseColor("#1EFFFFFF"), 0.75f)
      elevation = dpf(22f)
    }

    val topUtility = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP or Gravity.END,
      ).apply {
        topMargin = dp(9f)
        rightMargin = dp(22f)
      }
    }

    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(19f), dp(19f)).apply { rightMargin = dp(6f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microBtnFill, 9.5f, microBtnStroke, 0.8f)
      contentDescription = "Minimize receiver island"
      setImageDrawable(WjMinimizeDrawable(microBtnInk, dpf(10.5f)))
      setOnClickListener { switchCollapsedState(nextCollapsed = true, animate = true) }
    }

    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(19f), dp(19f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microBtnFill, 9.5f, microBtnStroke, 0.8f)
      contentDescription = "Close receiver island"
      setImageDrawable(WjCloseDrawable(microBtnInk, dpf(10f)))
      setOnClickListener {
        if (!demoMode) WaveJamCoordinator.shared?.dismissOverlayForBackground()
        hide(reset = false)
      }
    }
    topUtility.addView(mBtn)
    topUtility.addView(cBtn)

    val oArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(62f), dp(62f), Gravity.TOP or Gravity.START).apply {
        leftMargin = dp(20f)
        topMargin = dp(22f)
      }
      scaleType = ImageView.ScaleType.CENTER_CROP
      background = pillDrawable(Color.parseColor("#161618"), 20f)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, view.width, view.height, dpf(20f))
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }

    val metaCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = FrameLayout.LayoutParams(
        (openW - dp(170f)).coerceAtLeast(dp(120f)),
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP or Gravity.START,
      ).apply {
        leftMargin = dp(98f)
        topMargin = dp(30f)
      }
    }

    val oTitle = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      letterSpacing = -0.02f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }

    val artistRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(2f)
      }
    }

    val oSub = TextView(appContext).apply {
      setTextColor(mutedText)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      typeface = Typeface.SANS_SERIF
      letterSpacing = -0.01f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      maxWidth = (openW - dp(218f)).coerceAtLeast(dp(80f))
      text = "Waiting for host"
    }

    val oPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(13f), dp(13f)).apply {
        leftMargin = dp(7f)
        rightMargin = dp(3.5f)
      }
      scaleType = ImageView.ScaleType.FIT_CENTER
      setImageDrawable(WjPeopleDrawable(mutedText, dpf(13f)))
    }

    val oCount = TextView(appContext).apply {
      setTextColor(mutedText)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      text = "1"
    }

    artistRow.addView(oSub)
    artistRow.addView(oPeople)
    artistRow.addView(oCount)

    val oDragVol = TextView(appContext).apply {
      setTextColor(mutedText)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      visibility = View.GONE
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(2f)
      }
      text = "Volume 100%"
    }

    metaCol.addView(oTitle)
    metaCol.addView(artistRow)
    metaCol.addView(oDragVol)

    val ppBtn = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(52f), dp(52f), Gravity.TOP or Gravity.END).apply {
        rightMargin = dp(14f)
        topMargin = dp(28f)
      }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Play or pause WaveJam receiver audio"
      setOnClickListener {
        handleOverlayPlayPauseTap()
      }
    }

    val volRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        dp(44f),
        Gravity.TOP or Gravity.START,
      ).apply {
        leftMargin = dp(22f)
        rightMargin = dp(22f)
        topMargin = dp(98f)
      }
    }

    val vLow = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(24f), dp(28f)).apply { rightMargin = dp(10f) }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Mute receiver volume"
      setImageDrawable(WjSpeakerWaveDrawable(mutedText, 0, dpf(17f)))
      setOnClickListener {
        handleOverlayMuteToggle()
      }
    }

    val slider = CapsuleVolumeBar(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, dp(44f), 1f)
      onDragStateChanged = { draggingNow, pctNow ->
        if (draggingNow) {
          openArtistRow?.visibility = View.GONE
          openDragVolTextView?.text = if (pctNow <= 0) "Muted (0%)" else "Volume ${pctNow}%"
          openDragVolTextView?.visibility = View.VISIBLE
        } else {
          openDragVolTextView?.visibility = View.GONE
          openArtistRow?.visibility = View.VISIBLE
        }
      }
      onChanged = { pct, finalRelease ->
        curVolPct = pct
        isMutedState = pct <= 0
        if (pct > 0) prevVolPct = pct
        refreshMuteGlyph()
        openDragVolTextView?.text = if (pct <= 0) "Muted (0%)" else "Volume ${pct}%"
        if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
          dispatchVolumeFromOverlay(pct)
        }
      }
    }

    val vHigh = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(24f), dp(28f)).apply { leftMargin = dp(10f) }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Increase receiver volume"
      setImageDrawable(WjSpeakerWaveDrawable(mutedText, 2, dpf(20f)))
      setOnClickListener {
        val nextPct = (curVolPct + 10).coerceAtMost(150)
        curVolPct = nextPct
        isMutedState = false
        if (nextPct > 0) prevVolPct = nextPct
        slider.setValue(nextPct)
        refreshMuteGlyph()
        dispatchVolumeFromOverlay(nextPct)
      }
    }

    volRow.addView(vLow)
    volRow.addView(slider)
    volRow.addView(vHigh)

    card.addView(oArt)
    card.addView(metaCol)
    card.addView(ppBtn)
    card.addView(volRow)
    card.addView(topUtility)

    container.addView(miniHit)
    container.addView(card)

    openWrap = card
    miniArtView = mArt
    miniWaveView = mWave
    miniRingView = null
    openArtView = oArt
    openTitleView = oTitle
    openArtistRow = artistRow
    openSubTextView = oSub
    openCountView = oCount
    openDragVolTextView = oDragVol
    openPlayPauseBtn = ppBtn
    openMuteBtn = vLow
    islandSlider = slider
    clearBarFill = null
    ringDial = null
  }

  private fun buildClearBarViews(
    container: FrameLayout,
    miniHit: FrameLayout,
    miniGeom: MiniGeometry,
    openW: Int,
    openH: Int,
  ) {
    // 1. Floating circular cover mini (`clear-bar.html`: 58x58dp light glass circle + 48x48dp cover)
    val miniCircle = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.shellW, miniGeom.shellH, Gravity.CENTER)
      background = pillDrawable(Color.argb(145, 255, 255, 255), 29f, Color.argb(190, 255, 255, 255), 1.1f)
      elevation = dpf(14f)
    }
    val mArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.artSize, miniGeom.artSize, Gravity.CENTER)
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }
    miniCircle.addView(mArt)
    miniHit.addView(miniCircle)
    miniShell = miniCircle

    // 2. Open Clear Bar pill (`clear-bar.html`: 366x68dp, radius 34dp, translucent white fill + grip bar)
    val inkDark = Color.parseColor("#0E1120")
    val inkSub = Color.argb(184, 14, 17, 32)
    val barWrap = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(openW, openH)
      elevation = dpf(18f)
    }

    val fillSurface = WjClearBarFillView(appContext, maxPct = 150).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
      onDragStateChanged = { draggingNow, pctNow ->
        if (draggingNow) {
          openArtistRow?.visibility = View.GONE
          openDragVolTextView?.text = if (pctNow <= 0) "Muted • Volume 0%" else "Volume ${pctNow}%"
          openDragVolTextView?.visibility = View.VISIBLE
        } else {
          openDragVolTextView?.visibility = View.GONE
          openArtistRow?.visibility = View.VISIBLE
        }
      }
      onVolumeChange = { pct, finalRelease ->
        curVolPct = pct
        isMutedState = pct <= 0
        if (pct > 0) prevVolPct = pct
        openDragVolTextView?.text = if (pct <= 0) "Muted • Volume 0%" else "Volume ${pct}%"
        if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
          dispatchVolumeFromOverlay(pct)
        }
      }
    }

    // Left 52x52 circular cover: tap smoothly rolls Clear Bar back into floating circle thumbnail
    val oArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(52f), dp(52f), Gravity.START or Gravity.CENTER_VERTICAL).apply {
        leftMargin = dp(8f)
      }
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
      contentDescription = "Roll back to floating mini cover"
      setImageBitmap(appLogoBitmap)
      setOnClickListener {
        switchCollapsedState(nextCollapsed = true, animate = true)
      }
    }

    val metaCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = FrameLayout.LayoutParams(
        (openW - dp(154f)).coerceAtLeast(dp(110f)),
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.START or Gravity.CENTER_VERTICAL,
      ).apply {
        leftMargin = dp(72f)
      }
    }

    val oTitle = TextView(appContext).apply {
      setTextColor(inkDark)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      letterSpacing = -0.02f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }

    val artistRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(1f)
      }
    }

    val oSub = TextView(appContext).apply {
      setTextColor(inkSub)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      maxWidth = (openW - dp(200f)).coerceAtLeast(dp(72f))
      text = "Live Audio"
    }

    val oPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(12.5f), dp(12.5f)).apply {
        leftMargin = dp(7f)
        rightMargin = dp(3f)
      }
      scaleType = ImageView.ScaleType.FIT_CENTER
      setImageDrawable(WjPeopleDrawable(inkSub, dpf(12.5f)))
    }

    val oCount = TextView(appContext).apply {
      setTextColor(inkSub)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      text = "1"
    }

    artistRow.addView(oSub)
    artistRow.addView(oPeople)
    artistRow.addView(oCount)

    val oDragVol = TextView(appContext).apply {
      setTextColor(inkSub)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      maxLines = 1
      visibility = View.GONE
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(1f)
      }
      text = "Volume 100%"
    }

    metaCol.addView(oTitle)
    metaCol.addView(artistRow)
    metaCol.addView(oDragVol)

    val ppBtn = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(52f), dp(52f), Gravity.END or Gravity.CENTER_VERTICAL).apply {
        rightMargin = dp(8f)
      }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Play or pause WaveJam receiver audio"
      setOnClickListener {
        handleOverlayPlayPauseTap()
      }
    }

    barWrap.addView(fillSurface)
    barWrap.addView(oArt)
    barWrap.addView(metaCol)
    barWrap.addView(ppBtn)

    container.addView(miniHit)
    container.addView(barWrap)

    openWrap = barWrap
    miniArtView = mArt
    miniWaveView = null
    miniRingView = null
    openArtView = oArt
    openTitleView = oTitle
    openArtistRow = artistRow
    openSubTextView = oSub
    openCountView = oCount
    openDragVolTextView = oDragVol
    openPlayPauseBtn = ppBtn
    openMuteBtn = null
    islandSlider = null
    clearBarFill = fillSurface
    ringDial = null
  }

  private fun buildRingViews(
    container: FrameLayout,
    miniHit: FrameLayout,
    miniGeom: MiniGeometry,
    openW: Int,
    @Suppress("UNUSED_PARAMETER") openH: Int,
  ) {
    // 1. Mini circular ring (`ring.html`: 58x58dp circle + 44dp circular cover inside progress ring)
    val miniCircle = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.shellW, miniGeom.shellH, Gravity.CENTER)
      background = pillDrawable(Color.argb(180, 14, 17, 32), 29f)
      elevation = dpf(14f)
    }
    val mRing = WjRingDialView(appContext, maxPct = 150, isMiniRing = true).apply {
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    }
    val mArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniGeom.artSize, miniGeom.artSize, Gravity.CENTER)
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }
    miniCircle.addView(mArt)
    miniCircle.addView(mRing)
    miniHit.addView(miniCircle)
    miniShell = miniCircle

    // 2. Open Ring Player (`ring.html`: 244dp circular dial + frosted label pill underneath)
    val rootCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      layoutParams = FrameLayout.LayoutParams(openW, FrameLayout.LayoutParams.WRAP_CONTENT)
    }

    val ringBox = FrameLayout(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(236f), dp(236f))
      elevation = dpf(18f)
    }

    val dialBg = View(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(232f), dp(232f), Gravity.CENTER)
      background = pillDrawable(Color.argb(145, 16, 19, 32), 116f)
    }

    val oArt = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(186f), dp(186f), Gravity.CENTER)
      scaleType = ImageView.ScaleType.CENTER_CROP
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setOval(0, 0, view.width, view.height)
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }

    val artScrim = View(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(186f), dp(186f), Gravity.CENTER)
      background = pillDrawable(Color.argb(58, 0, 0, 0), 93f)
    }

    val rDial = WjRingDialView(appContext, maxPct = 150, isMiniRing = false).apply {
      layoutParams = FrameLayout.LayoutParams(dp(236f), dp(236f), Gravity.CENTER)
      onDragStateChanged = { draggingNow, pctNow ->
        if (draggingNow) {
          openArtistRow?.visibility = View.GONE
          openDragVolTextView?.text = if (pctNow <= 0) "Muted (0%)" else "Volume ${pctNow}%"
          openDragVolTextView?.visibility = View.VISIBLE
        } else {
          openDragVolTextView?.visibility = View.GONE
          openArtistRow?.visibility = View.VISIBLE
        }
      }
      onVolumeChange = { pct, finalRelease ->
        curVolPct = pct
        isMutedState = pct <= 0
        if (pct > 0) prevVolPct = pct
        miniRingView?.setVolumeState(pct, isMutedState)
        refreshMuteGlyph()
        openDragVolTextView?.text = if (pct <= 0) "Muted (0%)" else "Volume ${pct}%"
        if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
          dispatchVolumeFromOverlay(pct)
        }
      }
    }

    val ppBtn = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(74f), dp(74f), Gravity.CENTER)
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.argb(66, 0, 0, 0), 37f)
      contentDescription = "Play or pause WaveJam receiver audio"
      setOnClickListener {
        handleOverlayPlayPauseTap()
      }
    }

    // Subtle top utility buttons (Mute, Minimize, Close)
    val microFill = Color.argb(185, 22, 24, 34)
    val microStroke = Color.argb(72, 255, 255, 255)
    val topBar = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP or Gravity.END,
      ).apply {
        topMargin = dp(4f)
        rightMargin = dp(4f)
      }
    }

    val muteBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(26f)).apply { rightMargin = dp(5f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microFill, 13f, microStroke, 0.8f)
      contentDescription = "Mute receiver audio"
      setImageDrawable(WjSpeakerWaveDrawable(Color.WHITE, 1, dpf(14f)))
      setOnClickListener { handleOverlayMuteToggle() }
    }

    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(26f)).apply { rightMargin = dp(5f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microFill, 13f, microStroke, 0.8f)
      contentDescription = "Minimize Ring player"
      setImageDrawable(WjMinimizeDrawable(Color.WHITE, dpf(13f)))
      setOnClickListener { switchCollapsedState(nextCollapsed = true, animate = true) }
    }

    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(26f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microFill, 13f, microStroke, 0.8f)
      contentDescription = "Close Ring player"
      setImageDrawable(WjCloseDrawable(Color.WHITE, dpf(12f)))
      setOnClickListener {
        if (!demoMode) WaveJamCoordinator.shared?.dismissOverlayForBackground()
        hide(reset = false)
      }
    }
    topBar.addView(muteBtn)
    topBar.addView(mBtn)
    topBar.addView(cBtn)

    ringBox.addView(dialBg)
    ringBox.addView(oArt)
    ringBox.addView(artScrim)
    ringBox.addView(rDial)
    ringBox.addView(ppBtn)
    ringBox.addView(topBar)

    val labelPill = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      background = pillDrawable(Color.argb(190, 14, 17, 30), 18f, Color.argb(55, 255, 255, 255), 0.8f)
      setPadding(dp(16f), dp(7f), dp(16f), dp(7f))
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(8f)
      }
    }

    val mutedWhite = Color.argb(198, 255, 255, 255)
    val oTitle = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      gravity = Gravity.CENTER
      text = "WaveJam Live"
    }

    val artistRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(1f)
      }
    }

    val oSub = TextView(appContext).apply {
      setTextColor(mutedWhite)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      maxWidth = dp(148f)
      text = "Live Audio"
    }

    val oPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(12f), dp(12f)).apply {
        leftMargin = dp(6f)
        rightMargin = dp(3f)
      }
      scaleType = ImageView.ScaleType.FIT_CENTER
      setImageDrawable(WjPeopleDrawable(mutedWhite, dpf(12f)))
    }

    val oCount = TextView(appContext).apply {
      setTextColor(mutedWhite)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      maxLines = 1
      text = "1"
    }

    artistRow.addView(oSub)
    artistRow.addView(oPeople)
    artistRow.addView(oCount)

    val oDragVol = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      maxLines = 1
      visibility = View.GONE
      text = "Volume 100%"
    }

    labelPill.addView(oTitle)
    labelPill.addView(artistRow)
    labelPill.addView(oDragVol)

    rootCol.addView(ringBox)
    rootCol.addView(labelPill)

    container.addView(miniHit)
    container.addView(rootCol)

    openWrap = rootCol
    miniArtView = mArt
    miniWaveView = null
    miniRingView = mRing
    openArtView = oArt
    openTitleView = oTitle
    openArtistRow = artistRow
    openSubTextView = oSub
    openCountView = oCount
    openDragVolTextView = oDragVol
    openPlayPauseBtn = ppBtn
    openMuteBtn = muteBtn
    islandSlider = null
    clearBarFill = null
    ringDial = rDial
  }

  private fun handleOverlayPlayPauseTap() {
    if (demoMode) {
      val nextPlay = !lastState.isPlaying
      lastState = lastState.copy(isPlaying = nextPlay)
      applyState(lastState)
      return
    }
    WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_TOGGLE_PLAY)
  }

  private fun handleOverlayMuteToggle() {
    if (demoMode) {
      val nextMuted = !(isMutedState || curVolPct <= 0)
      isMutedState = nextMuted
      val nextPct = if (nextMuted) 0 else (if (prevVolPct > 0) prevVolPct else 100)
      curVolPct = nextPct
      lastState = lastState.copy(isMuted = nextMuted, volumePct = nextPct)
      applyState(lastState)
      return
    }
    WaveJamCoordinator.shared?.toggleReceiverMuteFromOverlay()
  }

  private fun dispatchVolumeFromOverlay(pct: Int) {
    if (demoMode) {
      lastState = lastState.copy(volumePct = pct, isMuted = pct <= 0)
      refreshMuteGlyph()
      return
    }
    WaveJamCoordinator.shared?.setReceiverVolumeFromOverlay(pct)
  }

  private fun refreshMuteGlyph() {
    val btn = openMuteBtn ?: return
    val muted = isMutedState || curVolPct <= 0
    val iconSz = if (currentStyle == STYLE_RING) dpf(14f) else dpf(17f)
    val ink = when {
      muted && currentStyle == STYLE_ISLAND -> Color.parseColor("#FF9168")
      muted && currentStyle == STYLE_RING -> Color.parseColor("#FF9168")
      currentStyle == STYLE_RING -> Color.WHITE
      else -> Color.argb(168, 255, 255, 255)
    }
    btn.setImageDrawable(if (muted) WjSpeakerMutedDrawable(ink, iconSz) else WjSpeakerWaveDrawable(ink, 0, iconSz))
    btn.contentDescription = if (muted) "Unmute receiver audio" else "Mute receiver audio"
  }

  private fun switchCollapsedState(nextCollapsed: Boolean, animate: Boolean) {
    collapsed = nextCollapsed
    val miniHit = miniHitWrap ?: return
    val card = openWrap ?: return
    val rv = rootContainer ?: return
    val lp = params ?: return
    val dm = appContext.resources.displayMetrics
    val screenW = dm.widthPixels
    val screenH = dm.heightPixels

    miniHit.animate().cancel()
    card.animate().cancel()

    if (nextCollapsed) {
      val miniGeom = computeMiniGeometry()
      val targetW = miniGeom.hitW
      val targetH = miniGeom.hitH
      miniHit.layoutParams = (miniHit.layoutParams as? FrameLayout.LayoutParams ?: FrameLayout.LayoutParams(targetW, targetH)).apply {
        width = targetW
        height = targetH
      }
      if (currentStyle == STYLE_ISLAND) {
        miniShell?.apply {
          val shellRadiusDp = miniGeom.shellH / (2f * dm.density)
          layoutParams = (layoutParams as? FrameLayout.LayoutParams ?: FrameLayout.LayoutParams(miniGeom.shellW, miniGeom.shellH, Gravity.TOP or Gravity.CENTER_HORIZONTAL)).apply {
            width = miniGeom.shellW
            height = miniGeom.shellH
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
          }
          background = pillDrawable(Color.BLACK, shellRadiusDp, Color.parseColor("#1EFFFFFF"), 0.7f)
        }
        miniArtView?.apply {
          layoutParams = (layoutParams as? FrameLayout.LayoutParams ?: FrameLayout.LayoutParams(miniGeom.artSize, miniGeom.artSize, Gravity.START or Gravity.CENTER_VERTICAL)).apply {
            width = miniGeom.artSize
            height = miniGeom.artSize
            leftMargin = miniGeom.sidePad
          }
        }
        miniWaveView?.apply {
          layoutParams = (layoutParams as? FrameLayout.LayoutParams ?: FrameLayout.LayoutParams(miniGeom.artSize, dp(16f), Gravity.END or Gravity.CENTER_VERTICAL)).apply {
            width = miniGeom.artSize
            rightMargin = miniGeom.sidePad
          }
        }
      }
      lp.width = targetW
      lp.height = targetH
      lp.x = if (hasCustomMiniPos) {
        savedMiniX.coerceIn(dp(6f), (screenW - targetW - dp(6f)).coerceAtLeast(dp(6f)))
      } else {
        miniGeom.shellX
      }
      lp.y = if (hasCustomMiniPos) {
        savedMiniY.coerceIn(dp(4f), (screenH - targetH - dp(8f)).coerceAtLeast(dp(4f)))
      } else {
        miniGeom.shellY
      }
      card.visibility = View.GONE
      card.scaleX = 1f
      card.scaleY = 1f
      card.alpha = 1f
      miniHit.visibility = View.VISIBLE
      if (animate) {
        miniHit.pivotX = if (currentStyle == STYLE_CLEAR_BAR) targetW * 0.5f else targetW * 0.5f
        miniHit.pivotY = targetH * 0.5f
        miniHit.scaleX = if (currentStyle == STYLE_CLEAR_BAR) 1.45f else 1.18f
        miniHit.scaleY = if (currentStyle == STYLE_CLEAR_BAR) 0.92f else 1.18f
        miniHit.alpha = 0.76f
        miniHit.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(220L)
          .setInterpolator(DecelerateInterpolator(1.7f))
          .start()
      } else {
        miniHit.scaleX = 1f
        miniHit.scaleY = 1f
        miniHit.alpha = 1f
      }
    } else {
      val openW = openWidthPx()
      val openH = openHeightPx()
      lp.width = openW
      lp.height = openH
      if (currentStyle == STYLE_ISLAND) {
        val origin = computeIslandBaseOrigin(openW, openH)
        lp.x = origin.first
        lp.y = origin.second
      } else if (currentStyle == STYLE_CLEAR_BAR) {
        lp.x = ((screenW - openW) / 2).coerceAtLeast(dp(12f))
        lp.y = if (hasCustomMiniPos) {
          savedMiniY.coerceIn(statusBarHeightPx() + dp(8f), (screenH - openH - dp(16f)).coerceAtLeast(statusBarHeightPx() + dp(8f)))
        } else {
          (screenH - openH - dp(80f)).coerceAtLeast(statusBarHeightPx() + dp(16f))
        }
      } else {
        lp.x = ((screenW - openW) / 2).coerceAtLeast(dp(12f))
        lp.y = ((screenH - openH) / 2).coerceAtLeast(statusBarHeightPx() + dp(8f))
      }
      miniHit.visibility = View.GONE
      miniHit.scaleX = 1f
      miniHit.scaleY = 1f
      miniHit.alpha = 1f
      card.visibility = View.VISIBLE
      if (animate) {
        if (currentStyle == STYLE_CLEAR_BAR) {
          card.pivotX = 0f
          card.pivotY = openH * 0.5f
          card.scaleX = 0.24f
          card.scaleY = 0.88f
          card.alpha = 0.78f
          card.animate()
            .scaleX(1f)
            .scaleY(1f)
            .alpha(1f)
            .setDuration(250L)
            .setInterpolator(DecelerateInterpolator(1.8f))
            .start()
        } else {
          card.scaleX = 0.72f
          card.scaleY = 0.72f
          card.alpha = 0.78f
          card.animate()
            .scaleX(1f)
            .scaleY(1f)
            .alpha(1f)
            .setDuration(220L)
            .setInterpolator(OvershootInterpolator(0.9f))
            .start()
        }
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
    onSwipeDownDismiss: (() -> Unit)? = null,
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
            val w = miniHitWidthPx()
            val h = miniHitHeightPx()
            lp.x = (initX + dx).coerceIn(dp(6f), (screenW - w - dp(6f)).coerceAtLeast(dp(6f)))
            lp.y = (initY + dy).coerceIn(dp(2f), (screenH - h - dp(12f)).coerceAtLeast(dp(2f)))
            try { wm.updateViewLayout(root, lp) } catch (_: Exception) {}
          }
          true
        }
        MotionEvent.ACTION_UP -> {
          val totalDy = ev.rawY - downRawY
          val totalDx = ev.rawX - downRawX
          val dist = abs(totalDx) + abs(totalDy)
          if (!isMini && onSwipeUp != null && totalDy < -dp(24f) && abs(totalDy) > abs(totalDx)) {
            onSwipeUp()
            true
          } else if (!isMini && onSwipeDownDismiss != null && totalDy > dp(42f) && abs(totalDy) > abs(totalDx)) {
            onSwipeDownDismiss()
            true
          } else if (moved && isMini && dist >= dp(26f)) {
            hasCustomMiniPos = true
            savedMiniX = lp.x
            savedMiniY = lp.y
            if (currentStyle == STYLE_ISLAND) {
              val hitW = miniHitWidthPx()
              val auto = computeAutoIslandOrigin(hitW)
              val offXdp = (lp.x - auto.first) / dm.density
              val offYdp = (lp.y - auto.second) / dm.density
              calibPreset = CALIB_CUSTOM
              calibOffsetXdp = offXdp.coerceIn(-160f, 160f)
              calibOffsetYdp = offYdp.coerceIn(-20f, 220f)
              onCalibrationMoved?.invoke(calibOffsetXdp, calibOffsetYdp)
            }
            true
          } else if (onTap != null) {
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
    isMutedState = s.isMuted
    if (s.volumePct > 0) prevVolPct = s.volumePct

    val artBmp = if (s.artwork != null && !s.artwork.isRecycled) s.artwork else appLogoBitmap
    if (artBmp != null && !artBmp.isRecycled && artBmp !== lastAppliedArtBmp) {
      lastAppliedArtBmp = artBmp
      miniArtView?.setImageBitmap(artBmp)
      openArtView?.setImageBitmap(artBmp)
    }

    miniWaveView?.setActiveState(s.isPlaying && !s.isMuted && s.volumePct > 0)
    miniRingView?.setVolumeState(s.volumePct, s.isMuted || s.volumePct <= 0)
    openTitleView?.text = s.title
    openSubTextView?.text = s.subtitle
    openCountView?.text = s.participantCount.toString()

    val ppInk = if (currentStyle == STYLE_CLEAR_BAR) Color.parseColor("#0E1120") else Color.WHITE
    val ppSz = when (currentStyle) {
      STYLE_CLEAR_BAR -> dpf(26f)
      STYLE_RING -> dpf(44f)
      else -> dpf(30f)
    }
    openPlayPauseBtn?.setImageDrawable(WjPlayPauseDrawable(ppInk, s.isPlaying, ppSz))
    refreshMuteGlyph()

    islandSlider?.setValue(if (s.isMuted) 0 else s.volumePct)
    clearBarFill?.setVolumeState(s.volumePct, s.isMuted || s.volumePct <= 0)
    ringDial?.setVolumeState(s.volumePct, s.isMuted || s.volumePct <= 0)
  }

  private fun detachInternal() {
    val rv = rootContainer ?: return
    attachedFlag = false
    attachedStyle = ""
    lastAppliedArtBmp = null
    rootContainer = null
    miniHitWrap = null
    miniShell = null
    openWrap = null
    params = null
    miniArtView = null
    miniWaveView = null
    miniRingView = null
    openArtView = null
    openTitleView = null
    openArtistRow = null
    openSubTextView = null
    openCountView = null
    openDragVolTextView = null
    openPlayPauseBtn = null
    openMuteBtn = null
    islandSlider = null
    clearBarFill = null
    ringDial = null
    try {
      windowMgr?.removeView(rv)
    } catch (_: Exception) {
    }
  }

  /**
   * 4 coral-orange (`#FF9168`) beat-refined equalizer bars on the right side of the minimized Island.
   */
  private inner class IslandWaveBarsView(ctx: Context) : View(ctx) {
    private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.FILL
      color = Color.parseColor("#FF9168")
    }
    private val rect = RectF()
    private val baseHeights = floatArrayOf(0.46f, 0.96f, 0.72f, 0.42f)
    private val current = floatArrayOf(0.46f, 0.96f, 0.72f, 0.42f)
    private var playing: Boolean = false
    private var decayScheduled: Boolean = false
    private val decayTick = object : Runnable {
      override fun run() {
        decayScheduled = false
        if (!playing || !attachedFlag || !collapsed) return
        var anyChanged = false
        for (i in 0 until 4) {
          val floor = baseHeights[i] * 0.24f
          if (current[i] > floor + 0.01f) {
            current[i] = current[i] * 0.84f + floor * 0.16f
            anyChanged = true
          }
        }
        if (anyChanged) {
          invalidate()
          decayScheduled = true
          mainHandler.postDelayed(this, 32L)
        }
      }
    }

    fun setActiveState(active: Boolean) {
      val wasPlaying = playing
      playing = active
      if (!active) {
        mainHandler.removeCallbacks(decayTick)
        decayScheduled = false
        for (i in 0 until 4) current[i] = baseHeights[i] * 0.36f
        barPaint.color = Color.parseColor("#FF9168")
        barPaint.alpha = 140
        invalidate()
      } else {
        barPaint.color = Color.parseColor("#FF9168")
        barPaint.alpha = 255
        if (!wasPlaying) {
          for (i in 0 until 4) current[i] = baseHeights[i] * 0.8f
          invalidate()
        }
      }
    }

    fun pushBandLevels(l0: Float, l1: Float, l2: Float, l3: Float, active: Boolean) {
      playing = active
      if (!active) {
        setActiveState(false)
        return
      }
      barPaint.color = Color.parseColor("#FF9168")
      barPaint.alpha = 255
      for (i in 0 until 4) {
        val raw = when (i) {
          0 -> l0
          1 -> l1
          2 -> l2
          else -> l3
        }.coerceIn(0f, 1f)
        val floor = baseHeights[i] * 0.22f
        val target = (floor + raw * 0.88f).coerceIn(0.18f, 1.0f)
        val coeff = if (target > current[i]) 0.82f else 0.32f
        current[i] = current[i] * (1f - coeff) + target * coeff
      }
      invalidate()
      if (!decayScheduled) {
        decayScheduled = true
        mainHandler.postDelayed(decayTick, 32L)
      }
    }

    override fun onDetachedFromWindow() {
      mainHandler.removeCallbacks(decayTick)
      decayScheduled = false
      super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val h = height.toFloat().coerceAtLeast(1f)
      val barW = dpf(2.8f)
      val gap = dpf(2.4f)
      val maxH = min(h, dpf(16f))
      val minH = dpf(2.8f)
      val cy = h / 2f
      val startX = ((width - (barW * 4f + gap * 3f)) / 2f).coerceAtLeast(0f)

      for (i in 0 until 4) {
        val amp = if (playing) current[i].coerceIn(0.18f, 1f) else (baseHeights[i] * 0.36f)
        val bh = (minH + (maxH - minH) * amp).coerceAtMost(maxH)
        val x = startX + i * (barW + gap)
        rect.set(x, cy - bh / 2f, x + barW, cy + bh / 2f)
        canvas.drawRoundRect(rect, dpf(2f), dpf(2f), barPaint)
      }
    }
  }

  /**
   * Animated 6dp -> 12dp white-on-slate capsule volume track (`rgba(255,255,255,0.24)` + `#FFFFFF`) matching `island.html`.
   */
  private inner class CapsuleVolumeBar(ctx: Context) : View(ctx) {
    private var valPct: Int = 140
    private var dragging: Boolean = false
    private var trackHeightFraction: Float = 0f
    private var trackAnim: ValueAnimator? = null
    private var lastDispatchedAt: Long = 0L
    var onChanged: ((Int, Boolean) -> Unit)? = null
    var onDragStateChanged: ((Boolean, Int) -> Unit)? = null

    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.argb(61, 255, 255, 255)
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

    private fun animateTrackHeight(toExpanded: Boolean) {
      trackAnim?.cancel()
      val target = if (toExpanded) 1f else 0f
      trackAnim = ValueAnimator.ofFloat(trackHeightFraction, target).apply {
        duration = 190L
        interpolator = DecelerateInterpolator(1.5f)
        addUpdateListener { anim ->
          trackHeightFraction = anim.animatedValue as Float
          invalidate()
        }
        start()
      }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          dragging = true
          parent?.requestDisallowInterceptTouchEvent(true)
          animateTrackHeight(true)
          updateFromX(event.x, finalRelease = false)
          onDragStateChanged?.invoke(true, valPct)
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
          animateTrackHeight(false)
          onDragStateChanged?.invoke(false, valPct)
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
      val barH = dpf(6f + 6f * trackHeightFraction)
      val cy = height / 2f
      val w = width.toFloat().coerceAtLeast(barH)
      val radius = dpf(9f)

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
}
