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
 * Exact implementation of the `smoked-glass.html` floating player for WaveJam Host:
 * - Small Minimized Pill (`50dp` tall, `25dp` radius, smoked dark gradient):
 *   Left `38x38dp` circular cover (dimmed `0.55` scrim) + 4 centered `#B9F24A` animated eq bars
 *   (`9, 16, 12, 7dp`) + `17dp` people glyph & count (`2`).
 * - Expandable Panel (`344dp` max width, `32dp` radius, `14dp` padding, smoked glass gradient):
 *   Top: `56x56dp` squircle (`18dp` radius) art, `18sp` title, `14sp` artist, `20dp` minimize & close
 *   Middle: `46dp` (`18dp` radius) volume bar with white fill (`6dp` inner radius), dynamic contrast
 *   flip speaker (`>9%`) and `%` readout (`>93%`)
 *   Bottom: `#B9F24A` `7dp` live dot + `N listening` / codec, `48x48dp` Open App pill & `72x48dp` white Play/Pause pill.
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
  private var rootContainer: FrameLayout? = null
  private var bubbleView: LinearLayout? = null
  private var expandedCard: LinearLayout? = null
  private var params: WindowManager.LayoutParams? = null

  @Volatile private var collapsed: Boolean = false
  @Volatile private var attachedFlag: Boolean = false

  // Persistent corner/side coordinates preserved across minimize/expand & close/reopen
  private var hasSavedPos: Boolean = false
  private var savedBubbleX: Int = 0
  private var savedBubbleY: Int = 0
  private var savedBubbleRightAligned: Boolean = true

  // Minimized small pill views
  private var bubbleArtView: ImageView? = null
  private var bubbleWaveView: HostWaveBarsView? = null
  private var bubbleCountView: TextView? = null

  // Expanded smoked glass panel views
  private var openArtView: ImageView? = null
  private var titleView: TextView? = null
  private var subtitleView: TextView? = null
  private var listeningDotView: View? = null
  private var listeningTextView: TextView? = null
  private var codecView: TextView? = null
  private var volSlider: SmokedVolumeBar? = null
  private var playPauseBtn: ImageView? = null

  private var curVolPct: Int = 100
  private var prevVolPct: Int = 100
  private var lastAppliedArtBmp: Bitmap? = null
  private var lastAppliedOpenArtBmp: Bitmap? = null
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
    // Exact smoked-glass vertical gradient (`rgba(38,41,54)` -> `rgba(20,22,31)`) with subtle glass highlight stroke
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

  fun showOrUpdate(
    title: String,
    codecLabel: String,
    participantCount: Int,
    isPlaying: Boolean,
    volumePct: Int,
    @Suppress("UNUSED_PARAMETER") isDark: Boolean,
    artwork: Bitmap? = null,
  ) {
    if (!canDrawOverlays(appContext)) {
      hide()
      return
    }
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
    return min(dp(344f), screenW - dp(24f))
  }

  private fun estBubbleWidthPx(): Int {
    val w = bubbleView?.width ?: 0
    return if (w > dp(60f)) w else dp(96f)
  }

  private fun openAppFromOverlay() {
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
    val winWidth = cardWidthPx()
    val safeTopY = statusBarHeightPx() + dp(4f)

    if (!hasSavedPos) {
      savedBubbleX = (screenW - estBubbleWidthPx() - dp(12f)).coerceAtLeast(dp(8f))
      savedBubbleY = safeTopY
      savedBubbleRightAligned = true
      hasSavedPos = true
    }

    val container = FrameLayout(appContext)

    // 1. Small Minimized Pill (`smoked-glass.html`: 50dp tall, 25dp radius, 38dp art + #B9F24A eq + 👥 2)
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
      setBackgroundColor(Color.argb(115, 0, 0, 0)) // brightness(0.55) equivalent scrim
    }

    val bWave = HostWaveBarsView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(22f), dp(18f), Gravity.CENTER)
    }

    artBadge.addView(bArt)
    artBadge.addView(bScrim)
    artBadge.addView(bWave)

    val bPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(17f), dp(17f)).apply { rightMargin = dp(5f) }
      scaleType = ImageView.ScaleType.FIT_CENTER
      setImageDrawable(PeopleDrawable(Color.WHITE, dpf(17f)))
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

    // 2. Expandable Smoked Glass Panel (`smoked-glass.html`: 344dp width, 32dp radius, 14dp padding, gap 14dp)
    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = smokedCardDrawable()
      setPadding(dp(14f), dp(14f), dp(14f), dp(14f))
      elevation = dpf(18f)
      layoutParams = FrameLayout.LayoutParams(winWidth, FrameLayout.LayoutParams.WRAP_CONTENT)
    }

    // Top controls row (`.controls`: 56x56dp radius 18dp cover, 18sp title / 14sp artist, 20dp - & x)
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
      setTextColor(Color.argb(199, 255, 255, 255)) // rgba(255,255,255,0.78)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.SANS_SERIF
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

    val actionIconColor = Color.argb(217, 255, 255, 255) // rgba(255,255,255,0.85)
    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(36f), dp(36f))
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Minimize floating window"
      setImageDrawable(MinimizeDrawable(actionIconColor, dpf(20f)))
      setOnClickListener {
        switchCollapsedState(nextCollapsed = true, animate = true)
      }
    }

    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(36f), dp(36f))
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Close floating window"
      setImageDrawable(CloseDrawable(actionIconColor, dpf(20f)))
      setOnClickListener {
        WaveJamCoordinator.shared?.dismissOverlayForBackground()
        hide()
      }
    }

    topActions.addView(mBtn)
    topActions.addView(cBtn)
    topRow.addView(oArt)
    topRow.addView(centerCol)
    topRow.addView(topActions)

    // Middle Volume Layer (`.volume-layer`: 46dp tall, 18dp radius, 14dp top/bottom gap)
    val slider = SmokedVolumeBar(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(46f)).apply {
        topMargin = dp(14f)
        bottomMargin = dp(14f)
      }
      onToggleMute = {
        val nextVol = if (curVolPct > 0) {
          prevVolPct = curVolPct
          0
        } else {
          if (prevVolPct > 0) prevVolPct else 100
        }
        curVolPct = nextVol
        setValue(nextVol)
        WaveJamCoordinator.shared?.setMasterVolumeFromOverlay(nextVol)
      }
      onChanged = { pct, finalRelease ->
        curVolPct = pct
        if (pct > 0) prevVolPct = pct
        if (finalRelease || abs(pct - lastState.volumePct) >= 2) {
          WaveJamCoordinator.shared?.setMasterVolumeFromOverlay(pct)
        }
      }
    }

    // Bottom Row (`.controls-3`: listeners `#B9F24A` 7dp dot + codec | 48x48 Open App | 72x48 White Play/Pause)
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
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      maxLines = 1
      text = "1 listening"
    }

    listRow.addView(dotView)
    listRow.addView(listTv)

    val cdTv = TextView(appContext).apply {
      setTextColor(Color.argb(184, 255, 255, 255)) // rgba(255,255,255,0.72)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.SANS_SERIF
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
      contentDescription = "Open WaveJam app"
      setImageDrawable(OpenAppDrawable(Color.WHITE, dpf(20f)))
      setOnClickListener { openAppFromOverlay() }
    }

    val ppBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(72f), dp(48f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.WHITE, 24f)
      elevation = dpf(4f)
      contentDescription = "Pause or resume broadcast"
      setOnClickListener {
        WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_TOGGLE_PLAY)
      }
    }

    botRow.addView(statusCol)
    botRow.addView(oBtn)
    botRow.addView(ppBtn)

    card.addView(topRow)
    card.addView(slider)
    card.addView(botRow)

    container.addView(bubble)
    container.addView(card)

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
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      x = initialX
      y = initialY
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }

    card.setOnTouchListener(makeDragTouchListener(container, wm, lp, isBubble = false))
    bubble.setOnTouchListener(makeDragTouchListener(container, wm, lp, isBubble = true) {
      switchCollapsedState(nextCollapsed = false, animate = true)
    })

    try {
      wm.addView(container, lp)
      rootContainer = container
      bubbleView = bubble
      expandedCard = card
      params = lp
      attachedFlag = true

      bubbleArtView = bArt
      bubbleWaveView = bWave
      bubbleCountView = bCount
      openArtView = oArt
      titleView = titleTv
      subtitleView = subTv
      listeningDotView = dotView
      listeningTextView = listTv
      codecView = cdTv
      volSlider = slider
      playPauseBtn = ppBtn

      switchCollapsedState(collapsed, animate = false)
    } catch (_: Exception) {
    }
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
      lp.y = savedBubbleY.coerceIn(minY, (screenH - dp(50f) - dp(16f)).coerceAtLeast(minY))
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
      lp.y = savedBubbleY.coerceIn(minY, (screenH - dp(196f) - dp(16f)).coerceAtLeast(minY))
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
            val viewH = if (targetView.height > 0) targetView.height else dp(186f)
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

  private fun applyState(s: OverlayState) {
    curVolPct = s.volumePct
    if (s.volumePct > 0) prevVolPct = s.volumePct

    val hasActiveOutput = s.isPlaying && s.volumePct > 0
    val songArt = s.artwork
    val activeBmp = if (hasActiveOutput && songArt != null && !songArt.isRecycled) songArt else appLogoBitmap
    val openBmp = if (songArt != null && !songArt.isRecycled) songArt else appLogoBitmap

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

    titleView?.text = s.title
    subtitleView?.text = if (s.isPlaying) s.subtitle else "Paused • ${s.subtitle}"
    listeningDotView?.background = pillDrawable(
      Color.parseColor(if (hasActiveOutput) "#B9F24A" else "#9CA3AF"),
      9f,
    )
    listeningTextView?.text = "${s.participantCount} listening"
    codecView?.text = s.codecLabel

    volSlider?.setValue(s.volumePct)
    playPauseBtn?.setImageDrawable(PlayPauseDrawable(Color.parseColor("#171922"), s.isPlaying, dpf(24f)))
  }

  private fun detachInternal() {
    val rv = rootContainer ?: return
    attachedFlag = false
    lastAppliedArtBmp = null
    lastAppliedOpenArtBmp = null
    rootContainer = null
    bubbleView = null
    expandedCard = null
    params = null
    bubbleArtView = null
    bubbleWaveView = null
    bubbleCountView = null
    openArtView = null
    titleView = null
    subtitleView = null
    listeningDotView = null
    listeningTextView = null
    codecView = null
    volSlider = null
    playPauseBtn = null
    try {
      windowMgr?.removeView(rv)
    } catch (_: Exception) {
    }
  }

  /**
   * 4 lime-green (`#B9F24A`) animated equalizer bars (`9, 16, 12, 7dp`) matching `smoked-glass.html`.
   */
  private inner class HostWaveBarsView(ctx: Context) : View(ctx) {
    private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.FILL
      color = Color.parseColor("#B9F24A")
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
        barPaint.color = Color.parseColor("#B9F24A")
        barPaint.alpha = 140
        invalidate()
      } else {
        barPaint.color = Color.parseColor("#B9F24A")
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
      barPaint.color = Color.parseColor("#B9F24A")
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
      val barW = dpf(3f)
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
      color = Color.argb(42, 255, 255, 255) // rgba(255,255,255,0.16) over smoked panel
      style = Paint.Style.FILL
    }
    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.argb(30, 255, 255, 255)
      style = Paint.Style.STROKE
      strokeWidth = dpf(1f)
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.argb(240, 255, 255, 255) // rgba(255,255,255,0.94)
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
      val fillW = w * ratio
      if (fillW > 1f) {
        val save = canvas.save()
        clipPath.reset()
        clipPath.addRoundRect(rect, r, r, Path.Direction.CW)
        canvas.clipPath(clipPath)
        val innerR = dpf(6f)
        fillRect.set(0f, 0f, fillW.coerceAtMost(w), h)
        canvas.drawRoundRect(fillRect, innerR, innerR, fillPaint)
        canvas.restoreToCount(save)
      }

      canvas.drawRoundRect(rect, r, r, borderPaint)

      // Left speaker button (`data-flip="9"`, dynamic wave arcs matching smoked-glass.html)
      val iconSz = dpf(20f).roundToInt()
      val iconLeft = dpf(13f).roundToInt()
      val iconTop = ((h - iconSz) / 2f).roundToInt()
      val spkColor = if (ratio > 0.09f) darkInk else Color.WHITE
      val spkLevel = when {
        valPct <= 0 -> 0
        ratio < 0.40f -> 1
        else -> 2
      }
      spkDrawable.setStyle(spkColor, spkLevel)
      spkDrawable.setBounds(iconLeft, iconTop, iconLeft + iconSz, iconTop + iconSz)
      spkDrawable.draw(canvas)

      // Right volume percentage (`data-flip="93"`)
      val pctLabel = "${valPct}%"
      pctPaint.color = if (ratio > 0.93f) darkInk else Color.WHITE
      val textY = h / 2f - (pctPaint.descent() + pctPaint.ascent()) / 2f
      canvas.drawText(pctLabel, w - dpf(14f), textY, pctPaint)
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
      val saveCount = canvas.save()
      canvas.translate(bounds.left.toFloat(), bounds.top.toFloat())
      val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sizePx) / 24f
      drawSvg(canvas, s)
      canvas.restoreToCount(saveCount)
    }

    protected abstract fun drawSvg(canvas: Canvas, s: Float)
  }

  private class MinimizeDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.11f
      strokeCap = Paint.Cap.ROUND
    }

    override fun drawSvg(canvas: Canvas, s: Float) {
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

    override fun drawSvg(canvas: Canvas, s: Float) {
      val path = Path().apply {
        moveTo(14f * s, 5f * s); lineTo(19f * s, 5f * s); lineTo(19f * s, 10f * s)
        moveTo(19f * s, 5f * s); lineTo(11f * s, 13f * s)
        moveTo(18f * s, 14f * s); lineTo(18f * s, 17f * s)
        quadTo(18f * s, 19f * s, 16f * s, 19f * s)
        lineTo(7f * s, 19f * s)
        quadTo(5f * s, 19f * s, 5f * s, 17f * s)
        lineTo(5f * s, 7f * s)
        quadTo(5f * s, 5f * s, 7f * s, 5f * s)
        lineTo(10f * s, 5f * s)
      }
      canvas.drawPath(path, p)
    }
  }

  private class CloseDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.11f
      strokeCap = Paint.Cap.ROUND
    }

    override fun drawSvg(canvas: Canvas, s: Float) {
      canvas.drawLine(7f * s, 7f * s, 17f * s, 17f * s, p)
      canvas.drawLine(17f * s, 7f * s, 7f * s, 17f * s, p)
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
      strokeWidth = sz * 0.085f
      strokeCap = Paint.Cap.ROUND
    }

    override fun drawSvg(canvas: Canvas, s: Float) {
      canvas.drawCircle(9f * s, 8f * s, 4f * s, p)
      val body1 = Path().apply {
        moveTo(1.5f * s, 19f * s)
        quadTo(1.5f * s, 13.5f * s, 9f * s, 13.5f * s)
        quadTo(16.5f * s, 13.5f * s, 16.5f * s, 19f * s)
        close()
      }
      canvas.drawPath(body1, p)
      canvas.drawArc(RectF(13f * s, 4.5f * s, 19f * s, 11.5f * s), -85f, 170f, false, strokeP)
      val body2 = Path().apply {
        moveTo(18.5f * s, 19f * s)
        lineTo(22.5f * s, 19f * s)
        quadTo(22.3f * s, 14.3f * s, 17.5f * s, 13.7f * s)
        close()
      }
      canvas.drawPath(body2, p)
    }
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

  private class PlayPauseDrawable(color: Int, private val playing: Boolean, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }

    override fun drawSvg(canvas: Canvas, s: Float) {
      if (playing) {
        val r1 = RectF(6.5f * s, 4.5f * s, 11f * s, 19.5f * s)
        val r2 = RectF(13f * s, 4.5f * s, 17.5f * s, 19.5f * s)
        canvas.drawRoundRect(r1, 1.5f * s, 1.5f * s, p)
        canvas.drawRoundRect(r2, 1.5f * s, 1.5f * s, p)
      } else {
        val tri = Path().apply {
          moveTo(8f * s, 5.3f * s)
          lineTo(19f * s, 12f * s)
          lineTo(8f * s, 18.7f * s)
          close()
        }
        canvas.drawPath(tri, p)
      }
    }
  }
}
