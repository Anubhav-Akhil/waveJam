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
 * Smoked-glass floating mini controller & corner-anchored mini pill for WaveJam Host:
 * - Minimized Pill: circular artwork (with centered warm-orange animated waveform bars) + participant badge
 * - Expandable Smoked Glass Card:
 *   Top row: [Squircle Art] [Track Title + Subtitle] [Minimize —] [Close ✕]
 *   Middle row: [Full-width frosted capsule volume bar 0..140% with inset speaker & %]
 *   Bottom row: [Green dot + N listening / Codec] [Frosted Open App pill] [White Play/Pause pill]
 * - Preserves dragged side/corner position across minimize/expand and close/reopen cycles.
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

  // Minimized pill views
  private var bubbleArtView: ImageView? = null
  private var bubbleWaveView: HostWaveBarsView? = null
  private var bubbleCountView: TextView? = null

  // Expanded smoked glass card views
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
  private var cachedTintArtBmp: Bitmap? = null
  private var cachedCardTintColor: Int = Color.parseColor("#332E3A")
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

  private fun smokedCardDrawable(topLeftTint: Int): GradientDrawable {
    val midSlate = Color.parseColor("#EC222634")
    val deepSlate = Color.parseColor("#EE171A24")
    return GradientDrawable(
      GradientDrawable.Orientation.TL_BR,
      intArrayOf(topLeftTint, midSlate, deepSlate),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(24f)
      setStroke(dp(1f).coerceAtLeast(1), Color.parseColor("#33FFFFFF"))
    }
  }

  private fun smokedBubbleDrawable(): GradientDrawable {
    return GradientDrawable(
      GradientDrawable.Orientation.LEFT_RIGHT,
      intArrayOf(Color.parseColor("#E8292D3A"), Color.parseColor("#EC191C26")),
    ).apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dpf(999f)
      setStroke(dp(1f).coerceAtLeast(1), Color.parseColor("#36FFFFFF"))
    }
  }

  private fun resolveSmokedTint(art: Bitmap?): Int {
    if (art == null || art.isRecycled) return Color.parseColor("#EA322F3B")
    if (art === cachedTintArtBmp) return cachedCardTintColor
    return try {
      val sample = Bitmap.createScaledBitmap(art, 4, 4, true)
      var rSum = 0L
      var gSum = 0L
      var bSum = 0L
      for (y in 0 until 4) {
        for (x in 0 until 4) {
          val px = sample.getPixel(x, y)
          rSum += Color.red(px)
          gSum += Color.green(px)
          bSum += Color.blue(px)
        }
      }
      if (sample !== art) sample.recycle()
      val baseR = (rSum / 16L).toInt()
      val baseG = (gSum / 16L).toInt()
      val baseB = (bSum / 16L).toInt()
      // Mix subtly (~34%) into dark smoked slate (#222634) so text contrast remains bright and legible
      val outR = (0x22 * 0.66f + baseR * 0.34f).roundToInt().coerceIn(22, 92)
      val outG = (0x26 * 0.66f + baseG * 0.34f).roundToInt().coerceIn(24, 92)
      val outB = (0x34 * 0.66f + baseB * 0.34f).roundToInt().coerceIn(30, 108)
      val tinted = Color.argb(0xEA, outR, outG, outB)
      cachedTintArtBmp = art
      cachedCardTintColor = tinted
      tinted
    } catch (_: Exception) {
      Color.parseColor("#EA322F3B")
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
    return min(dp(306f), screenW - dp(24f))
  }

  private fun estBubbleWidthPx(): Int {
    val w = bubbleView?.width ?: 0
    return if (w > dp(52f)) w else dp(86f)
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

    // 1. Smoked Glass Minimized Pill: [Circle Art + Centered Orange Waveform] [👥 : N]
    val bubble = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = smokedBubbleDrawable()
      setPadding(dp(5f), dp(4.5f), dp(10f), dp(4.5f))
      elevation = dpf(12f)
      isClickable = true
      visibility = View.GONE
    }

    val artBadge = FrameLayout(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(27f), dp(27f)).apply { rightMargin = dp(7f) }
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
      setBackgroundColor(Color.parseColor("#5C000000"))
    }

    val bWave = HostWaveBarsView(appContext).apply {
      layoutParams = FrameLayout.LayoutParams(dp(15f), dp(13f), Gravity.CENTER)
    }

    artBadge.addView(bArt)
    artBadge.addView(bScrim)
    artBadge.addView(bWave)

    val bPeople = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(12.5f), dp(12.5f)).apply { rightMargin = dp(3.5f) }
      scaleType = ImageView.ScaleType.FIT_CENTER
      setImageDrawable(PeopleDrawable(Color.parseColor("#F4F4F5"), dpf(12.5f)))
    }

    val bCount = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      text = ": 1"
    }

    bubble.addView(artBadge)
    bubble.addView(bPeople)
    bubble.addView(bCount)

    // 2. Expandable Smoked Glass Card matching "1. Smoked glass" screenshot
    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = smokedCardDrawable(resolveSmokedTint(lastState.artwork))
      setPadding(dp(16f), dp(13f), dp(16f), dp(14f))
      elevation = dpf(16f)
      layoutParams = FrameLayout.LayoutParams(winWidth, FrameLayout.LayoutParams.WRAP_CONTENT)
    }

    // Top Row: [Squircle Art] [Title + Subtitle] [Minimize —] [Close ✕]
    val topRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    val oArt = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(48f), dp(48f)).apply { rightMargin = dp(12f) }
      scaleType = ImageView.ScaleType.CENTER_CROP
      background = pillDrawable(Color.parseColor("#242834"), 12f)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, view.width, view.height, dpf(12f))
        }
      }
      clipToOutline = true
      setImageBitmap(appLogoBitmap)
    }

    val centerCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        rightMargin = dp(8f)
      }
    }

    val titleTv = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "WaveJam Live"
    }

    val subTv = TextView(appContext).apply {
      setTextColor(Color.parseColor("#C6CBD8"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(1.5f)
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
      }
    }

    val mBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(26f)).apply { rightMargin = dp(4f) }
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Minimize floating window"
      setImageDrawable(MinimizeDrawable(Color.parseColor("#DCE0EC"), dpf(14f)))
      setOnClickListener {
        switchCollapsedState(nextCollapsed = true, animate = true)
      }
    }

    val cBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(26f))
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Close floating window"
      setImageDrawable(CloseDrawable(Color.parseColor("#DCE0EC"), dpf(13.5f)))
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

    // Middle Row: Frosted Capsule Volume Slider (0..140%) with inset Speaker + % Readout
    val slider = SmokedVolumeBar(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(40f)).apply {
        topMargin = dp(13f)
        bottomMargin = dp(13f)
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

    // Bottom Row: [Green dot + N listening / Codec]   [Frosted Open App]  [White Play/Pause]
    val botRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    val statusCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        rightMargin = dp(8f)
      }
    }

    val listRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }

    val dotView = View(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(7f), dp(7f)).apply { rightMargin = dp(6f) }
      background = pillDrawable(Color.parseColor("#9CF43C"), 3.5f)
    }

    val listTv = TextView(appContext).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      maxLines = 1
      text = "1 listening"
    }

    listRow.addView(dotView)
    listRow.addView(listTv)

    val cdTv = TextView(appContext).apply {
      setTextColor(Color.parseColor("#A5AAB8"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      typeface = Typeface.SANS_SERIF
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(2f)
      }
      text = "ADPCM, 398K"
    }

    statusCol.addView(listRow)
    statusCol.addView(cdTv)

    val oBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(44f), dp(38f)).apply { rightMargin = dp(8f) }
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.parseColor("#28FFFFFF"), 18f, Color.parseColor("#32FFFFFF"), 1f)
      contentDescription = "Open WaveJam app"
      setImageDrawable(OpenAppDrawable(Color.WHITE, dpf(16f)))
      setOnClickListener { openAppFromOverlay() }
    }

    val ppBtn = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(54f), dp(38f))
      scaleType = ImageView.ScaleType.CENTER
      background = pillDrawable(Color.WHITE, 19f)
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
      lp.y = savedBubbleY.coerceIn(minY, (screenH - dp(44f) - dp(16f)).coerceAtLeast(minY))
      card.visibility = View.GONE
      card.scaleX = 1f
      card.scaleY = 1f
      card.alpha = 1f
      bubble.visibility = View.VISIBLE
      if (animate) {
        bubble.scaleX = 1.15f
        bubble.scaleY = 1.15f
        bubble.alpha = 0.8f
        bubble.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(180L)
          .setInterpolator(DecelerateInterpolator(1.5f))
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
      lp.y = savedBubbleY.coerceIn(minY, (screenH - dp(170f) - dp(16f)).coerceAtLeast(minY))
      bubble.visibility = View.GONE
      bubble.scaleX = 1f
      bubble.scaleY = 1f
      bubble.alpha = 1f
      card.visibility = View.VISIBLE
      if (animate) {
        card.scaleX = 0.84f
        card.scaleY = 0.84f
        card.alpha = 0.78f
        card.animate()
          .scaleX(1f)
          .scaleY(1f)
          .alpha(1f)
          .setDuration(200L)
          .setInterpolator(OvershootInterpolator(0.8f))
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
            val viewH = if (targetView.height > 0) targetView.height else dp(155f)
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
    if (openBmp != null && !openBmp.isRecycled) {
      openArtView?.setImageBitmap(openBmp)
    }

    expandedCard?.background = smokedCardDrawable(resolveSmokedTint(songArt))
    bubbleWaveView?.setActiveState(hasActiveOutput)
    bubbleCountView?.text = ": ${s.participantCount}"

    titleView?.text = s.title
    subtitleView?.text = if (s.isPlaying) s.subtitle else "Paused • ${s.subtitle}"
    listeningDotView?.background = pillDrawable(
      Color.parseColor(if (hasActiveOutput) "#9CF43C" else "#9CA3AF"),
      3.5f,
    )
    listeningTextView?.text = "${s.participantCount} listening"
    codecView?.text = s.codecLabel

    volSlider?.setValue(s.volumePct)
    playPauseBtn?.setImageDrawable(PlayPauseDrawable(Color.parseColor("#121318"), s.isPlaying, dpf(17f)))
  }

  private fun detachInternal() {
    val rv = rootContainer ?: return
    attachedFlag = false
    lastAppliedArtBmp = null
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

  private inner class HostWaveBarsView(ctx: Context) : View(ctx) {
    private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.FILL
      color = Color.parseColor("#FF9F38")
    }
    private val rect = RectF()
    private val current = floatArrayOf(0.45f, 0.90f, 0.62f, 0.82f)
    private var playing: Boolean = false

    fun setActiveState(active: Boolean) {
      val wasPlaying = playing
      playing = active
      if (!active) {
        for (i in 0 until 4) current[i] = 0.24f
        barPaint.color = Color.parseColor("#A1A1AA")
        invalidate()
      } else {
        barPaint.color = Color.parseColor("#FF9F38")
        if (!wasPlaying) {
          current[0] = 0.45f; current[1] = 0.92f; current[2] = 0.64f; current[3] = 0.80f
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
        val base = raw.coerceIn(0.24f, 1f)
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
      val barW = ((w - gap * (count - 1)) / count).coerceAtLeast(dpf(1.8f))
      val maxH = h * 0.90f
      val minH = dpf(2.8f)
      val cy = h / 2f

      for (i in 0 until count) {
        val amp = if (playing) current[i].coerceIn(0.24f, 1f) else 0.24f
        val bh = (minH + (maxH - minH) * amp).coerceAtMost(maxH)
        val x = i * (barW + gap)
        rect.set(x, cy - bh / 2f, x + barW, cy + bh / 2f)
        canvas.drawRoundRect(rect, barW / 2f, barW / 2f, barPaint)
      }
    }
  }

  /**
   * Smoked-glass full-width volume pill (0% - 140%) with solid white progress fill,
   * inset left speaker icon, and inset right numeric % matching the Smoked Glass design.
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
      color = Color.parseColor("#5C10131C")
      style = Paint.Style.FILL
    }
    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#24FFFFFF")
      style = Paint.Style.STROKE
      strokeWidth = dpf(1f)
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.FILL
    }
    private val pctPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 12.5f, resources.displayMetrics)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      textAlign = Paint.Align.RIGHT
    }
    private val rect = RectF()
    private val fillRect = RectF()
    private val clipPath = Path()
    private val darkSpeaker = SpeakerDrawable(Color.parseColor("#14151A"), 1, dpf(16f))
    private val lightSpeaker = SpeakerDrawable(Color.WHITE, 1, dpf(16f))
    private val darkMute = SpeakerDrawable(Color.parseColor("#14151A"), 0, dpf(16f))
    private val lightMute = SpeakerDrawable(Color.WHITE, 0, dpf(16f))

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
          if (event.x > dp(38f)) {
            updateFromX(event.x, finalRelease = false)
          }
          return true
        }
        MotionEvent.ACTION_MOVE -> {
          if (abs(event.x - downX) > dp(6f)) {
            movedOnTouch = true
          }
          if (movedOnTouch || downX > dp(38f)) {
            updateFromX(event.x, finalRelease = false)
          }
          return true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          if (!movedOnTouch && downX <= dp(38f)) {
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
      val r = dpf(14f)

      rect.set(0f, 0f, w, h)
      canvas.drawRoundRect(rect, r, r, trackPaint)

      val ratio = (valPct / 140f).coerceIn(0f, 1f)
      val fillW = w * ratio
      if (fillW > 1f) {
        val save = canvas.save()
        clipPath.reset()
        clipPath.addRoundRect(rect, r, r, Path.Direction.CW)
        canvas.clipPath(clipPath)
        val innerR = dpf(4f)
        fillRect.set(0f, 0f, fillW.coerceAtMost(w), h)
        canvas.drawRoundRect(fillRect, innerR, innerR, fillPaint)
        canvas.restoreToCount(save)
      }

      canvas.drawRoundRect(rect, r, r, borderPaint)

      // Inset speaker icon on left
      val iconSz = dpf(16f).roundToInt()
      val iconLeft = dpf(13f).roundToInt()
      val iconTop = ((h - iconSz) / 2f).roundToInt()
      val iconOverWhite = ratio >= 0.14f
      val spk = when {
        valPct <= 0 && iconOverWhite -> darkMute
        valPct <= 0 -> lightMute
        iconOverWhite -> darkSpeaker
        else -> lightSpeaker
      }
      spk.setBounds(iconLeft, iconTop, iconLeft + iconSz, iconTop + iconSz)
      spk.draw(canvas)

      // Inset percentage label on right
      val pctLabel = "${valPct}%"
      pctPaint.color = if (ratio >= 0.84f) Color.parseColor("#14151A") else Color.WHITE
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
      canvas.drawLine(5.5f * s, 12f * s, 18.5f * s, 12f * s, p)
    }
  }

  private class OpenAppDrawable(color: Int, private val sz: Float) : SvgDrawable(sz) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.STROKE
      strokeWidth = sz * 0.115f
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
      strokeWidth = sz * 0.13f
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
      strokeWidth = sz * 0.11f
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
        canvas.drawLine(15.5f * s, 9f * s, 20.8f * s, 15f * s, strokeP)
        canvas.drawLine(20.8f * s, 9f * s, 15.5f * s, 15f * s, strokeP)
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
