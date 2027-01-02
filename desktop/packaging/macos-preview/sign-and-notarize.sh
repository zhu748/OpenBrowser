#!/usr/bin/env bash
# Fail-closed macOS Developer ID signing, notarization, and stapling helper.
# Never falls back to ad-hoc or self-signed certificates.
set -euo pipefail

APP_PATH=""
EVIDENCE_PATH=""
SKIP_NOTARIZE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) APP_PATH="${2:-}"; shift 2 ;;
    --evidence) EVIDENCE_PATH="${2:-}"; shift 2 ;;
    --skip-notarize) SKIP_NOTARIZE=1; shift ;;
    -h|--help)
      echo "Usage: $0 --app /path/to/OpenBrowser.app [--evidence /path/to/out.json] [--skip-notarize]"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$APP_PATH" || ! -d "$APP_PATH" || "${APP_PATH##*.}" != "app" ]]; then
  echo "ERROR: --app must point to an existing .app bundle" >&2
  exit 2
fi

missing=()
[[ -z "${MACOS_CERT_P12_BASE64:-}" ]] && missing+=("MACOS_CERT_P12_BASE64")
[[ -z "${MACOS_CERT_PASSWORD:-}" ]] && missing+=("MACOS_CERT_PASSWORD")
[[ -z "${MACOS_SIGN_IDENTITY:-}" ]] && missing+=("MACOS_SIGN_IDENTITY")
if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
  [[ -z "${APPLE_ID:-}" ]] && missing+=("APPLE_ID")
  [[ -z "${APPLE_APP_PASSWORD:-}" ]] && missing+=("APPLE_APP_PASSWORD")
  [[ -z "${APPLE_TEAM_ID:-}" ]] && missing+=("APPLE_TEAM_ID")
fi
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "MISSING_SIGNING_CREDENTIALS: ${missing[*]}" >&2
  echo "Refusing to emit an unsigned, ad-hoc, or self-signed release bundle." >&2
  exit 2
fi

if [[ "$MACOS_SIGN_IDENTITY" != "Developer ID Application:"* ]]; then
  echo "ERROR: MACOS_SIGN_IDENTITY must be an official 'Developer ID Application:' identity" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: Developer ID signing and notarization must run on macOS" >&2
  exit 2
fi

TMP_DIR="$(mktemp -d "${RUNNER_TEMP:-/tmp}/ob-macos-sign.XXXXXXXX")"
chmod 700 "$TMP_DIR"
KEYCHAIN="$TMP_DIR/signing.keychain-db"
P12_FILE="$TMP_DIR/cert.p12"
ZIP_FILE="$TMP_DIR/app-notarize.zip"
KC_PASS="$(openssl rand -hex 24)"

cleanup() {
  security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# Decode certificate into private temporary storage and import into a fresh keychain.
printf '%s' "$MACOS_CERT_P12_BASE64" | base64 --decode > "$P12_FILE"
chmod 600 "$P12_FILE"
security create-keychain -p "$KC_PASS" "$KEYCHAIN"
security set-keychain-settings -lut 21600 "$KEYCHAIN"
security unlock-keychain -p "$KC_PASS" "$KEYCHAIN"
security import "$P12_FILE" -k "$KEYCHAIN" -P "$MACOS_CERT_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KEYCHAIN" >/dev/null
security list-keychains -d user -s "$KEYCHAIN" login.keychain-db 2>/dev/null || security list-keychains -d user -s "$KEYCHAIN"

# Sign with hardened runtime and secure timestamp.
codesign --force --deep --options runtime --timestamp --keychain "$KEYCHAIN" --sign "$MACOS_SIGN_IDENTITY" "$APP_PATH"
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

NOTARIZED=false
if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
  ditto -c -k --keepParent "$APP_PATH" "$ZIP_FILE"
  xcrun notarytool submit "$ZIP_FILE" \
    --apple-id "$APPLE_ID" \
    --password "$APPLE_APP_PASSWORD" \
    --team-id "$APPLE_TEAM_ID" \
    --wait
  xcrun stapler staple "$APP_PATH"
  xcrun stapler validate "$APP_PATH"
  spctl --assess --type exec -vvv "$APP_PATH"
  NOTARIZED=true
fi

APP_NAME="$(basename "$APP_PATH")"
if [[ -n "$EVIDENCE_PATH" ]]; then
  cat > "$EVIDENCE_PATH" <<EOF
{"schema":1,"bundle":"${APP_NAME}","signed":true,"hardenedRuntime":true,"notarized":${NOTARIZED}}
EOF
fi
echo "Signed macOS bundle: ${APP_NAME} (notarized=${NOTARIZED})"
