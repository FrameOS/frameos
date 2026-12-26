from __future__ import annotations

import importlib.util
import shutil
import struct
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/tools/fold_identical_code.py, which the frameos_nim component
# runs over its archive once it is made: functions the Nim objects hold more
# than once (hooks of types with the same shape, generics made again per
# module) are renamed to one name and made weak, so the link keeps one copy.
# About 20 KB of the firmware (2026-11-24). Checked here with the host's
# compiler and binutils (the rules are the same for x86-64 objects): what
# folds, what must not, and that a program linked from the folded archive
# does what it did.

REPO_ROOT = Path(__file__).resolve().parents[4]
TOOL = REPO_ROOT / "embedded" / "esp32" / "tools" / "fold_identical_code.py"
COMPONENT = REPO_ROOT / "embedded" / "esp32" / "components" / "frameos_nim" / "CMakeLists.txt"

HIDDEN = '__attribute__((visibility("hidden")))'

# Three modules shaped like Nim's: hidden procs named after their module,
# identical code under different names, a hook whose address a type
# descriptor holds, a callback whose address a table holds, and procs that
# read their own module's data.
MODULES = {
    "@m..@sfirst.nim.c": f"""
extern int counter;
static int own = 10;
{HIDDEN} int eqdestroy___first_u1(int* p) {{ counter += *p; return *p * 3 + 1; }}
{HIDDEN} int eqdestroy___first_u2(int* p) {{ counter += *p; return *p * 3 + 1; }}
{HIDDEN} int add__first_u3(int x) {{ return eqdestroy___first_u1(&x) + 7; }}
{HIDDEN} int callback__first_u4(int x) {{ return x * 5 - 2; }}
{HIDDEN} int ownData__first_u5(void) {{ return own; }}
int exported_twin(int x) {{ return x * 11; }}
struct TNimTypeV2 {{ void* destructor; int size; }};
__attribute__((section(".data.NTIv2__first_"))) struct TNimTypeV2 NTIv2__first_ = {{ (void*)eqdestroy___first_u2, 4 }};
int (*table_first[])(int) = {{ callback__first_u4 }};
int first(int x) {{ return eqdestroy___first_u2(&x) + add__first_u3(x) + ownData__first_u5() + table_first[0](x); }}
""",
    "@m..@ssecond.nim.c": f"""
extern int counter;
extern int (*table_first[])(int);
static int own = 20;
{HIDDEN} int eqdestroy___second_u1(int* p) {{ counter += *p; return *p * 3 + 1; }}
{HIDDEN} int add__second_u3(int x) {{ return eqdestroy___second_u1(&x) + 7; }}
{HIDDEN} int callback__second_u4(int x) {{ return x * 5 - 2; }}
{HIDDEN} int ownData__second_u5(void) {{ return own; }}
int exported_twin2(int x) {{ return x * 11; }}
int (*table_second[])(int) = {{ callback__second_u4 }};
int second(int x) {{ return add__second_u3(x) + ownData__second_u5() + table_second[0](x) + exported_twin2(x); }}
int same_callbacks(void) {{ return table_first[0] == table_second[0]; }}
""",
    "@m..@shot.nim.c": f"""
extern int counter;
{HIDDEN} int eqdestroy___hot_u1(int* p) {{ counter += *p; return *p * 3 + 1; }}
int hot(int x) {{ return eqdestroy___hot_u1(&x); }}
""",
}

MAIN = """
#include <stdio.h>
int counter;
int first(int); int second(int); int hot(int); int same_callbacks(void); int exported_twin(int);
int main(void) {
    printf("%d %d %d %d %d %d\\n", first(2), second(3), hot(4), counter, same_callbacks(), exported_twin(1));
    return 0;
}
"""

TOOLS = ("cc", "ar", "objcopy", "nm")


def load_tool():
    spec = importlib.util.spec_from_file_location("fold_identical_code", TOOL)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def build_archive(root: Path) -> Path:
    objects = []
    for name, source in MODULES.items():
        path = root / name
        path.write_text(source)
        obj = root / f"{name}.o"
        # No inlining and no GCC folding of its own, so the copies are there
        # to be found, each in a section of its own as on the ESP32.
        compiled = subprocess.run(
            [
                "cc",
                "-O1",
                "-fno-inline",
                "-fno-ipa-icf",
                "-ffunction-sections",
                "-fdata-sections",
                "-c",
                str(path),
                "-o",
                str(obj),
            ],
            capture_output=True,
            text=True,
        )
        assert compiled.returncode == 0, compiled.stderr
        objects.append(obj)
    archive = root / "libnim.a"
    subprocess.run(["ar", "qc", str(archive), *map(str, objects)], check=True)
    return archive


def link_and_run(root: Path, archive: Path, name: str) -> tuple[str, str]:
    main = root / "main.c"
    main.write_text(MAIN)
    binary = root / name
    linked = subprocess.run(
        [
            "cc",
            "-O1",
            str(main),
            "-Wl,--whole-archive",
            str(archive),
            "-Wl,--no-whole-archive",
            "-Wl,--gc-sections",
            "-o",
            str(binary),
        ],
        capture_output=True,
        text=True,
    )
    assert linked.returncode == 0, linked.stderr
    symbols = subprocess.run(["nm", str(binary)], capture_output=True, text=True, check=True).stdout
    return subprocess.run([str(binary)], capture_output=True, text=True, check=True).stdout, symbols


def test_the_component_runs_the_fold():
    assert TOOL.is_file(), f"missing {TOOL}"
    text = COMPONENT.read_text()
    assert "tools/fold_identical_code.py" in text
    # The hot modules keep their own copies.
    assert '"--keep=${hot}"' in text


@pytest.mark.skipif(any(shutil.which(tool) is None for tool in TOOLS), reason="no host C toolchain")
def test_what_folds_and_what_keeps_its_own_copy(tmp_path: Path):
    archive = build_archive(tmp_path)
    tool = load_tool()
    groups, _, _ = tool.plan(tool.read_archive(archive.read_bytes()), keep=["@shot.nim.c"])
    by_first = {group[0]: group for group in groups}
    # The hook: three copies, one a type descriptor holds (that address is
    # only ever called). The hot module's copy is not among them.
    assert by_first["eqdestroy___first_u1"] == ["eqdestroy___first_u1", "eqdestroy___first_u2", "eqdestroy___second_u1"]
    # Calls to copies of one function are the same call.
    assert by_first["add__first_u3"] == ["add__first_u3", "add__second_u3"]
    # Two callbacks in tables: their addresses can be compared, so not.
    # Two readers of their own module's data, and two C functions the rest
    # of the firmware may call by name: not either.
    assert len(groups) == 2


@pytest.mark.skipif(any(shutil.which(tool) is None for tool in TOOLS), reason="no host C toolchain")
def test_a_folded_archive_links_and_does_the_same(tmp_path: Path):
    archive = build_archive(tmp_path)
    before, symbols_before = link_and_run(tmp_path, archive, "before")
    tool = load_tool()
    groups, folded, _ = tool.fold(archive, "objcopy", "ar", keep=["@shot.nim.c"])
    assert (groups, folded) == (2, 3)
    after, symbols_after = link_and_run(tmp_path, archive, "after")
    assert after == before
    # The callbacks' addresses still differ.
    assert after.split()[4] == "0"
    for gone in ("eqdestroy___first_u2", "eqdestroy___second_u1", "add__second_u3"):
        assert gone in symbols_before and gone not in symbols_after
    for kept in (
        "eqdestroy___first_u1",
        "eqdestroy___hot_u1",
        "callback__first_u4",
        "callback__second_u4",
        "exported_twin",
        "exported_twin2",
    ):
        assert kept in symbols_after
    # Folding the folded archive again changes nothing.
    assert tool.fold(archive, "objcopy", "ar", keep=["@shot.nim.c"])[1] == 0


# RISC-V (the ESP32-S31 and the C3). There a call is an `auipc` + `jalr` under
# R_RISCV_CALL_PLT with an R_RISCV_RELAX beside it that names nothing, and a
# branch inside a function names a local label of its section, because the
# assembler leaves every distance to the link's relaxation. Read as addresses,
# those made every called function one whose address is taken and no two
# functions of different objects the same: 109 functions folded on the
# ESP32-S31 where the S3 folded 723 (2026-12-26). No RISC-V compiler on the
# host, so the objects are written here, relocation by relocation as
# riscv32-esp-elf-gcc writes them.

EM_RISCV = 243
R_RISCV_32 = 1
R_RISCV_BRANCH = 16
R_RISCV_CALL_PLT = 19
R_RISCV_HI20 = 26
R_RISCV_LO12_I = 27
R_RISCV_RVC_JUMP = 45
R_RISCV_RELAX = 51


def riscv_object(functions: dict[str, tuple[bytes, list[tuple]]], data: dict[str, list[str]] | None = None) -> bytes:
    """A relocatable RISC-V object. `functions`: name -> (code, relocations),
    each function hidden and alone in `.text.<name>`; a relocation is
    (offset, type, target), the target a function's or an outside name, an
    int for a label of the function's own at that offset, or None (RELAX).
    `data`: section name -> the functions whose addresses it holds."""
    data = data or {}
    sections: list[dict] = [dict(name="", type=0, flags=0, body=b"", link=0, info=0, align=0, entsize=0)]
    # A symbol: name, value, size, info, other, section.
    local_syms: list[tuple[str, int, int, int, int, int]] = []
    global_syms: list[tuple[str, int, int, int, int, int]] = []
    section_of: dict[str, int] = {}
    for name, (code, _relocs) in functions.items():
        section_of[name] = len(sections)
        sections.append(dict(name=f".text.{name}", type=1, flags=0x6, body=code, link=0, info=0, align=2, entsize=0))
        sections.append(dict(name=f".rela.text.{name}", type=4, flags=0x40, body=b"", link=0, info=section_of[name], align=4, entsize=12))
        global_syms.append((name, 0, len(code), (1 << 4) | 2, 2, section_of[name]))  # GLOBAL FUNC, HIDDEN
    data_of: dict[str, int] = {}
    for name, held in data.items():
        data_of[name] = len(sections)
        sections.append(dict(name=name, type=1, flags=0x3, body=b"\0" * 4 * len(held), link=0, info=0, align=4, entsize=0))
        sections.append(dict(name=f".rela{name}", type=4, flags=0x40, body=b"", link=0, info=data_of[name], align=4, entsize=12))
    # Local labels first (an ELF symbol table's locals come before its globals).
    labels: dict[tuple[str, int], int] = {}
    for name, (_code, relocs) in functions.items():
        for _off, _typ, target in relocs:
            if isinstance(target, int) and (name, target) not in labels:
                labels[(name, target)] = 1 + len(local_syms)
                local_syms.append((".L0 ", target, 0, 0, 0, section_of[name]))
    first_global = 1 + len(local_syms)
    index_of = {sym[0]: first_global + i for i, sym in enumerate(global_syms)}

    def symbol(owner: str, target) -> int:
        if target is None:
            return 0
        if isinstance(target, int):
            return labels[(owner, target)]
        if target not in index_of:
            index_of[target] = first_global + len(global_syms)
            global_syms.append((target, 0, 0, 1 << 4, 0, 0))  # GLOBAL NOTYPE, undefined
        return index_of[target]

    for name, (_code, relocs) in functions.items():
        entries = b"".join(struct.pack("<IIi", off, (symbol(name, target) << 8) | typ, 0) for off, typ, target in relocs)
        sections[section_of[name] + 1]["body"] = entries
    for name, held in data.items():
        entries = b"".join(struct.pack("<IIi", 4 * i, (symbol("", target) << 8) | R_RISCV_32, 0) for i, target in enumerate(held))
        sections[data_of[name] + 1]["body"] = entries

    strtab = b"\0"
    symtab = b""
    for name, value, size, info, other, shndx in [("", 0, 0, 0, 0, 0), *local_syms, *global_syms]:
        offset = 0
        if name:
            offset = len(strtab)
            strtab += name.encode() + b"\0"
        symtab += struct.pack("<IIIBBH", offset, value, size, info, other, shndx)
    symtab_index = len(sections)
    sections.append(dict(name=".symtab", type=2, flags=0, body=symtab, link=symtab_index + 1, info=first_global, align=4, entsize=16))
    sections.append(dict(name=".strtab", type=3, flags=0, body=strtab, link=0, info=0, align=1, entsize=0))
    sections.append(dict(name=".shstrtab", type=3, flags=0, body=b"", link=0, info=0, align=1, entsize=0))
    for section in sections:
        if section["type"] == 4:
            section["link"] = symtab_index
    shstrtab = b"\0"
    name_at = []
    for section in sections:
        name_at.append(len(shstrtab) if section["name"] else 0)
        if section["name"]:
            shstrtab += section["name"].encode() + b"\0"
    sections[-1]["body"] = shstrtab

    body = b""
    headers = b""
    at = 52
    for section, name_off in zip(sections, name_at):
        offset = at + len(body)
        body += section["body"] + b"\0" * (-len(section["body"]) % 4)
        headers += struct.pack(
            "<IIIIIIIIII",
            name_off,
            section["type"],
            section["flags"],
            0,
            offset if section["type"] else 0,
            len(section["body"]),
            section["link"],
            section["info"],
            section["align"],
            section["entsize"],
        )
    header = b"\x7fELF" + bytes([1, 1, 1]) + b"\0" * 9
    header += struct.pack("<HHIIIIIHHHHHH", 1, EM_RISCV, 1, 0, 0, 52 + len(body), 0, 52, 0, 0, 40, len(sections), len(sections) - 1)
    return header + body + headers


# cm.push; mv; call nimRawDispose; beqz to a label of its own; cm.popret:
# the bytes do not matter to the tool, their sameness does.
HOOK = bytes(range(0x40, 0x40 + 20))
HOOK_RELOCS = [(4, R_RISCV_CALL_PLT, "nimRawDispose"), (4, R_RISCV_RELAX, None), (12, R_RISCV_BRANCH, 18), (16, R_RISCV_RVC_JUMP, 18)]
CALLER = bytes(range(0x80, 0x80 + 12))


def caller(hook: str) -> tuple[bytes, list[tuple]]:
    return CALLER, [(2, R_RISCV_CALL_PLT, hook), (2, R_RISCV_RELAX, None)]


def riscv_members() -> list[tuple[str, bytes]]:
    first = riscv_object(
        {
            "eqdestroy___first_u1": (HOOK, HOOK_RELOCS),
            "eqdestroy___first_u2": (HOOK, HOOK_RELOCS),
            "add__first_u3": caller("eqdestroy___first_u1"),
            # The same bytes, the branch to another place of it: not the same function.
            "eqdestroy___first_u6": (HOOK, [*HOOK_RELOCS[:2], (12, R_RISCV_BRANCH, 14), (16, R_RISCV_RVC_JUMP, 14)]),
            # A table holds this one's address, and `lui` + `addi` take that one's.
            "callback__first_u4": (CALLER, []),
            "passed__first_u7": (CALLER, []),
            "passes__first_u8": (
                bytes(8),
                [(0, R_RISCV_HI20, "passed__first_u7"), (0, R_RISCV_RELAX, None), (4, R_RISCV_LO12_I, "passed__first_u7"), (4, R_RISCV_RELAX, None)],
            ),
            # The address of a label of its own (a computed goto's).
            "labels__first_u9": (HOOK, [*HOOK_RELOCS, (0, R_RISCV_HI20, 18)]),
        },
        {".data.NTIv2__first_": ["eqdestroy___first_u2"], ".data.table_first": ["callback__first_u4"]},
    )
    second = riscv_object(
        {
            "eqdestroy___second_u1": (HOOK, HOOK_RELOCS),
            "add__second_u3": caller("eqdestroy___second_u1"),
            "callback__second_u4": (CALLER, []),
            "passed__second_u7": (CALLER, []),
            "labels__second_u9": (HOOK, [*HOOK_RELOCS, (0, R_RISCV_HI20, 18)]),
        },
        {".data.table_second": ["callback__second_u4"]},
    )
    hot = riscv_object({"eqdestroy___hot_u1": (HOOK, HOOK_RELOCS)})
    return [("@m..@sfirst.nim.c.obj", first), ("@m..@ssecond.nim.c.obj", second), ("@m..@shot.nim.c.obj", hot)]


def test_riscv_calls_and_labels_are_read_for_what_they_are():
    tool = load_tool()
    groups, candidates, objects = tool.plan(riscv_members(), keep=["@shot.nim.c"])
    assert all(obj.machine == EM_RISCV for obj in objects)
    assert "eqdestroy___hot_u1" not in candidates
    by_first = {group[0]: group for group in groups}
    # The hook: a call, a note to the linker and two branches to a label of
    # its own; one copy held by a type descriptor.
    assert by_first["eqdestroy___first_u1"] == ["eqdestroy___first_u1", "eqdestroy___first_u2", "eqdestroy___second_u1"]
    # Calls to copies of one function are the same call.
    assert by_first["add__first_u3"] == ["add__first_u3", "add__second_u3"]
    # A table's callbacks, a function another takes the address of with
    # `lui` + `addi` (so its twin in the other object has nothing to fold
    # with), a function that takes the address of a label of its own, the
    # hook's bytes with the branch to another place: none of them.
    assert len(groups) == 2
    taken = tool.taken_addresses(objects, candidates)
    assert taken == {"callback__first_u4", "callback__second_u4", "passed__first_u7", "labels__first_u9", "labels__second_u9"}
