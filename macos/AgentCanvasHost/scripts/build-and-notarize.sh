#!/usr/bin/env bash
set -euo pipefail

APP_NAME="Agent Canvas Host"
TEAM_ID="2XZC55U9S8"
VERSION="${1:-0.1.0}"
BUILD_NUMBER="${2:-1}"
NOTARYTOOL_PROFILE="${NOTARYTOOL_PROFILE:-notarytool-profile}"

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DIR="$PROJECT_ROOT/.build/release-app"
ARCHIVE_PATH="$BUILD_DIR/AgentCanvasHost.xcarchive"
DMG_PATH="$BUILD_DIR/Agent-Canvas-Host-$VERSION.dmg"

if [ -f "$PROJECT_ROOT/.env" ]; then
    set -a
    source "$PROJECT_ROOT/.env"
    set +a
fi

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR"

cd "$PROJECT_ROOT"
xcodegen generate
xcodebuild -resolvePackageDependencies \
    -project AgentCanvasHost.xcodeproj \
    -scheme AgentCanvasHost

xcodebuild archive \
    -project AgentCanvasHost.xcodeproj \
    -scheme AgentCanvasHost \
    -configuration Release \
    -archivePath "$ARCHIVE_PATH" \
    MARKETING_VERSION="$VERSION" \
    CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
    SU_FEED_URL="${AGENT_CANVAS_UPDATE_FEED_URL:-}" \
    SPARKLE_PUBLIC_ED_KEY="${AGENT_CANVAS_SPARKLE_PUBLIC_ED_KEY:-}"

xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportOptionsPlist SupportingFiles/ExportOptions.plist \
    -exportPath "$BUILD_DIR"

APP_BUNDLE="$BUILD_DIR/$APP_NAME.app"
if [ ! -d "$APP_BUNDLE" ]; then
    echo "Export failed: $APP_BUNDLE was not produced." >&2
    exit 1
fi

codesign --verify --deep --strict "$APP_BUNDLE"
hdiutil create \
    -volname "$APP_NAME" \
    -srcfolder "$APP_BUNDLE" \
    -ov \
    -format UDZO \
    "$DMG_PATH"
codesign --force \
    --sign "${DEVELOPER_ID_APPLICATION:?Set DEVELOPER_ID_APPLICATION to your signing identity}" \
    --timestamp \
    "$DMG_PATH"

xcrun notarytool submit "$DMG_PATH" \
    --team-id "$TEAM_ID" \
    --keychain-profile "$NOTARYTOOL_PROFILE" \
    --wait
xcrun stapler staple "$DMG_PATH"
spctl --assess --type open --context context:primary-signature --verbose "$DMG_PATH"

echo "Release created at $DMG_PATH"
