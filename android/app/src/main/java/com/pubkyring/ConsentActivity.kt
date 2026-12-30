package to.pubkyring

import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import com.facebook.react.ReactActivity

/** Protect both the passkey and link consent sheets against obscured touches. */
abstract class ConsentActivity : ReactActivity() {
  private val layoutFilterListener =
      ViewTreeObserver.OnGlobalLayoutListener { applyTapjackingFilter(window.decorView) }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(null)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      window.setHideOverlayWindows(true)
    }
    applyTapjackingFilter(window.decorView)
    window.decorView.viewTreeObserver.addOnGlobalLayoutListener(layoutFilterListener)
  }

  override fun onDestroy() {
    window.decorView.viewTreeObserver.removeOnGlobalLayoutListener(layoutFilterListener)
    super.onDestroy()
  }

  override fun onContentChanged() {
    super.onContentChanged()
    applyTapjackingFilter(window.decorView)
  }

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    if (isTouchObscured(ev)) {
      Log.w("PubkyConsent", "Blocked obscured touch on consent sheet")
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
}
