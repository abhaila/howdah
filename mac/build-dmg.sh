#!/usr/bin/env bash
# HOW-162: put build/HowdahBar.app (from build-app.sh) into a DMG beside an /Applications link,
# the usual drag-to-install window.
#   ./build-dmg.sh [--out <dir>]    writes <dir>/HowdahBar-<version>.dmg (default build/)
# The version is the app's own CFBundleShortVersionString, so the DMG's name cannot disagree
# with what it carries. Unsigned beyond the app's ad-hoc signature (HOW-158).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

OUT="$HERE/build"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    *) echo "build-dmg.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done

# a relative --out is the caller's
if [[ "$OUT" != /* ]]; then OUT="$PWD/$OUT"; fi
APP="$HERE/build/HowdahBar.app"
[[ -d "$APP" ]] || { echo "build-dmg.sh: $APP is missing; run ./build-app.sh first" >&2; exit 2; }
VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
ditto "$APP" "$STAGE/HowdahBar.app"
ln -s /Applications "$STAGE/Applications"

mkdir -p "$OUT"
DMG="$OUT/HowdahBar-$VERSION.dmg"
rm -f "$DMG"
hdiutil create -volname "HowdahBar $VERSION" -srcfolder "$STAGE" -fs HFS+ -format UDZO -ov "$DMG" >/dev/null
echo "built $(cd "$OUT" && pwd)/HowdahBar-$VERSION.dmg"
