package app.voiceharness.nativebridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

class VhWakeForegroundService : Service() {
  companion object {
    const val CHANNEL_ID = "vh_wake_listen_channel"
    const val NOTIF_ID = 41092
    const val EXTRA_AGENT_NAME = "agent_name"
    @Volatile
    var isRunning: Boolean = false
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val agent = intent?.getStringExtra(EXTRA_AGENT_NAME)?.trim().orEmpty().ifEmpty { "Mic" }
    ensureChannel()

    val openIntent = Intent(Intent.ACTION_VIEW, Uri.parse("voiceharness://listen")).apply {
      setPackage(packageName)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or
      (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
    val contentPi = PendingIntent.getActivity(this, 0, openIntent, pendingFlags)

    val notif: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle("Voice Harness · Always-On")
      .setContentText("Listening for \"Hey $agent\" — tap to speak")
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setContentIntent(contentPi)
      .build()

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
      } else {
        startForeground(NOTIF_ID, notif)
      }
      isRunning = true
    } catch (_: Throwable) {
      isRunning = false
      stopSelf()
    }
    return START_STICKY
  }

  override fun onDestroy() {
    isRunning = false
    super.onDestroy()
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (mgr.getNotificationChannel(CHANNEL_ID) == null) {
        val ch = NotificationChannel(
          CHANNEL_ID,
          "Always-On Voice Wake",
          NotificationManager.IMPORTANCE_LOW
        ).apply {
          description = "Keeps Voice Harness ready for \"Hey Mic\" from your Home Screen."
          setSound(null, null)
          enableVibration(false)
          setShowBadge(false)
        }
        mgr.createNotificationChannel(ch)
      }
    }
  }
}
