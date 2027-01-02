# Embedded firmware — what is still open

The ESP32 and Pico firmware under `embedded/`. Reference material lives in
`docs/esp32-memory.md`, `docs/esp32-image-size.md`, `docs/esp32-progressive-jpeg.md`
and `docs/cloud-frames.md`; the cross-plane settings contract is
`docs/cloud-frames-contract.json`. This file only carries the work.
**When an item ships, delete it.** What is left is mostly the Pico's; the
ESP32's speed is in `docs/perf-todo.md`, its size in
`docs/esp32-image-size.md`.

## Pico

The Pico is a thin client by hardware, not by choice — the Inky Frame's PSRAM
is on plain SPI and cannot be memory-mapped (`embedded/pico/README.md`) — and
since 2026-09-19 it is a complete one: `usb_api` provisioning from the deploy
panel, setup hotspot + captive portal, settings pull, device HTTP API + mDNS,
log ring + upload, unchanged-frame refresh skip, battery sleep, signed release
UF2s that the backend lists and serves. Still open:

- **Hardware: half the checklist.** Steps 1–6 of the README's "First
  power-on checklist" pass on an Inky Frame 7.3" Spectra 6 (2026-10-21:
  USB provisioning from the drawer, setup screen, render, unchanged-frame
  skip, device API, rotation, scene switch, preview and deploy from the
  backend). Not yet run: battery sleep and restart-on-battery (7–8), an
  `https://` backend with the 16 KB stack under a TLS handshake (9), a
  Pico W board, the 4.0" / 5.7" panels.
- **No command queue.** The backend pushes events, scene switches, previews
  and deploys to the Pico's HTTP server (`embedded_frame_pulls_commands` is
  false for the `pico` family). Its scenes and state already live on the
  backend, so a push only asks it to render now, and a board asleep on
  battery shows the change on its next wake; what it misses is the "waiting
  for the frame" bookkeeping an ESP32 gets. A queue client
  (`POST /embedded/commands`, `render` and `reboot` are the verbs that mean
  anything here) is what its cloud link carries, over the WebSocket.
- **The cloud link is owed a board.** A Pico enrolls with FrameOS Cloud,
  pulls its picture there and checks in over the management WebSocket
  (`embedded/pico/README.md` "FrameOS Cloud", the contract's `pico`
  profile, Add frame's *Raspberry Pi Pico W*). All of it ran against a real
  auth-web and frame hub, but through a host build of the firmware's own
  network code over plain `http://`, never on a board. Owed on an Inky
  Frame: the TLS handshake of the pull and then of the socket on an
  RP2040's heap (one session at a time is the design; the 8 s watchdog
  through an ECDSA handshake is the risk), a battery board's check-in
  before its power cut and the `sleep` it sends, the timings of a check-in
  (the budget is an ESP32's 30 s), and the setup from the cloud's Add
  frame panel over a real cable.
- What the link leaves out, none of it blocking: the ETag of the picture on
  the panel is kept in RAM, so a battery board's every wake downloads the
  picture whole (the hash in flash still skips the refresh; persisting the
  ETag beside it makes those pulls 304s). The setup hotspot's page takes a
  backend only. There is no update over the air on either plane, and the
  cloud's fleet update says so for a Pico. A Pico linked to a backend still
  has no command queue (above); its cloud link is the queue client that
  bullet asks for, on the cloud alone.
- The ESP32-C3 thin client's buttons do not reach its scene: the firmware
  has no runtime there (`frameos_nim_available()` is false) and drops the
  edges. (Events sent to it do reach the scene: the backend holds them for
  its pull and queues a `render`; not yet seen on a C3.) The
  backend half the Pico uses is there for it (`POST /embedded/render` with
  `{nowMs, edges}`, docs/events.md "Thin clients"): `fos_buttons.c` keeps the
  edges while there is no runtime, `fos_client.c` sends them with the remote
  pull once `fos_button_timing_busy` is false for every key.
- `GET /state` / `/states` on the device 404, so the workspace's state panel
  for a thin client falls back instead of reading the backend's store, which
  is where a thin client's scene state actually lives.
- Battery voltage is not reported: VSYS is on ADC3 behind the CYW43's SPI
  clock pin. `onBattery` comes from VBUS sense only.
- The stack's lower 8 KB shares the top of the heap region (pico-sdk's default
  layout with `PICO_STACK_SIZE=0x4000`). Heap peak is ~110 KB of 143 KB
  (Pico W) / 212 KB (Pico 2 W); a custom linker script would make it a wall
  instead of a margin.
- The device's own HTTP server has no TLS listener.
- Small ones from the pre-hardware review (2026-09-19): `set hardware` /
  `set pins` on the console only take effect after `restart` (SPI is set up
  once); `GET /image` can tear if a render lands mid-download; the 3-minute
  console keep-awake reads true again for 3 minutes every 49.7 days of uptime
  (32-bit ms).

## Tests

The ESP32's IDF-free security code has host tests (`embedded/esp32/main/tests`,
run in CI). The Pico's portable modules have theirs in `embedded/pico/tests`
(`make -C embedded/pico/tests`, ASan + UBSan, run by the `pico-firmware` PR
job); what no test covers on either board is the wiring.
