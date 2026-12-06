# The USB disk

An ESP32-S3 can be a USB stick for a display that shows the pictures it finds
on one. The board plugs into the display's USB port, and every new picture of
the scene is a new stick holding one file. The display has no idea a frame is
behind it: it sees a stick put in, copies the picture and shows it.

Samsung's EMDX color e-paper displays are what this was made for (the 32"
EM32DX reads its `SAMSUNG_E-Paper` folder), but the panel is generic: any
display, TV or picture frame that shows a stick's pictures can be one.

## Three ways to drive a Samsung EMDX

The device list has the EM32DX three times, under **Samsung**:

- **over LAN** (`samsung.em32dx`): a Linux frame renders, and the display
  downloads each picture from it over the network
  (`frameos/src/drivers/samsungEmdx/README.md`). Nothing is plugged in, but
  the display must be awake and reachable when a picture is sent.
- **via an ESP32-S3 thin client on its USB** (`samsung.em32dx_usb_thin`): the
  control plane renders the scene at the display's full 2560x1440 and the
  board hands it to the display as a PNG. The board does no scene work.
- **native on an ESP32-S3 on its USB** (`samsung.em32dx_usb`): the board
  renders the scene itself, as any ESP32 frame does, and the display reads the
  picture straight out of the board's memory as a BMP.

**Generic** has the fourth, `usb.disk`: the same panel for any other display,
1920x1080 until the frame says otherwise, the picture in the stick's root.

All four USB devices are one panel in the firmware, `USB_DISK`
(`components/frameos_display/usb_disk_panel.c`), and the two Samsung ones only
start from Samsung's folder and size.

## Setting up an EM32DX

1. **Remove the display from Samsung's E-Paper app.** While it is registered
   there, it copies a stick's pictures and never shows them, whatever its
   schedule says (`embedded/emdx-stick/README.md` has what was tried). Once it
   is removed, a picture shows the moment a stick with one is put in.
2. Flash an ESP32-S3 board with the device you want and plug it into the
   display's USB port with a cable that carries data. The board needs power of
   its own if the display cuts its port's power while it sleeps (to be
   measured).
3. Set the frame's rotation to how the display hangs: a portrait EM32DX is a
   frame turned 90 or 270 degrees. The board never turns the picture: it draws
   on a canvas of the turned shape (1440x2560) and the display turns a
   portrait picture itself.

FrameOS Cloud's **Add frame** flasher offers the same three, under "An
ESP32-S3 as a USB stick, plugged into a display": the EM32DX drawn by the
board, the EM32DX drawn by FrameOS Cloud (one of a paid plan's frames drawn by
the cloud, asked before the flash), and any display. It tells the board its
panel and what the display reads over the console (`usbDiskDeviceSettings` in
`frontend/src/utils/usbDiskDevices.ts`), and the new frame starts with the
same settings: the flasher's enrollment code carries them (the claim token's
`settings`, checked at mint against the contract by `claimTokenSeedSettings`,
those keys alone), so the frame's **USB stick** settings show what the board
does from the start. A `render_mode` of `remote` there is counted against the
plan at enrollment, as an ESP32-C3 is; a board re-enrolled onto an existing
frame is asked for room when its code is made, and left drawing its own scenes
if the plan filled since.

The board's own USB port is now the display's: the chip's USB controller
takes it from the USB-Serial/JTAG console, so the console is the board's UART
alone (a USB-to-UART adapter on its TX and RX pins, or a board with a second
USB port wired to the UART). Release updates still come over the air; to
flash the board over USB again, start it in the ROM's download mode by hand
(hold BOOT while it powers up or resets), as no plane can change its panel.

## A picture, from scene to glass

When a render is done (`fos_usb_disk_display`, on the display's refresh task):

1. The stick is unplugged in software (D+ released) for **Replug**
   milliseconds, 1500 by default, then plugged back in with a new disk: a
   64 MiB FAT16 volume with the folder and one file, `frameos-<n>.bmp` (or
   `.png`), `<n>` counting up with every picture. A display copies the
   pictures of a stick that is put in, so a new picture is a new stick.
2. The display enumerates the stick (about half a second), looks at it
   (1.5 s), and reads the file whole: about 8 seconds for 11 MB on the
   EM32DX. What it writes (the EMDX writes a test file and makes a
   `VXTStorage` folder) is kept in a 128 KB overlay so it reads back what it
   wrote, and is gone with the next stick.
3. The refresh task waits until the file has been read to its end, no host
   took the stick within five seconds of the plug, or 60 seconds passed.

The frame's log on its plane says each step, because the board's console is
out of reach once its USB is the stick (`fos_usb_disk_report`, from the render
task):

| Event | Says |
|---|---|
| `usb_disk:start` | the stick is on the port: its folder, replug and picture size |
| `usb_disk:error` | it did not start, and why |
| `usb_disk:in` | picture `<n>` went in: its file, its size and `change`, how (`first`, `replug`, `swap`, or `swap-unseen` when the host never asked while the disk was out) |
| `usb_disk:read` | the host read it whole, `ms` after the plug (`hostMs`: when it took the stick) |
| `usb_disk:unread` | no host took the stick within 5 s, it stopped reading within 60 s, or the next picture went in first; a `read` still follows if it reads it later |

A **Replug** of 0 keeps the stick in and swaps its disk, as a card reader
does with its card: no disk (SCSI NOT READY, medium not present) until the
host has asked and seen none (at least 1 s, at most 5 s), then the new one,
said to have changed (UNIT ATTENTION). Only saying it changed is not enough:
macOS kept the folder it had read and read the old file's name out of the new
file's sectors, a truncated picture. A host has to ask to see the swap, and
macOS does not ask a mounted stick within those 5 s (it kept the old folder
through a swap too): on a computer, keep a replug. The EM32DX asks every 2 s.
Whether a display copies a swapped disk's picture is up to the display.

## The settings

In the frame's settings (and on the console, `set <key> <value>`):

| Setting | Console key | Default | |
|---|---|---|---|
| Folder | `usb_folder` | the device's: `SAMSUNG_E-Paper`, or the root | `/` is the root |
| File name | `usb_file` | `frameos-{n}` | `{n}` is the picture's number; the extension is the format's |
| Replug (ms) | `usb_replug` | 1500 | 0 to 60000; 0 is a medium change |
| Width, height | `usb_width`, `usb_height` | the device's | 64 to 8192 |

Folder and file names are what FAT takes: printable ASCII, none of
`" * / : < > ? \ |`, no leading or trailing space or dot, 63 bytes at most. A
name that breaks the rule is not applied. A name without `{n}` is the same
file every time, which a display may take for a picture it already has.

The folder, the file and the replug apply at once. The size and the render
mode take a restart, which the board does by itself when a plane sends them.
On the cloud they are contract settings (`docs/cloud-frames-contract.json`,
esp32-only since 2026.12.2); on a backend they are `device_config`
(`usbFolder`, `usbFile`, `usbReplugMs`) and the frame's width and height.

A scene hears its display as slow color e-paper (`app.frame.fast` false,
`paper` and `color` true: `panel_shape.nim` by the panel's name, on the
board and on a plane's render alike), which is what the EMDX is. A new
picture is seconds of replug and copy whatever the display, so a scene
should never animate on one.

## Native: the board renders

The canvas is the panel buffer: one RGB565 buffer of the picture's size, the
scene drawn into it in place and served from it as a 24-bit BMP computed a
sector at a time as the display reads it. There is no second buffer and no
packing, so a frame needs the picture once, plus what the renders keep.

The picture is the frame's size when that fits the board's PSRAM with 1.5 MB
beside it, else half of it on each side, again until it fits
(`fos_usb_volume_fit`, logged at boot): 2560x1440 (7 MB) on a 16 MB board, and
1280x720 on an 8 MB one, which the display scales up to its glass. The board
renders at that size, so a scene is laid out on half the pixels: its text and
its UI come out twice as large on the glass as on a 16 MB board. A scene that
needs the whole size is the thin client's (or a 16 MB board's).

## Thin client: the plane renders

A USB disk in remote mode (the thin Samsung device is always remote) keeps no
panel buffer at all. Its runtime starts all the same: its logs go up through
it, and a plane may set it to render on the board (it then halves its picture
until it fits, at the restart). The boot's memory check, which makes a board
whose canvas cannot fit a thin client, never applies to a USB disk: on 8 MB it
counted a 2560x1440 canvas the thin client never keeps, and left the board
with no runtime and no logs. Its pull (`GET …/embedded/render`) asks for a picture
file:

```
X-FrameOS-Picture: png
X-FrameOS-Picture-Max: <the largest block of PSRAM the board has, less 256 KB>
```

and the plane answers `200 image/png`: the scene at the frame's whole size,
upright, never turned and never dithered (the display dithers to its own
colors). The PNG is lossless. Only when it is over the board's room is it
compressed harder, then cut to 256 colors (median cut with Floyd-Steinberg
dither, which a six-color panel's own dither hardly shows); when even that is
over, the answer is `413 picture_too_large` and the frame keeps its picture.
The backend's `scene_png_for_board` (`backend/app/api/embedded_device.py`) and
the cloud's `pngForBoard` (`src/lib/usb-disk-picture.ts`) are the same rule.
There is no FOSB, no version 2 delta and no picture drawn ahead of a wake: the
board serves the file as it came. The ETag and the 304 work as for every pull.

What a thin client does not do (yet):

- A refused pull is not drawn locally instead: the display keeps its picture.
- Nothing is drawn over the plane's picture: no Local network access code, no
  notice. A code meant for the panel cannot be shown on a USB disk.
- No snapshot of what shows and no picture push: the board keeps no picture
  to answer `image_get` with. Each plane keeps the PNG it served as the
  frame's image instead (the backend's `_store_served_picture`, the cloud's
  `.frame/image` asset slot, up to its 8 MB cap), which is what the workspace
  shows.

## Memory, on the planes

A USB disk's render is not held to an ESP32's memory model on any plane
(`frame_render_device`, `frameRenderDevice`, the cloud's `render-device.ts`
return none): its one buffer is no LCD's, and a thin client's scenes run on
the plane. The backend's provisioning check lets a native one through on any
board, because the board halves its picture until it fits.
