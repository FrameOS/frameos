from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

# What every e-paper driver the ESP32 links says on the bus, pinned. Each
# driver (frameos/src/drivers/waveshare/ePaper, the C the Pi and the ESP32
# both compile) runs every entry point its panel table calls (init, clear,
# display, sleep, and the partial waveforms' init, show and rest) against a
# DEV layer that hashes every pin write and read, byte, buffer, wait and
# debug line, and the hash must be the one in epd_bus_traces.json. Twice:
# the drivers as written, and the copies the ESP32 build compiles
# (fold_panel_helpers.py: helpers several drivers write the same, once).
#
# The file was written from the drivers before their runs of constant sends
# became sequence tables (frameos/tools/epd_sequences.py, DEV_Sequence.c),
# which change the code and must never change the bus. A change to a driver
# that is meant to change what it sends writes the file again:
#
#     FRAMEOS_WRITE_EPD_BUS_TRACES=1 pytest app/tasks/tests/test_epd_bus_traces.py
#
# and says in its pull request which panels moved and why.

REPO_ROOT = Path(__file__).resolve().parents[4]
COMPONENT = REPO_ROOT / "embedded" / "esp32" / "components" / "frameos_display"
DRIVERS = REPO_ROOT / "frameos" / "src" / "drivers" / "waveshare" / "ePaper"
TRACES = Path(__file__).with_name("epd_bus_traces.json")
CONVERTER = REPO_ROOT / "frameos" / "tools" / "epd_sequences.py"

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

# Reads of a pin alternate 0 and 1, so every busy wait ends on its second
# read, and the clock moves 7 ms a read of it; both start again at every
# panel, so a panel's trace is its own.
TRACE_DEV = r"""
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include "DEV_Config.h"
int EPD_RST_PIN = 1, EPD_DC_PIN = 2, EPD_CS_PIN = 3, EPD_CS_M_PIN = 4, EPD_CS_S_PIN = 5, EPD_BUSY_PIN = 6,
    EPD_PWR_PIN = 7, EPD_MOSI_PIN = 8, EPD_SCLK_PIN = 9, EPD_MISO_PIN = 10;
static unsigned long long s_hash = 1469598103934665603ULL;
static unsigned long s_events, s_reads, s_millis;
static const char *s_panel;
static void mix(unsigned long long value)
{
    s_hash = (s_hash ^ value) * 1099511628211ULL;
    s_events++;
}
static void mix_text(const char *text) { while (*text) mix((unsigned char)*text++); }
void trace_begin(const char *name)
{
    s_panel = name;
    s_hash = 1469598103934665603ULL;
    s_events = 0;
    s_reads = 0;
    s_millis = 0;
}
/* A line of its own: a driver may print (EPD_1in02d does). */
void trace_end(void) { printf("\ntrace %s %016llx %lu\n", s_panel, s_hash, s_events); }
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
int DEV_SPI_ReadRegister(UBYTE Reg, UBYTE *pData, UDOUBLE Len) { mix(121); mix(Reg); mix(Len); return -1; }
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


def load(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def panel_harness(tmp_path: Path) -> tuple[list[Path], list[Path], str]:
    """The firmware's panel sources and headers, and a main() that calls every
    panel's entry points the way the panel table does."""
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
    body = table[: table.index("const fos_panel_entry_t fos_panel_table[]")]
    wrappers = set(re.findall(r"\b(fos_\w+)\s*\(", body))

    def vendored(functions: str) -> bool:
        """Calls only the vendored tree and the table's own wrappers, never
        FrameOS's drivers in the component (the X4 Pro's, the RLCD)."""
        return set(re.findall(r"\bfos_\w+", functions)) <= wrappers

    entries = [
        f'{{ "{name}", {rest} }}'
        for name, bus, rest in re.findall(r'\{ "(EPD_\w+)", \d+, \d+, \d+, \d+, (\d+),\s*(.*?) \},?\n', table, re.S)
        if bus == "0" and vendored(rest)
    ]
    partials = [
        f'{{ "{name}:partial", {init}, {show}, {rest} }}'
        for name, init, show, rest in re.findall(
            r'\{ "(EPD_\w+)", (EPD_\w+), (EPD_\w+), (EPD_\w+), NULL, NULL, NULL \}', table
        )
    ]
    assert len(entries) > 60 and len(partials) >= 3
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


def bus_traces(tmp_path: Path, name: str, source_dir: Path, sources: list[Path], main: str, include: Path) -> dict[str, str]:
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
    out = subprocess.run([str(binary)], capture_output=True, text=True, check=True, timeout=600).stdout
    traces: dict[str, str] = {}
    for line in out.splitlines():
        if not line.startswith("trace "):
            continue
        _, panel, digest, events = line.split()
        assert panel not in traces, f"{panel} traced twice"
        traces[panel] = f"{digest} {events}"
    return traces


def differences(expected: dict[str, str], got: dict[str, str]) -> list[str]:
    return sorted(name for name in expected.keys() | got.keys() if expected.get(name) != got.get(name))


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_every_driver_says_on_the_bus_what_it_said(tmp_path: Path):
    sources, headers, main = panel_harness(tmp_path)
    include = tmp_path / "include"
    include.mkdir()
    shutil.copy(COMPONENT / "include" / "DEV_Config.h", include / "DEV_Config.h")
    (include / "Debug.h").write_text(TRACE_DEBUG)

    # The drivers as written (copied away from the Pi's DEV_Config.h beside them).
    written = tmp_path / "written"
    written.mkdir()
    for path in [*sources, *headers]:
        shutil.copy(path, written / path.name)
    got = bus_traces(tmp_path, "build-written", written, sources, main, include)
    if os.environ.get("FRAMEOS_WRITE_EPD_BUS_TRACES"):
        TRACES.write_text(json.dumps(dict(sorted(got.items())), indent=1) + "\n")
    expected = json.loads(TRACES.read_text())
    assert len(expected) > 60
    moved = differences(expected, got)
    assert not moved, f"these panels say something else on the bus than epd_bus_traces.json: {moved}"

    # The ESP32's copies, through the fold.
    folded = tmp_path / "folded"
    tool = load(COMPONENT / "fold_panel_helpers.py", "fold_panel_helpers")
    assert tool.main(
        ["--include-dir", str(COMPONENT / "include"), "--host", str(COMPONENT / "DEV_Config_esp.c"),
         "--out-dir", str(folded), *map(str, sources)]
    ) == 0
    for path in headers:
        shutil.copy(path, folded / path.name)
    got = bus_traces(tmp_path, "build-folded", folded, sources, main, include)
    moved = differences(expected, got)
    assert not moved, f"these panels say something else on the bus once folded for the ESP32: {moved}"


# frameos/tools/epd_sequences.py on drivers shaped like the vendor's: what
# becomes a table and what must stay a statement.
SMALL_DEV = """\
#include <stdint.h>
#include <stdio.h>
#define UBYTE   uint8_t
#define UWORD   uint16_t
#define UDOUBLE uint32_t
void DEV_Digital_Write(UWORD Pin, UBYTE Value);
void DEV_SPI_WriteByte(UBYTE Value);
void DEV_Delay_ms(UDOUBLE xms);
typedef struct { void (*command)(UBYTE value); void (*data)(UBYTE value); void (*busy)(void); } DEV_SequenceOps;
void DEV_Sequence(const UBYTE *sequence, const DEV_SequenceOps *ops);
#define SEQ_COMMAND(command, ...) (UBYTE)(sizeof((UBYTE[]){0, ##__VA_ARGS__}) - 1), (command), ##__VA_ARGS__
#define SEQ_DATA(...) (UBYTE)(0x80 + sizeof((UBYTE[]){__VA_ARGS__}) - 1), __VA_ARGS__
#define SEQ_DELAY(ms) 0xC0, (UBYTE)((ms) & 0xFF), (UBYTE)((ms) >> 8)
#define SEQ_BUSY 0xC1
#define SEQ_END 0xFF
"""

SMALL_DRIVER = """\
#include "DEV_Config.h"
void EPD_X_LateBusy(void);

static void EPD_X_SendCommand(UBYTE Reg)
{
    DEV_Digital_Write(2, 0);
    DEV_SPI_WriteByte(Reg);
}

static void EPD_X_SendData(UBYTE Data)
{
    DEV_Digital_Write(2, 1);
    DEV_SPI_WriteByte(Data);
}

void EPD_X_ReadBusy(void)
{
    DEV_Delay_ms(1);
}

static void EPD_X_Other(void) { DEV_Delay_ms(2); }

void EPD_X_Init(int flag)
{
    EPD_X_Other(); EPD_X_SendCommand(0x01); EPD_X_SendData(0x02); // on a line with other code
    EPD_X_SendData(010);
    // a comment of its own
    EPD_X_SendCommand(0x03); //three
    EPD_X_SendData(0x04);    //four
    EPD_X_SendData(0x05);    //five
    DEV_Delay_ms(300);
    EPD_X_ReadBusy(); EPD_X_Other();
    if (flag)
        EPD_X_SendCommand(0x06);
    EPD_X_SendData(0x07);
    EPD_X_SendData(0x08);
    EPD_X_SendData(0x09);
    EPD_X_SendData(0x0A);
#ifdef NEVER
    EPD_X_SendData(0x0B);
#endif
    EPD_X_SendData(0x0C);
    EPD_X_SendData(0x0D);
    EPD_X_SendData(0x0E);
    EPD_X_SendData(0x0F);
    EPD_X_SendData(0x100);
}

void EPD_X_Late(void)
{
    EPD_X_SendCommand(0x10);
    EPD_X_SendData(0x11);
    EPD_X_SendData(0x12);
    EPD_X_SendData(0x13);
    EPD_X_LateBusy();
}

void EPD_X_LateBusy(void)
{
    DEV_Delay_ms(4);
}
"""

SMALL_HOST = """\
#include <stdio.h>
#include "DEV_Config.h"
void DEV_Digital_Write(UWORD Pin, UBYTE Value) { printf("pin %u=%u\\n", Pin, Value); }
void DEV_SPI_WriteByte(UBYTE Value) { printf("byte %02x\\n", Value); }
void DEV_Delay_ms(UDOUBLE xms) { printf("wait %u\\n", (unsigned)xms); }
void EPD_X_Init(int flag);
void EPD_X_Late(void);
int main(void) { EPD_X_Init(0); EPD_X_Init(1); EPD_X_Late(); return 0; }
"""


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_the_converter_writes_tables_that_say_the_same(tmp_path: Path):
    converter = load(CONVERTER, "epd_sequences")
    before = tmp_path / "before"
    after = tmp_path / "after"
    for directory in (before, after):
        directory.mkdir()
        (directory / "DEV_Config.h").write_text(SMALL_DEV)
        (directory / "EPD_x.c").write_text(SMALL_DRIVER)
        (directory / "host.c").write_text(SMALL_HOST)
        shutil.copy(DRIVERS / "DEV_Sequence.c", directory / "DEV_Sequence.c")
    assert converter.main([str(after / "EPD_x.c")]) == 0
    text = (after / "EPD_x.c").read_text()

    # Statements next to other code on their line keep that code.
    assert "\n    EPD_X_Other();\n    static const UBYTE seq[] = {\n" in text
    assert "\n    DEV_Sequence(seq, &EPD_X_Ops);\n    EPD_X_Other();\n" in text
    # One table for the first run, the octal 010 kept as written, comments
    # beside their bytes and the comment line kept.
    assert "SEQ_COMMAND(0x01, 0x02, 010)," in text
    assert "    // a comment of its own\n" in text
    assert "SEQ_COMMAND(0x03," in text and "0x04," in text and "//four" in text
    assert "SEQ_DELAY(300)," in text and "SEQ_BUSY," in text
    # The body of an if, a preprocessor line, a value over a byte and a busy
    # wait defined after its first use end or prevent runs.
    assert "if (flag)\n        EPD_X_SendCommand(0x06);" in text
    assert "SEQ_DATA(0x07" not in text and "SEQ_DATA(0x0C" not in text
    assert "EPD_X_SendData(0x100);" in text
    assert "EPD_X_LateBusy();" in text and "EPD_X_SendCommand(0x10);" in text
    assert "static const DEV_SequenceOps EPD_X_Ops = { EPD_X_SendCommand, EPD_X_SendData, EPD_X_ReadBusy };" in text
    # Run again, nothing changes.
    assert converter.main([str(after / "EPD_x.c"), "--check"]) == 0

    def run(directory: Path) -> str:
        binary = directory / "drivers"
        units = [directory / "host.c", directory / "EPD_x.c", directory / "DEV_Sequence.c"]
        compiled = subprocess.run(["cc", "-std=gnu17", "-w", "-I", str(directory),
                                   *map(str, units), "-o", str(binary)], capture_output=True, text=True)
        assert compiled.returncode == 0, compiled.stderr
        return subprocess.run([str(binary)], capture_output=True, text=True, check=True).stdout

    expected = run(before)
    assert "byte 08\n" in expected and "wait 300\n" in expected
    assert run(after) == expected


def test_every_linked_driver_has_its_runs_as_tables(tmp_path: Path):
    # A driver copied fresh from upstream gets its sequences written by the
    # converter (frameos/src/drivers/waveshare/README.md), or it costs the
    # ESP32 image the calls again.
    sources, _, _ = panel_harness(tmp_path)
    converter = load(CONVERTER, "epd_sequences")
    vendored = [str(path) for path in sources if path.name.startswith("EPD_")]
    assert len(vendored) > 60
    assert converter.main(["--check", *vendored]) == 0, "run frameos/tools/epd_sequences.py on these drivers"
