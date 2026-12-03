#!/usr/bin/env python3
"""Write quickjs_hot.txt: QuickJS's hot functions, which the image keeps together.

The S3's instruction cache is 32 KB: eight ways of 128 sets of 32-byte lines,
so code 4 KB apart shares a set. QuickJS's code is 330 KB on the image, and
the functions a JSON.parse, a property lookup or a string concatenation runs
were spread over all of it: which of them shared a set was chance, and every
change anywhere in the image dealt again. The CPU benchmark's JSON loop took
480 to 560 ms on one board from builds that did not touch QuickJS (a link
order, a driver added elsewhere; docs/esp32-image-size.md, "QuickJS's hot
functions together"). Together, about 35 KB of them hardly evict each other.

This runs the CPU benchmark's four loops (tools/frame-bench/benchmarks/cpu/
app.tsx) in a QuickJS built on the host from the same sources with gprof
(-pg), and lists every function that ran often (CALLS a pass) or long (SHARE
of the time), hottest first, by the object it is in on the device. The
interpreter's loop (JS_CallInternal, 28 KB on the S3) stays where it is: it
alone would take most of the cache. `link_order.py emit --hot` places them.

    quickjs_hot.py [--quickjs frameos/quickjs] [--out embedded/esp32/quickjs_hot.txt]

Needs gcc and gprof. Run it when QuickJS is updated or the benchmark loops
change, build, bench the CPU scene against main (the frame bench's
`benchmark` suite), and commit the file.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CPU_APP = ROOT / "tools" / "frame-bench" / "benchmarks" / "cpu" / "app.tsx"

# The sources the device builds (components/frameos_quickjs), and the object
# each function is in there: quickjs.c is compiled as quickjs_hot.c.
SOURCES = {
    "quickjs.c": "quickjs_hot.c.obj",
    "dtoa.c": "dtoa.c.obj",
    "cutils.c": "cutils.c.obj",
    "libregexp.c": "libregexp.c.obj",
    "libunicode.c": "libunicode.c.obj",
}
# Never in the group: the interpreter's loop (see above).
LEFT_OUT = {"JS_CallInternal"}

PASSES = 150
CALLS = 500  # a pass
SHARE = 0.005

DRIVER = r"""
#include <stdio.h>
#include <stdlib.h>
#include "quickjs.h"
static JSValue print(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const char *s = JS_ToCString(ctx, argv[0]);
    if (s) { puts(s); JS_FreeCString(ctx, s); }
    return JS_UNDEFINED;
}
int main(int argc, char **argv) {
    FILE *f = fopen(argv[1], "rb");
    fseek(f, 0, SEEK_END); long n = ftell(f); rewind(f);
    char *src = malloc(n + 1);
    if (fread(src, 1, n, f) != (size_t)n) return 2;
    src[n] = 0; fclose(f);
    JSRuntime *rt = JS_NewRuntime();
    JSContext *ctx = JS_NewContext(rt);
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "print", JS_NewCFunction(ctx, print, "print", 1));
    JS_FreeValue(ctx, global);
    JSValue r = JS_Eval(ctx, src, n, argv[1], JS_EVAL_TYPE_GLOBAL);
    return JS_IsException(r) ? 1 : 0;
}
"""

# As components/frameos_quickjs builds it; IPA's identical-code folding off,
# or gprof books one function's time under another's name.
CFLAGS = ["-O2", "-pg", "-D_GNU_SOURCE", '-DCONFIG_VERSION="hot"', "-funsigned-char", "-fwrapv",
          "-fno-strict-aliasing", "-fno-ipa-icf", "-w"]


def workload(passes: int) -> str:
    """The CPU benchmark's loops, as the scene has them, run `passes` times."""
    text = CPU_APP.read_text()
    start = text.index("function intWork()")
    end = text.index("function timed(")
    return (text[start:end] + f"let n = 0\nfor (let i = 0; i < {passes}; i++) "
            "n += intWork() + floatWork() + jsonWork() + strWork()\nprint(String(n))\n")


def base_name(symbol: str) -> str:
    """`round_to_d` for GCC's clone `round_to_d.constprop.0`."""
    return symbol.split(".", 1)[0]


def run(cmd: list[str], cwd: Path) -> str:
    return subprocess.run(cmd, cwd=cwd, check=True, capture_output=True, text=True).stdout


def profile(quickjs: Path, work: Path, passes: int) -> tuple[dict[str, tuple[float, int]], dict[str, str]]:
    owner: dict[str, str] = {}
    objects = []
    for source, device_object in SOURCES.items():
        obj = work / (source + ".o")
        run(["gcc", *CFLAGS, f"-I{quickjs}", "-c", str(quickjs / source), "-o", str(obj)], work)
        objects.append(str(obj))
        for line in run(["nm", "--defined-only", str(obj)], work).splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[1] in "tT":
                owner.setdefault(base_name(parts[2]), device_object)
    (work / "driver.c").write_text(DRIVER)
    run(["gcc", *CFLAGS, f"-I{quickjs}", "driver.c", *objects, "-lm", "-lpthread", "-o", "qjs-prof"], work)
    (work / "cpu.js").write_text(workload(passes))
    run(["./qjs-prof", "cpu.js"], work)
    flat = run(["gprof", "-b", "-p", "qjs-prof", "gmon.out"], work)
    rows: dict[str, tuple[float, int]] = {}
    for line in flat.splitlines():
        parts = line.split()
        if len(parts) < 4 or not re.fullmatch(r"[\d.]+", parts[0]):
            continue
        name = base_name(parts[-1])
        seconds = float(parts[2])
        calls = int(parts[3]) if len(parts) >= 7 else 0
        old = rows.get(name, (0.0, 0))
        rows[name] = (old[0] + seconds, old[1] + calls)
    return rows, owner


def hot_functions(rows: dict[str, tuple[float, int]], owner: dict[str, str], passes: int) -> list[tuple[str, str, float, int]]:
    total = sum(seconds for seconds, _ in rows.values()) or 1.0
    hot = [
        (owner[name], name, seconds, calls)
        for name, (seconds, calls) in rows.items()
        if name in owner and name not in LEFT_OUT and (calls >= CALLS * passes or seconds >= SHARE * total)
    ]
    hot.sort(key=lambda h: (-h[2], -h[3], h[1]))
    return hot


def write(out: Path, hot: list[tuple[str, str, float, int]], passes: int) -> None:
    lines = [
        "# QuickJS's hot functions, which the ESP32-S3 image keeps together at the\n",
        "# head of QuickJS's code (tools/link_order.py emit --hot): written by\n",
        "# `tools/quickjs_hot.py` from a profile of the CPU benchmark's loops, the\n",
        "# hottest first. `<object> <function>`; run the tool, not by hand.\n",
        f"# {len(hot)} functions that ran {CALLS}+ times a pass or {SHARE:.1%}+ of the time ({passes} passes).\n",
        "\n",
    ]
    lines += [f"{obj} {name}\n" for obj, name, _, _ in hot]
    out.write_text("".join(lines))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--quickjs", default=str(ROOT / "frameos" / "quickjs"), help="QuickJS's sources")
    parser.add_argument("--out", default=str(ROOT / "embedded" / "esp32" / "quickjs_hot.txt"))
    parser.add_argument("--passes", type=int, default=PASSES)
    args = parser.parse_args(argv)
    quickjs = Path(args.quickjs)
    if not (quickjs / "quickjs.c").exists():
        print(f"no quickjs.c in {quickjs} (nimble build_quickjs in frameos/)", file=sys.stderr)
        return 1
    with tempfile.TemporaryDirectory(prefix="quickjs-hot-") as tmp:
        rows, owner = profile(quickjs.resolve(), Path(tmp), args.passes)
    hot = hot_functions(rows, owner, args.passes)
    write(Path(args.out), hot, args.passes)
    print(f"quickjs_hot: {len(hot)} functions -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
