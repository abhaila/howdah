#!/usr/bin/env bash
# HOW-150: wrap the Swift package's executable into build/HowdahBar.app. No Xcode: `swift
# build`, a bundle laid out by hand around Info.plist, and an ad-hoc signature (Developer ID
# signing and notarisation wait for HOW-158).
#
# HOW-162: what the release workflow ships.
#   ./build-app.sh [--binary <howdah>] [--version <x.y.z>]
#   --binary   copies the installable `howdah` binary into Contents/Resources/howdah, which is
#              what makes the app start the server through its LaunchAgent. Without it the app
#              only follows a server started some other way, as before.
#   --version  stamps CFBundleShortVersionString and CFBundleVersion.
#   SPARKLE_FEED_URL and SPARKLE_PUBLIC_ED_KEY (environment; repo vars in CI, not secrets): when
#              BOTH are set they are written into Info.plist as SUFeedURL and SUPublicEDKey and
#              the app's updater is on. Otherwise neither is written and the updater is off.
# Sparkle.framework is always embedded in Contents/Frameworks, since the executable links it.
# Signing is inside-out: the nested binary, the framework, then the app.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

HOWDAH_BIN=""
VERSION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --binary) HOWDAH_BIN="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    *) echo "build-app.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done
# a relative path is the caller's, so it is resolved before the cd below
if [[ -n "$HOWDAH_BIN" && "$HOWDAH_BIN" != /* ]]; then HOWDAH_BIN="$PWD/$HOWDAH_BIN"; fi
if [[ -n "$HOWDAH_BIN" && ! -x "$HOWDAH_BIN" ]]; then
  echo "build-app.sh: --binary $HOWDAH_BIN is not an executable file" >&2
  exit 2
fi
if [[ -n "$VERSION" && ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]]; then
  echo "build-app.sh: --version $VERSION is not a version" >&2
  exit 2
fi

cd "$HERE"
swift build -c release --product HowdahBar
BIN_DIR="$(swift build -c release --show-bin-path)"

APP=build/HowdahBar.app
PLIST="$APP/Contents/Info.plist"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"
cp "$BIN_DIR/HowdahBar" "$APP/Contents/MacOS/HowdahBar"
cp Info.plist "$PLIST"
# ditto keeps the framework's symlinks (Versions/Current), which cp -R on some setups does not
ditto "$BIN_DIR/Sparkle.framework" "$APP/Contents/Frameworks/Sparkle.framework"

if [[ -n "$VERSION" ]]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$PLIST"
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$PLIST"
fi

if [[ -n "${SPARKLE_FEED_URL:-}" && -n "${SPARKLE_PUBLIC_ED_KEY:-}" ]]; then
  /usr/libexec/PlistBuddy -c "Add :SUFeedURL string $SPARKLE_FEED_URL" "$PLIST"
  /usr/libexec/PlistBuddy -c "Add :SUPublicEDKey string $SPARKLE_PUBLIC_ED_KEY" "$PLIST"
  echo "updates: on (SUFeedURL $SPARKLE_FEED_URL)"
else
  echo "updates: off — SPARKLE_FEED_URL and SPARKLE_PUBLIC_ED_KEY are not both set, so Info.plist carries neither"
fi

if [[ -n "$HOWDAH_BIN" ]]; then
  cp "$HOWDAH_BIN" "$APP/Contents/Resources/howdah"
  chmod 755 "$APP/Contents/Resources/howdah"
  codesign --force --sign - "$APP/Contents/Resources/howdah"
  echo "server: bundled $("$APP/Contents/Resources/howdah" --version 2>/dev/null | head -1)"
else
  echo "server: no --binary, so this app follows a server started some other way"
fi

codesign --force --deep --sign - "$APP/Contents/Frameworks/Sparkle.framework"
codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"
echo "built $(pwd)/$APP"
