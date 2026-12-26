#!/usr/bin/env python3
"""Let the linker shorten the code of libraries that were built with DWARF 5.

An Xtensa call is assembled as six bytes (an L32R of the target's address and
a CALLX8, -mlongcalls), and the linker makes it a three-byte CALL8 when the
target is within 512 KB: it takes the L32R out and, when nothing else reads
it, the literal. It moves code only where the assembler said it may. Each
object has a table of its blocks (`.xt.prop`), and a block marked NO_TRANSFORM
keeps every byte: there the linker can only write the short call over the
long one, a NOP in the L32R's place, and the six bytes and the literal stay.

The assembler marks the code between two labels when their distance is
written somewhere as a LEB128 number: a `.long .L2-.L1` gets a relocation the
linker follows when it moves code, a `.uleb128 .L2-.L1` has none, so the
distance must stay what it was. In what a C compiler writes, such numbers
are the location and range lists of DWARF 5 debug info, and `gcc -g` is
DWARF 5 since GCC 11: every function with a local variable is marked.
ESP-IDF builds its own sources with -gdwarf-4, which writes no such number,
but two sets of libraries reach the link as they were built elsewhere:

- the toolchain's newlib (`libc.a`, `libm.a`): GCC 14, DWARF 5;
- the Wi-Fi libraries (`libnet80211.a`, `libpp.a`, `libcore.a`,
  `libcoexist.a`): GCC 11, built with -g and then stripped, so the marks are
  all that is left of their debug info.

In the S3 image of 2026-12-26 that was 3,920 calls the linker had made direct
and left six bytes long.

This writes a copy of such a library in which those objects are no longer
marked, and the link takes the copy. An object is changed only when all of
this holds, and is left as it is otherwise:

- a compiler wrote it (its `.comment` says GCC): hand-written assembly marks
  code for reasons of its own (newlib's strcmp.S does) and has no such note;
- it has no exception tables (`.gcc_except_table`), the one other place a
  compiler writes distances as LEB128, and one that stays in the image;
- every instruction in it that holds a distance (a branch, a jump, a call, a
  loop, an L32R) has a relocation, read here instruction by instruction: that
  is what the linker needs to move code, and what the assembler writes for
  any object it expects the linker to relax.

The debug sections of a changed object are marked SHF_EXCLUDE, which leaves
them out of the link: their lists would be wrong for code that moved. The
symbols stay, so a backtrace still names the function. Nothing else of the
library changes: the copy is the original with those words written over,
the same size, member for member.

    relax_prebuilt.py SOURCE.a COPY.a

COPY is written when it is missing or older than SOURCE; one that is there is
changed in place and only if something in it is still marked, so a library
another step has worked on (tools/veneer_calls.py renames libm's calls in the
same copy) keeps that work, and a second run does nothing.
"""

from __future__ import annotations

import argparse
import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fold_identical_code as fold  # noqa: E402

EM_XTENSA = 94
SHF_EXECINSTR = 0x4
SHF_EXCLUDE = 0x80000000

# include/elf/xtensa.h: what a block of a property table is.
PROP_LITERAL = 0x1
PROP_INSN = 0x2
PROP_DATA = 0x4
PROP_UNREACHABLE = 0x8
PROP_NO_TRANSFORM = 0x100
ENTRY = 12  # address, size, flags


class NotOurs(Exception):
    """Why an object is left as it is."""


def holds_distance(first: int) -> bool:
    """Whether the instruction that starts with this byte has an operand that
    is a distance from where it stands."""
    op0 = first & 0xF
    if op0 in (1, 5, 7):  # L32R; CALL0/4/8/12; the two-register branches
        return True
    if op0 == 6:  # J, the branches against zero and against a constant, LOOP
        return not ((first >> 4) & 3 == 3 and (first >> 6) & 3 == 0)  # but for ENTRY
    if op0 == 0xC:  # MOVI.N, BEQZ.N, BNEZ.N
        return bool(first & 0x80)
    return False


def blocks(obj: fold.Object) -> list[tuple[int, int, int, int, int]]:
    """Every block of the object's property tables: (where its flags are in
    the file, section it is of, start, size, flags)."""
    found = []
    for table in obj.sections:
        if not (table.name == ".xt.prop" or table.name.startswith(".xt.prop.")):
            continue
        if table.size % ENTRY:
            raise NotOurs(f"{table.name} is not whole entries")
        where = {offset: (symbol, addend) for offset, _type, symbol, addend in obj.relocs.get(table.index, [])}
        for at in range(0, table.size, ENTRY):
            address, size, flags = struct.unpack_from("<III", obj.data, table.offset + at)
            if at not in where:
                raise NotOurs(f"a block of {table.name} names no section")
            symbol, addend = where[at]
            target = obj.symbols[symbol]
            found.append((table.offset + at + 8, target.shndx, target.value + addend + address, size, flags))
    return found


def unmarked(flags: int) -> int:
    """A block's flags as the assembler writes them without the mark. A
    marked block that is nothing else is called data; one that is
    instructions, a literal or unreachable is not."""
    flags &= ~PROP_NO_TRANSFORM
    if flags & (PROP_INSN | PROP_LITERAL | PROP_UNREACHABLE):
        flags &= ~PROP_DATA
    return flags


def changes(data: bytes) -> dict[int, bytes]:
    """What to write where in an object to unmark it; nothing for an object
    that has no mark. Raises NotOurs for one that is marked and stays so."""
    if data[:4] != b"\x7fELF" or data[4] != 1 or data[5] != 1:
        return {}
    obj = fold.Object("", data)
    if obj.machine != EM_XTENSA:
        return {}
    table = blocks(obj)
    if not any(flags & PROP_NO_TRANSFORM for *_rest, flags in table):
        return {}
    comment = b"".join(obj.contents(s) for s in obj.sections if s.name == ".comment")
    if b"GCC: " not in comment:
        raise NotOurs("no compiler wrote it")
    if any(s.name.startswith(".gcc_except_table") for s in obj.sections):
        raise NotOurs("it has exception tables")
    instructions = [block for block in table if block[4] & PROP_INSN]
    related: dict[int, set[int]] = {}
    for _where, index, start, size, _flags in instructions:
        if not 0 < index < len(obj.sections) or not obj.sections[index].flags & SHF_EXECINSTR:
            raise NotOurs("a block of instructions is in no code section")
        section = obj.sections[index]
        if start + size > section.size:
            raise NotOurs(f"a block runs past the end of {section.name}")
        if index not in related:
            related[index] = {offset for offset, _type, _symbol, _addend in obj.relocs.get(index, [])}
        code = obj.data[section.offset + start : section.offset + start + size]
        at = 0
        while at < size:
            op0 = code[at] & 0xF
            if op0 >= 0xE:
                raise NotOurs(f"{section.name}+{start + at:#x} is no instruction")
            if holds_distance(code[at]) and start + at not in related[index]:
                raise NotOurs(f"{section.name}+{start + at:#x} holds a distance and has no relocation")
            at += 2 if op0 >= 8 else 3
        if at != size:
            raise NotOurs(f"a block of {section.name} does not end on an instruction")
    out: dict[int, bytes] = {}
    for where, _index, _start, _size, flags in table:
        if flags & PROP_NO_TRANSFORM:
            out[where] = struct.pack("<I", unmarked(flags))
    # The debug info the mark was for. A section left out of the link takes
    # its relocations with it.
    (shoff,) = struct.unpack_from("<I", data, 0x20)
    (shentsize,) = struct.unpack_from("<H", data, 0x2E)
    for section in obj.sections:
        if section.name.startswith(".debug_"):
            out[shoff + section.index * shentsize + 8] = struct.pack("<I", section.flags | SHF_EXCLUDE)
    return out


def members(data: bytes):
    """(name, where its body starts, size) of each member of an archive."""
    if data[:8] != b"!<arch>\n":
        raise SystemExit("relax_prebuilt: not an ar archive")
    at = 8
    while at + 60 <= len(data):
        name = data[at : at + 16].decode("utf-8", "surrogateescape").rstrip()
        size = int(data[at + 48 : at + 58].decode().strip())
        if name not in ("/", "//", "/SYM64/"):
            yield name, at + 60, size
        at += 60 + size + (size & 1)


def relax(data: bytearray) -> tuple[int, dict[str, int]]:
    """Unmark what may be in an archive's bytes. Returns how many objects
    changed, and how many stay marked by reason."""
    changed = 0
    left: dict[str, int] = {}
    for _name, start, size in members(data):
        body = bytes(data[start : start + size])
        try:
            patch = changes(body)
        except NotOurs as reason:
            # Counted by kind: where in which section is a line per object.
            kind = str(reason).split("+0x")[0] if "+0x" in str(reason) else str(reason)
            left[kind] = left.get(kind, 0) + 1
            continue
        except (ValueError, IndexError, struct.error):
            continue  # not an object this reads
        if not patch:
            continue
        for where, word in patch.items():
            data[start + where : start + where + 4] = word
        changed += 1
    return changed, left


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("source", type=Path)
    parser.add_argument("copy", type=Path)
    args = parser.parse_args(argv)
    fresh = not args.copy.exists() or args.source.stat().st_mtime_ns > args.copy.stat().st_mtime_ns
    data = bytearray((args.source if fresh else args.copy).read_bytes())
    changed, left = relax(data)
    if fresh or changed:
        args.copy.parent.mkdir(parents=True, exist_ok=True)
        whole = args.copy.with_name(args.copy.name + ".part")
        whole.write_bytes(data)
        whole.replace(args.copy)  # never half a library where the link looks
    stays = "".join(f"; {count} left marked ({reason})" for reason, count in sorted(left.items()))
    print(f"relax_prebuilt: {args.copy.name}: {changed} objects unmarked{stays}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
