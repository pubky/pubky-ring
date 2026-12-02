# Pubky Ring passkey sign-in: MVP build, test and deploy guide

This is the companion to [PLAN.md](PLAN.md). It records what was built, how far each part has been checked, and the steps needed to run it on real phones and to host the demo.

## Status

| Part | State |
|---|---|
| Shared protocol (envelope, `cid` policy, iOS mailbox, refusal report, credential IDs) | Built in TypeScript (Ring and pubky-app), Kotlin and Swift. All three agree with the shared vectors in `__tests__/fixtures/passkey/vectors.json`. |
| Android provider | Built and run on an emulator. Ring appears in Chrome's passkey sheet, shows the consent screen, refuses a wrong `cid`, and returns `NotAllowedError` on cancel. That run predates drag to dismiss and the refusal report. Final approval through the relay has not been run (see [What has not been verified](#what-has-not-been-verified)). |
| iOS provider extension | Source and project script written. Not compiled against the iOS SDK, because there is no Mac here. The protocol code compiles and passes the vectors on Linux. |
| pubky-app sign-in | Built on the fork branch with SDK 0.18.0. The mobile Ring button runs the passkey flow, and the deep link remains the fallback. The pubky-app unit tests pass. Not yet pushed to the fork: see [pubky-app branch](#pubky-app-branch). |
| Vercel demo | Not deployed. The steps are in [Demo on Vercel Hobby](#demo-on-vercel-hobby). |

No homeserver or Pubky SDK changes were needed.

## Branches

- **Ring:** `cursor/passkey-mvp-d16a` in `catch-21/pubky-ring`, cut from upstream `main` at `b1f9157`.
- **pubky-app:** `cursor/ring-passkey-signin-d16a` in `catch-21/pubky-app` at `b20fce33`, cut from its merge-base with upstream `pubky/pubky-app` `dev` at `03cbf22f`. The full patch series is mirrored in [`pubky-app-patches/`](pubky-app-patches).

### pubky-app branch

The 13 patches apply cleanly to `03cbf22f` and reproduce `catch-21/pubky-app` branch `cursor/ring-passkey-signin-d16a` at `b20fce33` exactly:

```bash
git clone https://github.com/catch-21/pubky-app.git && cd pubky-app
git fetch https://github.com/pubky/pubky-app.git dev
git checkout -b cursor/ring-passkey-signin-d16a 03cbf22f
git am /path/to/pubky-ring/docs/passkey-provider/pubky-app-patches/*.patch
git push -u origin cursor/ring-passkey-signin-d16a
```

The 13 commits are:

1. `0001`: Passkey sign-in (`src/libs/passkey/` envelope, mailbox, WebAuthn request, `AuthController.getPasskeyAuthUrl()`, `af=v1` grant flow, and `usePasskeyAuth`).
2. `0002`: `SignIn` mobile Pubky Ring passkey button with deep-link fallback.
3. `0003`: `/passkey-spike` device harness for staging deploys (later removed in `0012`).
4. `0004`: `/.well-known/pubky-auth.json`, `/.well-known/assetlinks.json`, and `/.well-known/apple-app-site-association` route handlers.
5. `0005`: Request the app's own client ID and offer the passkey only where it equals the page's host.
6. `0006`: Gate on client capabilities and use `immediate` UI mode.
7. `0007`: Single Ring button with a deep-link hint on passkey failure.
8. `0008`: Harden hook lifecycle, relay timeout, and grant checks.
9. `0009`: Coordinate passkey pending lock and fallback hint toast.
10. `0010`: Bind passkey Shop reauthorisation to `expectedPubky` and `spk`.
11. `0011`: Harden association environment parsing, relay HTTPS checks, and debug flags.
12. `0012`: Remove the temporary `/passkey-spike` harness and tidy passkey helpers.
13. `0013`: Encrypted refusal reports (`src/libs/passkey/report.ts`, `GrantFlowService`, `usePasskeyAuth`): extracts `approval_key_secret` in memory from the grant flow (zeroed on every exit path, never persisted), decrypts v2 HPKE refusal reports via WebCrypto, rejects plaintext or tampered payloads, and treats decrypted refusal reasons strictly as untrusted UX hints (static toast copy only, never as an authentication or authorisation signal).

## How a sign-in runs

1. The page starts a Pubky grant flow (`signin_grant`, `af=v1`) and packs the `pubkyauth://` link into the request envelope `E` (PLAN.md section 4.4).
2. It calls `navigator.credentials.get()` with `rpId` set to its own host, and Ring is chosen in the system passkey sheet:
   - On Android, `E` is the WebAuthn challenge.
   - On iOS, the page also encrypts `E` into the relay mailbox under a key derived from its PRF input (PLAN.md section 4.5).
3. Ring validates `E`:
   - The lifetime is at most 300 seconds (plus 30 seconds of clock skew), and the nonce has not been seen before.
   - The link is a `signin_grant` with `af=v1`, `epk` and `cpk`, and no `secret`.
   - The relay is `https`.
   - On Android, the host of the browser-verified origin equals the rpId.
   - `cid` equals the rpId exactly.
4. Ring shows consent (skipped when Auto Auth is on, as with QR scanning). It then signs the grant approval, posts it to the relay, and returns a passkey assertion whose `userHandle` is the pubky.
5. The page receives the session from the relay. It adopts the session only if the session's pubky equals the assertion's `userHandle`.

## Consent sheet

Both platforms show the same sheet as ConfirmAuth's Authorize sheet, always in the dark theme:

- **Basic view:** the request summary, the Requesting Site card with the verified `rpId` and verified shield (always visible before swiping), an expected-identity banner whenever `spk` is present, and the identity pill. A Show Details button opens the rest, unless the user turned on "always show details" in Ring.
- **Details view:**
  - the same verified Requesting Site card (`rpId` verified by the browser on Android or by iOS) and expected-identity banner when `spk` is present;
  - on iOS sign-in requests for non-built-in `rpId`s (not in `PASSKEY_KNOWN_RP_IDS`), a **"Remember this site"** checkbox inside the Requesting Site card (with the hint *"Show this pubky in the passkey sheet next time"*). Unticked by default when the site is not remembered for the selected pubky; ticked when it is already registered and unexpired. Unticking a remembered site and completing the sign-in forgets it for that pubky (`PasskeyShared.removeRegisteredRpId` and `ASCredentialIdentityStore.removeCredentialIdentities`). Not shown on Android, on built-in known `rpId`s, on the Basic view, on the pubky picker, or on the standalone registration sheet;
  - the permission paths, or the identity check when no paths are requested;
  - the encryption switch, when encrypted paths are requested;
  - the relay that the request actually uses.
- **Tapjacking protection (Android):** `PasskeyConsentActivity` enables `window.setHideOverlayWindows(true)` (with `HIDE_OVERLAY_WINDOWS`), applies `filterTouchesWhenObscured` across the activity window and controls, and blocks touches flagged `FLAG_WINDOW_IS_OBSCURED` or `FLAG_WINDOW_IS_PARTIALLY_OBSCURED`.
- **Expected signer (`spk`):** both platforms strictly validate `spk` (unique canonical 52-character z-base-32 pubky), refuse if Ring does not hold that key (`unknown_pubky`) or another key was selected (`expected_signer_mismatch`), and display the expected-identity banner on both basic and details views.
- **Registration confirmation & "Remember this site" (iOS, L7):** `prepareInterface(forPasskeyRegistration:)` displays a Ring confirmation sheet (`.registering` phase with the verified `rpId`, target identity pill, 60-second timeout, Cancel button, and swipe-to-confirm) before creating a ceremony key or registering the `rpId`. During sign-in, the **"Remember this site"** checkbox on the Details view preserves L7 through the same invariants:
  - the control is a deliberate, visible opt-in rendered solely by Ring (unticked by default for unremembered sites; the requesting site has no parameter or mechanism to set it);
  - changes are applied only after the user explicitly swipes to authorise on the consent sheet **and** both grant approval and assertion signing succeed (cancel, timeout, refusal, expiry, device-auth failure, approval failure, or DEBUG auto-auth leave stored registrations untouched);
  - the extension re-checks that the pubky still exists in the latest `PasskeySnapshot` before writing to `registeredRpIds` or `ASCredentialIdentityStore` (consistent with H060/H061/H063 deletion/wipe guards);
  - remembered `rpId`s share the exact same 20-`rpId`-per-pubky cap and 90-day expiry semantics (`PasskeyShared.addRegisteredRpId`), refreshing the timestamp on subsequent remembered sign-ins.
- **Approval:** swipe to authorise. The nonce is recorded atomically before device auth and signing (released only if device auth fails/cancels before signing begins). The WebAuthn `UV` flag reflects the actual device-auth result, never a static setting. The assertion goes back as soon as the grant is posted, with no success state, because the page signs in straight away. ConfirmAuth keeps its success state.
- **Cancel:** there is no Deny button on assertion consent. Dragging the sheet down cancels with the platform's cancellation error (`NotAllowedError` on the page):
  - The sheet follows the finger and closes past a quarter of its height or on a fling, otherwise it springs back.
  - The basic view never scrolls, so a drag anywhere on it works. The details view scrolls when it has to, and closes only once it is scrolled to the top.
  - Only a mostly downward drag counts, so the horizontal swipe to authorise does not conflict with it.
  - Android: `SheetCard`'s `onDragDismiss` pan (`Sheet.tsx`), which the details' gesture-handler `ScrollView` runs alongside. Back and a tap outside the sheet also cancel.
  - iOS: the system sheet's own drag never sees touches inside the extension, so the view controller adds a `UIPanGestureRecognizer`. Scroll views keep their pan and are pinned to their top while the sheet moves. VoiceOver's escape gesture also cancels.
  - Both cancel when the 60-second timer runs out, as ConfirmAuth does. Cancelling is blocked on iOS while approval is in progress, because the approval cannot be aborted there.
- **Refusals** end the request at once, with no error screen. See [Refusals](#refusals).
- **Pubky picker:**
  - Android lists one passkey entry per pubky, so no picker is needed.
  - On iOS, the identity route arrives with the pubky that iOS chose. Only the list route (`prepareCredentialList`) with more than one pubky shows a picker, which displays the verified `rpId` card and keeps its Cancel button.

The iOS sheet is SwiftUI: `RingTheme.swift` and `RingComponents.swift` port Ring's colours, text styles, cards, buttons, identity pill, avatar, timer and swipe control.

- The extension bundles Inter Tight (Regular, Medium, SemiBold and Bold), `shield.png` and Ring's `en.json` and `es.json`. It picks the language as the app does (English or Spanish, otherwise English).
- The snapshot carries each pubky's display name and the "always show details" setting. In release builds the iOS extension also guards `autoAuth` behind `#if DEBUG` so consent can never be skipped regardless of snapshot contents.

## Refusals

Ring refuses, among others: a browser that is not on Google's privileged allowlist (`browser_not_allowed`, Android), an origin host other than the rpId (`origin_mismatch`, Android), a `cid` other than the rpId (`client_id_mismatch`), an expired, too long-lived, replayed or unsupported request, an unknown or mismatched expected signer (`unknown_pubky`, `expected_signer_mismatch`), and a failed approval after the swipe (`approval_failed`, or `secret_unavailable` on iOS).

What the page sees, from Chromium's `CredManHelper` and WebKit's `WebAuthenticatorCoordinatorProxy`:

| Ring ends the request with | Page sees |
|---|---|
| Android `GetCredentialCancellationException` (user cancel) | `NotAllowedError` |
| Android `GetCredentialUnknownException` (refusal) | `NotReadableError`, "An unknown error occurred while talking to the credential manager." |
| iOS `ASExtensionError.userCanceled` or `.failed` | `NotAllowedError`, with no message |

The provider's message never reaches the page. `GetCredentialNoCredentialException` is avoided, because Chrome then falls back to Google Password Manager's sheet.

To give the user a clear explanation without leaking refusal reasons to the relay or stalling the OS sheet, Ring cancels the ceremony **first** and then dispatches a best-effort **encrypted** refusal report fire-and-forget (`src/passkey/report.ts`, `PubkyReportCrypto.kt`, `PasskeyReport.swift`):

- **Channel:** `base64url(SHA-256(utf8("pubky-ring-webauthn-report-v1/channel") || nonce))`, with the envelope's 16-byte nonce.
- **Encryption (v2):** RFC 9180 HPKE Base mode (`DHKEM(X25519, HKDF-SHA256)`, `HKDF-SHA256`, `AES-256-GCM`) sealed to the request's 32-byte X25519 `epk`:
  - `info`: `utf8("pubky-ring-webauthn-report-v1/hpke")` (domain-separated from Pubky `af=v1` grant approvals).
  - `aad`: `utf8("pubky-ring-webauthn-report-v1/aad") || 0x00 || nonce (16) || 0x00 || utf8(rpId)`.
  - Plaintext: `{"v":2,"reason":"<code>","nonce":"<base64url(nonce)>"}`.
  - Wire format (`application/octet-stream`): `0x02 || enc (32 bytes) || ciphertext || tag (16 bytes)`.
  - Uses each platform's built-in audited cryptography with zero new dependencies: Apple `CryptoKit` `HPKE` on iOS, Android API 34+ Conscrypt/BoringSSL JCA in `PubkyReportCrypto.kt`, and WebCrypto `crypto.subtle` in `pubky-app`.
  - Vectors are under `report` in `__tests__/fixtures/passkey/vectors.json`.
- **Fail-closed relay & key validation:** Ring only posts when a readable envelope provides a valid 32-byte `epk` and an `https` relay URL with no userinfo (`@`), no query or fragment, no `localhost`/`*.localhost`, and no IP-literal host (IPv4 dotted-quad, numeric/hex/octal shorthands, or IPv6 literals). Ring never falls back to plaintext.
- **Cancel first, short timeout:** Both platforms cancel the WebAuthn request before sending the report with a `1.5 s` timeout, so a slow or attacker-controlled relay never delays the sheet. (On iOS, the OS may suspend the Credential Provider extension shortly after cancellation, making the post-cancel upload strictly best-effort.)
- **When no report is sent:** Requests with no readable envelope (`malformed`, `not_pubky_request`, iOS `request_not_found`, `ios_too_old`, or `no_pubkys` without an `allowCredentials` envelope) are refused without a report. On iOS, if `no_pubkys` occurs on the `allowCredentials` route with a readable envelope carrying an allowed relay and `epk`, an encrypted report is still attempted.
- **pubky-app handling (patch `0013`):** `GrantFlowService` exposes the request's `approval_key_secret` in memory (zeroed on every exit path, never persisted), `readRefusalReport` decrypts v2 HPKE reports via WebCrypto and rejects plaintext or tampered payloads, and `usePasskeyAuth` checks for a report before the iOS quick-`NotAllowedError` heuristic and maps the decrypted reason strictly to static toast copy (UX hint only, never authorisation).

## Threat model and platform assumptions

### Adversaries and security invariants

Adversaries considered: a malicious web page in an allowlisted browser, a lookalike phishing origin, another installed Android app (a competing credential provider that also sees the WebAuthn `requestJson`, or a `SYSTEM_ALERT_WINDOW` overlay app), a malicious or compromised HTTP relay, a compromised adopted-identity source app sharing the cross-app keychain group, and an attacker with physical access to a locked or backed-up device.

The core invariant is that a signed Pubky grant is only ever minted for the exact browser/OS-verified `rpId` displayed to the user on the consent sheet, with identical parameters validated by Ring's strict parser (no duplicate query keys, strict RFC 3629 UTF-8), shown to the user, and signed by Rust (`validated == shown == signed`).

### Platform origin-binding assumptions

- **Android (privileged browser allowlist):** Ring verifies the calling browser via `CallingAppInfo.getOrigin(privilegedAllowlist)` against Google's privileged browser allowlist (`assets/passkey_privileged_browsers.json`, which should be refreshed periodically) and requires the verified origin's host to equal `rpId` exactly. Non-allowlisted callers are refused (`browser_not_allowed`).
- **iOS (OS `rpId` binding):** iOS does not expose a browser allowlist or `getOrigin` API to Credential Provider extensions. Ring relies entirely on iOS / WebKit enforcing WebAuthn `rpId` binding (for web origins via Safari/WebKit, and for native apps via Apple Associated Domains `webcredentials`).

### Encrypted refusal reports: guarantees and limits

- **What encryption guarantees:** Confidentiality of the refusal reason against the HTTP relay, passive network observers, and other Android credential providers that saw the WebAuthn challenge; cryptographic domain separation from `af=v1` grant approvals (`info`); and binding to the specific ceremony `nonce` and `rpId` (`aad`).
- **What encryption cannot guarantee:** Forgery resistance. Because `epk` is public inside the WebAuthn envelope, any actor that observed the envelope (such as another Android credential provider) can seal a valid v2 encrypted refusal report to `epk` and race it onto the relay channel. Therefore `pubky-app` **must** treat decrypted refusal reports strictly as untrusted UX hints (toast wording only) and **never** as an authentication, authorisation, or fallback-routing security signal.

### Device-only key storage and recovery impact

- **iOS:** Ring stores per-pubky signing keys in a dedicated secret-only keychain access group (`$(AppIdentifierPrefix)app.pubkyring.passkey`, separate from Ring's private group holding mnemonics and session secrets) with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and `kSecAttrSynchronizable = false`. The extension never has entitlement access to recovery phrases.
- **Android:** `AndroidManifest.xml` sets `android:allowBackup="false"` with explicit backup and device-transfer exclusion rules (`backup_rules.xml`, `data_extraction_rules.xml`).
- **Recovery impact:** Keys are strictly device-bound and are **not** restored by iCloud Backup, iTunes/Finder backups, Google Backup, or device-to-device transfers. Users must keep their recovery phrase or encrypted backup file to restore identities on a new device.

### Platform asymmetries and operational notes

- **`authenticatorData` backup flags:** iOS sets `BE=1, BS=1` (`WebAuthnEncoding.swift`) because Apple's `ASPasskeyAssertionCredential` rejects assertions without those bits set even for device-bound keys, whereas Android sets `BE=0, BS=0` (`PubkyWebAuthn.kt`). Neither flag is verified in Design A; any future Design C relying party that verifies assertions must account for this platform divergence.
- **Ceremony key hardware backing:** iOS stores ceremony keys in the Secure Enclave (`CeremonyKeys.swift`). Android attempts StrongBox Keymaster first and falls back to TEE/Keystore ES256 (`CeremonyKeyStore.kt`). This asymmetry is acceptable for Design A (where ceremony assertions carry only the `userHandle` binding checked alongside the Pubky grant) and should be revisited if Design C verifies ceremony signatures server-side.
- **Strict UTF-8 envelope decoding:** Both TypeScript (`isValidUtf8` in `src/passkey/envelope.ts`) and Swift (`String(data:encoding:.utf8)` in `PasskeyEnvelope.swift`) enforce strict RFC 3629 UTF-8 validation on envelope URLs, eliminating cross-platform decoding discrepancies on invalid/overlong/surrogate byte sequences.
- **`PASSKEY_KNOWN_RP_IDS` staging entry (open question for launch):** `src/passkey/config.ts` currently includes both `pubky.app` and `staging.pubky.app` in production builds so staging can be exercised with release builds. Leaving `staging.pubky.app` in production builds means `staging.pubky.app` can always summon Ring's consent sheet; confirm before production release whether to keep it or restrict it to `__DEV__` builds.
- **Rust core version skew:** Ring currently bundles `pubky-common` 0.16.1 via `@synonymdev/react-native-pubky` 0.15.0 while `pubky-app` uses SDK 0.18.0. Ring therefore enforces duplicate-key rejection, `spk` validation, and cross-checks of Rust's parsed JSON in TypeScript and Swift before showing consent or signing.
- **Cross-repo `pubky-app` invariants:** Keep `getAuthClientId() === window.location.hostname` (`isPasskeyClientIdUsable`) and `session.info.publicKey.z32() === assertion.pubky` (`usePasskeyAuth.tsx`) intact; keep `/passkey-spike` disabled in production (`PUBKY_RUNTIME_ENV=production`); and configure and re-audit `/.well-known/assetlinks.json` and `/.well-known/apple-app-site-association` before enabling native-app callers in production.

## Files

### Ring

| Area | Files |
|---|---|
| Shared JS | `src/passkey/`: `envelope.ts`, `policy.ts` (`CLIENT_ID_POLICY`), `request.ts`, `report.ts`, `nonceCache.ts`, `snapshot.ts`, `usePasskeySnapshotSync.ts`, `native.ts`, `config.ts`, `PasskeyConsentRoot.tsx`. Also `src/screens/PasskeyConsent.tsx`, `src/components/AuthRequestContent.tsx` and `Sheet.tsx` (shared with ConfirmAuth), `src/components/PasskeySettingsSection.tsx`, `index.js` (`PubkyPasskeyConsent`), and i18n `passkey.*` |
| Android | `android/app/src/main/java/com/pubkyring/passkey/`: `RingCredentialProviderService.kt`, `PasskeyConsentActivity.kt`, `PubkyPasskeyModule.kt`, `PubkyWebAuthn.kt`, `PubkyReportCrypto.kt`, `CeremonyKeyStore.kt`, `PasskeySnapshotStore.kt`. Also `AndroidManifest.xml`, `res/xml/pubky_credential_provider.xml`, `res/xml/backup_rules.xml`, `res/xml/data_extraction_rules.xml`, `res/values*/bools.xml`, `assets/passkey_privileged_browsers.json`, and `androidx.credentials` 1.5.0 |
| iOS extension | `ios/PubkyRingCredentialProvider/`: `CredentialProviderViewController.swift`, `PasskeyConsentView.swift`, `PasskeyApprover.swift`, `PasskeyEnvelope.swift`, `PasskeyPolicy.swift`, `PasskeyMailbox.swift`, `PasskeyReport.swift`, `PasskeyShared.swift`, `CeremonyKeys.swift`, `WebAuthnEncoding.swift`, the sheet's `RingTheme.swift`, `RingComponents.swift`, `RingGeometry.swift`, `RingAuthRequest.swift` and `RingStrings.swift`, `Info.plist`, entitlements |
| iOS app | `ios/pubkyring/PubkyPasskey.m` (snapshot, identity store, provider status), `SharedPubky.m`, `Info.plist`, `pubkyring.entitlements`, `ios/Config/Signing.xcconfig`, `project.pbxproj` |
| Scripts | `scripts/passkey/add-ios-credential-provider.rb`, `generate-vectors.js`, `protocol-reference.js`, `swift-vector-check/`, `emulator-check.html` |
| Tests | `__tests__/passkeyProtocol.test.ts`, `passkeyReport.test.ts`, `PasskeyConsent.test.tsx`, `__tests__/fixtures/passkey/vectors.json` |

`passkey_privileged_browsers.json` is a copy of Google's privileged browser allowlist (<https://www.gstatic.com/gpm-passkeys-privileged-apps/apps.json>). Ring uses it to trust the origin a browser reports. Refresh it from that URL from time to time.

### Changing the `cid` rule later

Decision 4 is "`cid` equals the rpId exactly". The rule lives in one place per platform, each with a `subdomain` mode already written:

- `CLIENT_ID_POLICY` in `src/passkey/policy.ts` (used by Android);
- `PasskeyPolicy.clientIdPolicy` in `ios/PubkyRingCredentialProvider/PasskeyPolicy.swift`.

To relax the rule, switch both to `'subdomain'` / `.subdomain`. Separately, pubky-app's `isPasskeyClientIdUsable()` in `src/config/passkey.ts` decides whether the page offers the passkey at all.

## Android phone

Requirements:

- Android 14 or later (the provider service needs API 34).
- Chrome, with a screen lock set on the phone.
- A pubky in Ring that is signed up on the same homeserver as the web app it signs in to. Ring offers only identities that can authorise, just as QR scanning does. See [Homeserver and Ring build](#homeserver-and-ring-build).

Steps:

1. **Build and install.**
   - For the staging demo, use a debug build (`yarn start`, then `yarn android`).
   - For a standalone APK, run `cd android && ./gradlew :app:assembleRelease -PPUBKYRING_DEBUG_SIGNING=true`, then `adb install -r app/build/outputs/apk/release/app-universal-release.apk`. This APK signs up on the production homeserver.
2. **Prepare an identity.** Open Ring and create or import a pubky, and finish sign-up.
3. **Enable Ring as a provider.** Go to Settings > Passwords, passkeys & accounts (the wording varies by manufacturer) and turn on Pubky Ring. Ring's own Settings screen has a passkey section that shows the status and opens this page.
4. **Check Chrome.**
   - Recent Chrome uses Android's Credential Manager for passkeys by default.
   - On older Chrome, if only Google Password Manager appears, enable `chrome://flags/#web-authentication-android-credential-management` and restart Chrome. This was needed on Chrome 124 in the emulator.
   - Chrome's "Autofill services" setting may also need "Autofill using another service" (not checked).
5. **Sign in.** Open the demo in Chrome and tap the Pubky Ring button. Choose Pubky Ring in the sheet. Tap Show Details to check the site, permissions and relay, then swipe to authorise.
6. **Debugging.** `adb logcat -s PubkyPasskey` logs each Pubky request the provider sees. `adb logcat ReactNativeJS:V` shows the consent screen's JS logs.

### Emulator check

This reproduces the checks behind the screenshots in the pull request.

1. Create an AVD: API 35, Google Play image, x86_64.
2. Set a screen lock: `adb shell locksettings set-pin 1234`.
3. In Chrome, enable the flag from step 4 above.
4. Install the APK, then enable Pubky Ring in Settings.
5. Serve the page from your machine:
   - `cd scripts/passkey && python3 -m http.server 8080`
   - `adb reverse tcp:8080 tcp:8080`
   - In Chrome on the emulator, open `http://localhost:8080/emulator-check.html`. `localhost` is a secure context, so WebAuthn works over plain HTTP here.
6. Tap the two buttons:
   - **"Sign in (cid = this host)"** should show Ring in the sheet, then the consent screen.
   - **"Sign in (cid = evil.example)"** should close Ring at once and print `NotReadableError` on the page.
   - Dragging the sheet down, back and a tap outside it should each print `NotAllowedError`.

Ring lists only identities that can authorise. To see the consent screen on the emulator without a signed-up account, the identity was marked as signed up with a temporary local change, which has been reverted. Approving that identity then fails with "Homeserver not found", as expected for a key with no homeserver record.

## iPhone

Requirements:

- iOS 17 or later for the provider. The page's mailbox route needs iOS 18, because that is when iOS passes PRF inputs to providers. The app's minimum stays at iOS 15.1, and only the passkey feature is gated (decision 1).
- Xcode 16 or later.
- An Apple Developer team of your own. Do not use Synonym's team `KYH47R284B`. A paid membership is the safe choice for App Groups and the AutoFill Credential Provider capability (not checked with a free team).

Steps:

1. **Signing values.** Copy the four keys from `ios/Config/Signing.xcconfig` into `ios/Config/Signing.local.xcconfig` (git-ignored) and fill them in:

   ```text
   RING_DEVELOPMENT_TEAM = ABCDE12345
   RING_APP_BUNDLE_ID = com.yourname.pubkyring
   RING_PASSKEY_EXTENSION_ID = $(RING_APP_BUNDLE_ID).CredentialProvider
   RING_APP_GROUP = group.com.yourname.pubkyring
   ```

2. **Apple identifiers.** In the developer portal, create the App Group, and an App ID for each bundle ID with the App Groups and AutoFill Credential Provider capabilities. Assign the group to both App IDs. Xcode's automatic signing can create these for you, but check that it did.
3. **Dependencies and the extension target.**

   ```bash
   yarn install
   bundle install
   bundle exec ruby scripts/passkey/add-ios-credential-provider.rb
   cd ios && bundle exec pod install
   ```

   The script adds the `PubkyRingCredentialProvider` target:
   - It compiles the extension sources plus `pubkycore.swift` from `@synonymdev/react-native-pubky`, and links `PubkyCore.xcframework` statically.
   - It targets iOS 17.0 and takes its IDs from the xcconfig.
   - It embeds the extension in the app.

   It is safe to rerun, and its `project.pbxproj` changes are yours to commit. Undo with `git checkout ios/pubkyring.xcodeproj/project.pbxproj`.
4. **Build.** Open `ios/pubkyring.xcworkspace` and run the `pubkyring` scheme on a device.
   - The extension has never been compiled against the iOS SDK.
   - Expect to fix a few names on first build, most likely the iOS 18 PRF reads in `CredentialProviderViewController.swift`: `request.assertionExtensionInput?.prf?.inputValues?.saltInput1` and `requestParameters.extensionInput?.prf?.inputValues?.saltInput1`.
   - Everything else uses iOS 17 APIs.
5. **Enable the provider.** Open Ring, then create or import a pubky and finish sign-up. This writes the snapshot that the extension reads. Then go to:
   - iOS 18: Settings > General > AutoFill & Passwords;
   - iOS 17: Settings > Passwords > Password Options.

   Turn on Pubky Ring there.
6. **Make Ring appear for the demo site.** iOS shows a provider only for rpIds where it has stored identities. Either:
   - add the Vercel host to `PASSKEY_KNOWN_RP_IDS` in `src/passkey/config.ts` and rebuild; or
   - open `https://<host>/passkey-spike` and use its registration button, which runs `navigator.credentials.create()` with Ring.
7. **Sign in.** In Safari, open the demo, or `/passkey-spike` for a detailed log.
   - The default route is the PRF mailbox.
   - `?ringTransport=allowCredentials` tries the undocumented iOS 17 route instead.

Notes:

- Identities adopted from Bitkit live in the `pubky.shared` keychain group under Synonym's team, so a build signed with another team cannot read them. Use identities created in Ring.
- The extension only has access to the secret-only `$(AppIdentifierPrefix)app.pubkyring.passkey` keychain group (plus `pubky.shared` for adopted keys). Recovery phrases and session secrets stay in Ring's private `$(AppIdentifierPrefix)app.pubkyring` group. All Ring keychain items use `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and are not synchronised or backed up, so **iCloud or device backup restores will not recover keys** — users must keep their recovery phrase or encrypted backup file. After upgrading an existing iOS install, open the Ring app once while unlocked so Ring migrates legacy entries before using the passkey extension.
- The extension's protocol code can be checked without Xcode: `scripts/passkey/swift-vector-check/run.sh` (Swift 5.9 or later; it uses swift-crypto in place of CryptoKit). It also checks the sheet's strings, summaries, icon paths and avatar geometry.

## Demo on Vercel Hobby

I could not deploy this myself: the pubky-app branch is not pushed yet, and this environment has no Vercel account. The steps are:

1. **Push the branch.** Push the pubky-app branch to `catch-21/pubky-app` (see [pubky-app branch](#pubky-app-branch)).
2. **Import the project.** In Vercel, choose Add New > Project, then import `catch-21/pubky-app`.
   - Framework preset: Next.js.
   - Build command: the default (`npm run build`).
   - Node version: 24 (the repository's `.nvmrc`).
3. **Pick the deployment.** Either set the Production Branch (Settings > Git) to `cursor/ring-passkey-signin-d16a`, or use that branch's preview deployment.
   - The host is the rpId and the `cid`, so choose one stable host, such as `pubky-ring-demo.vercel.app` (Settings > Domains), and use it everywhere below.
   - Hobby preview URLs change with each deployment, but the branch alias (`<project>-git-<branch>-<team>.vercel.app`) stays the same.
   - Vercel Authentication (Deployment Protection) is on for previews by default. Turn it off for this project, or the phone will see a Vercel login page.
4. **Environment variables.** Under Settings > Environment Variables, set these for the environment you deploy:

   | Variable | Value |
   |---|---|
   | `PUBKY_RUNTIME_NEXUS_URL` | `https://nexus.staging.pubky.app` |
   | `PUBKY_RUNTIME_CDN_URL` | `https://nexus.staging.pubky.app/static` |
   | `PUBKY_RUNTIME_HOMESERVER` | `ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy` |
   | `PUBKY_RUNTIME_HOMESERVER_URL` | `https://homeserver.staging.pubky.app` |
   | `PUBKY_RUNTIME_HOMEGATE_URL` | `https://homegate.staging.pubky.app` |
   | `PUBKY_RUNTIME_DEFAULT_HTTP_RELAY` | `https://httprelay.staging.pubky.app/inbox` |
   | `PUBKY_RUNTIME_PKARR_RELAYS` | `["https://pkarr.pubky.app","https://pkarr.pubky.org"]` |
   | `PUBKY_RUNTIME_TESTNET` | `false` |
   | `PUBKY_RUNTIME_ENV` | `staging` |
   | `PUBKY_RUNTIME_AUTH_CLIENT_ID` | the host, for example `pubky-ring-demo.vercel.app` |
   | `PASSKEY_ANDROID_CERT_SHA256` | optional; see below |
   | `PASSKEY_IOS_APP_IDS` | optional, for example `ABCDE12345.com.yourname.pubkyring` |

   - The first nine are pubky-app's staging values from `.env.example`. The server refuses to start without all of them.
   - `PUBKY_RUNTIME_AUTH_CLIENT_ID` is essential. pubky-app saves only grants issued to its own client ID, and Ring accepts only a `cid` equal to the host. If they differ, the page does not offer the passkey and keeps the deep link. `/passkey-spike` reports this as `clientIdMatchesHost: false`.
5. **Deploy and check:**
   - `https://<host>/.well-known/pubky-auth.json` returns `{"mailboxRelay":"https://httprelay.staging.pubky.app/inbox"}`;
   - `https://<host>/passkey-spike` loads.
6. **Tell Ring about the host (iOS only).** Add the host to `PASSKEY_KNOWN_RP_IDS` in Ring's `src/passkey/config.ts` and rebuild. Android needs nothing.

About the association files:

- `assetlinks.json` and `apple-app-site-association` are served as decision 8 asks. They are not needed for browser sign-in: browsers prove the origin themselves (PLAN.md section 3).
- They matter only if a native app later calls the same flow.
- They are empty until configured. `PASSKEY_ANDROID_CERT_SHA256` takes comma-separated SHA-256 signing certificate fingerprints. The fingerprint of the repository's `android/app/debug.keystore` is `FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C`.
- `PASSKEY_ANDROID_PACKAGE` defaults to `to.pubky.ring`.

### Homeserver and Ring build

A staging deploy (`PUBKY_RUNTIME_ENV=staging`) rejects keys whose PKARR record does not name the staging homeserver. This is pubky-app's existing staging guard, and it also applies to passkey sign-in. Ring chooses its homeserver from the build type (`IS_STAGING = __DEV__`):

- Debug builds sign up on the staging homeserver. Use them with the staging deploy above.
- Release builds sign up on the production homeserver. Their identities are refused by a staging deploy with "This key is not linked to this staging deploy homeserver".
- To sign in with a production identity, the deploy needs pubky-app's production network values and `PUBKY_RUNTIME_ENV=production`. That hides `/passkey-spike`.

## What was verified

- **Ring:**
  - Jest: 50 suites and 518 tests pass, including 26 passkey protocol tests, 5 refusal report tests and 16 consent sheet tests (drag to dismiss and refusals included).
  - `tsc --noEmit` passes.
  - ESLint reports no errors; its two warnings are in untouched upstream files.
- **pubky-app:**
  - `npm test`: 1,031 files, with 18,111 tests passing.
  - `tsc` and ESLint are clean on the changed files.
  - The passkey tests cover the shared vectors, the request routes, assertion parsing, support gating (including the client ID check), the association files, and the hook: adopt on a matching `userHandle`, refuse on a mismatch, cancellation, and Safari's second tap.
- **Android release APK:** built (`assembleRelease`, debug-signed).
- **Android emulator** (API 35, Chrome 124 with the flag):
  - The provider registers.
  - Ring's settings show it as enabled.
  - Ring appears in the passkey sheet.
  - Consent shows the browser-verified site and the requested permissions.
  - A wrong `cid` is refused.
  - Deny, back and Close returned `NotAllowedError` to the page. This was before Deny was removed and refusals were reported.
- **iOS:**
  - All extension sources parse with Swift 6.0.3.
  - The envelope, policy, mailbox, credential ID and WebAuthn encoding code compiles and passes the vector checks on Linux.
  - The sheet's strings, summaries, icon paths and avatar geometry pass the same harness, which runs 109 checks in all, including the refusal report and the drag thresholds. The SwiftUI sheet and the view controller type-check on Linux against hand-written SwiftUI and UIKit stubs. That catches mistakes inside Ring's code, but not wrong guesses about Apple's APIs.
  - The project script runs cleanly and idempotently with `xcodeproj` 1.25.1 and 1.28.1. With the sheet's resources added, it was rerun with 1.28.1, and the committed project opens with the same gem.

## What has not been verified

- **Android drag to dismiss and refusal reports** on a device or emulator, and the Kotlin changes, which were not compiled here.
- **Android approval end to end:** approve, relay post, assertion, then pubky-app adopting the session. This needs a signed-up identity on the homeserver the web app uses, and the emulator had none.
- **iOS on a device:**
  - building the extension;
  - its appearance in the passkey sheet;
  - how the Ring sheet looks and lays out, including whether iOS adds its own grabber above Ring's handle;
  - drag to dismiss inside the extension, and a vertical drag that starts on the swipe handle (SwiftUI's drag may claim it first);
  - the refusal report reaching the relay before the extension closes;
  - PRF inputs reaching the provider;
  - whether iOS hands providers the raw PRF input or the hashed salt. Ring tries both readings.
  - the undocumented iOS 17 `allowCredentials` route;
  - extension memory use while the Rust core runs.
- **pubky-app on Vercel:** the deployment itself, and the deep-link fallback in real mobile browsers.
- **Other Android browsers:** Firefox and Samsung Internet.
