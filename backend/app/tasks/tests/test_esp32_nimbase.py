from __future__ import annotations

import difflib
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/components/frameos_nim/fos_nimbase.h, the firmware's end to
# Nim's nimbase.h (build_nim.sh), and src/embedded/patched_excpt.nim, the error
# flag it reads: the check after a call that can raise loads a word and not a
# byte, a zeroing of a size known when compiling is one GCC can see, and a
# raise hands over its file and line without its proc's name. About 50 KB of
# the firmware (docs/esp32-image-size.md). Checked here on C shaped
# like Nim's output, compiled as the firmware is and without optimization.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
HEADER = ESP32_DIR / "components" / "frameos_nim" / "fos_nimbase.h"
BUILD_NIM = ESP32_DIR / "build_nim.sh"
PATCHED = REPO_ROOT / "frameos" / "src" / "embedded" / "patched_excpt.nim"
CONFIG = REPO_ROOT / "frameos" / "config.nims"

NIMBASE = """\
#ifndef NIMBASE_H
#define NIMBASE_H
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
typedef bool NIM_BOOL;
typedef uint32_t NU32;
typedef long NI;
typedef long long NI64;
typedef const char* NCSTRING;
#define NIM_TRUE true
#define NIM_FALSE false
#define NIM_UNLIKELY(x) __builtin_expect(x, 0)
#define N_INLINE(rettype, name) inline rettype name
#define N_NIMCALL(rettype, name) rettype name
#define N_NOINLINE(rettype, name) rettype __attribute__((noinline)) name
#define N_LIB_PRIVATE __attribute__((visibility("hidden")))
#endif
"""

PROGRAM = """\
#include "nimbase.h"
#include <stdio.h>
N_LIB_PRIVATE NU32 nimInErrorMode__system_u1;
static int runtimeZeroes;
static N_INLINE(NIM_BOOL*, nimErrorFlag)(void);
static N_INLINE(void, nimZeroMem)(void* p_p0, NI size_p1);
static N_INLINE(NIM_BOOL*, nimErrorFlag)(void) {
\tNIM_BOOL* result;
\tresult = ((NIM_BOOL*) ((&nimInErrorMode__system_u1)));
\treturn result;
}
static N_INLINE(void, nimZeroMem)(void* p_p0, NI size_p1) {
\truntimeZeroes += 1;
\tmemset(p_p0, 0, (size_t)size_p1);
}
static NCSTRING raisedProc = "none";
static NCSTRING raisedFile;
static NI raisedLine;
N_LIB_PRIVATE N_NIMCALL(void, raiseExceptionEx)(void* e_p0, NCSTRING ename_p1, NCSTRING procname_p2, NCSTRING filename_p3, NI line_p4);
N_LIB_PRIVATE N_NIMCALL(void, raiseExceptionEx)(void* e_p0, NCSTRING ename_p1, NCSTRING procname_p2, NCSTRING filename_p3, NI line_p4) {
\traisedProc = procname_p2;
\traisedFile = filename_p3;
\traisedLine = line_p4;
}
static N_NIMCALL(NI, mayRaise__m_u2)(NI x_p0) {
\tif (x_p0 > 100) nimInErrorMode__system_u1 = ((NU32)1);
\treturn x_p0 + 1;
}
N_LIB_PRIVATE N_NIMCALL(NI, caught__m_u3)(NI x_p0) {
\tNI result;
NIM_BOOL* nimErr_;
{nimErr_ = nimErrorFlag();
\tresult = mayRaise__m_u2(x_p0);
\tif (NIM_UNLIKELY(*nimErr_)) goto LA1_;
\tresult = mayRaise__m_u2(result);
\tif (NIM_UNLIKELY(*nimErr_)) goto LA1_;
\t}
\treturn result;
\tLA1_: ;
\t*nimErr_ = NIM_FALSE;
\treturn -1;
}
%(types)s
int main(void) {
\tint bad = 0;
\tif (caught__m_u3(1) != 3 || caught__m_u3(100) != -1 || caught__m_u3(500) != -1) bad |= 1;
\t/* cleared whole: the next call is checked against a flag that is down */
\tif (nimInErrorMode__system_u1 != 0 || caught__m_u3(5) != 7) bad |= 2;
%(checks)s
\tunsigned char some[64];
\tmemset(some, 0xAA, sizeof some);
\tvolatile NI size = 21;
\tnimZeroMem((void*)(some + 1), size);
\tif (runtimeZeroes != 1 || some[0] != 0xAA || some[1] != 0 || some[21] != 0 || some[22] != 0xAA) bad |= 8;
\tif (size > 0) nimZeroMem((void*)(some), 4); else bad |= 16;
\tif (some[0] != 0 || runtimeZeroes != 1) bad |= 32;
\traiseExceptionEx((void*)some, "ValueError", "aProc", "file.nim", ((NI)12));
\tif (raisedProc != 0 || strcmp(raisedFile, "file.nim") != 0 || raisedLine != 12) bad |= 64;
\tprintf("%%d\\n", bad);
\treturn bad;
}
"""

# Every size Nim's types come in, at an address no more aligned than a byte.
SIZES = [1, 2, 3, 4, 5, 7, 8, 9, 12, 15, 16, 17, 20, 24, 36, 48]


def write_program(root: Path) -> Path:
    (root / "nimbase.h").write_text(NIMBASE + f'#include "{HEADER}"\n')
    types = "\n".join(f"typedef struct {{ unsigned char b[{n}]; }} ty{n};" for n in SIZES)
    checks = "\n".join(
        f"\t{{ struct {{ unsigned char before; ty{n} v; unsigned char after; }} g; memset(&g, 0xAA, sizeof g);\n"
        f"\tnimZeroMem((void*)(&g.v), sizeof(ty{n}));\n"
        f"\tfor (int i = 0; i < {n}; i++) if (g.v.b[i]) bad |= 4;\n"
        f"\tif (g.before != 0xAA || g.after != 0xAA) bad |= 4; }}"
        for n in SIZES
    )
    source = root / "m.c"
    source.write_text(PROGRAM % {"types": types, "checks": checks})
    return source


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.parametrize("optimization", ["-O0", "-Os", "-O2"])
def test_the_flag_and_the_zeroes_are_what_nim_wrote(tmp_path: Path, optimization: str):
    source = write_program(tmp_path)
    binary = tmp_path / "m"
    compiled = subprocess.run(
        ["cc", "-std=gnu17", optimization, "-fno-strict-aliasing", "-w", str(source), "-o", str(binary)],
        capture_output=True,
        text=True,
    )
    assert compiled.returncode == 0, compiled.stderr
    run = subprocess.run([str(binary)], capture_output=True, text=True)
    assert run.stdout == "0\n"


def test_the_build_puts_the_header_in_force():
    build = BUILD_NIM.read_text()
    assert "echo '#include \"../fos_nimbase.h\"' >> \"$NIMCACHE/nimbase.h\"" in build
    assert 'patchFile("stdlib", "excpt", "src/embedded/patched_excpt")' in CONFIG.read_text()
    # The macro reads four bytes: the build has to refuse a flag of one.
    assert "NU32 nimInErrorMode__" in build


def test_the_flag_is_never_counted():
    """`*nimErr_ = NIM_FALSE` clears the word's low byte alone."""
    code = [line.split("#")[0] for line in PATCHED.read_text().splitlines()]
    uses = [line.strip() for line in code if "nimInErrorMode" in line]
    assert uses == [
        "var nimInErrorMode {.threadvar.}: uint32",
        "result = cast[ptr bool](addr(nimInErrorMode))",
        "if nimInErrorMode != 0'u32 and currException != nil:",
        "nimInErrorMode = 1'u32",
        "nimInErrorMode = 1'u32",
    ]


@pytest.mark.skipif(shutil.which("nim") is None, reason="no Nim on PATH")
def test_nothing_else_of_nims_module_changed(tmp_path: Path):
    dump = subprocess.run(
        ["nim", "--hints:off", "dump", "--dump.format:json", "dummy"], capture_output=True, text=True, cwd=tmp_path
    )
    lib = Path(json.loads(dump.stdout)["libpath"])
    if not re.search(r"Version 2\.2\.", subprocess.run(["nim", "--version"], capture_output=True, text=True).stdout):
        pytest.skip("another Nim than the firmware's")
    stock = (lib / "system" / "excpt.nim").read_text().splitlines()
    ours = PATCHED.read_text().splitlines()
    ours = ours[ours.index("#", ours.index("")) :]  # past the copy's own header
    gone = [line[2:].strip() for line in difflib.ndiff(stock, ours) if line.startswith("- ")]
    assert gone == [
        "import stacktraces",
        "var nimInErrorMode {.threadvar.}: bool",
        "result = addr(nimInErrorMode)",
        "if nimInErrorMode and currException != nil:",
        "inc nimInErrorMode",
        "if procname != nil and filename != nil:",
        "e.trace.add StackTraceEntry(procname: procname, filename: filename, line: line)",
        "inc nimInErrorMode",
    ]
