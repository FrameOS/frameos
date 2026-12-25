#!/usr/bin/env python3
"""Let a string or a seq go through one call instead of a test written out.

Where a string or a seq of plain values goes out of scope Nim writes

    if (s.p && !(s.p->cap & NIM_STRLIT_FLAG)) {
     dealloc(s.p);
    }

about 3,700 times in the firmware: a load, two tests and a call, 12 to 17
bytes each. The compiler writes it (no Nim source says it), so the source
cannot say it shorter. This pass writes each as

    fosNimFree(s.p);

and `components/frameos_nim/fos_nim_free.c` makes the same two tests once. A
seq whose elements want more than the allocator's alignment is let go with
`alignedDealloc(s.p, NIM_ALIGNOF(T))` and becomes `fosNimFreeAligned`.
Nothing else is touched: a seq whose elements are destroyed first keeps its
block as Nim wrote it, and so does any line that is not these three exactly.

What changes is where the tests run, not what they decide: a nil or a
literal payload now costs a call that returns, where it cost two branches.
The modules compiled at -O2 for their loops (`--keep`, the component's
FRAMEOS_NIM_HOT_MODULES) are left as Nim wrote them.

The owner asked for this pass on 2026-12-25; #1211, a pass of the same kind
over the raise sites, was declined before it (docs/esp32-image-size.md).

Usage: call_nim_frees.py [--keep=<part of a file name>]... <nimcache dir>
(build_nim.sh runs it, after drop_nim_dead_checks.py: to that pass a call
it does not know is one that may raise.)
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

# The payload's address as Nim spells it: a path of fields, derefs and
# indexes with no call in it, so reading it once is reading it three times.
PAYLOAD = r"[A-Za-z_(*][A-Za-z0-9_.*()\[\]>-]*\.p"
FREE = re.compile(
    r"if \((?P<p>" + PAYLOAD + r") && !\((?P=p)->cap & NIM_STRLIT_FLAG\)\) \{\n"
    r"[ \t]*(?:dealloc\((?P=p)\)|alignedDealloc\((?P=p), (?P<align>NIM_ALIGNOF\([A-Za-z0-9_]+\*?\))\));\n"
    r"[ \t]*\}"
)


def rewrite(text: str) -> tuple[str, int]:
    def one(match: re.Match[str]) -> str:
        payload = match.group("p")
        # A call inside the path would run once where it ran three times.
        if re.search(r"[A-Za-z0-9_]\(", payload):
            return match.group(0)
        if match.group("align"):
            return f"fosNimFreeAligned({payload}, {match.group('align')});"
        return f"fosNimFree({payload});"

    return FREE.subn(one, text)


def main() -> int:
    keep = [arg.split("=", 1)[1] for arg in sys.argv[1:] if arg.startswith("--keep=")]
    paths = [arg for arg in sys.argv[1:] if not arg.startswith("--")]
    if len(paths) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    total = files = left = 0
    for path in sorted(Path(paths[0]).glob("*.c")):
        text = path.read_text()
        if any(part in path.name for part in keep):
            left += len(FREE.findall(text))
            continue
        new, count = rewrite(text)
        still = new.count("->cap & NIM_STRLIT_FLAG)) {\n dealloc(") + new.count("->cap & NIM_STRLIT_FLAG)) {\n alignedDealloc(")
        left += still
        if count:
            path.write_text(new)
            total += count
            files += 1
    if total == 0:
        # Nim writes the block another way now: say so, do not pass in silence.
        print("call_nim_frees: no string or seq free found as Nim 2.2 writes it", file=sys.stderr)
        return 1
    print(f"call_nim_frees: {total} frees are calls in {files} files, {left} left as written")
    return 0


if __name__ == "__main__":
    sys.exit(main())
