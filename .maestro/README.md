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

`.github/workflows/ios-e2e.yml` builds the iOS simulator app, installs Maestro, boots an iPhone 17 simulator, installs the app, and runs the staging flows in `.maestro`.

`.github/workflows/android-e2e.yml` builds the Android APK inside an emulator job, installs Maestro, installs the app, runs the staging flows in `.maestro`, and then runs the three Android passkey flows (`passkey-enable-prompt`, `passkey-refusal`, and `passkey-grant`) plus staging relay verification via `.github/scripts/android-e2e.sh`.

CI requests the staging invite code (and seeds the throwaway passkey test account) before invoking Maestro, so the homeserver admin password is not written into Maestro output. Uploaded Maestro results can include the generated single-run invite code.

## Parent grants on a local testnet

The [parent grant flow](flows/parent-grants.yaml) runs against a disposable SDK 0.20 testnet and a debug build of Ring. Its `local-testnet` tag excludes it from the default staging suite.

1. Start the SDK 0.20 `pubky-testnet` with a local PostgreSQL instance. Set `TEST_PUBKY_CONNECTION_STRING` to its maintenance database URL so the testnet can create a temporary database. Install a debug build of Ring on a disposable simulator or emulator.
2. Start Metro from the repository root with `yarn start --config scripts/parent-grants/metro.config.js`. This test configuration points Ring at the local testnet.
3. On Android, forward `8081`, `15412` and `6287` with `adb -s DEVICE reverse tcp:PORT tcp:PORT` for Metro, the approval relay and the homeserver.
4. With Cargo and Maestro on your PATH, run `SIM_UDID=<simulator-id> yarn e2e:ios parent-grants` or `ANDROID_SERIAL=<emulator-id> yarn e2e:android parent-grants`. The flow clears Ring's local app data on the selected device.

The [test holder](../scripts/parent-grants/src/main.rs) creates a fresh user, supplies the request links and checks the signed permissions, recipient and delivered key scopes. It uses the parent grant approved in Ring to issue two child grants. After each revocation it checks those sessions and an independent direct grant against the homeserver.
