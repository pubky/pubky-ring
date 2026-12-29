package to.pubkyring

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

  // Add this override to fix the fragment restoration issue
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(null)
  }
}
