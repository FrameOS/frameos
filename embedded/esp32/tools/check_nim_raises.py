#!/usr/bin/env python3
"""Proc types of the firmware's Nim that do not say what they raise.

The image is built with `--panics:on` (frameos/defect_guard.nim). Nim 2.2
then reads a proc type that has a pragma and no `raises`,

    var hook*: proc(id: string): bool {.nimcall.}

as one that never raises, and writes no error check after a call through it:
an ordinary error of what the hook points at (a ValueError, a CatchableError)
goes unseen, and the caller runs on with it pending. (compiler/ast.nim
`canRaise`: the pragma makes the list of effects, and the exceptions missing
from it count as none.) A type with no pragma at all is taken to raise, and so
is a proc called by its name, whose errors Nim knows from its body.

So every such type in a module the firmware may import says it:
`raises: [Exception]` for one that may, `raises: []` for one that must not.
`cdecl` types are C's to call and are left alone.

    check_nim_raises.py [<frameos dir>]     lists them; exit code 1 for any
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from firmware_modules import modules, without_text


def silent_types(source: str) -> list[tuple[int, int]]:
    """The proc types with a pragma that has no `raises`: the line of each, and
    where its pragma's text ends."""
    text = without_text(source)
    found = []
    for match in re.finditer(r"\b(?:proc|iterator)\s*\(", text):
        depth, at = 1, match.end()
        while at < len(text) and depth:
            depth += {"(": 1, ")": -1}.get(text[at], 0)
            at += 1
        rest = re.match(r"\s*(?::\s*[\w.\[\], ()*]+?(?:\s*\([^)]*\))?)?\s*\{\.(.*?)\.?\}\s*(=)?", text[at:], re.S)
        if rest is None:
            continue
        pragma = rest.group(1)
        # With a body and where a value goes, it is a lambda: Nim knows its errors.
        is_value = rest.group(2) and re.search(r"(=|\(|,|\breturn)\s*$", text[:match.start()])
        if is_value or re.search(r"\braises\b", pragma) or re.search(r"\bcdecl\b", pragma):
            continue
        found.append((text.count("\n", 0, match.start()) + 1, at + rest.end(1)))
    return found


def main() -> int:
    frameos = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[3] / "frameos").resolve()
    found = [
        f"{path.relative_to(frameos)}:{line}: {path.read_text().splitlines()[line - 1].strip()}"
        for path in modules(frameos)
        for line, _ in silent_types(path.read_text())
    ]
    if found:
        print("proc types that do not say what they raise (check_nim_raises.py says why it matters):")
        print("\n".join(found))
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main())
