import AuthenticationServices
import Foundation
import UIKit

/// Bridges AuthenticationServices credential-provider setup APIs into `PubkyPasskey.m`.
///
/// Version handling (app deployment target is iOS 15.1):
/// - iOS 18.0+: tries `ASSettingsHelper.requestToTurnOnCredentialProviderExtension()` to show the
///   in-app prompt without leaving Ring. Because the API returns only a bare `Bool` with no error
///   or cancellation distinction (and silently returns `false` on the iOS Simulator, within the
///   10-second rate-limit window, or when the prompt cannot be shown), if the provider is still
///   disabled after re-checking `ASCredentialIdentityStore.shared.state()`, it falls back to
///   opening credential provider settings so the tap never does nothing.
/// - iOS 17.0-17.x: `ASSettingsHelper.openCredentialProviderAppSettings()` opens iOS Settings at
///   AutoFill / Password Options, falling back to `UIApplication.openSettingsURLString` on error.
/// - Older iOS: falls back to `UIApplication.openSettingsURLString`.
@objc(PubkyPasskeySettingsBridge)
final class PubkyPasskeySettingsBridge: NSObject {
  @objc(requestEnableProviderWithCompletion:)
  static func requestEnableProvider(
    completion: @escaping @Sendable (NSNumber?, Bool) -> Void
  ) {
    Task { @MainActor in
      let result = await performRequestEnable()
      completion(result.enabled.map(NSNumber.init(value:)), result.openedSettings)
    }
  }

  @objc(openProviderSettingsWithCompletion:)
  static func openProviderSettings(completion: @escaping @Sendable (Bool) -> Void) {
    Task { @MainActor in
      let opened = await openSettings()
      completion(opened)
    }
  }

  @MainActor
  private static func performRequestEnable() async -> (enabled: Bool?, openedSettings: Bool) {
    if #available(iOS 18.0, *) {
      let promptedEnabled = await ASSettingsHelper.requestToTurnOnCredentialProviderExtension()
      if promptedEnabled {
        return (true, false)
      }
      let storeState = await ASCredentialIdentityStore.shared.state()
      if storeState.isEnabled {
        NSLog(
          "[PubkyPasskey] requestToTurnOnCredentialProviderExtension returned false, but ASCredentialIdentityStore is enabled"
        )
        return (true, false)
      }
      NSLog(
        "[PubkyPasskey] requestToTurnOnCredentialProviderExtension returned false while disabled; falling back to provider settings"
      )
      let opened = await openSettings()
      return (false, opened)
    }
    let opened = await openSettings()
    return (nil, opened)
  }

  @MainActor
  private static func openSettings() async -> Bool {
    if #available(iOS 17.0, *) {
      do {
        try await ASSettingsHelper.openCredentialProviderAppSettings()
        return true
      } catch {
        NSLog(
          "[PubkyPasskey] openCredentialProviderAppSettings failed (%@); falling back to app Settings URL",
          error.localizedDescription
        )
      }
    }
    return await openAppSettingsUrl()
  }

  @MainActor
  private static func openAppSettingsUrl() async -> Bool {
    guard let url = URL(string: UIApplication.openSettingsURLString) else {
      NSLog("[PubkyPasskey] Invalid UIApplication.openSettingsURLString")
      return false
    }
    let opened = await UIApplication.shared.open(url, options: [:])
    if !opened {
      NSLog("[PubkyPasskey] UIApplication.shared.open failed for Settings URL")
    }
    return opened
  }
}
