## The experimental e-paper waveforms' C (ePaper/EPD_Waveform.c,
## docs/epaper-waveforms.md), shared by the Pi's and the ESP32's panel
## drivers: the generated table, the stock refresh every tenth, the Fastwave
## tables and the Spectra 6 recipe with every check that refuses a table.
## The checks are C (epd_waveform_checks.c, which also builds alone); this
## runs them in the Nim shards.

import std/[os, unittest]

const ePaperDir = currentSourcePath().parentDir.parentDir / "ePaper"
{.passC: "-I" & ePaperDir.}
{.compile: "../ePaper/EPD_Waveform.c".}
{.compile: "epd_waveform_checks.c".}

proc epd_waveform_checks(): cint {.importc, cdecl.}

suite "experimental e-paper waveforms (EPD_Waveform.c)":
  test "every check passes":
    check epd_waveform_checks() == 0
