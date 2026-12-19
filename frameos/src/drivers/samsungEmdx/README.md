# Samsung EMDX color e-paper

The driver for Samsung's networked color e-paper displays: the 32" EM32DX
(1440x2560: its glass is portrait) and the 13" EM13DX (1600x1200), devices
`samsung.em32dx` and `samsung.em13dx`. The frame (a Raspberry Pi, or any Linux machine running
FrameOS) renders the scene and the display downloads the picture from it over
the local network. Nothing is wired to the frame.

An EM32DX can also be driven with no network at all, by an ESP32-S3 plugged
into its USB port that poses as a USB stick: the devices "via an ESP32-S3
thin client on its USB" and "native on an ESP32-S3 on its USB"
(`docs/usb-disk.md`). The display must be removed from Samsung's E-Paper
app for that. The same board can hand it the pictures over the network
instead, from its USB port, which then only powers it (the two devices "over
the network, from an ESP32-S3 on its USB"), and either way reads the display
over MDC for its battery and sets its network standby (`docs/usb-disk.md`
"The display on the network"; the protocol is written again in C there,
`embedded/esp32/main/fos_mdc.c`, pinned to `backend/app/utils/samsung_mdc.py`
by `test_esp32_mdc.py`).

And a self-hosted backend can drive one with no frame at all: a virtual
frame whose **Display** is the EMDX (below, "From a backend's virtual
frame").

## Setting it up

1. On the display, turn on network control (MDC) and note its IP address and
   PIN (six digits, `000000` until changed). Give the display a fixed address
   in your router so it does not move.
2. In the frame's settings, pick the display under **Samsung**, and fill in
   **Display address** and **Display PIN**. Width and height follow from the
   model. An EM32DX hung in landscape is the portrait 1440x2560 with
   **Rotation** 90 or 270: the display shrinks a picture of any other shape
   into its middle. A frame set up before 2026.12.2 says 2560x1440: set it to
   1440x2560 and turn it.
3. If the display has the Wake-on-LAN radio (not every EM32DX does), fill in
   its **Display MAC address**: the frame wakes it before each new picture.
   Without one, a picture for a sleeping display waits for it: the frame tries
   once a minute and sends the picture as soon as the display wakes (at a
   wake-up time set on it, its ON button or Samsung's app).
4. If a firewall sits between the frame and the display, set **Download port**
   and open it on the frame for the display.

Deploy, and every new picture the scene renders goes to the display. A picture
identical to the last one sent is not sent again, so set the scene's refresh
interval to how often the picture really changes: every push refreshes the
panel, which is slow and costs battery.

## How a picture gets there

The protocol is the one Samsung's E-Paper app speaks, as reverse engineered in
[node-samsung-emdx](https://github.com/WeeJeWel/node-samsung-emdx) and
[node-samsung-mdc](https://github.com/WeeJeWel/node-samsung-mdc):

1. The frame connects to the display on TCP 1515. The display greets with
   `MDCSTART<<TLS>>`, the frame starts TLS on the same socket and sends the
   PIN, and the display answers `MDCAUTH<<PASS>>`.
2. The frame opens a listener of its own, on the address it reaches the display
   from, and sends the MDC content download command (`0xC7`, subcommand
   `0x53 0x80`) with the URL of a `content.json` on that listener.
3. The display downloads `content.json` (a one-picture schedule from 1970 to
   2999) and the PNG it names, and shows it. The listener closes once the PNG
   has gone out whole, or after 90 seconds.

A failed push (a wrong PIN, no download, a display Wake-on-LAN did not bring
back) is logged as `driver:samsungEmdx:error` and tried again with the same
picture after a minute, then two, four, up to half an hour. A display with no
MAC set that does not answer at all is taken to be asleep: that is logged once,
the frame tries every minute while the picture waits, and the push that gets
through logs `waitedSeconds`, how long it waited. A sleeping display is off the
network, so the tries neither wake it nor keep it awake. The PIN is never
logged.

## The battery

Each push also asks the display for its battery (MDC `0x1B 0x73`) on the
connection it already has. The charge and whether the display is plugged in
are on the push's log line (`battery`, `pluggedIn`), and go into the frame's
next metrics sample as `batteryPercent` and `onBattery`: the battery then
shows beside the frame in the control plane, as a battery-powered ESP32's
does. A reading is as fresh as the last push. The frame never wakes the
display just to ask, so a scene that changes once a day gets one reading a
day.

## The content source

The display plays one source at a time, its **Content source** in Samsung's
E-Paper app: Phone, USB, Samsung VXT or Custom. A picture sent over the
network shows only on Phone: on another source the display downloads it,
says `Successful` and keeps it. Each push reads the source (MDC `0xC7 0x81`:
3 USB, 4 Phone on an EM32DX, software 1130.7), and a display on another one
is put on Phone once it has the picture, on a second connection, so the
switch shows the new picture. The push's log line says it: `contentSource`,
and `contentSourceAfter` when the driver switched it. A display that does not
answer the question is left as it is.

## What else the display answers

Of the 66 read-only MDC queries in
[samsung-mdc](https://github.com/vgavro/samsung-mdc), an EM32DX answers the
serial number, software version, device name, model number, network standby,
panel lock, the content source and a few picture settings that mean little
on e-paper. It refuses
power state, temperature and error status, the clock and panel-on time. The
display also runs a DLNA media renderer on TCP 9197 ("Samsung AllShare
Server"), which refuses every control request (UPnP error 402), and a TLS
service on TCP 38485 with Samsung's own certificate, which does not speak
HTTP.

The display's certificate is its own self-signed one and is not verified: the
TLS keeps the PIN off the wire for a passive listener, nothing more. The
picture itself travels as plain HTTP on the LAN, under a path made for that
one push. That is also why a local network access code (docs/lan-access.md) is
never drawn on an EMDX: it would leave the frame as an image.

## From a backend's virtual frame

A self-hosted backend's virtual frame (platform "Virtual frame (backend
renderer)") renders its scenes on the backend. Under **Virtual frame** in its
settings, **Display** puts each picture on an EM32DX or EM13DX as well, at the
display's own size, turned by **Rotation**. The fields are this driver's,
and **Wait for the display** says how long a picture is tried for.

The backend speaks the same protocol (`backend/app/utils/samsung_mdc.py`, a
port of this driver: keep the two alike) from its worker
(`backend/app/tasks/virtual_display.py`), dithers the same way, and the
display downloads the picture from the backend, at the frame's address under
**Backend access** (or, when that is `localhost`, at the address the backend
reached the display from, on the backend's port): the backend must be
reachable from the display on the network, which a Docker install's published
port is. A display that does not answer is asleep: the picture is tried every
minute until it wakes, and a newer picture of the scene takes its place in
the meantime. One that answers and fails is tried after a minute, then two,
four, up to half an hour. A picture not taken within the wait (a day unless
set) is given up, and the scene's next picture tries again. The log lines and
the battery in the metrics are this driver's.

FrameOS Cloud cannot do this: it cannot reach a display on your network.

## Colors

The display has six inks (Spectra 6). Given a pure color (`#ff0000`,
`#ffff00`, `#000000`, …) it shows that ink as it is; given any other, it
dithers to its inks itself, with an algorithm of its own that smears text. So
the frame dithers every picture, to the colors the inks look like (the
frame's palette under **Colors**, the measured Spectra 6 table until it is
changed), and sends each pixel as its ink's pure color (`inkedPicture`): the
display shows exactly the frame's dither, and the palette is yours to tune.
The picture is fitted to the inks first, as every Spectra 6 frame's is
(`colors.autoFit`, on by default: `panelPaletteForDevice` knows the EMDX).
The same rule is the USB disk's (`docs/usb-disk.md` "Colors").

## Tested on

An EM32DX without the Wake-on-LAN radio (firmware S-RSEDWWC-1050.1), on
2026-12-05: a 2560x1440 picture pushed in under a second, and a picture held
while the display was off the network went out 35 s after it came back. The
battery read 29 % on the charger, 95 % four hours later.
