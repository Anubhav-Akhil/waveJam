package com.wavejammobile

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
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
 * Exact implementation of the `island.html` Dynamic Island floating player for WaveJam Receivers:
 * - Minimized Island (`126x37dp`, `18.5dp` radius inside a `138x49dp` hit target):
 *   Left `24x24dp` squircle (`7dp` radius) artwork + right 4-bar coral-orange (`#FF9168`) equalizer.
 * - Open Island (`366dp` wide max, `156dp` tall, `42dp` radius, `#000000` fill):
 *   `62x62dp` squircle (`20dp` radius) cover, `18sp` bold title, `15sp` muted artist + listeners (`👥 2`)
 *   which transitions dynamically to `Volume X%` while dragging the volume track, crisp white `34dp`
 *   Play/Pause icon, animated `6dp -> 12dp` capsule track (`#FFFFFF` over `rgba(255,255,255,0.24)`),
 *   speaker-low & speaker-3-wave icons, plus matching monochrome Minimize (−) and Close (✕) controls.
 */
class WaveJamReceiverIsland(private val appContext: Context) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var windowMgr: WindowManager? = null
  private var rootContainer: FrameLayout? = null
  private var miniHitWrap: FrameLayout? = null
  private var miniShell: FrameLayout? = null
  private var openCard: FrameLayout? = null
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
  private var openArtView: ImageView? = null
  private var openTitleView: TextView? = null
  private var openArtistRow: LinearLayout? = null
  private var openSubTextView: TextView? = null
  private var openCountView: TextView? = null
  private var openDragVolTextView: TextView? = null
  private var openPlayPauseBtn: ImageView? = null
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
    val l0 = if (levels4.isNotEmpty()) levels4[0] else 0.25f
    val l1 = if (levels4.size > 1) levels4[1] else 0.25f
    val l2 = if (levels4.size > 2) levels4[2] else 0.25f
    val l3 = if (levels4.size > 3) levels4[3] else 0.25f
    mainHandler.post {
      if (!attachedFlag || !collapsed) return@post
      miniWaveView?.pushBandLevels(l0, l1, l2, l3, active = lastState.isPlaying && lastState.volumePct > 0)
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
    return min(dp(366f), screenW - dp(24f))
  }

  private fun openHeightPx(): Int = dp(156f)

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

  private fun computeMiniGeometry(): MiniGeometry {
    val screenW = appContext.resources.displayMetrics.widthPixels
    val cutout = findCenterPunchCutout()
    return if (cutout != null) {
      val shellH = maxOf(cutout.height() + dp(10f), dp(34f)).coerceIn(dp(34f), dp(42f))
      val artSize = if (shellH >= dp(38f)) dp(24f) else dp(22f)
      val sidePad = ((shellH - artSize) / 2f).roundToInt().coerceAtLeast(dp(6f))
      val equalWingW = sidePad + artSize + dp(8f)
      val centerGap = maxOf(cutout.width() + dp(18f), dp(34f))
      val shellW = (equalWingW * 2 + centerGap).coerceIn(dp(126f), dp(188f))
      val hitW = shellW + dp(18f)
      val shellX = (cutout.centerX() - hitW / 2).coerceIn(dp(6f), (screenW - hitW - dp(6f)).coerceAtLeast(dp(6f)))
      val shellY = (cutout.centerY() - shellH / 2).coerceIn(dp(4f), dp(26f))
      MiniGeometry(
        shellW = shellW,
        shellH = shellH,
        shellX = shellX,
        shellY = shellY,
        artSize = artSize,
        sidePad = sidePad,
        hitW = hitW,
        hitH = shellH + dp(18f),
      )
    } else {
      val shellW = dp(138f)
      val shellH = dp(36f)
      val artSize = dp(22f)
      val sidePad = ((shellH - artSize) / 2f).roundToInt()
      val hitW = shellW + dp(16f)
      val shellX = ((screenW - hitW) / 2).coerceAtLeast(dp(6f))
      MiniGeometry(
        shellW = shellW,
        shellH = shellH,
        shellX = shellX,
        shellY = statusBarHeightPx() + dp(2f),
        artSize = artSize,
        sidePad = sidePad,
        hitW = hitW,
        hitH = shellH + dp(16f),
      )
    }
  }

  private fun miniHitWidthPx(): Int = computeMiniGeometry().hitW

  private fun miniHitHeightPx(): Int = computeMiniGeometry().hitH

  @SuppressLint("ClickableViewAccessibility")
  private fun ensureAttached() {
    if (rootContainer != null) return
    val wm = appContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
    windowMgr = wm

    val screenW = appContext.resources.displayMetrics.widthPixels
    val openW = openWidthPx()
    val openH = openHeightPx()
    val miniGeom = computeMiniGeometry()
    val miniHitW = miniGeom.hitW
    val miniHitH = miniGeom.hitH

    val mutedText = Color.argb(168, 255, 255, 255) // rgba(255,255,255,0.66)
    val microBtnFill = Color.parseColor("#18181B")
    val microBtnStroke = Color.parseColor("#2A2A2E")
    val microBtnInk = Color.argb(210, 255, 255, 255)

    if (!hasCustomMiniPos) {
      savedMiniX = miniGeom.shellX
      savedMiniY = miniGeom.shellY
    }

    val container = FrameLayout(appContext)

    // 1. Minimized Island (`island.html` adapted symmetrically to center punch-hole cameras with extended touch zone)
    val miniHit = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(miniHitW, miniHitH)
      isClickable = true
      visibility = View.GONE
    }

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

    // 2. Open Island Card (`island.html`: shell width 366dp max, height 156dp, radius 42dp, pure #000)
    val card = FrameLayout(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(openW, openH)
      background = pillDrawable(Color.BLACK, 42f, Color.parseColor("#1EFFFFFF"), 0.75f)
      elevation = dpf(22f)
    }

    // Subtle monochrome top-right Minimize (−) & Close (✕) controls matching the Island theme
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
      setImageDrawable(MinimizeDrawable(microBtnInk, dpf(10.5f)))
      setOnClickListener {
        switchCollapsedState(nextCollapsed = true, animate = true)
      }
    }

    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(19f), dp(19f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(microBtnFill, 9.5f, microBtnStroke, 0.8f)
      contentDescription = "Close receiver island"
      setImageDrawable(CloseDrawable(microBtnInk, dpf(10f)))
      setOnClickListener {
        WaveJamCoordinator.shared?.dismissOverlayForBackground()
        hide(reset = false)
      }
    }

    topUtility.addView(mBtn)
    topUtility.addView(cBtn)

    // Cover image (`island.html`: left 20dp, top 22dp, 62x62dp, radius 20dp)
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

    // Track metadata (`island.html`: left 98dp, top 30dp, between cover and Play button)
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
      setImageDrawable(PeopleDrawable(mutedText, dpf(13f)))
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

    // Shown cleanly instead of artist/listeners while dragging volume (`island.html`: .volume-text)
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

    // Play/Pause button (`island.html`: right 14dp, top 28dp, box 52x52dp, icon 32dp, #FFFFFF)
    val ppBtn = ImageView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(52f), dp(52f), Gravity.TOP or Gravity.END).apply {
        rightMargin = dp(14f)
        topMargin = dp(28f)
      }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Play or pause WaveJam receiver audio"
      setOnClickListener {
        WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_TOGGLE_PLAY)
      }
    }

    // Bottom volume row (`island.html`: left 22dp, right 22dp, top 98dp, height 44dp, gap 10dp)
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
      layoutParams = LinearLayout.LayoutParams(dp(22f), dp(28f)).apply { rightMargin = dp(10f) }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Mute receiver volume"
      setImageDrawable(SpeakerOnlyDrawable(mutedText, dpf(17f)))
      setOnClickListener {
        val nextPct = if (curVolPct > 0) {
          prevVolPct = curVolPct
          0
        } else {
          if (prevVolPct > 0) prevVolPct else 100
        }
        curVolPct = nextPct
        volSlider?.setValue(nextPct)
        WaveJamCoordinator.shared?.setReceiverVolumeFromOverlay(nextPct)
      }
    }

    val slider = CapsuleVolumeBar(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, dp(44f), 1f)
      onDragStateChanged = { draggingNow, pctNow ->
        if (draggingNow) {
          openArtistRow?.visibility = View.GONE
          openDragVolTextView?.text = "Volume ${pctNow}%"
          openDragVolTextView?.visibility = View.VISIBLE
        } else {
          openDragVolTextView?.visibility = View.GONE
          openArtistRow?.visibility = View.VISIBLE
        }
      }
      onChanged = { pct, finalRelease ->
        curVolPct = pct
        if (pct > 0) prevVolPct = pct
        openDragVolTextView?.text = "Volume ${pct}%"
        if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
          WaveJamCoordinator.shared?.setReceiverVolumeFromOverlay(pct)
        }
      }
    }

    val vHigh = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(24f), dp(28f)).apply { leftMargin = dp(10f) }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Increase receiver volume"
      setImageDrawable(SpeakerWavesDrawable(mutedText, dpf(20f)))
      setOnClickListener {
        val nextPct = (curVolPct + 10).coerceAtMost(150)
        curVolPct = nextPct
        if (nextPct > 0) prevVolPct = nextPct
        volSlider?.setValue(nextPct)
        WaveJamCoordinator.shared?.setReceiverVolumeFromOverlay(nextPct)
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

    val typeFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    } else {
      @Suppress("DEPRECATION")
      WindowManager.LayoutParams.TYPE_PHONE
    }

    val lp = WindowManager.LayoutParams(
      openW,
      openH,
      typeFlag,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      x = ((screenW - openW) / 2).coerceAtLeast(dp(12f))
      y = statusBarHeightPx() + dp(4f)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }

    miniHit.setOnTouchListener(makeIslandTouchListener(container, wm, lp, isMini = true) {
      switchCollapsedState(nextCollapsed = false, animate = true)
    })
    card.setOnTouchListener(makeIslandTouchListener(
      container,
      wm,
      lp,
      isMini = false,
      onSwipeUp = { switchCollapsedState(nextCollapsed = true, animate = true) },
      onTap = null,
    ))

    try {
      wm.addView(container, lp)
      rootContainer = container
      miniHitWrap = miniHit
      miniShell = miniShellView
      openCard = card
      params = lp
      attachedFlag = true

      miniArtView = mArt
      miniWaveView = mWave
      openArtView = oArt
      openTitleView = oTitle
      openArtistRow = artistRow
      openSubTextView = oSub
      openCountView = oCount
      openDragVolTextView = oDragVol
      openPlayPauseBtn = ppBtn
      volSlider = slider

      switchCollapsedState(collapsed, animate = false)
    } catch (_: Exception) {
    }
  }

  private fun switchCollapsedState(nextCollapsed: Boolean, animate: Boolean) {
    collapsed = nextCollapsed
    val miniHit = miniHitWrap ?: return
    val card = openCard ?: return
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
      miniShell?.apply {
        val shellRadiusDp = miniGeom.shellH / (2f * appContext.resources.displayMetrics.density)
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
        miniHit.scaleX = 1.18f
        miniHit.scaleY = 1.18f
        miniHit.alpha = 0.78f
        miniHit.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(200L)
          .setInterpolator(DecelerateInterpolator(1.6f))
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
      lp.x = ((screenW - openW) / 2).coerceAtLeast(dp(12f))
      lp.y = statusBarHeightPx() + dp(4f)
      miniHit.visibility = View.GONE
      miniHit.scaleX = 1f
      miniHit.scaleY = 1f
      miniHit.alpha = 1f
      card.visibility = View.VISIBLE
      if (animate) {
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
            val w = miniHitWidthPx()
            val h = miniHitHeightPx()
            lp.x = (initX + dx).coerceIn(dp(6f), (screenW - w - dp(6f)).coerceAtLeast(dp(6f)))
            lp.y = (initY + dy).coerceIn(dp(4f), (screenH - h - dp(16f)).coerceAtLeast(dp(4f)))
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
      PlayPauseDrawable(Color.WHITE, s.isPlaying, dpf(30f)),
    )
    volSlider?.setValue(s.volumePct)
  }

  private fun detachInternal() {
    val rv = rootContainer ?: return
    attachedFlag = false
    lastAppliedArtBmp = null
    rootContainer = null
    miniHitWrap = null
    miniShell = null
    openCard = null
    params = null
    miniArtView = null
    miniWaveView = null
    openArtView = null
    openTitleView = null
    openArtistRow = null
    openSubTextView = null
    openCountView = null
    openDragVolTextView = null
    openPlayPauseBtn = null
    volSlider = null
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
      color = Color.argb(61, 255, 255, 255) // rgba(255,255,255,0.24)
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
    private val strokeP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.08f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      canvas.drawCircle(8.5f * s, 8f * s, 4.1f * s, p)
      val body1 = Path().apply {
        moveTo(0.8f * s, 19.5f * s)
        quadTo(0.8f * s, 13.5f * s, 8.5f * s, 13.5f * s)
        quadTo(16.2f * s, 13.5f * s, 16.2f * s, 19.5f * s)
        close()
      }
      canvas.drawPath(body1, p)
      val head2 = RectF(13f * s, 4f * s, 19f * s, 12f * s)
      canvas.drawArc(head2, -85f, 170f, false, strokeP)
      val body2 = Path().apply {
        moveTo(18.2f * s, 19.5f * s)
        lineTo(23.2f * s, 19.5f * s)
        quadTo(22.5f * s, 14.5f * s, 17.5f * s, 13.6f * s)
        close()
      }
      canvas.drawPath(body2, p)
    }
  }

  private class SpeakerOnlyDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val fillP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      val body = Path().apply {
        moveTo(5f * s, 9.2f * s)
        lineTo(8.2f * s, 9.2f * s)
        lineTo(13.2f * s, 5.2f * s)
        lineTo(13.2f * s, 18.8f * s)
        lineTo(8.2f * s, 14.8f * s)
        lineTo(5f * s, 14.8f * s)
        close()
      }
      canvas.drawPath(body, fillP)
    }
  }

  private class SpeakerWavesDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val fillP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }
    private val strokeP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.085f
      strokeCap = Paint.Cap.ROUND
    }

    override fun draw(canvas: Canvas) {
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
      val body = Path().apply {
        moveTo(3f * s, 9.2f * s)
        lineTo(6.2f * s, 9.2f * s)
        lineTo(11f * s, 5.2f * s)
        lineTo(11f * s, 18.8f * s)
        lineTo(6.2f * s, 14.8f * s)
        lineTo(3f * s, 14.8f * s)
        close()
      }
      canvas.drawPath(body, fillP)
      canvas.drawArc(RectF(12.2f * s, 8.6f * s, 16.5f * s, 15.4f * s), -58f, 116f, false, strokeP)
      canvas.drawArc(RectF(14.5f * s, 6.2f * s, 19.6f * s, 17.8f * s), -58f, 116f, false, strokeP)
      canvas.drawArc(RectF(16.8f * s, 3.8f * s, 22.6f * s, 20.2f * s), -58f, 116f, false, strokeP)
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
        val r1 = RectF(5f * s, 3.5f * s, 10f * s, 20.5f * s)
        val r2 = RectF(14f * s, 3.5f * s, 19f * s, 20.5f * s)
        canvas.drawRoundRect(r1, 1.5f * s, 1.5f * s, p)
        canvas.drawRoundRect(r2, 1.5f * s, 1.5f * s, p)
      } else {
        val tri = Path().apply {
          moveTo(6.2f * s, 4.7f * s)
          lineTo(19.2f * s, 12f * s)
          lineTo(6.2f * s, 19.3f * s)
          close()
        }
        canvas.drawPath(tri, p)
      }
    }
  }
}
