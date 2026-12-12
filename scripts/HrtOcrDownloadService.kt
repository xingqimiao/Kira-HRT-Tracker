package com.kiramyao.hrt

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Keeps PaddleOCR-VL model downloads alive when the user switches apps and
 * shows a quiet system notification with progress.
 */
class HrtOcrDownloadService : Service() {
    companion object {
        private const val CHANNEL_ID = "hrt_ocr_download"
        private const val NOTIF_ID = 2509
        private const val ACTION_START = "com.kiramyao.hrt.OCR_DL_START"
        private const val ACTION_UPDATE = "com.kiramyao.hrt.OCR_DL_UPDATE"
        private const val ACTION_STOP = "com.kiramyao.hrt.OCR_DL_STOP"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_TEXT = "text"
        private const val EXTRA_PCT = "pct"

        fun start(context: Context, title: String, text: String) {
            try {
                val intent = Intent(context, HrtOcrDownloadService::class.java)
                    .setAction(ACTION_START)
                    .putExtra(EXTRA_TITLE, title)
                    .putExtra(EXTRA_TEXT, text)
                    .putExtra(EXTRA_PCT, 0)
                ContextCompat.startForegroundService(context, intent)
            } catch (_: Exception) {
            }
        }

        fun update(context: Context, title: String, text: String, pct: Int) {
            try {
                val intent = Intent(context, HrtOcrDownloadService::class.java)
                    .setAction(ACTION_UPDATE)
                    .putExtra(EXTRA_TITLE, title)
                    .putExtra(EXTRA_TEXT, text)
                    .putExtra(EXTRA_PCT, pct.coerceIn(0, 100))
                context.startService(intent)
            } catch (_: Exception) {
            }
        }

        fun stop(context: Context) {
            try {
                val intent = Intent(context, HrtOcrDownloadService::class.java).setAction(ACTION_STOP)
                context.startService(intent)
            } catch (_: Exception) {
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START, ACTION_UPDATE -> {
                val title = intent.getStringExtra(EXTRA_TITLE) ?: getString(R.string.app_name)
                val text = intent.getStringExtra(EXTRA_TEXT) ?: ""
                val pct = intent.getIntExtra(EXTRA_PCT, 0)
                val notif = buildNotification(title, text, pct)
                if (intent.action == ACTION_START) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                    } else {
                        startForeground(NOTIF_ID, notif)
                    }
                } else {
                    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    manager.notify(NOTIF_ID, notif)
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun buildNotification(title: String, text: String, pct: Int): Notification {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Offline OCR model download",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                setShowBadge(false)
                enableVibration(false)
            }
            manager.createNotificationChannel(channel)
        }

        val launch = packageManager.getLaunchIntentForPackage(packageName)
        val pending = launch?.let {
            PendingIntent.getActivity(
                this,
                0,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_medication_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setSilent(true)
            .setProgress(100, pct, pct <= 0)
            .apply { if (pending != null) setContentIntent(pending) }
            .build()
    }
}
