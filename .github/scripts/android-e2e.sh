#!/usr/bin/env bash
set -euo pipefail

PASSKEY_SERVER_PID=""
PASSKEY_SERVER_LOG="$GITHUB_WORKSPACE/passkey-rp-server.log"
PASSKEY_RESULT_LOG="$GITHUB_WORKSPACE/passkey-rp-results.jsonl"

cleanup() {
  local exit_code=$?
  if [[ -n "$PASSKEY_SERVER_PID" ]]; then
    kill "$PASSKEY_SERVER_PID" 2>/dev/null || true
    wait "$PASSKEY_SERVER_PID" 2>/dev/null || true
  fi
  adb reverse --remove-all 2>/dev/null || true
  if [[ -f "$PASSKEY_SERVER_LOG" ]]; then
    echo "=== Passkey local RP server log ==="
    cat "$PASSKEY_SERVER_LOG" || true
  fi
  echo "=== Passkey logcat excerpt ==="
  adb logcat -d | grep -E "PubkyPasskey|CredentialManager|CredMan|Fido2|PasskeyConsent|RingCredentialProvider|ReactNativeJS" | tail -n 120 || true
  adb logcat -d > "$GITHUB_WORKSPACE/android-logcat.txt" || true
  exit "$exit_code"
}
trap cleanup EXIT

cd "$GITHUB_WORKSPACE/android"
./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 -PPUBKYRING_DEBUG_SIGNING=true --no-daemon
APK_PATH="$(find app/build/outputs/apk/release -maxdepth 1 -name '*.apk' -print -quit)"
if [[ -z "$APK_PATH" ]]; then
  echo "No release APK found in app/build/outputs/apk/release" >&2
  exit 1
fi
adb install -r "$APK_PATH"

cd "$GITHUB_WORKSPACE"
bash .maestro/scripts/prepare-device-motion.sh android

INVITE_CODE="$(
  curl --fail --silent --show-error \
    -H "X-Admin-Password: $HOMESERVER_ADMIN_PASSWORD" \
    -H "Content-Type: application/json" \
    https://admin.homeserver.staging.pubky.app/generate_signup_token
)"
INVITE_CODE_COMPACT="${INVITE_CODE//-/}"
echo "::add-mask::$INVITE_CODE"
echo "::add-mask::$INVITE_CODE_COMPACT"

EXISTING_STATUS=0
maestro --platform=android test --exclude-tags=passkey -e APP_ID=to.pubky.ring -e INVITE_CODE="$INVITE_CODE" .maestro || EXISTING_STATUS=$?

echo "=== Configuring emulator for Android passkey e2e ==="
echo "Build type: $(adb shell getprop ro.build.type | tr -d '\r'), debuggable: $(adb shell getprop ro.debuggable | tr -d '\r')"
if adb root; then
  adb wait-for-device
  for _ in $(seq 1 15); do
    if adb shell true 2>/dev/null; then
      break
    fi
    sleep 1
  done
  echo "adb root active: $(adb shell id | tr -d '\r')"
else
  echo "WARNING: adb root failed; continuing as non-root"
fi

echo "=== Verifying Chrome package and privileged allowlist signature ==="
CHROME_VERSION="$(adb shell dumpsys package com.android.chrome | grep -m1 'versionName=' | tr -d '\r' || true)"
echo "Chrome: ${CHROME_VERSION:-not installed}"
CHROME_APK="$(adb shell pm path com.android.chrome | head -n1 | sed 's/^package://;s/\r$//' || true)"
if [[ -n "$CHROME_APK" ]]; then
  adb pull "$CHROME_APK" /tmp/emulator-chrome.apk >/dev/null
  CHROME_SHA256="$(keytool -printcert -jarfile /tmp/emulator-chrome.apk 2>/dev/null | awk '/SHA256:/ {print $2; exit}')"
  echo "Chrome APK SHA-256: ${CHROME_SHA256:-unknown}"
  if [[ -n "$CHROME_SHA256" ]] && grep -qi "$CHROME_SHA256" android/app/src/main/assets/passkey_privileged_browsers.json; then
    echo "Chrome signature matches passkey_privileged_browsers.json"
  else
    echo "WARNING: Chrome signature NOT found in passkey_privileged_browsers.json"
  fi
  rm -f /tmp/emulator-chrome.apk
fi

echo "=== Configuring screen lock and Chrome flags ==="
adb shell svc power stayon true
adb shell settings put system screen_off_timeout 1800000
adb shell locksettings set-pin 1234 || true
adb shell wm dismiss-keyguard || true
adb shell dumpsys window | grep -E "mShowingLockscreen|isStatusBarKeyguard|mDreamingLockscreen" || true

adb shell "printf '_ --disable-fre --no-default-browser-check --no-first-run --disable-search-engine-choice-screen --disable-notifications --no-service-autorun --force-renderer-accessibility --disable-features=AutoDisableAccessibilityV2\n' > /data/local/tmp/chrome-command-line && chmod 644 /data/local/tmp/chrome-command-line"
adb shell am force-stop com.android.chrome || true

echo "=== Enabling Pubky Ring as Android credential provider ==="
PROVIDER_COMPONENT="to.pubky.ring/to.pubkyring.passkey.RingCredentialProviderService"
echo "Previous credential_service: $(adb shell settings get secure credential_service | tr -d '\r')"
echo "Previous credential_service_primary: $(adb shell settings get secure credential_service_primary | tr -d '\r')"
adb shell settings put secure credential_service "$PROVIDER_COMPONENT"
adb shell settings put secure credential_service_primary "$PROVIDER_COMPONENT"
echo "Updated credential_service: $(adb shell settings get secure credential_service | tr -d '\r')"
echo "Updated credential_service_primary: $(adb shell settings get secure credential_service_primary | tr -d '\r')"
adb shell dumpsys credential | head -n 60 || true

echo "=== Seeding passkey snapshot for refusal test (no signup) ==="
APP_UID="$(adb shell stat -c '%u:%g' /data/data/to.pubky.ring | tr -d '\r')"
adb shell "mkdir -p /data/data/to.pubky.ring/no_backup && cat <<'EOF' > /data/data/to.pubky.ring/no_backup/passkey_snapshot.json
{\"version\":1,\"autoAuth\":false,\"requireDeviceAuth\":false,\"knownRpIds\":[],\"identities\":[{\"pubky\":\"qdw49yskax4cd33s85ojn45qom1hb7unn77d1eou3shnnjd95phy\",\"storeKey\":\"pk:qdw49yskax4cd33s85ojn45qom1hb7unn77d1eou3shnnjd95phy\",\"name\":\"Passkey Test Pubky\"}]}
EOF
chown -R $APP_UID /data/data/to.pubky.ring/no_backup && chmod 600 /data/data/to.pubky.ring/no_backup/passkey_snapshot.json"

echo "=== Starting local relying-party server on localhost:8080 ==="
rm -f "$PASSKEY_SERVER_LOG" "$PASSKEY_RESULT_LOG"
python3 scripts/passkey/e2e-server.py --port 8080 --result-log "$PASSKEY_RESULT_LOG" >"$PASSKEY_SERVER_LOG" 2>&1 &
PASSKEY_SERVER_PID=$!
for _ in $(seq 1 20); do
  if curl --fail --silent http://127.0.0.1:8080/emulator-check.html >/dev/null; then
    break
  fi
  sleep 0.5
done
curl --fail --silent http://127.0.0.1:8080/emulator-check.html >/dev/null
adb reverse tcp:8080 tcp:8080

echo "=== Running Android passkey Maestro flows ==="
PASSKEY_STATUS=0

echo "--- Passkey Step 1: refusal (cid != rpId, no signup) ---"
maestro --platform=android test --include-tags=passkey --test-output-dir .maestro/results/passkey-refusal -e APP_ID=to.pubky.ring .maestro/flows/passkey-refusal.yaml || PASSKEY_STATUS=$?

PASSKEY_INVITE_CODE="$(
  curl --fail --silent --show-error \
    -H "X-Admin-Password: $HOMESERVER_ADMIN_PASSWORD" \
    -H "Content-Type: application/json" \
    https://admin.homeserver.staging.pubky.app/generate_signup_token
)"
PASSKEY_INVITE_CODE_COMPACT="${PASSKEY_INVITE_CODE//-/}"
echo "::add-mask::$PASSKEY_INVITE_CODE"
echo "::add-mask::$PASSKEY_INVITE_CODE_COMPACT"

# Force-stop Chrome between flows so its initial WebView accessibility tree is active.
adb shell am force-stop com.android.chrome || true

echo "--- Passkey Step 2: cancel (consent sheet opened and dismissed) ---"
maestro --platform=android test --include-tags=passkey --test-output-dir .maestro/results/passkey-cancel -e APP_ID=to.pubky.ring -e INVITE_CODE="$PASSKEY_INVITE_CODE" .maestro/flows/passkey-cancel.yaml || PASSKEY_STATUS=$?

echo "Synced passkey snapshot:"
adb shell cat /data/data/to.pubky.ring/no_backup/passkey_snapshot.json 2>/dev/null || true
echo ""

if [[ "$EXISTING_STATUS" -ne 0 || "$PASSKEY_STATUS" -ne 0 ]]; then
  echo "Maestro exit codes: existing=$EXISTING_STATUS passkey=$PASSKEY_STATUS" >&2
  exit 1
fi
