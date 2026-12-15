#!/usr/bin/env bash
# HOW-150: wrap the Swift package's executable into build/HowdahBar.app. No Xcode: `swift
# build`, a bundle laid out by hand around Info.plist, and an ad-hoc signature (Developer ID
# signing and notarisation come later, with an Xcode project).
set -euo pipefail
cd "$(dirname "$0")"

swift build -c release --product HowdahBar
BIN="$(swift build -c release --show-bin-path)/HowdahBar"

APP=build/HowdahBar.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$BIN" "$APP/Contents/MacOS/HowdahBar"
cp Info.plist "$APP/Contents/Info.plist"
codesign --force --sign - "$APP"
echo "built $(pwd)/$APP"
