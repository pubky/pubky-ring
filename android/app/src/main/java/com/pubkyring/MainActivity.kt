package to.pubkyring

import android.content.Intent
import android.os.Bundle
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate

class MainActivity : ReactActivity() {

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "pubkyring"

  override fun createReactActivityDelegate(): ReactActivityDelegate =
      RingActivityDelegate(this, mainComponentName)

  override fun onCreate(savedInstanceState: Bundle?) {
    // A restored launch intent may already have been handled by the previous instance.
    if (savedInstanceState != null && intent.action == Intent.ACTION_VIEW) intent = Intent()
    // React Native screens manage their own fragments.
    super.onCreate(null)
  }

  override fun onNewIntent(intent: Intent) {
    // Use the same handoff for a running app. Don't also broadcast the URL through Linking.
    if (intent.action == Intent.ACTION_VIEW) {
      this.intent = intent
      super.onNewIntent(Intent())
    } else {
      super.onNewIntent(intent)
    }
  }

  override fun onResume() {
    super.onResume()
    val incoming = intent
    if (incoming.action != Intent.ACTION_VIEW) return
    intent = Intent()
    // Recents can relaunch the task with its original URL even without saved state.
    if ((incoming.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
    pendingLink = incoming.dataString ?: return
    reactHost?.currentReactContext?.emitDeviceEvent("PubkyAppLinkReady", null)
  }

  companion object {
    // The shared React host can mount App before or after this activity resumes.
    // Both the mount and the event check this slot on the UI thread. Only one gets the URL.
    private var pendingLink: String? = null

    fun takePendingLink(): String? = pendingLink.also { pendingLink = null }
  }
}
