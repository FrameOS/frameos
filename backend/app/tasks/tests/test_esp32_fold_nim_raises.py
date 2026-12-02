from __future__ import annotations

import importlib.util
import shutil
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/tools/fold_nim_raises.py, which build_nim.sh runs over the
# nimcache: `new(T)` becomes one call that reads the size from the type
# header, a raise drops the `name` and `parent` stores raiseExceptionEx and
# the zeroed allocation already make, and a raise with a literal message is
# one call. About 13.6 KB of the firmware (2026-12-02). Checked here on a
# small nimcache shaped like Nim's output: what folds, what must not, and
# that the program prints the same before and after.

REPO_ROOT = Path(__file__).resolve().parents[4]
TOOL = REPO_ROOT / "embedded" / "esp32" / "tools" / "fold_nim_raises.py"
BUILD_NIM = REPO_ROOT / "embedded" / "esp32" / "build_nim.sh"

NIMBASE = """\
#include <stdio.h>
#include <stdlib.h>
#define N_LIB_PRIVATE
#define N_NIMCALL(rettype, name) rettype name
#define NIM_ALIGNOF(x) _Alignof(x)
#define NIM_NIL ((void*)0)
typedef long NI;
typedef short NI16;
typedef char* NCSTRING;
typedef struct TNimTypeV2 TNimTypeV2;
typedef struct RootObj RootObj;
typedef struct NimStringV2 NimStringV2;
typedef struct Exception Exception;
struct TNimTypeV2 { void* destructor; NI size; NI16 align; };
struct RootObj { TNimTypeV2* m_type; };
struct NimStringV2 { NI len; const char* p; };
struct Exception { RootObj Sup; Exception* parent; NCSTRING name; NimStringV2 message; };
typedef struct tyObject_ValueError__v tyObject_ValueError__v;
struct tyObject_ValueError__v { Exception Sup; };
typedef struct tyObject_Node__n tyObject_Node__n;
struct tyObject_Node__n { RootObj Sup; NI value; };
typedef struct tyObject_Odd__o tyObject_Odd__o;
struct tyObject_Odd__o { RootObj Sup; NI value; };
"""

PROTOS = """\
N_LIB_PRIVATE N_NIMCALL(void*, nimNewObj)(NI size_p0, NI alignment_p1);
N_LIB_PRIVATE N_NIMCALL(void, raiseExceptionEx)(Exception* e_p0, NCSTRING ename_p1, NCSTRING procname_p2, NCSTRING filename_p3, NI line_p4);
"""

SYSTEM = (
    '#include "nimbase.h"\n'
    + PROTOS
    + """\
N_LIB_PRIVATE N_NIMCALL(void*, nimNewObj)(NI size_p0, NI alignment_p1) {
\tprintf("alloc %ld %ld\\n", size_p0, alignment_p1);
\treturn calloc(1, size_p0);
}
N_LIB_PRIVATE N_NIMCALL(void, raiseExceptionEx)(Exception* e_p0, NCSTRING ename_p1, NCSTRING procname_p2, NCSTRING filename_p3, NI line_p4) {
\tif (e_p0->name == 0) e_p0->name = ename_p1;
\tprintf("raise %s '%s' parent=%p type=%p at %s %s:%ld\\n", e_p0->name, e_p0->message.p, (void*) e_p0->parent,
\t\t(void*) e_p0->Sup.m_type, procname_p2, filename_p3, line_p4);
}
"""
)

APP = (
    '#include "nimbase.h"\n'
    + PROTOS
    + """\
N_LIB_PRIVATE TNimTypeV2 NTIv2__v_ = {.destructor = 0, .size = sizeof(tyObject_ValueError__v), .align = (NI16) NIM_ALIGNOF(tyObject_ValueError__v), };
N_LIB_PRIVATE TNimTypeV2 NTIv2__n_ = {.destructor = 0, .size = sizeof(tyObject_Node__n), .align = (NI16) NIM_ALIGNOF(tyObject_Node__n), };
N_LIB_PRIVATE TNimTypeV2 NTIv2__o_ = {.destructor = 0, .size = 64, .align = 8, };
static const NimStringV2 TM__app_1 = {7, "too big"};
static const NimStringV2 TM__app_2 = {5, "built"};
N_LIB_PRIVATE N_NIMCALL(NI, newNode)(NI x_p0) {
\ttyObject_Node__n* T1_;
\tT1_ = (tyObject_Node__n*) nimNewObj(sizeof(tyObject_Node__n), NIM_ALIGNOF(tyObject_Node__n));
\t(*T1_).Sup.m_type = (&NTIv2__n_);
\t(*T1_).value = x_p0;
\treturn (*T1_).value + ((*T1_).Sup.m_type == &NTIv2__n_);
}
N_LIB_PRIVATE N_NIMCALL(NI, newOdd)(void) {
\ttyObject_Odd__o* T1_;
\tT1_ = (tyObject_Odd__o*) nimNewObj(sizeof(tyObject_Odd__o), NIM_ALIGNOF(tyObject_Odd__o));
\t(*T1_).Sup.m_type = (&NTIv2__o_);
\treturn (*T1_).value;
}
N_LIB_PRIVATE N_NIMCALL(void, literal)(NI x_p0) {
\t{
\t\ttyObject_ValueError__v* T6_;
\t\tif (!(x_p0 > 2)) goto LA1_;
\t\tT6_ = NIM_NIL;
\t\tT6_ = (tyObject_ValueError__v*) nimNewObj(sizeof(tyObject_ValueError__v), NIM_ALIGNOF(tyObject_ValueError__v));
\t\t(*T6_).Sup.Sup.m_type = (&NTIv2__v_);
\t\t(*T6_).Sup.name = "ValueError";
\t\t(*T6_).Sup.message = TM__app_1;
\t\t(*T6_).Sup.parent = ((Exception*) NIM_NIL);
\t\traiseExceptionEx((Exception*)T6_, "ValueError", "literal", "app.nim", 12);
goto LA1_;
\t}
LA1_: ;
}
N_LIB_PRIVATE N_NIMCALL(void, built)(NI x_p0) {
\t{
\t\ttyObject_ValueError__v* T6_;
\t\tNimStringV2 T7_;
\t\tT6_ = (tyObject_ValueError__v*) nimNewObj(sizeof(tyObject_ValueError__v), NIM_ALIGNOF(tyObject_ValueError__v));
\t\t(*T6_).Sup.Sup.m_type = (&NTIv2__v_);
\t\t(*T6_).Sup.name = "ValueError";
\t\tif (!(x_p0 > 0)) goto LA2_;
\t\tT7_ = TM__app_2;
LA2_: ;
\t\t(*T6_).Sup.message = TM__app_2;
\t\t(*T6_).Sup.parent = ((Exception*) NIM_NIL);
\t\traiseExceptionEx((Exception*)T6_, "ValueError", "built", "app.nim", 20);
\t}
}
N_LIB_PRIVATE N_NIMCALL(void, jumpedInto)(NI x_p0) {
\t{
\t\ttyObject_ValueError__v* T6_;
\t\tT6_ = (tyObject_ValueError__v*) nimNewObj(sizeof(tyObject_ValueError__v), NIM_ALIGNOF(tyObject_ValueError__v));
\t\t(*T6_).Sup.Sup.m_type = (&NTIv2__v_);
\t\tif (x_p0 > 0) goto LA3_;
\t\t(*T6_).Sup.name = "Renamed";
\t\t(*T6_).Sup.message = TM__app_1;
\t}
\t{
\t\ttyObject_ValueError__v* T6_;
\t\tT6_ = (tyObject_ValueError__v*) nimNewObj(sizeof(tyObject_ValueError__v), NIM_ALIGNOF(tyObject_ValueError__v));
\t\t(*T6_).Sup.Sup.m_type = (&NTIv2__v_);
\t\t(*T6_).Sup.name = "ValueError";
\t\t(*T6_).Sup.message = TM__app_2;
LA3_: ;
\t\t(*T6_).Sup.parent = ((Exception*) NIM_NIL);
\t\traiseExceptionEx((Exception*)T6_, "ValueError", "jumpedInto", "app.nim", 30);
\t}
}
N_LIB_PRIVATE N_NIMCALL(void, otherName)(void) {
\ttyObject_ValueError__v* T6_;
\tT6_ = (tyObject_ValueError__v*) nimNewObj(sizeof(tyObject_ValueError__v), NIM_ALIGNOF(tyObject_ValueError__v));
\t(*T6_).Sup.Sup.m_type = (&NTIv2__v_);
\t(*T6_).Sup.name = "Custom";
\t(*T6_).Sup.message = TM__app_1;
\t(*T6_).Sup.parent = ((Exception*) NIM_NIL);
\traiseExceptionEx((Exception*)T6_, "ValueError", "otherName", "app.nim", 40);
}
int main(void) {
\tprintf("node %ld odd %ld\\n", newNode(41), newOdd());
\tliteral(1);
\tliteral(3);
\tbuilt(1);
\tjumpedInto(0);
\totherName();
\treturn 0;
}
"""
)


def load_tool():
    spec = importlib.util.spec_from_file_location("fold_nim_raises", TOOL)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def write_nimcache(root: Path) -> Path:
    nimcache = root / "nimcache"
    nimcache.mkdir(parents=True)
    (nimcache / "nimbase.h").write_text(NIMBASE)
    (nimcache / "system.c").write_text(SYSTEM)
    (nimcache / "app.c").write_text(APP)
    return nimcache


def test_build_nim_runs_the_fold_after_the_strings():
    assert TOOL.is_file(), f"missing {TOOL}"
    script = BUILD_NIM.read_text()
    assert "tools/fold_nim_raises.py" in script
    assert script.index("tools/fold_nim_strings.py") < script.index("tools/fold_nim_raises.py")


def test_what_folds_and_what_stays(tmp_path: Path):
    nimcache = write_nimcache(tmp_path)
    totals = load_tool().fold(nimcache)
    app = (nimcache / "app.c").read_text()
    # Every allocation but newOdd's, whose header gives another size.
    assert totals == {"new": 6, "name": 2, "parent": 3, "raise": 1}
    assert "fosNewOf(&NTIv2__n_)" in app
    assert "(tyObject_Odd__o*) nimNewObj(sizeof(tyObject_Odd__o)" in app
    # The literal raise is one call, its name and parent stores gone.
    assert 'fosRaiseLit(&NTIv2__v_, &TM__app_1, "ValueError", "literal", "app.nim", 12);' in app
    # built: the name and parent go, the message stays (a label in between).
    built = app[app.index("void, built)") : app.index("void, jumpedInto)")]
    assert ".name =" not in built and ".parent =" not in built and "TM__app_2;" in built
    # A label jumped to from outside the stretch keeps every store.
    jumped = app[app.index("void, jumpedInto)") : app.index("void, otherName)")]
    assert jumped.count('.name = "ValueError"') == 1 and ".parent =" in jumped
    # A name that is not the one raised keeps its store.
    assert '.name = "Custom"' in app
    system = (nimcache / "system.c").read_text()
    assert "N_NIMCALL(void*, fosNewOf)(struct TNimTypeV2* t) {" in system
    assert "N_NIMCALL(void*, fosRaiseLit)(" in system


def test_a_second_run_refuses(tmp_path: Path):
    nimcache = write_nimcache(tmp_path)
    tool = load_tool()
    tool.fold(nimcache)
    with pytest.raises(SystemExit):
        tool.fold(nimcache)


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.parametrize("optimization", ["-O0", "-Os"])
def test_the_program_prints_the_same(tmp_path: Path, optimization: str):
    outputs = []
    for name, fold in (("plain", False), ("folded", True)):
        nimcache = write_nimcache(tmp_path / name)
        if fold:
            load_tool().fold(nimcache)
        binary = tmp_path / name / "program"
        compiled = subprocess.run(
            ["cc", "-std=gnu17", optimization, "-I", str(nimcache), *sorted(map(str, nimcache.glob("*.c"))), "-o", str(binary)],
            capture_output=True,
            text=True,
        )
        assert compiled.returncode == 0, compiled.stderr
        run = subprocess.run([str(binary)], capture_output=True, text=True)
        assert run.returncode == 0
        # Addresses differ from run to run; the type header's and nil do not matter here.
        outputs.append(run.stdout)
    plain, folded = (
        "\n".join(" ".join(word for word in line.split() if not word.startswith(("parent=", "type="))) for line in out.splitlines())
        for out in outputs
    )
    assert plain == folded
    assert "raise ValueError 'too big'" in plain and "raise Custom 'too big'" in plain
    assert all("parent=(nil)" in line or "parent=0" in line for line in outputs[1].splitlines() if line.startswith("raise"))
