# Maestro E2E

This is the Maestro E2E suite for iOS simulators and Android emulators.

## Local iOS

1. Install Maestro: `curl -Ls "https://get.maestro.mobile.dev" | bash`
2. Build and install the iOS app on your simulator.
3. Run:

```sh
yarn e2e:ios
```

To run a single flow locally, pass the flow name or path:

```sh
yarn e2e:ios onboarding
yarn e2e:ios .maestro/flows/onboarding.yaml
```

The custom homeserver flow also requires:

```sh
HOMESERVER_ADMIN_PASSWORD=... yarn e2e:ios
```

## Local Android

1. Install Maestro: `curl -Ls "https://get.maestro.mobile.dev" | bash`
2. Build and install the Android app on an emulator.
3. Run:

```sh
yarn e2e:android
```

To run a single flow locally, pass the flow name or path:

```sh
yarn e2e:android onboarding
yarn e2e:android .maestro/flows/onboarding.yaml
```

The custom homeserver flow also requires:

```sh
HOMESERVER_ADMIN_PASSWORD=... yarn e2e:android
```

The local `yarn e2e:*` scripts prepare the target simulator/emulator for reduced motion before Maestro runs. The app respects that platform accessibility setting, so sheet and navigation animations are disabled without requiring a special e2e build.

## Android passkey flows

Three Android-only flows are tagged `passkey` and excluded from iOS CI and default local runs:

- `passkey-enable-prompt.yaml`: imports the seeded staging pubky while Ring is disabled as a credential provider, opens a passkey-signalled `pubkyauth://` deeplink, asserts `EnablePasskeySheet` opens, enables Ring in Android credential-provider settings, checks that the pending auth resumes and Settings reports Ring as enabled, then restarts the app without clearing state and verifies the same deeplink skips the sheet.
- `passkey-refusal.yaml`: verifies Ring refuses a passkey request when `cid` does not match `rpId` (`NotReadableError`).
- `passkey-grant.yaml`: imports a staging pubky seeded via `.maestro/scripts/seed-staging-pubky.mjs`, opens `PasskeyConsent` for `localhost`, checks cancellation (`NotAllowedError`), then reopens Chrome, approves the grant, and asserts the signed assertion (`EXPECTED_PUBKY`).

To run `passkey-grant` locally against a prepared emulator (with `scripts/passkey/e2e-server.py` running on `localhost:8080` and `adb reverse tcp:8080 tcp:8080`):

```sh
HOMESERVER_ADMIN_PASSWORD=... yarn e2e:android passkey-grant
```

## Continuous Integration

`.github/workflows/ios-e2e.yml` builds the iOS simulator app, installs Maestro, boots an iPhone 17 simulator, installs the app, and runs the non-passkey flows in `.maestro`.

`.github/workflows/android-e2e.yml` builds the Android APK inside an emulator job, installs Maestro, installs the app, runs the non-passkey flows in `.maestro`, and then runs the three Android passkey flows (`passkey-enable-prompt`, `passkey-refusal`, and `passkey-grant`) plus staging relay verification via `.github/scripts/android-e2e.sh`.

CI requests the staging invite code (and seeds the throwaway passkey test account) before invoking Maestro, so the homeserver admin password is not written into Maestro output. Uploaded Maestro results can include the generated single-run invite code.

## Parent grants on a local testnet

The parent-grant tests run against a disposable SDK 0.20 testnet and a debug build of Ring. The Rust fixture creates a fresh user and holder for each run. Maestro drives the real app, then the fixture checks the signed permissions, recipient and delivered key scopes.

1. Start `pubky-testnet` with its local PostgreSQL instance and install the debug app on a disposable simulator or emulator.
2. Start Metro from the repository root with `yarn start --config .maestro/parent-grants/metro.config.js`. This test configuration points Ring at the local testnet.
3. On Android, forward `8081`, `15412` and `6287` with `adb -s DEVICE reverse tcp:PORT tcp:PORT` for Metro, the approval relay and the homeserver.
4. With Maestro on your PATH, run `cargo run --manifest-path .maestro/parent-grants/fixture/Cargo.toml -- ios SIMULATOR_UDID` or replace the last two arguments with `android EMULATOR_SERIAL`. The flow clears Ring's local app data on the selected device.

Append `manage` to the fixture command to test revocation. The fixture issues two child grants and a separate direct grant. It revalidates the sessions against the homeserver between the child and parent revocations and after the parent cascade.
