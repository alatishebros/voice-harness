#!/usr/bin/env bash
set -euo pipefail

# Build Voice Harness macOS .app bundle and drag-to-Applications .dmg installer.
# Run on macOS (Apple Silicon or Intel), or via GitHub Actions (.github/workflows/build-desktop.yml).
#
# Optional code signing & notarization environment variables:
#   APPLE_SIGN_IDENTITY   e.g. "Developer ID Application: Your Name (TEAMID)"
#   APPLE_NOTARY_PROFILE  keychain profile created via `xcrun notarytool store-credentials`

cd "$(dirname "$0")"

APP_NAME="Voice Harness"
BUNDLE_ID="ai.voiceharness.host"
VERSION="${VOICEHARNESS_VERSION:-1.1.4}"
RAW_ARCH="$(uname -m)"
if [[ "${RAW_ARCH}" == "arm64" ]]; then
  ARCH_TAG="arm64"
else
  ARCH_TAG="x64"
fi
DMG_NAME="VoiceHarnessHost-macOS-${ARCH_TAG}.dmg"

echo "============================================================"
echo "  Building ${APP_NAME}.app v${VERSION} + ${DMG_NAME} (${RAW_ARCH})"
echo "============================================================"

python3 -m pip install --upgrade pip
python3 -m pip install -r requirements.txt -r requirements-desktop.txt certifi pyobjc-framework-Cocoa pyobjc-framework-WebKit
python3 -c "import objc, AppKit, Foundation, WebKit; from PyObjCTools import AppHelper; from google import genai; assert objc.protocolNamed('WKUIDelegate') is not None; print('Native macOS Cocoa + WKWebView + WKUIDelegate + google-genai ready')"

rm -rf build "dist/${APP_NAME}.app" "dist/${DMG_NAME}" dist/dmg_stage

pyinstaller --noconfirm --onedir --windowed --noupx \
    --name "${APP_NAME}" \
    --icon="assets/voiceharness.icns" \
    --osx-bundle-identifier "${BUNDLE_ID}" \
    --add-data "assets/voiceharness.icns:assets" \
    --add-data "assets/voiceharness.png:assets" \
    --add-data "desktop_ui:desktop_ui" \
    --collect-data certifi \
    --exclude-module tkinter \
    --exclude-module webview \
    --hidden-import=objc \
    --hidden-import=AppKit \
    --hidden-import=Foundation \
    --hidden-import=WebKit \
    --hidden-import=PyObjCTools \
    --hidden-import=PyObjCTools.AppHelper \
    --hidden-import=cryptography \
    --hidden-import=qrcode \
    --hidden-import=providers \
    --hidden-import=e2ee \
    --hidden-import=voice_engine \
    --hidden-import=edge_tts \
    --hidden-import=desktop_gui \
    --hidden-import=adapters \
    --hidden-import=server \
    --hidden-import=host_agent \
    host_gui.py

PLIST="dist/${APP_NAME}.app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString ${VERSION}" "${PLIST}" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string ${VERSION}" "${PLIST}"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${VERSION}" "${PLIST}" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Add :CFBundleVersion string ${VERSION}" "${PLIST}"
/usr/libexec/PlistBuddy -c "Add :NSHighResolutionCapable bool true" "${PLIST}" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSMicrophoneUsageDescription string 'Voice Harness uses your microphone when you speak directly into the desktop app.'" "${PLIST}" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSScreenCaptureUsageDescription string 'Voice Harness captures your desktop screen when you ask Mic to inspect or help with open apps.'" "${PLIST}" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSAppleEventsUsageDescription string 'Voice Harness inspects the active window title so Mic understands what you are working on.'" "${PLIST}" 2>/dev/null || true

if [[ -n "${APPLE_SIGN_IDENTITY:-}" ]]; then
  echo "Signing nested binaries & ${APP_NAME}.app with ${APPLE_SIGN_IDENTITY}..."
  # Sign all nested Mach-O libraries/extensions bottom-up for strict Apple Notarization compliance
  find "dist/${APP_NAME}.app" -type f \( -name "*.dylib" -o -name "*.so" \) -print0 | while IFS= read -r -d '' bin; do
    codesign --force --timestamp --options runtime \
      --entitlements "assets/entitlements.plist" \
      --sign "${APPLE_SIGN_IDENTITY}" "$bin"
  done
  # Sign any standalone Mach-O executables inside Contents/Frameworks (e.g. Python)
  find "dist/${APP_NAME}.app/Contents/Frameworks" -type f -perm +111 -print0 2>/dev/null | while IFS= read -r -d '' exe; do
    if file "$exe" | grep -q "Mach-O"; then
      codesign --force --timestamp --options runtime \
        --entitlements "assets/entitlements.plist" \
        --sign "${APPLE_SIGN_IDENTITY}" "$exe"
    fi
  done
  # Sign main executable & outer .app bundle
  codesign --force --verify --verbose --timestamp --options runtime \
    --entitlements "assets/entitlements.plist" \
    --sign "${APPLE_SIGN_IDENTITY}" "dist/${APP_NAME}.app/Contents/MacOS/${APP_NAME}"
  codesign --force --verify --verbose --timestamp --options runtime \
    --entitlements "assets/entitlements.plist" \
    --sign "${APPLE_SIGN_IDENTITY}" "dist/${APP_NAME}.app"
  codesign --verify --deep --strict --verbose=2 "dist/${APP_NAME}.app"
else
  echo "Ad-hoc signing ${APP_NAME}.app (set APPLE_SIGN_IDENTITY for Gatekeeper-trusted Developer ID signing)..."
  codesign --deep --force --sign - "dist/${APP_NAME}.app" || true
fi

# Assemble drag-to-Applications DMG staging folder
mkdir -p dist/dmg_stage
cp -R "dist/${APP_NAME}.app" dist/dmg_stage/
ln -s /Applications dist/dmg_stage/Applications

hdiutil create \
  -volname "${APP_NAME}" \
  -srcfolder dist/dmg_stage \
  -ov -format UDZO \
  "dist/${DMG_NAME}"

rm -rf dist/dmg_stage

if [[ -n "${APPLE_SIGN_IDENTITY:-}" ]]; then
  codesign --force --timestamp --sign "${APPLE_SIGN_IDENTITY}" "dist/${DMG_NAME}"
  if [[ -n "${ASC_KEY_PATH:-}" && -n "${ASC_KEY_ID:-}" && -n "${ASC_ISSUER_ID:-}" ]]; then
    echo "Submitting ${DMG_NAME} to Apple Notary Service (App Store Connect API Key)..."
    NOTARY_OUT="$(xcrun notarytool submit "dist/${DMG_NAME}" \
      --key "${ASC_KEY_PATH}" \
      --key-id "${ASC_KEY_ID}" \
      --issuer "${ASC_ISSUER_ID}" \
      --wait --output-format json)"
    echo "${NOTARY_OUT}"
    NOTARY_STATUS="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("status",""))' "${NOTARY_OUT}")"
    NOTARY_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("id",""))' "${NOTARY_OUT}")"
    if [[ "${NOTARY_STATUS}" != "Accepted" ]]; then
      echo "ERROR: Apple Notarization returned status '${NOTARY_STATUS}' — fetching log for ${NOTARY_ID}..."
      xcrun notarytool log "${NOTARY_ID}" --key "${ASC_KEY_PATH}" --key-id "${ASC_KEY_ID}" --issuer "${ASC_ISSUER_ID}" || true
      exit 1
    fi
    xcrun stapler staple "dist/${DMG_NAME}"
    xcrun stapler validate "dist/${DMG_NAME}"
    spctl -a -t open --context context:primary-signature -v "dist/${DMG_NAME}"
  elif [[ -n "${APPLE_NOTARY_PROFILE:-}" ]]; then
    echo "Submitting ${DMG_NAME} to Apple Notary Service..."
    xcrun notarytool submit "dist/${DMG_NAME}" --keychain-profile "${APPLE_NOTARY_PROFILE}" --wait
    xcrun stapler staple "dist/${DMG_NAME}"
  fi
fi

shasum -a 256 "dist/${DMG_NAME}"
echo ""
echo "SUCCESS! macOS installer created at: dist/${DMG_NAME}"
echo "NOTE: No .env or API keys are bundled — users enter & verify their own key on first launch."
