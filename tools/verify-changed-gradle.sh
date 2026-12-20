#!/usr/bin/env bash
# Howdah verify command for Gradle repos: runs `test` for each Gradle project that the branch changes.
#
# A changed file belongs to the nearest folder above it with a build.gradle.kts. The changes are the
# commits since the merge base with origin/<base>, plus uncommitted and untracked files. <base> is
# $HOWDAH_VERIFY_BASE, else main. A stacked slice also tests its parents' projects, which is safe.
#
# Runs in the foreground. The full log goes to build/howdah-verify.log; the tail goes to stdout.
set -uo pipefail
base_branch="${HOWDAH_VERIFY_BASE:-main}"
root=$(git rev-parse --show-toplevel) || exit 2
cd "$root"
git fetch -q origin "$base_branch" 2>/dev/null || true
base=$(git merge-base HEAD "origin/$base_branch") || { echo "no merge base with origin/$base_branch"; exit 2; }

files=$( { git diff --name-only "$base"...HEAD; git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u)
projects=()
while IFS= read -r f; do
  [ -z "$f" ] && continue
  d=$(dirname "$f")
  while [ "$d" != "." ] && [ ! -f "$d/build.gradle.kts" ]; do d=$(dirname "$d"); done
  [ "$d" = "." ] && continue
  p=":${d//\//:}"
  [[ " ${projects[*]-} " == *" $p "* ]] || projects+=("$p")
done <<< "$files"

if [ ${#projects[@]} -eq 0 ]; then
  echo "verify: no Gradle project changed since origin/$base_branch; nothing to test"
  exit 0
fi

tasks=()
for p in "${projects[@]}"; do tasks+=("$p:test"); done
mkdir -p build
log=build/howdah-verify.log
echo "verify: ./gradlew ${tasks[*]}"
./gradlew --console=plain "${tasks[@]}" > "$log" 2>&1
code=$?
grep -E "FAILED|tests completed|BUILD (SUCCESSFUL|FAILED)|^e: |What went wrong" "$log" | tail -40
echo "verify: exit $code, full log in $log"
exit $code
