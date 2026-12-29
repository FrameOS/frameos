#!/usr/bin/env python3
"""Hold a build's sdkconfig to the settings asked for.

Kconfig drops a setting it does not know without failing: one ESP-IDF
renamed, one whose dependency went, one it no longer lets anybody set. What
the setting kept out of the image then comes back without a word (ESP-IDF
5.5.7 renamed the choice of Bluetooth's crypto, and TinyCrypt was linked
again). ci_build_image.sh runs this after every build.

    check_sdkconfig.py <build>/sdkconfig <build>/config/kconfig_menus.json \
        sdkconfig.defaults [overlay ...]

The files are read in the order Kconfig reads them, a later one over an
earlier. A setting that says "is not set" (or =n) holds when it is off or
absent, any other when the build has that value. Every one has to be a name
ESP-IDF has (kconfig_menus.json, which it writes for its editors): "is not
set" on a name that is gone turns nothing off.
"""
import json
import re
import sys
from pathlib import Path

LINE = re.compile(r"^(?:CONFIG_(\w+)=(.*)|# CONFIG_(\w+) is not set)$")


def settings(text):
    found = {}
    for line in text.splitlines():
        match = LINE.match(line.strip())
        if match:
            found[match[1] or match[3]] = "n" if match[3] else match[2]
    return found


def names(menus):
    found = set()
    for menu in menus:
        found.add(menu.get("name"))
        found |= names(menu.get("children", []))
    return found


def problems(built, known, asked):
    return [f"CONFIG_{name}: ESP-IDF has no such setting" for name in sorted(asked) if name not in known] + [
        f"CONFIG_{name}: asked for {value}, the build has {built.get(name, 'n')}"
        for name, value in sorted(asked.items())
        if name in known and built.get(name, "n") != value
    ]


def main(argv):
    built = settings(Path(argv[0]).read_text())
    known = names(json.loads(Path(argv[1]).read_text()))
    asked = {}
    for path in argv[2:]:
        asked.update(settings(Path(path).read_text()))
    found = problems(built, known, asked)
    for problem in found:
        print(f"check_sdkconfig: {problem}", file=sys.stderr)
    if found:
        print(
            "check_sdkconfig: ESP-IDF renamed these, or something they need is off: "
            "look them up in its Kconfig and set what does the same now",
            file=sys.stderr,
        )
        return 1
    print(f"check_sdkconfig: {len(asked)} settings as asked")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
