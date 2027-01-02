# Security and release verification

This guide records Ring's device-authentication behavior, APK verification options, and manual security checks. For downloads and everyday use, start with the [README](../README.md).

## Optional device authentication

In Settings, **Device authentication** enables a local user-presence check for every authorization and recovery phrase, backup, or migration QR export. It defaults off, including on upgrade. Enabling and disabling both require a fresh successful OS challenge. Auto Auth is overridden while enabled. Enroll biometrics and configure the device screen lock in OS Settings.

The native bridge uses iOS LocalAuthentication (Face ID/Touch ID with passcode fallback) and Android BiometricPrompt (strong biometrics with device credential fallback). On Android API 24–29, device credential fallback uses the system Keyguard confirmation activity; weak face unlock is never enabled. Prompts are serialized and cancellable. Cancellation, expiry, unavailable authentication, or lockout without successful credential fallback never grants approval or disables the preference. Revealed secrets are hidden when leaving the foreground.

On iOS, the inactive-app privacy cover applies only while the recovery phrase reveal, recovery phrase import, or migration QR screen is focused, independently of the device-authentication setting. It also covers backup file import/export while the passphrase is toggled visible; masked passphrase entry does not enable the cover.

This is an application authorization/export gate. It does not migrate Keychain or Keystore records, prevent a compromised process from accessing keys, change native shared-key publishing, control authentication in other apps, or revoke existing remote grants. The current OS enrollment is accepted; enrollment changes do not invalidate Ring credentials. No biometric data is enrolled or stored by Ring.

A native authorization already submitted to the SDK cannot currently be recalled. Cancellation suppresses subsequent steps and UI/callback success, but does not undo a grant already issued by the server.

## Key storage and recovery impact

Pubky Ring stores each identity's signing secret separately from its recovery phrase (mnemonic):

- **iOS Keychain isolation:** Signing secrets (`pubky-secret:<pubky>`) and passkey ceremony keys are stored in a dedicated keychain access group (`<AppIdentifierPrefix>app.pubkyring.passkey`) shared with the AutoFill credential provider extension. Recovery phrases (`pubky-mnemonic:<pubky>`) and session secrets remain in Ring's private access group (`<AppIdentifierPrefix>app.pubkyring`), which is omitted from the extension's entitlements. The extension can never read recovery phrases or session secrets.
- **iOS device-only protection:** Ring keychain items use `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and are never synchronised via iCloud Keychain. Keys are inaccessible while the device is locked and are excluded from iCloud and Finder/iTunes backups.
- **Android Keystore and backup exclusion:** Ring stores secrets with Android Keystore AES-GCM (`KeystoreAESGCM_NoAuth`, `SECURE_SOFTWARE` minimum), prefers StrongBox with TEE fallback for native Keystore keys, and disables both cloud backup and device-to-device transfer (`android:allowBackup="false"`, `backup_rules.xml`, and `data_extraction_rules.xml`). Signing flows read only `pubky-secret:<pubky>` and never load the recovery phrase.
- **Migration:** Existing combined keychain entries are migrated automatically when Ring starts while the device is unlocked. Ring writes the split items, verifies read-back of every written value, and deletes the legacy entry only after verification succeeds. If the device is locked or a write fails, the legacy entry is left untouched and migration retries when the app returns to the foreground.

**Pubky Dispatch signer:** Ring keeps more on the device once a pubky signs in to a homeserver, Ring takes one over from another app, or you approve an app's payment permissions. The signer's records are an encrypted store in a folder of its own, kept out of backups. Its key is the device-only keychain item `dispatch-signer-store-key`, and `dispatch-install-id:<pubky>` holds the signer ID of this install for each pubky. Deleting a single pubky leaves the records and these items on the device, so that Ring can set the signer up again if the pubky is imported once more. Release builds have no button that removes them, only development builds do (Wipe Pubky Ring in Settings). On iOS, keychain items can survive an uninstall, while the store folder does not.

**Recovery impact:** Because keys are strictly device-only and excluded from OS backups and transfers, **restoring a phone from an iCloud backup, Finder/iTunes backup, iCloud Keychain, Android cloud backup, or device-to-device migration will not restore your pubky keys**. Always keep a separate copy of your recovery phrase or encrypted backup file. On iOS, after upgrading from an earlier Ring build, open the Ring app once while the phone is unlocked so legacy keys are migrated before signing in with the passkey extension.

## Verifying Android releases

Download APKs from the [official releases page](https://github.com/pubky/pubky-ring/releases). A release may include a universal APK and/or APKs for particular CPU architectures. Check its asset list and release notes rather than assuming a particular filename or verification file exists.

Not every release includes detached GPG signatures, a checksum manifest, or a signing key. The repository does not bundle a maintainer public signing key. The steps below apply only when the release provides the relevant files and the maintainer's signing-key fingerprint is available through a trusted channel. Without those, they cannot establish authenticity.

### When detached signatures are provided

Download the APK, its detached signature, and the maintainer's public signing key. Inspect the key and compare its fingerprint with the trusted maintainer fingerprint before importing it:

```sh
gpg --show-keys --with-fingerprint public-key.asc
gpg --import public-key.asc
```

Verify the signature against the matching APK. Substitute the actual release filenames:

```sh
gpg --verify app-universal-release.apk.asc app-universal-release.apk
```

A successful signature check matters only if the signer matches the trusted maintainer key.

### When a signed checksum manifest is provided

Signed Ring releases have used `SHA256SUMS.asc` as a clearsigned message: the checksum text and its signature are in the same file, beginning with `-----BEGIN PGP SIGNED MESSAGE-----`. Verify that file on its own:

```sh
gpg --verify SHA256SUMS.asc
```

Then calculate the hash of the APK you downloaded and compare it with that file's entry inside the verified `SHA256SUMS.asc` message:

```sh
shasum -a 256 app-universal-release.apk
```

The separate, unsigned `SHA256SUMS` file is not authenticated by this command. If GPG warns that this separate file was not verified, use the signed text inside `SHA256SUMS.asc` for the comparison.

On Linux, `sha256sum` can be used instead of `shasum -a 256`. A matching checksum alone checks integrity against the supplied manifest; it does not identify who published either file.

## Physical-device release checks

Run these on physical devices before releasing changes to authorization, device authentication, or recovery/export flows. Automated tests use mocked native responses or simulators and do not cover every OS authentication state.

- Face ID and Touch ID: enable, cancel, success, denied permission, lockout, and passcode fallback; verify disabling also prompts.
- Android API 30+: strong fingerprint/face, credential-only devices, lockout, and devices with weak face unlock (use strong biometrics or credentials).
- Android API 24–29: strong fingerprint, credential fallback, cancellation, and returning from the Keyguard activity without a duplicate prompt or approval.
- Every authorization prompts, including immediately consecutive requests and adopted identities. Saved development Auto Auth cannot skip the check.
- Dismiss, expire, or background a request before signing starts. Verify that a late result cannot start authorization, retry signing, reveal secrets, or send a success callback.
- Recovery phrase, encrypted backup, and migration QR all require approval when device authentication is enabled. Returning from the background requires a new reveal challenge.
- Remove/re-enroll biometrics, remove/restore the screen lock, and restart Ring. An enabled preference remains enabled and failures remain closed.

For automated checks and native E2E instructions, see the [development guide](development.md) and [Maestro guide](../.maestro/README.md).

## Parent and child grants

When you open a parent grant request, Ring checks that your homeserver supports delegation and shows the holder's ID, public key and requested permissions. Swipe to approve or close the request to decline. You can still cancel during device authentication. Once Ring starts sending the approved grant to the relay, closing the sheet leaves delivery in progress. The calling app receives the delivery result if it supplied a callback. If delivery fails and the request has no error callback, Ring shows the error even after you close the sheet.

The grant is bound to the holder's public key. The holder can issue child grants to its apps within the approved permissions without another prompt from Ring. Identities adopted from Bitkit can approve parent grants in Ring. Their owning app manages their grants until the user chooses to manage the identity in Ring, which then keeps its own copy of the key.

Key sharing is off by default. If you enable it, the holder receives keys for the displayed scopes. It can decrypt existing and future data in those scopes and share narrower keys with its apps. Revocation cannot take back keys already delivered.

For identities managed by Ring, open **Authorized Apps** to see each parent with its child grants, alongside direct app grants. A parent first appears when its holder issues a child grant or reconnects. Tap a grant to inspect its permissions and expiration.

Revoking an app ends every grant of that identity with the same client ID, whichever of them you tap, on all devices. Other apps and other identities keep their access. Payment permission can be the exception: an app that had two client IDs, which both write its record at the Pubky Dispatch, can lose it under both when you revoke one of them. Ring names both before you confirm when it can tell. For an entry with access to your data, it also says when it can't check. Only revoking a parent also ends access for all its children, including any issued before revocation completes. A child with a direct grant of its own keeps that one. Ring lists the known apps before you confirm and refreshes the list after the homeserver confirms revocation. If it finds meanwhile that more apps would lose access than it listed, it stops and shows you the new list first. If revocation fails, you can retry from the same screen. If your homeserver changes, return to **Authorized Apps** and select the app again.
