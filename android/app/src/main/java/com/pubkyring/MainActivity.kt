package to.pubkyring

import android.content.Intent
import android.os.Bundle
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "pubkyring"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

  // Add this override to fix the fragment restoration issue
  override fun onCreate(savedInstanceState: Bundle?) {
    // Recreated, or opened from the recent apps, the activity gets the intent of its first start
    // again. The link in it was handled then.
    val flags = intent?.flags ?: 0
    val isOldIntent = flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
    if (savedInstanceState != null || isOldIntent) {
      intent = intent?.let { Intent(it).setData(null) }
    }
    super.onCreate(null)
  }

  // A link that has Android recreate the activity comes here before JavaScript listens for links.
  // JavaScript then reads it from the intent.
  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    super.onNewIntent(intent)
  }
}
