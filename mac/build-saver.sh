#!/usr/bin/env bash
# HOW-156: wrap the Swift package's HowdahSaver library into build/Howdah.saver, the way
# build-app.sh wraps the app: `swift build`, a bundle laid out by hand around
# Saver-Info.plist, and an ad-hoc signature. No Xcode.
#
#   ./build-saver.sh             build build/Howdah.saver
#   ./build-saver.sh --install   and copy it to ~/Library/Screen Savers/
#
# SwiftPM links a dynamic library, not a bundle-type binary. NSBundle loads either, and the
# screensaver host loads a .saver through NSBundle; the last step here proves that the bundle
# loads and that its principal class is the saver's view.
set -euo pipefail
cd "$(dirname "$0")"

swift build -c release --product HowdahSaver
LIB="$(swift build -c release --show-bin-path)/libHowdahSaver.dylib"

SAVER=build/Howdah.saver
rm -rf "$SAVER"
mkdir -p "$SAVER/Contents/MacOS"
cp "$LIB" "$SAVER/Contents/MacOS/Howdah"
cp Saver-Info.plist "$SAVER/Contents/Info.plist"
codesign --force --sign - "$SAVER"

swift - "$(pwd)/$SAVER" <<'SWIFT'
import Foundation
let path = CommandLine.arguments[1]
guard let bundle = Bundle(path: path), bundle.load(), let principal = bundle.principalClass else {
    FileHandle.standardError.write(Data("build-saver.sh: \(path) does not load\n".utf8))
    exit(1)
}
guard NSStringFromClass(principal) == "HowdahSaverView" else {
    FileHandle.standardError.write(Data("build-saver.sh: the principal class is \(principal)\n".utf8))
    exit(1)
}
SWIFT
echo "built $(pwd)/$SAVER"

if [[ "${1:-}" == "--install" ]]; then
  DEST="$HOME/Library/Screen Savers"
  mkdir -p "$DEST"
  rm -rf "$DEST/Howdah.saver"
  cp -R "$SAVER" "$DEST/Howdah.saver"
  echo "installed $DEST/Howdah.saver"
  echo "Choose it in System Settings > Screen Saver (under Other)."
fi
