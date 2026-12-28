# Waveshare e-Paper drivers

`ePaper/` is the Waveshare reference tree
(https://github.com/waveshareteam/e-Paper/blob/master/RaspberryPi_JetsonNano/c/lib/e-Paper/)
plus a handful of FrameOS-maintained forks. Last synced with upstream commit
`d28b3c4` (2026-10-27; its one C change since `a794fbc` rewords the busy log
lines of `EPD_7in3e.c`, a fork whose busy waits are FrameOS's own, so nothing
was copied). Every vendor driver additionally carries the FrameOS
busy-wait timeout (`EPD_BUSY_TIMEOUT_MS`, added in #230) — re-apply it to a
freshly copied file, or the panel can hang the render thread forever. **The C files are the one
implementation of every panel, on every target:**

- Raspberry Pi / Linux: each `EPD_*.nim` is a c2nim-generated binding whose
  first line, `{.compile: "EPD_*.c".}`, compiles the C into the driver
  library. `DEV_Config.c` (lgpio) is the hardware layer.
- ESP32: `embedded/esp32/components/frameos_display` compiles the same
  `EPD_*.c` files against its own `DEV_Config_esp.c` (ESP-IDF). Which panels
  are linked comes from `generate_panel_table.py`, which reads the metadata
  the backend derives from the `.nim` bindings.
- Pico: `embedded/pico/src/drivers` carries small table-driven ports of the
  init sequences; it does not link this tree.

There are no hand-written Nim ports of panel drivers any more (there were,
for the 4.0" E, 4.01" F, 7.3" E and 13.3" E; the ESP32 port needed the C
back and the two copies drifted). Panel-level fixes go in the C file once.

`DEV_Config.h` is the contract the drivers are written against: pins are
runtime variables (`DEV_SetPinConfig`, with a second chip select for the
dual-controller 13.3" E), busy waits are bounded by `EPD_BUSY_TIMEOUT_MS`,
and `DEV_Debug_Log(action, jsonMembers)` is the structured debug channel;
`DEV_Error` reports what a driver cannot recover from (a busy timeout) and on
the Pi turns the render into a failed one via `raiseIfDriverError`
(on Linux it becomes a `driver:waveshare:debug` event in the frame log when
driver debug logging is on; on ESP32 it prints at debug level). The ESP32
header `include/DEV_Config.h` must declare the same API.

The vendor drivers do not call `DEV_Busy_Wait`: each has its own bounded
`ReadBusy` / `WaitUntilIdle` loop that, on timeout, prints
`Debug("e-Paper busy timeout\r\n")` and carries on. Since 2026-09-09 that
`Debug` macro (`Debug.h`, FrameOS-maintained) routes through
`DEV_Debug_Vendor`, which recognises that one message and parks the same
`DEV_Error` — so a wedged panel is a failed render in all 72 drivers without
touching vendor code, and a resync cannot undo it.

## Sequences: a driver's constant sends as a table

Most of a vendor driver's `Init`, and much of its refresh and sleep, is one
statement after another, each a `SendCommand` or `SendData` of a constant,
a `DEV_Delay_ms` of a constant or the busy wait. On the ESP32 every such
call is five or six bytes of the image for the one byte it sends, so in the
drivers the firmware links (every panel in `generate_panel_table.py`'s
table) a run of five or more of them is written as a table that
`DEV_Sequence` (`DEV_Sequence.c`) reads, making the same calls in the same
order through the driver's own functions:

```c
static const DEV_SequenceOps EPD_2in13_V3_Ops = { EPD_2in13_V3_SendCommand, EPD_2in13_V3_SendData, EPD_2in13_V3_ReadBusy };

    static const UBYTE seq[] = {
        SEQ_DELAY(100),
        SEQ_BUSY,
        SEQ_COMMAND(0x12),                   //SWRESET
        SEQ_BUSY,
        SEQ_COMMAND(0x01, 0xf9, 0x00, 0x00), //Driver output control
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_2in13_V3_Ops);
```

`SEQ_*` and `DEV_SequenceOps` are declared in both `DEV_Config.h` files.
The tables were written by `frameos/tools/epd_sequences.py` (2026-12-11,
4,064 bytes of the ESP32 image), and
`backend/app/tasks/tests/test_epd_bus_traces.py` holds every one of those
drivers to the bus trace it had before (`epd_bus_traces.json`: every pin
write and read, byte, wait and debug line of init, clear, display, sleep
and the partial waveforms), as written and as the ESP32 build copies it.
A change to a driver that is meant to change what it sends writes that file
again (`FRAMEOS_WRITE_EPD_BUS_TRACES=1`) and says which panels moved.

## Panels from per-product repositories

Some newer panels ship in a repository of their own instead of the shared
tree; resync them from there:

| File | Source |
| --- | --- |
| `EPD_9in7e.c/.h` | https://github.com/waveshareteam/9.7inch_e-Paper_E (`example/RaspberryPi_JetsonNano/c/lib/e-Paper`, commit `342301a`). FrameOS changes: bounded busy wait, the `printf` progress lines as `Debug`, CRLF line endings removed, and the header's `Show7Block` declaration dropped (the vendor never defines it). The binding was written by hand in c2nim's shape. |

## FrameOS-maintained forks (do not overwrite on resync)

| File | Why it differs from the vendor tree |
| --- | --- |
| `EPD_13in3e.c/.h` | dual chip select, bounded busy waits, debug events, `EPD_13IN3E_SetVariant` for the Seeed reTerminal E1004's T133A01 panel tuning and the refresh of Good Display's GDEP133C02 and the sleep of the 7.09" GDEB0709E01, `DisplayPart` |
| `EPD_7in3e.c/.h` | bounded busy waits, debug events, bulk SPI framebuffer write, `EPD_7IN3E_SetPhotoPainterMode` (Waveshare PhotoPainter PMIC board) |
| `EPD_4in0e.c`, `EPD_4in01f.c` | bounded busy waits |
| `EPD_13in3k.c`, `EPD_2in7_V2.c`, `EPD_4in26.c`, `EPD_5in79.c`, `EPD_7in5b_V2.c` | `LUT_DATA_4Gray` / `partFlag` globals marked `static`: the ESP32 firmware links every driver into one binary and the vendor names collide |
| `EPD_7in5_V2.c/.h` | vendor `EPD_7in5_V2_old` (the pre-V3 panel) plus FrameOS partial refresh (`Init_Partial`, `Display_PartialBase`, `Display_Partial`) |
| `EPD_7in5_V2_gray.c/.h` | the vendor's current `EPD_7in5_V2`, its functions renamed `EPD_7IN5_V2_GRAY_*` (the ESP32 firmware links it beside `EPD_7in5_V2`); `Display_4Gray` sends its planes a row at a time, the same bytes; `4Gray_Clear` clears to white on the gray waveform, where the vendor's `Clear` is a light gray |
| `EPD_13in3b.c/.h` | FrameOS partial refresh (`Display_Base`, `Display_PartialBase`, `Display_Partial`) |
| `EPD_7in5yr.c/.h`, `EPD_4in2yr.c/.h` | not Waveshare's: written for FrameOS in the vendor's shape, for the TRMNL BWRY's 7.5" and the PicPak's 4.2" black/white/yellow/red glass. The 4.2"'s register values are open-picpak's (https://github.com/gottz/open-picpak, MPL-2.0), credited in its header |
| `DEV_Config.c/.h`, `DEV_Debug.c`, `DEV_Sequence.c`, `Debug.h` | FrameOS hardware layer (see above); not vendor code. `DEV_Debug.c` (command/data/preview events, `DEV_Busy_Wait`) and `DEV_Sequence.c` (below) are platform-neutral and compiled on the Pi and the ESP32 alike |

Other driver families: `it8951/` (10.3" IT8951 controller, native Nim, Pi;
the ESP32 drives the same controller from its own C driver,
`embedded/esp32/components/frameos_display/it8951.c`, for the Waveshare HAT
and the Seeed reTerminal E1003) and `epd12in48/` (12.48" multi-controller
boards, C + bindings, Pi only).

The IT8951 port streams the pixel payload in 4 KB spidev transfers
(`it8951/spiPacking.nim`) rather than the vendor's byte-at-a-time
`DEV_SPI_WriteByte`: over spidev every call is an ioctl, and the vendor loop
took ~45 s per 1872x1404 frame on a Pi Zero 2 W.

## Resyncing from the vendor tree

1. Copy new C sources (`EPD_*` files) into `ePaper/`, skipping the forks listed above.
   - Rename `EPD_7in5b_V2_old.*` as `EPD_7in5b_V2.*`
   - Rename `EPD_7in5b_V2.*` to `EPD_7in5b_V2_gray.*`
2. Run `cd frameos/src/drivers/waveshare/ePaper && make` to regenerate the `.nim` bindings.
3. Run `cd backend && python3 list_devices.py` and verify the driver is listed with the right resolution and color.
4. If not, you might need to edit the auto-detection routine in `convert_waveshare_source` in `backend/app/drivers/waveshare.py`.
5. If the color remains `Unknown` and the `Display` function takes just one parameter, update the `VARIANT_COLORS` dictionary with the right color.
6. Finally, copy the output of `list_devices.py` into `frontend/src/devices.ts`.
7. Reapply the `static` on the `LUT_DATA_4Gray` globals (table above).
8. Write the copied drivers' runs of constant sends as tables (Sequences,
   above): `python3 frameos/tools/epd_sequences.py <the copied EPD_*.c>`.
   `test_epd_bus_traces.py` says which drivers the firmware links still have
   runs, and which panels say something new on the bus: a vendor change
   that moves a panel's trace writes `epd_bus_traces.json` again, with the
   reason in the pull request.
