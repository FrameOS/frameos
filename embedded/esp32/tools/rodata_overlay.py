#!/usr/bin/env python3
"""FrameOS's own read-only data, deflated in the image and inflated into PSRAM
at boot (main/fos_overlay.c; docs/esp32-image-size.md "Rodata in PSRAM").

  patch-ld <idf sections.ld> <out sections.ld>
      IDF's generated linker script with FrameOS's rodata moved to
      `.flash.ovl` at OVL_VMA (an address of its own: no flash behind it, the
      bootloader maps nothing there), a `.flash.ovl_blob` of RESERVE bytes
      after `.flash.rodata` for the deflated copy, and `_rodata_reserved_end`
      past the overlay, so that IDF's MMU driver keeps those addresses for it
      and maps PSRAM's heap after them.

  pack <elf>
      After the link: deflates `.flash.ovl` into `.flash.ovl_blob` (a u32
      length, then a zlib stream), shrinks that section to what it holds, and
      makes `.flash.ovl` NOBITS so that elf2image leaves it out of the image.

The overlay holds what nothing reads before CORE init 106 (fos_overlay.c):
FrameOS's archives, less what IDF's own startup reaches through the printf
wraps (fos_printf.c and the QuickJS number formatting it calls) and what is
read in place for its size and would not shrink (the font, libunicode).
"""
from __future__ import annotations

import struct
import sys
import zlib

# Above the largest image any slot holds (text and rodata share the linear
# space from 0, a slot is at most 0x3F0000): nothing the image maps is ever
# there, so the address needs no second link to find.
OVL_VMA = 0x3C400000
# What the deflated copy may take; pack fails past it and says so.
RESERVE = 0x30000

ARCHIVES = {
    "*libframeos_nim.a": ["*fonts.nim.c.obj"],
    "*libframeos_quickjs.a": ["libunicode.c.obj", "cutils.c.obj", "dtoa.c.obj"],
    "*libmain.a": ["fos_printf.c.obj", "fos_sscanf.c.obj", "fos_overlay.c.obj"],
    "*libframeos_display.a": [],
}
KINDS = (".rodata .rodata.* .sdata2 .sdata2.* .srodata .srodata.* "
         ".rodata_wlog_error .rodata_wlog_error.* .rodata_wlog_warning .rodata_wlog_warning.*").split()
MARK = "/* fos rodata overlay */"


def _rule(archive: str, excluded: list[str]) -> str:
    if not excluded:
        return f"    {archive}:({' '.join(KINDS)})"
    exclude = "EXCLUDE_FILE(" + " ".join(f"{archive}:{e}" for e in excluded) + ")"
    return f"    {archive}:(" + " ".join(f"{exclude} {k}" for k in KINDS) + ")"


def patch_ld(src: str, dst: str) -> None:
    s = open(src).read()
    if MARK in s:
        raise SystemExit(f"{src} is already patched")
    rules = "\n".join(_rule(a, e) for a, e in ARCHIVES.items())
    ovl = (f"\n  {MARK}\n  .flash.ovl 0x{OVL_VMA:x} :\n  {{\n    _fos_ovl_start = ABSOLUTE(.);\n"
           f"{rules}\n    . = ALIGN(16);\n    _fos_ovl_end = ABSOLUTE(.);\n  }}\n\n")
    anchor = "  .flash.appdesc : ALIGN(0x10)"
    if s.count(anchor) != 1:
        raise SystemExit("patch-ld: no .flash.appdesc in IDF's sections.ld")
    s = s.replace(anchor, ovl + anchor)
    blob = (f"  .flash.ovl_blob : ALIGN(4)\n  {{\n    _fos_ovl_blob = ABSOLUTE(.);\n"
            f"    BYTE(0)\n    . += 0x{RESERVE - 1:x};\n  }} > default_rodata_seg\n")
    anchor2 = "  _flash_rodata_align = ALIGNOF(.flash.rodata);"
    if s.count(anchor2) != 1:
        raise SystemExit("patch-ld: no _flash_rodata_align in IDF's sections.ld")
    s = s.replace(anchor2, blob + anchor2)
    old = "    _rodata_reserved_end = ABSOLUTE(.);"
    if s.count(old) != 1:
        raise SystemExit("patch-ld: no _rodata_reserved_end in IDF's sections.ld")
    s = s.replace(old, "    _rodata_reserved_end = MAX(ABSOLUTE(.), _fos_ovl_end);")
    open(dst, "w").write(s)


def _sections(d: bytearray):
    shoff, = struct.unpack_from("<I", d, 0x20)
    shentsize, shnum, shstrndx = struct.unpack_from("<HHH", d, 0x2E)
    strtab = struct.unpack_from("<IIIIII", d, shoff + shstrndx * shentsize)[4]
    out = {}
    for i in range(shnum):
        off = shoff + i * shentsize
        name_off, typ, flags, addr, offset, size = struct.unpack_from("<IIIIII", d, off)
        name = d[strtab + name_off:d.index(b"\0", strtab + name_off)].decode()
        out[name] = (off, typ, addr, offset, size)
    return out


def pack(elf: str) -> None:
    d = bytearray(open(elf, "rb").read())
    secs = _sections(d)
    hdr, typ, addr, offset, size = secs[".flash.ovl"]
    if typ != 1:
        raise SystemExit(f"pack: {elf}'s .flash.ovl is packed already")
    if addr != OVL_VMA:
        raise SystemExit(f"pack: .flash.ovl at 0x{addr:x}, not 0x{OVL_VMA:x}")
    data = bytes(d[offset:offset + size])
    stream = zlib.compress(data, 9)
    blob = struct.pack("<I", len(stream)) + stream
    bhdr, btyp, baddr, boffset, bsize = secs[".flash.ovl_blob"]
    if len(blob) > bsize:
        raise SystemExit(f"pack: the overlay deflates to {len(blob)} B, more than the "
                         f"{bsize} B reserved (RESERVE in {__file__})")
    d[boffset:boffset + len(blob)] = blob
    d[boffset + len(blob):boffset + bsize] = b"\0" * (bsize - len(blob))
    struct.pack_into("<I", d, bhdr + 20, (len(blob) + 3) & ~3)   # sh_size
    struct.pack_into("<I", d, hdr + 4, 8)                         # SHT_NOBITS
    open(elf, "wb").write(d)
    print(f"rodata_overlay: {size:,} B of rodata in PSRAM, {len(blob):,} B in the image "
          f"({size - len(blob):,} B saved)")


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[0] == "patch-ld":
        patch_ld(argv[1], argv[2])
    elif len(argv) == 2 and argv[0] == "pack":
        pack(argv[1])
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
