from __future__ import annotations

import importlib.util
import struct
from pathlib import Path

import pytest

# embedded/esp32/tools/relax_prebuilt.py: the S3 build links copies of the
# Wi-Fi libraries and of newlib in which the code is no longer marked
# NO_TRANSFORM, so that the linker shortens their calls like everybody
# else's (the tool's own text says where the mark comes from). Checked here
# on objects written by hand, byte for byte: which objects are unmarked,
# which are left as they are and why, and that nothing but the flag words
# changes. The firmware job builds with the real libraries and
# ci_build_image.sh counts what the linker left long.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32 = REPO_ROOT / "embedded" / "esp32"
TOOL = ESP32 / "tools" / "relax_prebuilt.py"
PROJECT = ESP32 / "CMakeLists.txt"

SHT_PROGBITS, SHT_SYMTAB, SHT_STRTAB, SHT_RELA = 1, 2, 3, 4
SHF_ALLOC, SHF_EXECINSTR, SHF_EXCLUDE = 0x2, 0x4, 0x80000000
INSN, DATA, UNREACHABLE, BRANCH_TARGET, NO_TRANSFORM, ALIGN4 = 0x2, 0x4, 0x8, 0x20, 0x100, 0x2800

# Xtensa, as the assembler writes it: entry a1, 32; an L32R and a CALLX8 (a
# long call); a `beqz a2` over a narrow move; a jump; retw.n.
ENTRY = bytes.fromhex("364100")
L32R = bytes.fromhex("810000")
CALLX8 = bytes.fromhex("e00800")
BEQZ = bytes.fromhex("160200")
MOV_N = bytes.fromhex("2d0a")
JUMP = bytes.fromhex("060000")
RETW_N = bytes.fromhex("1df0")
BEQZ_N = bytes.fromhex("8c02")
CODE = ENTRY + L32R + CALLX8 + BEQZ + MOV_N + JUMP + RETW_N
# Where CODE's instructions that hold a distance stand: the L32R, the branch
# and the jump.
DISTANCES = (3, 9, 14)


def load_tool():
    spec = importlib.util.spec_from_file_location("relax_prebuilt", TOOL)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def elf(
    code: bytes = CODE,
    blocks: list[tuple[int, int, int]] | None = None,
    related: tuple[int, ...] = DISTANCES,
    comment: bytes | None = b"\0GCC: (crosstool-NG esp-2022r1) 11.2.0\0",
    extra: tuple[str, ...] = (),
    machine: int = 94,
) -> bytes:
    """A relocatable ELF32 object with one function in `.text.f`, a property
    table of `blocks` (start, size, flags) over it and a relocation at each
    of `related`."""
    if blocks is None:
        blocks = [(0, len(code), INSN | DATA | BRANCH_TARGET | NO_TRANSFORM), (len(code), 0, DATA | UNREACHABLE | NO_TRANSFORM)]
    names = b"\0"

    def name(text: str) -> int:
        nonlocal names
        at = len(names)
        names += text.encode() + b"\0"
        return at

    prop = b"".join(struct.pack("<III", 0, size, flags) for _start, size, flags in blocks)
    # Symbol 1 is the section symbol of .text.f.
    symtab = struct.pack("<IIIBBH", 0, 0, 0, 0, 0, 0) + struct.pack("<IIIBBH", 0, 0, 0, 3, 0, 1)
    rela_text = b"".join(struct.pack("<IIi", at, (1 << 8) | 20, 0) for at in related)
    rela_prop = b"".join(struct.pack("<IIi", index * 12, (1 << 8) | 1, start) for index, (start, _s, _f) in enumerate(blocks))
    # (name, type, flags, contents, link, info)
    sections = [
        ("", 0, 0, b"", 0, 0),
        (".text.f", SHT_PROGBITS, SHF_ALLOC | SHF_EXECINSTR, code, 0, 0),
        (".rela.text.f", SHT_RELA, 0, rela_text, 5, 1),
        (".xt.prop", SHT_PROGBITS, 0, prop, 0, 0),
        (".rela.xt.prop", SHT_RELA, 0, rela_prop, 5, 3),
        (".symtab", SHT_SYMTAB, 0, symtab, 6, 2),
        (".strtab", SHT_STRTAB, 0, b"\0", 0, 0),
    ]
    if comment is not None:
        sections.append((".comment", SHT_PROGBITS, 0, comment, 0, 0))
    for extra_name in extra:
        sections.append((extra_name, SHT_PROGBITS, 0, b"\x01\x02\x03\x04", 0, 0))
        if extra_name.startswith(".debug_"):
            sections.append((".rela" + extra_name, SHT_RELA, 0, struct.pack("<IIi", 0, (1 << 8) | 1, 0), 5, len(sections) - 1))
    headers = [(name(n), t, f, link, info) for n, t, f, _c, link, info in sections]
    shstrndx = len(sections)
    body = bytearray(b"\0" * 52)
    placed = []
    for _n, _t, _f, contents, _link, _info in sections:
        while len(body) % 4:
            body += b"\0"
        placed.append((len(body), len(contents)))
        body += contents
    shstr_name = name(".shstrtab")
    while len(body) % 4:
        body += b"\0"
    shstr_at = len(body)
    body += names
    while len(body) % 4:
        body += b"\0"
    shoff = len(body)
    for (name_at, type_, flags, link, info), (offset, size) in zip(headers, placed):
        entsize = 12 if type_ == SHT_RELA else 16 if type_ == SHT_SYMTAB else 0
        body += struct.pack("<IIIIIIIIII", name_at, type_, flags, 0, offset, size, link, info, 1, entsize)
    body += struct.pack("<IIIIIIIIII", shstr_name, SHT_STRTAB, 0, 0, shstr_at, len(names), 0, 0, 1, 0)
    header = b"\x7fELF\x01\x01\x01" + b"\0" * 9
    header += struct.pack("<HHIIIIIHHHHHH", 1, machine, 1, 0, 0, shoff, 0x300, 52, 0, 0, 40, len(sections) + 1, shstrndx)
    body[:52] = header
    return bytes(body)


def archive(members: list[tuple[str, bytes]]) -> bytes:
    out = b"!<arch>\n"
    for name, data in members:
        out += f"{name + '/':<16}{0:<12}{0:<6}{0:<6}{'644':<8}{len(data):<10}`\n".encode() + data
        if len(data) & 1:
            out += b"\n"
    return out


def flags_of(tool, data: bytes) -> list[int]:
    return [flags for *_rest, flags in tool.blocks(tool.fold.Object("", data))]


def patched(data: bytes, patch: dict[int, bytes]) -> bytes:
    out = bytearray(data)
    for where, word in patch.items():
        out[where : where + 4] = word
    return bytes(out)


def test_a_compiled_object_is_unmarked_and_nothing_else_changes():
    tool = load_tool()
    data = elf()
    assert flags_of(tool, data) == [INSN | DATA | BRANCH_TARGET | NO_TRANSFORM, DATA | UNREACHABLE | NO_TRANSFORM]
    patch = tool.changes(data)
    after = patched(data, patch)
    # What the assembler writes for the same code with no mark on it.
    assert flags_of(tool, after) == [INSN | BRANCH_TARGET, UNREACHABLE]
    assert len(after) == len(data)
    assert sorted(i for i in range(len(data)) if data[i] != after[i]) == sorted(
        where + byte for where, word in patch.items() for byte in range(4) if data[where + byte] != word[byte]
    )
    assert len(patch) == 2
    # Again: there is no mark left to take off.
    assert tool.changes(after) == {}


def test_a_marked_block_that_is_only_data_stays_data():
    tool = load_tool()
    blocks = [
        (0, len(CODE), INSN | DATA | NO_TRANSFORM),
        (len(CODE), 0, DATA | ALIGN4 | NO_TRANSFORM),
        (len(CODE), 0, INSN),  # one the assembler made itself, never marked
    ]
    after = patched(elf(blocks=blocks), tool.changes(elf(blocks=blocks)))
    assert flags_of(tool, after) == [INSN, DATA | ALIGN4, INSN]


def test_the_debug_sections_of_an_unmarked_object_leave_the_link():
    tool = load_tool()
    data = elf(extra=(".debug_info", ".debug_loclists", ".rodata.keep"))
    after = tool.fold.Object("", patched(data, tool.changes(data)))
    excluded = {s.name for s in after.sections if s.flags & SHF_EXCLUDE}
    assert excluded == {".debug_info", ".debug_loclists"}
    # An object nothing is unmarked in keeps its debug info.
    plain = elf(blocks=[(0, len(CODE), INSN | BRANCH_TARGET)], extra=(".debug_info",))
    assert tool.changes(plain) == {}


@pytest.mark.parametrize(
    "kwargs, reason",
    [
        # newlib's strcmp.S marks what it aligns by hand.
        ({"comment": None}, "no compiler wrote it"),
        ({"comment": b"\0not a compiler\0"}, "no compiler wrote it"),
        # A C++ object's call-site tables hold distances as LEB128 too, and stay in the image.
        ({"extra": (".gcc_except_table.f",)}, "it has exception tables"),
        # Each of the three kinds of distance without its relocation.
        ({"related": (9, 14)}, ".text.f+0x3 holds a distance and has no relocation"),
        ({"related": (3, 14)}, ".text.f+0x9 holds a distance and has no relocation"),
        ({"related": (3, 9)}, ".text.f+0xe holds a distance and has no relocation"),
        ({"code": CODE + BEQZ_N, "related": DISTANCES}, ".text.f+0x13 holds a distance and has no relocation"),
        # A block that is not what it says.
        ({"blocks": [(0, len(CODE) - 1, INSN | NO_TRANSFORM)]}, "a block of .text.f does not end on an instruction"),
        ({"blocks": [(0, len(CODE) + 8, INSN | NO_TRANSFORM)]}, "a block runs past the end of .text.f"),
        ({"code": CODE + b"\x0e\x00"}, ".text.f+0x13 is no instruction"),
    ],
)
def test_an_object_that_may_not_move_is_left_as_it_is(kwargs, reason):
    tool = load_tool()
    with pytest.raises(tool.NotOurs, match=reason.replace("+", r"\+").replace(".", r"\.")):
        tool.changes(elf(**kwargs))


def test_which_instructions_hold_a_distance():
    tool = load_tool()
    holds = {
        "364100": False,  # entry a1, 32
        "810000": True,  # l32r a8, <literal>
        "e00800": False,  # callx8 a8
        "a50000": True,  # call8
        "060000": True,  # j
        "160200": True,  # beqz a2
        "260200": True,  # beqi
        "768000": True,  # loop
        "b62200": True,  # bltui
        "270300": True,  # bnone a3, a2
        "8c02": True,  # beqz.n a2
        "cc02": True,  # bnez.n a2
        "0c02": False,  # movi.n a2, 0
        "2d0a": False,  # mov.n a2, a10
        "1df0": False,  # retw.n
        "2812": False,  # l32i.n
        "201110": False,  # or a1, a1, a1: the NOP a long call leaves
    }
    for text, expected in holds.items():
        assert tool.holds_distance(bytes.fromhex(text)[0]) is expected, text


def test_what_is_no_xtensa_object_is_passed_over():
    tool = load_tool()
    assert tool.changes(b"not an object") == {}
    assert tool.changes(elf(machine=243)) == {}  # RISC-V: the mark is the Xtensa assembler's
    assert tool.changes(elf(blocks=[(0, len(CODE), INSN | BRANCH_TARGET)])) == {}


def test_a_library_is_copied_with_its_objects_unmarked(tmp_path: Path, capsys):
    tool = load_tool()
    by_hand = elf(comment=None)
    library = archive([("pow.o", elf()), ("strcmp.o", by_hand), ("odd.o", elf(extra=(".debug_info",)) + b"\0"), ("note.txt", b"hello")])
    source = tmp_path / "libm.a"
    source.write_bytes(library)
    copy = tmp_path / "relaxed" / "libm.a"
    assert tool.main([str(source), str(copy)]) == 0
    assert "libm.a: 2 objects unmarked; 1 left marked (no compiler wrote it)" in capsys.readouterr().out
    made = copy.read_bytes()
    assert len(made) == len(library) and source.read_bytes() == library
    members = {name: made[start : start + size] for name, start, size in tool.members(made)}
    assert flags_of(tool, members["pow.o/"]) == [INSN | BRANCH_TARGET, UNREACHABLE]
    assert members["strcmp.o/"] == by_hand and members["note.txt/"] == b"hello"
    # A second run finds nothing to do and does not write: a link that is up
    # to date stays so.
    stamp = copy.stat().st_mtime_ns
    assert tool.main([str(source), str(copy)]) == 0
    assert "libm.a: 0 objects unmarked; 1 left marked" in capsys.readouterr().out
    assert copy.stat().st_mtime_ns == stamp and copy.read_bytes() == made
    assert not list(copy.parent.glob("*.part"))


def test_a_copy_another_step_worked_on_is_changed_in_place(tmp_path: Path):
    # tools/veneer_calls.py renames calls in the copy of libm. A build
    # directory from before this tool has such a copy, still marked: it is
    # unmarked where it lies, and what the other step did stays.
    tool = load_tool()
    source = tmp_path / "libm.a"
    source.write_bytes(archive([("pow.o", elf())]))
    worked_on = elf(extra=(".rodata.renamed",))
    copy = tmp_path / "copy" / "libm.a"
    copy.parent.mkdir()
    copy.write_bytes(archive([("pow.o", worked_on)]))
    assert tool.main([str(source), str(copy)]) == 0
    (member,) = [copy.read_bytes()[start : start + size] for _name, start, size in tool.members(copy.read_bytes())]
    assert len(member) == len(worked_on) and member != worked_on
    assert ".rodata.renamed" in {s.name for s in tool.fold.Object("", member).sections}
    assert flags_of(tool, member) == [INSN | BRANCH_TARGET, UNREACHABLE]


def test_the_s3_build_links_the_copies():
    project = PROJECT.read_text()
    # The Wi-Fi libraries by the function ESP-IDF adds them with; newlib's by
    # -L. Ours is defined at the end of CMake's own project(): the toolchain
    # file that loads defines ESP-IDF's again (5.5.7), and the components are
    # added after it. For this project alone, or it would call itself.
    libs = PROJECT.parent / "tools" / "relax_prebuilt_libs.cmake"
    hook = project.index('set(CMAKE_PROJECT_frameos_esp32_INCLUDE "${CMAKE_CURRENT_LIST_DIR}/tools/relax_prebuilt_libs.cmake")')
    assert hook < project.index("\nproject(frameos_esp32)")
    assert "function(add_prebuilt_library" not in project
    override = libs.read_text()
    assert "function(add_prebuilt_library target_name lib_path)" in override
    assert "_add_prebuilt_library(${target_name}" in override
    assert "set(FOS_RELAXED_LIBS net80211 pp core coexist)" in project
    assert "foreach(fos_newlib libc.a libm.a)" in project
    # An ESP-IDF that adds its libraries another way fails the build: the
    # bytes would come back without a word.
    assert "did not come through add_prebuilt_library" in project
    # Where the copy of libm stands is where veneer_calls.py takes it from.
    assert project.count("${CMAKE_BINARY_DIR}/fos_veneered/libm.a") == 1
    assert '"${CMAKE_BINARY_DIR}/fos_veneered/${fos_newlib}"' in project
