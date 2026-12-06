# EMDX stick: the probe

The bench tool that found how a Samsung EMDX color e-paper display reads a USB
stick, kept for the next display someone wants to drive the same way. It is
not FrameOS: the firmware's USB disk panel (`docs/usb-disk.md`,
`embedded/esp32/components/frameos_display/usb_disk_panel.c`) is what came of
it.

An ESP32-S3 with 8 MB of PSRAM is a 64 MiB FAT16 stick on its OTG port
(TinyUSB's mass storage device), and logs everything the host does with it:
every SCSI command, every sector read and written, when the host took the
stick and when it read a file to its end. Its `SAMSUNG_E-Paper` folder holds
a BMP drawn at the moment the display first reads it (a counter, the time, the
seconds since the plug), plus test pictures uploaded to a flash partition.

## Using it

```bash
. ~/esp/esp-idf/export.sh
idf.py set-target esp32s3 build flash
```

The console is the UART (the USB port is the stick's). With no network saved
it opens the open network `EMDX-stick-XXXX` with a page at
`http://192.168.4.1` to set one, which is kept in NVS. Then, on its address:

- `GET /` a page with the log and the commands, `GET /log` the log,
  `GET /cmd?c=<command>` one command (also typed on the console):
  `status`, `replug [ms]` (D+ released, the board keeps power), `eject`,
  `insert`, `auto <min>` (a replug every so often), `files
  <drawn|uploads|both>`, `bpp <4|8|24>`, `size <w> <h>`, `writable <0|1>`,
  `ready <ms>`, `gap <ms>`, `loghost <ip>` (UDP log lines to port 5514),
  `download` (the ROM's download mode, for flashing over the OTG port),
  `restart`.
- The log is also kept in a file on flash, so it outlives a power cut.

## What the EM32DX did (firmware S-RSEDWWC-1050.1, December 2026)

- It enumerates a stick in about 0.45 s and looks at the disk at about 1.5 s.
  It writes and deletes a `.device_info_<uuid>.<random>` test file, makes a
  `VXTStorage/` folder, reads every file in `SAMSUNG_E-Paper` whole (about
  8 s for 11.6 MB), then asks TEST UNIT READY every 2 s for as long as the
  stick stays in. Its clock is UTC.
- **While the display is registered in Samsung's E-Paper app it copies a
  stick's pictures and never shows them**: not with the stick in, not after
  it is taken out, not with the network schedule expired, and a real stick
  neither.
- Once it is removed from the app, plugging a stick in shows the first
  picture by name with the stick still in, and a replug in software (D+ off
  1.5 s) makes it copy and show the new one, hands-free: the picture it
  shows was drawn 1.6 s after the plug, when the display first read it.
- MDC on TCP 1515 and its PIN still work after the removal, so the network
  driver (`frameos/src/drivers/samsungEmdx`) and a stick can share a display.

## TinyUSB on the S3

- `CFG_TUD_MSC_EP_BUFSIZE` is 4096 at most: the DWC2 controller's packet count
  is 7 bits, and 8192 storms the endpoint interrupt into the interrupt
  watchdog.
- The ROM's download mode from the app needs
  `usb_serial_jtag_ll_phy_enable_external(false)` before
  `RTC_CNTL_FORCE_DOWNLOAD_BOOT`, or the ROM finds the PHY still the OTG
  controller's.

## Still open

- Whether the display cuts its USB port's power while it sleeps (a board on
  the display's port would then need power of its own).
- Whether a replug wakes a sleeping display.
- Whether it shows a PNG from a stick as it shows a BMP: the thin client
  hands it the plane's PNG (`docs/usb-disk.md`).
