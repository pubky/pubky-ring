package to.pubkyring.passkey

import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import androidx.credentials.CredentialManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.net.URL
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import to.pubkyring.R

private const val ERROR_CODE = "pubky_passkey"
private const val MAX_RELAY_POST_BODY_BYTES = 16384

/** JS bridge for the passkey provider (src/passkey/native.ts). */
class PubkyPasskeyModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

  private val relayExecutor =
      ThreadPoolExecutor(4, 4, 30L, TimeUnit.SECONDS, LinkedBlockingQueue()).apply {
        allowCoreThreadTimeOut(true)
      }

  override fun getName(): String = "PubkyPasskey"

  private val providerSupported: Boolean
    get() =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
            reactContext.resources.getBoolean(R.bool.credential_provider_supported)

  @ReactMethod
  fun writeSnapshot(json: String, promise: Promise) {
    try {
      PasskeySnapshotStore(reactContext).write(json)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject(ERROR_CODE, e)
    }
  }

  private fun isProviderEnabled(): Boolean? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || !providerSupported) return null
    return try {
      reactContext
          .getSystemService(android.credentials.CredentialManager::class.java)
          ?.isEnabledCredentialProviderService(
              ComponentName(reactContext, RingCredentialProviderService::class.java))
    } catch (e: Exception) {
      null
    }
  }

  @ReactMethod
  fun getProviderStatus(promise: Promise) {
    promise.resolve(
        Arguments.createMap().apply {
          putBoolean("supported", providerSupported)
          val enabled = isProviderEnabled()
          if (enabled == null) putNull("enabled") else putBoolean("enabled", enabled)
          putBoolean("prfSupported", providerSupported)
        },
    )
  }

  @ReactMethod
  fun openProviderSettings(promise: Promise) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        try {
          CredentialManager.create(reactContext).createSettingsPendingIntent().send()
          return promise.resolve(true)
        } catch (e: Exception) {
          val intent =
              Intent(Settings.ACTION_CREDENTIAL_PROVIDER)
                  .setData(Uri.parse("package:${reactContext.packageName}"))
                  .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          reactContext.startActivity(intent)
          return promise.resolve(true)
        }
      }
      promise.resolve(false)
    } catch (e: Exception) {
      promise.reject(ERROR_CODE, e)
    }
  }

  private fun consentActivity(requestId: String): PasskeyConsentActivity? =
      PasskeyConsentActivity.find(requestId)
          ?: (reactContext.currentActivity as? PasskeyConsentActivity)?.takeIf {
            it.matches(requestId) && !it.isFinishing && !it.isDestroyed
          }

  @ReactMethod
  fun completeRequest(requestId: String, pubky: String, userVerified: Boolean, promise: Promise) {
    try {
      promise.resolve(consentActivity(requestId)?.complete(requestId, pubky, userVerified) ?: false)
    } catch (e: Exception) {
      promise.reject(ERROR_CODE, e)
    }
  }

  @ReactMethod
  fun cancelRequest(requestId: String, message: String, refused: Boolean, promise: Promise) {
    try {
      promise.resolve(consentActivity(requestId)?.cancel(requestId, message, refused) ?: false)
    } catch (e: Exception) {
      promise.reject(ERROR_CODE, e)
    }
  }

  @ReactMethod
  fun sealRefusalReport(
      epkBase64Url: String,
      nonceBase64Url: String,
      rpId: String,
      reason: String,
      promise: Promise,
  ) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      promise.resolve(null)
      return
    }
    try {
      val epkRaw = PubkyWebAuthn.decodeBase64Url(epkBase64Url)
      val nonce = PubkyWebAuthn.decodeBase64Url(nonceBase64Url)
      val sealed = PubkyReportCrypto.seal(epkRaw, nonce, rpId, reason)
      promise.resolve(Base64.encodeToString(sealed, Base64.NO_WRAP))
    } catch (e: Exception) {
      // Fail closed: callers never fall back to sending plaintext reports.
      promise.resolve(null)
    }
  }

  @ReactMethod
  fun sealPasskeyReadyHint(
      secretBase64Url: String,
      passkeyReady: Boolean,
      promise: Promise,
  ) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      promise.resolve(null)
      return
    }
    try {
      val secretRaw = PubkyWebAuthn.decodeBase64Url(secretBase64Url)
      val sealed = PubkyReportCrypto.sealPasskeyReadyHint(secretRaw, passkeyReady)
      promise.resolve(Base64.encodeToString(sealed, Base64.NO_WRAP))
    } catch (e: Exception) {
      // Fail closed: callers never fall back to sending plaintext hints.
      promise.resolve(null)
    }
  }

  @ReactMethod
  fun postRelayBytes(url: String, bodyBase64: String, timeoutMs: Double, promise: Promise) {
    if (url.isBlank() || url.any { it <= ' ' || it.code >= 0x7f }) {
      promise.resolve(false)
      return
    }
    val parsed =
        try {
          URL(url)
        } catch (_: Exception) {
          promise.resolve(false)
          return
        }
    if (!parsed.protocol.equals("https", ignoreCase = true) ||
        parsed.host.isNullOrBlank() ||
        parsed.userInfo != null ||
        parsed.query != null ||
        parsed.ref != null) {
      promise.resolve(false)
      return
    }
    val body =
        try {
          Base64.decode(bodyBase64, Base64.DEFAULT)
        } catch (_: Exception) {
          promise.resolve(false)
          return
        }
    if (body.isEmpty() || body.size > MAX_RELAY_POST_BODY_BYTES) {
      promise.resolve(false)
      return
    }
    val clampedTimeout =
        if (timeoutMs.isFinite() && timeoutMs > 0.0) {
          timeoutMs.toInt().coerceIn(100, 15_000)
        } else {
          1500
        }
    relayExecutor.execute {
      var connection: HttpsURLConnection? = null
      try {
        connection = parsed.openConnection() as? HttpsURLConnection
        if (connection == null) {
          promise.resolve(false)
          return@execute
        }
        // Never follow redirects to unchecked destinations.
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        connection.connectTimeout = clampedTimeout
        connection.readTimeout = clampedTimeout
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/octet-stream")
        connection.setFixedLengthStreamingMode(body.size)
        connection.outputStream.use { out ->
          out.write(body)
          out.flush()
        }
        val code = connection.responseCode
        promise.resolve(code in 200..299)
      } catch (_: Exception) {
        promise.resolve(false)
      } finally {
        connection?.disconnect()
      }
    }
  }

  @ReactMethod
  fun pruneIdentity(pubky: String, promise: Promise) {
    try {
      if (pubky.isBlank()) {
        promise.resolve(false)
        return
      }
      val snapshotStore = PasskeySnapshotStore(reactContext)
      CeremonyKeyStore.deleteForPubky(reactContext, pubky, snapshotStore.knownRpIds())
      PasskeyRequestCodeStore.remove(reactContext, pubky)
      snapshotStore.removeIdentity(pubky)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun clearPasskeyState(promise: Promise) {
    try {
      CeremonyKeyStore.deleteAll(reactContext)
      PasskeyRequestCodeStore.clear(reactContext)
      PasskeySnapshotStore(reactContext).clearIdentities()
      promise.resolve(true)
    } catch (e: Exception) {
      promise.resolve(false)
    }
  }
}
