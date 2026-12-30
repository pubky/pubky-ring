package to.pubkyring

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import com.facebook.react.ReactActivityDelegate
import java.lang.ref.WeakReference
import java.util.UUID

/** A separate task so finishing consent reveals the caller, even when Ring is already open. */
class AuthLinkActivity : ConsentActivity() {
  private val options = Bundle()
  private var link: Uri? = null
  private var listening = false
  private var approving = false
  private var queued: Uri? = null

  override fun getMainComponentName() = "PubkyAuthLink"

  override fun createReactActivityDelegate(): ReactActivityDelegate =
      object : RingActivityDelegate(this@AuthLinkActivity, mainComponentName) {
        override fun getLaunchOptions() = options
        // Initialize the delegate for teardown, but only mount a sheet for a fresh request.
        override fun getMainComponentName() = if (link != null) super.getMainComponentName() else null
      }

  override fun onCreate(savedInstanceState: Bundle?) {
    // Android can restore the original launch intent even after onNewIntent replaced it.
    if (savedInstanceState == null) linkFrom(intent)?.let(::prepare)
    // Keep the consent URL out of the shared React host's initial intent.
    intent = Intent()
    super.onCreate(null)
    if (link == null) finish()
  }

  override fun onNewIntent(intent: Intent) {
    // Never broadcast the new URL to the main navigator. A fresh surface resets all
    // consent state, even for a second tap on exactly the same link.
    super.onNewIntent(Intent())
    if (isFinishing) return
    val next = linkFrom(intent) ?: return
    // It asks for nothing, so the open request stays.
    if (BARE_LINK.matches(next.toString())) return
    if (approving) {
      // Keep the current result attached to its sheet. Repeated taps need no second approval.
      if (next != link) queued = next
      return
    }
    replace(next)
  }

  private fun replace(next: Uri) {
    reactDelegate?.unloadApp()
    prepare(next)
    loadApp(mainComponentName)
  }

  private fun linkFrom(incoming: Intent): Uri? = incoming.data?.takeIf {
    incoming.action == Intent.ACTION_VIEW && (it.scheme == "pubkyauth" || it.scheme == "pubkyring")
  }

  private fun prepare(uri: Uri) {
    link = uri
    listening = false
    // Keep the URL (which may contain a secret) out of logged React launch props.
    options.putString("requestId", UUID.randomUUID().toString())
    active = WeakReference(this)
  }

  fun readLink(): String? {
    listening = true
    return link?.toString()
  }

  fun beginApproval(): Boolean {
    if (approving || !hasWindowFocus()) return false
    approving = true
    return true
  }

  fun endApproval() {
    approving = false
    val next = queued ?: return
    queued = null
    replace(next)
  }

  @Suppress("DEPRECATION")
  override fun onBackPressed() {
    // React Native's global BackHandler would also reach a mounted main navigator.
    val context = reactHost?.currentReactContext
    if (listening && context != null) {
      context.emitDeviceEvent("PubkyAuthLinkBack", options.getString("requestId"))
    } else {
      finish()
    }
  }

  fun complete(openApp: Boolean) {
    if (queued != null) return endApproval()
    if (openApp && link != null && !isFinishing) {
      startActivity(
          Intent(Intent.ACTION_VIEW, link, this, MainActivity::class.java)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      )
    }
    finish()
  }

  companion object {
    /** A link that only opens Ring: `pubkyring://` with nothing behind it. */
    private val BARE_LINK = Regex("pubkyring:/{0,3}")

    // Only one singleTask sheet. A late result must never close or forward a newer link.
    private var active = WeakReference<AuthLinkActivity>(null)

    fun find(requestId: String): AuthLinkActivity? = active.get()?.takeIf {
      !it.isFinishing && !it.isDestroyed && it.options.getString("requestId") == requestId
    }
  }
}
