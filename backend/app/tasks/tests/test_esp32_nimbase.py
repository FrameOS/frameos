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
# byte, and a zeroing of a size known when compiling is one GCC can see. About
# 45 KB of the firmware (docs/esp32-image-size.md). Checked here on C shaped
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
typedef int64_t NI64;
typedef uint64_t NU64;
#define NIM_TRUE true
#define NIM_FALSE false
#define NIM_UNLIKELY(x) __builtin_expect(x, 0)
#define N_INLINE(rettype, name) inline rettype name
#define N_NOINLINE(rettype, name) rettype __attribute__((__noinline__)) name
#define N_NIMCALL(rettype, name) rettype name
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
        "if localRaiseHook != nil:",
        "if not localRaiseHook(e): return",
        "if globalRaiseHook != nil:",
        "if not globalRaiseHook(e): return",
        "inc nimInErrorMode",
        "inc nimInErrorMode",
    ]


def test_nothing_sets_a_raise_hook():
    # The firmware's `raise` does not ask them (patched_excpt.nim): one set
    # would be called on a Pi and never on an ESP32.
    for folder in (REPO_ROOT / "frameos" / "src", REPO_ROOT / "frameos" / "pixie" / "src"):
        for path in folder.rglob("*.nim"):
            if path != PATCHED:
                assert not re.search(r"\b(?:local|global)RaiseHook\b", path.read_text(errors="replace")), path


# A failed check's raisers, as Nim declares, defines and calls them, and the
# three the header sends the calls to.
RAISERS = """\
#include "nimbase.h"
#include <stdio.h>
static int raised, asked;
N_LIB_PRIVATE N_NOINLINE(void, raiseIndexError2)(NI i_p0, NI n_p1);
N_LIB_PRIVATE N_NOINLINE(void, raiseIndexError4)(NI l1_p0, NI h1_p1, NI h2_p2);
N_LIB_PRIVATE N_NOINLINE(void, raiseRangeErrorI)(NI64 i_p0, NI64 a_p1, NI64 b_p2);
N_LIB_PRIVATE N_NOINLINE(void, raiseRangeErrorU)(NU64 i_p0, NU64 a_p1, NU64 b_p2);
N_LIB_PRIVATE N_NOINLINE(void, raiseFieldErrorStr)(const char* f_p0, const char* discVal_p1);
N_LIB_PRIVATE N_NOINLINE(void, raiseIndexError2)(NI i_p0, NI n_p1) {
\traised += 100000;
}
N_LIB_PRIVATE N_NOINLINE(void, raiseIndexError4)(NI l1_p0, NI h1_p1, NI h2_p2) {
\traised += 100000;
}
N_LIB_PRIVATE N_NOINLINE(void, raiseRangeErrorI)(NI64 i_p0, NI64 a_p1, NI64 b_p2) {
\traised += 100000;
}
N_LIB_PRIVATE N_NOINLINE(void, raiseRangeErrorU)(NU64 i_p0, NU64 a_p1, NU64 b_p2) {
\traised += 100000;
}
N_LIB_PRIVATE N_NOINLINE(void, raiseFieldErrorStr)(const char* f_p0, const char* discVal_p1) {
\traised += 100000;
}
N_LIB_PRIVATE N_NOINLINE(void, fosIndexDefect)(void) {
\traised += 1;
}
N_LIB_PRIVATE N_NOINLINE(void, fosRangeDefect)(void) {
\traised += 100;
}
N_LIB_PRIVATE N_NOINLINE(void, fosFieldDefect)(void) {
\traised += 10000;
}
static const char* reprDiscriminant(NI kind) {
\tasked += 1;
\treturn "kind";
}
int main(void) {
\tvolatile NI i = 7;
\tif (i > 3) { raiseIndexError2(i, 3); }
\tif (i > 3) { raiseIndexError4(i, 0, 3); }
\tif (i > 3) { raiseRangeErrorI(((NI64)i), ((NI64)0), ((NI64)3)); }
\tif (i > 3) { raiseRangeErrorU(((NU64)i), ((NU64)0), ((NU64)3)); }
\tif (i > 3) { raiseFieldErrorStr("field 'x' is not accessible", reprDiscriminant(i)); }
\tprintf("%d %d\\n", raised, asked);
\treturn 0;
}
"""


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.parametrize("optimization", ["-O0", "-Os"])
def test_a_failed_check_raises_without_its_values(tmp_path: Path, optimization: str):
    (tmp_path / "nimbase.h").write_text(NIMBASE + f'#include "{HEADER}"\n')
    source = tmp_path / "r.c"
    source.write_text(RAISERS)
    binary = tmp_path / "r"
    compiled = subprocess.run(
        ["cc", "-std=gnu17", optimization, "-w", str(source), "-o", str(binary)], capture_output=True, text=True
    )
    # Nim's own declarations and definitions are still its procs' (a macro
    # taken there does not compile), and every call went to ours: two index
    # checks, two range checks, one field check, the discriminant's text never
    # made.
    assert compiled.returncode == 0, compiled.stderr
    assert subprocess.run([str(binary)], capture_output=True, text=True).stdout == "10202 0\n"


def test_the_raisers_are_the_ones_the_build_looks_for():
    header = HEADER.read_text()
    replaced = dict(re.findall(r"^#define (raise\w+)\(.*\) (fos\w+Defect)\(\)$", header, re.M))
    assert replaced == {
        "raiseIndexError2": "fosIndexDefect",
        "raiseIndexError4": "fosIndexDefect",
        "raiseRangeErrorI": "fosRangeDefect",
        "raiseRangeErrorU": "fosRangeDefect",
        "raiseFieldErrorStr": "fosFieldDefect",
    }
    patched = PATCHED.read_text()
    build = BUILD_NIM.read_text()
    for ours, kind in (("fosIndexDefect", "IndexDefect"), ("fosRangeDefect", "RangeDefect"), ("fosFieldDefect", "FieldDefect")):
        # The same Defect as Nim's raiser, so what catches one catches it.
        assert re.search(rf"proc {ours}\(\) {{\.exportc, noinline\.}} =\n  sysFatal\({kind}, \"", patched)
        assert f"'{ours})(void)'" in build
    # The three with the most checks are the ones a renamed raiser would cost.
    for nims in ("raiseIndexError2", "raiseRangeErrorI", "raiseFieldErrorStr"):
        assert f"'{nims})(" in build


# Nim's own checks, in a program built as the firmware's Nim is (ORC, goto
# exceptions, the patched excpt, the header at the end of nimbase.h).
DEFECTS = """\
type
  Kind = enum kA, kB
  Thing = object
    case kind: Kind
    of kA: a: int
    of kB: b: string
  Small = range[0 .. 9]

proc at(s: seq[int], i: int): int = s[i]
proc small(x: int): Small = Small(x)
proc field(t: Thing): int = t.a
proc slice(s: seq[int], a, b: int): seq[int] = s[a .. b]

template says(kind: typedesc, body: untyped) =
  try:
    body
    echo "nothing raised"
  except kind as e:
    echo $kind, ": ", e.msg

var s = @[1, 2, 3]
var n = 7
says(IndexDefect): discard at(s, n)
says(RangeDefect): discard small(n * 100)
says(FieldDefect): discard field(Thing(kind: kB, b: "x"))
says(IndexDefect): discard slice(s, 1, n)
try:
  discard at(s, n)
except Defect:
  echo "caught as a Defect"
echo at(s, 1), " ", small(n - 2)
"""


@pytest.mark.skipif(shutil.which("nim") is None or shutil.which("cc") is None, reason="no Nim or no C compiler on PATH")
def test_nims_own_checks_still_raise_and_are_caught(tmp_path: Path):
    if not re.search(r"Version 2\.2\.", subprocess.run(["nim", "--version"], capture_output=True, text=True).stdout):
        pytest.skip("another Nim than the firmware's")
    (tmp_path / "d.nim").write_text(DEFECTS)
    (tmp_path / "d.nims").write_text(f'patchFile("stdlib", "excpt", "{PATCHED.with_suffix("")}")\n')
    nimcache = tmp_path / "nimcache"
    generated = subprocess.run(
        ["nim", "c", "--hints:off", "--warnings:off", "--mm:orc", "--exceptions:goto", "--threads:off", "-d:release",
         "--compileOnly", f"--nimcache:{nimcache}", "d.nim"],
        capture_output=True,
        text=True,
        cwd=tmp_path,
    )
    assert generated.returncode == 0, generated.stdout + generated.stderr
    dump = subprocess.run(
        ["nim", "--hints:off", "dump", "--dump.format:json", "dummy"], capture_output=True, text=True, cwd=tmp_path
    )
    nimbase = (Path(json.loads(dump.stdout)["libpath"]) / "nimbase.h").read_text()

    def run(name: str, header: str) -> str:
        (nimcache / "nimbase.h").write_text(nimbase + header)
        binary = tmp_path / name
        compiled = subprocess.run(
            ["cc", "-w", "-O1", "-fno-strict-aliasing", "-I", str(nimcache), *sorted(map(str, nimcache.glob("*.c"))),
             "-o", str(binary), "-lm"],
            capture_output=True,
            text=True,
        )
        assert compiled.returncode == 0, compiled.stderr
        return subprocess.run([str(binary)], capture_output=True, text=True).stdout

    # As Nim wrote it, each message has the values that failed.
    assert run("stock", "").splitlines() == [
        "IndexDefect: index 7 not in 0 .. 2",
        "RangeDefect: value out of range: 700 notin 0 .. 9",
        "FieldDefect: field 'a' is not accessible for type 'Thing' using 'kind = kB'",
        "IndexDefect: index 3 not in 0 .. 2",
        "caught as a Defect",
        "2 5",
    ]
    # In the firmware: the same Defect at the same place, caught the same way.
    assert run("ours", f'#include "{HEADER}"\n').splitlines() == [
        "IndexDefect: index out of bounds",
        "RangeDefect: value out of range",
        "FieldDefect: field not accessible for the object's kind",
        "IndexDefect: index out of bounds",
        "caught as a Defect",
        "2 5",
    ]
