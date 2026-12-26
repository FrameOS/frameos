from __future__ import annotations

import importlib.util
import shutil
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/tools/drop_nim_dead_checks.py, which build_nim.sh runs over
# the nimcache: the error check Nim writes after a call goes where the callee
# provably cannot set the error flag (nothing it reaches raises, makes an
# indirect call or calls C that could run Nim), and the flag cannot be pending
# from an earlier call Nim wrote no check after. About 22 KB of the firmware
# (2026-11-24). Checked here on a small nimcache shaped like Nim's output.

REPO_ROOT = Path(__file__).resolve().parents[4]
TOOL = REPO_ROOT / "embedded" / "esp32" / "tools" / "drop_nim_dead_checks.py"
BUILD_NIM = REPO_ROOT / "embedded" / "esp32" / "build_nim.sh"

NIMBASE = """\
typedef long NI;
typedef unsigned char NIM_BOOL;
#define NIM_TRUE 1
#define NIM_FALSE 0
#define NIM_NIL 0
#define NIM_UNLIKELY(x) __builtin_expect(x, 0)
#define N_NIMCALL(rettype, name) rettype name
#define N_INLINE(rettype, name) static inline rettype name
#define N_LIB_PRIVATE
extern NIM_BOOL nimInErrorMode__system_u1;
static inline NIM_BOOL* nimErrorFlag(void) { return &nimInErrorMode__system_u1; }
"""

# The runtime: raiseExceptionAux sets the flag; a raise goes through it.
SYSTEM = """\
#include "nimbase.h"
#include <stdlib.h>
NIM_BOOL nimInErrorMode__system_u1;
N_LIB_PRIVATE N_NIMCALL(void, raiseExceptionAux__system_u2)(void* e_p0) {
\tnimInErrorMode__system_u1 += ((NI)1);
}
N_LIB_PRIVATE N_NIMCALL(void, raiseOverflow)(void) {
\traiseExceptionAux__system_u2(NIM_NIL);
}
N_LIB_PRIVATE N_NIMCALL(void, dealloc)(void* p_p0) {
\tfree(p_p0);
}
"""

# A module: a destroy that only frees (clean), a destroy that calls itself
# (clean: recursion is no raise), a proc that may raise (dirty), a proc that
# calls C nothing proves (dirty), and the callers.
MODULE = """\
#include "nimbase.h"
#include <stdio.h>
#include <stdlib.h>
N_LIB_PRIVATE N_NIMCALL(void, raiseOverflow)(void);
N_LIB_PRIVATE N_NIMCALL(void, dealloc)(void* p_p0);
extern void opaque(void);
typedef struct Node { struct Node* next; } Node;
N_LIB_PRIVATE N_NIMCALL(void, eqdestroy___m_u1)(Node* dest_p0) {
\tif (dest_p0 == NIM_NIL) return;
\teqdestroy___m_u1(dest_p0->next);
\tdealloc(dest_p0);
}
N_LIB_PRIVATE N_NIMCALL(NI, mayRaise__m_u2)(NI x_p0) {
\tif (x_p0 > 100) { raiseOverflow(); return 0; }
\treturn x_p0 + 1;
}
N_LIB_PRIVATE N_NIMCALL(void, callsC__m_u3)(void) {
\topaque();
}
N_LIB_PRIVATE N_NIMCALL(NI, straight__m_u4)(Node* a_p0, NI x_p1) {
\tNI result;
NIM_BOOL* nimErr_;
{nimErr_ = nimErrorFlag();
\tresult = mayRaise__m_u2(x_p1);
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\teqdestroy___m_u1(a_p0);
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\tresult = mayRaise__m_u2(result);
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\t}BeforeRet_: ;
\treturn result;
}
N_LIB_PRIVATE N_NIMCALL(NI, pending__m_u5)(Node* a_p0) {
\tNI result;
NIM_BOOL* nimErr_;
{nimErr_ = nimErrorFlag();
\tresult = 0;
\tcallsC__m_u3();
\teqdestroy___m_u1(a_p0);
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\tresult = 1;
\t}BeforeRet_: ;
\treturn result;
}
N_LIB_PRIVATE N_NIMCALL(NI, joined__m_u6)(Node* a_p0, NI x_p1) {
\tNI result;
NIM_BOOL* nimErr_;
{nimErr_ = nimErrorFlag();
\tresult = 0;
\tif (!(x_p1 > 0)) goto LA2_;
\tcallsC__m_u3();
LA2_: ;
\teqdestroy___m_u1(a_p0);
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\tresult = 2;
\t}BeforeRet_: ;
\treturn result;
}
N_LIB_PRIVATE N_NIMCALL(NI, quietJoin__m_u7)(Node* a_p0, NI x_p1) {
\tNI result;
NIM_BOOL* nimErr_;
{nimErr_ = nimErrorFlag();
\tresult = 0;
\tif (!(x_p1 > 0)) goto LA2_;
\tresult = mayRaise__m_u2(x_p1);
\tif (NIM_UNLIKELY(*nimErr_)) goto LA1_;
LA2_: ;
\teqdestroy___m_u1(a_p0);
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\tresult = result + 3;
\t{
\t\tLA1_:;
\t}
\t{
\t\tNode* b = NIM_NIL;
\t\teqdestroy___m_u1(b);
\t\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\t\tresult = result + 4;
\t}
\t}BeforeRet_: ;
\treturn result;
}
"""

CALLS_C = """\
#include "nimbase.h"
void opaque(void) {}
"""


def load_tool():
    spec = importlib.util.spec_from_file_location("drop_nim_dead_checks", TOOL)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def write_nimcache(root: Path) -> Path:
    nimcache = root / "nimcache"
    nimcache.mkdir()
    (nimcache / "nimbase.h").write_text(NIMBASE)
    (nimcache / "system.c").write_text(SYSTEM)
    (nimcache / "m.c").write_text(MODULE)
    return nimcache


def checks_after(source: str, callee_line: str) -> list[bool]:
    """For each occurrence of `callee_line`, whether a check follows it."""
    lines = source.split("\n")
    return [
        "NIM_UNLIKELY(*nimErr_)" in lines[i + 1]
        for i, line in enumerate(lines)
        if line.strip() == callee_line
    ]


def test_build_nim_runs_the_pass():
    assert TOOL.is_file(), f"missing {TOOL}"
    assert "tools/drop_nim_dead_checks.py" in BUILD_NIM.read_text()


def test_what_cannot_raise_is_found(tmp_path: Path):
    nimcache = write_nimcache(tmp_path)
    tool = load_tool()
    files = {path: path.read_text().split("\n") for path in sorted(nimcache.glob("*.c"))}
    clean = tool.clean_functions(files)
    # Frees, and calls itself: clean. Reaches a raise, or C: dirty.
    assert "eqdestroy___m_u1" in clean and "dealloc" in clean
    assert "mayRaise__m_u2" not in clean and "raiseOverflow" not in clean
    assert "callsC__m_u3" not in clean
    assert "straight__m_u4" not in clean


def test_only_dead_checks_go(tmp_path: Path):
    nimcache = write_nimcache(tmp_path)
    dropped = load_tool().drop(nimcache)
    source = (nimcache / "m.c").read_text()
    body = lambda name: source.split(name + ")(")[1].split("\nN_LIB_PRIVATE")[0]  # noqa: E731
    # After the clean destroy, between two checks: gone. After a call that may
    # raise: kept.
    straight = body("straight__m_u4")
    assert checks_after(straight, "eqdestroy___m_u1(a_p0);") == [False]
    assert checks_after(straight, "result = mayRaise__m_u2(x_p1);") == [True]
    assert checks_after(straight, "result = mayRaise__m_u2(result);") == [True]
    # A call Nim writes no check after came first: the flag may be pending, and
    # the check after the destroy is the one that sees it.
    assert checks_after(body("pending__m_u5"), "eqdestroy___m_u1(a_p0);") == [True]
    # Joined by a path that passed such a call: kept.
    assert checks_after(body("joined__m_u6"), "eqdestroy___m_u1(a_p0);") == [True]
    # Joined only by paths through checks: gone; after the error label (the
    # flag is set there): kept.
    quiet = body("quietJoin__m_u7")
    assert checks_after(quiet, "eqdestroy___m_u1(a_p0);") == [False]
    assert checks_after(quiet, "eqdestroy___m_u1(b);") == [True]
    assert sum(dropped.values()) == 2
    # Nothing left to drop the second time.
    assert sum(load_tool().drop(nimcache).values()) == 0


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.parametrize("optimization", ["-O0", "-O2"])
def test_the_program_does_what_it_did(tmp_path: Path, optimization: str):
    nimcache = write_nimcache(tmp_path)
    (nimcache / "c.c").write_text(CALLS_C)
    main = (
        '#include <stdio.h>\n#include <stdlib.h>\n#include "nimbase.h"\n'
        "typedef struct Node { struct Node* next; } Node;\n"
        "NI straight__m_u4(Node*, NI); NI pending__m_u5(Node*); NI joined__m_u6(Node*, NI);\n"
        "NI quietJoin__m_u7(Node*, NI);\n"
        "static Node* list(int n) { Node* h = 0; while (n--) { Node* x = malloc(sizeof(Node)); x->next = h; h = x; } return h; }\n"
        "static void run(NI value) { printf(\"%ld %d|\", value, nimInErrorMode__system_u1); nimInErrorMode__system_u1 = 0; }\n"
        "int main(void) {\n"
        "  run(straight__m_u4(list(3), 5)); run(straight__m_u4(list(2), 100)); run(straight__m_u4(list(2), 500));\n"
        "  run(pending__m_u5(list(1))); run(joined__m_u6(list(1), 1));\n"
        "  run(quietJoin__m_u7(list(2), 1)); run(quietJoin__m_u7(list(1), 0)); run(quietJoin__m_u7(list(1), 500));\n"
        "  printf(\"\\n\");\n"
        "  return 0;\n}\n"
    )

    def build_and_run(name: str) -> str:
        (nimcache / "main.c").write_text(main)
        binary = tmp_path / name
        compiled = subprocess.run(
            ["cc", "-std=gnu17", "-w", optimization, "-I", str(nimcache), *sorted(map(str, nimcache.glob("*.c"))),
             "-o", str(binary)],
            capture_output=True,
            text=True,
        )
        assert compiled.returncode == 0, compiled.stderr
        return subprocess.run([str(binary)], capture_output=True, text=True).stdout

    before = build_and_run("before")
    assert before == "7 0|0 1|0 1|1 0|2 0|9 0|7 0|0 1|\n"
    load_tool().drop(nimcache)
    assert build_and_run("after") == before


def test_a_proc_field_is_never_the_c_library(tmp_path: Path):
    # A proc field is called as `s->log(...)` / `(*s).log(...)`: an indirect
    # call whatever the field's name, never libm's `log`.
    tool = load_tool()
    source = tmp_path / "@mfield.nim.c"
    source.write_text(
        '#include "nimbase.h"\n'
        "typedef struct { void (*log)(double); } tyObject_Logger;\n"
        "N_LIB_PRIVATE N_NIMCALL(void, viaField__f_u1)(tyObject_Logger* s_p0) {\n"
        "\ts_p0->log(1.0);\n"
        "}\n"
        "N_LIB_PRIVATE N_NIMCALL(void, viaDeref__f_u2)(tyObject_Logger* s_p0) {\n"
        "\t(*s_p0).log(1.0);\n"
        "}\n"
        "N_LIB_PRIVATE N_NIMCALL(double, libm__f_u3)(double x_p0) {\n"
        "\treturn log(x_p0);\n"
        "}\n"
    )
    clean = tool.clean_functions({source: source.read_text().split("\n")})
    assert "viaField__f_u1" not in clean and "viaDeref__f_u2" not in clean
    assert "libm__f_u3" in clean


# Making an object: the allocator ends in a function that never returns, a
# ref count's increment and the header's sum carry overflow checks that cannot
# fire, and none of them leaves a flag for the check after `nimNewObj`.
ALLOCATING = """\
#include "nimbase.h"
#include <stdlib.h>
N_LIB_PRIVATE N_NIMCALL(void, raiseOverflow)(void);
extern void* fos_nim_heap_calloc(unsigned count, unsigned size);
extern NIM_BOOL fos_nim_release_emergency_reserve(unsigned need);
extern void fos_nim_fatal_oom(unsigned size);
typedef struct Thing { NI rc; NI value; } Thing;
N_LIB_PRIVATE N_NIMCALL(void, raiseOutOfMem__system_u9)(void) {
\trawWrite(stderr, "out of memory\\012");
\texit(((int)1));
}
N_LIB_PRIVATE N_NIMCALL(void*, alloc0Impl__system_u8)(NI size_p0) {
\tvoid* result;
\tresult = fos_nim_heap_calloc(size_p0, 1);
\tif (result == NIM_NIL && fos_nim_release_emergency_reserve(size_p0)) result = fos_nim_heap_calloc(size_p0, 1);
\tif (result == NIM_NIL) {
\t\tfos_nim_fatal_oom(size_p0);
\t\traiseOutOfMem__system_u9();
\t}
\treturn result;
}
N_LIB_PRIVATE N_NIMCALL(void*, nimNewObj)(NI size_p0, NI alignment_p1) {
\tvoid* result;
\tNI s_1;
{\tif (nimAddInt(size_p0, 8, &s_1)) { raiseOverflow(); goto BeforeRet_;
\t};
\tresult = alloc0Impl__system_u8(s_1);
\t}BeforeRet_: ;
\treturn result;
}
N_LIB_PRIVATE N_NIMCALL(void, nimIncRef)(void* p_p0) {
\tNI T1_;
{\tif (nimAddInt((*((Thing*) (p_p0))).rc, ((NI)16), &T1_)) { raiseOverflow(); goto BeforeRet_;
\t};
\t(*((Thing*) (p_p0))).rc = T1_;
\t}BeforeRet_: ;
}
N_LIB_PRIVATE N_NIMCALL(Thing*, newThing__a_u1)(void) {
\tThing* result;
NIM_BOOL* nimErr_;
{nimErr_ = nimErrorFlag();
\tresult = (Thing*) nimNewObj(sizeof(Thing), NIM_ALIGNOF(Thing));
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\tnimIncRef(result);
\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;
\t}BeforeRet_: ;
\treturn result;
}
"""


def write_allocating(root: Path, text: str = ALLOCATING) -> Path:
    nimcache = root / "nimcache"
    nimcache.mkdir()
    (nimcache / "system.c").write_text(SYSTEM)
    (nimcache / "a.c").write_text(text)
    return nimcache


def test_making_an_object_cannot_raise(tmp_path: Path):
    nimcache = write_allocating(tmp_path)
    tool = load_tool()
    files = {path: path.read_text().split("\n") for path in sorted(nimcache.glob("*.c"))}
    clean = tool.clean_functions(files)
    assert {"alloc0Impl__system_u8", "nimNewObj", "nimIncRef", "newThing__a_u1"} <= clean
    assert "raiseOverflow" not in clean
    dropped = tool.drop(nimcache)
    source = (nimcache / "a.c").read_text()
    assert checks_after(source, "result = (Thing*) nimNewObj(sizeof(Thing), NIM_ALIGNOF(Thing));") == [False]
    assert checks_after(source, "nimIncRef(result);") == [False]
    assert sum(dropped.values()) == 2


def test_an_object_of_a_size_only_known_running_stops_the_build(tmp_path: Path):
    # The overflow check in nimNewObj cannot fire for a type's size; for a
    # number a caller worked out it can, and then the check after it is live.
    nimcache = write_allocating(
        tmp_path, ALLOCATING.replace("nimNewObj(sizeof(Thing), NIM_ALIGNOF(Thing))", "nimNewObj(n_p0, ((NI)8))"))
    with pytest.raises(SystemExit, match="a nimNewObj whose size is not a type's"):
        load_tool().drop(nimcache)
    assert "nimNewObj(n_p0, ((NI)8));\n\tif (NIM_UNLIKELY(*nimErr_))" in (nimcache / "a.c").read_text()


def test_an_out_of_memory_that_returns_stops_the_build(tmp_path: Path):
    nimcache = write_allocating(tmp_path, ALLOCATING.replace("\texit(((int)1));\n", ""))
    with pytest.raises(SystemExit, match="does not end in exit"):
        load_tool().drop(nimcache)


def test_a_proc_with_an_attribute_is_a_definition(tmp_path: Path):
    # A proc with `codegenDecl` is written without Nim's macros, and one
    # marked {.hotLoop.} starts with GCC's optimize attribute, whose arguments
    # are strings. Until 2026-12-26 that was no definition to this pass: the
    # firmware's packers, dithers and color fits kept every check, and each
    # caller kept the check after calling one.
    tool = load_tool()
    hot = (
        '__attribute__((optimize("O2", "forward-propagate", "tree-tail-merge", '
        '"move-loop-invariants", "caller-saves", "tree-dominator-opts")))'
    )
    assert tool.definition(f"{hot} void fill__p_u1(Node* image_p0, NI len_p1) {{") == "fill__p_u1"
    assert tool.definition(f"static inline {hot} NU8* row__p_u2(void) {{") == "row__p_u2"
    assert tool.definition("__attribute__((cold)) void rare__p_u3(void) {") == "rare__p_u3"
    assert tool.definition(f"{hot} void fill__p_u1(Node* image_p0, NI len_p1);") is None
    source = tmp_path / "@mloops.nim.c"
    source.write_text(
        '#include "nimbase.h"\n'
        "typedef struct Node { struct Node* next; } Node;\n"
        "N_LIB_PRIVATE N_NIMCALL(void, eqdestroy___m_u1)(Node* dest_p0) {\n"
        "\tif (dest_p0 == NIM_NIL) return;\n"
        "}\n"
        f"{hot} void fill__p_u1(Node* image_p0, NI len_p1) {{\n"
        "NIM_BOOL* nimErr_;\n"
        "{nimErr_ = nimErrorFlag();\n"
        "\teqdestroy___m_u1(image_p0);\n"
        "\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;\n"
        "\t}BeforeRet_: ;\n"
        "}\n"
        "N_LIB_PRIVATE N_NIMCALL(void, caller__p_u4)(Node* image_p0) {\n"
        "NIM_BOOL* nimErr_;\n"
        "{nimErr_ = nimErrorFlag();\n"
        "\tfill__p_u1(image_p0, ((NI)1));\n"
        "\tif (NIM_UNLIKELY(*nimErr_)) goto BeforeRet_;\n"
        "\t}BeforeRet_: ;\n"
        "}\n"
    )
    assert "fill__p_u1" in tool.clean_functions({source: source.read_text().split("\n")})
    dropped = tool.drop(tmp_path)
    assert dropped == {"eqdestroy___m_u1": 1, "fill__p_u1": 1}
    assert "NIM_UNLIKELY" not in source.read_text()
