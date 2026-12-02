import Foundation
import LocalAuthentication
import Security

/// Approves a validated request: the same work as performAuth in src/utils/pubky.ts, without
/// React Native. The pubky secret is read just in time and never leaves this function.
enum PasskeyApprover {
  enum Failure: LocalizedError {
    case secretUnavailable
    case deviceAuthFailed
    case expired
    case authFailed(String)

    var errorDescription: String? {
      switch self {
      case .secretUnavailable: return "Pubky Ring could not read this pubky's key. Open Pubky Ring and try again."
      case .deviceAuthFailed: return "Device authentication was cancelled."
      case .expired: return "This sign-in request has expired."
      case .authFailed(let message): return message
      }
    }
  }

  /// Parses the exact validated envelope URL with Rust's parseDeepLink so the consent UI displays
  /// the exact capabilities and relay that authWithCapabilities will sign.
  static func parseValidatedLink(
    url: String, expected link: PasskeyPolicy.Link, rpId: String
  ) async -> PasskeyPolicy.VerifiedDeepLink? {
    let result = await Task.detached(priority: .userInitiated) {
      parseDeepLink(url: url)
    }.value
    guard result.first?.lowercased() != "true", result.count > 1 else { return nil }
    return PasskeyPolicy.verifyParsedDeepLink(json: result[1], expected: link, rpId: rpId)
  }

  /// Returns whether the user was verified with device authentication (the UV flag).
  static func approve(
    url: String, identity: PasskeySnapshot.Identity, capabilities: String, requireDeviceAuth: Bool,
    expiresAt: UInt32, now: () -> UInt32 = { UInt32(max(0, Date().timeIntervalSince1970)) }
  ) async throws -> Bool {
    guard !PasskeyPolicy.isEnvelopeExpired(exp: expiresAt, now: now()) else {
      throw Failure.expired
    }
    var userVerified = false
    if requireDeviceAuth {
      let context = LAContext()
      do {
        userVerified = try await context.evaluatePolicy(
          .deviceOwnerAuthentication, localizedReason: "Authorise sign-in with \(identity.name)")
      } catch {
        throw Failure.deviceAuthFailed
      }
    }
    // Re-check expiry after device authentication so a slow prompt cannot sign an expired request.
    guard !PasskeyPolicy.isEnvelopeExpired(exp: expiresAt, now: now()) else {
      throw Failure.expired
    }
    // Re-verify the identity in the latest snapshot after device authentication so a
    // concurrent delete or wipe in the main app cannot be bypassed by an open consent sheet.
    guard
      let currentSnapshot = PasskeySnapshot.load(),
      let currentIdentity = currentSnapshot.identity(for: identity.pubky),
      currentIdentity.storeKey == identity.storeKey,
      currentIdentity.sourceApp == identity.sourceApp,
      let secretKey = secretKey(for: currentIdentity)
    else { throw Failure.secretUnavailable }
    let result = await Task.detached(priority: .userInitiated) {
      authWithCapabilities(url: url, secretKey: secretKey, approvedCapabilities: capabilities)
    }.value
    if result.first?.lowercased() == "true" {
      throw Failure.authFailed(result.count > 1 ? result[1] : "Pubky Ring could not approve the sign-in.")
    }
    return userVerified
  }

  /// Ring stores only the raw 64-hex signing secret in the passkey access group under
  /// "pubky-secret:<storeKey>". Mnemonics remain in Ring's private access group, which this
  /// extension has no entitlement to read.
  /// Adopted identities live in the shared group under "<sourceApp>:<pubky>" (SharedPubky.m)
  /// and are validated identically to src/utils/sharedPubky.ts (64 lowercase hex + derived pubky match).
  static func secretKey(for identity: PasskeySnapshot.Identity) -> String? {
    if let sourceApp = identity.sourceApp {
      guard
        let raw = readKeychain(
          service: "pubky.shared.v1", account: "\(sourceApp):\(identity.pubky)",
          group: PasskeyShared.sharedKeychainGroup),
        PasskeyShared.isValidAdoptedSecretKey(raw, expectedPubky: identity.pubky)
      else { return nil }
      return raw
    }
    guard
      let raw = readKeychain(
        service: PasskeyShared.pubkySecretService(for: identity.storeKey), account: nil,
        group: PasskeyShared.passkeyKeychainGroup),
      PasskeyShared.isValidOwnedSecretKey(raw, expectedPubky: identity.pubky)
    else { return nil }
    return raw
  }

  private static func readKeychain(service: String, account: String?, group: String) -> String? {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccessGroup as String: group,
      kSecAttrSynchronizable as String: false,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    if let account { query[kSecAttrAccount as String] = account }
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
      return nil
    }
    return String(data: data, encoding: .utf8)
  }
}
