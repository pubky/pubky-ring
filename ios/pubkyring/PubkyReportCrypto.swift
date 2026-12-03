import CryptoKit
import Foundation

/// RFC 9180 HPKE Base mode (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM) sealing for
/// encrypted passkey refusal reports in the main iOS app target (`PubkyPasskey.m`).
///
/// Implemented directly from CryptoKit primitives (`Curve25519.KeyAgreement`, `HMAC<SHA256>`,
/// `AES.GCM`) so it compiles and runs at the app's iOS 15.1 deployment target (where
/// `CryptoKit.HPKE` is unavailable, as Apple introduced `HPKE` in iOS 17.0) with zero new
/// dependencies.
///
/// Wire format: `0x02` (version) || `enc` (32 bytes) || `ciphertext` || `tag` (16 bytes).
/// Twin of `ios/PubkyRingCredentialProvider/PasskeyReport.swift`,
/// `android/app/src/main/java/com/pubkyring/passkey/PubkyReportCrypto.kt`, and
/// `scripts/passkey/protocol-reference.js`.
enum PubkyReportCrypto {
  static let version: UInt8 = 2
  static let nonceLength = 16
  static let x25519KeyLength = 32
  static let hintVersion: UInt8 = 1
  static let hintSecretLength = 32
  static let hintGcmNonceLength = 12
  static let hintBodyLength = 1 + hintGcmNonceLength + 2 + 16

  private static let hpkeV1 = Data("HPKE-v1".utf8)
  private static let kemSuiteId = Data("KEM".utf8) + Data([0x00, 0x20])
  private static let hpkeSuiteId =
    Data("HPKE".utf8) + Data([0x00, 0x20, 0x00, 0x01, 0x00, 0x02])
  private static let hpkeInfo = Data("pubky-ring-webauthn-report-v1/hpke".utf8)
  private static let aadPrefix = Data("pubky-ring-webauthn-report-v1/aad".utf8)
  private static let hintKeyInfo = Data("pubky-ring-passkey-hint-v1/key".utf8)
  private static let hintAad = Data("pubky-ring-passkey-hint-v1/aad".utf8)

  /// Fixed snake_case reason codes only, so the JSON payload needs no escaping.
  static func isValidReason(_ reason: String) -> Bool {
    !reason.isEmpty
      && reason.unicodeScalars.allSatisfy {
        ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") || $0 == "_"
      }
  }

  static func encodeBase64Url(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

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

  static func reportAad(nonce: Data, rpId: String) -> Data {
    var out = aadPrefix
    out.append(0)
    out.append(nonce)
    out.append(0)
    out.append(contentsOf: rpId.utf8)
    return out
  }

  static func reportPlaintext(reason: String, nonce: Data) -> Data? {
    guard isValidReason(reason), nonce.count == nonceLength else { return nil }
    return Data("{\"v\":\(version),\"reason\":\"\(reason)\",\"nonce\":\"\(encodeBase64Url(nonce))\"}".utf8)
  }

  /// Seals the refusal payload to the request's 32-byte X25519 `epk`.
  /// Returns `0x02 || enc (32) || ciphertext || tag (16)`, or `nil` on any failure (fail closed).
  static func seal(
    epkRaw: Data,
    nonce: Data,
    rpId: String,
    reason: String,
    ephemeralSecret: Data? = nil
  ) -> Data? {
    guard epkRaw.count == x25519KeyLength,
      nonce.count == nonceLength,
      let plaintext = reportPlaintext(reason: reason, nonce: nonce)
    else { return nil }
    do {
      let recipientPublicKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: epkRaw)
      let ephemeralPrivateKey: Curve25519.KeyAgreement.PrivateKey
      if let ephemeralSecret {
        guard ephemeralSecret.count == x25519KeyLength else { return nil }
        ephemeralPrivateKey = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: ephemeralSecret)
      } else {
        ephemeralPrivateKey = Curve25519.KeyAgreement.PrivateKey()
      }
      let enc = ephemeralPrivateKey.publicKey.rawRepresentation
      guard enc.count == x25519KeyLength else { return nil }

      let agreement = try ephemeralPrivateKey.sharedSecretFromKeyAgreement(with: recipientPublicKey)
      let dh = agreement.withUnsafeBytes { Data($0) }
      // RFC 7748 section 6.1: reject all-zero shared secrets (low-order points).
      guard dh.count == x25519KeyLength, dh.reduce(UInt8(0), |) != 0 else { return nil }

      var kemContext = Data()
      kemContext.reserveCapacity(enc.count + epkRaw.count)
      kemContext.append(enc)
      kemContext.append(epkRaw)
      let eaePrk = labeledExtract(suiteId: kemSuiteId, salt: Data(), label: "eae_prk", ikm: dh)
      guard
        let sharedSecret = labeledExpand(
          suiteId: kemSuiteId, prk: eaePrk, label: "shared_secret", info: kemContext, length: 32)
      else { return nil }

      let pskIdHash = labeledExtract(suiteId: hpkeSuiteId, salt: Data(), label: "psk_id_hash", ikm: Data())
      let infoHash = labeledExtract(suiteId: hpkeSuiteId, salt: Data(), label: "info_hash", ikm: hpkeInfo)
      var keyScheduleContext = Data([0x00])
      keyScheduleContext.append(pskIdHash)
      keyScheduleContext.append(infoHash)

      let secret = labeledExtract(suiteId: hpkeSuiteId, salt: sharedSecret, label: "secret", ikm: Data())
      guard
        let key = labeledExpand(
          suiteId: hpkeSuiteId, prk: secret, label: "key", info: keyScheduleContext, length: 32),
        let baseNonce = labeledExpand(
          suiteId: hpkeSuiteId, prk: secret, label: "base_nonce", info: keyScheduleContext, length: 12)
      else { return nil }

      let aesKey = SymmetricKey(data: key)
      let gcmNonce = try AES.GCM.Nonce(data: baseNonce)
      let sealedBox = try AES.GCM.seal(
        plaintext, using: aesKey, nonce: gcmNonce, authenticating: reportAad(nonce: nonce, rpId: rpId))

      var out = Data([version])
      out.reserveCapacity(1 + enc.count + sealedBox.ciphertext.count + sealedBox.tag.count)
      out.append(enc)
      out.append(sealedBox.ciphertext)
      out.append(sealedBox.tag)
      return out
    } catch {
      return nil
    }
  }

  /// Decodes base64url inputs, seals with RFC 9180 HPKE, and returns standard base64 matching
  /// Android `PubkyPasskeyModule.sealRefusalReport` and `src/passkey/native.ts`.
  static func sealBase64(
    epkBase64Url: String,
    nonceBase64Url: String,
    rpId: String,
    reason: String,
    ephemeralSecret: Data? = nil
  ) -> String? {
    guard let epkRaw = decodeBase64Url(epkBase64Url),
      let nonce = decodeBase64Url(nonceBase64Url),
      let sealed = seal(
        epkRaw: epkRaw, nonce: nonce, rpId: rpId, reason: reason, ephemeralSecret: ephemeralSecret)
    else { return nil }
    return sealed.base64EncodedString()
  }

  /// Seals the fixed-size `passkeyReady` hint payload under a key derived from the 32-byte
  /// relay `secret` using CryptoKit HKDF-SHA256 + AES-256-GCM.
  /// Wire format: `0x01` (version) || `nonce` (12 bytes) || `ciphertext` (2 bytes) || `tag` (16 bytes) = 31 bytes.
  static func sealPasskeyReadyHint(
    secretRaw: Data,
    passkeyReady: Bool,
    gcmNonce: Data? = nil
  ) -> Data? {
    guard secretRaw.count == hintSecretLength else { return nil }
    do {
      let key = HKDF<SHA256>.deriveKey(
        inputKeyMaterial: SymmetricKey(data: secretRaw),
        salt: Data(),
        info: hintKeyInfo,
        outputByteCount: 32)
      let nonce: AES.GCM.Nonce
      if let gcmNonce {
        guard gcmNonce.count == hintGcmNonceLength else { return nil }
        nonce = try AES.GCM.Nonce(data: gcmNonce)
      } else {
        nonce = AES.GCM.Nonce()
      }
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

  static func sealPasskeyReadyHintBase64(
    secretBase64Url: String,
    passkeyReady: Bool,
    gcmNonce: Data? = nil
  ) -> String? {
    guard let secretRaw = decodeBase64Url(secretBase64Url),
      let sealed = sealPasskeyReadyHint(
        secretRaw: secretRaw, passkeyReady: passkeyReady, gcmNonce: gcmNonce)
    else { return nil }
    return sealed.base64EncodedString()
  }

  private static func hmacSha256(key: Data, data: Data) -> Data {
    let effectiveKey = key.isEmpty ? Data(count: 32) : key
    let mac = HMAC<SHA256>.authenticationCode(for: data, using: SymmetricKey(data: effectiveKey))
    return Data(mac)
  }

  private static func labeledExtract(
    suiteId: Data, salt: Data, label: String, ikm: Data
  ) -> Data {
    var labeledIkm = Data()
    labeledIkm.reserveCapacity(hpkeV1.count + suiteId.count + label.utf8.count + ikm.count)
    labeledIkm.append(hpkeV1)
    labeledIkm.append(suiteId)
    labeledIkm.append(contentsOf: label.utf8)
    labeledIkm.append(ikm)
    return hmacSha256(key: salt, data: labeledIkm)
  }

  private static func labeledExpand(
    suiteId: Data, prk: Data, label: String, info: Data, length: Int
  ) -> Data? {
    guard length > 0, length <= 255 * 32 else { return nil }
    var labeledInfo = Data()
    labeledInfo.reserveCapacity(2 + hpkeV1.count + suiteId.count + label.utf8.count + info.count)
    labeledInfo.append(UInt8((length >> 8) & 0xff))
    labeledInfo.append(UInt8(length & 0xff))
    labeledInfo.append(hpkeV1)
    labeledInfo.append(suiteId)
    labeledInfo.append(contentsOf: label.utf8)
    labeledInfo.append(info)

    var out = Data()
    out.reserveCapacity(length)
    var t = Data()
    var counter: UInt8 = 1
    while out.count < length {
      var blockInput = Data()
      blockInput.reserveCapacity(t.count + labeledInfo.count + 1)
      blockInput.append(t)
      blockInput.append(labeledInfo)
      blockInput.append(counter)
      t = hmacSha256(key: prk, data: blockInput)
      out.append(t)
      if out.count >= length { break }
      counter &+= 1
    }
    return Data(out.prefix(length))
  }
}

#if canImport(ObjectiveC)
@objc(PubkyReportCryptoBridge)
final class PubkyReportCryptoBridge: NSObject {
  @objc(sealRefusalReportWithEpkBase64Url:nonceBase64Url:rpId:reason:)
  static func sealRefusalReport(
    epkBase64Url: String?,
    nonceBase64Url: String?,
    rpId: String?,
    reason: String?
  ) -> String? {
    guard let epkBase64Url, let nonceBase64Url, let rpId, let reason else { return nil }
    return PubkyReportCrypto.sealBase64(
      epkBase64Url: epkBase64Url,
      nonceBase64Url: nonceBase64Url,
      rpId: rpId,
      reason: reason)
  }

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
