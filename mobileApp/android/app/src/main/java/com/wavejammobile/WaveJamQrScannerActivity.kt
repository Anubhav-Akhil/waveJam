package com.wavejammobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.graphics.drawable.GradientDrawable
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.StreamConfigurationMap
import android.media.ImageReader
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import java.util.EnumMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Self-contained Android Camera2 + ZXing QR Scanner Activity with Photo/Gallery fallback.
 * Avoids Play Store optional module download failures on sideloaded APKs and works fully offline.
 */
class WaveJamQrScannerActivity : Activity() {
  companion object {
    const val EXTRA_QR_TEXT = "qr_text"
    const val EXTRA_QR_ERROR = "qr_error"
    private const val REQ_CAMERA_PERM = 9101
    private const val REQ_PICK_IMAGE = 9102
  }

  private lateinit var textureView: TextureView
  private lateinit var reticleView: QrReticleOverlayView
  private lateinit var statusText: TextView
  private lateinit var torchBtn: TextView
  private lateinit var grantCamBtn: TextView
  private lateinit var topBar: LinearLayout
  private lateinit var bottomBar: LinearLayout

  private var bgThread: HandlerThread? = null
  private var bgHandler: Handler? = null

  private var cameraId: String? = null
  private var hasFlash = false
  private var sensorOrientation = 90
  private var afMode = CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE
  private var previewSize: Size? = null
  private var analysisSize: Size? = null

  private var cameraDevice: CameraDevice? = null
  private var captureSession: CameraCaptureSession? = null
  private var previewBuilder: CaptureRequest.Builder? = null
  private var imageReader: ImageReader? = null
  private var previewSurface: Surface? = null

  private var torchEnabled = false
  private var permRequestedThisSession = false
  @Volatile private var isResumed = false
  private val finished = AtomicBoolean(false)
  private val analyzing = AtomicBoolean(false)
  private val cameraLock = Any()
  @Volatile private var lastAnalyzeMs = 0L
  private var yBuffer = ByteArray(0)

  private val qrReader: MultiFormatReader by lazy {
    MultiFormatReader().apply {
      val hints = EnumMap<DecodeHintType, Any>(DecodeHintType::class.java)
      hints[DecodeHintType.POSSIBLE_FORMATS] = listOf(BarcodeFormat.QR_CODE)
      hints[DecodeHintType.TRY_HARDER] = java.lang.Boolean.TRUE
      hints[DecodeHintType.ALSO_INVERTED] = java.lang.Boolean.TRUE
      setHints(hints)
    }
  }

  private val surfaceListener = object : TextureView.SurfaceTextureListener {
    override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
      configureTransform(width, height)
      maybeOpenCamera()
    }

    override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
      configureTransform(width, height)
    }

    override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
      closeCamera()
      return true
    }

    override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    resolveCameraCharacteristics()
    buildUi()
    try {
      WindowCompat.getInsetsController(window, window.decorView).apply {
        isAppearanceLightStatusBars = false
        isAppearanceLightNavigationBars = false
      }
    } catch (_: Exception) {
    }
    if (!hasCameraPermission() && !permRequestedThisSession) {
      permRequestedThisSession = true
      ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), REQ_CAMERA_PERM)
    }
  }

  override fun onResume() {
    super.onResume()
    isResumed = true
    startBgThread()
    refreshPermissionUi()
    if (textureView.isAvailable) {
      configureTransform(textureView.width, textureView.height)
      maybeOpenCamera()
    } else {
      textureView.surfaceTextureListener = surfaceListener
    }
  }

  override fun onPause() {
    isResumed = false
    closeCamera()
    stopBgThread()
    super.onPause()
  }

  override fun onDestroy() {
    closeCamera()
    stopBgThread()
    super.onDestroy()
  }

  private fun dp(v: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

  private fun pillBg(fillColor: Int, strokeColor: Int = Color.TRANSPARENT, radiusDp: Int = 22): GradientDrawable {
    return GradientDrawable().apply {
      setColor(fillColor)
      cornerRadius = dp(radiusDp).toFloat()
      if (strokeColor != Color.TRANSPARENT) {
        setStroke(dp(1), strokeColor)
      }
    }
  }

  private fun buildUi() {
    val root = FrameLayout(this).apply {
      setBackgroundColor(Color.parseColor("#0A0A0C"))
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    }

    textureView = TextureView(this).apply {
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    }
    root.addView(textureView)

    reticleView = QrReticleOverlayView(this).apply {
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    }
    root.addView(reticleView)

    topBar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(16), dp(14), dp(16), dp(12))
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.TOP
      )
    }

    val closeBtn = TextView(this).apply {
      text = "✕"
      textSize = 17f
      setTextColor(Color.WHITE)
      gravity = Gravity.CENTER
      background = pillBg(Color.parseColor("#9916161B"), Color.parseColor("#33FFFFFF"), 21)
      layoutParams = LinearLayout.LayoutParams(dp(42), dp(42))
      setOnClickListener {
        setResult(RESULT_CANCELED)
        finish()
      }
    }
    topBar.addView(closeBtn)

    val titleView = TextView(this).apply {
      text = "Scan WaveJam QR"
      textSize = 16f
      setTextColor(Color.WHITE)
      gravity = Gravity.CENTER
      typeface = android.graphics.Typeface.DEFAULT_BOLD
      layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
    }
    topBar.addView(titleView)

    torchBtn = TextView(this).apply {
      text = "Flash Off"
      textSize = 13f
      setTextColor(Color.WHITE)
      gravity = Gravity.CENTER
      setPadding(dp(14), dp(9), dp(14), dp(9))
      background = pillBg(Color.parseColor("#9916161B"), Color.parseColor("#33FFFFFF"), 20)
      visibility = if (hasFlash) View.VISIBLE else View.INVISIBLE
      setOnClickListener { toggleTorch() }
    }
    topBar.addView(torchBtn)
    root.addView(topBar)

    bottomBar = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setPadding(dp(20), dp(14), dp(20), dp(24))
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM
      )
    }

    statusText = TextView(this).apply {
      text = "Point camera at the Host QR code"
      textSize = 13.5f
      setTextColor(Color.parseColor("#ECECEF"))
      gravity = Gravity.CENTER
      setPadding(dp(14), dp(9), dp(14), dp(9))
      background = pillBg(Color.parseColor("#B316161B"), Color.parseColor("#29FFFFFF"), 18)
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        bottomMargin = dp(12)
      }
    }
    bottomBar.addView(statusText)

    val actionsRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
    }

    grantCamBtn = TextView(this).apply {
      text = "Enable Camera"
      textSize = 14f
      setTextColor(Color.parseColor("#111111"))
      typeface = android.graphics.Typeface.DEFAULT_BOLD
      setPadding(dp(18), dp(11), dp(18), dp(11))
      background = pillBg(Color.parseColor("#C8F33C"), Color.TRANSPARENT, 22)
      visibility = View.GONE
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        marginEnd = dp(10)
      }
      setOnClickListener {
        ActivityCompat.requestPermissions(this@WaveJamQrScannerActivity, arrayOf(Manifest.permission.CAMERA), REQ_CAMERA_PERM)
      }
    }
    actionsRow.addView(grantCamBtn)

    val galleryBtn = TextView(this).apply {
      text = "Pick QR Photo"
      textSize = 14f
      setTextColor(Color.WHITE)
      typeface = android.graphics.Typeface.DEFAULT_BOLD
      setPadding(dp(18), dp(11), dp(18), dp(11))
      background = pillBg(Color.parseColor("#CC222228"), Color.parseColor("#44FFFFFF"), 22)
      setOnClickListener { openImagePicker() }
    }
    actionsRow.addView(galleryBtn)

    bottomBar.addView(actionsRow)
    root.addView(bottomBar)

    ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      topBar.setPadding(dp(16), bars.top + dp(12), dp(16), dp(12))
      bottomBar.setPadding(dp(20), dp(14), dp(20), bars.bottom + dp(20))
      insets
    }

    setContentView(root)
  }

  private fun hasCameraPermission(): Boolean {
    return ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
  }

  private fun refreshPermissionUi() {
    if (cameraId == null) {
      grantCamBtn.visibility = View.GONE
      statusText.text = "No camera found — pick a QR photo instead"
      return
    }
    if (hasCameraPermission()) {
      grantCamBtn.visibility = View.GONE
      statusText.text = "Point camera at the Host QR code"
    } else {
      grantCamBtn.visibility = View.VISIBLE
      statusText.text = "Allow camera permission or pick a QR photo"
    }
  }

  override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == REQ_CAMERA_PERM) {
      refreshPermissionUi()
      if (hasCameraPermission() && textureView.isAvailable) {
        maybeOpenCamera()
      }
    }
  }

  private fun openImagePicker() {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = "image/*"
    }
    try {
      @Suppress("DEPRECATION")
      startActivityForResult(intent, REQ_PICK_IMAGE)
    } catch (_: Exception) {
      val fallback = Intent(Intent.ACTION_GET_CONTENT).apply {
        type = "image/*"
      }
      @Suppress("DEPRECATION")
      startActivityForResult(Intent.createChooser(fallback, "Select QR Image"), REQ_PICK_IMAGE)
    }
  }

  @Suppress("DEPRECATION")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode == REQ_PICK_IMAGE && resultCode == RESULT_OK) {
      val uri = data?.data ?: return
      statusText.text = "Reading QR image…"
      decodePickedImage(uri)
    }
  }

  private fun decodePickedImage(uri: Uri) {
    val handler = bgHandler ?: run {
      startBgThread()
      bgHandler
    } ?: return

    handler.post {
      try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        contentResolver.openInputStream(uri)?.use { stream ->
          BitmapFactory.decodeStream(stream, null, bounds)
        }
        val maxDim = max(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
        var sample = 1
        while (maxDim / sample > 1600) {
          sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
          inSampleSize = sample
          inPreferredConfig = android.graphics.Bitmap.Config.ARGB_8888
        }
        val bmp = contentResolver.openInputStream(uri)?.use { stream ->
          BitmapFactory.decodeStream(stream, null, opts)
        }
        if (bmp == null) {
          runOnUiThread { statusText.text = "Could not open image file." }
          return@post
        }
        val w = bmp.width
        val h = bmp.height
        val pixels = IntArray(w * h)
        bmp.getPixels(pixels, 0, w, 0, 0, w, h)
        bmp.recycle()

        val source = RGBLuminanceSource(w, h, pixels)
        val decoded = decodeLuminance(source)
        if (!decoded.isNullOrBlank()) {
          runOnUiThread { finishWithQr(decoded) }
        } else {
          runOnUiThread { statusText.text = "No QR code found in that image. Try another photo." }
        }
      } catch (_: Exception) {
        runOnUiThread { statusText.text = "Unable to decode selected image." }
      }
    }
  }

  private fun resolveCameraCharacteristics() {
    val mgr = getSystemService(CAMERA_SERVICE) as? CameraManager ?: return
    try {
      var chosen: String? = null
      for (id in mgr.cameraIdList) {
        val chars = mgr.getCameraCharacteristics(id)
        val facing = chars.get(CameraCharacteristics.LENS_FACING)
        if (facing == CameraCharacteristics.LENS_FACING_BACK) {
          chosen = id
          break
        }
        if (chosen == null) chosen = id
      }
      val cid = chosen ?: return
      cameraId = cid
      val chars = mgr.getCameraCharacteristics(cid)
      hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
      sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
      val afModes = chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: IntArray(0)
      afMode = when {
        afModes.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE) ->
          CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE
        afModes.contains(CaptureRequest.CONTROL_AF_MODE_AUTO) ->
          CaptureRequest.CONTROL_AF_MODE_AUTO
        else -> CaptureRequest.CONTROL_AF_MODE_OFF
      }
      val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
      previewSize = chooseBestSize(map, SurfaceTexture::class.java, 1280, 960)
      analysisSize = chooseBestYuvSize(map, 1280, 960)
    } catch (_: Exception) {
    }
  }

  private fun chooseBestSize(map: StreamConfigurationMap?, klass: Class<SurfaceTexture>, maxW: Int, maxH: Int): Size {
    val sizes = map?.getOutputSizes(klass)
    if (sizes == null || sizes.isEmpty()) return Size(1280, 720)
    var best: Size? = null
    var bestScore = Long.MAX_VALUE
    for (s in sizes) {
      if (s.width <= maxW && s.height <= maxH && s.width >= 640 && s.height >= 480) {
        val area = s.width.toLong() * s.height.toLong()
        val ratioDiff = abs(s.width.toFloat() / s.height - 16f / 9f)
        val score = (1_500_000L - min(1_500_000L, area)) + (ratioDiff * 250_000f).toLong()
        if (score < bestScore) {
          bestScore = score
          best = s
        }
      }
    }
    return best ?: sizes.minByOrNull { abs(it.width.toLong() * it.height.toLong() - 1280L * 720L) } ?: sizes[0]
  }

  private fun chooseBestYuvSize(map: StreamConfigurationMap?, maxW: Int, maxH: Int): Size {
    val sizes = map?.getOutputSizes(ImageFormat.YUV_420_888)
    if (sizes == null || sizes.isEmpty()) return Size(960, 720)
    var best: Size? = null
    var bestScore = Long.MAX_VALUE
    for (s in sizes) {
      if (s.width <= maxW && s.height <= maxH && s.width >= 640 && s.height >= 480) {
        val targetArea = 960L * 720L
        val areaDiff = abs(s.width.toLong() * s.height.toLong() - targetArea)
        if (areaDiff < bestScore) {
          bestScore = areaDiff
          best = s
        }
      }
    }
    return best ?: sizes.minByOrNull { abs(it.width.toLong() * it.height.toLong() - 960L * 720L) } ?: sizes[0]
  }

  private fun configureTransform(viewWidth: Int, viewHeight: Int) {
    val preview = previewSize ?: return
    if (viewWidth <= 0 || viewHeight <= 0) return
    val rotation = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      display?.rotation ?: Surface.ROTATION_0
    } else {
      @Suppress("DEPRECATION")
      windowManager.defaultDisplay?.rotation ?: Surface.ROTATION_0
    }
    val matrix = Matrix()
    val viewRect = RectF(0f, 0f, viewWidth.toFloat(), viewHeight.toFloat())
    val centerX = viewRect.centerX()
    val centerY = viewRect.centerY()
    if (Surface.ROTATION_90 == rotation || Surface.ROTATION_270 == rotation) {
      val bufferRect = RectF(0f, 0f, preview.height.toFloat(), preview.width.toFloat())
      bufferRect.offset(centerX - bufferRect.centerX(), centerY - bufferRect.centerY())
      matrix.setRectToRect(viewRect, bufferRect, Matrix.ScaleToFit.FILL)
      val scale = max(viewHeight.toFloat() / preview.height, viewWidth.toFloat() / preview.width)
      matrix.postScale(scale, scale, centerX, centerY)
      matrix.postRotate(90f * (rotation - 2), centerX, centerY)
    } else {
      val swapped = (sensorOrientation % 180) != 0
      val effW = if (swapped) preview.height.toFloat() else preview.width.toFloat()
      val effH = if (swapped) preview.width.toFloat() else preview.height.toFloat()
      val scale = max(viewWidth / effW, viewHeight / effH)
      val sx = (scale * effW) / viewWidth
      val sy = (scale * effH) / viewHeight
      matrix.setScale(sx, sy, centerX, centerY)
      if (Surface.ROTATION_180 == rotation) {
        matrix.postRotate(180f, centerX, centerY)
      }
    }
    textureView.setTransform(matrix)
  }

  @SuppressLint("MissingPermission")
  private fun maybeOpenCamera() {
    val cid = cameraId ?: return
    if (!isResumed || finished.get() || !hasCameraPermission() || !textureView.isAvailable) return
    val handler = bgHandler ?: return
    synchronized(cameraLock) {
      if (cameraDevice != null) return
    }
    val mgr = getSystemService(CAMERA_SERVICE) as? CameraManager ?: return
    try {
      mgr.openCamera(cid, object : CameraDevice.StateCallback() {
        override fun onOpened(camera: CameraDevice) {
          synchronized(cameraLock) {
            if (!isResumed || finished.get()) {
              try {
                camera.close()
              } catch (_: Exception) {
              }
              return
            }
            cameraDevice = camera
            createCaptureSession(camera)
          }
        }

        override fun onDisconnected(camera: CameraDevice) {
          synchronized(cameraLock) {
            if (cameraDevice === camera) cameraDevice = null
          }
          try {
            camera.close()
          } catch (_: Exception) {
          }
        }

        override fun onError(camera: CameraDevice, error: Int) {
          synchronized(cameraLock) {
            if (cameraDevice === camera) cameraDevice = null
          }
          try {
            camera.close()
          } catch (_: Exception) {
          }
          runOnUiThread {
            statusText.text = "Camera busy — use Pick QR Photo below"
          }
        }
      }, handler)
    } catch (_: Exception) {
      runOnUiThread {
        statusText.text = "Unable to start camera — use Pick QR Photo below"
      }
    }
  }

  private fun createCaptureSession(camera: CameraDevice) {
    val st = textureView.surfaceTexture ?: return
    val pSize = previewSize ?: Size(1280, 720)
    val aSize = analysisSize ?: Size(960, 720)
    val handler = bgHandler ?: return

    st.setDefaultBufferSize(pSize.width, pSize.height)
    previewSurface?.release()
    val prevSurf = Surface(st)
    previewSurface = prevSurf

    imageReader?.close()
    val reader = ImageReader.newInstance(aSize.width, aSize.height, ImageFormat.YUV_420_888, 2)
    reader.setOnImageAvailableListener({ ir ->
      val img = try {
        ir.acquireLatestImage()
      } catch (_: Exception) {
        null
      } ?: return@setOnImageAvailableListener

      try {
        if (finished.get()) return@setOnImageAvailableListener
        val nowMs = SystemClock.uptimeMillis()
        if (nowMs - lastAnalyzeMs < 95L || !analyzing.compareAndSet(false, true)) {
          return@setOnImageAvailableListener
        }
        lastAnalyzeMs = nowMs
        try {
          val w = img.width
          val h = img.height
          val plane = img.planes[0]
          val buf = plane.buffer
          buf.rewind()
          val rowStride = plane.rowStride
          val pixelStride = plane.pixelStride
          val needed = w * h
          if (yBuffer.size < needed) {
            yBuffer = ByteArray(needed)
          }
          if (pixelStride == 1 && rowStride == w && buf.remaining() >= needed) {
            buf.get(yBuffer, 0, needed)
          } else if (pixelStride == 1) {
            for (row in 0 until h) {
              val rowStart = row * rowStride
              if (rowStart >= buf.limit()) break
              buf.position(rowStart)
              val copyLen = min(w, buf.remaining())
              buf.get(yBuffer, row * w, copyLen)
            }
          } else {
            var outIdx = 0
            val lim = buf.limit()
            for (row in 0 until h) {
              val rowStart = row * rowStride
              for (col in 0 until w) {
                val p = rowStart + col * pixelStride
                yBuffer[outIdx++] = if (p < lim) buf.get(p) else 0
              }
            }
          }

          val source = PlanarYUVLuminanceSource(yBuffer, w, h, 0, 0, w, h, false)
          val decoded = decodeLuminance(source)
          if (!decoded.isNullOrBlank()) {
            runOnUiThread { finishWithQr(decoded) }
          }
        } finally {
          analyzing.set(false)
        }
      } finally {
        try {
          img.close()
        } catch (_: Exception) {
        }
      }
    }, handler)
    imageReader = reader

    try {
      val builder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
        addTarget(prevSurf)
        addTarget(reader.surface)
        set(CaptureRequest.CONTROL_AF_MODE, afMode)
        set(
          CaptureRequest.FLASH_MODE,
          if (torchEnabled) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
        )
      }
      previewBuilder = builder
      @Suppress("DEPRECATION")
      camera.createCaptureSession(
        listOf(prevSurf, reader.surface),
        object : CameraCaptureSession.StateCallback() {
          override fun onConfigured(session: CameraCaptureSession) {
            synchronized(cameraLock) {
              if (cameraDevice !== camera || !isResumed || finished.get()) {
                try {
                  session.close()
                } catch (_: Exception) {
                }
                return
              }
              captureSession = session
              try {
                session.setRepeatingRequest(builder.build(), null, handler)
              } catch (_: Exception) {
              }
            }
          }

          override fun onConfigureFailed(session: CameraCaptureSession) {
            runOnUiThread { statusText.text = "Camera preview failed — use Pick QR Photo" }
          }
        },
        handler
      )
    } catch (_: Exception) {
      runOnUiThread { statusText.text = "Camera unavailable — use Pick QR Photo" }
    }
  }

  private fun decodeLuminanceSingle(source: LuminanceSource): String? {
    try {
      val res = qrReader.decodeWithState(BinaryBitmap(HybridBinarizer(source)))
      val txt = res?.text?.trim()
      if (!txt.isNullOrEmpty()) return txt
    } catch (_: NotFoundException) {
    } catch (_: Exception) {
    } finally {
      qrReader.reset()
    }

    return try {
      val res = qrReader.decodeWithState(BinaryBitmap(GlobalHistogramBinarizer(source)))
      res?.text?.trim()?.takeIf { it.isNotEmpty() }
    } catch (_: Exception) {
      null
    } finally {
      qrReader.reset()
    }
  }

  private fun decodeLuminance(source: LuminanceSource): String? {
    decodeLuminanceSingle(source)?.let { return it }
    if (source.isInvertSupported) {
      decodeLuminanceSingle(source.invert())?.let { return it }
    }
    return null
  }

  private fun toggleTorch() {
    if (!hasFlash) return
    torchEnabled = !torchEnabled
    torchBtn.text = if (torchEnabled) "Flash On" else "Flash Off"
    torchBtn.background = if (torchEnabled) {
      pillBg(Color.parseColor("#C8F33C"), Color.TRANSPARENT, 20)
    } else {
      pillBg(Color.parseColor("#9916161B"), Color.parseColor("#33FFFFFF"), 20)
    }
    torchBtn.setTextColor(if (torchEnabled) Color.parseColor("#111111") else Color.WHITE)

    val handler = bgHandler ?: return
    synchronized(cameraLock) {
      val session = captureSession ?: return
      val builder = previewBuilder ?: return
      try {
        builder.set(
          CaptureRequest.FLASH_MODE,
          if (torchEnabled) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
        )
        session.setRepeatingRequest(builder.build(), null, handler)
      } catch (_: Exception) {
      }
    }
  }

  private fun finishWithQr(text: String) {
    if (!finished.compareAndSet(false, true)) return
    reticleView.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
    closeCamera()
    val data = Intent().putExtra(EXTRA_QR_TEXT, text)
    setResult(RESULT_OK, data)
    finish()
  }

  private fun closeCamera() {
    synchronized(cameraLock) {
      try {
        captureSession?.close()
      } catch (_: Exception) {
      }
      captureSession = null
      previewBuilder = null
      try {
        cameraDevice?.close()
      } catch (_: Exception) {
      }
      cameraDevice = null
      try {
        imageReader?.close()
      } catch (_: Exception) {
      }
      imageReader = null
      try {
        previewSurface?.release()
      } catch (_: Exception) {
      }
      previewSurface = null
    }
  }

  private fun startBgThread() {
    if (bgThread != null) return
    val thread = HandlerThread("WaveJamQrScan").apply { start() }
    bgThread = thread
    bgHandler = Handler(thread.looper)
  }

  private fun stopBgThread() {
    bgThread?.quitSafely()
    try {
      bgThread?.join(300)
    } catch (_: Exception) {
    }
    bgThread = null
    bgHandler = null
  }

  private class QrReticleOverlayView(context: android.content.Context) : View(context) {
    private val dimPath = Path().apply { fillType = Path.FillType.EVEN_ODD }
    private val dimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#88000000")
      style = Paint.Style.FILL
    }
    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#44FFFFFF")
      style = Paint.Style.STROKE
      strokeWidth = 3f
    }
    private val cornerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#C8F33C")
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.ROUND
      strokeWidth = 8f
    }
    private val laserPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#DD4EF09C")
      style = Paint.Style.STROKE
      strokeWidth = 5f
    }
    private val boxRect = RectF()
    private val animStartMs = SystemClock.uptimeMillis()

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val w = width.toFloat()
      val h = height.toFloat()
      if (w <= 0f || h <= 0f) return

      val boxSize = min(w, h) * 0.66f
      val left = (w - boxSize) / 2f
      val top = (h - boxSize) / 2f - h * 0.03f
      val right = left + boxSize
      val bottom = top + boxSize
      boxRect.set(left, top, right, bottom)
      val r = boxSize * 0.08f

      dimPath.reset()
      dimPath.addRect(0f, 0f, w, h, Path.Direction.CW)
      dimPath.addRoundRect(boxRect, r, r, Path.Direction.CCW)
      canvas.drawPath(dimPath, dimPaint)
      canvas.drawRoundRect(boxRect, r, r, borderPaint)

      val cLen = boxSize * 0.14f
      // Top-left
      canvas.drawLine(left, top + r, left, top + cLen, cornerPaint)
      canvas.drawLine(left + r, top, left + cLen, top, cornerPaint)
      // Top-right
      canvas.drawLine(right, top + r, right, top + cLen, cornerPaint)
      canvas.drawLine(right - r, top, right - cLen, top, cornerPaint)
      // Bottom-left
      canvas.drawLine(left, bottom - r, left, bottom - cLen, cornerPaint)
      canvas.drawLine(left + r, bottom, left + cLen, bottom, cornerPaint)
      // Bottom-right
      canvas.drawLine(right, bottom - r, right, bottom - cLen, cornerPaint)
      canvas.drawLine(right - r, bottom, right - cLen, bottom, cornerPaint)

      val elapsed = (SystemClock.uptimeMillis() - animStartMs) % 2000L
      val phase = if (elapsed < 1000L) elapsed / 1000f else (2000L - elapsed) / 1000f
      val ly = top + boxSize * (0.10f + 0.80f * phase)
      canvas.drawLine(left + boxSize * 0.08f, ly, right - boxSize * 0.08f, ly, laserPaint)
      postInvalidateOnAnimation()
    }
  }
}
