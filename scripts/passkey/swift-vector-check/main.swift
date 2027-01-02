import Crypto
import Dispatch
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
func unhex(_ s: String) -> Data {
  var data = Data()
  var i = s.startIndex
  while i < s.endIndex {
    let j = s.index(i, offsetBy: 2)
    data.append(UInt8(s[i..<j], radix: 16)!)
    i = j
  }
  return data
}

var failures = 0
func check(_ name: String, _ ok: Bool) {
  print("\(ok ? "ok  " : "FAIL") \(name)")
  if !ok { failures += 1 }
}

let path = CommandLine.arguments[1]
let vectors = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as! [String: Any]
let env = vectors["envelope"] as! [String: Any]
let input = env["input"] as! [String: Any]
let bytes = unhex(env["hex"] as! String)

check("base64url decode matches hex", Base64Url.decode(env["base64url"] as! String) == bytes)
check("base64url encode matches", Base64Url.encode(bytes) == env["base64url"] as! String)
check("hasMagic", PasskeyEnvelope.hasMagic(bytes))
let decoded = PasskeyEnvelope.decode(bytes)
check("envelope decodes", decoded != nil)
if let decoded {
  check("envelope exp", UInt64(decoded.exp) == (input["exp"] as! NSNumber).uint64Value)
  check("envelope nonce", hex(decoded.nonce) == input["nonce"] as! String)
  check("envelope url", decoded.url == input["url"] as! String)
}
check("truncated envelope rejected", PasskeyEnvelope.decode(bytes.dropLast(1)) == nil)
var badMagic = bytes
badMagic[0] = 0
check("bad magic rejected", PasskeyEnvelope.decode(badMagic) == nil)

let rpId = "pubky-ring-demo.vercel.app"
let exp = UInt32((input["exp"] as! NSNumber).uint32Value)
func rejection(_ result: Result<PasskeyPolicy.Validated, PasskeyPolicy.Rejection>) -> String {
  switch result {
  case .success: return "ok"
  case .failure(let reason): return reason.rawValue
  }
}
check("valid envelope accepted", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: rpId, now: exp - 60, hasSeenNonce: { _ in false })) == "ok")
check("caps parsed", (try? PasskeyPolicy.validate(envelopeBytes: bytes, rpId: rpId, now: exp - 60, hasSeenNonce: { _ in false }).get().link.capabilities) == "/pub/pubky.app/:rw")
check("expired", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: rpId, now: exp + 31, hasSeenNonce: { _ in false })) == "expired")
check("within skew", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: rpId, now: exp + 30, hasSeenNonce: { _ in false })) == "ok")
check("isEnvelopeExpired false within skew (H050)", !PasskeyPolicy.isEnvelopeExpired(exp: exp, now: exp + 30))
check("isEnvelopeExpired true past skew (H050)", PasskeyPolicy.isEnvelopeExpired(exp: exp, now: exp + 31))
check("lifetime", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: rpId, now: exp - 331, hasSeenNonce: { _ in false })) == "lifetime")
check("replayed", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: rpId, now: exp - 60, hasSeenNonce: { _ in true })) == "replayed")
check("cid mismatch", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: "evil.example", now: exp - 60, hasSeenNonce: { _ in false })) == "client_id_mismatch")
check("subdomain refused under exact", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: "vercel.app", now: exp - 60, hasSeenNonce: { _ in false })) == "client_id_mismatch")
check("subdomain allowed under relaxed policy", rejection(PasskeyPolicy.validate(envelopeBytes: bytes, rpId: "vercel.app", now: exp - 60, hasSeenNonce: { _ in false }, policy: .subdomain)) == "ok")

func makeEnvelope(url: String, exp: UInt32 = exp) -> Data {
  var data = Data("PKYWA1".utf8) + Data([1, 0])
  data.append(contentsOf: [UInt8((exp >> 24) & 0xff), UInt8((exp >> 16) & 0xff), UInt8((exp >> 8) & 0xff), UInt8(exp & 0xff)])
  data.append(Data(repeating: 1, count: 16))
  let urlBytes = Data(url.utf8)
  data.append(contentsOf: [UInt8((urlBytes.count >> 8) & 0xff), UInt8(urlBytes.count & 0xff)])
  data.append(urlBytes)
  return data
}

let linkVectors = vectors["linkParsing"] as! [[String: Any]]
for vector in linkVectors {
  let name = vector["name"] as! String
  let url = vector["url"] as! String
  let vectorRpId = vector["rpId"] as! String
  let parsed = PasskeyPolicy.parseLink(url)
  if vector["parse"] is NSNull {
    check("link parse \(name)", parsed == nil)
  } else {
    let expected = vector["parse"] as! [String: Any]
    let expectedLink = PasskeyPolicy.Link(
      route: expected["route"] as! String,
      capabilities: expected["capabilities"] as? String,
      clientId: expected["clientId"] as? String,
      relay: expected["relay"] as? String,
      approvalFormat: expected["approvalFormat"] as? String,
      ephemeralPublicKey: expected["ephemeralPublicKey"] as? String,
      clientPublicKey: expected["clientPublicKey"] as? String,
      hasSecret: expected["hasSecret"] as! Bool,
      expectedSigner: expected["expectedSigner"] as? String,
      dispatchRequest: expected["dispatchRequest"] as? String)
    check("link parse \(name)", parsed == expectedLink)
  }
  let actualValidation = rejection(PasskeyPolicy.validate(envelopeBytes: makeEnvelope(url: url), rpId: vectorRpId, now: exp - 60, hasSeenNonce: { _ in false }))
  check("link validate \(name)", actualValidation == (vector["validate"] as! String))
}

let validLink = PasskeyPolicy.parseLink(input["url"] as! String)!
let matchingRustJson = """
{"kind":"signin_grant","relay":"https://httprelay.staging.pubky.app/inbox","client_id":"pubky-ring-demo.vercel.app","client_public_key":"qdw49yskax4cd33s85ojn45qom1hb7unn77d1eou3shnnjd95phy","approval_format":"signed_approval_v1","ephemeral_public_key":"kN-sSW2BOQClhwV8qF4DVOq9xrQHJvhvF-zU_W-KbTQ","capabilities":[{"path":"/pub/pubky.app/","permission":"rw"}]}
"""
let verified = PasskeyPolicy.verifyParsedDeepLink(json: matchingRustJson, expected: validLink, rpId: rpId)
check("verifyParsedDeepLink accepts matching Rust JSON", verified == PasskeyPolicy.VerifiedDeepLink(relay: "https://httprelay.staging.pubky.app/inbox", capabilities: [AuthCapability(path: "/pub/pubky.app/", permission: "rw")]))
let mismatchedCidJson = matchingRustJson.replacingOccurrences(of: "pubky-ring-demo.vercel.app", with: "pubky.app")
check("verifyParsedDeepLink rejects mismatched client_id", PasskeyPolicy.verifyParsedDeepLink(json: mismatchedCidJson, expected: validLink, rpId: rpId) == nil)
let mismatchedRelayJson = matchingRustJson.replacingOccurrences(of: "httprelay.staging.pubky.app", with: "evil.example")
check("verifyParsedDeepLink rejects mismatched relay", PasskeyPolicy.verifyParsedDeepLink(json: mismatchedRelayJson, expected: validLink, rpId: rpId) == nil)
let bareGrantJson = matchingRustJson.replacingOccurrences(of: "signed_approval_v1", with: "bare_grant")
check("verifyParsedDeepLink rejects bare_grant", PasskeyPolicy.verifyParsedDeepLink(json: bareGrantJson, expected: validLink, rpId: rpId) == nil)
let canonicalRelayLink = PasskeyPolicy.Link(
  route: validLink.route, capabilities: validLink.capabilities, clientId: validLink.clientId,
  relay: "HTTPS://HTTPRELAY.STAGING.PUBKY.APP:443/inbox", approvalFormat: validLink.approvalFormat,
  ephemeralPublicKey: validLink.ephemeralPublicKey, clientPublicKey: validLink.clientPublicKey,
  hasSecret: false, expectedSigner: nil, dispatchRequest: nil)
check("verifyParsedDeepLink canonicalises relay scheme/host/:443", PasskeyPolicy.verifyParsedDeepLink(json: matchingRustJson, expected: canonicalRelayLink, rpId: rpId) != nil)
let hostlessRelayLink = PasskeyPolicy.Link(
  route: validLink.route, capabilities: validLink.capabilities, clientId: validLink.clientId,
  relay: "https://:443", approvalFormat: validLink.approvalFormat,
  ephemeralPublicKey: validLink.ephemeralPublicKey, clientPublicKey: validLink.clientPublicKey,
  hasSecret: false, expectedSigner: nil, dispatchRequest: nil)
let hostlessRelayJson = matchingRustJson.replacingOccurrences(of: "https://httprelay.staging.pubky.app/inbox", with: "https://:443")
check("verifyParsedDeepLink rejects host-less https://:443 even if both sides match (H049/H044)", PasskeyPolicy.verifyParsedDeepLink(json: hostlessRelayJson, expected: hostlessRelayLink, rpId: rpId) == nil)
check("canonicaliseRelay rejects host-less https://:443", PasskeyPolicy.canonicaliseRelay("https://:443") == nil)
check("isAllowedRelayURL rejects host-less and invalid ports", !PasskeyPolicy.isAllowedRelayURL("https://:443") && !PasskeyPolicy.isAllowedRelayURL("https://:443/inbox") && !PasskeyPolicy.isAllowedRelayURL("https://relay.example:/inbox") && !PasskeyPolicy.isAllowedRelayURL("https://relay.example:65536/inbox"))
check("isValidExpectedSigner accepts canonical z32", PasskeyPolicy.isValidExpectedSigner("o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo"))
check("isValidExpectedSigner rejects invalid z32", !PasskeyPolicy.isValidExpectedSigner("not-a-pubky"))

let mailbox = vectors["mailbox"] as! [String: Any]
let prfInput = unhex(mailbox["prfInputHex"] as! String)
let salt = PasskeyMailbox.prfSalt(prfInput)
check("prf salt", hex(salt) == mailbox["prfSaltHex"] as! String)
let key = PasskeyMailbox.key(salt: salt).withUnsafeBytes { Data($0) }
check("mailbox key", hex(key) == mailbox["keyHex"] as! String)
check("mailbox channel", PasskeyMailbox.channel(salt: salt) == mailbox["channel"] as! String)
let opened = try? PasskeyMailbox.open(body: unhex(mailbox["bodyHex"] as! String), salt: salt, rpId: mailbox["rpId"] as! String)
check("mailbox opens to the envelope", opened == bytes)
check("mailbox bound to rpId", (try? PasskeyMailbox.open(body: unhex(mailbox["bodyHex"] as! String), salt: salt, rpId: "evil.example")) == nil)

// H012: Cap iOS mailbox and well-known response body sizes before parsing.
check("mailbox maxBodyBytes equals envelope max + GCM overhead", PasskeyMailbox.maxBodyBytes == PasskeyEnvelope.headerLength + PasskeyEnvelope.maxUrlLength + 12 + 16)
let maxSizeUrl = String(repeating: "a", count: PasskeyEnvelope.maxUrlLength)
let maxSizeEnvelope = makeEnvelope(url: maxSizeUrl)
let maxSizeNonce = try AES.GCM.Nonce(data: Data(repeating: 0x11, count: 12))
let maxSizeSealed = try AES.GCM.seal(
  maxSizeEnvelope, using: PasskeyMailbox.key(salt: salt), nonce: maxSizeNonce,
  authenticating: Data((mailbox["rpId"] as! String).utf8))
let maxSizeBody = Data(maxSizeNonce) + maxSizeSealed.ciphertext + maxSizeSealed.tag
check("mailbox exact maxBodyBytes opens cleanly (H012)", maxSizeBody.count == PasskeyMailbox.maxBodyBytes && (try? PasskeyMailbox.open(body: maxSizeBody, salt: salt, rpId: mailbox["rpId"] as! String)) == maxSizeEnvelope)
var oversizeMailboxRejected = false
do {
  _ = try PasskeyMailbox.open(body: Data(repeating: 0xAA, count: PasskeyMailbox.maxBodyBytes + 1), salt: salt, rpId: mailbox["rpId"] as! String)
} catch PasskeyMailbox.Failure.responseTooLarge {
  oversizeMailboxRejected = true
}
check("mailbox open rejects body > maxBodyBytes with responseTooLarge (H012)", oversizeMailboxRejected)

var acc = PasskeyMailbox.BoundedAccumulator(maxBytes: 10)
try acc.append(Data(repeating: 1, count: 6))
try acc.append(Data(repeating: 2, count: 4))
check("bounded accumulator accepts exact cap (H012)", acc.data.count == 10)
var accOverflowed = false
do {
  try acc.append(Data([3]))
} catch PasskeyMailbox.Failure.responseTooLarge {
  accOverflowed = true
}
check("bounded accumulator rejects overflow without buffering (H012)", accOverflowed && acc.data.count == 10)

let boundedTestSession = URLSession(configuration: .ephemeral)
let boundedTestUrl = URL(string: "https://httprelay.staging.pubky.app/inbox/chan")!
let boundedTestTask = boundedTestSession.dataTask(with: boundedTestUrl)
let headerCapDelegate = PasskeyMailbox.BoundedDataDelegate(maxBytes: PasskeyMailbox.maxBodyBytes, requireStatus200: true)
let oversizeHeaderResponse = HTTPURLResponse(
  url: boundedTestUrl, statusCode: 200, httpVersion: "HTTP/1.1",
  headerFields: ["Content-Length": "\(PasskeyMailbox.maxBodyBytes + 1)"])!
var headerDisposition: URLSession.ResponseDisposition = .allow
headerCapDelegate.urlSession(boundedTestSession, dataTask: boundedTestTask, didReceive: oversizeHeaderResponse) {
  headerDisposition = $0
}
check("bounded delegate cancels oversize Content-Length before reading body (H012)", headerDisposition == .cancel && (headerCapDelegate.recordedFailure as? PasskeyMailbox.Failure) == .responseTooLarge)

let streamCapDelegate = PasskeyMailbox.BoundedDataDelegate(maxBytes: 16, requireStatus200: true)
let chunkedOkResponse = HTTPURLResponse(url: boundedTestUrl, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
var chunkedDisposition: URLSession.ResponseDisposition = .cancel
streamCapDelegate.urlSession(boundedTestSession, dataTask: boundedTestTask, didReceive: chunkedOkResponse) {
  chunkedDisposition = $0
}
streamCapDelegate.urlSession(boundedTestSession, dataTask: boundedTestTask, didReceive: Data(repeating: 0x01, count: 10))
streamCapDelegate.urlSession(boundedTestSession, dataTask: boundedTestTask, didReceive: Data(repeating: 0x02, count: 7))
check("bounded delegate rejects streamed body exceeding cap without buffering excess (H012)", chunkedDisposition == .allow && streamCapDelegate.bufferedData.count == 10 && (streamCapDelegate.recordedFailure as? PasskeyMailbox.Failure) == .responseTooLarge)

let mailboxGetRedirectDelegate = PasskeyMailbox.BoundedDataDelegate(
  maxBytes: PasskeyMailbox.maxBodyBytes, requireStatus200: true)
let mailboxRedirectResp = HTTPURLResponse(
  url: boundedTestUrl, statusCode: 307, httpVersion: "HTTP/1.1",
  headerFields: ["Location": "https://evil.example/steal"])!
var mailboxGetFollow: URLRequest? = URLRequest(url: URL(string: "https://evil.example/steal")!)
mailboxGetRedirectDelegate.urlSession(
  boundedTestSession, task: boundedTestTask, willPerformHTTPRedirection: mailboxRedirectResp,
  newRequest: mailboxGetFollow!
) { mailboxGetFollow = $0 }
check("mailbox GET delegate refuses redirects by default", mailboxGetFollow == nil && (mailboxGetRedirectDelegate.recordedFailure as? PasskeyMailbox.Failure) == .notFound)

let mailboxDeleteRedirectDelegate = PasskeyMailbox.BoundedDataDelegate(
  maxBytes: PasskeyMailbox.maxDeleteBodyBytes, requireStatus200: false)
var mailboxDeleteFollow: URLRequest? = URLRequest(url: URL(string: "https://evil.example/steal")!)
mailboxDeleteRedirectDelegate.urlSession(
  boundedTestSession, task: boundedTestTask, willPerformHTTPRedirection: mailboxRedirectResp,
  newRequest: mailboxDeleteFollow!
) { mailboxDeleteFollow = $0 }
check("mailbox DELETE delegate refuses redirects by default", mailboxDeleteFollow == nil && mailboxDeleteRedirectDelegate.recordedStatusCode == 307 && mailboxDeleteRedirectDelegate.recordedFailure == nil)
boundedTestSession.invalidateAndCancel()

check("well-known parser accepts valid allowed relay (H012)", PasskeyMailbox.parseWellKnownRelay(data: Data("{\"mailboxRelay\":\"https://httprelay.staging.pubky.app/inbox\"}".utf8)) == "https://httprelay.staging.pubky.app/inbox")
check("well-known parser rejects disallowed relay (H012/H049)", PasskeyMailbox.parseWellKnownRelay(data: Data("{\"mailboxRelay\":\"https://127.0.0.1/inbox\"}".utf8)) == nil)
let oversizeWellKnown = Data(("{\"mailboxRelay\":\"https://httprelay.staging.pubky.app/inbox\",\"pad\":\"" + String(repeating: "x", count: PasskeyMailbox.maxWellKnownBodyBytes) + "\"}").utf8)
check("well-known parser rejects oversize JSON before parsing (H012)", oversizeWellKnown.count > PasskeyMailbox.maxWellKnownBodyBytes && PasskeyMailbox.parseWellKnownRelay(data: oversizeWellKnown) == nil)

// Well-known relay discovery hardening: only 404 falls back to defaultRelay; every other failure refuses fast.
final class SyncBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T?
  func set(_ newValue: T) {
    lock.lock()
    value = newValue
    lock.unlock()
  }
  func get() -> T {
    lock.lock()
    defer { lock.unlock() }
    return value!
  }
}

func resolveWellKnownSync(
  rpId: String,
  _ respond: @escaping @Sendable (URLRequest) throws -> PasskeyMailbox.WellKnownResponse
) -> Result<PasskeyMailbox.RelayResolution, PasskeyMailbox.RelayDiscoveryError> {
  let box = SyncBox<Result<PasskeyMailbox.RelayResolution, PasskeyMailbox.RelayDiscoveryError>>()
  let semaphore = DispatchSemaphore(value: 0)
  Task {
    let result = await PasskeyMailbox.resolveRelay(for: rpId) { request in
      try respond(request)
    }
    box.set(result)
    semaphore.signal()
  }
  semaphore.wait()
  return box.get()
}

check("well-known URL builds canonical https path", PasskeyMailbox.wellKnownURL(for: "Staging.Pubky.App.")?.absoluteString == "https://staging.pubky.app/.well-known/pubky-auth.json")
check("well-known URL rejects injected path or credentials", PasskeyMailbox.wellKnownURL(for: "staging.pubky.app/evil") == nil && PasskeyMailbox.wellKnownURL(for: "user@staging.pubky.app") == nil)

let wk404 = resolveWellKnownSync(rpId: "example.com") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 404, contentType: "text/html", data: Data())
}
check("well-known 404 falls back to default relay with fallback flag", wk404 == .success(.defaultFallback(PasskeyMailbox.defaultRelay)) && (try? wk404.get().usedDefaultFallback) == true)
check("default relay host is httprelay.pubky.app", PasskeyMailbox.defaultRelayHost == "httprelay.pubky.app")

let wk401 = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 401, contentType: "text/html", data: Data())
}
check("well-known 401 refuses immediately as authRequired", wk401 == .failure(.authRequired(statusCode: 401)))

let wk403 = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 403, contentType: "text/html", data: Data())
}
check("well-known 403 refuses immediately as authRequired", wk403 == .failure(.authRequired(statusCode: 403)))

let wk500 = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 500, contentType: "text/plain", data: Data())
}
check("well-known 500 refuses immediately as httpStatus(500)", wk500 == .failure(.httpStatus(500)))

let wk302 = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 302, contentType: "text/html", data: Data())
}
check("well-known 302 redirect refuses immediately as httpStatus(302)", wk302 == .failure(.httpStatus(302)))

let wk429 = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 429, contentType: "text/plain", data: Data())
}
check("well-known 429 refuses immediately as httpStatus(429)", wk429 == .failure(.httpStatus(429)))

let wkTimeout = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  throw URLError(.timedOut)
}
check("well-known timeout refuses immediately as timeout", wkTimeout == .failure(.timeout))

let wkNetworkError = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  throw URLError(.cannotConnectToHost)
}
check("well-known transport error refuses immediately as networkError", wkNetworkError == .failure(.networkError))

let wkHtml200 = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(
    statusCode: 200,
    contentType: "text/html; charset=utf-8",
    data: Data("<!DOCTYPE html><html><body>Sign in</body></html>".utf8))
}
check("well-known HTML 200 refuses immediately as invalidJSON", wkHtml200 == .failure(.invalidJSON))

let wkHtmlHeaderWithJson = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(
    statusCode: 200,
    contentType: "text/html",
    data: Data("{\"mailboxRelay\":\"https://httprelay.staging.pubky.app/inbox\"}".utf8))
}
check("well-known text/html Content-Type refuses even if body is JSON", wkHtmlHeaderWithJson == .failure(.invalidJSON))

let wkOversize = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 200, contentType: "application/json", data: oversizeWellKnown)
}
check("well-known oversize 200 refuses immediately as responseTooLarge", wkOversize == .failure(.responseTooLarge))

let wkStreamOversize = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  throw PasskeyMailbox.Failure.responseTooLarge
}
check("well-known streamed oversize refuses immediately as responseTooLarge", wkStreamOversize == .failure(.responseTooLarge))

let wkValid = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(
    statusCode: 200,
    contentType: "application/json; charset=utf-8",
    data: Data("{\"mailboxRelay\":\"https://httprelay.staging.pubky.app/inbox\"}".utf8))
}
check("well-known valid JSON returns configured named relay without fallback flag", wkValid == .success(.configured("https://httprelay.staging.pubky.app/inbox")) && (try? wkValid.get().usedDefaultFallback) == false)

let wkMissingField = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 200, contentType: "application/json", data: Data("{}".utf8))
}
check("well-known JSON missing mailboxRelay refuses as missingRelay", wkMissingField == .failure(.missingRelay))

let wkEmptyField = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(statusCode: 200, contentType: "application/json", data: Data("{\"mailboxRelay\":\"\"}".utf8))
}
check("well-known JSON with empty mailboxRelay refuses as missingRelay", wkEmptyField == .failure(.missingRelay))

let wkDisallowedHttp = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(
    statusCode: 200,
    contentType: "application/json",
    data: Data("{\"mailboxRelay\":\"http://httprelay.staging.pubky.app/inbox\"}".utf8))
}
check("well-known http:// relay refuses as disallowedRelay", wkDisallowedHttp == .failure(.disallowedRelay))

let wkDisallowedLoopback = resolveWellKnownSync(rpId: "staging.pubky.app") { _ in
  PasskeyMailbox.WellKnownResponse(
    statusCode: 200,
    contentType: "application/json",
    data: Data("{\"mailboxRelay\":\"https://127.0.0.1/inbox\"}".utf8))
}
check("well-known loopback relay refuses as disallowedRelay", wkDisallowedLoopback == .failure(.disallowedRelay))

// Delegate checks for well-known mode: refuse redirects and short-circuit large 404/401 bodies.
let wkDelegateSession = URLSession(configuration: .ephemeral)
let wkDelegateUrl = URL(string: "https://staging.pubky.app/.well-known/pubky-auth.json")!
let wkDelegateTask = wkDelegateSession.dataTask(with: wkDelegateUrl)
let wkNoRedirectDelegate = PasskeyMailbox.BoundedDataDelegate(
  maxBytes: PasskeyMailbox.maxWellKnownBodyBytes, requireStatus200: false, allowRedirects: false)
let wkRedirectResp = HTTPURLResponse(
  url: wkDelegateUrl, statusCode: 302, httpVersion: "HTTP/1.1",
  headerFields: ["Location": "https://staging.pubky.app/login"])!
var wkRedirectFollow: URLRequest? = URLRequest(url: URL(string: "https://staging.pubky.app/login")!)
wkNoRedirectDelegate.urlSession(
  wkDelegateSession, task: wkDelegateTask, willPerformHTTPRedirection: wkRedirectResp,
  newRequest: wkRedirectFollow!
) { wkRedirectFollow = $0 }
check("well-known delegate blocks HTTP redirect and records 302", wkRedirectFollow == nil && wkNoRedirectDelegate.recordedStatusCode == 302 && wkNoRedirectDelegate.recordedFailure == nil)

let wkLarge404Delegate = PasskeyMailbox.BoundedDataDelegate(
  maxBytes: PasskeyMailbox.maxWellKnownBodyBytes, requireStatus200: false, allowRedirects: false)
let wkLarge404Resp = HTTPURLResponse(
  url: wkDelegateUrl, statusCode: 404, httpVersion: "HTTP/1.1",
  headerFields: ["Content-Length": "50000", "Content-Type": "text/html"])!
var wkLarge404Disp: URLSession.ResponseDisposition = .allow
wkLarge404Delegate.urlSession(wkDelegateSession, dataTask: wkDelegateTask, didReceive: wkLarge404Resp) {
  wkLarge404Disp = $0
}
check("well-known delegate short-circuits large 404 body without responseTooLarge", wkLarge404Disp == .cancel && wkLarge404Delegate.recordedStatusCode == 404 && wkLarge404Delegate.recordedFailure == nil)
wkDelegateSession.invalidateAndCancel()

let cred = vectors["credentialId"] as! [String: Any]
let report = vectors["report"] as! [String: Any]
let reportNonce = unhex(report["nonceHex"] as! String)
let reportRpId = report["rpId"] as! String
let reportReason = report["reason"] as! String
let reportEpk = report["epk"] as! String
let reportRecipientPriv = try Curve25519.KeyAgreement.PrivateKey(
  rawRepresentation: unhex(report["recipientSecretHex"] as! String))
check("report channel", PasskeyReport.channel(nonce: reportNonce) == report["channel"] as! String)
check("report aad", hex(PasskeyReport.aad(nonce: reportNonce, rpId: reportRpId)) == report["aadHex"] as! String)
check("report plaintext", String(decoding: PasskeyReport.plaintext(reason: reportReason, nonce: reportNonce)!, as: UTF8.self) == report["plaintext"] as! String)
let vectorReportBody = unhex(report["bodyHex"] as! String)
check("report opens reference HPKE vector", PasskeyReport.open(body: vectorReportBody, nonce: reportNonce, rpId: reportRpId, recipientPrivateKey: reportRecipientPriv) == reportReason)
check("report rejects wrong rpId AAD", PasskeyReport.open(body: vectorReportBody, nonce: reportNonce, rpId: "evil.example", recipientPrivateKey: reportRecipientPriv) == nil)
var wrongNonce = reportNonce
wrongNonce[0] ^= 0xff
check("report rejects wrong nonce AAD", PasskeyReport.open(body: vectorReportBody, nonce: wrongNonce, rpId: reportRpId, recipientPrivateKey: reportRecipientPriv) == nil)
var tamperedBody = vectorReportBody
tamperedBody[tamperedBody.count - 1] ^= 0x01
check("report rejects tampered tag", PasskeyReport.open(body: tamperedBody, nonce: reportNonce, rpId: reportRpId, recipientPrivateKey: reportRecipientPriv) == nil)
let liveSealed = PasskeyReport.seal(reason: "expired", nonce: reportNonce, rpId: reportRpId, epkBase64Url: reportEpk)
let liveSealedB = PasskeyReport.seal(reason: "expired", nonce: reportNonce, rpId: reportRpId, epkBase64Url: reportEpk)
check("report live seal uses fresh ephemeral key", liveSealed != nil && liveSealedB != nil && liveSealed != liveSealedB)
check("report live seal opens with CryptoKit HPKE", liveSealed.flatMap { PasskeyReport.open(body: $0, nonce: reportNonce, rpId: reportRpId, recipientPrivateKey: reportRecipientPriv) } == "expired")
check("report live seal rejects wrong rpId", liveSealed.flatMap { PasskeyReport.open(body: $0, nonce: reportNonce, rpId: "evil.example", recipientPrivateKey: reportRecipientPriv) } == nil)
check("report live seal rejects wrong recipient key", liveSealed.flatMap { PasskeyReport.open(body: $0, nonce: reportNonce, rpId: reportRpId, recipientPrivateKey: Curve25519.KeyAgreement.PrivateKey()) } == nil)
if var tamperedLive = liveSealed {
  tamperedLive[tamperedLive.count - 1] ^= 0x01
  check("report live seal rejects tampered tag", PasskeyReport.open(body: tamperedLive, nonce: reportNonce, rpId: reportRpId, recipientPrivateKey: reportRecipientPriv) == nil)
}
// Extension refusal report sealer fail-closed validation: bad epk, bad reasons, RFC 7748 low-order points.
check("report seal rejects invalid epk", PasskeyReport.seal(reason: reportReason, nonce: reportNonce, rpId: reportRpId, epkBase64Url: "not+valid/base64==") == nil)
check("report seal rejects short epk", PasskeyReport.seal(reason: reportReason, nonce: reportNonce, rpId: reportRpId, epkBase64Url: "AQID") == nil)
check("report seal rejects short nonce", PasskeyReport.seal(reason: reportReason, nonce: Data([1, 2, 3]), rpId: reportRpId, epkBase64Url: reportEpk) == nil)
check("report seal rejects bad reason", PasskeyReport.seal(reason: "bad\"reason", nonce: reportNonce, rpId: reportRpId, epkBase64Url: reportEpk) == nil)
check("report seal rejects empty reason", PasskeyReport.seal(reason: "", nonce: reportNonce, rpId: reportRpId, epkBase64Url: reportEpk) == nil)
let lowOrderPoints = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]
for (idx, pointHex) in lowOrderPoints.enumerated() {
  let badEpk = Base64Url.encode(unhex(pointHex))
  check("report seal rejects RFC 7748 low-order X25519 point #\(idx)",
    PasskeyReport.seal(reason: reportReason, nonce: reportNonce, rpId: reportRpId, epkBase64Url: badEpk) == nil)
}

// Main-app passkey-ready hint sealer (`ios/pubkyring/PubkyReportCrypto.swift`, iOS 15.1+).
let readyHint = vectors["readyHint"] as! [String: Any]
let hintSecretB64Url = readyHint["secretBase64Url"] as! String
let hintSecretRaw = unhex(readyHint["secretHex"] as! String)
let hintKey = SymmetricKey(data: unhex(readyHint["keyHex"] as! String))
let hintAad = Data((readyHint["aad"] as! String).utf8)
let readyVec = readyHint["ready"] as! [String: Any]
let notReadyVec = readyHint["notReady"] as! [String: Any]
let detReadyB64 = PubkyReportCrypto.sealPasskeyReadyHintBase64ForTesting(
  secretBase64Url: hintSecretB64Url,
  passkeyReady: true,
  gcmNonce: unhex(readyVec["gcmNonceHex"] as! String))
let detNotReadyB64 = PubkyReportCrypto.sealPasskeyReadyHintBase64ForTesting(
  secretBase64Url: hintSecretB64Url,
  passkeyReady: false,
  gcmNonce: unhex(notReadyVec["gcmNonceHex"] as! String))
check("ready-hint deterministic ready body matches reference vector",
  detReadyB64.flatMap { Data(base64Encoded: $0) } == unhex(readyVec["bodyHex"] as! String))
check("ready-hint deterministic notReady body matches reference vector",
  detNotReadyB64.flatMap { Data(base64Encoded: $0) } == unhex(notReadyVec["bodyHex"] as! String))
let liveHintA = PubkyReportCrypto.sealPasskeyReadyHintBase64(secretBase64Url: hintSecretB64Url, passkeyReady: true)
  .flatMap { Data(base64Encoded: $0) }
let liveHintB = PubkyReportCrypto.sealPasskeyReadyHintBase64(secretBase64Url: hintSecretB64Url, passkeyReady: true)
  .flatMap { Data(base64Encoded: $0) }
check("ready-hint live seal uses fresh GCM nonce and 31-byte framing",
  liveHintA?.count == 31 && liveHintB?.count == 31 && liveHintA != liveHintB)
let openedLiveHint: Data? = liveHintA.flatMap { body in
  guard body.count == 31, body[0] == 1 else { return nil }
  let box = try? AES.GCM.SealedBox(
    nonce: AES.GCM.Nonce(data: body.subdata(in: 1..<13)),
    ciphertext: body.subdata(in: 13..<15),
    tag: body.subdata(in: 15..<31))
  return box.flatMap { try? AES.GCM.open($0, using: hintKey, authenticating: hintAad) }
}
check("ready-hint live seal decrypts with vector key and AAD", openedLiveHint == Data([0x01, 0x01]))
check("ready-hint rejects non-base64url secret",
  PubkyReportCrypto.sealPasskeyReadyHintBase64(secretBase64Url: "not+valid/base64==", passkeyReady: true) == nil)
check("ready-hint rejects short secret",
  PubkyReportCrypto.sealPasskeyReadyHintBase64(secretBase64Url: "AQID", passkeyReady: true) == nil)
check("ready-hint rejects short raw secret",
  PubkyReportCrypto.sealPasskeyReadyHint(secretRaw: Data(hintSecretRaw.prefix(31)), passkeyReady: true) == nil)
check("report url from the envelope's relay", PasskeyReport.url(envelopeBytes: bytes)?.absoluteString == "https://httprelay.staging.pubky.app/inbox/\(report["channel"] as! String)")
func envelopeWith(relay: String, epk: String? = reportEpk) -> Data {
  var url = "pubkyauth://signin_grant?relay=\(relay.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)&cid=pubky.app"
  if let epk { url += "&epk=\(epk)" }
  var data = Data("PKYWA1".utf8) + Data([1, 0]) + Data([0x70, 0xdb, 0xd8, 0x80]) + reportNonce
  data += Data([UInt8(url.utf8.count >> 8), UInt8(url.utf8.count & 0xff)]) + Data(url.utf8)
  return data
}
check("report url trims the relay's slashes", PasskeyReport.url(envelopeBytes: envelopeWith(relay: report["relay"] as! String))?.absoluteString == (report["url"] as! String))
check("report prepare seals encrypted body", PasskeyReport.prepare(reason: reportReason, envelopeBytes: envelopeWith(relay: report["relay"] as! String), rpId: reportRpId).flatMap { PasskeyReport.open(body: $0.body, nonce: reportNonce, rpId: reportRpId, recipientPrivateKey: reportRecipientPriv) } == reportReason)
check("no report without epk", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://relay.example/inbox", epk: nil)) == nil)
check("no report with bad epk length", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://relay.example/inbox", epk: "AQID")) == nil)
check("no report to an http relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "http://relay.example/inbox")) == nil)
check("no report to a relay with userinfo", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://user:pass@relay.example/inbox")) == nil)
check("no report to a relay with empty userinfo", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://@relay.example/inbox")) == nil)
check("no report to an IPv4 relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://127.0.0.1/inbox")) == nil)
check("no report to a metadata IPv4 relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://169.254.169.254/latest/meta-data")) == nil)
check("no report to a short IPv4 relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://127.1/inbox")) == nil)
check("no report to a numeric IPv4 relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://2130706433/inbox")) == nil)
check("no report to a hex IPv4 relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://0x7f000001/inbox")) == nil)
check("no report to an IPv6 relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://[::1]/inbox")) == nil)
check("no report to a localhost relay", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://localhost/inbox")) == nil)
check("no report to a relay with a query", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://relay.example/inbox?x=1")) == nil)
check("no report to a relay with a fragment", PasskeyReport.url(envelopeBytes: envelopeWith(relay: "https://relay.example/inbox#x")) == nil)
check("no report without an envelope", PasskeyReport.url(envelopeBytes: Data("nope".utf8)) == nil)

// H043: Refusal report delegate refuses 307/308 redirects so sealed bodies are never forwarded.
let redirectResponse = HTTPURLResponse(
  url: URL(string: "https://httprelay.staging.pubky.app/inbox/chan")!,
  statusCode: 307, httpVersion: "HTTP/1.1",
  headerFields: ["Location": "https://evil.example/steal"])!
let redirectNewRequest = URLRequest(url: URL(string: "https://evil.example/steal")!)
let dummySession = URLSession(configuration: .ephemeral)
let dummyTask = dummySession.dataTask(with: URL(string: "https://httprelay.staging.pubky.app/inbox/chan")!)
var followedRequest: URLRequest? = redirectNewRequest
PasskeyReport.noRedirectDelegate.urlSession(
  dummySession, task: dummyTask, willPerformHTTPRedirection: redirectResponse,
  newRequest: redirectNewRequest
) { followedRequest = $0 }
check("report noRedirectDelegate blocks 307 redirect (H043)", followedRequest == nil)
dummySession.invalidateAndCancel()

check("credential id", hex(PasskeyShared.credentialId(rpId: cred["rpId"] as! String, pubky: cred["pubky"] as! String)) == cred["hex"] as! String)

let ceremony = P256.Signing.PrivateKey()
let point = ceremony.publicKey.x963Representation
let cose = WebAuthnEncoding.coseKey(ceremony.publicKey)
let expectedCose = unhex("a5010203262001215820") + point.subdata(in: 1..<33) + unhex("225820") + point.subdata(in: 33..<65)
check("COSE key encoding", cose == expectedCose)
let credId = Data(repeating: 7, count: 16)
let attested = WebAuthnEncoding.attestedCredentialData(credentialId: credId, publicKey: ceremony.publicKey)
check("attested credential data", attested == Data(count: 16) + unhex("0010") + credId + expectedCose)
let authData = WebAuthnEncoding.authenticatorData(rpId: rpId, userVerified: true)
check("authenticator data", authData == Data(SHA256.hash(data: Data(rpId.utf8))) + unhex("1d00000000"))
let regAuthData = WebAuthnEncoding.authenticatorData(rpId: rpId, userVerified: true, attestedCredentialData: attested)
check("registration flags", regAuthData[32] == 0x5d)
let attestation = WebAuthnEncoding.noneAttestationObject(authData: regAuthData)
var expectedAttestation = unhex("a363666d74646e6f6e656761747453746d74a0686175746844617461")
expectedAttestation.append(regAuthData.count < 256 ? Data([0x58, UInt8(regAuthData.count)]) : Data([0x59, UInt8(regAuthData.count >> 8), UInt8(regAuthData.count & 0xff)]))
check("none attestation object", attestation == expectedAttestation + regAuthData)

// Consent sheet: the extension's ports of Ring's i18n, AuthSummary, display helpers, icons and Facehash.
let locales = URL(fileURLWithPath: path).deletingLastPathComponent().appendingPathComponent("../../../src/i18n/locales")
let localeData = try ["en", "es"].reduce(into: [String: Data]()) {
  $0[$1] = try Data(contentsOf: locales.appendingPathComponent("\($1).json"))
}
let en = RingStringTable(tables: localeData, preferredLanguages: ["en-GB"])
let es = RingStringTable(tables: localeData, preferredLanguages: ["es-ES", "en"])
check("language from the first preferred language", es.language == "es")
check("unsupported language falls back to English", RingStringTable.language(preferredLanguages: ["fr-FR", "es"]) == "en")
check("underscore locale", RingStringTable.language(preferredLanguages: ["es_MX"]) == "es")
check("string lookup", en.t("auth.authorize") == "Authorize")
check("interpolation", en.t("auth.authorized", ["pubky": "abc"]) == "Authorized with: abc")
check("Spanish lookup", es.t("auth.showDetails") != en.t("auth.showDetails"))
check("missing key", en.t("auth.nope") == "auth.nope")
check("passkey rejection keys exist", ["malformed", "expired", "lifetime", "replayed", "unsupported_link", "insecure_relay", "client_id_mismatch", "origin_mismatch"].allSatisfy { en.t("passkey.errors.\($0)") != "passkey.errors.\($0)" && es.t("passkey.errors.\($0)") != "passkey.errors.\($0)" })
check("rejection raw values match the i18n keys", PasskeyPolicy.Rejection.unsupportedLink.rawValue == "unsupported_link")
for key in ["not_pubky_request", "no_pubkys", "request_not_found", "ios_too_old", "secret_unavailable", "expected_signer_mismatch"] {
  check("iOS error \(key) in en and es", en.t("passkey.errors.\(key)") != "passkey.errors.\(key)" && es.t("passkey.errors.\(key)") != en.t("passkey.errors.\(key)"))
}
for key in ["title", "message", "swipeToConfirm"] {
  check("iOS register \(key) in en and es", en.t("passkey.register.\(key)") != "passkey.register.\(key)" && es.t("passkey.register.\(key)") != en.t("passkey.register.\(key)"))
}
for key in ["rememberSite", "rememberSiteHint"] {
  check("iOS \(key) in en and es", en.t("passkey.\(key)") != "passkey.\(key)" && es.t("passkey.\(key)") != en.t("passkey.\(key)"))
}
for key in ["defaultRelayNotice", "authRequired", "httpError", "timeout", "networkError", "responseTooLarge", "invalidJson", "missingRelay", "disallowedRelay"] {
  check("iOS mailbox \(key) in en and es", en.t("passkey.mailbox.\(key)") != "passkey.mailbox.\(key)" && es.t("passkey.mailbox.\(key)") != en.t("passkey.mailbox.\(key)"))
}
check("default relay notice names httprelay.pubky.app", PasskeyMailbox.defaultRelayNotice(t: en.t) == "Using Ring's default relay (httprelay.pubky.app).")
check("authRequired toast mentions /.well-known/pubky-auth.json", PasskeyMailbox.RelayDiscoveryError.authRequired(statusCode: 401).toastMessage(t: en.t).contains("/.well-known/pubky-auth.json"))
check("httpStatus toast interpolates status code", PasskeyMailbox.RelayDiscoveryError.httpStatus(500).toastMessage(t: en.t) == "Site relay config returned HTTP 500.")

func summary(_ table: RingStringTable, _ caps: [AuthCapability], authorised: Bool = false) -> (text: String, bold: [String]) {
  let runs = AuthSummaryText.runs(capabilities: caps, authorised: authorised, t: table.t)
  return (runs.map(\.text).joined(), runs.filter(\.bold).map(\.text))
}
let single = summary(en, [AuthCapability(path: "/pub/pubky.app/", permission: "rw")])
check("summary single scope", single.text == "A service is requesting permission to read and edit your pubky.app data.")
check("summary scope is bold", single.bold == ["pubky.app"])
let encryptedSummary = summary(en, [
  AuthCapability(path: "/pub/pubky.app/", permission: "rw"), AuthCapability(path: "/priv/pubky.app/", permission: "rwe"),
  AuthCapability(path: "/priv/paykit/", permission: "rwe"),
])
check("summary dedupes scopes and includes encryption", encryptedSummary.text == "A service is requesting permission to read and edit your pubky.app and paykit data, including encrypted data.")
check("summary bold runs", encryptedSummary.bold == ["pubky.app and paykit", "encrypted"])
check("summary mixed access", summary(en, [AuthCapability(path: "/pub/one/", permission: "r"), AuthCapability(path: "/pub/two/", permission: "w")]).text == "A service is requesting permission to access your one and two data.")
check("summary root", summary(en, [AuthCapability(path: "/", permission: "rw")]).text == "A service is requesting permission to read and edit all your data.")
check("summary success", summary(en, [AuthCapability(path: "/pub/pubky.app/", permission: "r")], authorised: true).text == "You gave the service permission to read your pubky.app data.")
check("summary identity success", summary(en, [], authorised: true).text == "You gave the service permission to verify your pubky identity.")
check("summary identity request", summary(en, [AuthCapability(path: "/pub/x/", permission: "")]).text == en.t("auth.identityRequestSummary"))
check("summary Spanish ordering", summary(es, [AuthCapability(path: "/priv/pubky.app/", permission: "rwe")]).text == "Un servicio solicita permiso para leer y editar tus datos de pubky.app, incluidos los datos cifrados.")

let caps = AuthCapability.parse("/priv/chat/:rwe,/priv/keys/:e,/pub/pubky.app/:rw")
check("capabilities parse", caps == [AuthCapability(path: "/priv/chat/", permission: "rwe"), AuthCapability(path: "/priv/keys/", permission: "e"), AuthCapability(path: "/pub/pubky.app/", permission: "rw")])
check("encryption detected", AuthCapability.hasEncryption(caps))
check("declining encryption", AuthCapability.serialise(AuthCapability.approved(caps, encryptionApproved: false)) == "/priv/chat/:rw,/pub/pubky.app/:rw")
check("approving encryption", AuthCapability.serialise(AuthCapability.approved(caps, encryptionApproved: true)) == "/priv/chat/:rwe,/priv/keys/:e,/pub/pubky.app/:rw")

check("snapshot identity reads with and without managedHere", [
  (#"{"pubky":"a","storeKey":"a","name":""}"#, nil), (#"{"pubky":"a","storeKey":"a","name":"","managedHere":true}"#, true),
].allSatisfy { (json: String, expected: Bool?) in
  (try? JSONDecoder().decode(PasskeySnapshot.Identity.self, from: Data(json.utf8))).map { $0.managedHere == expected } == true
})
func writesFiles(_ path: String, _ permission: String) -> Bool {
  AuthCapability.writesManagementFiles([AuthCapability(path: path, permission: permission)])
}
// The lists are shared with __tests__/authCapabilities.test.ts.
struct ManagementPaths: Decodable {
  struct Capability: Decodable {
    let path: String
    let permission: String
  }
  struct Request: Decodable {
    let name: String
    let capabilities: [Capability]
    let warns: Bool
  }
  let covered: [String]
  let notCovered: [String]
  let writing: [String]
  let notWriting: [String]
  let requests: [Request]
}
let managementPaths = try! JSONDecoder().decode(
  ManagementPaths.self,
  from: Data(
    contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]).deletingLastPathComponent()
      .appendingPathComponent("management-paths.json")))
check(
  "management path lists are not empty",
  ![managementPaths.covered, managementPaths.notCovered, managementPaths.writing, managementPaths.notWriting].contains { $0.isEmpty }
    && !managementPaths.requests.isEmpty)
for path in managementPaths.covered {
  check("management files written by \(path)", managementPaths.writing.allSatisfy { writesFiles(path, $0) })
  check("management files not written by \(path) without write access", !managementPaths.notWriting.contains { writesFiles(path, $0) })
}
for path in managementPaths.notCovered {
  check("management files not written by \(path)", !managementPaths.writing.contains { writesFiles(path, $0) })
}
for request in managementPaths.requests {
  let capabilities = request.capabilities.map { AuthCapability(path: $0.path, permission: $0.permission) }
  check("management files, \(request.name)", AuthCapability.writesManagementFiles(capabilities) == request.warns)
}

check("truncatePubky z32", RingFormat.truncatePubky("abcdefghijklmnop") == "abcde...lmnop")
check("truncatePubky pk: prefix", RingFormat.truncatePubky("pk:abcdefghijklmnop") == "ab...lmnop")
check("truncatePubky short", RingFormat.truncatePubky("pk:abc") == "abc")
check("name truncation", RingFormat.truncate("A long pubky name", 8) == "A long p...bky name")
check("default names", RingFormat.isDefaultName("pubky #3") && RingFormat.isDefaultName("Pubky #12 (Bitkit)"))
check("not default names", !RingFormat.isDefaultName("pubky #") && !RingFormat.isDefaultName("pubky #3x") && !RingFormat.isDefaultName("Alice"))
check("avatar initial from name", RingFormat.avatarInitial(name: " alice", seed: "xyz") == "A")
check("avatar initial from seed", RingFormat.avatarInitial(name: "pubky #2", seed: "xyz") == "X" && RingFormat.avatarInitial(name: "", seed: "xyz") == "X")
check("avatar seed", RingFormat.avatarSeed("pk:abc ") == "abc")

let faces: [(String, Int, RingFacehash.FaceType, Int, RingPoint, RingPoint)] = [
  ("8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo", 1427496531, .curved, 3, RingPoint(x: 0, y: -1), RingPoint(x: 56, y: 50)),
  ("o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo", 1455527243, .curved, 5, RingPoint(x: 1, y: 0), RingPoint(x: 50, y: 56)),
  ("a", 97, .cross, 1, RingPoint(x: -1, y: -1), RingPoint(x: 56, y: 44)),
  ("", 0, .round, 0, RingPoint(x: -1, y: 1), RingPoint(x: 44, y: 44)),
]
for (seed, hash, face, colour, rotation, gradient) in faces {
  let facehash = RingFacehash(seed: seed, colourCount: 6)
  check("facehash \(seed.prefix(6)) matches react-native-facehash", facehash.hash == hash && facehash.faceType == face && facehash.colourIndex == colour && facehash.rotation == rotation && facehash.gradientCentre == gradient)
}
check("facehash hash wraps like JS", RingFacehash.stringHash(String(repeating: "z", count: 64)) >= 0)
let crossTransform = RingFacehash(seed: "a", colourCount: 6).transform
let close = { (p: RingPoint, x: Double, y: Double) in abs(p.x - x) < 1e-9 && abs(p.y - y) < 1e-9 }
check("facehash transform origin", close(crossTransform.apply(RingPoint(x: 0, y: 0)), 16.173225314884178, 34.94241119661852))
check("facehash transform corner", close(crossTransform.apply(RingPoint(x: 71, y: 23)), 72.36376481111625, 51.13758880338149))
check("single colour palette", RingFacehash(seed: "a", colourCount: 1).colourIndex == 0)

check("path parse", RingSVGPath.parse("M2 12h20") == [.move(RingPoint(x: 2, y: 12)), .line(RingPoint(x: 22, y: 12))])
check("relative path parse", RingSVGPath.parse("m12 19-7-7 7-7") == [.move(RingPoint(x: 12, y: 19)), .line(RingPoint(x: 5, y: 12)), .line(RingPoint(x: 12, y: 5))])
func endPoint(_ commands: [RingPathCommand]) -> RingPoint? {
  var point: RingPoint?
  for command in commands {
    switch command {
    case .move(let p), .line(let p), .quad(_, let p), .cubic(_, _, let p): point = p
    case .close: break
    }
  }
  return point
}
if let end = endPoint(RingSVGPath.parse("M2.062 12.348a1 1 0 0 1 0-.696")) {
  check("compact arc numbers", close(end, 2.062, 11.652))
}
if case .cubic(_, _, let mid)? = RingSVGPath.parse("M0 0A10 10 0 0 1 20 0").last {
  check("arc end point", close(mid, 20, 0))
}
let quarter = RingSVGPath.arc(from: RingPoint(x: 10, y: 0), to: RingPoint(x: 0, y: 10), rx: 10, ry: 10, rotation: 0, largeArc: false, sweep: true)
if case .cubic(let c1, let c2, _)? = quarter.first {
  check("quarter arc is one cubic with the standard handle", quarter.count == 1 && close(c1, 10, 5.5228474983079) && close(c2, 5.5228474983079, 10))
}
for icon in RingIcon.allCases {
  let all = icon.paths.stroke.map(RingSVGPath.parse)
  let inside = all.allSatisfy { commands in
    !commands.isEmpty && commands.allSatisfy { command in
      switch command {
      case .move(let p), .line(let p), .quad(_, let p), .cubic(_, _, let p): return (0...24).contains(p.x) && (0...24).contains(p.y)
      case .close: return true
      }
    }
  }
  check("icon \(icon) parses inside its 24×24 box", inside)
}
let arrow = RingSVGPath.parse(RingSwipeArrow.path)
check("swipe arrow parses", arrow.count > 20 && arrow.last == .close)
for face in RingFacehash.FaceType.allCases {
  var facehash = RingFacehash(seed: "", colourCount: 6)
  for seed in ["", "a", "b", "c", "d", "e", "f", "g"] where RingFacehash(seed: seed, colourCount: 6).faceType == face {
    facehash = RingFacehash(seed: seed, colourCount: 6)
  }
  let eyes = (facehash.geometry.leftEye + facehash.geometry.rightEye).map(RingSVGPath.parse)
  check("face \(face) eyes parse", facehash.faceType != face || eyes.allSatisfy { $0.count > 3 && $0.last == .close })
}

check("sheet drag begins downwards", RingSheetDrag.shouldBegin(translationX: 3, translationY: 12, scrollAtTop: true))
check("sheet drag leaves the horizontal swipe alone", !RingSheetDrag.shouldBegin(translationX: 14, translationY: 10, scrollAtTop: true))
check("sheet drag ignores upward drags", !RingSheetDrag.shouldBegin(translationX: 0, translationY: -12, scrollAtTop: true))
check("sheet drag waits for the scroll top", !RingSheetDrag.shouldBegin(translationX: 0, translationY: 12, scrollAtTop: false))
check("sheet drag dismisses past a quarter", RingSheetDrag.shouldDismiss(translationY: 201, velocityY: 0, height: 800))
check("sheet drag springs back short of a quarter", !RingSheetDrag.shouldDismiss(translationY: 199, velocityY: 0, height: 800))
check("sheet drag dismisses on a fling", RingSheetDrag.shouldDismiss(translationY: 40, velocityY: 1200, height: 800))
check("sheet drag ignores an upward fling", !RingSheetDrag.shouldDismiss(translationY: 0, velocityY: 1200, height: 800))

check("passkey keychain group is isolated from ring private group", PasskeyShared.passkeyKeychainGroup.hasSuffix("app.pubkyring.passkey"))
check("pubkySecretService uses pubky-secret prefix", PasskeyShared.pubkySecretService(for: "pk123") == "pubky-secret:pk123")
check("isValidSecretKey accepts 64-char hex (mixed case)", PasskeyShared.isValidSecretKey(String(repeating: "0aBcDeF9", count: 8)))
check("isValidSecretKey rejects legacy JSON containing mnemonic", !PasskeyShared.isValidSecretKey("{\"secretKey\":\"\(String(repeating: "a", count: 64))\",\"mnemonic\":\"abandon\"}"))
check("isValidSecretKey rejects short or long values", !PasskeyShared.isValidSecretKey(String(repeating: "a", count: 63)) && !PasskeyShared.isValidSecretKey(String(repeating: "a", count: 65)))
check("isValidSecretKey rejects non-hex characters", !PasskeyShared.isValidSecretKey(String(repeating: "g", count: 64)))
check("isValidSecretKey rejects whitespace-padded hex", !PasskeyShared.isValidSecretKey(" " + String(repeating: "a", count: 63)))

// L5: Adopted secret validation (64 lowercase hex + derived Ed25519 z32 public key match)
let rfc8032Secret = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
let rfc8032Pubky = "47pjoycnsrfmxikm95jh13y88e8qnhzu5kungjpxyepgt7a8krpy"
check("derivePubky matches RFC 8032 test vector 1", PasskeyShared.derivePubky(fromSecretKeyHex: rfc8032Secret) == rfc8032Pubky)
check("isValidAdoptedSecretKey accepts matching lowercase secret", PasskeyShared.isValidAdoptedSecretKey(rfc8032Secret, expectedPubky: rfc8032Pubky))
check("isValidAdoptedSecretKey rejects uppercase hex (parity with sharedPubky.ts)", !PasskeyShared.isValidAdoptedSecretKey(rfc8032Secret.uppercased(), expectedPubky: rfc8032Pubky))
check("isValidAdoptedSecretKey rejects secret for a different pubky", !PasskeyShared.isValidAdoptedSecretKey(rfc8032Secret, expectedPubky: "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo"))
check("isValidAdoptedSecretKey rejects malformed secret", !PasskeyShared.isValidAdoptedSecretKey("not-a-secret", expectedPubky: rfc8032Pubky))
check("isValidOwnedSecretKey accepts matching lowercase secret", PasskeyShared.isValidOwnedSecretKey(rfc8032Secret, expectedPubky: rfc8032Pubky))
check("isValidOwnedSecretKey accepts matching uppercase hex", PasskeyShared.isValidOwnedSecretKey(rfc8032Secret.uppercased(), expectedPubky: rfc8032Pubky))
check("isValidOwnedSecretKey rejects secret for a different pubky", !PasskeyShared.isValidOwnedSecretKey(rfc8032Secret, expectedPubky: "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo"))
check("isValidOwnedSecretKey rejects legacy JSON", !PasskeyShared.isValidOwnedSecretKey("{\"secretKey\":\"\(rfc8032Secret)\"}", expectedPubky: rfc8032Pubky))

// L3: Atomic nonce check-and-insert (tryConsume), replay rejection, expiry pruning, release
let nonceSuiteName = "passkey.vectorcheck.\(UUID().uuidString)"
let nonceDefaults = UserDefaults(suiteName: nonceSuiteName)!
let testNonce = Data(repeating: 0x42, count: 16)
check("nonce tryConsume succeeds first time", PasskeyNonceCache.tryConsume(testNonce, until: 2000, now: 1900, defaults: nonceDefaults))
check("nonce tryConsume fails on immediate replay", !PasskeyNonceCache.tryConsume(testNonce, until: 2000, now: 1900, defaults: nonceDefaults))
check("nonce has reports active nonce", PasskeyNonceCache.has(testNonce, now: 2030, defaults: nonceDefaults))
check("nonce has expires past clock skew", !PasskeyNonceCache.has(testNonce, now: 2031, defaults: nonceDefaults))
check("nonce tryConsume succeeds after expiry", PasskeyNonceCache.tryConsume(testNonce, until: 2200, now: 2031, defaults: nonceDefaults))
PasskeyNonceCache.release(testNonce, now: 2031, defaults: nonceDefaults)
check("nonce release allows retry before signing", PasskeyNonceCache.tryConsume(testNonce, until: 2200, now: 2031, defaults: nonceDefaults))
nonceDefaults.removePersistentDomain(forName: nonceSuiteName)

// L7: Registered rpIds cap (20 per pubky), expiry (90 days), and legacy array migration
let rpSuiteName = "passkey.rpids.\(UUID().uuidString)"
let rpDefaults = UserDefaults(suiteName: rpSuiteName)!
let testPubky = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo"
let baseNow: TimeInterval = 1_800_000_000
for i in 1...25 {
  PasskeyShared.addRegisteredRpId(
    "site-\(String(format: "%02d", i)).example", pubky: testPubky, now: baseNow + Double(i), defaults: rpDefaults)
}
let capped = PasskeyShared.registeredRpIds(now: baseNow + 30, defaults: rpDefaults)[testPubky] ?? []
check("registered rpIds capped at 20 per pubky", capped.count == PasskeyShared.maxRegisteredRpIdsPerPubky)
check("registered rpIds evicts oldest when over cap", !capped.contains("site-01.example") && !capped.contains("site-05.example") && capped.contains("site-06.example") && capped.contains("site-25.example"))
let afterExpiry = PasskeyShared.registeredRpIds(now: baseNow + PasskeyShared.registeredRpIdLifetimeSeconds + 100, defaults: rpDefaults)[testPubky] ?? []
check("registered rpIds expire after 90 days", afterExpiry.isEmpty)
rpDefaults.set([testPubky: ["legacy.example"]], forKey: PasskeyShared.registeredRpIdsKey)
check("registered rpIds reads legacy array entries", PasskeyShared.registeredRpIds(now: baseNow, defaults: rpDefaults)[testPubky] == ["legacy.example"])

// H063: Pruning registeredRpIds on identity delete and wipe keeps 20-cap + 90-day expiry intact
let secondPubky = "47pjoycnsrfmxikm95jh13y88e8qnhzu5kungjpxyepgt7a8krpy"
PasskeyShared.clearRegisteredRpIds(defaults: rpDefaults)
let pruneT0 = baseNow
let pruneT1 = baseNow + PasskeyShared.registeredRpIdLifetimeSeconds - 10
let pruneT2 = baseNow + PasskeyShared.registeredRpIdLifetimeSeconds + 10
PasskeyShared.addRegisteredRpId("old.example", pubky: secondPubky, now: pruneT0, defaults: rpDefaults)
PasskeyShared.addRegisteredRpId("one.example", pubky: testPubky, now: pruneT1, defaults: rpDefaults)
PasskeyShared.addRegisteredRpId("two.example", pubky: secondPubky, now: pruneT1, defaults: rpDefaults)
check("before prune secondPubky holds both old and recent rpIds", PasskeyShared.registeredRpIds(now: pruneT1, defaults: rpDefaults)[secondPubky] == ["old.example", "two.example"])
PasskeyShared.removeRegisteredRpIds(forPubky: "pk:\(testPubky)", now: pruneT2, defaults: rpDefaults)
let afterPrune = PasskeyShared.registeredRpIds(now: pruneT2, defaults: rpDefaults)
check("removeRegisteredRpIds drops deleted pubky (with pk: prefix)", afterPrune[testPubky] == nil)
check("removeRegisteredRpIds preserves other pubkys and enforces 90-day expiry", afterPrune[secondPubky] == ["two.example"])
// Preserve replay nonces when clearing all registeredRpIds on wipe.
let wipeNonce = Data(repeating: 0x99, count: 16)
_ = PasskeyNonceCache.tryConsume(wipeNonce, until: 3000, now: 2900, defaults: rpDefaults)
PasskeyShared.clearRegisteredRpIds(defaults: rpDefaults)
check("clearRegisteredRpIds removes all entries", PasskeyShared.registeredRpIds(now: pruneT2 + 1, defaults: rpDefaults).isEmpty)
check("clearRegisteredRpIds keeps replay nonce denylist intact", PasskeyNonceCache.has(wipeNonce, now: 2900, defaults: rpDefaults))

// "Remember this site" checkbox decision logic (iOS sign-in Details view, L7-safe)
let prefSuiteName = "passkey.sitepref.\(UUID().uuidString)"
let prefDefaults = UserDefaults(suiteName: prefSuiteName)!
let knownBuiltIn = ["pubky.app", "staging.pubky.app"]
let demoSite = "pubky-ring-demo.vercel.app"
let otherSite = "notes.example.org"
let prefT0: TimeInterval = 1_900_000_000

// Known trusted rpId checks (used by the basic passkey header shield and site preference)
check("isKnownRpId true for built-in pubky.app and staging.pubky.app", PasskeySitePreference.isKnownRpId("pubky.app", knownRpIds: knownBuiltIn) && PasskeySitePreference.isKnownRpId("staging.pubky.app", knownRpIds: knownBuiltIn))
check("isKnownRpId true for uppercase and trailing-dot built-ins", PasskeySitePreference.isKnownRpId("PUBKY.APP.", knownRpIds: knownBuiltIn) && PasskeySitePreference.isKnownRpId("Staging.Pubky.App", knownRpIds: []))
check("isKnownRpId true for configured extra knownRpIds", PasskeySitePreference.isKnownRpId(demoSite, knownRpIds: knownBuiltIn + [demoSite]))
check("isKnownRpId false for lookalike and unknown domains", !PasskeySitePreference.isKnownRpId("pubkyy.app", knownRpIds: knownBuiltIn) && !PasskeySitePreference.isKnownRpId(demoSite, knownRpIds: knownBuiltIn) && !PasskeySitePreference.isKnownRpId("localhost", knownRpIds: knownBuiltIn))

// Show/hide rules
check("site preference hidden for built-in pubky.app", !PasskeySitePreference.shouldShow(rpId: "pubky.app", knownRpIds: knownBuiltIn))
check("site preference hidden for built-in staging.pubky.app", !PasskeySitePreference.shouldShow(rpId: "staging.pubky.app", knownRpIds: knownBuiltIn))
check("site preference hidden for built-ins even with empty snapshot knownRpIds", !PasskeySitePreference.shouldShow(rpId: "pubky.app", knownRpIds: []) && !PasskeySitePreference.shouldShow(rpId: "staging.pubky.app", knownRpIds: []))
check("site preference hidden for uppercase and trailing-dot built-ins", !PasskeySitePreference.shouldShow(rpId: "PUBKY.APP.", knownRpIds: knownBuiltIn) && !PasskeySitePreference.shouldShow(rpId: "Staging.Pubky.App", knownRpIds: knownBuiltIn))
check("site preference hidden for extra configured knownRpIds", !PasskeySitePreference.shouldShow(rpId: demoSite, knownRpIds: knownBuiltIn + [demoSite]))
check("site preference hidden for empty or oversize rpId", !PasskeySitePreference.shouldShow(rpId: "   ", knownRpIds: knownBuiltIn) && !PasskeySitePreference.shouldShow(rpId: String(repeating: "a", count: 254), knownRpIds: knownBuiltIn))
check("site preference shown for non-known site", PasskeySitePreference.shouldShow(rpId: demoSite, knownRpIds: knownBuiltIn))

// Default state: unticked when not remembered, ticked when remembered and unexpired, re-evaluated per pubky
let unrememberedState = PasskeySitePreference.initialState(rpId: demoSite, pubky: testPubky, knownRpIds: knownBuiltIn, now: prefT0, defaults: prefDefaults)
check("default state unticked when site is not remembered", unrememberedState == PasskeySitePreference.InitialState(isVisible: true, isRemembered: false, isChecked: false))
let knownState = PasskeySitePreference.initialState(rpId: "pubky.app", pubky: testPubky, knownRpIds: knownBuiltIn, now: prefT0, defaults: prefDefaults)
check("known rpId initial state is hidden and unticked", knownState == PasskeySitePreference.InitialState(isVisible: false, isRemembered: false, isChecked: false))

// Apply-on-success-only & L7 decision matrix
check("no-op when sign-in does not succeed (ticked)", PasskeySitePreference.action(isVisible: true, wasRemembered: false, isChecked: true, signInSucceeded: false) == .none)
check("no-op when sign-in does not succeed (unticking remembered)", PasskeySitePreference.action(isVisible: true, wasRemembered: true, isChecked: false, signInSucceeded: false) == .none)
check("no-op when consent was not shown (DEBUG autoAuth)", PasskeySitePreference.action(isVisible: true, wasRemembered: false, isChecked: true, signInSucceeded: true, consentShown: false) == .none)
check("no-op when checkbox is hidden for known rpId", PasskeySitePreference.action(isVisible: false, wasRemembered: false, isChecked: true, signInSucceeded: true) == .none)
check("no-op when unremembered site stays unticked on success", PasskeySitePreference.action(isVisible: true, wasRemembered: false, isChecked: false, signInSucceeded: true) == .none)
check("remember when unremembered site is ticked on success", PasskeySitePreference.action(isVisible: true, wasRemembered: false, isChecked: true, signInSucceeded: true) == .remember)
check("remember (refresh) when remembered site stays ticked on success", PasskeySitePreference.action(isVisible: true, wasRemembered: true, isChecked: true, signInSucceeded: true) == .remember)
check("forget when remembered site is unticked on success", PasskeySitePreference.action(isVisible: true, wasRemembered: true, isChecked: false, signInSucceeded: true) == .forget)

// H060/H061/H063 snapshot guard: refuse to write if identity no longer exists
let blockedWrite = PasskeySitePreference.applyToStorage(
  action: .remember, rpId: demoSite, pubky: testPubky, identityExists: { false }, now: prefT0, defaults: prefDefaults)
check("applyToStorage refuses remember when identity is gone from snapshot", !blockedWrite && !PasskeyShared.isRegisteredRpId(demoSite, pubky: testPubky, now: prefT0, defaults: prefDefaults))

// Remember persists for testPubky only; switching pubky re-evaluates state
let rememberedOk = PasskeySitePreference.applyToStorage(
  action: .remember, rpId: demoSite, pubky: testPubky, identityExists: { true }, now: prefT0, defaults: prefDefaults)
check("applyToStorage remembers site when identity exists", rememberedOk && PasskeyShared.isRegisteredRpId(demoSite, pubky: testPubky, now: prefT0, defaults: prefDefaults))
check("isRegisteredRpId matches case-insensitively and with pk: prefix", PasskeyShared.isRegisteredRpId("PUBKY-RING-DEMO.VERCEL.APP.", pubky: "pk:\(testPubky)", now: prefT0, defaults: prefDefaults))
let rememberedStateA = PasskeySitePreference.initialState(rpId: demoSite, pubky: testPubky, knownRpIds: knownBuiltIn, now: prefT0 + 10, defaults: prefDefaults)
let unrememberedStateB = PasskeySitePreference.initialState(rpId: demoSite, pubky: secondPubky, knownRpIds: knownBuiltIn, now: prefT0 + 10, defaults: prefDefaults)
check("default state ticked for pubky A after remember", rememberedStateA == PasskeySitePreference.InitialState(isVisible: true, isRemembered: true, isChecked: true))
check("remembered site is still excluded from isKnownRpId", !PasskeySitePreference.isKnownRpId(demoSite, knownRpIds: knownBuiltIn))
check("re-evaluating for pubky B shows unticked", unrememberedStateB == PasskeySitePreference.InitialState(isVisible: true, isRemembered: false, isChecked: false))

// Timestamp refresh extends 90-day expiry window
let prefT60Days = prefT0 + 60 * 24 * 60 * 60
let prefT95Days = prefT0 + 95 * 24 * 60 * 60
PasskeyShared.addRegisteredRpId(otherSite, pubky: testPubky, now: prefT0, defaults: prefDefaults)
_ = PasskeySitePreference.applyToStorage(
  action: .remember, rpId: demoSite, pubky: testPubky, identityExists: { true }, now: prefT60Days, defaults: prefDefaults)
check("re-remembering refreshes timestamp past original 90-day expiry", PasskeyShared.isRegisteredRpId(demoSite, pubky: testPubky, now: prefT95Days, defaults: prefDefaults))
check("unrefreshed sibling expires after 90 days and defaults to unticked", !PasskeyShared.isRegisteredRpId(otherSite, pubky: testPubky, now: prefT95Days, defaults: prefDefaults) && PasskeySitePreference.initialState(rpId: otherSite, pubky: testPubky, knownRpIds: knownBuiltIn, now: prefT95Days, defaults: prefDefaults) == PasskeySitePreference.InitialState(isVisible: true, isRemembered: false, isChecked: false))

// Forgetting removes only the targeted rpId for that pubky and preserves other sites/pubkys
PasskeyShared.addRegisteredRpId(otherSite, pubky: testPubky, now: prefT60Days, defaults: prefDefaults)
PasskeyShared.addRegisteredRpId(demoSite, pubky: secondPubky, now: prefT60Days, defaults: prefDefaults)
let blockedForget = PasskeySitePreference.applyToStorage(
  action: .forget, rpId: demoSite, pubky: testPubky, identityExists: { false }, now: prefT60Days + 1, defaults: prefDefaults)
check("applyToStorage skips forget when identity is gone from snapshot", !blockedForget && PasskeyShared.isRegisteredRpId(demoSite, pubky: testPubky, now: prefT60Days + 1, defaults: prefDefaults))
let forgotOk = PasskeySitePreference.applyToStorage(
  action: .forget, rpId: demoSite, pubky: testPubky, identityExists: { true }, now: prefT60Days + 2, defaults: prefDefaults)
check("forget removes targeted rpId for selected pubky", forgotOk && !PasskeyShared.isRegisteredRpId(demoSite, pubky: testPubky, now: prefT60Days + 2, defaults: prefDefaults))
check("forget preserves other rpIds for same pubky", PasskeyShared.isRegisteredRpId(otherSite, pubky: testPubky, now: prefT60Days + 2, defaults: prefDefaults))
check("forget preserves same rpId for other pubky", PasskeyShared.isRegisteredRpId(demoSite, pubky: secondPubky, now: prefT60Days + 2, defaults: prefDefaults))
check("after forget initialState returns unticked for that pubky", PasskeySitePreference.initialState(rpId: demoSite, pubky: testPubky, knownRpIds: knownBuiltIn, now: prefT60Days + 2, defaults: prefDefaults) == PasskeySitePreference.InitialState(isVisible: true, isRemembered: false, isChecked: false))

// 20-rpId cap + refresh LRU behaviour
PasskeyShared.clearRegisteredRpIds(defaults: prefDefaults)
for i in 1...20 {
  PasskeyShared.addRegisteredRpId(
    "cap-\(String(format: "%02d", i)).example", pubky: testPubky, now: prefT0 + Double(i), defaults: prefDefaults)
}
// Refresh oldest entry (cap-01) then add cap-21: cap-02 should be evicted, cap-01 kept
_ = PasskeySitePreference.applyToStorage(
  action: .remember, rpId: "cap-01.example", pubky: testPubky, identityExists: { true }, now: prefT0 + 25, defaults: prefDefaults)
_ = PasskeySitePreference.applyToStorage(
  action: .remember, rpId: "cap-21.example", pubky: testPubky, identityExists: { true }, now: prefT0 + 26, defaults: prefDefaults)
check("cap stays at 20 after remember overflow", (PasskeyShared.registeredRpIds(now: prefT0 + 30, defaults: prefDefaults)[testPubky]?.count ?? 0) == PasskeyShared.maxRegisteredRpIdsPerPubky)
check("refreshed oldest entry survives cap eviction whilst unrefreshed cap-02 is evicted", PasskeyShared.isRegisteredRpId("cap-01.example", pubky: testPubky, now: prefT0 + 30, defaults: prefDefaults) && !PasskeyShared.isRegisteredRpId("cap-02.example", pubky: testPubky, now: prefT0 + 30, defaults: prefDefaults) && PasskeyShared.isRegisteredRpId("cap-21.example", pubky: testPubky, now: prefT0 + 30, defaults: prefDefaults))

// Legacy array forget
prefDefaults.set([testPubky: ["legacy-a.example", "legacy-b.example"]], forKey: PasskeyShared.registeredRpIdsKey)
PasskeyShared.removeRegisteredRpId("legacy-a.example", forPubky: testPubky, now: prefT0, defaults: prefDefaults)
check("removeRegisteredRpId removes target from legacy array and keeps sibling", !PasskeyShared.isRegisteredRpId("legacy-a.example", pubky: testPubky, now: prefT0, defaults: prefDefaults) && PasskeyShared.isRegisteredRpId("legacy-b.example", pubky: testPubky, now: prefT0, defaults: prefDefaults))

// Credential userName helper matches PubkyPasskey.m syncIdentities fallback
let namedIdentity = PasskeySnapshot.Identity(pubky: testPubky, storeKey: testPubky, name: "Alice", displayName: "Alice", sourceApp: nil, managedHere: nil)
let unnamedIdentity = PasskeySnapshot.Identity(pubky: testPubky, storeKey: testPubky, name: "", displayName: nil, sourceApp: nil, managedHere: nil)
check("credentialUserName prefers identity name and falls back to shortPubky", PasskeyShared.credentialUserName(for: namedIdentity) == "Alice" && PasskeyShared.credentialUserName(for: unnamedIdentity) == PasskeyShared.shortPubky(testPubky))

prefDefaults.removePersistentDomain(forName: prefSuiteName)
rpDefaults.removePersistentDomain(forName: rpSuiteName)

print(failures == 0 ? "all checks passed" : "\(failures) checks failed")
exit(failures == 0 ? 0 : 1)
