"""A string or a seq let go is one call in the firmware (embedded/esp32/tools/call_nim_frees.py)."""

import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[4]
ESP32 = REPO / "embedded" / "esp32"
TOOL = ESP32 / "tools" / "call_nim_frees.py"
HELPER = ESP32 / "components" / "frameos_nim" / "fos_nim_free.c"

sys.path.insert(0, str(TOOL.parent))
import call_nim_frees as frees  # noqa: E402

STRING = """\tif (name_p0.p && !(name_p0.p->cap & NIM_STRLIT_FLAG)) {
 dealloc(name_p0.p);
}
"""


def test_a_string_let_go_is_one_call():
    new, count = frees.rewrite("void f(void) {\n" + STRING + "}\n")
    assert count == 1
    assert new == "void f(void) {\n\tfosNimFree(name_p0.p);\n}\n"


def test_every_way_nim_names_the_payload():
    for payload in ("(*dest_p0).Sup.Sup.message.p", "colontmpD__2.p", "T5_.p", "(*x_p0).p->data[i_1].name.p",
                    "result->Sup.items.p"):  # fmt: skip
        text = STRING.replace("name_p0.p", payload)
        new, count = frees.rewrite(text)
        assert count == 1 and new == f"\tfosNimFree({payload});\n", payload


def test_a_block_written_after_another_test_on_its_line():
    text = "\tif ((*dest_p0).p != src_p1.p) {\tif ((*dest_p0).p && !((*dest_p0).p->cap & NIM_STRLIT_FLAG)) {\n dealloc((*dest_p0).p);\n}\n"
    new, count = frees.rewrite(text)
    assert count == 1
    assert new == "\tif ((*dest_p0).p != src_p1.p) {\tfosNimFreeAligned((*dest_p0).p, 0);\n".replace(
        "fosNimFreeAligned((*dest_p0).p, 0)", "fosNimFree((*dest_p0).p)"
    )


def test_a_seq_with_an_alignment_of_its_own():
    text = "\tif (dest_p0.p && !(dest_p0.p->cap & NIM_STRLIT_FLAG)) {\n alignedDealloc(dest_p0.p, NIM_ALIGNOF(NI64));\n}\n"
    new, count = frees.rewrite(text)
    assert count == 1 and new == "\tfosNimFreeAligned(dest_p0.p, NIM_ALIGNOF(NI64));\n"
    text = text.replace("NIM_ALIGNOF(NI64)", "NIM_ALIGNOF(tyObject_JsonNodeObj__kLV6cV9bOBNe6VHNXsNA9bJg*)")
    new, count = frees.rewrite(text)
    assert count == 1
    assert new == "\tfosNimFreeAligned(dest_p0.p, NIM_ALIGNOF(tyObject_JsonNodeObj__kLV6cV9bOBNe6VHNXsNA9bJg*));\n"


def test_what_is_left_as_nim_wrote_it():
    for text in (
        # A seq whose elements are destroyed first.
        "\tif (s.p && !(s.p->cap & NIM_STRLIT_FLAG)) {\n\teqdestroy___x_u1(s);\n dealloc(s.p);\n}\n",
        # Another payload freed than the one tested.
        "\tif (a.p && !(a.p->cap & NIM_STRLIT_FLAG)) {\n dealloc(b.p);\n}\n",
        # Something after the free.
        "\tif (a.p && !(a.p->cap & NIM_STRLIT_FLAG)) {\n dealloc(a.p);\n\ta.p = NIM_NIL;\n}\n",
        # A call in the path would run once where it ran three times.
        "\tif (get_u1(x).p && !(get_u1(x).p->cap & NIM_STRLIT_FLAG)) {\n dealloc(get_u1(x).p);\n}\n",
    ):
        new, count = frees.rewrite(text)
        assert new == text, text


def test_the_tool_on_a_folder(tmp_path: Path):
    (tmp_path / "a.nim.c").write_text("void f(void) {\n" + STRING + STRING + "}\n")
    (tmp_path / "@spixie@spaths.nim.c").write_text("void g(void) {\n" + STRING + "}\n")
    run = subprocess.run(
        [sys.executable, str(TOOL), "--keep=@spixie@spaths.nim.c", str(tmp_path)], capture_output=True, text=True
    )
    assert run.returncode == 0, run.stderr
    assert "2 frees are calls in 1 files, 1 left as written" in run.stdout
    assert (tmp_path / "a.nim.c").read_text().count("fosNimFree(name_p0.p);") == 2
    assert "fosNimFree" not in (tmp_path / "@spixie@spaths.nim.c").read_text()
    # A Nim that writes the block another way is said, not passed over.
    (tmp_path / "a.nim.c").write_text("void f(void) {}\n")
    (tmp_path / "@spixie@spaths.nim.c").unlink()
    assert subprocess.run([sys.executable, str(TOOL), str(tmp_path)], capture_output=True).returncode == 1


def test_the_build_runs_it_after_the_dead_checks_and_keeps_the_hot_modules():
    build = (ESP32 / "build_nim.sh").read_text()
    assert build.index("drop_nim_dead_checks.py") < build.index("call_nim_frees.py") < build.index("fold_nim_inlines.py")
    cmake = (ESP32 / "components" / "frameos_nim" / "CMakeLists.txt").read_text()
    hot = cmake[cmake.index("set(FRAMEOS_NIM_HOT_MODULES") :]
    hot = set(re.findall(r'"(@[^"]+\.nim\.c)"', hot[: hot.index(")")]))
    call = build[build.index('tools/call_nim_frees.py"') :]
    kept = set(re.findall(r"--keep=(\S+)", call[: call.index('"$NIMCACHE"')]))
    assert hot and kept == hot
    assert '"fos_nim_free.c"' in cmake
    header = (ESP32 / "components" / "frameos_nim" / "fos_nimbase.h").read_text()
    assert "void fosNimFree(void *payload);" in header
    assert "void fosNimFreeAligned(void *payload, NI align);" in header


def test_the_helper_makes_nims_two_tests(tmp_path: Path):
    compiler = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if compiler is None:
        pytest.skip("needs a C compiler")
    main = tmp_path / "main.c"
    main.write_text(
        """
#include <stdint.h>
#include <stdio.h>
void fosNimFree(void *payload);
void fosNimFreeAligned(void *payload, intptr_t align);
static void *freed; static intptr_t aligned;
void dealloc(void *p) { freed = p; aligned = 0; }
void alignedDealloc(void *p, intptr_t align) { freed = p; aligned = align; }
int main(void) {
    intptr_t heap[2] = {12, 0}, literal[2] = {(intptr_t)(12 | ((uintptr_t)1 << (sizeof(intptr_t) * 8 - 2))), 0};
    int bad = 0;
    freed = 0; fosNimFree(0); bad += freed != 0;
    freed = 0; fosNimFree(literal); bad += freed != 0;
    freed = 0; fosNimFree(heap); bad += freed != heap;
    freed = 0; fosNimFreeAligned(0, 16); bad += freed != 0;
    freed = 0; fosNimFreeAligned(literal, 16); bad += freed != 0;
    freed = 0; fosNimFreeAligned(heap, 16); bad += freed != heap || aligned != 16;
    printf("%d\\n", bad);
    return bad;
}
"""
    )
    binary = tmp_path / "frees"
    subprocess.run([compiler, "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", str(HELPER), str(main), "-o", str(binary)],
                   check=True, capture_output=True, text=True)  # fmt: skip
    assert subprocess.run([str(binary)], capture_output=True, text=True).stdout.strip() == "0"
