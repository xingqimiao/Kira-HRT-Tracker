package com.kiramyao.hrt

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.animation.AccelerateDecelerateInterpolator

/**
 * Pure-native launch overlay shown immediately from `MainActivity.onCreate()`.
 *
 * Aligns 1:1 with `@drawable/launch_splash_vial` (5dp per 18x42 pixel-art unit,
 * centered in the window), fills the vial linearly over 550ms while the WebView
 * boots underneath, then dissolves via RenderThread GPU `ViewPropertyAnimator`
 * over the already-opaque WebView so the splash fades out and the main UI fades
 * in simultaneously without touching WebView CSS transitions.
 */
class HrtSplashOverlay(context: Context) : View(context) {
  companion object {
    private const val TAG = "HrtSplash"
    private const val CANVAS_W = 18f
    private const val CANVAS_H = 42f
    private const val UNIT_DP = 5f
    private const val TARGET_FILL = 0.98f
    /** Crisp ease-in-out fill (400ms) handing off into a 200ms dissolve at 80%. */
    private const val FILL_DURATION_MS = 400L
    /** Begin dissolving at 80% so the final 18% settles smoothly inside the cross-fade. */
    private const val EXIT_START_FILL = 0.80f
    /** Crisp symmetric ease-in-out GPU dissolve over the opaque WebView underneath. */
    private const val EXIT_DURATION_MS = 200L
    private const val SAFETY_TIMEOUT_MS = 4500L
    private const val EXIT_SAFETY_MARGIN_MS = 300L

    private const val PREFS_NAME = "hrt-prefs"
    private const val THEME_KEY = "app-theme"
  }

  private val isDark: Boolean = resolveIsDark(context)

  private val surfaceColor = Color.parseColor(if (isDark) "#16121A" else "#FFF8F8")
  private val outlineColor = Color.parseColor(if (isDark) "#3A3C45" else "#C7C9D1")
  private val liquidColor = Color.parseColor(if (isDark) "#8E6FC0" else "#B191DB")
  private val liquidSurfaceColor = Color.parseColor(if (isDark) "#A98BD6" else "#C9B0E8")
  private val sheenColor = Color.parseColor(if (isDark) "#C6AEE8" else "#F0E9FA")
  private val specColor = Color.parseColor(if (isDark) "#D9C8F2" else "#8A63C4")

  private val paint = Paint().apply {
    style = Paint.Style.FILL
    isAntiAlias = false
  }
  private val clipPath = Path()

  private val createdAtMs = SystemClock.uptimeMillis()
  private var fillFraction = 0f
  private var animStarted = false
  private var exitReady = false
  private var webReady = false
  private var dismissed = false
  private var detached = false
  private var fillAnimator: ValueAnimator? = null
  private val safetyRunnable = Runnable {
    Log.i(TAG, "safetyTimeout +${elapsedMs()}ms")
    exitReady = true
    webReady = true
    maybeDismiss()
  }
  private val exitFallbackRunnable = Runnable {
    Log.i(TAG, "exitFallback +${elapsedMs()}ms")
    detachSelf()
  }
  private val exitStartRunnable = Runnable { startExitAnimation() }
  private val startRunnable = Runnable { startFillAnimation() }

  private fun elapsedMs(): Long = SystemClock.uptimeMillis() - createdAtMs

  private fun resolveIsDark(ctx: Context): Boolean {
    val saved = try {
      ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(THEME_KEY, "system")
    } catch (_: Exception) {
      "system"
    }
    return when (saved) {
      "dark" -> true
      "light" -> false
      else -> (ctx.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    }
  }

  private fun isReducedMotion(): Boolean {
    return try {
      Settings.Global.getFloat(
        context.contentResolver,
        Settings.Global.ANIMATOR_DURATION_SCALE,
        1f,
      ) == 0f
    } catch (_: Exception) {
      false
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    Log.i(TAG, "attached +${elapsedMs()}ms reduced=${isReducedMotion()}")
    postDelayed(safetyRunnable, SAFETY_TIMEOUT_MS)

    if (isReducedMotion()) {
      fillFraction = TARGET_FILL
      animStarted = true
      exitReady = true
      invalidate()
      maybeDismiss()
      return
    }

    postOnAnimation(startRunnable)
  }

  private fun startFillAnimation() {
    if (animStarted || dismissed || detached || !isAttachedToWindow) return
    animStarted = true
    Log.i(TAG, "fillStart +${elapsedMs()}ms")
    fillAnimator = ValueAnimator.ofFloat(0f, TARGET_FILL).apply {
      duration = FILL_DURATION_MS
      interpolator = AccelerateDecelerateInterpolator()
      addUpdateListener { anim ->
        fillFraction = anim.animatedValue as Float
        invalidate()
        if (!exitReady && fillFraction >= EXIT_START_FILL) {
          exitReady = true
          Log.i(TAG, "exitThreshold +${elapsedMs()}ms fill=${"%.2f".format(fillFraction)} webReady=$webReady")
          maybeDismiss()
        }
      }
      addListener(object : AnimatorListenerAdapter() {
        override fun onAnimationEnd(animation: Animator) {
          if (detached || !isAttachedToWindow) return
          fillFraction = TARGET_FILL
          invalidate()
          fillAnimator = null
          if (!exitReady) {
            exitReady = true
            Log.i(TAG, "fillEnd +${elapsedMs()}ms webReady=$webReady")
            maybeDismiss()
          }
        }
      })
      start()
    }
  }

  override fun onDetachedFromWindow() {
    detached = true
    removeCallbacks(safetyRunnable)
    removeCallbacks(exitFallbackRunnable)
    removeCallbacks(exitStartRunnable)
    removeCallbacks(startRunnable)
    fillAnimator?.cancel()
    fillAnimator = null
    animate().cancel()
    super.onDetachedFromWindow()
  }

  fun markWebReady() {
    if (webReady) return
    webReady = true
    Log.i(TAG, "webReady +${elapsedMs()}ms fill=${"%.2f".format(fillFraction)} exitReady=$exitReady")
    maybeDismiss()
  }

  private fun maybeDismiss() {
    if (dismissed || detached || !exitReady || !webReady) return
    dismissed = true
    removeCallbacks(safetyRunnable)

    if (isReducedMotion()) {
      detachSelf()
      return
    }

    // Start on the next vsync frame right at ~80% fill so the remaining 18%
    // finishes smoothly inside the RenderThread dissolve.
    postOnAnimation(exitStartRunnable)
  }

  private fun startExitAnimation() {
    if (detached || !isAttachedToWindow) return

    Log.i(TAG, "exitStart +${elapsedMs()}ms fill=${"%.2f".format(fillFraction)} duration=${EXIT_DURATION_MS}ms")

    // Hard fallback so an interrupted/cancelled animator can never leave the
    // overlay stuck semi-transparent over the live WebView.
    postDelayed(exitFallbackRunnable, EXIT_DURATION_MS + EXIT_SAFETY_MARGIN_MS)

    // RenderThread-driven dissolve: smooth 60/120fps alpha+scale while the last
    // ~18% of the linear fill finishes effortlessly underneath.
    animate()
      .alpha(0f)
      .scaleX(1.04f)
      .scaleY(1.04f)
      .setDuration(EXIT_DURATION_MS)
      .setInterpolator(AccelerateDecelerateInterpolator())
      .withEndAction {
        Log.i(TAG, "exitEnd +${elapsedMs()}ms")
        detachSelf()
      }
      .start()
  }

  private fun detachSelf() {
    if (detached) return
    detached = true
    removeCallbacks(safetyRunnable)
    removeCallbacks(exitFallbackRunnable)
    removeCallbacks(exitStartRunnable)
    removeCallbacks(startRunnable)
    fillAnimator?.cancel()
    fillAnimator = null
    animate().cancel()
    alpha = 0f
    visibility = GONE
    (parent as? ViewGroup)?.removeView(this)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    canvas.drawColor(surfaceColor)

    val u = UNIT_DP * resources.displayMetrics.density
    val originX = width / 2f - (CANVAS_W / 2f) * u
    val originY = height / 2f - (CANVAS_H / 2f) * u

    fun gx(x: Float): Float = originX + x * u
    fun gy(y: Float): Float = originY + y * u

    // 1. Clipped liquid fill (matches BloodVial.tsx INTERIOR + liquidFillOffset)
    clipPath.reset()
    clipPath.addRect(gx(5f), gy(7f), gx(13f), gy(34f), Path.Direction.CW)
    clipPath.addRect(gx(7f), gy(34f), gx(11f), gy(35f), Path.Direction.CW)

    val offsetGrid = (1f - fillFraction.coerceIn(0f, 1f)) * 28f
    canvas.save()
    canvas.clipPath(clipPath)
    paint.alpha = 255
    paint.color = liquidColor
    canvas.drawRect(gx(5f), gy(7f + offsetGrid), gx(13f), gy(35f + offsetGrid), paint)
    paint.color = liquidSurfaceColor
    canvas.drawRect(gx(5f), gy(7f + offsetGrid), gx(13f), gy(8f + offsetGrid), paint)
    canvas.restore()

    // 2. Glass outline (matches GLASS in vialLevel.ts)
    paint.color = outlineColor
    paint.alpha = 255
    canvas.drawRect(gx(4f), gy(6f), gx(14f), gy(7f), paint)
    canvas.drawRect(gx(4f), gy(7f), gx(5f), gy(34f), paint)
    canvas.drawRect(gx(13f), gy(7f), gx(14f), gy(34f), paint)
    canvas.drawRect(gx(5f), gy(34f), gx(7f), gy(35f), paint)
    canvas.drawRect(gx(11f), gy(34f), gx(13f), gy(35f), paint)
    canvas.drawRect(gx(6f), gy(35f), gx(12f), gy(36f), paint)

    // 3. Reflections (matches BloodVial.tsx)
    paint.color = specColor
    paint.alpha = 255
    canvas.drawRect(gx(6f), gy(8f), gx(7f), gy(13f), paint)

    paint.color = sheenColor
    paint.alpha = 140
    canvas.drawRect(gx(6f), gy(17f), gx(7f), gy(26f), paint)

    paint.alpha = 89
    canvas.drawRect(gx(6f), gy(29f), gx(7f), gy(32f), paint)

    paint.color = specColor
    paint.alpha = 153
    canvas.drawRect(gx(4f), gy(6f), gx(8f), gy(7f), paint)
  }
}
