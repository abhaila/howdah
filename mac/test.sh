#!/usr/bin/env bash
# HOW-150: run the Swift tests. Use this, not a bare `swift test`.
#
# The tests use swift-testing. With Xcode selected, SwiftPM finds it by itself. With only the
# Command Line Tools it does not, although the framework is installed: a bare `swift test`
# then fails with "no such module 'Testing'". The flags have to reach EVERY target (SwiftPM's
# generated runner asks `canImport(Testing)` too), so they are given here and not in
# Package.swift, where a target's flags would build the tests and then run none of them.
#
# Whatever the toolchain, this fails unless tests actually ran.
set -euo pipefail
cd "$(dirname "$0")"

DEV=/Library/Developer/CommandLineTools/Library/Developer
FLAGS=()
if [[ "$(xcode-select -p 2>/dev/null)" != *.app/* && -d "$DEV/Frameworks/Testing.framework" ]]; then
  FLAGS=(-Xswiftc -F -Xswiftc "$DEV/Frameworks"
         -Xlinker -F -Xlinker "$DEV/Frameworks"
         -Xlinker -rpath -Xlinker "$DEV/Frameworks"
         -Xlinker -rpath -Xlinker "$DEV/usr/lib")
fi

OUT="$(mktemp)"
trap 'rm -f "$OUT"' EXIT
swift test ${FLAGS[@]+"${FLAGS[@]}"} "$@" 2>&1 | tee "$OUT"
if ! grep -Eq 'Test run with [1-9][0-9]* tests? .* passed' "$OUT"; then
  echo "test.sh: no swift-testing run passed (see above)" >&2
  exit 1
fi
