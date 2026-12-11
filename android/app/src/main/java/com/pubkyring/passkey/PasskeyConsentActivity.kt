package to.pubkyring.passkey

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import androidx.credentials.GetCredentialResponse
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialUnknownException
import androidx.credentials.provider.PendingIntentHandler
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Hosts the PubkyPasskeyConsent React Native surface (src/passkey/PasskeyConsentRoot.tsx)
 * inside the Credential Manager flow. Not exported: only the system's PendingIntent opens it.
 */
class PasskeyConsentActivity : ReactActivity() {
  private data class Pending(
      val requestId: String,
      val rpId: String,
      val pubky: String,
      val clientDataHash: ByteArray,
  )

  @Volatile private var pending: Pending? = null
  private var launchOptions: Bundle? = null
  /** Set when the caller failed the origin check: the surface only reports the refusal. */
  @Volatile private var refusal: String? = null
  private val finished = AtomicBoolean(false)

  override fun getMainComponentName(): String = COMPONENT_NAME

  override fun createReactActivityDelegate(): ReactActivityDelegate =
      object : DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled) {
        override fun getLaunchOptions(): Bundle? = this@PasskeyConsentActivity.launchOptions
      }

  private val layoutFilterListener =
      ViewTreeObserver.OnGlobalLayoutListener { applyTapjackingFilter(window.decorView) }

  override fun onCreate(savedInstanceState: Bundle?) {
    val error = prepare()
    if (error == null) {
      pending?.requestId?.let { register(it, this) }
    }
    super.onCreate(null)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      window.setHideOverlayWindows(true)
    }
    applyTapjackingFilter(window.decorView)
    window.decorView.viewTreeObserver.addOnGlobalLayoutListener(layoutFilterListener)
    if (error != null) {
      Log.w(TAG, "Refusing passkey request: $error")
      finishWithError(error, cancelled = false)
    }
  }

  override fun onDestroy() {
    pending?.requestId?.let { unregister(it, this) }
    window.decorView.viewTreeObserver.removeOnGlobalLayoutListener(layoutFilterListener)
    super.onDestroy()
  }

  override fun onContentChanged() {
    super.onContentChanged()
    applyTapjackingFilter(window.decorView)
  }

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    if (isTouchObscured(ev)) {
      Log.w(TAG, "Blocked obscured touch on passkey consent")
      return true
    }
    return super.dispatchTouchEvent(ev)
  }

  private fun isTouchObscured(ev: MotionEvent): Boolean {
    val flags = ev.flags
    if ((flags and MotionEvent.FLAG_WINDOW_IS_OBSCURED) != 0) return true
    return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
        (flags and MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED) != 0
  }

  /**
   * Marks the consent window and every attached control (including SwipeToConfirm) with
   * filterTouchesWhenObscured so touches cannot pass through an overlay.
   */
  private fun applyTapjackingFilter(view: View) {
    if (!view.filterTouchesWhenObscured) {
      view.filterTouchesWhenObscured = true
    }
    if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        applyTapjackingFilter(view.getChildAt(i))
      }
    }
  }

  /** Returns an error message, or null once [pending] and [launchOptions] are set. */
  private fun prepare(): String? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return "Unsupported Android version"
    val request = PendingIntentHandler.retrieveProviderGetCredentialRequest(intent) ?: return "Missing request"
    val pubky = intent.getStringExtra(EXTRA_PUBKY) ?: return "Missing pubky"
    val option =
        request.credentialOptions.filterIsInstance<GetPublicKeyCredentialOption>().firstOrNull()
            ?: return "Not a passkey request"
    val parsed = PubkyWebAuthn.parseRequest(option.requestJson) ?: return "Malformed request"
    if (!PubkyWebAuthn.isPubkyEnvelope(parsed.challenge)) return "Not a Pubky request"
    val clientDataHash = option.clientDataHash ?: return "Missing clientDataHash"
    val origin =
        try {
          request.callingAppInfo.getOrigin(privilegedBrowsers())
        } catch (e: Exception) {
          Log.w(TAG, "Origin check failed", e)
          null
        }
    val originHost = origin?.let { Uri.parse(it).host }
    // A refused caller still reaches the surface, which tells the page why before ending the request.
    refusal =
        when {
          origin == null -> "browser_not_allowed"
          originHost == null -> "origin_mismatch"
          else -> null
        }
    refusal?.let { Log.w(TAG, "Refusing passkey request: $it") }
    val requestId = UUID.randomUUID().toString()
    pending = Pending(requestId, parsed.rpId, pubky, clientDataHash)
    launchOptions =
        Bundle().apply {
          putString("requestId", requestId)
          putString("rpId", parsed.rpId)
          originHost?.let { putString("originHost", it) }
          putString("envelope", PubkyWebAuthn.encodeBase64Url(parsed.challenge))
          putString("pubky", pubky)
          refusal?.let { putString("refusal", it) }
        }
    return null
  }

  private fun privilegedBrowsers(): String =
      assets.open(PRIVILEGED_BROWSERS_ASSET).bufferedReader().use { it.readText() }

  fun complete(requestId: String, pubky: String, userVerified: Boolean): Boolean {
    val request = pending ?: return false
    if (finished.get() ||
        isFinishing ||
        isDestroyed ||
        refusal != null ||
        request.requestId != requestId ||
        request.pubky != pubky) {
      return false
    }
    // Re-check the snapshot so a concurrently deleted or wiped identity cannot complete an assertion.
    if (!PasskeySnapshotStore(this).hasIdentity(pubky)) return false
    val credentialId = PubkyWebAuthn.credentialId(request.rpId, pubky)
    val authenticatorData = PubkyWebAuthn.authenticatorData(request.rpId, userVerified)
    val signature = CeremonyKeyStore.sign(this, pubky, credentialId, authenticatorData, request.clientDataHash)
    val json = PubkyWebAuthn.assertionJson(credentialId, authenticatorData, signature, pubky)
    val result = Intent()
    PendingIntentHandler.setGetCredentialResponse(result, GetCredentialResponse(PublicKeyCredential(json)))
    return finishWith(result)
  }

  /** A refusal ends as a failure (NotReadableError in Chrome), anything else as a cancellation (NotAllowedError). */
  fun cancel(requestId: String, message: String, refused: Boolean): Boolean {
    if (finished.get() || isFinishing || isDestroyed || pending?.requestId != requestId) return false
    return finishWithError(message, cancelled = !refused)
  }

  fun matches(requestId: String): Boolean = pending?.requestId == requestId

  private fun finishWithError(message: String, cancelled: Boolean): Boolean {
    val result = Intent()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      PendingIntentHandler.setGetCredentialException(
          result,
          if (cancelled) GetCredentialCancellationException(message) else GetCredentialUnknownException(message),
      )
    }
    return finishWith(result)
  }

  private fun finishWith(result: Intent): Boolean {
    if (!finished.compareAndSet(false, true)) return false
    pending?.requestId?.let { unregister(it, this) }
    runOnUiThread {
      if (!isFinishing && !isDestroyed) {
        setResult(RESULT_OK, result)
        finish()
      }
    }
    return true
  }

  companion object {
    const val COMPONENT_NAME = "PubkyPasskeyConsent"
    const val EXTRA_PUBKY = "to.pubkyring.passkey.PUBKY"
    private const val PRIVILEGED_BROWSERS_ASSET = "passkey_privileged_browsers.json"
    private const val TAG = "PubkyPasskey"

    private val activeRequests = ConcurrentHashMap<String, WeakReference<PasskeyConsentActivity>>()

    internal fun register(requestId: String, activity: PasskeyConsentActivity) {
      pruneClearedReferences()
      activeRequests[requestId] = WeakReference(activity)
    }

    internal fun unregister(requestId: String, activity: PasskeyConsentActivity) {
      val current = activeRequests[requestId] ?: return
      val target = current.get()
      if (target == null || target === activity) {
        activeRequests.remove(requestId, current)
      }
    }

    internal fun find(requestId: String): PasskeyConsentActivity? {
      if (requestId.isBlank()) return null
      val ref = activeRequests[requestId] ?: return null
      val activity = ref.get()
      if (activity == null || activity.isFinishing || activity.isDestroyed) {
        activeRequests.remove(requestId, ref)
        return null
      }
      return activity.takeIf { it.matches(requestId) }
    }

    private fun pruneClearedReferences() {
      for ((id, ref) in activeRequests) {
        val activity = ref.get()
        if (activity == null || activity.isFinishing || activity.isDestroyed) {
          activeRequests.remove(id, ref)
        }
      }
    }
  }
}
