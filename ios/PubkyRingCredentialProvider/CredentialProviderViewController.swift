import AuthenticationServices
import SwiftUI

/// Pubky Ring's passkey provider (PLAN.md section 5). The extension's deployment target is iOS 17,
/// the first release that lets third-party providers answer passkey requests; the PRF mailbox
/// needs iOS 18 and is gated with #available. The app itself still supports iOS 15.1.
final class CredentialProviderViewController: ASCredentialProviderViewController {
  private struct PendingRequest {
    let rpId: String
    let clientDataHash: Data
    let identity: PasskeySnapshot.Identity
    let snapshot: PasskeySnapshot
    let envelopeBytes: Data
    let validated: PasskeyPolicy.Validated
  }

  private struct ListRequest {
    let rpId: String
    let clientDataHash: Data
    let allowedCredentials: [Data]
    let prfInput: Data?
  }

  private struct PendingRegistration {
    let rpId: String
    let pubky: String
    let userName: String
    let userHandle: Data
    let clientDataHash: Data
  }

  private let model = PasskeyConsentModel()
  private static let defaultRelayToastDuration: TimeInterval = 4.0
  private static let refusalToastDuration: TimeInterval = 2.5
  private var pending: PendingRequest?
  private var pendingRegistration: PendingRegistration?
  private var listRequest: ListRequest?
  private var isConfiguring = false
  private var isFinished = false
  private weak var sheetView: UIView?
  /// The scroll view under the touch that started the drag, if any.
  private weak var dragScrollView: UIScrollView?

  override func viewDidLoad() {
    super.viewDidLoad()
    overrideUserInterfaceStyle = .dark
    view.backgroundColor = .black
    let host = UIHostingController(
      rootView: PasskeyConsentView(
        model: model,
        onApprove: { [weak self] in self?.approve() },
        onDeny: { [weak self] in self?.deny() },
        onChoose: { [weak self] in self?.choose(pubky: $0) }))
    host.overrideUserInterfaceStyle = .dark
    host.view.backgroundColor = .clear
    addChild(host)
    host.view.frame = view.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(host.view)
    host.didMove(toParent: self)
    sheetView = host.view
    let pan = UIPanGestureRecognizer(target: self, action: #selector(dragSheet(_:)))
    pan.delegate = self
    view.addGestureRecognizer(pan)
  }

  // MARK: Drag to dismiss

  @objc private func dragSheet(_ pan: UIPanGestureRecognizer) {
    guard let sheetView else { return }
    let translationY = max(0, pan.translation(in: view).y)
    switch pan.state {
    case .changed:
      if let scrollView = dragScrollView {
        scrollView.contentOffset.y = -scrollView.adjustedContentInset.top
      }
      sheetView.transform = CGAffineTransform(translationX: 0, y: translationY)
    case .ended, .cancelled, .failed:
      let height = view.bounds.height
      let dismiss =
        pan.state == .ended
        && RingSheetDrag.shouldDismiss(
          translationY: translationY, velocityY: pan.velocity(in: view).y, height: height)
      if dismiss {
        UIView.animate(
          withDuration: 0.2, animations: { sheetView.transform = CGAffineTransform(translationX: 0, y: height) }
        ) { [weak self] _ in self?.deny() }
      } else {
        UIView.animate(
          withDuration: 0.3, delay: 0, usingSpringWithDamping: 0.9, initialSpringVelocity: 0,
          options: [.allowUserInteraction], animations: { sheetView.transform = .identity })
      }
    default:
      break
    }
  }

  private static func isAtTop(_ scrollView: UIScrollView) -> Bool {
    scrollView.contentOffset.y <= -scrollView.adjustedContentInset.top + 0.5
  }

  // MARK: Assertion

  override func provideCredentialWithoutUserInteraction(for credentialRequest: ASCredentialRequest) {
    // Consent is mandatory, so always ask the system for the interactive path.
    extensionContext.cancelRequest(withError: ASExtensionError(.userInteractionRequired))
  }

  override func prepareInterfaceToProvideCredential(for credentialRequest: ASCredentialRequest) {
    guard let request = credentialRequest as? ASPasskeyCredentialRequest,
      let identity = request.credentialIdentity as? ASPasskeyCredentialIdentity,
      let pubky = String(data: identity.userHandle, encoding: .utf8)
    else { return refuse("not_pubky_request") }
    var prfInput: Data?
    if #available(iOS 18.0, *) {
      if case .assertion(let input) = request.extensionInput {
        prfInput = input.prf?.inputValues?.saltInput1
      }
    }
    start(
      rpId: identity.relyingPartyIdentifier, pubky: pubky, clientDataHash: request.clientDataHash,
      allowedCredentials: [], prfInput: prfInput)
  }

  override func prepareCredentialList(
    for serviceIdentifiers: [ASCredentialServiceIdentifier], requestParameters: ASPasskeyCredentialRequestParameters
  ) {
    var prfInput: Data?
    if #available(iOS 18.0, *) {
      prfInput = requestParameters.extensionInput?.prf?.inputValues?.saltInput1
    }
    let rpId = requestParameters.relyingPartyIdentifier
    listRequest = ListRequest(
      rpId: rpId, clientDataHash: requestParameters.clientDataHash,
      allowedCredentials: requestParameters.allowedCredentials, prfInput: prfInput)
    model.configureSitePreference(knownRpIds: nil)
    model.banner = nil
    model.rpId = rpId
    let allowListEnvelope = requestParameters.allowedCredentials.first(where: PasskeyEnvelope.hasMagic)
    guard let snapshot = PasskeySnapshot.load(), !snapshot.identities.isEmpty else {
      return refuse("no_pubkys", envelope: allowListEnvelope, rpId: rpId)
    }
    if let allowListEnvelope,
      let envelope = PasskeyEnvelope.decode(allowListEnvelope),
      let expectedSigner = PasskeyPolicy.parseLink(envelope.url)?.expectedSigner
    {
      guard PasskeyPolicy.isValidExpectedSigner(expectedSigner) else {
        return refuse("malformed", envelope: allowListEnvelope, rpId: rpId)
      }
      guard snapshot.identity(for: expectedSigner) != nil else {
        return refuse("unknown_pubky", envelope: allowListEnvelope, rpId: rpId)
      }
      return choose(pubky: expectedSigner)
    }
    if snapshot.identities.count == 1 {
      return choose(pubky: snapshot.identities[0].pubky)
    }
    // On the identity path the OS has already picked the pubky; this list path has to ask.
    model.choices = snapshot.identities.map(ConsentIdentity.init)
    model.phase = .choosing
  }

  private func choose(pubky: String) {
    guard let listRequest else { return }
    start(
      rpId: listRequest.rpId, pubky: pubky, clientDataHash: listRequest.clientDataHash,
      allowedCredentials: listRequest.allowedCredentials, prfInput: listRequest.prfInput)
  }

  private func start(rpId: String, pubky: String, clientDataHash: Data, allowedCredentials: [Data], prfInput: Data?) {
    model.configureSitePreference(knownRpIds: nil)
    model.banner = nil
    model.phase = .loading
    Task { @MainActor in
      // The envelope comes first so that every later refusal can be reported to the page.
      let envelopeBytes: Data
      if let fromAllowList = allowedCredentials.first(where: PasskeyEnvelope.hasMagic) {
        envelopeBytes = fromAllowList
      } else if let prfInput {
        let relay: String
        switch await PasskeyMailbox.resolveRelay(for: rpId) {
        case .success(.configured(let configuredRelay)):
          relay = configuredRelay
        case .success(.defaultFallback(let fallbackRelay)):
          relay = fallbackRelay
          showBanner(
            PasskeyConsentModel.Banner(message: PasskeyMailbox.defaultRelayNotice(), tone: .info),
            autoDismissAfter: Self.defaultRelayToastDuration)
        case .failure(let discoveryError):
          await refuseWithBanner(discoveryError.reasonCode, message: discoveryError.toastMessage())
          return
        }
        do {
          envelopeBytes = try await PasskeyMailbox.fetchEnvelope(prfInput: prfInput, rpId: rpId, relay: relay)
        } catch {
          return refuse("request_not_found")
        }
      } else {
        return refuse("ios_too_old")
      }
      guard let snapshot = PasskeySnapshot.load(), let identity = snapshot.identity(for: pubky) else {
        return refuse("unknown_pubky", envelope: envelopeBytes, rpId: rpId)
      }
      let now = UInt32(Date().timeIntervalSince1970)
      switch PasskeyPolicy.validate(
        envelopeBytes: envelopeBytes, rpId: rpId, now: now, hasSeenNonce: { PasskeyNonceCache.has($0) })
      {
      case .failure(let reason):
        refuse(reason.rawValue, envelope: envelopeBytes, rpId: rpId)
      case .success(let validated):
        if let expectedSigner = validated.link.expectedSigner {
          guard snapshot.identity(for: expectedSigner) != nil else {
            return refuse("unknown_pubky", envelope: envelopeBytes, rpId: rpId)
          }
          guard expectedSigner == identity.pubky else {
            return refuse("expected_signer_mismatch", envelope: envelopeBytes, rpId: rpId)
          }
        }
        guard
          let parsed = await PasskeyApprover.parseValidatedLink(
            url: validated.envelope.url, expected: validated.link, rpId: rpId)
        else {
          return refuse("invalid_link", envelope: envelopeBytes, rpId: rpId)
        }
        pending = PendingRequest(
          rpId: rpId, clientDataHash: clientDataHash, identity: identity, snapshot: snapshot,
          envelopeBytes: envelopeBytes, validated: validated)
        model.rpId = rpId
        model.relay = parsed.relay
        model.identity = ConsentIdentity(identity)
        model.capabilities = parsed.capabilities
        model.encryptionApproved = true
        model.showDetails = snapshot.alwaysShowAuthDetails ?? false
        model.configureSitePreference(knownRpIds: snapshot.knownRpIds)
        // Auto Auth is a development setting; release builds can never skip consent regardless of snapshot.
        #if DEBUG
        if snapshot.autoAuth {
          approve()
        } else {
          showConsent()
        }
        #else
        showConsent()
        #endif
      }
    }
  }

  private func showConsent() {
    model.phase = .consent
    let generation = model.consentGeneration
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(PasskeyConsentView.consentTimeout * 1_000_000_000))
      guard let self, self.model.phase == .consent, self.model.consentGeneration == generation else { return }
      self.deny()
    }
  }

  private func approve() {
    if model.phase == .registering {
      approveRegistration()
      return
    }
    guard let pending, model.phase == .consent || model.phase == .loading, !isFinished else { return }
    let envelope = pending.validated.envelope
    // Re-check expiry at approval time so requests that expired while consent was open are refused.
    let now = UInt32(max(0, Date().timeIntervalSince1970))
    guard !PasskeyPolicy.isEnvelopeExpired(exp: envelope.exp, now: now) else {
      return refuse("expired", envelope: pending.envelopeBytes, rpId: pending.rpId)
    }
    // Record the nonce atomically before device auth or signing can run.
    guard PasskeyNonceCache.tryConsume(envelope.nonce, until: envelope.exp) else {
      return refuse("replayed", envelope: pending.envelopeBytes, rpId: pending.rpId)
    }
    let consentShown = model.phase == .consent
    let canRememberSite = model.canRememberSite
    let wasRemembered = model.initiallyRememberedSite
    let rememberSite = model.rememberSite
    model.phase = .authorising
    // Sign the exact capabilities shown on the consent sheet (already parsed from envelope.url).
    let capabilities = AuthCapability.serialise(model.approvedCapabilities)
    Task { @MainActor in
      do {
        let userVerified = try await PasskeyApprover.approve(
          url: envelope.url, identity: pending.identity, capabilities: capabilities,
          requireDeviceAuth: pending.snapshot.requireDeviceAuth, expiresAt: envelope.exp)
        let credentialId = PasskeyShared.credentialId(rpId: pending.rpId, pubky: pending.identity.pubky)
        let key = try CeremonyKeys.loadOrCreate(credentialId: credentialId)
        let authenticatorData = WebAuthnEncoding.authenticatorData(rpId: pending.rpId, userVerified: userVerified)
        let signature = try key.sign(authenticatorData + pending.clientDataHash)
        let credential = ASPasskeyAssertionCredential(
          userHandle: Data(pending.identity.pubky.utf8), relyingParty: pending.rpId, signature: signature,
          clientDataHash: pending.clientDataHash, authenticatorData: authenticatorData, credentialID: credentialId)
        // Apply the user's "Remember this site" preference only after approval and assertion signing succeed.
        guard !isFinished else { return }
        let siteAction = PasskeySitePreference.action(
          isVisible: canRememberSite, wasRemembered: wasRemembered, isChecked: rememberSite,
          signInSucceeded: true, consentShown: consentShown)
        await applySitePreferenceIfNeeded(action: siteAction, rpId: pending.rpId, identity: pending.identity)
        // The website signs in as soon as it has the grant, so hand the assertion back at once.
        guard !isFinished else { return }
        isFinished = true
        extensionContext.completeAssertionRequest(using: credential) { _ in }
      } catch PasskeyApprover.Failure.deviceAuthFailed {
        // Device auth failed strictly before signing; release so the user can retry on this sheet.
        PasskeyNonceCache.release(envelope.nonce)
        showConsent()
      } catch PasskeyApprover.Failure.expired {
        refuse("expired", envelope: pending.envelopeBytes, rpId: pending.rpId)
      } catch PasskeyApprover.Failure.secretUnavailable {
        refuse("secret_unavailable", envelope: pending.envelopeBytes, rpId: pending.rpId)
      } catch {
        refuse("approval_failed", envelope: pending.envelopeBytes, rpId: pending.rpId)
      }
    }
  }

  private func applySitePreferenceIfNeeded(
    action: PasskeySitePreference.Action, rpId: String, identity: PasskeySnapshot.Identity
  ) async {
    guard action != .none, let normalisedRpId = PasskeyShared.normaliseRpId(rpId) else { return }
    // Re-check the latest snapshot before mutating registeredRpIds or ASCredentialIdentityStore
    // so a concurrently deleted or wiped identity cannot repopulate passkey state (H060/H061/H063).
    let identityStillExists: () -> Bool = {
      guard let current = PasskeySnapshot.load()?.identity(for: identity.pubky) else { return false }
      return current.storeKey == identity.storeKey && current.sourceApp == identity.sourceApp
    }
    guard PasskeySitePreference.applyToStorage(
      action: action, rpId: normalisedRpId, pubky: identity.pubky, identityExists: identityStillExists)
    else { return }
    let credentialId = PasskeyShared.credentialId(rpId: normalisedRpId, pubky: identity.pubky)
    let stored = ASPasskeyCredentialIdentity(
      relyingPartyIdentifier: normalisedRpId,
      userName: PasskeyShared.credentialUserName(for: identity),
      credentialID: credentialId,
      userHandle: Data(identity.pubky.utf8),
      recordIdentifier: identity.pubky)
    switch action {
    case .none:
      break
    case .remember:
      guard identityStillExists() else {
        PasskeyShared.removeRegisteredRpIds(forPubky: identity.pubky)
        return
      }
      try? await ASCredentialIdentityStore.shared.saveCredentialIdentities([stored])
      if !identityStillExists() {
        PasskeyShared.removeRegisteredRpIds(forPubky: identity.pubky)
        try? await ASCredentialIdentityStore.shared.removeCredentialIdentities([stored])
      }
    case .forget:
      try? await ASCredentialIdentityStore.shared.removeCredentialIdentities([stored])
    }
  }

  private func deny() {
    if isConfiguring {
      extensionContext.completeExtensionConfigurationRequest()
      return
    }
    guard !isFinished else { return }
    isFinished = true
    extensionContext.cancelRequest(withError: ASExtensionError(.userCanceled))
  }

  /// Ends a request Ring will not sign as a failure rather than a cancellation. Cancels the
  /// ceremony first so a slow relay can never stall the sheet, then posts an encrypted refusal
  /// report fire-and-forget with a short timeout (PasskeyReport).
  private func refuse(_ reason: String, envelope: Data? = nil, rpId: String? = nil) {
    guard !isFinished else { return }
    isFinished = true
    let prepared = envelope.flatMap { env in
      rpId.flatMap { PasskeyReport.prepare(reason: reason, envelopeBytes: env, rpId: $0) }
    }
    extensionContext.cancelRequest(withError: ASExtensionError(.failed))
    if let prepared {
      Task.detached(priority: .utility) {
        await PasskeyReport.send(prepared)
      }
    }
  }

  @MainActor
  private func showBanner(_ banner: PasskeyConsentModel.Banner, autoDismissAfter: TimeInterval? = nil) {
    model.banner = banner
    UIAccessibility.post(notification: .announcement, argument: banner.message)
    guard let autoDismissAfter else { return }
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(autoDismissAfter * 1_000_000_000))
      guard let self, self.model.banner == banner else { return }
      self.model.banner = nil
    }
  }

  @MainActor
  private func refuseWithBanner(_ reason: String, message: String) async {
    guard !isFinished else { return }
    model.phase = .failed
    showBanner(PasskeyConsentModel.Banner(message: message, tone: .error))
    try? await Task.sleep(nanoseconds: UInt64(Self.refusalToastDuration * 1_000_000_000))
    refuse(reason)
  }

  // MARK: Registration (PLAN.md section 4.6)

  override func prepareInterface(forPasskeyRegistration registrationRequest: ASCredentialRequest) {
    guard let request = registrationRequest as? ASPasskeyCredentialRequest,
      let identity = request.credentialIdentity as? ASPasskeyCredentialIdentity,
      let pubky = String(data: identity.userHandle, encoding: .utf8),
      request.supportedAlgorithms.contains(.ES256),
      let snapshotIdentity = PasskeySnapshot.load()?.identity(for: pubky)
    else {
      extensionContext.cancelRequest(withError: ASExtensionError(.failed))
      return
    }
    let rpId = identity.relyingPartyIdentifier.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !rpId.isEmpty, rpId.count <= 253 else {
      extensionContext.cancelRequest(withError: ASExtensionError(.failed))
      return
    }
    pendingRegistration = PendingRegistration(
      rpId: rpId, pubky: pubky, userName: identity.userName,
      userHandle: identity.userHandle, clientDataHash: request.clientDataHash)
    model.configureSitePreference(knownRpIds: nil)
    model.banner = nil
    model.rpId = rpId
    model.identity = ConsentIdentity(snapshotIdentity)
    model.phase = .registering
    let generation = model.consentGeneration
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(PasskeyConsentView.consentTimeout * 1_000_000_000))
      guard let self, self.model.phase == .registering, self.model.consentGeneration == generation else { return }
      self.deny()
    }
  }

  private func approveRegistration() {
    guard let registration = pendingRegistration, model.phase == .registering, !isFinished else { return }
    // Re-check the latest snapshot before creating ceremony keys or writing registeredRpIds
    // so a concurrently deleted or wiped identity cannot repopulate passkey state.
    guard PasskeySnapshot.load()?.identity(for: registration.pubky) != nil else {
      isFinished = true
      extensionContext.cancelRequest(withError: ASExtensionError(.failed))
      return
    }
    model.phase = .authorising
    let credentialId = PasskeyShared.credentialId(rpId: registration.rpId, pubky: registration.pubky)
    do {
      let key = try CeremonyKeys.loadOrCreate(credentialId: credentialId)
      let authenticatorData = WebAuthnEncoding.authenticatorData(
        rpId: registration.rpId, userVerified: false,
        attestedCredentialData: WebAuthnEncoding.attestedCredentialData(
          credentialId: credentialId, publicKey: key.publicKey))
      guard PasskeySnapshot.load()?.identity(for: registration.pubky) != nil else {
        isFinished = true
        extensionContext.cancelRequest(withError: ASExtensionError(.failed))
        return
      }
      PasskeyShared.addRegisteredRpId(registration.rpId, pubky: registration.pubky)
      let stored = ASPasskeyCredentialIdentity(
        relyingPartyIdentifier: registration.rpId, userName: registration.userName, credentialID: credentialId,
        userHandle: registration.userHandle, recordIdentifier: registration.pubky)
      Task { @MainActor in
        guard PasskeySnapshot.load()?.identity(for: registration.pubky) != nil else {
          PasskeyShared.removeRegisteredRpIds(forPubky: registration.pubky)
          guard !isFinished else { return }
          isFinished = true
          extensionContext.cancelRequest(withError: ASExtensionError(.failed))
          return
        }
        try? await ASCredentialIdentityStore.shared.saveCredentialIdentities([stored])
        guard !isFinished else { return }
        isFinished = true
        let credential = ASPasskeyRegistrationCredential(
          relyingParty: registration.rpId, clientDataHash: registration.clientDataHash, credentialID: credentialId,
          attestationObject: WebAuthnEncoding.noneAttestationObject(authData: authenticatorData))
        extensionContext.completeRegistrationRequest(using: credential) { _ in }
      }
    } catch {
      isFinished = true
      extensionContext.cancelRequest(withError: ASExtensionError(.failed))
    }
  }

  // MARK: Configuration

  override func prepareInterfaceForExtensionConfiguration() {
    isConfiguring = true
    model.phase = .info
  }
}

extension CredentialProviderViewController: UIGestureRecognizerDelegate {
  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    var candidate = touch.view
    while let current = candidate, !(current is UIScrollView) { candidate = current.superview }
    dragScrollView = candidate as? UIScrollView
    return true
  }

  func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard let pan = gestureRecognizer as? UIPanGestureRecognizer, !isFinished, model.phase != .authorising
    else { return false }
    let translation = pan.translation(in: view)
    return RingSheetDrag.shouldBegin(
      translationX: translation.x, translationY: translation.y,
      scrollAtTop: dragScrollView.map(Self.isAtTop) ?? true)
  }

  /// The scroll view keeps its own pan; while the sheet is being dragged it is pinned to its top.
  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
  ) -> Bool {
    other === dragScrollView?.panGestureRecognizer
  }
}
