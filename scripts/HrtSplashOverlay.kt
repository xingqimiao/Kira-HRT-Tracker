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
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.view.animation.LinearInterpolator

/**
 * Native launch overlay shown immediately from `MainActivity.onCreate()`.
 *
 * Aligns 1:1 with `@drawable/launch_splash_vial` (5dp per 18x42 pixel-art unit,
 * centered in the window) and fills the vial linearly over 550ms while the WebView,
 * JS bundle, and secure store finish booting underneath.
 */
class HrtSplashOverlay(context: Context) : View(context) {
  companion object {
    private const val CANVAS_W = 18f
    private const val CANVAS_H = 42f
    private const val UNIT_DP = 5f
    private const val TARGET_FILL = 0.98f
    private const val PRIMARY_FILL = 0.82f
    private const val CREEP_FILL = 0.96f
    private const val PRIMARY_FILL_MS = 600L
    private const val CREEP_FILL_MS = 1400L
    private const val EXIT_DURATION_MS = 240L
    private const val SAFETY_TIMEOUT_MS = 4500L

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

  private var fillFraction = 0f
  private var animStarted = false
  private var animDone = false
  private var webReady = false
  private var dismissed = false
  private var animator: ValueAnimator? = null
  private val safetyRunnable = Runnable { markWebReady() }
  private val startRunnable = Runnable { startFillAnimation() }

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
    postDelayed(safetyRunnable, SAFETY_TIMEOUT_MS)

    if (isReducedMotion()) {
      fillFraction = TARGET_FILL
      animStarted = true
      animDone = true
      invalidate()
      maybeDismiss()
      return
    }

    postOnAnimation(startRunnable)
  }

  private fun startFillAnimation() {
    if (animStarted || dismissed || !isAttachedToWindow) return
    animStarted = true
    animator = ValueAnimator.ofFloat(0f, PRIMARY_FILL).apply {
      duration = PRIMARY_FILL_MS
      interpolator = LinearInterpolator()
      addUpdateListener { anim ->
        fillFraction = anim.animatedValue as Float
        invalidate()
      }
      addListener(object : AnimatorListenerAdapter() {
        override fun onAnimationEnd(animation: Animator) {
          if (dismissed || !isAttachedToWindow) return
          animDone = true
          if (webReady) {
            maybeDismiss()
          } else {
            // Keep creeping smoothly upward while WebView finishes booting so the
            // liquid never stalls visibly at full before fading out.
            animator = ValueAnimator.ofFloat(fillFraction, CREEP_FILL).apply {
              duration = CREEP_FILL_MS
              interpolator = DecelerateInterpolator(2.2f)
              addUpdateListener { creep ->
                fillFraction = creep.animatedValue as Float
                invalidate()
              }
              start()
            }
          }
        }
      })
      start()
    }
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(safetyRunnable)
    removeCallbacks(startRunnable)
    animator?.cancel()
    animator = null
    super.onDetachedFromWindow()
  }

  fun markWebReady() {
    if (webReady) return
    webReady = true
    maybeDismiss()
  }

  private fun maybeDismiss() {
    if (dismissed || !animDone || !webReady) return
    dismissed = true
    removeCallbacks(safetyRunnable)

    if (isReducedMotion()) {
      (parent as? ViewGroup)?.removeView(this)
      return
    }

    // Finish rising smoothly into TARGET_FILL during the fade-out so the hand-off
    // happens while the liquid is still moving upward.
    animator?.cancel()
    animator = ValueAnimator.ofFloat(fillFraction, TARGET_FILL).apply {
      duration = EXIT_DURATION_MS
      interpolator = DecelerateInterpolator(1.5f)
      addUpdateListener { anim ->
        fillFraction = anim.animatedValue as Float
        invalidate()
      }
      start()
    }

    animate()
      .alpha(0f)
      .scaleX(1.02f)
      .scaleY(1.02f)
      .setDuration(EXIT_DURATION_MS)
      .withEndAction {
        (parent as? ViewGroup)?.removeView(this@HrtSplashOverlay)
      }
      .start()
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
