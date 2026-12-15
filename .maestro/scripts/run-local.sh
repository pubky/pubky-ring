#!/usr/bin/env bash
set -euo pipefail

platform="${1:-}"
flow="${2:-.maestro}"

case "$platform" in
  android)
    app_id="to.pubky.ring"
    device="${ANDROID_SERIAL:-}"
    ;;
  ios)
    app_id="app.pubkyring"
    device="${SIM_UDID:-${IOS_SIM_UDID:-}}"
    ;;
  *)
    echo "Usage: $0 ios|android" >&2
    exit 1
    ;;
esac

if [ "$flow" != ".maestro" ]; then
  if [ -f "$flow" ]; then
    flow_target="$flow"
  elif [ -f ".maestro/flows/$flow" ]; then
    flow_target=".maestro/flows/$flow"
  elif [ -f ".maestro/flows/$flow.yaml" ]; then
    flow_target=".maestro/flows/$flow.yaml"
  else
    flow_target="$flow"
  fi
else
  flow_target=".maestro"
fi

# The backup-and-import flow exports a file and imports it again. Its export is removed after the run so
# the next run cannot pick it by mistake. Only exports created during this run are deleted, so a
# developer's own backups, including ones with the same name pattern, are kept.
android_run_marker="/data/local/tmp/pubky-ring-maestro-run"
ios_run_marker=""

cleanup_ios_backup_files() {
  local simulator_root="$HOME/Library/Developer/CoreSimulator/Devices"
  local udids

  udids="$(xcrun simctl list devices booted | awk -F'[()]' '/Booted/{print $2}')"

  while IFS= read -r udid; do
    [ -n "$udid" ] || continue

    find "$simulator_root/$udid/data/Containers/Shared/AppGroup" \
      -path "*/File Provider Storage/pubky-*backup-*.pkarr" \
      -newer "$ios_run_marker" \
      -type f \
      -delete 2>/dev/null || true
  done <<< "$udids"
  rm -f "$ios_run_marker"
}

cleanup_android_backup_files() {
  adb shell "find /sdcard/Download/PubkyRing -name 'pubky-*backup-*.pkarr' -newer $android_run_marker -delete; rm -f $android_run_marker" || true
}

if [ "$(basename "$flow_target")" = "backup-and-import-file.yaml" ]; then
  if [ "$platform" = "ios" ]; then
    ios_run_marker="$(mktemp -t pubky-ring-maestro-run)"
    trap cleanup_ios_backup_files EXIT
  else
    adb shell "touch $android_run_marker" || true
    trap cleanup_android_backup_files EXIT
  fi
fi

bash .maestro/scripts/prepare-device-motion.sh "$platform"

if [ "$(basename "$flow_target")" = "parent-grants.yaml" ]; then
  target="--platform=$platform"
  if [ -n "$device" ]; then
    target="--device=$device"
  fi
  exec cargo run --manifest-path scripts/parent-grants/Cargo.toml -- "$target" "$app_id"
fi

extra_args=()
if [ "$flow_target" = ".maestro" ]; then
  extra_args+=(--exclude-tags=passkey,local-testnet)
fi

if [ "$(basename "$flow_target")" = "passkey-grant.yaml" ] || [ "$(basename "$flow_target")" = "passkey-enable-prompt.yaml" ]; then
  seeded_secret_key="${SEEDED_SECRET_KEY:-}"
  expected_pubky="${EXPECTED_PUBKY:-}"
  if [ -z "$seeded_secret_key" ] || [ -z "$expected_pubky" ]; then
    seed_output="$(node .maestro/scripts/seed-staging-pubky.mjs)"
    expected_pubky="$(printf '%s' "$seed_output" | node -e "const d = JSON.parse(require('fs').readFileSync(0, 'utf8')); process.stdout.write(d.pubky);")"
    seeded_secret_key="$(printf '%s' "$seed_output" | node -e "const d = JSON.parse(require('fs').readFileSync(0, 'utf8')); process.stdout.write(d.secretKey);")"
    unset seed_output
  fi
  if [ "$(basename "$flow_target")" = "passkey-grant.yaml" ]; then
    extra_args+=(-e SEEDED_SECRET_KEY="$seeded_secret_key" -e EXPECTED_PUBKY="$expected_pubky" -e RP_URL="${RP_URL:-http://localhost:8080/emulator-check.html?tap=this-host}")
  else
    extra_args+=(-e SEEDED_SECRET_KEY="$seeded_secret_key")
  fi
else
  extra_args+=(-e HOMESERVER_ADMIN_PASSWORD="${HOMESERVER_ADMIN_PASSWORD:-}")
fi

MAESTRO_CLI_NO_ANALYTICS=true \
MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true \
maestro --platform="$platform" test \
  "${extra_args[@]}" \
  -e APP_ID="$app_id" \
  "$flow_target"
