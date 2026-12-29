import CryptoKit
import Foundation

/// Compiled into both the app (PubkyPasskeyModule) and the credential provider extension.
enum PasskeyShared {
  static let snapshotFileName = "passkey_snapshot.json"
  static let registeredRpIdsKey = "passkey.registeredRpIds"
  static let seenNoncesKey = "passkey.seenNonces"

  /// App Group shared by the app and the extension, from `RING_APP_GROUP` in ios/Config/Signing.xcconfig.
  static var appGroup: String? {
    (Bundle.main.object(forInfoDictionaryKey: "PubkyAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 }
  }

  /// Team prefix including the trailing dot, for example "ABCDE12345.".
  static var appIdentifierPrefix: String {
    Bundle.main.object(forInfoDictionaryKey: "AppIdentifierPrefix") as? String ?? ""
  }

  /// Secret-only keychain group shared between Ring and the credential provider extension.
  /// Holds only per-pubky signing secrets ("pubky-secret:<storeKey>") and ceremony keys;
  /// mnemonics and session secrets stay in Ring's private group, which the extension cannot access.
  static var passkeyKeychainGroup: String { "\(appIdentifierPrefix)app.pubkyring.passkey" }

  /// Keychain service name for a Ring-owned pubky's signing secret key.
  static func pubkySecretService(for storeKey: String) -> String { "pubky-secret:\(storeKey)" }

  /// Pubky Ed25519 secret keys are 32 bytes encoded as 64 ASCII hex characters.
  /// Rejects legacy JSON payloads containing mnemonics or any malformed data.
  static func isValidSecretKey(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { byte in
      (byte >= 0x30 && byte <= 0x39)
        || (byte >= 0x41 && byte <= 0x46)
        || (byte >= 0x61 && byte <= 0x66)
    }
  }

  /// Adopted secrets from pubky.shared.v1 must match src/utils/sharedPubky.ts (/^[0-9a-f]{64}$/).
  static func isValidLowercaseSecretKey(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { byte in
      (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66)
    }
  }

  private static let z32Alphabet = Array("ybndrfg8ejkmcpqxot1uwisza345h769".utf8)

  private static func hexDecode(_ hex: String) -> Data? {
    let bytes = Array(hex.utf8)
    guard bytes.count % 2 == 0 else { return nil }
    var out = Data()
    out.reserveCapacity(bytes.count / 2)
    func nibble(_ b: UInt8) -> UInt8? {
      switch b {
      case 0x30...0x39: return b - 0x30
      case 0x41...0x46: return b - 0x41 + 10
      case 0x61...0x66: return b - 0x61 + 10
      default: return nil
      }
    }
    var i = 0
    while i < bytes.count {
      guard let hi = nibble(bytes[i]), let lo = nibble(bytes[i + 1]) else { return nil }
      out.append((hi << 4) | lo)
      i += 2
    }
    return out
  }

  static func z32Encode(_ data: Data) -> String {
    var out: [UInt8] = []
    out.reserveCapacity((data.count * 8 + 4) / 5)
    var bits = 0
    var value = 0
    for byte in data {
      value = (value << 8) | Int(byte)
      bits += 8
      while bits >= 5 {
        bits -= 5
        out.append(z32Alphabet[(value >> bits) & 0x1F])
      }
    }
    if bits > 0 {
      out.append(z32Alphabet[(value << (5 - bits)) & 0x1F])
    }
    return String(decoding: out, as: UTF8.self)
  }

  /// Derives the canonical z-base-32 Ed25519 public key from a 64-hex secret key.
  static func derivePubky(fromSecretKeyHex secretKeyHex: String) -> String? {
    guard isValidSecretKey(secretKeyHex),
      let seed = hexDecode(secretKeyHex),
      let privateKey = try? Curve25519.Signing.PrivateKey(rawRepresentation: seed)
    else { return nil }
    return z32Encode(privateKey.publicKey.rawRepresentation)
  }

  /// Defence-in-depth parity with src/utils/sharedPubky.ts getExternalSecretKey:
  /// requires 64 lowercase hex characters and confirms the derived public key matches expectedPubky.
  static func isValidAdoptedSecretKey(_ value: String, expectedPubky: String) -> Bool {
    guard isValidLowercaseSecretKey(value) else { return false }
    return derivePubky(fromSecretKeyHex: value) == expectedPubky
  }

  /// Confirms a Ring-owned signing secret is valid 64-char hex and derives `expectedPubky`.
  /// Prevents the extension from signing with a mismatched or stale keychain item.
  static func isValidOwnedSecretKey(_ value: String, expectedPubky: String) -> Bool {
    guard isValidSecretKey(value) else { return false }
    return derivePubky(fromSecretKeyHex: value) == expectedPubky
  }

  static func canonicalPubky(_ pubky: String) -> String {
    pubky.hasPrefix("pk:") ? String(pubky.dropFirst(3)) : pubky
  }

  /// Cross-app group shared with Bitkit (see SharedPubky.m).
  static var sharedKeychainGroup: String { "\(appIdentifierPrefix)pubky.shared" }

  static var containerURL: URL? {
    appGroup.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
  }

  static var defaults: UserDefaults? { appGroup.flatMap { UserDefaults(suiteName: $0) } }

  /// SHA-256("pubky-ring-credential-v1" || 0 || rpId || 0 || pubky), first 16 bytes. Same as Android.
  static func credentialId(rpId: String, pubky: String) -> Data {
    var input = Data("pubky-ring-credential-v1".utf8)
    input.append(0)
    input.append(Data(rpId.utf8))
    input.append(0)
    input.append(Data(pubky.utf8))
    return Data(SHA256.hash(data: input).prefix(16))
  }

  static func shortPubky(_ pubky: String) -> String {
    pubky.count <= 12 ? pubky : "\(pubky.prefix(6))…\(pubky.suffix(6))"
  }

  static let maxRegisteredRpIdsPerPubky = 20
  static let registeredRpIdLifetimeSeconds: TimeInterval = 90 * 24 * 60 * 60

  /// Normalises an rpId for storage and comparison: trims whitespace, lowercases, and drops a trailing dot.
  static func normaliseRpId(_ rpId: String) -> String? {
    var trimmed = rpId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if trimmed.hasSuffix(".") { trimmed.removeLast() }
    guard !trimmed.isEmpty, trimmed.count <= 253 else { return nil }
    return trimmed
  }

  /// Display name stored on ASPasskeyCredentialIdentity entries, matching PubkyPasskey.m's syncIdentities.
  static func credentialUserName(for identity: PasskeySnapshot.Identity) -> String {
    identity.name.isEmpty ? shortPubky(identity.pubky) : identity.name
  }

  /// rpIds the user registered Ring for with navigator.credentials.create() or "Remember this site", per pubky.
  /// Stored as `[pubky: [rpId: unixTimestampSeconds]]`; reads legacy `[pubky: [rpId]]` arrays too.
  /// Expired entries (> 90 days) are filtered out and each pubky is capped at 20 most-recent entries.
  static func registeredRpIds(
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) -> [String: [String]] {
    let entries = registeredRpIdEntries(now: now, defaults: defaults)
    return entries.mapValues { map in
      map.sorted { lhs, rhs in
        if lhs.value != rhs.value { return lhs.value > rhs.value }
        return lhs.key < rhs.key
      }
      .prefix(maxRegisteredRpIdsPerPubky)
      .map(\.key)
      .sorted()
    }
  }

  /// Returns true when `rpId` is currently registered, unexpired, and within the 20-rpId cap for `pubky`.
  static func isRegisteredRpId(
    _ rpId: String,
    pubky: String,
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) -> Bool {
    let canonical = canonicalPubky(pubky)
    guard !canonical.isEmpty, let normalised = normaliseRpId(rpId) else { return false }
    let active = registeredRpIds(now: now, defaults: defaults)[canonical] ?? []
    return active.contains { normaliseRpId($0) == normalised }
  }

  static func addRegisteredRpId(
    _ rpId: String,
    pubky: String,
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) {
    let canonical = canonicalPubky(pubky)
    guard !canonical.isEmpty, let trimmed = normaliseRpId(rpId) else { return }
    var all = registeredRpIdEntries(now: now, defaults: defaults)
    var perPubky = all[canonical] ?? [:]
    perPubky[trimmed] = now
    if perPubky.count > maxRegisteredRpIdsPerPubky {
      let kept = perPubky.sorted { lhs, rhs in
        if lhs.value != rhs.value { return lhs.value > rhs.value }
        return lhs.key < rhs.key
      }.prefix(maxRegisteredRpIdsPerPubky)
      perPubky = Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) })
    }
    all[canonical] = perPubky
    defaults?.set(all, forKey: registeredRpIdsKey)
  }

  /// Removes a single registered rpId for `pubky` whilst preserving valid entries
  /// (90-day expiry) for that pubky and every other pubky.
  static func removeRegisteredRpId(
    _ rpId: String,
    forPubky pubky: String,
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) {
    let canonical = canonicalPubky(pubky)
    guard !canonical.isEmpty, let normalised = normaliseRpId(rpId) else { return }
    var all = registeredRpIdEntries(now: now, defaults: defaults)
    var changed = false
    for key in Set([pubky, canonical, "pk:\(canonical)"]) {
      guard var perPubky = all[key] else { continue }
      let matches = perPubky.keys.filter { normaliseRpId($0) == normalised }
      guard !matches.isEmpty else { continue }
      changed = true
      for match in matches {
        perPubky.removeValue(forKey: match)
      }
      if perPubky.isEmpty {
        all.removeValue(forKey: key)
      } else {
        all[key] = perPubky
      }
    }
    guard changed else { return }
    if all.isEmpty {
      defaults?.removeObject(forKey: registeredRpIdsKey)
    } else {
      defaults?.set(all, forKey: registeredRpIdsKey)
    }
  }

  /// Prunes all registered rpIds for a deleted identity whilst preserving valid entries
  /// (20-rpId cap and 90-day expiry) for every remaining identity.
  static func removeRegisteredRpIds(
    forPubky pubky: String,
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) {
    let canonical = canonicalPubky(pubky)
    guard !canonical.isEmpty else { return }
    var all = registeredRpIdEntries(now: now, defaults: defaults)
    all.removeValue(forKey: pubky)
    all.removeValue(forKey: canonical)
    all.removeValue(forKey: "pk:\(canonical)")
    if all.isEmpty {
      defaults?.removeObject(forKey: registeredRpIdsKey)
    } else {
      defaults?.set(all, forKey: registeredRpIdsKey)
    }
  }

  /// Clears all per-identity registered rpIds on wipe whilst leaving replay nonces intact.
  static func clearRegisteredRpIds(defaults: UserDefaults? = PasskeyShared.defaults) {
    defaults?.removeObject(forKey: registeredRpIdsKey)
  }

  private static func registeredRpIdEntries(
    now: TimeInterval,
    defaults: UserDefaults?
  ) -> [String: [String: TimeInterval]] {
    guard let raw = defaults?.dictionary(forKey: registeredRpIdsKey) else { return [:] }
    let cutoff = now - registeredRpIdLifetimeSeconds
    var result: [String: [String: TimeInterval]] = [:]
    for (pubky, value) in raw {
      var valid: [String: TimeInterval] = [:]
      if let dict = value as? [String: Any] {
        for (rpId, tsValue) in dict {
          if let ts = (tsValue as? NSNumber)?.doubleValue, ts >= cutoff, ts <= now + 86_400 {
            valid[rpId] = ts
          }
        }
      } else if let legacyList = value as? [String] {
        // Legacy un-timestamped entries get one lifetime window from now on upgrade.
        for rpId in legacyList.prefix(maxRegisteredRpIdsPerPubky) {
          valid[rpId] = now
        }
      }
      if !valid.isEmpty {
        result[pubky] = valid
      }
    }
    return result
  }
}

/// Decision logic for the iOS sign-in consent sheet's "Remember this site" checkbox (L7-safe).
/// Kept free of UIKit/SwiftUI/AuthenticationServices so VectorCheck exercises every rule on Linux.
enum PasskeySitePreference {
  /// Built-in known rpIds always registered by Ring (mirrors PASSKEY_KNOWN_RP_IDS defaults).
  static let defaultKnownRpIds = ["pubky.app", "staging.pubky.app"]

  struct InitialState: Equatable {
    let isVisible: Bool
    let isRemembered: Bool
    let isChecked: Bool
  }

  enum Action: Equatable {
    case none
    case remember
    case forget
  }

  /// Returns true only when `rpId` normalises to one of Ring's built-in or configured known rpIds.
  /// Excludes unknown domains (such as lookalikes) and sites remembered via "Remember this site".
  static func isKnownRpId(_ rpId: String, knownRpIds: [String]) -> Bool {
    guard let normalised = PasskeyShared.normaliseRpId(rpId) else { return false }
    let known = Set((defaultKnownRpIds + knownRpIds).compactMap(PasskeyShared.normaliseRpId))
    return known.contains(normalised)
  }

  /// Shown only when `rpId` is valid and not one of the built-in/configured known rpIds.
  static func shouldShow(rpId: String, knownRpIds: [String]) -> Bool {
    guard PasskeyShared.normaliseRpId(rpId) != nil else { return false }
    return !isKnownRpId(rpId, knownRpIds: knownRpIds)
  }

  /// Evaluates checkbox visibility and default ticked state for a validated sign-in and pubky.
  static func initialState(
    rpId: String,
    pubky: String,
    knownRpIds: [String],
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) -> InitialState {
    guard shouldShow(rpId: rpId, knownRpIds: knownRpIds) else {
      return InitialState(isVisible: false, isRemembered: false, isChecked: false)
    }
    let remembered = PasskeyShared.isRegisteredRpId(rpId, pubky: pubky, now: now, defaults: defaults)
    return InitialState(isVisible: true, isRemembered: remembered, isChecked: remembered)
  }

  /// Decides what registration update to apply after a sign-in completes.
  /// Preserves L7: returns `.none` unless the checkbox was applicable, consent was shown,
  /// and the sign-in succeeded.
  static func action(
    isVisible: Bool,
    wasRemembered: Bool,
    isChecked: Bool,
    signInSucceeded: Bool,
    consentShown: Bool = true
  ) -> Action {
    guard isVisible, signInSucceeded, consentShown else { return .none }
    if isChecked {
      return .remember
    }
    return wasRemembered ? .forget : .none
  }

  /// Applies `.remember` or `.forget` to App Group UserDefaults only if `identityExists()` confirms
  /// the pubky is still present in the latest snapshot (consistent with H060/H061/H063 guards).
  @discardableResult
  static func applyToStorage(
    action: Action,
    rpId: String,
    pubky: String,
    identityExists: () -> Bool,
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) -> Bool {
    guard action != .none, identityExists() else { return false }
    switch action {
    case .none:
      return false
    case .remember:
      PasskeyShared.addRegisteredRpId(rpId, pubky: pubky, now: now, defaults: defaults)
      return true
    case .forget:
      PasskeyShared.removeRegisteredRpId(rpId, forPubky: pubky, now: now, defaults: defaults)
      return true
    }
  }
}

/// Non-secret snapshot the app writes for the extension. Same shape as src/passkey/snapshot.ts.
struct PasskeySnapshot: Decodable {
  struct Identity: Decodable {
    let pubky: String
    let storeKey: String
    let name: String
    /// Ring's display name (getPubkyName); absent in snapshots from older app builds.
    let displayName: String?
    let sourceApp: String?
    /// Set while Ring manages this pubky; absent in snapshots from older app builds.
    let managedHere: Bool?
  }

  let version: Int
  let autoAuth: Bool
  let requireDeviceAuth: Bool
  let alwaysShowAuthDetails: Bool?
  let knownRpIds: [String]
  let identities: [Identity]

  static func load() -> PasskeySnapshot? {
    guard let url = PasskeyShared.containerURL?.appendingPathComponent(PasskeyShared.snapshotFileName),
      let data = try? Data(contentsOf: url)
    else { return nil }
    return try? JSONDecoder().decode(PasskeySnapshot.self, from: data)
  }

  func identity(for pubky: String) -> Identity? {
    identities.first { $0.pubky == pubky }
  }
}

/// Replay cache for envelope nonces, kept in the App Group until each envelope expires.
/// Accesses are serialised with an NSLock so check-and-insert (tryConsume) is atomic before signing.
enum PasskeyNonceCache {
  private static let lock = NSLock()

  static func has(
    _ nonce: Data, now: UInt32 = UInt32(Date().timeIntervalSince1970), defaults: UserDefaults? = PasskeyShared.defaults
  ) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let key = Base64Url.encode(nonce)
    guard let exp = entries(from: defaults)[key] else { return false }
    return UInt64(exp) + UInt64(PasskeyPolicy.clockSkewSeconds) >= UInt64(now)
  }

  static func remember(
    _ nonce: Data, until exp: UInt32, now: UInt32 = UInt32(Date().timeIntervalSince1970),
    defaults: UserDefaults? = PasskeyShared.defaults
  ) {
    lock.lock()
    defer { lock.unlock() }
    var all = prunedEntries(now: now, defaults: defaults)
    all[Base64Url.encode(nonce)] = exp
    defaults?.set(all.mapValues { NSNumber(value: $0) }, forKey: PasskeyShared.seenNoncesKey)
  }

  /// Atomically checks and records a nonce before signing. Returns false if already seen.
  static func tryConsume(
    _ nonce: Data, until exp: UInt32, now: UInt32 = UInt32(Date().timeIntervalSince1970),
    defaults: UserDefaults? = PasskeyShared.defaults
  ) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    var all = prunedEntries(now: now, defaults: defaults)
    let key = Base64Url.encode(nonce)
    guard all[key] == nil else { return false }
    all[key] = exp
    defaults?.set(all.mapValues { NSNumber(value: $0) }, forKey: PasskeyShared.seenNoncesKey)
    return true
  }

  /// Releases a reserved nonce when device auth fails strictly before signing can start.
  static func release(
    _ nonce: Data, now: UInt32 = UInt32(Date().timeIntervalSince1970), defaults: UserDefaults? = PasskeyShared.defaults
  ) {
    lock.lock()
    defer { lock.unlock() }
    var all = prunedEntries(now: now, defaults: defaults)
    let key = Base64Url.encode(nonce)
    guard all.removeValue(forKey: key) != nil else { return }
    defaults?.set(all.mapValues { NSNumber(value: $0) }, forKey: PasskeyShared.seenNoncesKey)
  }

  private static func prunedEntries(now: UInt32, defaults: UserDefaults?) -> [String: UInt32] {
    entries(from: defaults).filter { UInt64($0.value) + UInt64(PasskeyPolicy.clockSkewSeconds) >= UInt64(now) }
  }

  private static func entries(from defaults: UserDefaults?) -> [String: UInt32] {
    let raw = defaults?.dictionary(forKey: PasskeyShared.seenNoncesKey) ?? [:]
    return raw.compactMapValues { ($0 as? NSNumber)?.uint32Value }
  }
}
