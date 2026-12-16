#!/usr/bin/env bash
# Runs a command, and again after a pause when it fails: four tries, 30, 60
# and 90 seconds apart. For builds that download as they go: Maven Central and
# Gradle's plugin portal turn a busy runner away now and then, and Gradle
# reports that as a plugin that "was not found in any of the following
# sources". It asks again on the next run, so a pause is all it takes. Never
# for tests: one that fails now and then is a bug to find.
#
#   .github/ci/retry.sh ./gradlew :app:assembleRelease
#
# RETRY_PAUSE: the seconds the pauses are multiples of (30).
set -uo pipefail
[ $# -gt 0 ] || { echo "usage: retry.sh <command> [argument...]" >&2; exit 2; }
tries=4
pause="${RETRY_PAUSE:-30}"
for ((try = 1; ; try++)); do
  "$@" && exit 0
  status=$?
  [ "$try" -lt "$tries" ] || break
  echo "::warning::Try $try of $tries failed (exit $status), again in $((try * pause)) s: $*"
  sleep $((try * pause))
done
echo "::error::All $tries tries failed (exit $status): $*"
exit "$status"
