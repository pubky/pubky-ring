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
import to.pubkyring.R

private const val ERROR_CODE = "pubky_passkey"

/** JS bridge for the passkey provider (src/passkey/native.ts). */
class PubkyPasskeyModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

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
      (reactContext.currentActivity as? PasskeyConsentActivity)?.takeIf { it.matches(requestId) }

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
