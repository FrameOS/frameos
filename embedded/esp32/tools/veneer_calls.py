#!/usr/bin/env python3
"""Send the Nim runtime's and QuickJS's calls to ROM and IRAM through veneers.

An Xtensa call is emitted as an L32R of the target's address and a CALLX8
(-mlongcalls), six bytes, and the linker makes it a three-byte CALL8 when the
target is within 512 KB. The C library, the soft-float helpers and the heap
are in ROM and IRAM, 32 MB from the flash that the Nim runtime and QuickJS
run in, so every call to them stays long: about 4,000 calls (2026-12-02).
components/frameos_nim/fos_veneer_island.h has three islands of veneers,
`l32r a9, <target>; jx a9` in flash, under the names `fos_va_<target>`,
`fos_vb_<target>` and `fos_vc_<target>`.

This runs before the link (a PRE_LINK step of the project's CMakeLists.txt)
and does two things:

- It places the islands in the link order: it estimates where each object of
  FrameOS's own archives will stand from the linker script link_order.py
  wrote (link_order.ld, the order) and the size of the objects' code, and
  puts island a 320 KB in from the start of that code, b 640 KB past a and
  c 640 KB past b, so that between them they cover the 1.7 MB of it.
- It renames, in each object of the archives it is given, the calls to an
  island's target to that of the island nearest the object, when the island
  is within reach of it: `objcopy --redefine-sym memcpy=fos_va_memcpy`.

An object is left alone when any of its sections is IRAM code (a veneer is
flash: code that runs with the cache off must not call one) or its name
contains a `--keep` string (the -O2 modules, whose loops are the frame rate).
A name is renamed in an object only when every use of it there is a call:
the long-call macro's L32R, which carries an ASM_EXPAND naming the target, or
a CALL8 (fold_identical_code.py reads that the same way). An address taken
stays the function's own. An estimate that is off costs bytes, never
correctness: a call out of reach of its island stays the L32R + CALLX8 it
was, to the veneer. Running it again renames nothing (the calls are renamed
already) and puts the islands where they belong in a freshly written order.

    veneer_calls.py --objcopy OBJCOPY --ar AR --order-ld link_order.ld
                    --targets fos_veneer_island.h --island-archive libframeos_nim.a
                    [--keep SUBSTR ...] [--rename ARCHIVE ...] ARCHIVE...
"""

from __future__ import annotations

import argparse
import fnmatch
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fold_identical_code as fold  # noqa: E402

SHF_ALLOC = 0x2
# CALL8 reaches 512 KB either way, but the linker decides which calls to
# shrink before the shrinking moves the code closer together, and where an
# object will stand is an estimate: an island serves the objects within
# 440 KB of it, and the islands stand 640 KB apart, so that an object between
# two is within 320 KB of one of them.
REACH = 440 * 1024
SPACING = 640 * 1024
# What of an object's code is left after --gc-sections and the linker's
# relaxation of its calls: 0.78 for both the Nim archive and QuickJS
# (2026-12-02). Only the islands' places and which island an object calls
# depend on it.
KEPT = 0.78
ISLANDS = ("a", "b", "c")
ISLAND_MEMBER = "fos_veneer_island_{}.c.obj"
SECTION_PATTERNS = "(.literal .literal.* .text .text.*)"
LINE = re.compile(r"^\s*\*(lib[^:]+\.a):(\S+?)\(")


class Stub:
    """What fold.taken_addresses needs of a name the object does not define."""

    class _Section:
        index = -1

    obj = None
    section = _Section()

    def __init__(self, name: str) -> None:
        self.name = name


def read_targets(header: Path) -> list[str]:
    text = header.read_text()
    start = text.index("#define FOS_VENEER_ISLAND_TARGETS(X)")
    end = text.index("\n\n", start)
    return re.findall(r"\bX\((\w+)\)", text[start:end])


def code_bytes(obj: fold.Object) -> int:
    return sum(s.size for s in obj.sections if s.flags & SHF_ALLOC and s.name.startswith((".text", ".literal")))


def has_iram(obj: fold.Object) -> bool:
    return any(s.name.startswith((".iram", ".iram0", ".iram1")) and s.size for s in obj.sections)


def place(order_lines: list[str], sizes: dict[tuple[str, str], int]) -> tuple[list[str], dict, dict]:
    """The order with the islands in it, where each object's middle is
    estimated to stand, and where each island is."""
    lines = [line for line in order_lines if "fos_veneer_island_" not in line]
    by_archive: dict[str, list[str]] = {}
    for archive, member in sizes:
        by_archive.setdefault(archive, []).append(member)
    placed: set[tuple[str, str]] = set()
    starts: list[tuple[int, int]] = []  # (line index, estimated start of that line's objects)
    middle: dict[tuple[str, str], int] = {}
    at = 0
    for index, line in enumerate(lines):
        starts.append((index, at))
        match = LINE.match(line)
        if not match:
            continue
        archive, pattern = match.group(1), match.group(2)
        for member in by_archive.get(archive, []):
            key = (archive, member)
            if key in placed or not fnmatch.fnmatchcase(member, pattern):
                continue
            placed.add(key)
            size = int(sizes[key] * KEPT)
            middle[key] = at + size // 2
            at += size
    total = at
    islands: dict[str, int] = {}
    wanted = {name: SPACING // 2 + i * SPACING for i, name in enumerate(ISLANDS)}
    out = list(lines)
    # Insert from the last so the indices found stay right.
    for name in reversed(ISLANDS):
        goal = wanted[name]
        if goal - SPACING // 2 >= total:
            continue  # no code that far: this island would serve nothing
        index, start = next(((i, s) for i, s in starts if s >= goal), starts[-1])
        if start < goal:
            # The code ends before the goal: the island goes after it.
            index, start = len(lines) - 1, total
        islands[name] = start
        out.insert(index, f"  *libframeos_nim.a:{ISLAND_MEMBER.format(name)}{SECTION_PATTERNS}\n")
    return out, middle, islands


def calls_only(obj: fold.Object, names: set[str]) -> set[str]:
    """Those of `names` that the object only calls."""
    candidates = {name: Stub(name) for name in names}
    return names - fold.taken_addresses([obj], candidates)


def run(args: argparse.Namespace) -> int:
    targets = read_targets(args.targets)
    archives = {Path(a).name: Path(a) for a in args.archives}
    members: dict[str, list[tuple[str, bytes]]] = {}
    sizes: dict[tuple[str, str], int] = {}
    objects: dict[tuple[str, str], fold.Object] = {}
    for name, path in archives.items():
        members[name] = fold.read_archive(path.read_bytes())
        for member, data in members[name]:
            if not member.endswith(".obj"):
                continue
            obj = fold.Object(member, data)
            objects[(name, member)] = obj
            sizes[(name, member)] = code_bytes(obj)

    order_lines = args.order_ld.read_text().splitlines(keepends=True)
    if not any(LINE.match(line) for line in order_lines):
        print("veneer_calls: no link order, nothing done")
        return 0
    new_order, middle, islands = place(order_lines, sizes)
    island_archive = Path(args.island_archive).name
    if island_archive not in archives or any(
        ISLAND_MEMBER.format(n) not in dict(members[island_archive]) for n in ISLANDS
    ):
        print("veneer_calls: no islands in the archive, nothing done")
        return 0
    if new_order != order_lines:
        args.order_ld.write_text("".join(new_order))

    renamed_calls = 0
    renamed_objects = 0
    for name in args.rename:
        archive = archives[Path(name).name]
        aname = archive.name
        if len({m for m, _ in members[aname]}) != len(members[aname]):
            print(f"veneer_calls: {aname} holds two members of one name, left alone")
            continue
        changes: dict[str, dict[str, str]] = {}
        for member, _data in members[aname]:
            key = (aname, member)
            obj = objects.get(key)
            if obj is None or member.startswith("fos_veneer_island_") or key not in middle:
                continue
            if any(k in member for k in args.keep) or has_iram(obj):
                continue
            here = middle[key]
            island, distance = min(((n, abs(here - at)) for n, at in islands.items()), key=lambda t: t[1])
            if distance > REACH:
                continue
            wanted = {
                s.name
                for s in obj.symbols
                if s.shndx == fold.SHN_UNDEF and s.bind != fold.STB_LOCAL and s.name in targets
            }
            if not wanted:
                continue
            renames = calls_only(obj, wanted)
            if not renames:
                continue
            changes[member] = {old: f"fos_v{island}_{old}" for old in sorted(renames)}
            renamed_calls += sum(
                1
                for entries in obj.relocs.values()
                for _off, typ, symidx, _add in entries
                if typ == fold.R_XTENSA_ASM_EXPAND and obj.symbols[symidx].name in renames
            )
        if not changes:
            continue
        data_of = dict(members[aname])
        built = archive.stat()
        with tempfile.TemporaryDirectory(prefix="veneer_calls_") as tmp:
            work = Path(tmp)
            for index, (member, renames) in enumerate(changes.items()):
                target = work / member
                target.write_bytes(data_of[member])
                syms = work / f"syms{index}.txt"
                syms.write_text("".join(f"{old} {new}\n" for old, new in renames.items()))
                subprocess.run([args.objcopy, f"--redefine-syms={syms}", str(target)], check=True)
            changed = list(changes)
            for start in range(0, len(changed), 200):
                subprocess.run(
                    [args.ar, "r", str(archive.resolve()), *changed[start : start + 200]], check=True, cwd=work
                )
        # The archive keeps the time it was built at. ldgen's sections.ld is
        # made from these archives before the link and a rename moves no
        # section, but a newer archive makes it stale to ninja: the next
        # build, the CI's `idf.py qemu` included, linked the image again
        # (~50 s, inside the QEMU smoke's 60 s; main's CI, 2026-12-02).
        os.utime(archive, ns=(built.st_atime_ns, built.st_mtime_ns))
        renamed_objects += len(changes)
    where = ", ".join(f"{n} at ~{at // 1024} KB" for n, at in sorted(islands.items()))
    print(f"veneer_calls: {renamed_calls} calls in {renamed_objects} objects through the islands ({where})")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--objcopy", required=True)
    parser.add_argument("--ar", required=True)
    parser.add_argument("--order-ld", type=Path, required=True)
    parser.add_argument("--targets", type=Path, required=True)
    parser.add_argument("--island-archive", required=True)
    parser.add_argument("--keep", action="append", default=[])
    parser.add_argument("--rename", action="append", default=[], help="an archive whose calls to rename")
    parser.add_argument("archives", nargs="+", help="FrameOS's own archives, in any order")
    return run(parser.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
