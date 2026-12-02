#!/usr/bin/env python3
"""Move ESP-IDF's zero-filled DRAM_ATTR arrays out of the image.

`DRAM_ATTR` puts a variable in a `.dram1.<n>` section so that it lands in
internal RAM; the linker script collects those into `.dram0.data`, whose bytes
the image carries and the bootloader copies at every boot. For a variable with
no initializer that is a block of zeros in flash: FreeRTOS's interrupt stack
(`port_IntStack`, 3 KB on the S3) and the IPC task's semaphore buffers.

This rewrites such a section, in the archive the component just built, into a
`.bss.<symbol>` NOBITS section: the linker script puts it in `.dram0.bss`, the
same internal RAM, which the startup code zeroes before anything runs (the
first thing `call_start_cpu0` does). Same address space, same contents, no
bytes in the image.

A section qualifies only when it is writable, holds nothing but zeros, carries
no relocations of its own (no pointer in it), and the object names it by a
symbol that starts at offset 0 and covers it; anything else is left as it is.
Running it again finds nothing to do.

    zero_data_to_bss.py --objcopy OBJCOPY --ar AR [--min-bytes N] ARCHIVE...
"""

from __future__ import annotations

import argparse
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

SHT_PROGBITS = 1
SHT_SYMTAB = 2
SHT_RELA = 4
SHT_REL = 9
SHF_WRITE = 1
SHF_ALLOC = 2
STT_OBJECT = 1


def elf_layout(data: bytes):
    """(is64, section headers) of a little-endian ELF, or (False, []) for anything else."""
    if data[:4] != b"\x7fELF" or data[5] != 1 or data[4] not in (1, 2):
        return False, []
    is64 = data[4] == 2
    if is64:
        shoff, = struct.unpack_from("<Q", data, 0x28)
        shentsize, shnum, shstrndx = struct.unpack_from("<HHH", data, 0x3A)
        fmt = "<IIQQQQIIQQ"
    else:
        shoff, = struct.unpack_from("<I", data, 0x20)
        shentsize, shnum, shstrndx = struct.unpack_from("<HHH", data, 0x2E)
        fmt = "<IIIIIIIIII"
    raw = [struct.unpack_from(fmt, data, shoff + i * shentsize) for i in range(shnum)]
    strtab = raw[shstrndx][4]

    def name(off: int) -> str:
        end = data.index(b"\0", strtab + off)
        return data[strtab + off:end].decode()

    return is64, [
        {"index": i, "name": name(r[0]), "type": r[1], "flags": r[2], "offset": r[4],
         "size": r[5], "link": r[6], "info": r[7], "entsize": r[9]}
        for i, r in enumerate(raw)
    ]


def elf_sections(data: bytes) -> list[dict]:
    return elf_layout(data)[1]


def candidates(data: bytes, min_bytes: int) -> list[tuple[str, str]]:
    """(section, new name) for each zero-filled `.dram1.*` data section."""
    is64, sections = elf_layout(data)
    relocated = {s["info"] for s in sections if s["type"] in (SHT_RELA, SHT_REL)}
    symtab = next((s for s in sections if s["type"] == SHT_SYMTAB), None)
    if symtab is None:
        return []
    strtab = sections[symtab["link"]]
    covering: dict[int, list[tuple[str, int]]] = {}
    entsize = 24 if is64 else 16
    for off in range(symtab["offset"], symtab["offset"] + symtab["size"], entsize):
        if is64:
            st_name, st_info, _other, st_shndx, st_value, st_size = struct.unpack_from("<IBBHQQ", data, off)
        else:
            st_name, st_value, st_size, st_info, _other, st_shndx = struct.unpack_from("<IIIBBH", data, off)
        if st_info & 0xF != STT_OBJECT or st_value != 0:
            continue
        end = data.index(b"\0", strtab["offset"] + st_name)
        covering.setdefault(st_shndx, []).append(
            (data[strtab["offset"] + st_name:end].decode(), st_size))
    out = []
    for s in sections:
        if not s["name"].startswith(".dram1."):
            continue
        if s["type"] != SHT_PROGBITS or s["flags"] & (SHF_WRITE | SHF_ALLOC) != (SHF_WRITE | SHF_ALLOC):
            continue
        if s["size"] < min_bytes or s["index"] in relocated:
            continue
        if any(data[s["offset"]:s["offset"] + s["size"]]):
            continue
        names = [n for n, size in covering.get(s["index"], []) if size == s["size"]]
        if len(names) != 1:
            continue
        out.append((s["name"], ".bss." + names[0]))
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--objcopy", required=True)
    parser.add_argument("--ar", required=True)
    parser.add_argument("--min-bytes", type=int, default=64)
    parser.add_argument("archives", nargs="+")
    args = parser.parse_args(argv)

    for archive in map(Path, args.archives):
        with tempfile.TemporaryDirectory() as tmp:
            members = subprocess.run([args.ar, "t", str(archive.resolve())], check=True,
                                     capture_output=True, text=True).stdout.split()
            if len(members) != len(set(members)):
                print(f"zero_data_to_bss: {archive.name} holds two members of one name, left alone")
                continue
            subprocess.run([args.ar, "x", str(archive.resolve())], cwd=tmp, check=True)
            changed = []
            moved = 0
            for member in members:
                path = Path(tmp) / member
                data = path.read_bytes()
                renames = candidates(data, args.min_bytes)
                if not renames:
                    continue
                cmd = [args.objcopy]
                for old, new in renames:
                    cmd += ["--rename-section", f"{old}={new},alloc"]
                subprocess.run(cmd + [str(path)], check=True)
                for old, new in renames:
                    size = next(s["size"] for s in elf_sections(data) if s["name"] == old)
                    moved += size
                changed.append(member)
            if changed:
                subprocess.run([args.ar, "r", str(archive.resolve())] + changed, cwd=tmp, check=True)
                print(f"zero_data_to_bss: {archive.name}: {moved} bytes of zeros to .bss ({', '.join(changed)})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
