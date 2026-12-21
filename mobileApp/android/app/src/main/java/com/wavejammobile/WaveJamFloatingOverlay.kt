package com.wavejammobile

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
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
import android.view.WindowManager
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs

/**
 * System-wide draggable Floating Mini Controller Overlay shown over Spotify / YouTube Music /
 * other apps when Host is broadcasting and enabled Floating Mini Controller.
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
  private var rootView: LinearLayout? = null
  private var params: WindowManager.LayoutParams? = null
  private var bubbleView: LinearLayout? = null
  private var expandedView: LinearLayout? = null

  private var collapsed = false
  private var artView: ImageView? = null
  private var bubbleArtView: ImageView? = null
  private var titleView: TextView? = null
  private var subView: TextView? = null
  private var badgeView: TextView? = null
  private var bubbleCountView: TextView? = null
  private var primaryBtn: TextView? = null
  private var prevBtn: TextView? = null
  private var nextBtn: TextView? = null
  private var stopBtn: TextView? = null

  private val defaultLogo: Bitmap? by lazy {
    try {
      BitmapFactory.decodeResource(appContext.resources, R.mipmap.ic_launcher)
    } catch (_: Exception) {
      null
    }
  }

  private val touchSlopPx: Int by lazy {
    val sysSlop = try { ViewConfiguration.get(appContext).scaledTouchSlop } catch (_: Exception) { 24 }
    maxOf(sysSlop, dp(10f))
  }

  private fun dp(v: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, appContext.resources.displayMetrics).toInt()

  private fun pillBg(fillHex: Int, radiusDp: Float, strokeHex: Int? = null, strokeDp: Float = 1f): GradientDrawable {
    return GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dp(radiusDp).toFloat()
      setColor(fillHex)
      if (strokeHex != null) {
        setStroke(dp(strokeDp), strokeHex)
      }
    }
  }

  fun showOrUpdate(
    title: String,
    subtitle: String,
    sourceType: String,
    isPlayingOrUnmuted: Boolean,
    listenerCount: Int,
    artwork: Bitmap?,
  ) {
    if (!canDrawOverlays(appContext)) {
      hide()
      return
    }
    mainHandler.post {
      if (!canDrawOverlays(appContext)) return@post
      ensureAttached()
      applyContent(title, subtitle, sourceType, isPlayingOrUnmuted, listenerCount, artwork)
    }
  }

  fun hide() {
    mainHandler.post {
      detachInternal()
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun ensureAttached() {
    if (rootView != null) return
    val wm = appContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
    windowMgr = wm

    val container = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
    }

    // 1. Compact Bubble Mode
    val bubble = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = pillBg(Color.parseColor("#EE171717"), 28f, Color.parseColor("#66C8F33C"), 1.5f)
      setPadding(dp(10f), dp(7f), dp(12f), dp(7f))
      visibility = View.GONE
    }
    val bIcon = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(24f), dp(24f)).apply { rightMargin = dp(6f) }
      scaleType = ImageView.ScaleType.CENTER_CROP
      setImageBitmap(defaultLogo)
    }
    val bText = TextView(appContext).apply {
      setTextColor(Color.parseColor("#C8F33C"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.DEFAULT_BOLD
      text = "● 0"
    }
    bubble.addView(bIcon)
    bubble.addView(bText)

    // 2. Expanded Floating Controller Card
    val card = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      background = pillBg(Color.parseColor("#F5171717"), 22f, Color.parseColor("#2AFFFFFF"), 1.2f)
      setPadding(dp(12f), dp(10f), dp(12f), dp(10f))
      layoutParams = LinearLayout.LayoutParams(dp(256f), LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    // Top row: badge + collapse + close
    val topRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    val badge = TextView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
      setTextColor(Color.parseColor("#C8F33C"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      typeface = Typeface.MONOSPACE
      text = "● LIVE • 0"
    }
    val minBtn = TextView(appContext).apply {
      setTextColor(Color.parseColor("#B8B8C0"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
      background = pillBg(Color.parseColor("#26FFFFFF"), 12f)
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(24f)).apply { rightMargin = dp(6f) }
      text = "−"
      setOnClickListener {
        collapsed = true
        syncModeVisibility()
      }
    }
    val closeBtn = TextView(appContext).apply {
      setTextColor(Color.parseColor("#B8B8C0"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
      background = pillBg(Color.parseColor("#26FFFFFF"), 12f)
      layoutParams = LinearLayout.LayoutParams(dp(26f), dp(24f))
      text = "✕"
      setOnClickListener {
        WaveJamCoordinator.shared?.dismissOverlayForBackground()
        hide()
      }
    }
    topRow.addView(badge)
    topRow.addView(minBtn)
    topRow.addView(closeBtn)

    // Media row: Album art + Song/Artist
    val mediaRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(8f)
        bottomMargin = dp(10f)
      }
    }
    val art = ImageView(appContext).apply {
      layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f)).apply { rightMargin = dp(10f) }
      scaleType = ImageView.ScaleType.CENTER_CROP
      background = pillBg(Color.parseColor("#2A2A2E"), 10f)
      clipToOutline = true
      setImageBitmap(defaultLogo)
    }
    val textCol = LinearLayout(appContext).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    val titleTv = TextView(appContext).apply {
      setTextColor(Color.parseColor("#F5F5F7"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      typeface = Typeface.DEFAULT_BOLD
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "waveJam"
    }
    val subTv = TextView(appContext).apply {
      setTextColor(Color.parseColor("#9E9EA8"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      text = "Broadcasting"
    }
    textCol.addView(titleTv)
    textCol.addView(subTv)
    mediaRow.addView(art)
    mediaRow.addView(textCol)

    // Action controls row
    val ctrlRow = LinearLayout(appContext).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    fun makeCtrlBtn(label: String, bgHex: Int, textHex: Int, weight: Float = 1f): TextView {
      return TextView(appContext).apply {
        text = label
        setTextColor(textHex)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        background = pillBg(bgHex, 999f)
        setPadding(dp(8f), dp(7f), dp(8f), dp(7f))
        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, weight).apply {
          rightMargin = dp(6f)
        }
      }
    }

    val pBtn = makeCtrlBtn("⏮", Color.parseColor("#2A2A2E"), Color.parseColor("#F2F2F2"), 0.8f).apply {
      setOnClickListener { WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_PREV) }
    }
    val mainBtn = makeCtrlBtn("Mute", Color.parseColor("#C8F33C"), Color.parseColor("#18181A"), 1.25f).apply {
      setOnClickListener { WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_TOGGLE_PLAY) }
    }
    val nBtn = makeCtrlBtn("⏭", Color.parseColor("#2A2A2E"), Color.parseColor("#F2F2F2"), 0.8f).apply {
      setOnClickListener { WaveJamCoordinator.shared?.handleLockScreenAction(WaveJamCaptureService.ACTION_NEXT) }
    }
    val sBtn = makeCtrlBtn("Stop", Color.parseColor("#FF6B5B"), Color.WHITE, 1f).apply {
      setOnClickListener { WaveJamCoordinator.shared?.stopCaptureService(keepRoomAlive = true) }
    }
    val openBtn = TextView(appContext).apply {
      text = "App ↗"
      setTextColor(Color.parseColor("#F2F2F2"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
      background = pillBg(Color.parseColor("#2A2A2E"), 999f)
      setPadding(dp(10f), dp(7f), dp(10f), dp(7f))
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

    ctrlRow.addView(pBtn)
    ctrlRow.addView(mainBtn)
    ctrlRow.addView(nBtn)
    ctrlRow.addView(sBtn)
    ctrlRow.addView(openBtn)

    card.addView(topRow)
    card.addView(mediaRow)
    card.addView(ctrlRow)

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
      gravity = Gravity.TOP or Gravity.END
      x = dp(12f)
      y = dp(92f)
    }

    attachDragHandler(container, wm, lp)
    bubble.isClickable = true
    bubble.setOnTouchListener(makeDragTouchListener(container, wm, lp) {
      collapsed = false
      syncModeVisibility()
      try {
        wm.updateViewLayout(container, lp)
      } catch (_: Exception) {
      }
    })

    try {
      wm.addView(container, lp)
      rootView = container
      params = lp
      bubbleView = bubble
      expandedView = card
      artView = art
      bubbleArtView = bIcon
      titleView = titleTv
      subView = subTv
      badgeView = badge
      bubbleCountView = bText
      primaryBtn = mainBtn
      prevBtn = pBtn
      nextBtn = nBtn
      stopBtn = sBtn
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
          val dx = (touchX - ev.rawX).toInt()
          val dy = (ev.rawY - touchY).toInt()
          if (abs(dx) > touchSlopPx || abs(dy) > touchSlopPx) moved = true
          if (moved) {
            lp.x = (initX + dx).coerceAtLeast(0)
            lp.y = (initY + dy).coerceAtLeast(dp(28f))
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

  @SuppressLint("ClickableViewAccessibility")
  private fun attachDragHandler(
    targetView: LinearLayout,
    wm: WindowManager,
    lp: WindowManager.LayoutParams,
  ) {
    targetView.setOnTouchListener(makeDragTouchListener(targetView, wm, lp))
  }

  private fun syncModeVisibility() {
    bubbleView?.visibility = if (collapsed) View.VISIBLE else View.GONE
    expandedView?.visibility = if (collapsed) View.GONE else View.VISIBLE
    val rv = rootView
    val lp = params
    if (rv != null && lp != null) {
      try {
        windowMgr?.updateViewLayout(rv, lp)
      } catch (_: Exception) {
      }
    }
  }

  private fun applyContent(
    title: String,
    subtitle: String,
    sourceType: String,
    isPlayingOrUnmuted: Boolean,
    listenerCount: Int,
    artwork: Bitmap?,
  ) {
    val isFile = sourceType == "file"
    titleView?.text = title.ifBlank { "waveJam Live" }
    subView?.text = subtitle.ifBlank { if (isPlayingOrUnmuted) "Broadcasting" else "Muted" }
    badgeView?.text = "${if (isPlayingOrUnmuted) "● LIVE" else "❚❚ MUTED"} • $listenerCount"
    badgeView?.setTextColor(Color.parseColor(if (isPlayingOrUnmuted) "#C8F33C" else "#FFB84D"))
    bubbleCountView?.text = "${if (isPlayingOrUnmuted) "●" else "❚❚"} $listenerCount"
    bubbleCountView?.setTextColor(Color.parseColor(if (isPlayingOrUnmuted) "#C8F33C" else "#FFB84D"))

    val bmp = if (artwork != null && !artwork.isRecycled) artwork else defaultLogo
    if (bmp != null && !bmp.isRecycled) {
      artView?.setImageBitmap(bmp)
      bubbleArtView?.setImageBitmap(bmp)
    }

    prevBtn?.visibility = if (isFile) View.VISIBLE else View.GONE
    nextBtn?.visibility = if (isFile) View.VISIBLE else View.GONE
    stopBtn?.visibility = if (isFile) View.GONE else View.VISIBLE

    primaryBtn?.text = when {
      isFile && isPlayingOrUnmuted -> "Pause"
      isFile -> "Play"
      isPlayingOrUnmuted -> "Mute"
      else -> "Unmute"
    }
    primaryBtn?.background = pillBg(
      Color.parseColor(if (isPlayingOrUnmuted) "#C8F33C" else "#FFB84D"),
      999f,
    )
    syncModeVisibility()
  }

  private fun detachInternal() {
    val rv = rootView ?: return
    rootView = null
    bubbleView = null
    expandedView = null
    params = null
    try {
      windowMgr?.removeView(rv)
    } catch (_: Exception) {
    }
  }
}
