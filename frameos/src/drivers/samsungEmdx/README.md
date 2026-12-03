# Samsung EMDX color e-paper

The driver for Samsung's networked color e-paper displays: the 32" EM32DX
(2560x1440) and the 13" EM13DX (1600x1200), devices `samsung.em32dx` and
`samsung.em13dx`. The frame (a Raspberry Pi, or any Linux machine running
FrameOS) renders the scene and the display downloads the picture from it over
the local network. Nothing is wired to the frame.

## Setting it up

1. On the display, turn on network control (MDC) and note its IP address and
   PIN (six digits, `000000` until changed). Give the display a fixed address
   in your router so it does not move.
2. In the frame's settings, pick the display under **Samsung**, and fill in
   **Display address** and **Display PIN**. Width and height follow from the
   model.
3. If the display sleeps between pictures, fill in its **Display MAC address**:
   the frame wakes it with Wake-on-LAN before each new picture.
4. If a firewall sits between the frame and the display, set **Download port**
   and open it on the frame for the display.

Deploy, and every new picture the scene renders goes to the display. A picture
identical to the last one sent is not sent again, so set the scene's refresh
interval to how often the picture really changes: every push wakes the display
and refreshes the panel, which is slow and costs battery.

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

A failed push (display unreachable, wrong PIN, no download) is logged as
`driver:samsungEmdx:error` and tried again with the same picture after a
minute, then two, four, up to half an hour. The PIN is never logged.

The display's certificate is its own self-signed one and is not verified: the
TLS keeps the PIN off the wire for a passive listener, nothing more. The
picture itself travels as plain HTTP on the LAN, under a path made for that
one push. That is also why a local network access code (docs/lan-access.md) is
never drawn on an EMDX: it would leave the frame as an image.
