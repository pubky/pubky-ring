import CryptoKit
import Foundation

/// Tells the page why Ring refused a request, since Safari only ever gives it NotAllowedError.
/// Ring seals {"v":2,"reason":…,"nonce":…} to the request's X25519 `epk` using RFC 9180 HPKE
/// Base mode (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM) with AAD binding the
/// envelope nonce and rpId, cancels the WebAuthn ceremony first, then posts best-effort to
/// the request's relay on a channel derived from the envelope nonce.
///
/// Encryption hides refusal details from the HTTP relay and passive observers, but does NOT
/// prevent forgery because `epk` is public in the envelope; the page treats reports strictly
/// as untrusted UX hints, never as an authentication signal.
///
/// Twin of src/passkey/report.ts, PubkyReportCrypto.kt, and scripts/passkey/protocol-reference.js.
enum PasskeyReport {
  static let version: UInt8 = 2
  static let channelLabel = "pubky-ring-webauthn-report-v1/channel"
  static let hpkeInfo = Data("pubky-ring-webauthn-report-v1/hpke".utf8)
  static let aadPrefix = Data("pubky-ring-webauthn-report-v1/aad".utf8)
  static let ciphersuite = HPKE.Ciphersuite(
    kem: .Curve25519_HKDF_SHA256, kdf: .HKDF_SHA256, aead: .AES_GCM_256)
  static let timeout: TimeInterval = 1.5

  struct Prepared {
    let url: URL
    let body: Data
  }

  static func channel(nonce: Data) -> String {
    var data = Data(channelLabel.utf8)
    data.append(nonce)
    return Base64Url.encode(Data(SHA256.hash(data: data)))
  }

  static func aad(nonce: Data, rpId: String) -> Data {
    var out = aadPrefix
    out.append(0)
    out.append(nonce)
    out.append(0)
    out.append(Data(rpId.utf8))
    return out
  }

  /// Fixed snake_case reason codes only, so the JSON payload needs no escaping.
  static func isValidReason(_ reason: String) -> Bool {
    !reason.isEmpty
      && reason.unicodeScalars.allSatisfy {
        ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") || $0 == "_"
      }
  }

  static func plaintext(reason: String, nonce: Data) -> Data? {
    guard isValidReason(reason), nonce.count == PasskeyEnvelope.nonceLength else { return nil }
    return Data("{\"v\":\(version),\"reason\":\"\(reason)\",\"nonce\":\"\(Base64Url.encode(nonce))\"}".utf8)
  }

  /// Rejects non-https relays, queries/fragments, userinfo, localhost, and IP-literal hosts
  /// (IPv4 dotted-quad, numeric/hex/octal shorthands, and IPv6 literals).
  static func isAllowedRelayURL(_ relay: String) -> Bool {
    guard !relay.isEmpty,
      !relay.contains("?"),
      !relay.contains("#"),
      relay.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7f })
    else { return false }
    guard let schemeRange = relay.range(of: "://"),
      relay[..<schemeRange.lowerBound].lowercased() == "https"
    else { return false }
    let afterScheme = relay[schemeRange.upperBound...]
    let authorityEnd = afterScheme.firstIndex(of: "/") ?? afterScheme.endIndex
    let authority = afterScheme[..<authorityEnd]
    // Reject any userinfo (including empty-password `https://@host`).
    guard !authority.isEmpty, !authority.contains("@") else { return false }
    guard let components = URLComponents(string: relay),
      components.scheme?.lowercased() == "https",
      components.user == nil,
      components.password == nil,
      components.query == nil,
      components.fragment == nil,
      let rawHost = components.host,
      !rawHost.isEmpty
    else { return false }
    let host = rawHost.lowercased()
    // Reject IPv6 literals or unexpected characters.
    guard !host.contains(":"), !host.contains("["), !host.contains("]"),
      host.unicodeScalars.allSatisfy({
        ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") || $0 == "." || $0 == "-"
      })
    else { return false }
    if host.hasPrefix(".") || host.hasPrefix("-") || host.hasSuffix("-") { return false }
    let trimmed = host.hasSuffix(".") ? String(host.dropLast()) : host
    guard !trimmed.isEmpty, !trimmed.hasSuffix("."), !trimmed.contains("..") else { return false }
    if trimmed == "localhost" || trimmed.hasSuffix(".localhost") { return false }
    let labels = trimmed.split(separator: ".")
    guard let last = labels.last else { return false }
    // A DNS TLD always contains a letter; all-numeric / hex labels catch IPv4 dotted-quad
    // as well as single-integer, hex (0x...), octal, and shorthand (127.1) IPv4 literals.
    let isNumericLabel: (Substring) -> Bool = { label in
      if label.allSatisfy({ $0 >= "0" && $0 <= "9" }) { return true }
      if label.hasPrefix("0x") && label.count > 2
        && label.dropFirst(2).allSatisfy({
          ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f")
        })
      {
        return true
      }
      return false
    }
    if isNumericLabel(last) || labels.allSatisfy(isNumericLabel) { return false }
    return true
  }

  /// Validated report channel URL for a readable envelope, only when the relay URL passes
  /// strict checks and a 32-byte X25519 `epk` is present.
  static func url(envelopeBytes: Data) -> URL? {
    guard let envelope = PasskeyEnvelope.decode(envelopeBytes),
      let link = PasskeyPolicy.parseLink(envelope.url),
      let relay = link.relay,
      isAllowedRelayURL(relay),
      let epk = link.ephemeralPublicKey,
      Base64Url.decode(epk)?.count == 32
    else { return nil }
    var base = Substring(relay)
    while base.hasSuffix("/") { base = base.dropLast() }
    return URL(string: "\(base)/\(channel(nonce: envelope.nonce))")
  }

  /// Seals the refusal payload to the request's 32-byte X25519 `epk`.
  /// Wire format: 0x02 (version) || enc (32 bytes) || ciphertext || tag (16 bytes).
  static func seal(reason: String, nonce: Data, rpId: String, epkBase64Url: String) -> Data? {
    guard let epkBytes = Base64Url.decode(epkBase64Url), epkBytes.count == 32,
      let pt = plaintext(reason: reason, nonce: nonce)
    else { return nil }
    do {
      let recipientKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: epkBytes)
      var sender = try HPKE.Sender(
        recipientKey: recipientKey, ciphersuite: ciphersuite, info: hpkeInfo)
      let ct = try sender.seal(pt, authenticating: aad(nonce: nonce, rpId: rpId))
      var out = Data([version])
      out.append(sender.encapsulatedKey)
      out.append(ct)
      return out
    } catch {
      return nil
    }
  }

  /// Opens an encrypted v2 refusal report using the recipient's X25519 private key.
  /// Used by cross-platform vector verification.
  static func open(
    body: Data, nonce: Data, rpId: String, recipientPrivateKey: Curve25519.KeyAgreement.PrivateKey
  ) -> String? {
    guard body.count > 1 + 32 + 16, body[body.startIndex] == version,
      nonce.count == PasskeyEnvelope.nonceLength
    else { return nil }
    let enc = body.subdata(in: (body.startIndex + 1)..<(body.startIndex + 33))
    let ct = body.subdata(in: (body.startIndex + 33)..<body.endIndex)
    do {
      var recipient = try HPKE.Recipient(
        privateKey: recipientPrivateKey, ciphersuite: ciphersuite, info: hpkeInfo,
        encapsulatedKey: enc)
      let pt = try recipient.open(ct, authenticating: aad(nonce: nonce, rpId: rpId))
      guard let json = try JSONSerialization.jsonObject(with: pt) as? [String: Any],
        let v = json["v"] as? Int, v == Int(version),
        let reason = json["reason"] as? String, isValidReason(reason),
        let reportNonce = json["nonce"] as? String, reportNonce == Base64Url.encode(nonce)
      else { return nil }
      return reason
    } catch {
      return nil
    }
  }

  /// Synchronously validates the relay/epk and encrypts the report payload in memory so the
  /// ceremony can cancel immediately before any network I/O begins.
  static func prepare(reason: String, envelopeBytes: Data, rpId: String) -> Prepared? {
    guard let envelope = PasskeyEnvelope.decode(envelopeBytes),
      let link = PasskeyPolicy.parseLink(envelope.url),
      let relay = link.relay,
      isAllowedRelayURL(relay),
      let epk = link.ephemeralPublicKey,
      let sealed = seal(reason: reason, nonce: envelope.nonce, rpId: rpId, epkBase64Url: epk)
    else { return nil }
    var base = Substring(relay)
    while base.hasSuffix("/") { base = base.dropLast() }
    guard let url = URL(string: "\(base)/\(channel(nonce: envelope.nonce))") else { return nil }
    return Prepared(url: url, body: sealed)
  }

  static func send(_ report: Prepared) async {
    var request = URLRequest(url: report.url, timeoutInterval: timeout)
    request.httpMethod = "POST"
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    request.httpBody = report.body
    _ = try? await URLSession.shared.data(for: request)
  }
}
