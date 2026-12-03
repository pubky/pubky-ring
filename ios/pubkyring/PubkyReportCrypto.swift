import CryptoKit
import Foundation

/// CryptoKit HKDF-SHA256 + AES-256-GCM sealing for encrypted `passkeyReady` hints in the main
/// iOS app target (`PubkyPasskey.m`), compatible with the app's iOS 15.1 deployment target with
/// zero new dependencies.
///
/// Encrypted passkey refusal reports on iOS are handled natively inside the Credential Provider
/// extension (`ios/PubkyRingCredentialProvider/PasskeyReport.swift` using `CryptoKit.HPKE`)
/// because the main app never mounts the Android-only `PubkyPasskeyConsent` surface.
///
/// Hint wire format: `0x01` (version) || `nonce` (12 bytes) || `ciphertext` (2 bytes) || `tag` (16 bytes).
/// Twin of `android/app/src/main/java/com/pubkyring/passkey/PubkyReportCrypto.kt` and
/// `scripts/passkey/protocol-reference.js`.
enum PubkyReportCrypto {
  static let hintVersion: UInt8 = 1
  static let hintSecretLength = 32
  static let hintGcmNonceLength = 12
  static let hintBodyLength = 1 + hintGcmNonceLength + 2 + 16

  private static let hintKeyInfo = Data("pubky-ring-passkey-hint-v1/key".utf8)
  private static let hintAad = Data("pubky-ring-passkey-hint-v1/aad".utf8)

  static func decodeBase64Url(_ value: String) -> Data? {
    guard !value.isEmpty else { return nil }
    var stripped = value
    var padCount = 0
    while stripped.hasSuffix("=") {
      stripped.removeLast()
      padCount += 1
      if padCount > 2 { return nil }
    }
    guard !stripped.isEmpty, stripped.count % 4 != 1 else { return nil }
    if padCount > 0 && (stripped.count + padCount) % 4 != 0 { return nil }
    guard stripped.unicodeScalars.allSatisfy({ scalar in
      (scalar >= "A" && scalar <= "Z")
        || (scalar >= "a" && scalar <= "z")
        || (scalar >= "0" && scalar <= "9")
        || scalar == "-"
        || scalar == "_"
    }) else { return nil }
    var base64 = stripped
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    while base64.count % 4 != 0 { base64.append("=") }
    return Data(base64Encoded: base64)
  }

  /// Seals the fixed-size `passkeyReady` hint payload under a key derived from the 32-byte
  /// relay `secret` using CryptoKit HKDF-SHA256 + AES-256-GCM with a fresh random 12-byte GCM nonce.
  /// Wire format: `0x01` (version) || `nonce` (12 bytes) || `ciphertext` (2 bytes) || `tag` (16 bytes) = 31 bytes.
  static func sealPasskeyReadyHint(
    secretRaw: Data,
    passkeyReady: Bool
  ) -> Data? {
    sealPasskeyReadyHint(secretRaw: secretRaw, passkeyReady: passkeyReady, nonce: AES.GCM.Nonce())
  }

  static func sealPasskeyReadyHintBase64(
    secretBase64Url: String,
    passkeyReady: Bool
  ) -> String? {
    guard let secretRaw = decodeBase64Url(secretBase64Url),
      let sealed = sealPasskeyReadyHint(secretRaw: secretRaw, passkeyReady: passkeyReady)
    else { return nil }
    return sealed.base64EncodedString()
  }

  private static func sealPasskeyReadyHint(
    secretRaw: Data,
    passkeyReady: Bool,
    nonce: AES.GCM.Nonce
  ) -> Data? {
    guard secretRaw.count == hintSecretLength else { return nil }
    do {
      let key = HKDF<SHA256>.deriveKey(
        inputKeyMaterial: SymmetricKey(data: secretRaw),
        salt: Data(),
        info: hintKeyInfo,
        outputByteCount: 32)
      let plaintext = Data([hintVersion, passkeyReady ? 0x01 : 0x00])
      let sealedBox = try AES.GCM.seal(
        plaintext, using: key, nonce: nonce, authenticating: hintAad)
      var out = Data([hintVersion])
      out.reserveCapacity(hintBodyLength)
      out.append(nonce.withUnsafeBytes { Data($0) })
      out.append(sealedBox.ciphertext)
      out.append(sealedBox.tag)
      guard out.count == hintBodyLength else { return nil }
      return out
    } catch {
      return nil
    }
  }

  #if DEBUG
  /// Deterministic test-only entry point for cross-platform vector verification.
  /// Compiled out of release builds so production callers can never choose a GCM nonce.
  static func sealPasskeyReadyHintForTesting(
    secretRaw: Data,
    passkeyReady: Bool,
    gcmNonce: Data
  ) -> Data? {
    guard gcmNonce.count == hintGcmNonceLength,
      let nonce = try? AES.GCM.Nonce(data: gcmNonce)
    else { return nil }
    return sealPasskeyReadyHint(secretRaw: secretRaw, passkeyReady: passkeyReady, nonce: nonce)
  }

  static func sealPasskeyReadyHintBase64ForTesting(
    secretBase64Url: String,
    passkeyReady: Bool,
    gcmNonce: Data
  ) -> String? {
    guard let secretRaw = decodeBase64Url(secretBase64Url),
      let sealed = sealPasskeyReadyHintForTesting(
        secretRaw: secretRaw, passkeyReady: passkeyReady, gcmNonce: gcmNonce)
    else { return nil }
    return sealed.base64EncodedString()
  }
  #endif
}

#if canImport(ObjectiveC)
@objc(PubkyReportCryptoBridge)
final class PubkyReportCryptoBridge: NSObject {
  @objc(sealPasskeyReadyHintWithSecretBase64Url:passkeyReady:)
  static func sealPasskeyReadyHint(
    secretBase64Url: String?,
    passkeyReady: Bool
  ) -> String? {
    guard let secretBase64Url else { return nil }
    return PubkyReportCrypto.sealPasskeyReadyHintBase64(
      secretBase64Url: secretBase64Url,
      passkeyReady: passkeyReady)
  }
}
#endif
