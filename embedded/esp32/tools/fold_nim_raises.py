#!/usr/bin/env python3
"""Make Nim's `new(T)` and `raise newException(...)` one call each.

Under ORC every `new(T)` of an object with a type header is written as two
statements, and every `raise newException(E, msg)` as up to six:

    T6_ = (tyObject_ValueError__x*) nimNewObj(sizeof(tyObject_ValueError__x),
                                              NIM_ALIGNOF(tyObject_ValueError__x));
    (*T6_).Sup.Sup.Sup.m_type = (&NTIv2__x_);
    (*T6_).Sup.Sup.name = "ValueError";
    (*T6_).Sup.Sup.message = TM__y_4;
    (*T6_).Sup.Sup.parent = ((Exception*) NIM_NIL);
    raiseExceptionEx((Exception*)T6_, "ValueError", "proc", "file.nim", 88);

About 800 such allocations and 740 raises in the firmware. This rewrites
them, with the same effect at run time:

- `nimNewObj(sizeof(T), NIM_ALIGNOF(T))` followed by the store of `T`'s type
  header becomes `fosNewOf(&NTIv2__x_)`, which reads the size and alignment
  from the header. Only where the header's initializer says
  `.size = sizeof(T), .align = (NI16) NIM_ALIGNOF(T)` (checked across the
  nimcache).
- In a raise of an object just made, the store of `name` goes when it is the
  name `raiseExceptionEx` is handed (it sets `name` itself when it is nil)
  and the store of a nil `parent` goes (`nimNewObj` hands back zeroed
  memory). Only when nothing between the allocation and the raise assigns
  the variable or reads the field again, and no label in between is the
  target of a jump from outside that stretch.
- What is then left of a raise with a literal message (the allocation, the
  message, the raise, on three lines in a row) becomes
  `fosRaiseLit(&NTIv2__x_, &TM__y_4, "ValueError", "proc", "file.nim", 88)`.

The exception, its message, its name and its stack trace entry are what
they were. The two helpers are defined once, in the C file that defines
`nimNewObj`. Run after fold_nim_strings.py (a literal's header may be its
shared `fosStrV_`). About 13.6 KB of the S3 image (2026-12-02).

Usage: fold_nim_raises.py <nimcache dir>   (build_nim.sh runs it)
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

NIMNEWOBJ_PROTO = "N_LIB_PRIVATE N_NIMCALL(void*, nimNewObj)(NI size_p0, NI alignment_p1);"
NIMNEWOBJ_DEF = "N_LIB_PRIVATE N_NIMCALL(void*, nimNewObj)(NI size_p0, NI alignment_p1) {"
RAISE_PROTO = (
    "N_LIB_PRIVATE N_NIMCALL(void, raiseExceptionEx)(Exception* e_p0, NCSTRING ename_p1, "
    "NCSTRING procname_p2, NCSTRING filename_p3, NI line_p4);"
)
NEW_OF_PROTO = "N_LIB_PRIVATE N_NIMCALL(void*, fosNewOf)(struct TNimTypeV2* t);"
RAISE_LIT_PROTO = (
    "N_LIB_PRIVATE N_NIMCALL(void*, fosRaiseLit)(struct TNimTypeV2* t, const struct NimStringV2* msg, "
    "NCSTRING ename, NCSTRING procname, NCSTRING filename, NI line);"
)
HELPERS = """
/* fold_nim_raises.py: `new(T)` and a raise with a literal message, one call each. */
N_LIB_PRIVATE N_NIMCALL(void*, fosNewOf)(struct TNimTypeV2* t) {
\tRootObj* r = (RootObj*) nimNewObj(t->size, t->align);
\tr->m_type = t;
\treturn r;
}
N_LIB_PRIVATE N_NIMCALL(void*, fosRaiseLit)(struct TNimTypeV2* t, const struct NimStringV2* msg, NCSTRING ename, NCSTRING procname, NCSTRING filename, NI line) {
\tException* e = (Exception*) fosNewOf(t);
\te->message = *msg;
\traiseExceptionEx(e, ename, procname, filename, line);
\treturn e;
}
"""

TYPE_HEADER = re.compile(
    r"^(?:N_LIB_PRIVATE )?TNimTypeV2 (NTIv2__\w+_) = \{[^\n]*?"
    r"\.size = sizeof\((\w+)\), \.align = \(NI16\) NIM_ALIGNOF\(\2\),",
    re.M,
)
ALLOC = re.compile(r"^(\s*)(\w+) = \((\w+)\*\) nimNewObj\(sizeof\(\3\), NIM_ALIGNOF\(\3\)\);$")
NEW_OF = re.compile(r"^(\s*)(\w+) = \((\w+)\*\) fosNewOf\(&(NTIv2__\w+_)\);$")
CSTR = r'"(?:[^"\\\n]|\\.)*"'
RAISE_ARGS = re.compile(r"^\s*raiseExceptionEx\(\(Exception\*\)(\w+), (" + CSTR + r"), (" + CSTR + r"), (" + CSTR + r"), (-?\d+)\);$")
LABEL = re.compile(r"^\s*(\w+): ;")
LITERAL = re.compile(r'"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\'')
FUNCTION_START = re.compile(r"^[A-Za-z_][^;]*\)\s*\{$")
# How far a raise may stand from its allocation (the longest message built
# in between is ~40 lines).
WINDOW = 120


def type_headers(sources: dict[Path, str]) -> dict[str, str]:
    """NTIv2 name -> the C type its initializer gives the size and alignment of."""
    headers: dict[str, str] = {}
    for source in sources.values():
        for name, ctype in TYPE_HEADER.findall(source):
            headers[name] = ctype
    return headers


def function_spans(lines: list[str]) -> list[tuple[int, int]]:
    """(first, last) line of each function, by its braces (Nim writes some of
    a body's closing braces at column 0)."""
    spans = []
    start = None
    depth = 0
    for index, line in enumerate(lines):
        if start is None:
            if FUNCTION_START.match(line):
                start, depth = index, 0
            else:
                continue
        code = LITERAL.sub("", line)
        depth += code.count("{") - code.count("}")
        if depth == 0:
            spans.append((start, index))
            start = None
    return spans


def enclosing(spans: list[tuple[int, int]], index: int) -> tuple[int, int] | None:
    for start, end in spans:
        if start < index < end:
            return start, end
    return None


def jumps_in_from_outside(lines: list[str], function: tuple[int, int], lo: int, hi: int) -> bool:
    """Whether a label strictly between lo and hi is jumped to from outside (lo, hi)."""
    for index in range(lo + 1, hi):
        label = LABEL.match(lines[index])
        if not label:
            continue
        goto = re.compile(r"\bgoto " + re.escape(label.group(1)) + r";")
        for other in range(function[0], function[1] + 1):
            if not (lo < other < hi) and goto.search(lines[other]):
                return True
    return False


def is_string_constant(source: str, name: str) -> bool:
    """Whether `name` is a NimStringV2 constant of this file, directly or as
    fold_nim_strings.py's `#define` of a shared one."""
    shared = re.search(r"^#define " + re.escape(name) + r" (fosStrV_\w+)$", source, re.M)
    if shared:
        name = shared.group(1)
    return re.search(r"^(?:static |extern )?const NimStringV2 " + re.escape(name) + r"\b", source, re.M) is not None


def fold_file(source: str, headers: dict[str, str]) -> tuple[str, dict[str, int]]:
    counts = {"new": 0, "name": 0, "parent": 0, "raise": 0}
    lines = source.split("\n")
    spans = function_spans(lines)
    drop: set[int] = set()
    replace: dict[int, str] = {}

    for index, line in enumerate(lines):
        alloc = ALLOC.match(line)
        if not alloc:
            continue
        indent, var, ctype = alloc.groups()
        field = r"^\s*\(\*" + re.escape(var) + r"\)(?:\.Sup)*\."
        type_store = re.match(field + r"m_type = \(&(NTIv2__\w+_)\);$", lines[index + 1])
        if type_store and headers.get(type_store.group(1)) == ctype:
            replace[index] = f"{indent}{var} = ({ctype}*) fosNewOf(&{type_store.group(1)});"
            drop.add(index + 1)
            counts["new"] += 1

        # The raise of this object, if it follows before anything else
        # becomes of the variable.
        end = None
        for other in range(index + 1, min(len(lines), index + WINDOW)):
            raised = RAISE_ARGS.match(lines[other])
            if raised and raised.group(1) == var:
                end = other
                break
            if re.search(r"\b" + re.escape(var) + r" = ", lines[other]) or lines[other] == "}":
                break
        if end is None:
            continue
        function = enclosing(spans, index)
        if function is None or jumps_in_from_outside(lines, function, index, end):
            continue
        ename = RAISE_ARGS.match(lines[end]).group(2)
        between = range(index + 1, end)
        for name, value, key in (("name", re.escape(ename), "name"), ("parent", r"\(\(Exception\*\) NIM_NIL\)", "parent")):
            uses = [k for k in between if re.search(r"\(\*" + re.escape(var) + r"\)(?:\.Sup)*\." + name + r"\b", lines[k])]
            if len(uses) == 1 and re.match(field + name + " = " + value + ";$", lines[uses[0]]):
                drop.add(uses[0])
                counts[key] += 1

    kept = [(index, replace.get(index, line)) for index, line in enumerate(lines) if index not in drop]
    out: list[str] = []
    position = 0
    while position < len(kept):
        line = kept[position][1]
        new_of = NEW_OF.match(line)
        if new_of and position + 2 < len(kept):
            indent, var, ctype, header = new_of.groups()
            message = re.match(
                r"^\s*\(\*" + re.escape(var) + r"\)(?:\.Sup)*\.message = ((?:TM__|fosStrV_)\w+);$",
                kept[position + 1][1],
            )
            raised = RAISE_ARGS.match(kept[position + 2][1])
            if (
                message
                and raised
                and raised.group(1) == var
                and is_string_constant(source, message.group(1))
            ):
                args = ", ".join(raised.groups()[1:])
                out.append(f"{indent}{var} = ({ctype}*) fosRaiseLit(&{header}, &{message.group(1)}, {args});")
                counts["raise"] += 1
                position += 3
                continue
        out.append(line)
        position += 1

    text = "\n".join(out)
    if counts["new"] or counts["raise"]:
        if NIMNEWOBJ_PROTO not in text:
            raise SystemExit("fold_nim_raises: a file calls nimNewObj without its prototype")
        protos = NEW_OF_PROTO + ("\n" + RAISE_LIT_PROTO if counts["raise"] else "")
        text = text.replace(NIMNEWOBJ_PROTO, NIMNEWOBJ_PROTO + "\n" + protos, 1)
    return text, counts


def fold(nimcache: Path) -> dict[str, int]:
    files = sorted(nimcache.glob("*.c"))
    sources = {path: path.read_text(errors="surrogateescape") for path in files}
    if any("fold_nim_raises.py:" in source for source in sources.values()):
        raise SystemExit("fold_nim_raises: this nimcache was folded already")
    headers = type_headers(sources)
    home = [path for path, source in sources.items() if NIMNEWOBJ_DEF in source]
    if len(home) != 1 or RAISE_PROTO not in sources[home[0]]:
        raise SystemExit("fold_nim_raises: no single C file defines nimNewObj and declares raiseExceptionEx")
    totals = {"new": 0, "name": 0, "parent": 0, "raise": 0}
    for path, source in sources.items():
        text, counts = fold_file(source, headers)
        if path == home[0]:
            text = text.rstrip("\n") + "\n" + HELPERS
        for key, value in counts.items():
            totals[key] += value
        if text != source:
            path.write_text(text, errors="surrogateescape")
    return totals


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: fold_nim_raises.py <nimcache dir>")
    totals = fold(Path(sys.argv[1]))
    print(
        f"fold_nim_raises: {totals['new']} new(T) as fosNewOf, {totals['raise']} raises as fosRaiseLit, "
        f"{totals['name']} name and {totals['parent']} parent stores dropped"
    )


if __name__ == "__main__":
    main()
