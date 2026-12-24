"""The firmware's Nim says what a hook raises (embedded/esp32/tools/check_nim_raises.py)."""

import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
TOOL = REPO / "embedded" / "esp32" / "tools" / "check_nim_raises.py"

sys.path.insert(0, str(TOOL.parent))
import check_nim_raises as check  # noqa: E402


def lines(source: str) -> list[int]:
    return [line for line, _ in check.silent_types(source)]


def test_every_proc_type_of_the_firmware_says_what_it_raises():
    run = subprocess.run([sys.executable, str(TOOL)], capture_output=True, text=True, check=False)
    assert run.returncode == 0, run.stdout + run.stderr


def test_the_modules_are_found():
    names = {path.name for path in check.modules(REPO / "frameos")}
    assert {"embedded_main.nim", "interpreter.nim", "app_runtime.nim", "js_graph.nim", "burrito.nim",
            "display_list.nim", "event_loop.nim", "paths.nim"} <= names


def test_what_is_reported():
    assert lines("var hook*: proc(id: string): bool {.nimcall.}\n") == [1]
    assert lines("type\n  Hook* = proc (a: seq[int]): Table[string, int] {.gcsafe, nimcall.}\n") == [2]
    assert lines("var a: proc(x: int,\n  y: int) {.closure.} = nil\n") == [1]
    assert lines("proc each(f: proc(a: int): int {.nimcall.}) {.nimcall.} =\n  discard\n") == [1]


def test_what_is_not():
    assert lines("var hook*: proc(id: string): bool {.nimcall, raises: [Exception].}\n") == []
    assert lines("var hook*: proc(id: string): bool {.raises: [], nimcall.}\n") == []
    assert lines("var hook*: proc(id: string): bool\n") == []
    assert lines("proc named(id: string): bool {.nimcall.} =\n  false\n") == []
    assert lines("type C = proc(a: pointer) {.cdecl.}\n") == []
    assert lines("hook = proc(id: string): bool {.nimcall.} =\n  true\n") == []
    assert lines("run(1,\n  proc(id: string) {.gcsafe.} =\n    discard)\n") == []
    assert lines("## var hook: proc() {.nimcall.}\nlet s = \"proc() {.nimcall.}\"\n") == []
