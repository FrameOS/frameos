from __future__ import annotations

import importlib.util
import re
import shutil
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/components/frameos_display/fold_panel_helpers.py, which the
# display component runs when it copies the vendor panel drivers into the
# build: a static helper several drivers write the same (SendCommand,
# SendData, the resets) calls one shared definition instead, compiled into
# DEV_Config_esp.c. About 6 KB of the firmware (2026-11-24). Checked here on
# small drivers shaped like the vendor's: what folds, what must not, that
# every line keeps its number, and that the drivers make the same calls on
# the bus in the same order before and after.

REPO_ROOT = Path(__file__).resolve().parents[4]
COMPONENT = REPO_ROOT / "embedded" / "esp32" / "components" / "frameos_display"
TOOL = COMPONENT / "fold_panel_helpers.py"

DEV_CONFIG = """\
#include <stdint.h>
#include "Debug.h"
#define UBYTE   uint8_t
#define UWORD   uint16_t
#define UDOUBLE uint32_t
extern int EPD_RST_PIN;
extern int EPD_DC_PIN;
extern int EPD_CS_PIN;
void DEV_Digital_Write(UWORD Pin, UBYTE Value);
void DEV_SPI_WriteByte(UBYTE Value);
void DEV_Delay_ms(UDOUBLE xms);
"""

DEBUG = """\
#include <stdio.h>
#define Debug(__info, ...) printf("debug " __info, ##__VA_ARGS__)
"""

# The same helpers in two drivers under each driver's names (one with its
# parameter called otherwise and its comments elsewhere), a window setter that
# calls them, and helpers that must keep their own code: one reads the
# driver's own data, one reads it under the name of a local it declares
# later, one a pin the driver #defines again.
DRIVER = """\
#include "{name}.h"

static int {upper}_count = 0;
static UBYTE late = {late};

/* send command */
static void {upper}_SendCommand(UBYTE {param})
{{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);   // select
    DEV_SPI_WriteByte({param});
    DEV_Digital_Write(EPD_CS_PIN, 1);
}}

static void {upper}_SendData(UBYTE Data)
{{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}}

static void {upper}_Reset(void)
{{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    Debug("reset\\n");
}}

static void {upper}_SetCursor(UWORD Xstart, UWORD Ystart)
{{
    {upper}_SendCommand(0x4E);
    {upper}_SendData(Xstart & 0xFF);
    {upper}_SendData((Ystart >> 8) & 0xFF);
}}

static void {upper}_Count(void)
{{
    {upper}_count++;
    DEV_SPI_WriteByte({upper}_count);
}}

static void {upper}_Late(void)
{{
    DEV_SPI_WriteByte(late);
    {{ UBYTE late = 5; DEV_SPI_WriteByte(late); }}
}}

void {upper}_Init(void)
{{
    {upper}_Reset();
    {upper}_SendCommand(0x12);
    {upper}_SendData(0x01);
    {upper}_SetCursor(0x1234, 0x5678);
    {upper}_Count();
    {upper}_Count();
    {upper}_Late();
}}
"""

# A driver whose header points EPD_DC_PIN somewhere else: none of its
# helpers that read it may become the shared one.
OTHER = DRIVER.replace('#include "{name}.h"', '#include "{name}.h"\n#define EPD_DC_PIN 7')

FAKE_DEV = """\
#include <stdio.h>
#include "DEV_Config.h"
int EPD_RST_PIN = 1, EPD_DC_PIN = 2, EPD_CS_PIN = 3;
void DEV_Digital_Write(UWORD Pin, UBYTE Value) { printf("pin %u=%u\\n", Pin, Value); }
void DEV_SPI_WriteByte(UBYTE Value) { printf("byte %02x\\n", Value); }
void DEV_Delay_ms(UDOUBLE xms) { printf("wait %u\\n", (unsigned)xms); }
#if __has_include("fos_epd_folded.inc")
#include "fos_epd_folded.inc"
#endif
"""

MAIN = """\
void EPD_A_Init(void); void EPD_B_Init(void); void EPD_C_Init(void);
int main(void) { EPD_A_Init(); EPD_B_Init(); EPD_C_Init(); return 0; }
"""


def load_tool():
    spec = importlib.util.spec_from_file_location("fold_panel_helpers", TOOL)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def write_drivers(root: Path, host_text: str = FAKE_DEV) -> tuple[Path, Path, list[Path], list[str]]:
    include = root / "include"
    include.mkdir()
    (include / "DEV_Config.h").write_text(DEV_CONFIG)
    (include / "Debug.h").write_text(DEBUG)
    vendor = root / "vendor"
    vendor.mkdir()
    sources = []
    for name, template, param, late in (
        ("EPD_a", DRIVER, "Reg", "0x11"),
        ("EPD_b", DRIVER, "Command", "0x22"),
        ("EPD_c", OTHER, "Reg", "0x33"),
    ):
        upper = name.upper()
        (vendor / f"{name}.h").write_text('#include "DEV_Config.h"\n')
        source = vendor / f"{name}.c"
        source.write_text(template.format(name=name, upper=upper, param=param, late=late))
        sources.append(source)
    host = root / "host.c"
    host.write_text(host_text)
    out = root / "out"
    args = ["--include-dir", str(include), "--host", str(host), "--out-dir", str(out), *map(str, sources)]
    return include, vendor, sources, args


def test_the_component_writes_the_drivers_through_the_fold():
    text = (COMPONENT / "CMakeLists.txt").read_text()
    assert "fold_panel_helpers.py" in text
    assert '#include "fos_epd_folded.inc"' in (COMPONENT / "DEV_Config_esp.c").read_text()


def test_what_folds_and_what_keeps_its_own_code(tmp_path: Path):
    include, vendor, sources, args = write_drivers(tmp_path)
    out = tmp_path / "out"
    tool = load_tool()
    assert tool.main(args) == 0
    a, b, c = ((out / f"EPD_{x}.c").read_text() for x in "abc")
    shared = (out / "fos_epd_folded.inc").read_text()

    # SendCommand, SendData, Reset in all three; SetCursor (which calls the
    # first two) in a and b; c's DC-pin readers stay its own.
    for source in (a, b):
        for helper in ("SendCommand", "SendData", "Reset", "SetCursor"):
            assert f"static inline void EPD_{'A' if source is a else 'B'}_{helper}(" in source
    assert "static inline void EPD_C_Reset(void)" in c
    assert "static void EPD_C_SendCommand(UBYTE Reg)" in c and "static void EPD_C_SendData(UBYTE Data)" in c
    assert "static void EPD_C_SetCursor(" in c
    # Reading the driver's own data never folds, nor under a local's name.
    for source, upper in ((a, "EPD_A"), (b, "EPD_B"), (c, "EPD_C")):
        assert f"static void {upper}_Count(void)" in source
        assert f"static void {upper}_Late(void)" in source
    # One definition each, SetCursor's calling the shared two.
    for helper in ("SendCommand", "SendData", "Reset", "SetCursor"):
        assert len(re.findall(rf"^void fos_epd_{helper}_\w+\([^;]*\)\n\{{", shared, re.M)) == 1, helper
    cursor = shared[shared.index("void fos_epd_SetCursor_", shared.index("*/\nvoid fos_epd_SetCursor_")) :]
    assert "fos_epd_SendCommand_" in cursor and "EPD_A_" not in cursor.split("}")[0]
    # Every line keeps its number.
    for path in sources:
        assert (out / path.name).read_text().count("\n") == path.read_text().count("\n")
    # The vendor files are not touched.
    assert "static inline" not in sources[0].read_text()


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_the_drivers_say_the_same_on_the_bus(tmp_path: Path):
    include, vendor, sources, args = write_drivers(tmp_path)
    out = tmp_path / "out"
    load_tool().main(args)

    def build_and_run(source_dir: Path, name: str) -> str:
        build = tmp_path / name
        build.mkdir()
        (build / "dev.c").write_text(FAKE_DEV)
        (build / "main.c").write_text(MAIN)
        units = [build / "dev.c", build / "main.c", *(source_dir / s.name for s in sources)]
        binary = build / "drivers"
        compiled = subprocess.run(
            [
                "cc",
                "-std=gnu17",
                "-Os",
                "-I",
                str(include),
                "-I",
                str(source_dir),
                "-I",
                str(vendor),
                *map(str, units),
                "-o",
                str(binary),
            ],
            capture_output=True,
            text=True,
        )
        assert compiled.returncode == 0, compiled.stderr
        return subprocess.run([str(binary)], capture_output=True, text=True, check=True).stdout

    before = build_and_run(vendor, "before")
    assert before.count("byte 12\n") == 3 and "pin 7=0" in before
    assert "byte 11\nbyte 05\n" in before and "byte 22\nbyte 05\n" in before
    assert build_and_run(out, "after") == before


def test_nothing_the_host_file_defines_again_is_shared(tmp_path: Path):
    # Where the shared definitions are compiled, DEV_Delay_ms is a macro:
    # the resets, which wait, keep their own code; the rest folds.
    host = FAKE_DEV.replace('#include "DEV_Config.h"\n', '#include "DEV_Config.h"\n#define DEV_Delay_ms(x) ((void)0)\n')
    _, _, _, args = write_drivers(tmp_path, host)
    load_tool().main(args)
    a = (tmp_path / "out" / "EPD_a.c").read_text()
    assert "static void EPD_A_Reset(void)" in a
    assert "static inline void EPD_A_SendCommand(UBYTE Reg)" in a


# Every driver the firmware compiles, through the tool as the build runs it
# (the ESP32's DEV_Config.h and Debug.h, DEV_Config_esp.c as the host), and
# every entry point the panel tables call — init, clear, display, sleep, and
# the partial waveforms' — against a DEV layer that records each pin write and
# read, byte, buffer, wait and debug line. The vendor's files and the copies
# must say the same, panel by panel: the shared helpers and the sequences
# (runs of constant sends read from a table) change the code, never the bus.

TRACE_DEBUG = """\
#ifndef __DEBUG_H
#define __DEBUG_H
void DEV_Debug_Vendor(const char *fmt, ...);
void trace_debug(const char *fmt);
#define DEV_DEBUG_BUSY_TIMEOUT_MSG "e-Paper busy timeout\\r\\n"
#define Debug(__info, ...) \\
    do { \\
        trace_debug("" __info); \\
        if (__builtin_strcmp("" __info, DEV_DEBUG_BUSY_TIMEOUT_MSG) == 0) DEV_Debug_Vendor(__info, ##__VA_ARGS__); \\
    } while (0)
#endif
"""

TRACE_DEV = r"""
#include <stdarg.h>
#include <stdlib.h>
#include "DEV_Config.h"
int EPD_RST_PIN = 1, EPD_DC_PIN = 2, EPD_CS_PIN = 3, EPD_CS_M_PIN = 4, EPD_CS_S_PIN = 5, EPD_BUSY_PIN = 6,
    EPD_PWR_PIN = 7, EPD_MOSI_PIN = 8, EPD_SCLK_PIN = 9, EPD_MISO_PIN = 10;
static unsigned long long s_hash = 1469598103934665603ULL;
static unsigned long s_events, s_reads, s_millis;
static void mix(unsigned long long value)
{
    s_hash = (s_hash ^ value) * 1099511628211ULL;
    s_events++;
}
static void mix_text(const char *text) { while (*text) mix((unsigned char)*text++); }
void trace_begin(const char *name) { printf("%s", name); s_hash = 1469598103934665603ULL; s_events = 0; }
void trace_end(void) { printf(" %016llx %lu\n", s_hash, s_events); }
void trace_debug(const char *fmt) { mix(99); mix_text(fmt); }
void DEV_SetPinConfig(int rst, int dc, int cs, int cs2, int busy, int sclk, int mosi, int pwr) { mix(104); }
void DEV_SetReadPin(int miso) { mix(105); mix(miso); }
void DEV_SetSpiClock(int hz) { mix(106); mix(hz); }
void DEV_Digital_Write(UWORD Pin, UBYTE Value) { mix(1000 + Pin * 2 + (Value != 0)); }
UBYTE DEV_Digital_Read(UWORD Pin) { mix(2000 + Pin); return (UBYTE)(s_reads++ & 1); }
void DEV_SPI_WriteByte(UBYTE Value) { mix(3000 + Value); }
void DEV_SPI_Write_nByte(uint8_t *pData, uint32_t Len) { mix(4000); for (uint32_t i = 0; i < Len; i++) mix(pData[i]); }
UWORD DEV_SPI_Transfer16(UWORD Value) { mix(5000 + Value); return 0; }
UWORD DEV_SPI_Read16(int hz) { mix(6000); return (UWORD)(s_reads++ & 1); }
void DEV_Delay_ms(UDOUBLE xms) { mix(7000); mix(xms); }
UDOUBLE DEV_Millis(void) { mix(107); return (UDOUBLE)(s_millis += 7); }
void DEV_SPI_SendData(UBYTE Reg) { mix(8000 + Reg); }
void DEV_SPI_SendnData(UBYTE *Reg) { mix(108); }
UBYTE DEV_SPI_ReadData(void) { mix(109); return (UBYTE)(s_reads++ & 1); }
UBYTE DEV_Module_Init(void) { mix(110); return 0; }
void DEV_Module_Exit(void) { mix(111); }
int DEV_SPI_Bus_Init(int miso_pin) { mix(112); return 0; }
int DEV_SPI_Bus_Share(int miso_pin) { mix(113); return 0; }
void DEV_SPI_Acquire(void) { mix(114); }
void DEV_SPI_Release(void) { mix(115); }
uint32_t DEV_SPI_Bus_Yields(void) { return 0; }
void DEV_SetDebugLog(DEV_DebugLogFn fn) { mix(116); }
int DEV_Debug_Enabled(void) { mix(117); return 0; }
void DEV_Debug_Log(const char *action, const char *extraJson) { mix(118); mix_text(action); }
void DEV_Error(const char *fmt, ...) { mix(119); mix_text(fmt); }
int DEV_TakeError(char *buf, size_t len) { mix(120); return 0; }
#if __has_include("fos_epd_folded.inc")
#include "fos_epd_folded.inc"
#endif
"""

TRACE_MAIN_HEAD = r"""
#include <stdlib.h>
#include <string.h>
void trace_begin(const char *name);
void trace_end(void);
typedef struct { const char *name; int kind; void (*init)(void); void (*clear)(void); void (*display)(uint8_t *); void (*sleep)(void); } entry_t;
typedef struct { const char *name; void (*init)(void); void (*show)(uint8_t *, uint8_t *); void (*rest)(void); } partial_t;
"""

TRACE_MAIN_TAIL = r"""
int main(void)
{
    enum { SIZE = 4 << 20 };
    uint8_t *buffer = malloc(SIZE), *previous = malloc(SIZE);
    for (unsigned i = 0; i < SIZE; i++) {
        buffer[i] = (uint8_t)((i * 2654435761u) >> 24);
        previous[i] = (uint8_t)((i * 40503u) >> 8);
    }
    for (size_t i = 0; i < sizeof entries / sizeof entries[0]; i++) {
        const entry_t *e = &entries[i];
        trace_begin(e->name);
        if (e->kind == FOS_PANEL_INIT_UBYTE) ((uint8_t (*)(void))e->init)();
        else if (e->kind == FOS_PANEL_INIT_VOID) e->init();
        else ((int (*)(void))e->init)();
        e->clear();
        e->display(buffer);
        e->sleep();
        trace_end();
    }
    for (size_t i = 0; i < sizeof partials / sizeof partials[0]; i++) {
        const partial_t *p = &partials[i];
        trace_begin(p->name);
        p->init();
        p->show(buffer, previous);
        p->rest();
        trace_end();
    }
    return 0;
}
"""


def panel_harness(tmp_path: Path) -> tuple[list[Path], list[Path], str]:
    """The firmware's panel sources and headers, and a main() that calls every
    vendor panel's entry points the way the panel tables do."""
    generated = tmp_path / "generated"
    subprocess.run(
        ["python3", str(COMPONENT / "generate_panel_table.py"), "--repo-root", str(REPO_ROOT), "--out-dir", str(generated)],
        check=True,
        capture_output=True,
    )
    cmake = (generated / "panel_sources.cmake").read_text()

    def listed(variable: str) -> list[Path]:
        block = re.search(r"set\(" + variable + r"(.*?)\)", cmake, re.S)
        assert block, variable
        return [Path(p) for p in re.findall(r'"([^"]+)"', block.group(1))]

    sources, headers = listed("FRAMEOS_PANEL_SOURCES"), listed("FRAMEOS_PANEL_HEADERS")
    table = (generated / "frameos_panel_table.c").read_text()
    entries = [
        f'{{ "{name}", {rest} }}'
        for name, bus, rest in re.findall(
            r'\{ "(EPD_\w+)", \d+, \d+, \d+, \d+, (\d+),\s*(.*?) \},\n', table, re.S
        )
        if bus == "0"
    ]
    partials = [
        f'{{ "{name}", {init}, {show}, {rest} }}'
        for name, init, show, rest in re.findall(
            r'\{ "(EPD_\w+)", (EPD_\w+), (EPD_\w+), (EPD_\w+), NULL, NULL, NULL \}', table
        )
    ]
    assert len(entries) > 60 and len(partials) >= 3
    body = table[: table.index("const fos_panel_entry_t fos_panel_table[]")]
    body = re.sub(r'^#include "(?!EPD_|DEV_Config|frameos_panel_table)[^"]*"\n', "", body, flags=re.M)
    main = (
        "#include <stdbool.h>\n"
        + body
        + TRACE_MAIN_HEAD
        + "static const entry_t entries[] = {\n    " + ",\n    ".join(entries) + "\n};\n"
        + "static const partial_t partials[] = {\n    " + ",\n    ".join(partials) + "\n};\n"
        + TRACE_MAIN_TAIL
    )
    (tmp_path / "frameos_panel_table.h").write_text((generated / "frameos_panel_table.h").read_text())
    return sources, headers, main


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_every_driver_says_the_same_on_the_bus(tmp_path: Path):
    sources, headers, main = panel_harness(tmp_path)
    include = tmp_path / "include"
    include.mkdir()
    shutil.copy(COMPONENT / "include" / "DEV_Config.h", include / "DEV_Config.h")
    (include / "Debug.h").write_text(TRACE_DEBUG)
    before = tmp_path / "before"
    before.mkdir()
    for path in [*sources, *headers]:
        shutil.copy(path, before / path.name)
    after = tmp_path / "after"
    tool = load_tool()
    assert (
        tool.main(
            [
                "--include-dir", str(COMPONENT / "include"),
                "--host", str(COMPONENT / "DEV_Config_esp.c"),
                "--out-dir", str(after),
                *map(str, sources),
            ]
        )
        == 0
    )
    for path in headers:
        shutil.copy(path, after / path.name)
    folded = "".join((after / s.name).read_text() for s in sources)
    assert folded.count("fos_epd_seq(seq, &fos_epd_ops_") > 150  # the sequences are there to check

    def build_and_run(source_dir: Path, name: str) -> str:
        build = tmp_path / name
        build.mkdir()
        (build / "dev.c").write_text(TRACE_DEV)
        (build / "main.c").write_text(main)
        units = [build / "dev.c", build / "main.c", *(source_dir / s.name for s in sources)]
        binary = build / "drivers"
        compiled = subprocess.run(
            ["cc", "-std=gnu17", "-O1", "-w", "-I", str(include), "-I", str(source_dir), "-I", str(tmp_path),
             *map(str, units), "-o", str(binary)],
            capture_output=True,
            text=True,
        )
        assert compiled.returncode == 0, compiled.stderr[-4000:]
        return subprocess.run([str(binary)], capture_output=True, text=True, check=True, timeout=600).stdout

    expected = build_and_run(before, "build-before")
    assert expected.count("\n") > 60
    got = build_and_run(after, "build-after")
    differing = [a.split()[0] for a, b in zip(expected.splitlines(), got.splitlines()) if a != b]
    assert not differing and got == expected, f"these panels say something else on the bus: {differing}"
