#!/usr/bin/env python3
"""Send the calls of FrameOS's own code to ROM and IRAM through veneers.

An Xtensa call is emitted as an L32R of the target's address and a CALLX8
(-mlongcalls), six bytes, and the linker makes it a three-byte CALL8 when the
target is within 512 KB. The C library, the soft-float helpers and the heap
are in ROM and IRAM, 32 MB from the flash that the Nim runtime and QuickJS
run in, so every call to them stays long: about 4,000 calls (2026-12-02).
components/frameos_nim/fos_veneer_island.h has three islands of veneers,
`l32r a9, <target>; jx a9` in flash, under the names `fos_va_<target>`,
`fos_vb_<target>` and `fos_vc_<target>`.

This runs before the link (a PRE_LINK step of the project's CMakeLists.txt)
and does two things for FrameOS's own archives, and the same for ESP-IDF's:

- It places the islands in the link order: it estimates where each object of
  FrameOS's own archives will stand from the linker script link_order.py
  wrote (link_order.ld, the order) and the size of the objects' code, and
  puts island a 320 KB in from the start of that code, b 640 KB past a and
  c 640 KB past b, so that between them they cover the 1.7 MB of it.
- It renames, in each object of the archives it is given, the calls to an
  island's target to that of the island nearest the object, when the island
  is within reach of it: `objcopy --redefine-sym memcpy=fos_va_memcpy`.

The archives are the Nim runtime's and QuickJS's, and since 2026-12-26 the
shell's, the display component's and monocypher's: main/fos_veneers.h
renames what their source calls by name, and this the calls the compiler
writes by itself (memset, __divdi3, the soft-float helpers), 1,150 of them.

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

ESP-IDF's archives (`--idf`) and the toolchain's libm (`--idf-copy`, renamed
in a copy the link finds before the toolchain's own) call ROM and IRAM about
5,700 times more (2026-12-17). They get island d, with targets of its own
(FOS_VENEER_IDF_TARGETS), and the link order gets their objects after
FrameOS's own, the island in the middle of them, so that one island reaches
all of it. An object is left where the linker puts it and its calls as they
are when it has IRAM code (`.iram1`) or when sections.ld (`--sections-ld`)
sends any code of it anywhere but flash, wholly or one function of it: that
is how ESP-IDF moves code into IRAM, and it is the linker script ESP-IDF
generated for this very build.

link_order.txt may name some of those objects itself (libm's `roundf`, cJSON,
the GPIO driver: what FrameOS's code calls from everywhere stands among it,
tools/link_order.py NEAR_ARCHIVES). Such an object is no part of the block
after FrameOS's own: it is counted where the order puts it and calls through
the nearest of islands a to c, like the objects around it.

    veneer_calls.py --objcopy OBJCOPY --ar AR --order-ld link_order.ld
                    --targets fos_veneer_island.h --island-archive libframeos_nim.a
                    [--keep SUBSTR ...] [--rename ARCHIVE ...]
                    [--sections-ld sections.ld --idf ARCHIVE ... --idf-copy SRC=DST ...] ARCHIVE...
"""

from __future__ import annotations

import argparse
import fnmatch
import os
import re
import shutil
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
# The same of ESP-IDF's objects that have no IRAM code: 0.57 (2026-12-17),
# --gc-sections drops more of a library written for every board.
IDF_KEPT = 0.57
ISLANDS = ("a", "b", "c")
IDF_ISLAND = "d"
IDF_TARGETS = "#define FOS_VENEER_IDF_TARGETS(X)"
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


def read_targets(header: Path, macro: str = "#define FOS_VENEER_ISLAND_TARGETS(X)") -> list[str]:
    text = header.read_text()
    start = text.index(macro)
    end = text.index("\n\n", start)
    return re.findall(r"\bX\((\w+)\)", text[start:end])


def code_bytes(obj: fold.Object) -> int:
    return sum(s.size for s in obj.sections if s.flags & SHF_ALLOC and s.name.startswith((".text", ".literal")))


def has_iram(obj: fold.Object) -> bool:
    return any(s.name.startswith((".iram", ".iram0", ".iram1")) and s.size for s in obj.sections)


# Input sections that hold no code: a pattern of only these in an output
# section that is not flash moves no code of the object out of flash.
DATA_SECTIONS = (".rodata", ".srodata", ".data", ".sdata", ".bss", ".sbss", "COMMON", ".dram", ".ext_ram", ".noinit")
SCRIPT_SECTION = re.compile(r"^  (\.[\w.]+)\s*(?:\([A-Z]+\))?\s*:")
SCRIPT_PATTERN = re.compile(r"\*(lib[^:\s()]+\.a):([^\s()]*)\(([^)]*)\)")


def not_in_flash(sections_ld: Path) -> list[tuple[str, str]]:
    """(archive, member pattern) of every object sections.ld puts any code of
    anywhere but flash; `*` for a whole archive."""
    found: list[tuple[str, str]] = []
    section = None
    for line in sections_ld.read_text().splitlines():
        head = SCRIPT_SECTION.match(line)
        if head:
            section = head.group(1)
            continue
        if section is None or section.startswith((".flash", ".debug", ".xt", ".comment", ".note")):
            continue
        for archive, member, wanted in SCRIPT_PATTERN.findall(line):
            names = [n for n in re.sub(r"EXCLUDE_FILE\([^)]*\)", " ", wanted).split() if n]
            if names and all(n.startswith(DATA_SECTIONS) for n in names):
                continue
            found.append((archive, member or "*"))
    return found


def elsewhere(archive: str, member: str, patterns: list[tuple[str, str]]) -> bool:
    return any(a == archive and fnmatch.fnmatchcase(member, m) for a, m in patterns)


def place_idf(order_lines: list[str], sizes: dict[tuple[str, str], int], own_end: int) -> tuple[list[str], dict, int]:
    """The order with ESP-IDF's objects after FrameOS's, island d in the
    middle of them; where each is estimated to stand, and where d is."""
    lines = [line for line in order_lines if ISLAND_MEMBER.format(IDF_ISLAND) not in line and not line.startswith("  /*idf*/")]
    end = max(i for i, line in enumerate(lines) if line.strip() == "}")
    total = sum(int(size * IDF_KEPT) for size in sizes.values())
    middle: dict[tuple[str, str], int] = {}
    new: list[str] = []
    at = own_end
    island = None
    for (archive, member), size in sizes.items():
        if island is None and at - own_end >= total // 2:
            island = at
            new.append(f"  *libframeos_nim.a:{ISLAND_MEMBER.format(IDF_ISLAND)}{SECTION_PATTERNS}\n")
        kept = int(size * IDF_KEPT)
        middle[(archive, member)] = at + kept // 2
        at += kept
        new.append(f"  /*idf*/ *{archive}:{member.replace('@', '?')}{SECTION_PATTERNS}\n")
    if island is None:
        island = at
        new.append(f"  *libframeos_nim.a:{ISLAND_MEMBER.format(IDF_ISLAND)}{SECTION_PATTERNS}\n")
    return lines[:end] + new + lines[end:], middle, island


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
    own_lines = [line for line in order_lines if not idf_line(line)]
    island_archive = Path(args.island_archive).name
    if island_archive not in archives or any(
        ISLAND_MEMBER.format(n) not in dict(members[island_archive]) for n in ISLANDS
    ):
        print("veneer_calls: no islands in the archive, nothing done")
        return 0
    idf = None
    if (args.idf or args.idf_copy) and ISLAND_MEMBER.format(IDF_ISLAND) in dict(members[island_archive]):
        idf = idf_objects(args)
    # ESP-IDF's objects the order names itself stand among FrameOS's own.
    near: dict[tuple[str, str], int] = {}
    if idf:
        named = [match.groups() for match in map(LINE.match, own_lines) if match]
        for (path, member), obj in idf[0].items():
            name = Path(path).name
            if any(archive == name and fnmatch.fnmatchcase(member, pattern) for archive, pattern in named):
                # (place() takes KEPT of every size: these keep what ESP-IDF's do.)
                near[(name, member)] = int(code_bytes(obj) * IDF_KEPT / KEPT)
    new_order, middle, islands = place(own_lines, {**sizes, **near})
    if idf:
        own_end = sum(int(size * KEPT) for key, size in {**sizes, **near}.items() if key in middle)
        new_order, idf_middle, idf_island = place_idf(
            new_order,
            {(Path(p).name, m): code_bytes(o) for (p, m), o in idf[0].items() if (Path(p).name, m) not in near},
            own_end,
        )
    # Written once, and only when it changed: the link depends on the file.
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
    if idf:
        idf_rename(args, idf, idf_middle, idf_island, {key: middle[key] for key in near if key in middle}, islands, set(targets))
    return 0


def idf_line(line: str) -> bool:
    return line.startswith("  /*idf*/") or ISLAND_MEMBER.format(IDF_ISLAND) in line


def idf_objects(args: argparse.Namespace):
    """ESP-IDF's objects that may call through island d, by (archive path,
    member), and every archive's members; None without a sections.ld."""
    if not args.sections_ld or not args.sections_ld.exists():
        print("veneer_calls: no sections.ld, ESP-IDF's calls left as they are")
        return None
    patterns = not_in_flash(args.sections_ld)
    paths: list[Path] = []
    # What sections.ld names a copy by: the library it is a copy of.
    script_name: dict[str, str] = {}
    for pair in args.idf_copy:
        source, _, target = pair.partition("=")
        source_path, target_path = Path(source), Path(target)
        if not target_path.exists() or source_path.stat().st_mtime_ns > target_path.stat().st_mtime_ns:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source_path, target_path)
        paths.append(target_path)
        script_name[str(target_path)] = source_path.name
    paths = [Path(a) for a in args.idf] + paths
    clean: dict[tuple[str, str], fold.Object] = {}
    data: dict[str, dict[str, bytes]] = {}
    for path in paths:
        name = script_name.get(str(path), path.name)
        members = fold.read_archive(path.read_bytes())
        if len({m for m, _ in members}) != len(members):
            continue  # two members of one name: neither the order nor ar can tell them apart
        data[str(path)] = dict(members)
        for member, blob in members:
            if not member.endswith((".obj", ".o")) or elsewhere(name, member, patterns):
                continue
            try:
                obj = fold.Object(member, blob)
            except Exception:  # not an ELF object of ours (an LTO plugin's, a stray file)
                continue
            if has_iram(obj) or not code_bytes(obj):
                continue
            clean[(str(path), member)] = obj
    return clean, data


def idf_rename(
    args: argparse.Namespace,
    idf,
    middle: dict,
    island: int,
    near: dict[tuple[str, str], int] | None = None,
    islands: dict[str, int] | None = None,
    own_targets: set[str] | None = None,
) -> None:
    """ESP-IDF's calls to ROM and IRAM renamed to island d's veneers, and
    those of an object the order puts among FrameOS's own (`near`: where it
    stands) to the nearest of the islands there, which have `own_targets`."""
    clean, data = idf
    idf_targets = set(read_targets(args.targets, IDF_TARGETS))
    renamed_calls = 0
    near_calls = 0
    by_archive: dict[str, dict[str, dict[str, str]]] = {}
    for (path, member), obj in clean.items():
        key = (Path(path).name, member)
        if near is not None and key in near:
            name, distance = min(((n, abs(near[key] - at)) for n, at in (islands or {}).items()), key=lambda t: t[1], default=("", REACH + 1))
            targets = own_targets or set()
        elif key in middle:
            name, distance, targets = IDF_ISLAND, abs(middle[key] - island), idf_targets
        else:
            continue
        if distance > REACH:
            continue
        wanted = {s.name for s in obj.symbols if s.shndx == fold.SHN_UNDEF and s.bind != fold.STB_LOCAL and s.name in targets}
        renames = calls_only(obj, wanted) if wanted else set()
        if not renames:
            continue
        by_archive.setdefault(path, {})[member] = {old: f"fos_v{name}_{old}" for old in sorted(renames)}
        calls = sum(
            1
            for entries in obj.relocs.values()
            for _off, typ, symidx, _add in entries
            if typ == fold.R_XTENSA_ASM_EXPAND and obj.symbols[symidx].name in renames
        )
        renamed_calls += calls
        if name != IDF_ISLAND:
            near_calls += calls
    for path, changes in by_archive.items():
        archive = Path(path)
        built = archive.stat()
        with tempfile.TemporaryDirectory(prefix="veneer_calls_") as tmp:
            work = Path(tmp)
            for index, (member, renames) in enumerate(changes.items()):
                (work / member).write_bytes(data[path][member])
                syms = work / f"syms{index}.txt"
                syms.write_text("".join(f"{old} {new}\n" for old, new in renames.items()))
                subprocess.run([args.objcopy, f"--redefine-syms={syms}", str(work / member)], check=True)
            changed = list(changes)
            for start in range(0, len(changed), 200):
                subprocess.run([args.ar, "r", str(archive.resolve()), *changed[start : start + 200]], check=True, cwd=work)
        os.utime(archive, ns=(built.st_atime_ns, built.st_mtime_ns))
    objects = sum(len(c) for c in by_archive.values())
    among = f"; {near_calls} of them from objects the order puts among FrameOS's own, through the islands there" if near_calls else ""
    print(f"veneer_calls: {renamed_calls} of ESP-IDF's calls in {objects} objects through island d (at ~{island // 1024} KB){among}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--objcopy", required=True)
    parser.add_argument("--ar", required=True)
    parser.add_argument("--order-ld", type=Path, required=True)
    parser.add_argument("--targets", type=Path, required=True)
    parser.add_argument("--island-archive", required=True)
    parser.add_argument("--keep", action="append", default=[])
    parser.add_argument("--rename", action="append", default=[], help="an archive whose calls to rename")
    parser.add_argument("--sections-ld", type=Path, help="ESP-IDF's linker script of this build")
    parser.add_argument("--idf", action="append", default=[], help="an ESP-IDF archive whose calls to rename (island d)")
    parser.add_argument("--idf-copy", action="append", default=[], help="SRC=DST: a toolchain library renamed in a copy")
    parser.add_argument("archives", nargs="+", help="FrameOS's own archives, in any order")
    return run(parser.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
