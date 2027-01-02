import Foundation

/// Twin of src/passkey/policy.ts. Keep the two in step; the shared vectors in
/// __tests__/fixtures/passkey/vectors.json cover both.
enum ClientIdPolicy {
  /// cid must equal the rpId (PLAN.md section 14, decision 4).
  case exact
  /// Also accept subdomains of the rpId, for example cid staging.pubky.app at rpId pubky.app.
  case subdomain
}

enum PasskeyPolicy {
  static let clientIdPolicy: ClientIdPolicy = .exact
  static let maxLifetimeSeconds: UInt32 = 300
  static let clockSkewSeconds: UInt32 = 30

  static func isEnvelopeExpired(exp: UInt32, now: UInt32) -> Bool {
    UInt64(exp) + UInt64(clockSkewSeconds) < UInt64(now)
  }

  enum Rejection: String, Error {
    case malformed, expired, lifetime, replayed
    case unsupportedLink = "unsupported_link"
    case insecureRelay = "insecure_relay"
    case clientIdMismatch = "client_id_mismatch"
    case originMismatch = "origin_mismatch"
  }

  struct Link: Equatable {
    let route: String
    let capabilities: String?
    let clientId: String?
    let relay: String?
    let approvalFormat: String?
    let ephemeralPublicKey: String?
    let clientPublicKey: String?
    let hasSecret: Bool
    let expectedSigner: String?
    /// An app's request for Paykit access, which only Ring itself can review.
    let dispatchRequest: String?
  }

  struct Validated {
    let envelope: PasskeyEnvelope
    let link: Link
  }

  struct VerifiedDeepLink: Equatable {
    let relay: String
    let capabilities: [AuthCapability]
  }

  private struct RawDeepLinkDetails: Decodable {
    struct RawCapability: Decodable {
      let path: String
      let permission: String
    }

    let kind: String?
    let relay: String?
    let secret: String?
    let client_id: String?
    let client_public_key: String?
    let approval_format: String?
    let ephemeral_public_key: String?
    let capabilities: [RawCapability]?
  }

  static func normalise(_ host: String) -> String {
    guard !host.utf8.contains(where: { $0 <= 0x20 || $0 == 0x7F }) else { return "" }
    guard host.unicodeScalars.allSatisfy({ !CharacterSet.whitespacesAndNewlines.contains($0) }) else { return "" }
    var value = host.lowercased()
    if value.hasSuffix(".") { value.removeLast() }
    return value
  }

  static func isHostAllowed(_ host: String, rpId: String, policy: ClientIdPolicy = clientIdPolicy) -> Bool {
    let candidate = normalise(host)
    let expected = normalise(rpId)
    guard !candidate.isEmpty, !expected.isEmpty else { return false }
    if candidate == expected { return true }
    return policy == .subdomain && candidate.hasSuffix(".\(expected)")
  }

  /// Rejects non-https relays, queries/fragments, userinfo, host-less authorities (e.g. https://:443),
  /// invalid ports, localhost, and IP-literal hosts (IPv4 dotted-quad, numeric/hex/octal shorthands,
  /// and IPv6 literals). Shared by consent-time policy, mailbox discovery, and refusal reports.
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
    // Reject userinfo (including empty-password `https://@host`) and IPv6 brackets.
    guard !authority.isEmpty, !authority.contains("@"), !authority.contains("["), !authority.contains("]") else {
      return false
    }
    let authorityParts = authority.split(separator: ":", omittingEmptySubsequences: false)
    guard authorityParts.count <= 2 else { return false }
    let rawAuthorityHost = String(authorityParts[0]).lowercased()
    if authorityParts.count == 2 {
      let rawPort = authorityParts[1]
      guard !rawPort.isEmpty,
        rawPort.unicodeScalars.allSatisfy({ $0 >= "0" && $0 <= "9" }),
        let port = Int(rawPort),
        port >= 1 && port <= 65535
      else { return false }
    }
    guard let components = URLComponents(string: relay),
      components.scheme?.lowercased() == "https",
      components.user == nil,
      components.password == nil,
      components.query == nil,
      components.fragment == nil,
      let parsedHost = components.host,
      !parsedHost.isEmpty
    else { return false }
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
    let checkHost: (String) -> Bool = { candidate in
      let host = candidate.lowercased()
      guard !host.isEmpty, !host.contains(":"), !host.contains("["), !host.contains("]"),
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
      if isNumericLabel(last) || labels.allSatisfy(isNumericLabel) { return false }
      return true
    }
    return checkHost(rawAuthorityHost) && checkHost(parsedHost)
  }

  static func canonicaliseRelay(_ relay: String) -> String? {
    guard isAllowedRelayURL(relay) else { return nil }
    let afterScheme = relay.dropFirst("https://".count)
    let splitIndex = afterScheme.firstIndex { $0 == "/" || $0 == "?" || $0 == "#" } ?? afterScheme.endIndex
    var authority = String(afterScheme[..<splitIndex]).lowercased()
    if authority.hasSuffix(":443") { authority.removeLast(4) }
    guard !authority.isEmpty else { return nil }
    let rawRest = splitIndex < afterScheme.endIndex ? String(afterScheme[splitIndex...]) : ""
    let rest = rawRest.hasPrefix("/") ? rawRest : "/\(rawRest)"
    return "https://\(authority)\(rest)"
  }

  private static let z32Alphabet = Set("ybndrfg8ejkmcpqxot1uwisza345h769".utf8)
  private static let z32Tail = Set("yo".utf8)

  /// Canonical 52-char z-base-32 public key (same pattern as src/utils/expectedSigner.ts).
  static func isValidExpectedSigner(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    guard bytes.count == 52 else { return false }
    return bytes.dropLast().allSatisfy { z32Alphabet.contains($0) } && z32Tail.contains(bytes[51])
  }

  private static func hexNibble(_ byte: UInt8) -> UInt8? {
    switch byte {
    case 0x30...0x39: return byte - 0x30
    case 0x41...0x46: return byte - 0x41 + 10
    case 0x61...0x66: return byte - 0x61 + 10
    default: return nil
    }
  }

  private static func decodeStrictUTF8(_ bytes: [UInt8]) -> String? {
    var result = ""
    var iterator = bytes.makeIterator()
    var decoder = UTF8()
    while true {
      switch decoder.decode(&iterator) {
      case .scalarValue(let scalar):
        result.unicodeScalars.append(scalar)
      case .emptyInput:
        return result
      case .error:
        return nil
      }
    }
  }

  private static func decodeFormComponent(_ raw: Substring) -> String? {
    let bytes = Array(raw.utf8)
    var out: [UInt8] = []
    out.reserveCapacity(bytes.count)
    var index = 0
    while index < bytes.count {
      let byte = bytes[index]
      if byte == 0x2B {
        out.append(0x20)
        index += 1
      } else if byte == 0x25 {
        guard index + 2 < bytes.count,
          let hi = hexNibble(bytes[index + 1]),
          let lo = hexNibble(bytes[index + 2])
        else { return nil }
        out.append((hi << 4) | lo)
        index += 3
      } else {
        out.append(byte)
        index += 1
      }
    }
    return decodeStrictUTF8(out)
  }

  static func parseLink(_ url: String) -> Link? {
    // Reject ASCII controls, whitespace and fragments before splitting: url::Url::parse in Rust
    // silently strips tabs/newlines/leading-trailing whitespace and drops fragments.
    guard !url.utf8.contains(where: { $0 <= 0x20 || $0 == 0x7F || $0 == 0x23 }) else { return nil }
    guard url.hasPrefix("pubkyauth://"), let query = url.firstIndex(of: "?") else { return nil }
    var route = url[url.index(url.startIndex, offsetBy: "pubkyauth://".count)..<query]
    if route.hasSuffix("/") { route = route.dropLast() }
    guard route.utf8.allSatisfy({ $0 == 0x5F || (0x61...0x7A).contains($0) }) else { return nil }
    var params: [String: String] = [:]
    var seenKeys = Set<String>()
    for pair in url[query...].dropFirst().split(separator: "&") {
      let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      guard let key = decodeFormComponent(parts[0]),
        let value = decodeFormComponent(parts.count > 1 ? parts[1] : ""),
        !key.isEmpty
      else { return nil }
      let canonicalKey = key.lowercased()
      guard seenKeys.insert(canonicalKey).inserted else { return nil }
      params[key] = value
    }
    return Link(
      route: String(route), capabilities: params["caps"], clientId: params["cid"], relay: params["relay"],
      approvalFormat: params["af"], ephemeralPublicKey: params["epk"], clientPublicKey: params["cpk"],
      hasSecret: params["secret"] != nil, expectedSigner: params["spk"],
      dispatchRequest: params["x-pubky-dispatch-request"])
  }

  static func verifyParsedDeepLink(
    json: String, expected link: Link, rpId: String, policy: ClientIdPolicy = clientIdPolicy
  ) -> VerifiedDeepLink? {
    guard let data = json.data(using: .utf8),
      let details = try? JSONDecoder().decode(RawDeepLinkDetails.self, from: data)
    else { return nil }
    guard details.kind == "signin_grant",
      details.approval_format == "signed_approval_v1",
      details.secret == nil,
      let clientId = details.client_id, clientId == link.clientId,
      isHostAllowed(clientId, rpId: rpId, policy: policy),
      let clientPublicKey = details.client_public_key, clientPublicKey == link.clientPublicKey,
      let ephemeralPublicKey = details.ephemeral_public_key, ephemeralPublicKey == link.ephemeralPublicKey,
      let relay = details.relay, isAllowedRelayURL(relay),
      let expectedRelay = link.relay,
      let canonicalRelay = canonicaliseRelay(relay),
      let canonicalExpected = canonicaliseRelay(expectedRelay),
      canonicalRelay == canonicalExpected
    else { return nil }
    let capabilities = (details.capabilities ?? []).map {
      AuthCapability(path: $0.path, permission: $0.permission)
    }
    return VerifiedDeepLink(relay: relay, capabilities: capabilities)
  }

  static func validate(
    envelopeBytes: Data, rpId: String, now: UInt32, hasSeenNonce: (Data) -> Bool,
    policy: ClientIdPolicy = clientIdPolicy
  ) -> Result<Validated, Rejection> {
    guard let envelope = PasskeyEnvelope.decode(envelopeBytes) else { return .failure(.malformed) }
    if isEnvelopeExpired(exp: envelope.exp, now: now) { return .failure(.expired) }
    if UInt64(envelope.exp) > UInt64(now) + UInt64(maxLifetimeSeconds + clockSkewSeconds) {
      return .failure(.lifetime)
    }
    if hasSeenNonce(envelope.nonce) { return .failure(.replayed) }
    guard let link = parseLink(envelope.url) else { return .failure(.malformed) }
    if let expectedSigner = link.expectedSigner, !isValidExpectedSigner(expectedSigner) {
      return .failure(.malformed)
    }
    guard link.route == "signin_grant", link.capabilities != nil, link.approvalFormat == "v1",
      link.ephemeralPublicKey?.isEmpty == false, link.clientPublicKey?.isEmpty == false, !link.hasSecret,
      link.dispatchRequest == nil
    else { return .failure(.unsupportedLink) }
    guard let relay = link.relay, isAllowedRelayURL(relay) else { return .failure(.insecureRelay) }
    guard let clientId = link.clientId, isHostAllowed(clientId, rpId: rpId, policy: policy) else {
      return .failure(.clientIdMismatch)
    }
    return .success(Validated(envelope: envelope, link: link))
  }
}
