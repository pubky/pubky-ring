import AuthenticationServices
import Foundation
import UIKit

/// Bridges AuthenticationServices credential-provider setup APIs into `PubkyPasskey.m`.
///
/// Version handling (app deployment target is iOS 15.1):
/// - iOS 18.0+: `ASSettingsHelper.requestToTurnOnCredentialProviderExtension()` presents the in-app
///   system prompt without leaving Ring.
/// - iOS 17.0-17.x: `ASSettingsHelper.openCredentialProviderAppSettings()` opens iOS Settings at
///   AutoFill / Password Options.
/// - Older iOS: falls back to `UIApplication.openSettingsURLString`.
@objc(PubkyPasskeySettingsBridge)
final class PubkyPasskeySettingsBridge: NSObject {
  @objc(requestEnableProviderWithCompletion:)
  static func requestEnableProvider(
    completion: @escaping @Sendable (NSNumber?, Bool) -> Void
  ) {
    Task { @MainActor in
      if #available(iOS 18.0, *) {
        let enabled = await ASSettingsHelper.requestToTurnOnCredentialProviderExtension()
        completion(NSNumber(value: enabled), false)
        return
      }
      let opened = await openSettings()
      completion(nil, opened)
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
  private static func openSettings() async -> Bool {
    if #available(iOS 17.0, *) {
      do {
        try await ASSettingsHelper.openCredentialProviderAppSettings()
        return true
      } catch {
        return false
      }
    }
    guard let url = URL(string: UIApplication.openSettingsURLString) else {
      return false
    }
    return await UIApplication.shared.open(url, options: [:])
  }
}
