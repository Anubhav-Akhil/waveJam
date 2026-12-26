package com.wavejammobile

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.SweepGradient
import android.graphics.drawable.Drawable
import android.view.MotionEvent
import android.view.View
import android.view.animation.DecelerateInterpolator
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

internal data class WjCoverTheme(
  val topColor: Int,
  val bottomColor: Int,
  val pillDark: Int,
  val accentColor: Int,
  val inkColor: Int,
  val subInkColor: Int,
)

internal object WjCoverPalette {
  val DEFAULT_COVER_THEME = WjCoverTheme(
    topColor = Color.parseColor("#7A2614"),
    bottomColor = Color.parseColor("#571A0E"),
    pillDark = Color.parseColor("#4E170C"),
    accentColor = Color.parseColor("#FFC24D"),
    inkColor = Color.parseColor("#FFEFE0"),
    subInkColor = Color.parseColor("#EFC3A8"),
  )

  fun fromBitmap(bmp: Bitmap?): WjCoverTheme {
    if (bmp == null || bmp.isRecycled || bmp.width <= 0 || bmp.height <= 0) {
      return DEFAULT_COVER_THEME
    }
    return try {
      val scaled = Bitmap.createScaledBitmap(bmp, 16, 16, true)
      val hsv = FloatArray(3)
      var weightedHueSin = 0.0
      var weightedHueCos = 0.0
      var sumWeight = 0.0
      var sumSat = 0.0
      var sumVal = 0.0
      var bestSat = 0f
      var bestHue = 0f

      for (y in 0 until 16) {
        for (x in 0 until 16) {
          val px = scaled.getPixel(x, y)
          if (Color.alpha(px) < 128) continue
          Color.colorToHSV(px, hsv)
          val s = hsv[1]
          val v = hsv[2]
          if (v < 0.12f || v > 0.96f || s < 0.16f) continue
          val w = (s * s * v).toDouble()
          val rad = hsv[0] * PI / 180.0
          weightedHueSin += sin(rad) * w
          weightedHueCos += cos(rad) * w
          sumWeight += w
          sumSat += s * w
          sumVal += v * w
          if (s > bestSat) {
            bestSat = s
            bestHue = hsv[0]
          }
        }
      }
      if (scaled !== bmp && !scaled.isRecycled) {
        scaled.recycle()
      }
      if (sumWeight <= 0.05 || bestSat < 0.22f) {
        return DEFAULT_COVER_THEME
      }
      var avgHue = (atan2(weightedHueSin, weightedHueCos) * 180.0 / PI).toFloat()
      if (avgHue < 0f) avgHue += 360f
      if (avgHue.isNaN()) avgHue = bestHue
      val sat = (sumSat / sumWeight).toFloat().coerceIn(0.42f, 0.88f)
      val top = Color.HSVToColor(floatArrayOf(avgHue, sat, 0.48f))
      val bot = Color.HSVToColor(floatArrayOf(avgHue, (sat * 1.05f).coerceAtMost(0.92f), 0.31f))
      val pill = Color.HSVToColor(floatArrayOf(avgHue, (sat * 1.08f).coerceAtMost(0.95f), 0.23f))
      val accentHue = (avgHue + 32f) % 360f
      val accent = Color.HSVToColor(floatArrayOf(accentHue, 0.72f, 0.98f))
      val ink = Color.HSVToColor(floatArrayOf(avgHue, 0.12f, 0.99f))
      val sub = Color.HSVToColor(floatArrayOf(avgHue, 0.32f, 0.92f))
      WjCoverTheme(top, bot, pill, accent, ink, sub)
    } catch (_: Exception) {
      DEFAULT_COVER_THEME
    }
  }
}

internal abstract class WjBaseVectorDrawable(private val sizePx: Float) : Drawable() {
  override fun getIntrinsicWidth(): Int = sizePx.roundToInt()
  override fun getIntrinsicHeight(): Int = sizePx.roundToInt()
  override fun setAlpha(alpha: Int) {}
  override fun setColorFilter(cf: android.graphics.ColorFilter?) {}
  @Deprecated("Deprecated in Java")
  override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}

internal class WjSpeakerMutedDrawable(color: Int, private val sz: Float) : WjBaseVectorDrawable(sz) {
  private val fillP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.color = color
    style = Paint.Style.FILL
  }
  private val strokeP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.color = color
    style = Paint.Style.STROKE
    strokeWidth = sz * 0.105f
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val path = Path()

  override fun draw(canvas: Canvas) {
    val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
    path.reset()
    path.moveTo(3.5f * s, 9.2f * s)
    path.lineTo(7f * s, 9.2f * s)
    path.lineTo(11.8f * s, 5.2f * s)
    path.lineTo(11.8f * s, 18.8f * s)
    path.lineTo(7f * s, 14.8f * s)
    path.lineTo(3.5f * s, 14.8f * s)
    path.close()
    canvas.drawPath(path, fillP)
    canvas.drawLine(15.5f * s, 9f * s, 21f * s, 15f * s, strokeP)
    canvas.drawLine(21f * s, 9f * s, 15.5f * s, 15f * s, strokeP)
  }
}

internal class WjSpeakerWaveDrawable(color: Int, private val level: Int, private val sz: Float) : WjBaseVectorDrawable(sz) {
  private val fillP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.color = color
    style = Paint.Style.FILL
  }
  private val strokeP = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.color = color
    style = Paint.Style.STROKE
    strokeWidth = sz * 0.095f
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val body = Path()

  override fun draw(canvas: Canvas) {
    val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
    body.reset()
    body.moveTo(3.5f * s, 9.2f * s)
    body.lineTo(7f * s, 9.2f * s)
    body.lineTo(11.8f * s, 5.2f * s)
    body.lineTo(11.8f * s, 18.8f * s)
    body.lineTo(7f * s, 14.8f * s)
    body.lineTo(3.5f * s, 14.8f * s)
    body.close()
    canvas.drawPath(body, fillP)
    if (level <= 0) {
      canvas.drawLine(15.5f * s, 9f * s, 21f * s, 15f * s, strokeP)
      canvas.drawLine(21f * s, 9f * s, 15.5f * s, 15f * s, strokeP)
    } else {
      canvas.drawArc(RectF(12.8f * s, 8.8f * s, 16.8f * s, 15.2f * s), -58f, 116f, false, strokeP)
      if (level >= 2) {
        canvas.drawArc(RectF(15f * s, 6.2f * s, 20.6f * s, 17.8f * s), -58f, 116f, false, strokeP)
      }
    }
  }
}

internal class WjPlayPauseDrawable(color: Int, private val playing: Boolean, private val sz: Float) : WjBaseVectorDrawable(sz) {
  private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.color = color
    style = Paint.Style.FILL
  }

  override fun draw(canvas: Canvas) {
    val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
    if (playing) {
      canvas.drawRoundRect(RectF(5.5f * s, 3.8f * s, 10.2f * s, 20.2f * s), 1.5f * s, 1.5f * s, p)
      canvas.drawRoundRect(RectF(13.8f * s, 3.8f * s, 18.5f * s, 20.2f * s), 1.5f * s, 1.5f * s, p)
    } else {
      val tri = Path().apply {
        moveTo(6.6f * s, 4.7f * s)
        lineTo(19.2f * s, 12f * s)
        lineTo(6.6f * s, 19.3f * s)
        close()
      }
      canvas.drawPath(tri, p)
    }
  }
}

internal class WjOpenAppDrawable(color: Int, private val sz: Float) : WjBaseVectorDrawable(sz) {
  private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.color = color
    style = Paint.Style.STROKE
    strokeWidth = sz * 0.115f
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val boxPath = Path()

  override fun draw(canvas: Canvas) {
    val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
    boxPath.reset()
    boxPath.moveTo(14f * s, 5f * s)
    boxPath.lineTo(19f * s, 5f * s)
    boxPath.lineTo(19f * s, 10f * s)
    canvas.drawPath(boxPath, p)
    canvas.drawLine(10.5f * s, 13.5f * s, 19f * s, 5f * s, p)
    val frame = Path().apply {
      moveTo(10f * s, 5f * s)
      lineTo(6.5f * s, 5f * s)
      quadTo(4.5f * s, 5f * s, 4.5f * s, 7f * s)
      lineTo(4.5f * s, 17.5f * s)
      quadTo(4.5f * s, 19.5f * s, 6.5f * s, 19.5f * s)
      lineTo(17f * s, 19.5f * s)
      quadTo(19f * s, 19.5f * s, 19f * s, 17.5f * s)
      lineTo(19f * s, 14f * s)
    }
    canvas.drawPath(frame, p)
  }
}

internal class WjMinimizeDrawable(color: Int, private val sz: Float) : WjBaseVectorDrawable(sz) {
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

internal class WjCloseDrawable(color: Int, private val sz: Float) : WjBaseVectorDrawable(sz) {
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

internal class WjPeopleDrawable(color: Int, private val sz: Float) : WjBaseVectorDrawable(sz) {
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
  override fun draw(canvas: Canvas) {
    val s = min(bounds.width(), bounds.height()).toFloat().coerceAtLeast(sz) / 24f
    canvas.drawCircle(8.5f * s, 8f * s, 4.1f * s, p)
    val b1 = Path().apply {
      moveTo(0.8f * s, 19.5f * s)
      quadTo(0.8f * s, 13.5f * s, 8.5f * s, 13.5f * s)
      quadTo(16.2f * s, 13.5f * s, 16.2f * s, 19.5f * s)
      close()
    }
    canvas.drawPath(b1, p)
    canvas.drawArc(RectF(13f * s, 4f * s, 19f * s, 12f * s), -85f, 170f, false, strokeP)
    val b2 = Path().apply {
      moveTo(18.2f * s, 19.5f * s)
      lineTo(23.2f * s, 19.5f * s)
      quadTo(22.5f * s, 14.5f * s, 17.5f * s, 13.6f * s)
      close()
    }
    canvas.drawPath(b2, p)
  }
}

/**
 * Interactive TE/Braun-style Rotary Volume Knob for Hardware Host Floating Player (`hardware.html`).
 */
internal class WjHardwareKnobView(ctx: Context, private val maxPct: Int = 140) : View(ctx) {
  private var valPct: Float = 100f
  private var isMutedState: Boolean = false
  private var dragging: Boolean = false
  private var lastAngleDeg: Float = 0f
  private var lastDispatchedAt: Long = 0L

  var onVolumeChange: ((Int, Boolean) -> Unit)? = null
  var onDragStateChanged: ((Boolean, Int) -> Unit)? = null

  private val density = ctx.resources.displayMetrics.density
  private val tickUnlitPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.parseColor("#8A8982")
    style = Paint.Style.FILL
  }
  private val tickLitPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.parseColor("#FFB547")
    style = Paint.Style.FILL
  }
  private val shadowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(66, 0, 0, 0)
    style = Paint.Style.FILL
  }
  private val rimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.parseColor("#E3E3DE")
    style = Paint.Style.FILL
  }
  private val capPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val ringStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(56, 255, 255, 255)
    style = Paint.Style.STROKE
    strokeWidth = 1.2f * density
  }
  private val notchPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.parseColor("#F0541E")
    style = Paint.Style.FILL
  }
  private val tmpRect = RectF()
  private var shaderR = -1f
  private var shaderCx = -1f
  private var shaderCy = -1f

  fun setVolumeState(pct: Int, muted: Boolean) {
    val clamped = pct.coerceIn(0, maxPct).toFloat()
    if (!dragging && (abs(clamped - valPct) >= 0.4f || muted != isMutedState)) {
      valPct = clamped
      isMutedState = muted
      invalidate()
    }
  }

  private fun pointerAngleDeg(ev: MotionEvent): Float {
    val cx = width / 2f
    val cy = height / 2f
    return (atan2((ev.y - cy).toDouble(), (ev.x - cx).toDouble()) * 180.0 / PI).toFloat()
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        dragging = true
        parent?.requestDisallowInterceptTouchEvent(true)
        lastAngleDeg = pointerAngleDeg(event)
        onDragStateChanged?.invoke(true, valPct.roundToInt())
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        val nowAngle = pointerAngleDeg(event)
        val turned = ((nowAngle - lastAngleDeg + 540f) % 360f) - 180f
        lastAngleDeg = nowAngle
        val next = (valPct + (turned / 270f) * maxPct.toFloat()).coerceIn(0f, maxPct.toFloat())
        valPct = next
        if (next > 0f) isMutedState = false
        invalidate()
        val nowMs = System.currentTimeMillis()
        if (nowMs - lastDispatchedAt >= 40L) {
          lastDispatchedAt = nowMs
          onVolumeChange?.invoke(next.roundToInt(), false)
        }
        return true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        dragging = false
        parent?.requestDisallowInterceptTouchEvent(false)
        val finalPct = valPct.roundToInt().coerceIn(0, maxPct)
        onDragStateChanged?.invoke(false, finalPct)
        onVolumeChange?.invoke(finalPct, true)
        return true
      }
    }
    return super.onTouchEvent(event)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat().coerceAtLeast(1f)
    val h = height.toFloat().coerceAtLeast(1f)
    val cx = w / 2f
    val cy = h / 2f
    val outerR = min(w, h) * 0.46f
    val ratio = if (isMutedState) 0f else (valPct / maxPct.toFloat()).coerceIn(0f, 1f)

    // 19 radial dial marks from -135 deg to +135 deg (relative to top 12-o'clock = -90 deg)
    val tickCount = 19
    for (i in 0 until tickCount) {
      val frac = i / (tickCount - 1f)
      val deg = -135f + frac * 270f
      val lit = frac <= ratio + 0.01f && ratio > 0f
      canvas.save()
      canvas.rotate(deg, cx, cy)
      val tw = 1.8f * density
      val th = if (i % 3 == 0) 6.5f * density else 4.2f * density
      tmpRect.set(cx - tw / 2f, cy - outerR, cx + tw / 2f, cy - outerR + th)
      canvas.drawRoundRect(tmpRect, tw / 2f, tw / 2f, if (lit) tickLitPaint else tickUnlitPaint)
      canvas.restore()
    }

    val capR = outerR * 0.72f
    if (shaderR != capR || shaderCx != cx || shaderCy != cy) {
      shaderR = capR
      shaderCx = cx
      shaderCy = cy
      capPaint.shader = SweepGradient(
        cx,
        cy,
        intArrayOf(
          Color.parseColor("#D8D8D2"),
          Color.parseColor("#ECECE7"),
          Color.parseColor("#B6B7B0"),
          Color.parseColor("#D8D8D2"),
        ),
        floatArrayOf(0f, 0.3f, 0.72f, 1f),
      )
    }

    canvas.drawCircle(cx, cy + 3f * density, capR * 1.03f, shadowPaint)
    canvas.drawCircle(cx, cy, capR * 1.02f, rimPaint)
    canvas.drawCircle(cx, cy, capR * 0.94f, capPaint)
    canvas.drawCircle(cx, cy, capR * 0.93f, ringStrokePaint)

    // Orange indicator notch rotated from -135 to +135 deg
    val knobDeg = -135f + ratio * 270f
    canvas.save()
    canvas.rotate(knobDeg, cx, cy)
    val nw = 4.2f * density
    val nh = capR * 0.42f
    tmpRect.set(cx - nw / 2f, cy - capR * 0.84f, cx + nw / 2f, cy - capR * 0.84f + nh)
    canvas.drawRoundRect(tmpRect, nw / 2f, nw / 2f, notchPaint)
    canvas.restore()
  }
}

/**
 * Compact 46dp metallic knob preview for Hardware Host minimized dial badge.
 */
internal class WjHardwareMiniKnobView(ctx: Context, private val maxPct: Int = 140) : View(ctx) {
  private var valPct: Float = 100f
  private var mutedFlag: Boolean = false
  private val density = ctx.resources.displayMetrics.density
  private val basePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val notchPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.parseColor("#F0541E")
    style = Paint.Style.FILL
  }
  private val rect = RectF()
  private var lastW = 0

  fun setVolumeState(pct: Int, muted: Boolean) {
    val c = pct.coerceIn(0, maxPct).toFloat()
    if (abs(c - valPct) >= 0.5f || muted != mutedFlag) {
      valPct = c
      mutedFlag = muted
      invalidate()
    }
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val s = min(width, height).toFloat().coerceAtLeast(1f)
    val cx = width / 2f
    val cy = height / 2f
    val r = s * 0.46f
    if (lastW != width) {
      lastW = width
      basePaint.shader = LinearGradient(0f, 0f, width.toFloat(), height.toFloat(),
        Color.parseColor("#F2F2EE"), Color.parseColor("#B6B7B0"), Shader.TileMode.CLAMP)
    }
    canvas.drawCircle(cx, cy, r, basePaint)
    val ratio = if (mutedFlag) 0f else (valPct / maxPct.toFloat()).coerceIn(0f, 1f)
    canvas.save()
    canvas.rotate(-135f + ratio * 270f, cx, cy)
    val nw = 3.2f * density
    rect.set(cx - nw / 2f, cy - r * 0.84f, cx + nw / 2f, cy - r * 0.36f)
    canvas.drawRoundRect(rect, nw / 2f, nw / 2f, notchPaint)
    canvas.restore()
  }
}

/**
 * Interactive Circular Progress/Volume Ring dial for the Receiver `Ring` overlay style (`ring.html`).
 */
internal class WjRingDialView(
  ctx: Context,
  private val maxPct: Int = 150,
  private val isMiniRing: Boolean = false,
) : View(ctx) {
  private var valPct: Float = 100f
  private var isMutedState: Boolean = false
  private var dragging: Boolean = false
  private var strokeExtraFrac: Float = 0f
  private var strokeAnim: ValueAnimator? = null
  private var lastAngleDeg: Float = 0f
  private var lastDispatchedAt: Long = 0L

  var onVolumeChange: ((Int, Boolean) -> Unit)? = null
  var onDragStateChanged: ((Boolean, Int) -> Unit)? = null

  private val density = ctx.resources.displayMetrics.density
  private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(88, 255, 255, 255)
    style = Paint.Style.STROKE
  }
  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.WHITE
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
  }
  private val arcRect = RectF()

  fun setVolumeState(pct: Int, muted: Boolean) {
    val c = pct.coerceIn(0, maxPct).toFloat()
    if (!dragging && (abs(c - valPct) >= 0.4f || muted != isMutedState)) {
      valPct = c
      isMutedState = muted
      invalidate()
    }
  }

  private fun animateStroke(expanded: Boolean) {
    strokeAnim?.cancel()
    strokeAnim = ValueAnimator.ofFloat(strokeExtraFrac, if (expanded) 1f else 0f).apply {
      duration = 160L
      interpolator = DecelerateInterpolator(1.4f)
      addUpdateListener {
        strokeExtraFrac = it.animatedValue as Float
        invalidate()
      }
      start()
    }
  }

  private fun pointerAngleDeg(ev: MotionEvent): Float {
    val cx = width / 2f
    val cy = height / 2f
    return (atan2((ev.y - cy).toDouble(), (ev.x - cx).toDouble()) * 180.0 / PI).toFloat()
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (isMiniRing) return false
    val cx = width / 2f
    val cy = height / 2f
    val dist = kotlin.math.hypot((event.x - cx).toDouble(), (event.y - cy).toDouble()).toFloat()
    val outerR = min(width, height) / 2f
    val innerR = outerR * 0.56f
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        if (dist < innerR) return false
        dragging = true
        parent?.requestDisallowInterceptTouchEvent(true)
        lastAngleDeg = pointerAngleDeg(event)
        animateStroke(true)
        onDragStateChanged?.invoke(true, valPct.roundToInt())
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        if (!dragging) return false
        val nowAngle = pointerAngleDeg(event)
        val turned = ((nowAngle - lastAngleDeg + 540f) % 360f) - 180f
        lastAngleDeg = nowAngle
        val next = (valPct + (turned / 360f) * maxPct.toFloat()).coerceIn(0f, maxPct.toFloat())
        valPct = next
        if (next > 0f) isMutedState = false
        invalidate()
        val nowMs = System.currentTimeMillis()
        if (nowMs - lastDispatchedAt >= 45L) {
          lastDispatchedAt = nowMs
          onVolumeChange?.invoke(next.roundToInt(), false)
        }
        return true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        if (!dragging) return false
        dragging = false
        parent?.requestDisallowInterceptTouchEvent(false)
        animateStroke(false)
        val finalPct = valPct.roundToInt().coerceIn(0, maxPct)
        onDragStateChanged?.invoke(false, finalPct)
        onVolumeChange?.invoke(finalPct, true)
        return true
      }
    }
    return false
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val strokeW = if (isMiniRing) {
      3.5f * density
    } else {
      (10.5f + 5.5f * strokeExtraFrac) * density
    }
    trackPaint.strokeWidth = strokeW
    fillPaint.strokeWidth = strokeW
    val pad = strokeW / 2f + 1.5f * density
    val w = width.toFloat().coerceAtLeast(pad * 2f + 2f)
    val h = height.toFloat().coerceAtLeast(pad * 2f + 2f)
    arcRect.set(pad, pad, w - pad, h - pad)
    canvas.drawOval(arcRect, trackPaint)
    val ratio = if (isMutedState) 0f else (valPct / maxPct.toFloat()).coerceIn(0f, 1f)
    if (ratio > 0.005f) {
      canvas.drawArc(arcRect, -90f, 360f * ratio, false, fillPaint)
    }
  }
}

/**
 * Full-width translucent volume-fill surface for Receiver `Clear Bar` (`clear-bar.html`).
 * Sweeps behind song metadata with a right-edge vertical grip bar that grows while dragging.
 */
internal class WjClearBarFillView(ctx: Context, private val maxPct: Int = 150) : View(ctx) {
  private var valPct: Float = 100f
  private var isMutedState: Boolean = false
  private var dragging: Boolean = false
  private var gripAnimFrac: Float = 0f
  private var gripAnim: ValueAnimator? = null
  private var lastDispatchedAt: Long = 0L
  private var downX: Float = 0f
  private var downVol: Float = 100f

  var onVolumeChange: ((Int, Boolean) -> Unit)? = null
  var onDragStateChanged: ((Boolean, Int) -> Unit)? = null

  private val density = ctx.resources.displayMetrics.density
  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(185, 255, 255, 255)
    style = Paint.Style.STROKE
    strokeWidth = 1.1f * density
  }
  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(195, 255, 255, 255)
    style = Paint.Style.FILL
  }
  private val gripPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(140, 118, 126, 146)
    style = Paint.Style.FILL
  }
  private val clipPath = Path()
  private val pillRect = RectF()
  private val fillRect = RectF()
  private val gripRect = RectF()
  private var lastH = 0

  fun setVolumeState(pct: Int, muted: Boolean) {
    val c = pct.coerceIn(0, maxPct).toFloat()
    if (!dragging && (abs(c - valPct) >= 0.4f || muted != isMutedState)) {
      valPct = c
      isMutedState = muted
      invalidate()
    }
  }

  private fun animateGrip(active: Boolean) {
    gripAnim?.cancel()
    gripAnim = ValueAnimator.ofFloat(gripAnimFrac, if (active) 1f else 0f).apply {
      duration = 160L
      interpolator = DecelerateInterpolator(1.5f)
      addUpdateListener {
        gripAnimFrac = it.animatedValue as Float
        invalidate()
      }
      start()
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: MotionEvent): Boolean {
    val usableStart = 64f * density
    val usableEnd = (width.toFloat() - 64f * density).coerceAtLeast(usableStart + 32f * density)
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        dragging = true
        downX = event.x
        downVol = if (isMutedState) 0f else valPct
        parent?.requestDisallowInterceptTouchEvent(true)
        animateGrip(true)
        onDragStateChanged?.invoke(true, downVol.roundToInt())
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        val span = (usableEnd - usableStart).coerceAtLeast(1f)
        val dx = event.x - downX
        val next = (downVol + (dx / span) * maxPct.toFloat()).coerceIn(0f, maxPct.toFloat())
        valPct = next
        if (next > 0f) isMutedState = false
        invalidate()
        val nowMs = System.currentTimeMillis()
        if (nowMs - lastDispatchedAt >= 42L) {
          lastDispatchedAt = nowMs
          onVolumeChange?.invoke(next.roundToInt(), false)
        }
        return true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        dragging = false
        parent?.requestDisallowInterceptTouchEvent(false)
        animateGrip(false)
        val finalPct = valPct.roundToInt().coerceIn(0, maxPct)
        onDragStateChanged?.invoke(false, finalPct)
        onVolumeChange?.invoke(finalPct, true)
        return true
      }
    }
    return super.onTouchEvent(event)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat().coerceAtLeast(1f)
    val h = height.toFloat().coerceAtLeast(1f)
    val r = h / 2f
    if (lastH != height) {
      lastH = height
      bgPaint.shader = LinearGradient(
        0f, 0f, 0f, h,
        Color.argb(232, 232, 237, 249),
        Color.argb(226, 214, 221, 238),
        Shader.TileMode.CLAMP,
      )
    }
    pillRect.set(0.6f * density, 0.6f * density, w - 0.6f * density, h - 0.6f * density)
    canvas.drawRoundRect(pillRect, r, r, bgPaint)

    val ratio = if (isMutedState) 0f else (valPct / maxPct.toFloat()).coerceIn(0f, 1f)
    val minFill = 64f * density
    val maxFill = (w - 64f * density).coerceAtLeast(minFill)
    val fillW = (minFill + (maxFill - minFill) * ratio).coerceIn(0f, w)
    canvas.save()
    clipPath.reset()
    clipPath.addRoundRect(pillRect, r, r, Path.Direction.CW)
    canvas.clipPath(clipPath)
    if (ratio > 0.005f) {
      fillRect.set(0f, 0f, fillW, h)
      canvas.drawRect(fillRect, fillPaint)
      val gh = (22f + 11f * gripAnimFrac) * density
      val gw = 3.8f * density
      val gx = (fillW - 5.5f * density - gw).coerceAtLeast(minFill)
      gripRect.set(gx, (h - gh) / 2f, gx + gw, (h + gh) / 2f)
      canvas.drawRoundRect(gripRect, gw / 2f, gw / 2f, gripPaint)
    }
    canvas.restore()
    canvas.drawRoundRect(pillRect, r, r, strokePaint)
  }
}

/**
 * Warm textured caramel-amber felt bed (`felt-tile.html`) drawn crisply with inset rim lighting.
 */
internal class WjFeltBedDrawable(private val cornerDp: Float, private val density: Float) : Drawable() {
  private val basePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val grainDark = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(38, 92, 49, 0)
    style = Paint.Style.FILL
  }
  private val grainLight = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(34, 245, 190, 90)
    style = Paint.Style.FILL
  }
  private val innerRim = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(72, 74, 38, 0)
    style = Paint.Style.STROKE
    strokeWidth = 2.2f * density
  }
  private val rect = RectF()
  private var lastW = 0
  private var lastH = 0

  override fun draw(canvas: Canvas) {
    val w = bounds.width().toFloat()
    val h = bounds.height().toFloat()
    if (w <= 0f || h <= 0f) return
    val rad = cornerDp * density
    if (lastW != bounds.width() || lastH != bounds.height()) {
      lastW = bounds.width()
      lastH = bounds.height()
      basePaint.shader = RadialGradient(
        w * 0.5f, h * 0.25f, w * 0.85f,
        intArrayOf(Color.parseColor("#C77C12"), Color.parseColor("#B8700C"), Color.parseColor("#9C5B04")),
        floatArrayOf(0f, 0.55f, 1f),
        Shader.TileMode.CLAMP,
      )
    }
    rect.set(0f, 0f, w, h)
    canvas.drawRoundRect(rect, rad, rad, basePaint)
    val step = 11f * density
    var idx = 0
    var py = 6f * density
    while (py < h - 4f * density) {
      var px = 6f * density + if ((idx and 1) == 1) step * 0.45f else 0f
      while (px < w - 4f * density) {
        val hVal = ((idx * 31 + px.toInt() * 17) and 7)
        canvas.drawCircle(px, py, 1.0f * density, if (hVal < 4) grainDark else grainLight)
        px += step
      }
      idx++
      py += step * 0.85f
    }
    rect.set(1.1f * density, 1.1f * density, w - 1.1f * density, h - 1.1f * density)
    canvas.drawRoundRect(rect, (rad - density).coerceAtLeast(4f), (rad - density).coerceAtLeast(4f), innerRim)
  }

  override fun setAlpha(alpha: Int) {}
  override fun setColorFilter(cf: android.graphics.ColorFilter?) {}
  @Deprecated("Deprecated in Java")
  override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}
