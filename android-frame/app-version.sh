# shellcheck shell=bash disable=SC2034
# The app's version, sourced by build.sh and build-bundle.sh. versionName is
# FrameOS's (versions.json) without a build's "+sha": yyyy.mm.n. versionCode is
# yyyy*100000 + mm*1000 + n, so every release installs over the one before, and
# Google Play, which refuses a code it has seen, takes each release once.
# FRAMEOS_VERSION overrides the name (the release job passes its version).
VERSION_NAME="${FRAMEOS_VERSION:-$(python3 -c 'import json; print(json.load(open("../versions.json"))["frameos"].split("+")[0])')}"
VERSION_CODE=$(python3 -c '
import re, sys
m = re.fullmatch(r"(\d{4})\.(\d{1,2})\.(\d{1,3})", sys.argv[1])
if not m:
    sys.exit("version " + sys.argv[1] + " is not yyyy.mm.n")
y, mo, n = map(int, m.groups())
print(y * 100000 + mo * 1000 + n)
' "$VERSION_NAME")
