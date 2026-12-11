import CryptoKit
import Foundation
#if canImport(os)
import os
#endif

/// iOS route for getting the envelope to Ring (PLAN.md section 4.5). The page encrypts E under a
/// key derived from its PRF input and posts it to the relay before calling navigator.credentials.get().
/// Twin of pubky-app src/libs/passkey/mailbox.ts and scripts/passkey/protocol-reference.js.
enum PasskeyMailbox {
  static let defaultRelay = "https://httprelay.pubky.app/inbox"
  static let keyInfo = "pubky-ring-webauthn-mailbox-v1/key"
  static let channelLabel = "pubky-ring-webauthn-mailbox-v1/channel"
  static let gcmOverheadBytes = 12 + 16
  static let maxEnvelopeBytes = PasskeyEnvelope.headerLength + PasskeyEnvelope.maxUrlLength
  /// Maximum valid mailbox response body: max envelope + AES-256-GCM nonce (12) and tag (16).
  static let maxBodyBytes = maxEnvelopeBytes + gcmOverheadBytes
  /// Cap on `/.well-known/pubky-auth.json` response bodies to prevent memory pressure in the extension.
  static let maxWellKnownBodyBytes = 4096
  /// Cap on mailbox `DELETE` response bodies (ignored, never parsed).
  static let maxDeleteBodyBytes = 1024

  #if canImport(os)
  @available(iOS 14.0, macOS 11.0, *)
  private static let logger = Logger(
    subsystem: Bundle.main.bundleIdentifier ?? "app.pubkyring.CredentialProvider",
    category: "mailbox")
  #endif

  enum Failure: Error, Equatable { case notFound, invalid, responseTooLarge }

  struct WellKnownResponse: Equatable, Sendable {
    let statusCode: Int
    let contentType: String?
    let data: Data
  }

  enum RelayResolution: Equatable, Sendable {
    /// Site published a valid `/.well-known/pubky-auth.json` naming this relay.
    case configured(String)
    /// Site returned HTTP 404; falling back to `PasskeyMailbox.defaultRelay`.
    case defaultFallback(String)

    var relay: String {
      switch self {
      case .configured(let relay), .defaultFallback(let relay):
        return relay
      }
    }

    var usedDefaultFallback: Bool {
      if case .defaultFallback = self { return true }
      return false
    }
  }

  enum RelayDiscoveryError: Error, Equatable, Sendable {
    case authRequired(statusCode: Int)
    case httpStatus(Int)
    case timeout
    case networkError
    case responseTooLarge
    case invalidJSON
    case missingRelay
    case disallowedRelay

    var reasonCode: String {
      switch self {
      case .authRequired: return "relay_config_auth_required"
      case .httpStatus: return "relay_config_http_error"
      case .timeout: return "relay_config_timeout"
      case .networkError: return "relay_config_network_error"
      case .responseTooLarge: return "relay_config_too_large"
      case .invalidJSON: return "relay_config_invalid_json"
      case .missingRelay: return "relay_config_missing_relay"
      case .disallowedRelay: return "relay_config_disallowed_relay"
      }
    }

    var logOutcome: String {
      switch self {
      case .authRequired(let status): return "http_\(status)_auth_required"
      case .httpStatus(let status): return "http_\(status)"
      case .timeout: return "timeout"
      case .networkError: return "network_error"
      case .responseTooLarge: return "response_too_large"
      case .invalidJSON: return "invalid_json"
      case .missingRelay: return "missing_relay"
      case .disallowedRelay: return "disallowed_relay"
      }
    }

    func toastMessage(t: (String, [String: String]) -> String = RingStrings.t) -> String {
      switch self {
      case .authRequired:
        return t("passkey.mailbox.authRequired", [:])
      case .httpStatus(let status):
        return t("passkey.mailbox.httpError", ["status": String(status)])
      case .timeout:
        return t("passkey.mailbox.timeout", [:])
      case .networkError:
        return t("passkey.mailbox.networkError", [:])
      case .responseTooLarge:
        return t("passkey.mailbox.responseTooLarge", [:])
      case .invalidJSON:
        return t("passkey.mailbox.invalidJson", [:])
      case .missingRelay:
        return t("passkey.mailbox.missingRelay", [:])
      case .disallowedRelay:
        return t("passkey.mailbox.disallowedRelay", [:])
      }
    }
  }

  static var defaultRelayHost: String {
    relayHost(for: defaultRelay)
  }

  static func relayHost(for relay: String) -> String {
    URLComponents(string: relay)?.host ?? ""
  }

  static func defaultRelayNotice(t: (String, [String: String]) -> String = RingStrings.t) -> String {
    t("passkey.mailbox.defaultRelayNotice", ["host": defaultRelayHost])
  }

  /// Incrementally accumulates streamed response chunks up to `maxBytes` without allocating
  /// past the cap.
  struct BoundedAccumulator {
    let maxBytes: Int
    private(set) var data = Data()

    init(maxBytes: Int) {
      self.maxBytes = maxBytes
    }

    static func validateExpectedLength(_ expectedLength: Int64, maxBytes: Int) throws {
      if expectedLength > Int64(maxBytes) {
        throw Failure.responseTooLarge
      }
    }

    mutating func append(_ chunk: Data) throws {
      guard chunk.count <= maxBytes - data.count else {
        throw Failure.responseTooLarge
      }
      data.append(chunk)
    }
  }

  /// Streams a `URLSession` response and cancels immediately if `Content-Length` or received
  /// bytes exceed `maxBytes`, preventing an attacker-controlled relay from exhausting the
  /// extension's memory budget before parsing (H012).
  final class BoundedDataDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private let requireStatus200: Bool
    private let allowRedirects: Bool
    private var accumulator: BoundedAccumulator
    private var failure: Error?
    private var statusCode: Int?
    private var contentType: String?
    private var shortCircuitNon200 = false
    private var continuation: CheckedContinuation<WellKnownResponse, Error>?
    private var task: URLSessionDataTask?
    private var session: URLSession?
    private var cancelled = false

    init(maxBytes: Int, requireStatus200: Bool, allowRedirects: Bool = false) {
      self.requireStatus200 = requireStatus200
      self.allowRedirects = allowRedirects
      self.accumulator = BoundedAccumulator(maxBytes: maxBytes)
    }

    var recordedFailure: Error? {
      lock.lock()
      defer { lock.unlock() }
      return failure
    }

    var recordedStatusCode: Int? {
      lock.lock()
      defer { lock.unlock() }
      return statusCode
    }

    var bufferedData: Data {
      lock.lock()
      defer { lock.unlock() }
      return accumulator.data
    }

    func start(
      session: URLSession,
      task: URLSessionDataTask,
      continuation: CheckedContinuation<WellKnownResponse, Error>
    ) {
      lock.lock()
      if cancelled {
        lock.unlock()
        session.invalidateAndCancel()
        continuation.resume(throwing: CancellationError())
        return
      }
      self.session = session
      self.task = task
      self.continuation = continuation
      lock.unlock()
      task.resume()
    }

    func cancel() {
      lock.lock()
      cancelled = true
      let activeTask = task
      lock.unlock()
      activeTask?.cancel()
    }

    func urlSession(
      _ session: URLSession,
      task: URLSessionTask,
      willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest,
      completionHandler: @escaping (URLRequest?) -> Void
    ) {
      if allowRedirects {
        completionHandler(request)
        return
      }
      lock.lock()
      statusCode = response.statusCode
      contentType = response.value(forHTTPHeaderField: "Content-Type")
      if requireStatus200 {
        failure = Failure.notFound
      } else {
        shortCircuitNon200 = true
      }
      lock.unlock()
      completionHandler(nil)
    }

    func urlSession(
      _ session: URLSession,
      dataTask: URLSessionDataTask,
      didReceive response: URLResponse,
      completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
      guard let httpResponse = response as? HTTPURLResponse else {
        lock.lock()
        failure = requireStatus200 ? Failure.notFound : RelayDiscoveryError.networkError
        lock.unlock()
        completionHandler(.cancel)
        return
      }
      let code = httpResponse.statusCode
      let mime = httpResponse.value(forHTTPHeaderField: "Content-Type")
      if code != 200 {
        lock.lock()
        statusCode = code
        contentType = mime
        if requireStatus200 {
          failure = Failure.notFound
        } else {
          // Stop before reading non-200 bodies so large HTML 404/401/500 pages
          // never trigger `responseTooLarge` or waste extension memory.
          shortCircuitNon200 = true
        }
        lock.unlock()
        completionHandler(.cancel)
        return
      }
      do {
        try BoundedAccumulator.validateExpectedLength(response.expectedContentLength, maxBytes: accumulator.maxBytes)
      } catch {
        lock.lock()
        failure = error
        lock.unlock()
        completionHandler(.cancel)
        return
      }
      lock.lock()
      statusCode = code
      contentType = mime
      lock.unlock()
      completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      lock.lock()
      guard failure == nil, !shortCircuitNon200 else {
        lock.unlock()
        dataTask.cancel()
        return
      }
      do {
        try accumulator.append(data)
        lock.unlock()
      } catch {
        failure = error
        lock.unlock()
        dataTask.cancel()
      }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
      lock.lock()
      let cont = continuation
      continuation = nil
      let recorded = failure
      let shortCircuit = shortCircuitNon200
      let code = statusCode
      let mime = contentType
      let resultData = accumulator.data
      let activeSession = self.session
      self.session = nil
      self.task = nil
      lock.unlock()
      activeSession?.finishTasksAndInvalidate()
      guard let cont else { return }
      if let recorded {
        cont.resume(throwing: recorded)
      } else if shortCircuit, let code {
        cont.resume(returning: WellKnownResponse(statusCode: code, contentType: mime, data: Data()))
      } else if let error {
        cont.resume(throwing: error)
      } else {
        cont.resume(returning: WellKnownResponse(statusCode: code ?? 200, contentType: mime, data: resultData))
      }
    }
  }

  static func boundedHTTPResponse(
    for request: URLRequest,
    maxBytes: Int,
    requireStatus200: Bool = true,
    allowRedirects: Bool = false
  ) async throws -> WellKnownResponse {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    let delegate = BoundedDataDelegate(
      maxBytes: maxBytes, requireStatus200: requireStatus200, allowRedirects: allowRedirects)
    let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    let task = session.dataTask(with: request)
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        delegate.start(session: session, task: task, continuation: continuation)
      }
    } onCancel: {
      delegate.cancel()
    }
  }

  static func boundedData(
    for request: URLRequest,
    maxBytes: Int,
    requireStatus200: Bool = true,
    allowRedirects: Bool = false
  ) async throws -> Data {
    try await boundedHTTPResponse(
      for: request, maxBytes: maxBytes, requireStatus200: requireStatus200, allowRedirects: allowRedirects
    ).data
  }

  /// s = SHA-256("WebAuthn PRF" || 0x00 || r), as the WebAuthn client computes it.
  static func prfSalt(_ input: Data) -> Data {
    var data = Data("WebAuthn PRF".utf8)
    data.append(0)
    data.append(input)
    return Data(SHA256.hash(data: data))
  }

  static func key(salt: Data) -> SymmetricKey {
    HKDF<SHA256>.deriveKey(
      inputKeyMaterial: SymmetricKey(data: salt), salt: Data(), info: Data(keyInfo.utf8), outputByteCount: 32)
  }

  static func channel(salt: Data) -> String {
    var data = Data(channelLabel.utf8)
    data.append(salt)
    return Base64Url.encode(Data(SHA256.hash(data: data)))
  }

  static func open(body: Data, salt: Data, rpId: String) throws -> Data {
    guard body.count > gcmOverheadBytes else { throw Failure.invalid }
    guard body.count <= maxBodyBytes else { throw Failure.responseTooLarge }
    let box = try AES.GCM.SealedBox(
      nonce: AES.GCM.Nonce(data: body.prefix(12)), ciphertext: body.dropFirst(12).dropLast(16),
      tag: body.suffix(16))
    return try AES.GCM.open(box, using: key(salt: salt), authenticating: Data(rpId.utf8))
  }

  static func wellKnownURL(for rpId: String) -> URL? {
    let host = PasskeyPolicy.normalise(rpId)
    guard !host.isEmpty,
      !host.contains("/"),
      !host.contains("?"),
      !host.contains("#"),
      !host.contains("@"),
      !host.contains(":"),
      let url = URL(string: "https://\(host)/.well-known/pubky-auth.json"),
      url.scheme == "https",
      url.host?.lowercased() == host,
      url.path == "/.well-known/pubky-auth.json"
    else { return nil }
    return url
  }

  static func parseWellKnownRelayResult(
    data: Data, contentType: String? = nil
  ) -> Result<String, RelayDiscoveryError> {
    if data.count > maxWellKnownBodyBytes {
      return .failure(.responseTooLarge)
    }
    if let mediaType = contentType?.split(separator: ";", maxSplits: 1).first?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased(),
      mediaType == "text/html" || mediaType == "application/xhtml+xml"
    {
      return .failure(.invalidJSON)
    }
    guard let object = try? JSONSerialization.jsonObject(with: data),
      let json = object as? [String: Any]
    else {
      return .failure(.invalidJSON)
    }
    guard let relay = json["mailboxRelay"] as? String, !relay.isEmpty else {
      return .failure(.missingRelay)
    }
    guard PasskeyPolicy.isAllowedRelayURL(relay) else {
      return .failure(.disallowedRelay)
    }
    return .success(relay)
  }

  static func parseWellKnownRelay(data: Data) -> String? {
    if case .success(let relay) = parseWellKnownRelayResult(data: data) {
      return relay
    }
    return nil
  }

  static func evaluateWellKnownResponse(
    _ result: Result<WellKnownResponse, Error>
  ) -> Result<RelayResolution, RelayDiscoveryError> {
    switch result {
    case .failure(let error):
      if let discoveryError = error as? RelayDiscoveryError {
        return .failure(discoveryError)
      }
      if let mailboxFailure = error as? Failure, mailboxFailure == .responseTooLarge {
        return .failure(.responseTooLarge)
      }
      if let urlError = error as? URLError, urlError.code == .timedOut {
        return .failure(.timeout)
      }
      let nsError = error as NSError
      if nsError.domain == URLError.errorDomain && nsError.code == URLError.timedOut.rawValue {
        return .failure(.timeout)
      }
      return .failure(.networkError)
    case .success(let response):
      switch response.statusCode {
      case 200:
        return parseWellKnownRelayResult(data: response.data, contentType: response.contentType)
          .map { .configured($0) }
      case 404:
        return .success(.defaultFallback(defaultRelay))
      case 401, 403:
        return .failure(.authRequired(statusCode: response.statusCode))
      default:
        return .failure(.httpStatus(response.statusCode))
      }
    }
  }

  /// Resolves `https://{rpId}/.well-known/pubky-auth.json`. Only HTTP 404 falls back to
  /// `defaultRelay`; every other failure refuses immediately so misconfigured or auth-gated
  /// sites fail fast instead of polling the wrong relay.
  static func resolveRelay(
    for rpId: String,
    fetch: ((URLRequest) async throws -> WellKnownResponse)? = nil
  ) async -> Result<RelayResolution, RelayDiscoveryError> {
    let normalisedRpId = PasskeyPolicy.normalise(rpId)
    guard let url = wellKnownURL(for: normalisedRpId) else {
      logDiscoveryFailure(rpId: normalisedRpId, error: .networkError)
      return .failure(.networkError)
    }
    var request = URLRequest(url: url, timeoutInterval: 5)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    let fetched: Result<WellKnownResponse, Error>
    do {
      let response: WellKnownResponse
      if let fetch {
        response = try await fetch(request)
      } else {
        response = try await boundedHTTPResponse(
          for: request, maxBytes: maxWellKnownBodyBytes, requireStatus200: false, allowRedirects: false)
      }
      fetched = .success(response)
    } catch {
      fetched = .failure(error)
    }
    let resolution = evaluateWellKnownResponse(fetched)
    switch resolution {
    case .success(.configured(let relay)):
      logDiscoverySuccess(rpId: normalisedRpId, statusCode: 200, outcome: "configured", relay: relay)
    case .success(.defaultFallback(let relay)):
      logDiscoverySuccess(rpId: normalisedRpId, statusCode: 404, outcome: "default_fallback", relay: relay)
    case .failure(let error):
      logDiscoveryFailure(rpId: normalisedRpId, error: error)
    }
    return resolution
  }

  private static func logDiscoverySuccess(rpId: String, statusCode: Int, outcome: String, relay: String) {
    #if canImport(os)
    if #available(iOS 14.0, macOS 11.0, *) {
      let host = relayHost(for: relay)
      if outcome == "default_fallback" {
        logger.notice(
          "well-known discovery rpId=\(rpId, privacy: .public) status=\(statusCode, privacy: .public) outcome=\(outcome, privacy: .public) relayHost=\(host, privacy: .public)"
        )
      } else {
        logger.info(
          "well-known discovery rpId=\(rpId, privacy: .public) status=\(statusCode, privacy: .public) outcome=\(outcome, privacy: .public) relayHost=\(host, privacy: .public)"
        )
      }
    }
    #endif
  }

  private static func logDiscoveryFailure(rpId: String, error: RelayDiscoveryError) {
    #if canImport(os)
    if #available(iOS 14.0, macOS 11.0, *) {
      let reason = error.logOutcome
      logger.error(
        "well-known discovery rpId=\(rpId, privacy: .public) outcome=refused reason=\(reason, privacy: .public)"
      )
    }
    #endif
  }

  /// Fetches and decrypts E from a resolved mailbox relay. Whether iOS hands providers the hashed
  /// salt or the page's raw PRF input is unconfirmed, so both readings are tried.
  static func fetchEnvelope(prfInput: Data, rpId: String, relay: String) async throws -> Data {
    let salts = [prfInput, prfSalt(prfInput)]
    let envelope: Data? = try await withThrowingTaskGroup(of: Data?.self) { group in
      for salt in salts {
        group.addTask { try? await fetch(relay: relay, salt: salt, rpId: rpId) }
      }
      for try await result in group {
        if let envelope = result {
          group.cancelAll()
          return envelope
        }
      }
      return nil
    }
    #if canImport(os)
    let normalisedRpId = PasskeyPolicy.normalise(rpId)
    let host = relayHost(for: relay)
    #endif
    guard let envelope else {
      #if canImport(os)
      if #available(iOS 14.0, macOS 11.0, *) {
        logger.error(
          "mailbox envelope fetch failed rpId=\(normalisedRpId, privacy: .public) relayHost=\(host, privacy: .public) reason=request_not_found"
        )
      }
      #endif
      throw Failure.notFound
    }
    #if canImport(os)
    if #available(iOS 14.0, macOS 11.0, *) {
      logger.info(
        "mailbox envelope fetched rpId=\(normalisedRpId, privacy: .public) relayHost=\(host, privacy: .public)"
      )
    }
    #endif
    return envelope
  }

  static func fetchEnvelope(prfInput: Data, rpId: String) async throws -> Data {
    let relay = try await resolveRelay(for: rpId).get().relay
    return try await fetchEnvelope(prfInput: prfInput, rpId: rpId, relay: relay)
  }

  private static func fetch(relay: String, salt: Data, rpId: String) async throws -> Data {
    guard let url = URL(string: "\(relay.hasSuffix("/") ? String(relay.dropLast()) : relay)/\(channel(salt: salt))")
    else { throw Failure.invalid }
    let body = try await boundedData(
      for: URLRequest(url: url, timeoutInterval: 10), maxBytes: maxBodyBytes, allowRedirects: false)
    let envelope = try open(body: body, salt: salt, rpId: rpId)
    var delete = URLRequest(url: url, timeoutInterval: 5)
    delete.httpMethod = "DELETE"
    _ = try? await boundedData(
      for: delete, maxBytes: maxDeleteBodyBytes, requireStatus200: false, allowRedirects: false)
    return envelope
  }
}
