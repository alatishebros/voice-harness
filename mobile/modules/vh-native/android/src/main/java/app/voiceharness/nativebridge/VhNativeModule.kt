package app.voiceharness.nativebridge

import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.util.Base64
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.nio.charset.StandardCharsets
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

class VhNativeModule : Module() {
  private var didMuteNotif = false
  private var didMuteSys = false

  override fun definition() = ModuleDefinition {
    Name("VhNative")

    // Hardware/native OpenSSL PBKDF2-HMAC-SHA256 (~18ms for 100k iterations instead of ~60s on Hermes)
    AsyncFunction("pbkdf2Sha256Base64") { password: String, salt: String, iterations: Int, keyLen: Int ->
      val saltBytes = salt.toByteArray(StandardCharsets.UTF_8)
      val outBits = maxOf(8, minOf(keyLen, 128) * 8)
      val spec = PBEKeySpec(password.toCharArray(), saltBytes, maxOf(1, iterations), outBits)
      try {
        val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
        val derived = factory.generateSecret(spec).encoded
        Base64.encodeToString(derived, Base64.NO_WRAP)
      } finally {
        spec.clearPassword()
      }
    }

    Function("consumePendingSummon") {
      null
    }

    AsyncFunction("startAndroidWakeService") { agentName: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      val intent = Intent(ctx, VhWakeForegroundService::class.java).apply {
        putExtra(VhWakeForegroundService.EXTRA_AGENT_NAME, agentName)
      }
      try {
        ContextCompat.startForegroundService(ctx, intent)
        true
      } catch (_: Throwable) {
        false
      }
    }

    AsyncFunction("stopAndroidWakeService") {
      val ctx = appContext.reactContext ?: return@AsyncFunction true
      try {
        ctx.stopService(Intent(ctx, VhWakeForegroundService::class.java))
      } catch (_: Throwable) {
      }
      true
    }

    Function("isAndroidWakeServiceRunning") {
      VhWakeForegroundService.isRunning
    }

    // Suppresses Android's SpeechRecognizer start/stop chime during background Always-On restarts
    Function("setAndroidRecognizerBeepMuted") { muted: Boolean ->
      val ctx = appContext.reactContext
      val am = ctx?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      if (am != null) {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (muted) {
              if (!am.isStreamMute(AudioManager.STREAM_NOTIFICATION)) {
                am.adjustStreamVolume(AudioManager.STREAM_NOTIFICATION, AudioManager.ADJUST_MUTE, 0)
                didMuteNotif = true
              }
              if (!am.isStreamMute(AudioManager.STREAM_SYSTEM)) {
                am.adjustStreamVolume(AudioManager.STREAM_SYSTEM, AudioManager.ADJUST_MUTE, 0)
                didMuteSys = true
              }
            } else {
              if (didMuteNotif) {
                am.adjustStreamVolume(AudioManager.STREAM_NOTIFICATION, AudioManager.ADJUST_UNMUTE, 0)
                didMuteNotif = false
              }
              if (didMuteSys) {
                am.adjustStreamVolume(AudioManager.STREAM_SYSTEM, AudioManager.ADJUST_UNMUTE, 0)
                didMuteSys = false
              }
            }
          }
        } catch (_: Throwable) {
          // Ignore Do-Not-Disturb policy restrictions cleanly
        }
      }
      Unit
    }

    Function("bringAppToFront") {
      val ctx = appContext.reactContext
      if (ctx != null) {
        try {
          val intent = Intent(Intent.ACTION_VIEW, Uri.parse("voiceharness://listen")).apply {
            setPackage(ctx.packageName)
            addFlags(
              Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
            )
          }
          ctx.startActivity(intent)
        } catch (_: Throwable) {
        }
      }
      Unit
    }
  }
}
