import SwiftUI
import UIKit

/// State of the extension's consent sheet. Mirrors src/screens/PasskeyConsent.tsx.
final class PasskeyConsentModel: ObservableObject {
  enum Phase: Equatable {
    case loading
    /// The provider's own credential list (prepareCredentialList) with more than one pubky.
    case choosing
    case consent
    /// Explicit user confirmation before registering a new rpId in the OS credential store.
    case registering
    case authorising
    /// Relay discovery failed; the sheet briefly displays the error banner before dismissing.
    case failed
  }

  struct Banner: Equatable {
    enum Tone: Equatable { case info, error }
    let message: String
    let tone: Tone
  }

  @Published var phase: Phase = .loading {
    didSet {
      if (phase == .consent || phase == .registering) && oldValue != phase { consentGeneration += 1 }
    }
  }
  @Published var banner: Banner?
  /// Bumped whenever consent is shown again, which restarts the timer.
  @Published private(set) var consentGeneration = 0
  @Published var showDetails = false
  @Published var encryptionApproved = true
  @Published var choices: [ConsentIdentity] = []
  @Published var rpId = ""
  @Published var relay: String?
  @Published var identity: ConsentIdentity? {
    didSet {
      if identity?.pubky != oldValue?.pubky {
        refreshSitePreference()
      }
    }
  }
  /// As requested, before the user's encryption choice.
  @Published var capabilities: [AuthCapability] = []
  /// Known rpIds from the validated sign-in snapshot; nil outside a validated sign-in request.
  private var signInKnownRpIds: [String]?
  /// Whether the validated sign-in rpId is in Ring's trusted known-rpId list.
  @Published private(set) var isKnownTrustedSite = false
  /// Whether "Remember this site" is applicable and shown on the Details view.
  @Published private(set) var canRememberSite = false
  /// Whether the site was already remembered (registered and unexpired) for the selected pubky.
  @Published private(set) var initiallyRememberedSite = false
  /// Current state of the "Remember this site" checkbox.
  @Published var rememberSite = false

  var approvedCapabilities: [AuthCapability] {
    AuthCapability.approved(capabilities, encryptionApproved: encryptionApproved)
  }

  /// Evaluates or clears "Remember this site" state for the current sign-in request.
  /// Pass `nil` outside validated sign-in flows (picker, registration, configuration).
  func configureSitePreference(
    knownRpIds: [String]?,
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) {
    signInKnownRpIds = knownRpIds
    refreshSitePreference(now: now, defaults: defaults)
  }

  func refreshSitePreference(
    now: TimeInterval = Date().timeIntervalSince1970,
    defaults: UserDefaults? = PasskeyShared.defaults
  ) {
    guard let knownRpIds = signInKnownRpIds, let pubky = identity?.pubky else {
      isKnownTrustedSite = false
      canRememberSite = false
      initiallyRememberedSite = false
      rememberSite = false
      return
    }
    isKnownTrustedSite = PasskeySitePreference.isKnownRpId(rpId, knownRpIds: knownRpIds)
    let state = PasskeySitePreference.initialState(
      rpId: rpId, pubky: pubky, knownRpIds: knownRpIds, now: now, defaults: defaults)
    canRememberSite = state.isVisible
    initiallyRememberedSite = state.isRemembered
    rememberSite = state.isChecked
  }
}

/// The Authorize sheet (ConfirmAuth) in SwiftUI: the same chrome, basic and details views and swipe
/// to authorise, in Ring's dark theme. There is no success state: the assertion goes back at once.
struct PasskeyConsentView: View {
  static let consentTimeout: TimeInterval = 60
  /// Between the scrolling details and the footer, so that the edge of the next card doesn't show
  /// right at the pubky.
  private static let detailsGap: CGFloat = 16

  @ObservedObject var model: PasskeyConsentModel
  let onApprove: () -> Void
  let onDeny: () -> Void
  let onChoose: (String) -> Void

  private enum RequestView: Hashable { case basic, details }

  private var t: (String, [String: String]) -> String { RingStrings.t }

  var body: some View {
    VStack(spacing: 0) {
      Capsule()
        .fill(RingColour.muted)
        .frame(width: 60, height: 6)
        .padding(.top, 16)
        .padding(.bottom, 24)
      header
      // The warning is at the top of the content, so with it the banner takes its own room above
      // instead of lying over the content.
      VStack(spacing: 0) {
        if showsManagementWarning, let banner = model.banner {
          toast(banner).padding(.bottom, 16)
        }
        content
          .padding(.horizontal, 24)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .overlay(alignment: .top) {
            if !showsManagementWarning, let banner = model.banner {
              toast(banner)
            }
          }
      }
      .animation(.easeOut(duration: 0.2), value: model.banner)
    }
    .background {
      LinearGradient(colors: [RingColour.card, RingColour.background], startPoint: .top, endPoint: .bottom)
        .ignoresSafeArea()
    }
    .environment(\.colorScheme, .dark)
    .preferredColorScheme(.dark)
    .accessibilityAction(.escape) { escape() }
  }

  // MARK: Chrome (SheetLayout)

  private func toast(_ banner: PasskeyConsentModel.Banner) -> some View {
    RingToastBanner(banner: banner)
      .padding(.horizontal, 16)
      .transition(.move(edge: .top).combined(with: .opacity))
  }

  private var showsManagementWarning: Bool {
    guard model.phase == .consent || model.phase == .authorising, let identity = model.identity else { return false }
    return warnsOfManagementFiles(identity)
  }

  private var title: String {
    switch model.phase {
    case .choosing: return t("pubky.selectPubky", [:])
    case .registering: return t("passkey.register.title", [:])
    case .loading, .consent, .authorising, .failed: return t("auth.authorize", [:])
    }
  }

  private var showVerifiedOriginShield: Bool {
    !model.showDetails
      && (model.phase == .consent || model.phase == .authorising)
      && model.isKnownTrustedSite
  }

  private var header: some View {
    HStack(spacing: 0) {
      ZStack {
        if model.showDetails && model.phase == .consent {
          Button {
            model.showDetails = false
          } label: {
            RingIconView(icon: .arrowLeft, size: 24)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(t("common.back", [:]))
        } else if showVerifiedOriginShield {
          ZStack {
            RingIconView(icon: .shield, size: 24, colour: RingColour.pubkyApp)
          }
          .accessibilityElement(children: .ignore)
          .accessibilityLabel(t("passkey.verifiedOrigin", [:]))
          .accessibilityIdentifier("PasskeyConsentHeaderVerifiedShield")
        }
      }
      .frame(width: 24, height: 24)
      RingLabel(title, .lgSb)
        .lineLimit(1)
        .truncationMode(.tail)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 8)
        .accessibilityAddTraits(.isHeader)
      ZStack {
        if model.phase == .consent || model.phase == .registering {
          RingTimer(duration: Self.consentTimeout).id(model.consentGeneration)
        }
      }
      .frame(width: 24, height: 24)
    }
    .frame(height: 24)
    .padding(.horizontal, 16)
    .padding(.bottom, 24)
  }

  @ViewBuilder private var content: some View {
    switch model.phase {
    case .loading:
      ProgressView().tint(RingColour.foreground).frame(maxWidth: .infinity, maxHeight: .infinity)
    case .failed:
      Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
    case .choosing:
      picker
    case .registering:
      if let identity = model.identity { registration(identity) }
    case .consent, .authorising:
      if let identity = model.identity { request(identity) }
    }
  }

  private func registration(_ identity: ConsentIdentity) -> some View {
    VStack(spacing: 0) {
      VStack(alignment: .leading, spacing: 16) {
        RingLabel(t("passkey.register.message", [:]), .baseM)
        verifiedSiteCard()
        RingIdentityPill(identity: identity, fullWidth: true)
      }
      .frame(maxHeight: .infinity, alignment: .top)
      VStack(spacing: 16) {
        RingButton(title: t("common.cancel", [:]), variant: .secondary, action: onDeny)
        RingSwipeToConfirm(
          text: t("passkey.register.swipeToConfirm", [:]), loading: false, onConfirm: onApprove)
      }
      .padding(.bottom, 12)
    }
  }

  /// Only reached from the provider's own list with several pubkys; the OS picks the pubky otherwise.
  private var picker: some View {
    VStack(alignment: .leading, spacing: 24) {
      RingLabel(t("pubky.selectPubkyMessage", [:]), .baseM)
      if !model.rpId.isEmpty {
        verifiedSiteCard()
      }
      ScrollView {
        VStack(spacing: 12) {
          ForEach(model.choices) { choice in
            Button {
              onChoose(choice.pubky)
            } label: {
              RingIdentityPill(identity: choice, fullWidth: true)
            }
            .buttonStyle(.plain)
          }
        }
      }
      .scrollBounceBehavior(.basedOnSize)
      RingButton(title: t("common.cancel", [:]), variant: .secondary, action: onDeny).padding(.bottom, 12)
    }
  }

  // MARK: Request (AuthRequestContent)

  private func request(_ identity: ConsentIdentity) -> some View {
    let view: RequestView =
      model.showDetails ? .details : .basic
    let authorising = model.phase == .authorising
    let warns = warnsOfManagementFiles(identity)
    return VStack(spacing: 0) {
      // Without a warning the basic view never scrolls, so a downward drag anywhere on it closes the
      // sheet. The details, and the basic view with a warning, fill the sheet when they fit and scroll when
      // they do not; the controller's drag then closes the sheet only from the top of the scroll.
      Group {
        if view == .basic && !warns {
          requestBody(view, identity: identity).frame(maxHeight: .infinity, alignment: .top)
        } else {
          ViewThatFits(in: .vertical) {
            requestBody(view, identity: identity).frame(maxHeight: .infinity, alignment: .top)
            ScrollView { requestBody(view, identity: identity) }.scrollBounceBehavior(.basedOnSize)
          }
        }
      }
      .id(view)
      VStack(spacing: 24) {
        if view == .details {
          RingIdentityPill(identity: identity, fullWidth: true)
        } else if view == .basic {
          RingButton(title: t("auth.showDetails", [:]), icon: .list) { model.showDetails = true }
            .disabled(authorising)
        }
        RingSwipeToConfirm(
          text: t(authorising ? "auth.authorizing" : "auth.swipeToAuthorize", [:]), loading: authorising,
          onConfirm: onApprove)
      }
      .padding(.top, view == .details || warns ? Self.detailsGap : 0)
      .padding(.bottom, 12)
    }
  }

  private func warnsOfManagementFiles(_ identity: ConsentIdentity) -> Bool {
    identity.managedHere && AuthCapability.writesManagementFiles(model.capabilities)
  }

  private func verifiedSiteCard(showRememberSite: Bool = false) -> some View {
    RingCard {
      sectionTitle(t("passkey.requestingSite", [:]))
      HStack(spacing: 8) {
        RingIconView(icon: .globe, size: 16)
        RingLabel(model.rpId, .smM, colour: RingColour.foreground)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
        RingIconView(icon: .shield, size: 16, colour: RingColour.pubkyApp)
      }
      RingLabel(t("passkey.verifiedByBrowser", [:]), .smM).padding(.top, 8)
      if showRememberSite {
        Rectangle()
          .fill(RingColour.border)
          .frame(height: 1)
          .padding(.vertical, 12)
        RingCheckboxRow(
          isChecked: $model.rememberSite,
          title: t("passkey.rememberSite", [:]),
          hint: t("passkey.rememberSiteHint", [:])
        )
        .disabled(model.phase == .authorising)
      }
    }
  }

  @ViewBuilder private func requestBody(_ view: RequestView, identity: ConsentIdentity) -> some View {
    let warns = warnsOfManagementFiles(identity)
    VStack(alignment: .leading, spacing: 0) {
      if warns {
        RingLabel(t("auth.managementFilesWarning", [:]), .smM)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.bottom, 16)
          .accessibilityIdentifier("PasskeyConsentManagementFilesWarning")
      }
      switch view {
      case .basic:
        RingAuthSummary(capabilities: model.approvedCapabilities)
        ZStack {
          if let shield = UIImage(named: "shield") {
            Image(uiImage: shield).resizable().scaledToFit().accessibilityHidden(true)
          }
          RingIdentityPill(identity: identity)
        }
        .frame(maxWidth: 327)
        .aspectRatio(1, contentMode: .fit)
        // With the warning the shield gives way before the view scrolls.
        .frame(
          maxWidth: .infinity, minHeight: warns ? 120 : nil, idealHeight: warns ? 120 : nil, maxHeight: .infinity)
      case .details:
        details
      }
    }
    .padding(.bottom, view == .details || warns ? 24 - Self.detailsGap : 24)
  }

  private var details: some View {
    let capabilities = model.capabilities
    let identityOnly = !capabilities.contains { !$0.permission.isEmpty }
    let hasEncryption = AuthCapability.hasEncryption(capabilities)
    let warning =
      identityOnly
      ? "auth.identityVerificationWarning" : hasEncryption ? "auth.encryptionTrustWarning" : "auth.trustWarning"
    return VStack(alignment: .leading, spacing: 0) {
      VStack(spacing: 24) {
        verifiedSiteCard(showRememberSite: model.canRememberSite)
        RingCard {
          if identityOnly {
            sectionTitle(t("auth.identityVerification", [:]))
            HStack(spacing: 8) {
              RingIconView(icon: .userRoundCheck, size: 16)
              RingLabel(t("auth.provePubkyControl", [:]), .smM, colour: RingColour.foreground)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          } else {
            HStack {
              RingLabel(t("auth.folder", [:]), .xsM)
              Spacer(minLength: 8)
              RingLabel(t("auth.permissions", [:]), .xsM)
            }
            .padding(.bottom, 8)
            VStack(spacing: 8) {
              ForEach(capabilities.indices, id: \.self) { index in
                permissionRow(capabilities[index])
              }
            }
          }
        }
        if hasEncryption {
          RingCard {
            sectionTitle(t("auth.encryptedData", [:]))
            HStack(spacing: 8) {
              RingIconView(icon: .lock, size: 16)
              RingLabel(t("auth.allowEncryptedData", [:]), .smM, colour: RingColour.foreground)
                .frame(maxWidth: .infinity, alignment: .leading)
              RingSwitch(isOn: $model.encryptionApproved, label: t("auth.allowEncryptedData", [:]))
                .disabled(model.phase == .authorising)
            }
          }
        }
        if let relay = model.relay, !relay.isEmpty {
          RingCard {
            sectionTitle(t("auth.relay", [:]))
            HStack(spacing: 8) {
              RingIconView(icon: .globe, size: 16)
              RingLabel(relay, .smM, colour: RingColour.foreground)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      }
      Spacer(minLength: 24)
      RingLabel(t(warning, [:]), .smM)
    }
  }

  private func sectionTitle(_ text: String) -> some View {
    RingLabel(text, .xsM).padding(.bottom, 8)
  }

  private func permissionRow(_ capability: AuthCapability) -> some View {
    let read = capability.permission.contains("r")
    let write = capability.permission.contains("w")
    let encrypt = capability.permission.contains(AuthCapability.encryptionAction) && model.encryptionApproved
    let label = [
      read ? t("common.read", [:]) : nil, write ? t("common.write", [:]) : nil,
      encrypt ? t("auth.encryptedData", [:]) : nil,
    ]
    .compactMap { $0 }
    .joined(separator: ", ")
    let spokenLabel = "\(capability.path): \(label.isEmpty ? t("activeSession.noPermissions", [:]) : label)"
    return HStack(spacing: 8) {
      RingIconView(icon: .folder, size: 16)
      RingLabel(capability.path, .smM, colour: RingColour.foreground)
        .frame(maxWidth: .infinity, alignment: .leading)
      HStack(spacing: 12) {
        RingIconView(icon: .eye, size: 16, colour: read ? RingColour.foreground : RingColour.border)
        RingIconView(icon: .pencil, size: 16, colour: write ? RingColour.foreground : RingColour.border)
        RingIconView(icon: .lock, size: 16, colour: encrypt ? RingColour.foreground : RingColour.border)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(spokenLabel)
  }

  private func escape() {
    switch model.phase {
    case .consent where model.showDetails:
      model.showDetails = false
    case .authorising:
      break
    default:
      onDeny()
    }
  }
}

private struct RingToastBanner: View {
  let banner: PasskeyConsentModel.Banner

  private var accent: Color {
    banner.tone == .error ? RingColour.danger : RingColour.blue
  }

  private var icon: RingIcon {
    banner.tone == .error ? .shield : .globe
  }

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      RingIconView(icon: icon, size: 16, colour: accent)
        .padding(.top, 2)
      RingLabel(banner.message, .smM, colour: RingColour.foreground)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .background(RoundedRectangle(cornerRadius: 12).fill(RingColour.popover))
    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(accent.opacity(0.65), lineWidth: 1))
    .shadow(color: RingColour.popover.opacity(0.6), radius: 16, x: 0, y: 8)
    .accessibilityElement(children: .combine)
  }
}
