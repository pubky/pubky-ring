import CryptoKit
import Foundation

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

  enum Failure: Error, Equatable { case notFound, invalid, responseTooLarge }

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
    private var accumulator: BoundedAccumulator
    private var failure: Error?
    private var continuation: CheckedContinuation<Data, Error>?
    private var task: URLSessionDataTask?
    private var session: URLSession?
    private var cancelled = false

    init(maxBytes: Int, requireStatus200: Bool) {
      self.requireStatus200 = requireStatus200
      self.accumulator = BoundedAccumulator(maxBytes: maxBytes)
    }

    var recordedFailure: Error? {
      lock.lock()
      defer { lock.unlock() }
      return failure
    }

    var bufferedData: Data {
      lock.lock()
      defer { lock.unlock() }
      return accumulator.data
    }

    func start(session: URLSession, task: URLSessionDataTask, continuation: CheckedContinuation<Data, Error>) {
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
      dataTask: URLSessionDataTask,
      didReceive response: URLResponse,
      completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
      if requireStatus200, (response as? HTTPURLResponse)?.statusCode != 200 {
        lock.lock()
        failure = Failure.notFound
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
      completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      lock.lock()
      guard failure == nil else {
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
      let resultData = accumulator.data
      let activeSession = self.session
      self.session = nil
      self.task = nil
      lock.unlock()
      activeSession?.finishTasksAndInvalidate()
      guard let cont else { return }
      if let recorded {
        cont.resume(throwing: recorded)
      } else if let error {
        cont.resume(throwing: error)
      } else {
        cont.resume(returning: resultData)
      }
    }
  }

  static func boundedData(
    for request: URLRequest, maxBytes: Int, requireStatus200: Bool = true
  ) async throws -> Data {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    let delegate = BoundedDataDelegate(maxBytes: maxBytes, requireStatus200: requireStatus200)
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

  static func parseWellKnownRelay(data: Data) -> String? {
    guard data.count <= maxWellKnownBodyBytes,
      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let relay = json["mailboxRelay"] as? String,
      PasskeyPolicy.isAllowedRelayURL(relay)
    else { return nil }
    return relay
  }

  /// `https://{rpId}/.well-known/pubky-auth.json` names the site's mailbox relay; otherwise Ring's default.
  static func relay(for rpId: String) async -> String {
    guard let url = URL(string: "https://\(rpId)/.well-known/pubky-auth.json") else { return defaultRelay }
    var request = URLRequest(url: url, timeoutInterval: 5)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    guard let data = try? await boundedData(for: request, maxBytes: maxWellKnownBodyBytes),
      let relay = parseWellKnownRelay(data: data)
    else { return defaultRelay }
    return relay
  }

  /// Fetches and decrypts E. Whether iOS hands providers the hashed salt or the page's raw PRF input
  /// is unconfirmed, so both readings are tried.
  static func fetchEnvelope(prfInput: Data, rpId: String) async throws -> Data {
    let relay = await relay(for: rpId)
    let salts = [prfInput, prfSalt(prfInput)]
    return try await withThrowingTaskGroup(of: Data?.self) { group in
      for salt in salts {
        group.addTask { try? await fetch(relay: relay, salt: salt, rpId: rpId) }
      }
      for try await result in group {
        if let envelope = result {
          group.cancelAll()
          return envelope
        }
      }
      throw Failure.notFound
    }
  }

  private static func fetch(relay: String, salt: Data, rpId: String) async throws -> Data {
    guard let url = URL(string: "\(relay.hasSuffix("/") ? String(relay.dropLast()) : relay)/\(channel(salt: salt))")
    else { throw Failure.invalid }
    let body = try await boundedData(for: URLRequest(url: url, timeoutInterval: 10), maxBytes: maxBodyBytes)
    let envelope = try open(body: body, salt: salt, rpId: rpId)
    var delete = URLRequest(url: url, timeoutInterval: 5)
    delete.httpMethod = "DELETE"
    _ = try? await boundedData(for: delete, maxBytes: maxDeleteBodyBytes, requireStatus200: false)
    return envelope
  }
}
