# The USB disk

An ESP32-S3 can be a USB stick for a display that shows the pictures it finds
on one. The board plugs into the display's USB port, and every new picture of
the scene is a new stick holding one file. The display has no idea a frame is
behind it: it sees a stick put in, copies the picture and shows it.

Samsung's EMDX color e-paper displays are what this was made for (the 32"
EM32DX reads its `SAMSUNG_E-Paper` folder), but the panel is generic: any
display, TV or picture frame that shows a stick's pictures can be one.

## Five ways to drive a Samsung EMDX

The device list has the EM32DX five times, under **Samsung**:

- **over LAN** (`samsung.em32dx`): a Linux frame renders, and the display
  downloads each picture from it over the network
  (`frameos/src/drivers/samsungEmdx/README.md`). Nothing is plugged in, but
  the display must be awake and reachable when a picture is sent.
- **via an ESP32-S3 thin client on its USB** (`samsung.em32dx_usb_thin`): the
  control plane renders the scene at the display's full 1440x2560 and the
  board hands it to the display as a PNG. The board does no scene work.
- **native on an ESP32-S3 on its USB** (`samsung.em32dx_usb`): the board
  renders the scene itself, as any ESP32 frame does, and the display reads the
  picture straight out of the board's memory as a BMP.
- **over the network, from an ESP32-S3 on its USB**, drawn by the board
  (`samsung.em32dx_net`) or by the plane (`samsung.em32dx_net_thin`): the
  board stays on the display's USB port, which powers it while the display is
  awake, and hands it each picture over the network the way the LAN driver
  does ("The display on the network" below). No stick is put in, so the
  display may stay in Samsung's E-Paper app.

**Generic** has the fourth, `usb.disk`: the same panel for any other display,
1920x1080 until the frame says otherwise, the picture in the stick's root.

All six ESP32 devices are one panel in the firmware, `USB_DISK`
(`components/frameos_display/usb_disk_panel.c`), and the four Samsung ones only
start from Samsung's folder, size and inks, the two over the network with
`picture_via` `network`, all four with the display's network standby `off`.
Any of them reads the display over the network when it is told its address
and PIN: its battery, then, is in the frame's metrics.

## Setting up an EM32DX

1. **Mind the display's content source.** It plays one source at a time,
   its **Content source** in Samsung's E-Paper app: Phone (what the app, the
   LAN driver and a board over the network send), USB, Samsung VXT or
   Custom. A stick's pictures show on USB, a picture sent over the network on
   Phone. On any other source the display copies or downloads a picture,
   keeps it and says so (`Successful`), and shows it only once its source is
   switched to that one. A board told the display's address and PIN sets the
   source itself ("The display on the network" below). Without them, pick
   USB in the app for a stick. The display that copied a stick's pictures
   and never showed them while it was in the app (2026-12-06,
   `embedded/emdx-stick/README.md`) was on Phone, and the owner's, set to USB
   in the app later, downloaded network pictures and never showed them
   (2026-12-19).
2. Flash an ESP32-S3 board with the device you want and plug it into the
   display's USB port with a cable that carries data. The board needs power of
   its own if the display cuts its port's power while it sleeps (to be
   measured).
3. Set the frame's rotation to how the display hangs. The EM32DX's glass is
   portrait, 1440x2560, and it shrinks a picture of any other shape into its
   middle (a 2560x1440 one is a band across the glass with white above and
   below), so a display hung in landscape is a frame turned 90 or 270
   degrees: the scene draws on the turned shape and the picture is turned
   into the display's, as on every panel.

FrameOS Cloud's **Add frame** flasher offers the same, under "An ESP32-S3 as
a USB stick, plugged into a display": the EM32DX as a stick or over the
network, each drawn by the board or by FrameOS Cloud (one of a paid plan's
frames drawn by the cloud, asked before the flash), and any display. The two
over the network only from a release that knows the display's settings
(2026.12.7), and they ask for the display's address and PIN, which the EM32DX
as a stick asks for too, as optional: the board is told both on its console,
and the new frame starts with the address, never the PIN. It tells the board its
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
   `<n>` is never used twice, across restarts too: the EM32DX keeps a copy of
   every picture by its name, and a name it has seen shows that copy, not the
   file on the stick. The board takes its numbers from NVS a thousand at a
   time (one write a boot, none a picture), so a restart skips ahead; a board
   whose NVS has none starts at a random thousand. The first picture after a
   boot goes in the same way: the stick stays off the bus until it has one,
   because a host that takes an empty stick does not look again when a disk
   comes in (the EM32DX read a first picture that came a few seconds after
   the board's boot, and never one that came 20 seconds later).
2. The display enumerates the stick (about half a second), looks at it
   (1.5 s), and reads the file whole: about 8 seconds for 11 MB on the
   EM32DX, 2 to 4 for a thin client's PNG. It shows the picture about a
   minute later, by itself (the EM32DX, powered by its own USB port). What it writes (the EMDX writes a test file and makes a
   `VXTStorage` folder) is kept in a 128 KB overlay so it reads back what it
   wrote, and is gone with the next stick.
3. The refresh task waits until the file has been read to its end, no host
   took the stick within five seconds of the plug, or 60 seconds passed.

The frame's log on its plane says each step, because the board's console is
out of reach once its USB is the stick (`fos_usb_disk_report`, from the render
task):

| Event | Says |
|---|---|
| `usb_disk:start` | the board has the port, and puts the stick in with the first picture: its folder, replug and picture size |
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
| Display colors | `usb_inks` | the device's: `spectra6` for an EMDX, else `rgb` | "Colors" below |
| Width, height | `usb_width`, `usb_height` | the device's: 1440x2560 for an EM32DX | the display's own shape, 64 to 8192 |

Folder and file names are what FAT takes: printable ASCII, none of
`" * / : < > ? \ |`, no leading or trailing space or dot, 63 bytes at most. A
name that breaks the rule is not applied. A name without `{n}` is the same
file every time, which a display may take for a picture it already has.

The folder, the file, the replug and the colors apply at once. The size and
the render mode take a restart, which the board does by itself when a plane
sends them. Until then it renders the way it booted (`fos_client.c`
`s_boot_render_mode`): a board that booted a thin client has no canvas, and
one render of its own before the restart asked an 8 MB board for 7.4 MB. On
the cloud they are contract settings
(`docs/cloud-frames-contract.json`, esp32-only since 2026.12.2), which FrameOS
Cloud's flasher seeds for the device picked; on a backend they are
`device_config` (`usbFolder`, `usbFile`, `usbReplugMs`, `usbInks`) and the
frame's width and height.

## The display on the network

An EMDX answers Samsung's MDC protocol on TCP 1515, the one the LAN driver
speaks (`frameos/src/drivers/samsungEmdx/README.md`). A USB disk board that is
told the display's address and PIN (`emdx_host`, `emdx_pin`) reaches it over
Wi-Fi the same way (`main/fos_emdx.c`, its bytes the pure `main/fos_mdc.c`,
host-tested by `main/tests/test_fos_mdc.c`):

1. It connects, reads the display's `MDCSTART<<TLS>>`, starts TLS on the same
   socket (the display's certificate is its own, so it is not checked: the
   TLS keeps the PIN off the air, nothing more) and sends the PIN. A wrong PIN
   is `MDCAUTH<<FAIL:0x01>>`, and the display blocks the address after too
   many (`0x02`).
2. It reads the display's name, serial, software, battery and content
   source, and sets its network standby as `emdx_standby` says (logged as
   `emdx:standby` when it changed). Each read is an `emdx:status` line in the
   frame's log. A board that is the stick (`picture_via` `usb`) puts the
   display on USB here: the stick holds the picture to show.
3. Over the network (`picture_via` `network`), it then hands it the picture:
   a listener on a free port for this one picture, a `content.json` naming
   the file under a path of random letters, and the content download command
   (`0xC7`). The display downloads both (an 11 MB BMP in 4.6 s, a 48 KB PNG in
   0.3 s on an EM32DX) and, from software 1130.7 on, says how far it got
   (`POST /content-transfer-progress`, read until it says `Successful` or
   stops downloading, five seconds at most). The picture is the same file the
   stick would have held, served a piece at a time out of the board's memory
   (`fos_usb_volume_file`): no copy. `emdx:pushed` says it went, with the
   display's own word on it.
4. A display on any source but Phone is then put on Phone, and shows the
   picture it has just downloaded (`emdx:source`, from and to). After the
   download, not before: a switch first would show the picture before it,
   and the new one a refresh later.

When it does this:

- **Over the network**, at every picture, on a task of its own (`fos_emdx`,
  made for the picture and let go after): the render does not wait. It waits
  up to 2 minutes for the board's Wi-Fi, gives the display 90 s to download,
  tries a display that does not answer again every minute (`emdx:waiting`),
  and backs off to 30 minutes after a failure that is not that
  (`emdx:error`). A newer picture replaces one still waiting.
- **As a stick**, after each picture went on the stick, four tries 20 s
  apart (the display is busy with the stick first).

A display that does not answer is asleep to the board (`emdx:waiting`), but
it may as well be out of the board's reach: on the owner's network
(2026-12-19) a board on another subnet reached other hosts of the display's
subnet and never the display, which answered as soon as the board joined
its Wi-Fi. Put the board on the display's own network.

The battery goes into the frame's metrics where the board has none of its
own: `batteryPercent`, `onBattery` (false while the display is on its
charger) and `batterySource` `display`, so the battery chart and the low
battery warning work as for any frame. Each read takes a sample at once
(`fos_client_sample_metrics`): the board has power only while the display is
awake, and the next render's sample would come after it. `status` on the console prints what
the board last read (`emdx_status:`) and its settings (`emdx:`, the PIN only
as `set`).

**Content source.** MDC `0xC7` with the subcommand `0x81` (Samsung's
"launcher play via") is the app's Content source: read and set on an EM32DX,
software 1130.7 (2026-12-19), USB is 3 and Phone 4 (Samsung VXT and Custom
not seen yet: the board logs them as their numbers and leaves a display on
them only if it is not told where to put it). Switched from USB to Phone,
the display shows the last picture it was sent over the network at once, or,
when it is still drawing (a display woken by its button first redraws its
source's picture), once that refresh is done: the old picture comes first
and the new one a refresh later, seen on the owner's EM32DX.
The board sets it with no setting of its own: on a display a board serves,
the source it does not serve shows nothing new.

**Network standby.** The display powers its USB port only while it is awake
(about three minutes after a button press, by the owner's count), so the
board, which runs from that port, only ever reaches it then. A display whose
network standby is on keeps its Wi-Fi up while it sleeps, for a plane that
pushes over the LAN at any time, and spends its battery on that. The board
sets it `off` on every EMDX device unless told `keep` or `on`. The LAN driver
on a Pi or a backend's virtual frame is the one that needs it on.

**On the frames list.** A board that runs from its display's port is heard
from while the display is awake and is gone the rest of the time (the owner's
EM32DX: a minute every day or two), and nothing tells a plane when the display
wakes next. So a USB disk board that is not connected is asleep with its
display, never stale: "asleep with its display · last seen 5 hours ago",
in the Active group, for a week after it was last heard from, and stale after
that (`frameRunsOnDisplayPower` and `frameCheckin` in
`frontend/src/decorators/frame.tsx`, read off the panel the board reports:
`hardware.panel` on the cloud, the bootup line's on a backend; the phone
apps' `FrameStatus` ports, all three pinned by
`docs/frame-status-fixtures.json`). A push to it queues and applies when the
display next wakes, as for any sleeping frame.

| Setting | Console key | Default | |
|---|---|---|---|
| Pictures go | `picture_via` | `usb`; `network` on the two over the network | a restart |
| Display address | `emdx_host` | none | an IPv4 address or a host name, no port |
| Display PIN | `emdx_pin` | none | 1 to 16 digits; never logged or reported back |
| Display network standby | `emdx_standby` | `off` on an EMDX device, else `keep` | `keep`, `off`, `on` |

On the cloud they are contract settings (esp32-only since 2026.12.7; the
**Samsung display** block of the frame's settings, on a board that reports
the `USB_DISK` panel), which is also how a frame flashed as a stick is moved
to the network: `picture_via` is the one setting of its driver the cloud
changes. The PIN goes out in the `set_settings` it is saved with, and the
hub's log keeps it out of its lines. On a backend they are `device_config`
(`emdxHost`, `emdxPin`, `emdxStandby`, the LAN driver's names) and the device
picked, sent on USB provisioning and on every settings pull
(`embedded_emdx_settings` in `embedded_firmware.py`).

The MDC bytes are written three times, in `backend/app/utils/samsung_mdc.py`
(a backend's virtual frame on an EMDX, `app/tasks/virtual_display.py`), in
the LAN driver and in `fos_mdc.c`: `test_esp32_mdc.py` runs the C test and
holds its bytes to the Python's. Change them together. The LAN driver and
the virtual frame put the display on Phone after a picture too, on a second
connection (the first is closed by then), and log the source as
`contentSource` (and `contentSourceAfter` when they switched it) on
`driver:samsungEmdx`.

## Colors

The EMDX has six inks (E Ink's Spectra 6). Given a pure color (`#000000`,
`#ffffff`, `#ff0000`, `#ffff00`, `#0000ff`, `#00ff00`) it shows that ink as
it is; given any other, it dithers to its inks itself, over whatever dither
the picture already had (seen on an EM32DX, 2026-12-06: a patch of each pure
color came out flat, the same colors a little off came out dithered). So
with `usb_inks` `spectra6`, FrameOS dithers every picture itself, to the
colors the inks look like (the frame's palette under **Colors**, a photo's
own sidecar palette for that photo, fitted onto the measured Spectra 6 table,
as on every Spectra 6 panel), and writes each pixel as its ink's pure color:
the display shows exactly FrameOS's dither, and the palette is the owner's to
tune. The network driver does the same (`inkedPicture`,
`frameos/src/drivers/samsungEmdx`).

Before the dither, the picture is fitted to the inks as every Spectra 6
frame's is: the automatic fit (frame.json `colors.autoFit`, on by default
for a panel with a palette, docs/asset-color-profiles.md) maps what a render
app drew onto the inks' range, so `#ffffff` is the white ink and the colors
come down with it. Each host has to be told the display's palette for that,
because a USB disk's canvas is RGB565: the board's `panelPaletteForFormat`
reads `usb_inks`, a plane passes `inks: "spectra6"` to the runtime's
`set_frame` (the backend's `thin_client_frame_json`, the cloud's render
input; the cloud also names the panel format 7, a Spectra 6 panel's, since
it renders with the pinned release's runtime and one before 2026.12.2 knows
no `inks` and takes format 9 for an LCD with nothing to fit to; a backend
runs its own release's runtime), a Pi knows the EMDX by its device
(`panelPaletteForDevice`), and the
SPA reads the same (`usbDiskInksOf` in `devicePalette.ts`). A color past what
the inks can mix stays its nearest ink, as on any Spectra 6 frame: a scene's
`#00ff00` is the green ink alone (the fit takes it to (22, 190, 22), still
nearest green, and the error the green leaves is clipped into its
neighbors), while `#ffff00` gets some white and `#ff0000` some yellow
(measured on the test picture of 2026-12-06, the same on a Spectra 6 board's
render and the USB disk's).

| Where | Who dithers | The file |
|---|---|---|
| Native | the board's runtime, in the canvas, which is the panel buffer (`inkUsbDiskCanvas` in `embedded_main.nim`; the canvas holds the inks after it, so the next render draws whole) | a BMP of six colors |
| Thin client, backend | `scene_png_for_board` (`usb_disk_inked`) | a 4-bit PNG |
| Thin client, cloud | the render worker's Spectra 6 pack, then `inkedPngForBoard` | a PNG of a six-color palette |

`rgb` (the default for `usb.disk`) hands over the picture as it is, for a
display that shows any color (a TV).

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
(`fos_usb_volume_fit`, logged at boot): 1440x2560 (7 MB) on a 16 MB board, and
720x1280 on an 8 MB one, which the display scales up to its glass. The canvas
is the scene's shape (turned, for a frame hung the other way), and the BMP is
computed from it turned clockwise by the frame's rotation
(`fos_usb_picture_t.turn`), into the display's shape. The board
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

and the plane answers `200 image/png`: the scene at the display's whole
size, turned into its shape by the frame's rotation as every panel's picture
is (the pull names the display's own size and the rotation, `fos_client.c`),
and for a display of Spectra 6's inks dithered to them ("Colors"). Otherwise
the PNG is lossless. Only when it is over the board's room is it compressed
harder, then cut to 256 colors; when even that is over, the answer is `413
picture_too_large` and the frame keeps its picture.
The backend's `scene_png_for_board` (`backend/app/api/embedded_device.py`) and
the cloud's `pngForBoard` (`src/lib/usb-disk-picture.ts`) are the same rule.
There is no FOSB, no version 2 delta and no picture drawn ahead of a wake: the
board serves the file as it came. The ETag and the 304 work as for every pull.
The board needs no `Content-Length`: an answer that states none (the cloud's
comes through Cloudflare in chunks) is read to its end into room for the
largest picture it takes, the rest given back. A picture is put on the stick
only whole, with the PNG signature at its start and its `IEND` at its end; one
the board refuses says why in the frame's log (`usb_disk:refused`: `too-large`,
`no-room`, `ended-early`, `not-png`, `stick-stopped`), since a stick board's
USB is the stick and nobody reads its console.

What a thin client does not do (yet):

- A refused pull is not drawn locally instead: the display keeps its picture.
- Nothing is drawn over the plane's picture: no Local network access code, no
  notice. A code meant for the panel cannot be shown on a USB disk.
- No snapshot of what shows and no picture push: the board keeps no picture
  to answer `image_get` with. Each plane keeps the PNG it served, turned back
  upright, as the frame's image instead (the backend's
  `_store_served_usb_picture`, the cloud's `.frame/image` asset slot, up to its
  8 MB cap), which is what the workspace shows. For a display of inks it
  keeps the same dither in the colors the inks look like (the palette it was
  dithered to), as every Spectra 6 frame's image is: the pure inks the
  display takes look oversaturated on a screen (`usb_disk_inked_as_seen`,
  `inkedPictureAsSeen`; a backend's virtual display does the same).

## Memory, on the planes

A USB disk's render is not held to an ESP32's memory model on any plane
(`frame_render_device`, `frameRenderDevice`, the cloud's `render-device.ts`
return none): its one buffer is no LCD's, and a thin client's scenes run on
the plane. The backend's provisioning check lets a native one through on any
board, because the board halves its picture until it fits.
