#!/usr/bin/env bash
set -euo pipefail

PASSKEY_SERVER_PID=""
PASSKEY_SERVER_LOG="$GITHUB_WORKSPACE/passkey-rp-server.log"
PASSKEY_RESULT_LOG="$GITHUB_WORKSPACE/passkey-rp-results.jsonl"
SEEDED_SECRET_KEY=""

redact_secret_in_tree() {
  if [[ -z "${SEEDED_SECRET_KEY:-}" ]]; then
    return
  fi
  local target="$1"
  if [[ -e "$target" ]]; then
    SECRET_TO_REDACT="$SEEDED_SECRET_KEY" REDACT_TARGET="$target" node -e '
      const fs = require("fs");
      const path = require("path");
      const secret = process.env.SECRET_TO_REDACT;
      const target = process.env.REDACT_TARGET;
      const redactFile = file => {
        try {
          const text = fs.readFileSync(file, "utf8");
          if (text.includes(secret)) {
            fs.writeFileSync(file, text.split(secret).join("[REDACTED]"));
          }
        } catch {}
      };
      const walk = entry => {
        const stat = fs.statSync(entry);
        if (stat.isDirectory()) {
          for (const child of fs.readdirSync(entry)) {
            walk(path.join(entry, child));
          }
        } else if (/\.(json|log|txt|xml)$/i.test(entry)) {
          redactFile(entry);
        }
      };
      walk(target);
    ' || true
  fi
}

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
  redact_secret_in_tree "$GITHUB_WORKSPACE/android-logcat.txt"
  redact_secret_in_tree "$GITHUB_WORKSPACE/.maestro/results/passkey-enable-prompt"
  redact_secret_in_tree "$GITHUB_WORKSPACE/.maestro/results/passkey-grant"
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
maestro --platform=android test --exclude-tags=passkey,local-testnet -e APP_ID=to.pubky.ring -e INVITE_CODE="$INVITE_CODE" .maestro || EXISTING_STATUS=$?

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

PASSKEY_STATUS=0

echo "=== Seeding staging pubky for passkey e2e ==="
SEED_OUTPUT=""
EXPECTED_PUBKY=""
if SEED_OUTPUT="$(node .maestro/scripts/seed-staging-pubky.mjs)"; then
  EXPECTED_PUBKY="$(printf '%s' "$SEED_OUTPUT" | node -e "const d = JSON.parse(require('fs').readFileSync(0, 'utf8')); process.stdout.write(d.pubky);")"
  SEEDED_SECRET_KEY="$(printf '%s' "$SEED_OUTPUT" | node -e "const d = JSON.parse(require('fs').readFileSync(0, 'utf8')); process.stdout.write(d.secretKey);")"
  unset SEED_OUTPUT
  echo "::add-mask::$SEEDED_SECRET_KEY"
  echo "::add-mask::pubkyring://$SEEDED_SECRET_KEY"
else
  unset SEED_OUTPUT
  echo "ERROR: Failed to seed staging pubky for passkey e2e" >&2
  PASSKEY_STATUS=1
fi

echo "--- Passkey Step 0: one-time Enable Passkey Sign-in deeplink sheet (provider initially disabled) ---"
echo "Initial credential_service: $(adb shell settings get secure credential_service | tr -d '\r')"
echo "Initial credential_service_primary: $(adb shell settings get secure credential_service_primary | tr -d '\r')"
if [[ -n "$SEEDED_SECRET_KEY" ]]; then
  maestro --platform=android test --include-tags=passkey --test-output-dir .maestro/results/passkey-enable-prompt \
    -e APP_ID=to.pubky.ring \
    -e SEEDED_SECRET_KEY="$SEEDED_SECRET_KEY" \
    .maestro/flows/passkey-enable-prompt.yaml || PASSKEY_STATUS=$?
  echo "Post-prompt credential_service: $(adb shell settings get secure credential_service | tr -d '\r')"
  echo "Post-prompt credential_service_primary: $(adb shell settings get secure credential_service_primary | tr -d '\r')"
fi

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

echo "--- Passkey Step 1: refusal (cid != rpId, no signup) ---"
maestro --platform=android test --include-tags=passkey --test-output-dir .maestro/results/passkey-refusal -e APP_ID=to.pubky.ring .maestro/flows/passkey-refusal.yaml || PASSKEY_STATUS=$?

echo "--- Passkey Step 2: cancel + full grant (cid = localhost) + staging relay check ---"
if [[ -z "$EXPECTED_PUBKY" || -z "$SEEDED_SECRET_KEY" ]]; then
  echo "ERROR: Seeded staging pubky or secret key was empty" >&2
  PASSKEY_STATUS=1
else
  echo "Expected grant userHandle (pubky): $EXPECTED_PUBKY"
  GRANT_KEY_INFO="$(node -e "
const crypto = require('crypto');
let blake3;
try { ({ blake3 } = require('@noble/hashes/blake3.js')); } catch { ({ blake3 } = require('@noble/hashes/blake3')); }
const { publicKey } = crypto.generateKeyPairSync('x25519');
const spki = publicKey.export({ type: 'spki', format: 'der' });
const epkRaw = spki.subarray(spki.length - 32);
const domain = Buffer.concat([Buffer.from('pubky-grant-relay-channel-v1', 'utf8'), Buffer.from([0])]);
const channelRaw = Buffer.from(blake3(Buffer.concat([domain, epkRaw])));
console.log(epkRaw.toString('base64url') + ' ' + channelRaw.toString('base64url'));
")"
  read -r GRANT_EPK GRANT_CHANNEL <<< "$GRANT_KEY_INFO"
  echo "Derived staging grant relay channel: $GRANT_CHANNEL"

  echo "=== Probing staging HTTP relay latency ==="
  PROBE_CHANNEL="$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")"
  PROBE_URL="https://httprelay.staging.pubky.app/inbox/${PROBE_CHANNEL}"
  PROBE_POST_OUT="$(curl --silent --show-error --max-time 15 -o /dev/null -w 'HTTP %{http_code} in %{time_total}s' -X POST --data-binary 'relay-probe' "$PROBE_URL" || echo 'FAILED')"
  echo "Staging relay probe POST $PROBE_URL -> $PROBE_POST_OUT"
  PROBE_GET_OUT="$(curl --silent --show-error --max-time 15 -o /dev/null -w 'HTTP %{http_code} (%{size_download} bytes) in %{time_total}s' "$PROBE_URL" || echo 'FAILED')"
  echo "Staging relay probe GET  $PROBE_URL -> $PROBE_GET_OUT"
  curl --silent --max-time 10 -X DELETE "$PROBE_URL" >/dev/null 2>&1 || true

  # Force-stop Chrome between flows so it starts cleanly for passkey-grant.
  adb shell am force-stop com.android.chrome || true

  GRANT_STATUS=0
  maestro --platform=android test --include-tags=passkey --test-output-dir .maestro/results/passkey-grant \
    -e APP_ID=to.pubky.ring \
    -e SEEDED_SECRET_KEY="$SEEDED_SECRET_KEY" \
    -e EXPECTED_PUBKY="$EXPECTED_PUBKY" \
    -e RP_URL="http://localhost:8080/emulator-check.html?epk=${GRANT_EPK}&tap=this-host" \
    .maestro/flows/passkey-grant.yaml || GRANT_STATUS=$?

  if [[ "$GRANT_STATUS" -ne 0 ]]; then
    PASSKEY_STATUS=$GRANT_STATUS
  fi

  SNAPSHOT_JSON="$(adb shell cat /data/data/to.pubky.ring/no_backup/passkey_snapshot.json 2>/dev/null | tr -d '\r' || true)"
  echo "Synced passkey snapshot: $SNAPSHOT_JSON"

  if [[ "$GRANT_STATUS" -eq 0 ]]; then
    RELAY_URL="https://httprelay.staging.pubky.app/inbox/${GRANT_CHANNEL}"
    RELAY_BODY_FILE="/tmp/passkey-grant-relay-payload.bin"
    rm -f "$RELAY_BODY_FILE"
    RELAY_CURL_OUT="$(curl --silent --show-error --max-time 20 -o "$RELAY_BODY_FILE" -w '%{http_code} %{time_total}' "$RELAY_URL" || true)"
    read -r RELAY_HTTP_CODE RELAY_TIME <<< "${RELAY_CURL_OUT:-000 0}"
    RELAY_HTTP_CODE="${RELAY_HTTP_CODE:-000}"
    RELAY_TIME="${RELAY_TIME:-0}"
    RELAY_BYTES="0"
    if [[ -f "$RELAY_BODY_FILE" ]]; then
      RELAY_BYTES="$(wc -c < "$RELAY_BODY_FILE" | tr -d ' ')"
    fi
    echo "Staging relay GET $RELAY_URL -> HTTP $RELAY_HTTP_CODE ($RELAY_BYTES bytes in ${RELAY_TIME}s)"
    curl --silent --max-time 10 -X DELETE "$RELAY_URL" >/dev/null 2>&1 || true

    if [[ "$RELAY_HTTP_CODE" != "200" || "$RELAY_BYTES" -le 0 ]]; then
      echo "ERROR: Expected non-empty payload from staging relay channel (got HTTP $RELAY_HTTP_CODE, $RELAY_BYTES bytes)" >&2
      PASSKEY_STATUS=1
    fi
  else
    echo "Skipping staging relay GET check because passkey-grant exited with status $GRANT_STATUS"
  fi
fi

if [[ "$PASSKEY_STATUS" -eq 0 ]]; then
  echo "=== Verifying recorded local RP results ==="
  node -e "
const fs = require('fs');
const expectedPubky = process.argv[1];
const lines = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const hasRefusal = lines.some(r => r.cid === 'evil.example' && r.outcome === 'error' && r.errorName === 'NotReadableError');
const hasCancel = lines.some(r => r.cid === 'localhost' && r.outcome === 'error' && r.errorName === 'NotAllowedError');
const hasGrant = lines.some(r => r.cid === 'localhost' && r.outcome === 'assertion' && r.userHandle === expectedPubky && typeof r.credentialId === 'string' && r.credentialId.length > 0);
if (!hasRefusal || !hasCancel || !hasGrant) {
  console.error('Missing expected passkey RP result:', { hasRefusal, hasCancel, hasGrant, lines });
  process.exit(1);
}
console.log('Verified all 3 passkey RP results (refusal, cancel, assertion for ' + expectedPubky + ')');
" "$EXPECTED_PUBKY" "$PASSKEY_RESULT_LOG" || PASSKEY_STATUS=1
fi

if [[ "$EXISTING_STATUS" -ne 0 || "$PASSKEY_STATUS" -ne 0 ]]; then
  echo "Maestro exit codes: existing=$EXISTING_STATUS passkey=$PASSKEY_STATUS" >&2
  exit 1
fi
