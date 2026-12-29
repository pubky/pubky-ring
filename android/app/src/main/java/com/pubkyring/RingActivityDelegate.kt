package to.pubkyring

import com.facebook.react.ReactActivity
import com.facebook.react.defaults.DefaultReactActivityDelegate

/**
 * Android can resume Ring and a consent sheet together in split screen. Their shared ReactHost
 * expects one current activity and a matching pause before a different activity takes over.
 */
open class RingActivityDelegate(activity: ReactActivity, mainComponentName: String) :
    DefaultReactActivityDelegate(activity, mainComponentName) {
  private companion object {
    // Activity callbacks run on the main thread. The last resumed or focused window owns React.
    val resumed = mutableListOf<RingActivityDelegate>()
  }

  override fun onResume() = claimHost()

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    // Switching panes can change focus without another Android resume.
    if (hasFocus && this in resumed) claimHost()
    if (resumed.lastOrNull() === this) super.onWindowFocusChanged(hasFocus)
  }

  private fun claimHost() {
    if (resumed.lastOrNull() === this) return
    resumed.lastOrNull()?.pauseHost()
    resumed.remove(this)
    resumed.add(this)
    resumeHost()
  }

  override fun onPause() {
    val wasCurrent = resumed.lastOrNull() === this
    resumed.remove(this)
    if (wasCurrent) {
      pauseHost()
      resumed.lastOrNull()?.resumeHost()
    }
  }

  private fun pauseHost() = super.onPause()
  private fun resumeHost() = super.onResume()
}
