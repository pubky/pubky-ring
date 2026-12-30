package to.pubkyring

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class AuthLinkModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "PubkyAuthLink"

  /**
   * Whether React Native would put an alert on a consent sheet now: it opens it on the current activity.
   * Answers at once, as JavaScript asks right before it shows one.
   */
  @ReactMethod(isBlockingSynchronousMethod = true)
  fun isConsentSheetInFront(): Boolean = context.currentActivity is ConsentActivity

  @ReactMethod
  fun takePendingLink(promise: Promise) {
    context.runOnUiQueueThread { promise.resolve(MainActivity.takePendingLink()) }
  }

  @ReactMethod
  fun readLink(requestId: String, promise: Promise) {
    context.runOnUiQueueThread { promise.resolve(AuthLinkActivity.find(requestId)?.readLink()) }
  }

  @ReactMethod
  fun beginApproval(requestId: String, promise: Promise) {
    context.runOnUiQueueThread { promise.resolve(AuthLinkActivity.find(requestId)?.beginApproval() == true) }
  }

  @ReactMethod
  fun endApproval(requestId: String) {
    context.runOnUiQueueThread { AuthLinkActivity.find(requestId)?.endApproval() }
  }

  @ReactMethod
  fun complete(requestId: String, openApp: Boolean) {
    context.runOnUiQueueThread { AuthLinkActivity.find(requestId)?.complete(openApp) }
  }
}
