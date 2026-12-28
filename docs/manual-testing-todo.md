# Manual testing todo

Everything here shipped with green automated suites but needs a bench. Open
boxes only, grouped by bench — when a box passes, delete it (what was seen
goes in the PR or commit that closes it); delete the file when it is empty.
Every box below needs hardware that was not to hand.

### reTerminal Sticky bench (everything: no board has run this yet)

Every pin is from Seeed's hardware specification for porting; the firmware
has never seen a Sticky. In order of what breaks the most:

- [ ] **It boots and renders** on `set hardware seeed_reterminal_sticky`:
  the panel behind EP_PWR_EN GPIO47 refreshes (`display_test bands`), the
  console on the CH343 keeps working after the microphone takes GPIO19/20.
- [ ] **The keys**: `buttons watch` names GPIO4 AI, GPIO5 UP, GPIO6 DOWN;
  UP/DOWN held switch scenes; a press clicks the 4 kHz buzzer.
- [ ] **The glass** (`touch`): `touch:ready` in the boot log with the
  GT911's address and range; `swapped` matches the panel (a tap at the top
  left of the picture lands at the top left: the "Button tester" store scene
  shows `tap` coordinates). A drag is one `pointerMove` per report, a swipe
  arrives as `swipe`. A touch made during a refresh arrives as a tap after it.
- [ ] **Voice**: `mic 2` reads a peak in the thousands when spoken to (0 =
  the USB PHY is still on the pads, or PDM_EN GPIO38 is not the power pin);
  AI held talks.
- [ ] **The sensor bus** (`i2c`): pcf8563, sht4x, lsm6ds3 and bq27220 all
  answer on sda1/scl0; `status` prints the gauge's mV / % / mA; `gauge`
  current is positive on USB and negative unplugged, and the power line says
  `onBattery:false` on USB.
- [ ] **Deep sleep on battery**: unplugged, the frame sleeps between renders
  and a tap or a key wakes it (`wake` cause `touch` / `button`); the GT911
  stays powered through the sleep (sleep current to note).
- [ ] **The TF socket** mounts on the shared bus (CS8, MISO12, power 10,
  detect 11); if not, try mounting before the display init (Seeed's note).

### Good Display ESP32-133C02: no board has run this yet

`gooddisplay_esp32_133c02` (GitHub #1332), from Good Display's manual and
ESP-IDF example and three firmwares for the board. In the order of what breaks
the most:

- [ ] **The panel powers up and draws**: `set hardware gooddisplay_esp32_133c02`
  and a restart, then `display_test bands`. Both halves refresh (second CS
  IO17), in the right colors, in about 30 s. The debug line says
  `"variant":"GDEP133C02"`.
- [ ] **The keys** (Ref2 only: SW2, SW3, SW4 on IO12 to IO14): `buttons` prints
  `level=0` with nothing pressed and `level=1` for the key held down. Which of
  the three sits where, for Prev / Action / Next. If one reads the other way
  round, `keys_high` (`fos_board.c`) is wrong for that revision.
- [ ] **The first revision** (no SW2 to SW4; SW7 and SW8 on the edge): its
  reset key SW8 pulls IO12 LOW, so it reads as SW2 held down. `set gpio_buttons`
  with nothing clears the keys there.
- [ ] **A key wakes it from deep sleep** (`woke from deep sleep: button GPIO 12
  (SW2)`), and it does not wake by itself right after falling asleep.
- [ ] **The microSD slot** mounts (CS15, SCK8, MISO5, MOSI3).
- [ ] **On a cell**: the battery charger may switch its output off at the few
  µA of a deep sleep (an IP5306 does, on the first revision), which no setting
  of ours prevents.

### Seeed XIAO ePaper Display Boards (EE02–EE05): no board has run these yet

Every pin comes from Seeed's schematics and Seeed_GFX2 (`seeed_xiao_ee02` …
`ee05`). In the order of what breaks the most:

- [ ] **The panel powers up and draws**: `set hardware seeed_xiao_ee02` (or
  `ee03`, `ee04` + `set panel <key>`, `ee05` likewise) and a restart, then
  `display_test bands`. GPIO43 is the panel's power switch AND the XIAO's
  UART0 TX; the panel takes it, so the console must be the USB-Serial/JTAG one.
- [ ] **EE02**: both halves of the 13.3" panel refresh (second CS GPIO41) with
  the T133A01 colours the E1004 shows.
- [ ] **The 7.09" kit** (`seeed_xiao_ee02_7in09`): `display_test bands` crosses both
  halves the right way round in the six inks (a refresh is about 27 s), the log
  says `"variant":"GDEB0709E01"`, and the panel draws again after its sleep.
  If it never powers up, Good Display's own registers (the `GDEP133C02`
  variant's, near enough) are the first thing to try.
- [ ] **EE03**: the `it8951: 1872x1404 … VCOM -1400 mV, mirrored, temperature
  NN C` line, the picture the right way round (the E1003's `mirror_x`), and a
  real temperature from the SHT40 on I2C 42/41.
- [ ] **Keys and battery**: `buttons` shows GPIO2/3/5 (GPIO2/3/8 on the EE05)
  and they fire; the battery reads a sane voltage (GPIO1 ÷2, switch GPIO6,
  GPIO39 on the EE05).

### reTerminal E1003 bench

Run on a real E1003 on 2026-11-10: the panel, the picture the right way round,
partial refresh, the GT911 (no mirror, no swap), the keys, the buzzer, the LED,
the up-from-the-bottom swipe, I2C and the battery all work. Still open:

- [ ] **The other edge swipes**: down from the top opens the settings, in from
  the left and right are `back` and `forward`.
- [ ] **The TF socket** mounts with its power on GPIO39 (none was seated).
- [ ] **Voice**: `mic 2` reads a peak; REFRESH held talks.
- [ ] **Deep sleep on battery**: unplugged, it sleeps between renders, a tap or a
  key wakes it (`wake` cause `touch` / `button`), and it stays up for
  `awake_input` seconds after the last one.
- [ ] **Heavy scenes**: Word clock renders in about 60 s and trips the task
  watchdog, Map can run out of memory and restart. Both want more headroom than
  the 2.5 MiB grey canvas leaves on 8 MB.

### Waveshare PhotoPainter / 13.3E6 bench (the codec, `fos_codec.c`)

- [ ] **The chips answer**: `i2c` lists es8311 and es7210 on the board's bus
  (47/48 on the PhotoPainter, 41/42 on the 13.3E6); `status` prints `codec:`.
- [ ] **The speaker**: `beep` and a press's clicks come out of the speaker
  at a sensible volume (ES8311 volume 0xBF, amplifier on for the note); no
  pop or hiss between notes (the amplifier is switched off at the rest).
- [ ] **The microphone**: `mic 2` reads a peak in the thousands; KEY1
  (PhotoPainter) / BOOT (13.3E6) held talks and the transcript is right
  (the left ADC slot is the one taken: if it is silence, the microphones
  are on the right slot or need the TDM mode).

### reTerminal E1002 bench (voice chat, `docs/voice-chat.md`)

Bench 2026-10-24 (E1002 over USB, a backend running the branch): `mic 2` read
peak 5162; "Switch to the calendar." was transcribed, answered and applied
(`commands:sync received 1`, Calendar rendered); the keys' `up` edges
logged `claimed:true`. "Write Hello World on the board" ran `activate_scene`
then `set_scene_state`, and without the render hold the switch's render
(45 s on this panel) showed the notice over the old text, the state a second
refresh later — the hold (`docs/voice-chat.md` "The notice") is the fix to
confirm. Still open:

- [ ] **Hold REFRESH on a cloud-managed frame** ends the same way (the
  cloud route is integration-tested only): `voice:reply` with the transcript,
  the switch delivered over the socket.
- [ ] **By ear**: the sparkle at 1 s in place of the first hold "dun", no
  further duns and no release click on the key, every two seconds after the
  release a tiny high tick while the
  upload finishes and a quiet low bop while the answer is awaited (none
  while listening),
  three rising notes when the chat switched a scene, two when it
  only answered, one low note for nothing heard, two low notes on an error,
  the dull pair for a hold while a session still answers. The sparkle must
  not show up in the transcript (the first 300 ms are dropped).
- [ ] **By eye**: the notice box across the bottom of the panel — the
  sentence in quotes and the reply — on ONE render that carries both the
  switch and the state ("Write Hello World on the board" from another scene:
  the Message board with "Hello World" and the notice in the same refresh,
  `voice:shown` right before `render:done`, no second `render:scene`), and as
  a repaint of the last image when the chat only answered ("What's on the
  frame?": the photo stays, no `render:scene` at all); the next render takes
  it off. An error shows its sentence ("I didn't catch that…" for silence).
- [ ] **"Voice chat may"** (Settings → Buzzer and microphone, `docs/voice-chat.md`
  "What the voice chat may do"): with **Use installed scenes** off, "switch
  to the calendar" is declined in a sentence and nothing is queued
  (`voice:reply` names no tool, `commands:sync received 0`); with **Create
  new scenes** turned off "show me a banana" is declined the same way, and
  on (the default) it previews the picture; with **Change settings** off
  "rotate the frame" leaves it unturned; with **Access photo albums** off
  "show the summer photos" is declined, and on (the default) it installs the
  album scene next to the frame's scenes and shows it (`docs/photos.md`: the
  frame's own share link, one photo a render). Once on the backend and once
  on a cloud-managed frame; the switches save with the frame's Settings and
  apply to the next sentence without a push.
- [ ] **No microphone, no controls**: on the E1004 (no microphone reported)
  the Settings panel shows the Microphone GPIO pins and neither the Voice
  chat switch nor "Voice chat may"; setting clock 42 and data 41 makes them
  appear, -1 takes them away again.
- [ ] **"Show me a banana"** (with **Create new scenes** on) pushes a preview scene (`Voice: a banana`, an
  Unsplash photo; "generate a banana" → OpenAI art when the project has an
  `openAI.apiKey`) next to the saved scenes and shows it in the one render
  with the notice; "switch to the calendar" afterwards still works. On a
  cloud frame the sources are the groups granted to its scenes only.
- [ ] **"Rotate 90 degrees"**: the answer reaches the panel (un-rotated, with
  the notice), THEN the frame restarts and comes back rotated; "every ten
  minutes" changes the interval without a restart.
- [ ] **Early release** (REFRESH up before 1 s) is an ordinary press (a
  refresh, as before); a second hold while the first is still answering gets
  the dull pair.
- [ ] **The binding moves**: Settings → Button actions → REFRESH long press
  set to Refresh and LEFT long press to Voice chat (`event_map` in the
  settings change log): LEFT held now talks, REFRESH held refreshes, nothing
  else changes; the row offers Voice chat for long presses only.
- [ ] **Wake from deep sleep with REFRESH held** records at once and
  uploads once Wi-Fi is up (`voice:sent` after `wifi` connected); an E1002
  with `voice_chat 0` gives the dull pair at the hold and nothing else.
- [ ] **Settings** → GPIO buttons → "Voice chat" off/on reaches the frame
  live on both planes (`voice_chat` in the settings change log).

### reTerminal E-series peripherals bench (the SD slot, the LED, the clock, the charger)

Bench 2026-10-25 (E1002 over USB, cloud-enrolled, a 64 GB FAT32 card seated,
firmware from the branch flashed into both OTA slots of its 8 MB layout):
the board provisioned before the keys existed came up with the slot on
(`SD assets mounted at /srv/assets (60906 MB, … on the panel's SPI bus)`),
`i2c` found `sda19/scl20: pcf8563 sht4x; sda39/scl40: sy6974b`, the charger
read `usb_power=1 charging=1` and the metrics said `onBattery:false` with
USB in (the old firmware said true), the first SNTP sync wrote the PCF8563
and the next reset said `rtc: clock set from the PCF8563: 2026-10-25
00:09:36 UTC` before Wi-Fi, `display_test bands` refreshed the panel on the
shared bus (`ESP_OK`) and `usb_api list-assets` read the card right after,
`led blink` / `beep` ran, the cloud hello carried `ledPin 6`, `ledType
gpio_inverted`, `rtc`, `charger`, `climateSensor`, `sdCard`. Internal RAM
idled at 80 KB free as before the branch. Two things found on the bench and
fixed: the PCF8563 NACKed every write (I2C error 0x103) until the USB
Serial/JTAG PHY was detached from GPIO19/20 (the S3's USB pads, which these
boards use for I2C), and the SNTP callback wrote the clock on lwIP's thread,
now a flag the render pass acts on. A frame with no scenes loaded logs
"retrying in 10 s" and does not (the pass waits the whole interval; a
manual `render` runs it); older than this branch, noted here. Unplugged for
a few minutes, the metrics read `usbPower:false charging:false
onBattery:true` (3902 mV) and flipped back on the replug. The LED blinks on
`led blink` and is held lit through a voice recording (`fos_led_hold`).
Still open:

- [ ] **Hold REFRESH on a cloud-managed frame** ends the same way (the
  cloud route is integration-tested only): `voice:reply` with the transcript,
  the switch delivered over the socket.
- [ ] **By ear**: the sparkle at 1 s in place of the first hold "dun", no
  further duns and no release click on the key, every two seconds after the
  release a tiny high tick while the
  upload finishes and a quiet low bop while the answer is awaited (none
  while listening),
  three rising notes when the chat switched a scene, two when it
  only answered, one low note for nothing heard, two low notes on an error,
  the dull pair for a hold while a session still answers. The sparkle must
  not show up in the transcript (the first 300 ms are dropped).
- [ ] **By eye**: the notice box across the bottom of the panel — the
  sentence in quotes and the reply — on ONE render that carries both the
  switch and the state ("Write Hello World on the board" from another scene:
  the Message board with "Hello World" and the notice in the same refresh,
  `voice:shown` right before `render:done`, no second `render:scene`), and as
  a repaint of the last image when the chat only answered ("What's on the
  frame?": the photo stays, no `render:scene` at all); the next render takes
  it off. An error shows its sentence ("I didn't catch that…" for silence).
- [ ] **"Show me a banana"** pushes a preview scene (`Voice: a banana`, an
  Unsplash photo; "generate a banana" → OpenAI art when the project has an
  `openAI.apiKey`) next to the saved scenes and shows it in the one render
  with the notice; "switch to the calendar" afterwards still works. On a
  cloud frame the sources are the groups granted to its scenes only.
- [ ] **"Rotate 90 degrees"**: the answer reaches the panel (un-rotated, with
  the notice), THEN the frame restarts and comes back rotated; "every ten
  minutes" changes the interval without a restart.
- [ ] **Early release** (REFRESH up before 1 s) is an ordinary press (a
  refresh, as before); a second hold while the first is still answering gets
  the dull pair.
- [ ] **The binding moves**: Settings → Button actions → REFRESH long press
  set to Refresh and LEFT long press to Voice chat (`event_map` in the
  settings change log): LEFT held now talks, REFRESH held refreshes, nothing
  else changes; the row offers Voice chat for long presses only.
- [ ] **Wake from deep sleep with REFRESH held** records at once and
  uploads once Wi-Fi is up (`voice:sent` after `wifi` connected); an E1002
  with `voice_chat 0` gives the dull pair at the hold and nothing else.
- [ ] **Settings** → GPIO buttons → "Voice chat" off/on reaches the frame
  live on both planes (`voice_chat` in the settings change log).

### reTerminal E-series peripherals bench (the SD slot, the LED, the clock, the charger)

Bench 2026-10-25 (E1002 over USB, cloud-enrolled, a 64 GB FAT32 card seated,
firmware from the branch flashed into both OTA slots of its 8 MB layout):
the board provisioned before the keys existed came up with the slot on
(`SD assets mounted at /srv/assets (60906 MB, … on the panel's SPI bus)`),
`i2c` found `sda19/scl20: pcf8563 sht4x; sda39/scl40: sy6974b`, the charger
read `usb_power=1 charging=1` and the metrics said `onBattery:false` with
USB in (the old firmware said true), the first SNTP sync wrote the PCF8563
and the next reset said `rtc: clock set from the PCF8563: 2026-10-25
00:09:36 UTC` before Wi-Fi, `display_test bands` refreshed the panel on the
shared bus (`ESP_OK`) and `usb_api list-assets` read the card right after,
`led blink` / `beep` ran, the cloud hello carried `ledPin 6`, `ledType
gpio_inverted`, `rtc`, `charger`, `climateSensor`, `sdCard`. Internal RAM
idled at 80 KB free as before the branch. Seen once and not reproduced: with
`render` and two `usb_api list-assets` (a 33 KB JSON of a 300-entry card
held in internal RAM) back to back, the console and the render task went
silent while the cloud socket stayed up; a second identical run only showed
`freeHeapMallocKB: 0` for the moment of the listing and recovered. Watch
for it. Unplugged for a few minutes, the metrics read `usbPower:false
charging:false onBattery:true` (3902 mV) and flipped back on the replug.
Still open:

- [ ] **By eye**: the LED with the two clicks of a press and each tick of a
  hold, held lit for a whole REFRESH hold (the recording) and back to the
  ticks and the answer after the release, with `set buzzer_pin -1` too;
  Settings → "Buzzer, LED and microphone" shows `6 on the frame` and setting
  -1 darkens it live.
- [ ] **`deep_sleep_on_battery 1` with USB in** stays awake, and sleeps
  between renders once unplugged (the switch is off on the bench frame).
- [ ] **The RTC through a real power cut.** Twice on the bench E1002 the rear
  switch (30-60 s off) came back with `{"event":"rtc","action":"boot",
  "loaded":false,"reason":"not_set"}`: the PCF8563 raised its integrity flag,
  so it lost power with the board; the firmware waited for SNTP and wrote it
  back, as designed. A reset that keeps power (`esptool`, the reset button)
  loads the clock from the chip every time. Check the CR1220 holder on that
  board (the E1002 V1.2 schematic feeds RTC_VDD from the cell through a
  diode); with a cell in, the cold boot should say `loaded:true`.
- [x] **The E1004** (bench 2026-10-25, frame 70 on the self-hosted backend, the
  32 MB image): the boot found `sda19/scl20: pcf8563 sht4x sy6974b` (the
  charger on the clock's bus, as its schematic says), mounted the preinstalled
  16 GB card on the panel bus through the migration path, kept its clock
  through a reset, and decided `deepSleep: off, onBattery: false, usbPower:
  true` with `deep_sleep_on_battery 1` — the desk-bound E1004 stays awake on
  USB now. `display_test bands` (the 13.3" refresh, 1200x1600) came back
  `ESP_OK` on the shared bus and `usb_api list-assets` read the card right
  after; `i2c sync` wrote the clock first time. Its LED is lit HIGH (the
  table said inverted and it idled lit, blinking dark on a press; fixed in the
  table and the preset, `set led_type gpio` on a board whose NVS already
  holds the earlier default). Seen by eye on the fixed polarity: dark at
  rest, green on a press, and only a blink of green at reset now that the
  pin is claimed dark at boot. Nothing left to see on this board.
- [ ] **The WS2812 kind** (no board with one is to hand): `set led_type
  ws2812` on a pin with a pixel lights it soft white per note.

### HyperPixel 4.0 bench

One display path on every board (`driver:hyperPixel4` logs `"path":"kms"`):
setup enables `vc4-kms-v3d` and the kernel's `vc4-kms-dpi-hyperpixel4*`
overlay, which inits the panel, owns the backlight and brings touch up; the
driver only writes fb0. Pi 0–4 used a firmware-DPI path until 2026-09-22 —
it never brought a panel up (a Square on two Pi Zero Ws showed a fixed stripe
pattern) while the kernel's overlay drove the same panel on the same Zero, so
it was removed; setup now strips its config.txt block from old cards.

Bench notes from the passes so far (Pi 5 + 4.0 Touch, Zero 2 W + Round
touch, both 2026-09-19):

- The touch-test scene is `repo/scenes/samples/Touch test` (install it from
  the samples): a dot follows the pointer, the scene names the gesture it
  saw, and a held drag draws its path from the press (a ring) to the finger,
  a small dot per move the scene heard, kept until the next press. On e-paper
  the path is drawn once, at the lift. Test orientation at an OFF-diagonal
  point: a transposed axis is invisible on the diagonal, and that mistake has
  been made once.
- `dtparam=i2c_arm=on` makes `drm-rp1-dpi` fail with no fb0 (GPIO 2/3 are
  DPI pins) — setup writes `i2c_arm=off` and `spi=off` for that reason; a
  later `dtoverlay=i2c-gpio` silently re-points the touch bus at GPIO 23/24.
- `systemctl stop frameos` puts the panel to sleep AND frees the backlight
  GPIO, so a raw `cat > /dev/fb0` test pattern shows nothing afterwards.

- [ ] **Pi 0–4, HyperPixel 4.0 (`pimoroni.hyperpixel4`, `…_touch`):** first
  deploy writes `dtoverlay=vc4-kms-v3d` + `dtoverlay=vc4-kms-dpi-hyperpixel4`
  (`,disable-touch` without touch), reboots once, and the panel shows the
  scene in its native 480x800 portrait; `rotate: 90` / `270` gives 800x480.
  With touch: `dmesg | grep -i goodix` shows the controller, `driver:evdev`
  lists it, and the touch-test dot lands under an OFF-diagonal finger. "Turn
  display off / on" blanks and restores fb0.
- [ ] **A card set up the old firmware-DPI way converts** through a normal
  FrameOS update: config.txt ends with no `dpi_*` / `gpio=…=a2` /
  `frameos-hyperpixel4*-touch` lines and the panel comes up on the next boot.
- [ ] **HyperPixel 4.0 Square on a Pi 3/4** (the kernel overlay drove it on a
  Pi Zero W and a Pi 5).
- [ ] **Touch on a rotated frame:** at `rotate` 90 / 270 the touch-test dot
  is still under the finger (rotate 0 passed on the Pi 5).
- [ ] **"Turn display off / on" end to end on the Pi 5** (menu → event →
  driver). The write the driver makes (`echo 1 > /sys/class/graphics/fb0/blank`)
  was run by hand as uid 990 and took `bl_power` 0 → 4 and DPMS On → Off.
- [ ] **HyperPixel 2.1" Round on a Pi 5 (`"path":"kms"`):** setup writes
  `dtoverlay=vc4-kms-v3d` + `dtoverlay=vc4-kms-dpi-hyperpixel2r`, the panel
  shows the scene, "Turn display off / on" blanks and restores it. No touch
  there by design (the kernel's init bus holds the touch bus's pins). Same
  code shape as the 4.0's KMS path, which passed; this one has not met a
  panel.
- [ ] **Round touch during a display power change:** a finger on the glass
  while "Turn display off / on" runs is the one window where the init bus and
  the kernel's I2C can collide (nothing arbitrates GPIO 10/11). Expected
  worst case: a garbled panel until the next init. Off/on with nobody
  touching passed.
- [ ] **Moving a card between HyperPixels and boards:** change the device
  4.0 → Square → 2.1" Round and back; after each deploy + reboot config.txt
  holds exactly one `dpi_timings=` line and at most one HyperPixel
  `dtoverlay=` line.

### Input on a Pi

- [ ] **Input v2 on a Pi (2026.9.23, `docs/events.md` "Input"; run in the
  preview and under tests, never on hardware):** with a USB mouse on a
  framebuffer / HyperPixel frame the drawn cursor moves along the picture's
  axes at `rotate` 0 and 90, hides 5 s after the last motion, and a click of
  it is a `pointerDown` at the cursor; on the Touch test the gestures come
  out right (`tap`, `doubleTap`, `longPress` while still held, `swipe left`);
  two fingers are two `pointerId`s; a keyboard plugged in AFTER boot is found
  (`driver:evdev … listening`), is grabbed (`grabbed: true`; Ctrl+Alt+Del does
  nothing), and the Keyboard test shows `Shift+H` as `H` under the `us` layout
  and `z` for KEY_Y under `de` (`inputSettings.keyboardLayout`); a GPIO button
  held 2.5 s logs a `gpio` `down`, then on the release a `gpio` `up` and a
  `button` `longPress`, both with `durationMs` near 2500, and the Counter
  sample counts one per press (a quick double is one `doublePress`, a hold one
  `longPress`).
- [ ] **GPIO buttons on a Pi (Inky Impression):** the fastest tap and double
  tap you can make register with the 30 ms lgpio debounce (`down`, `up`,
  `press`; `down`, `up`, `down`, `doublePress`, `up`), and a slow press does
  not bounce into two. The same checks passed on the E1004, sounds included
  (2026-10-18).

### Sound on a Pi (`docs/audio.md`, #1424)

No Pi with a speaker was to hand: the Linux side (ALSA, the outputs and the
route, the mixer, a video's soundtrack, the inputs) ran under tests and in
Docker alone. The two bench Pis (Cloud-W, Cloud-5) drive a HyperPixel and
have no output.

- [ ] **Pi 4 or 5, Raspberry Pi OS, HDMI with speakers plus the jack:** the
  Video player and Camera wall have sound; HDMI unplugged, sound moves to the
  jack within about 5 s and back when it is plugged in again; "Media plays
  on: Headphone jack" moves it; the volume bar plays one note at the new
  level; Mute, a `volumeUp` key rule and a 22:00 schedule row all act.
- [ ] **A/V sync:** a clapperboard clip from a file and over http is within
  about 40 ms after a few seconds; a seek and a loop have no gap or wobble;
  note the second ffmpeg's CPU in `top`.
- [ ] **A USB card and an I2S HAT** (a HiFiBerry DAC): the automatic order is
  USB, HAT, HDMI, jack; a chosen card pulled out shows "(not connected)";
  feedback on one output and media on the other.
- [ ] **A Pi Zero 2 W on the new Buildroot base image:** `aplay -l` lists
  `b1` and `Headphones` and HDMI sound plays; note the CPU of a 720p film
  with sound and of a radio through `frameos.audio`.
- [ ] **A radio's song on Bookworm (ffmpeg 5.1):** whether it prints
  "Metadata update for StreamTitle" at the verbose level. If it does, the
  Sounds page and `meta.stream` follow the song; if not, only the first title
  shows.
- [ ] **One read:** `ps` shows one ffmpeg reading a video's source and a
  decoder reading a pipe, the router sees one download per URL, an MKV with a
  big sound track does not stall the picture, and a video played with
  `muted: true` has no `-map 0:a:0`.
- [ ] **The music scenes on a Pi with a speaker and a USB microphone** (once
  #1431 is in): Internet radio plays on while another scene shows, the
  Sounds page lists it and Stop ends it, its sleep timer stops it with
  another scene showing; Mixtape's equalizer and balance are heard and its
  spectrum follows the music; Voice memos records, the red mark shows while
  it records, and the microphone switched off stops it.
- [ ] **The buzzer's volume** (a reTerminal E1001): volume 30 is quieter than
  100; muted is silent while the LED still follows the notes; the commands
  act from a frame-map rule; `hardware.volume` reaches both planes.
- [ ] **Volume keys on a board rendered on the server** (a PhotoPainter or an
  RLCD with its speaker, or an E1001's buzzer): RIGHT bound to Volume up and
  LEFT to Volume down; each press sounds the signal at the new level at once,
  logs `event:mapped` and works with the Wi-Fi off; an arrow held still walks
  the scenes.

### Sound on an ESP32 (`docs/audio.md` "ESP32", #1432)

What ran: the ESP-Mosaico played a 128 kbps radio through its speaker for
minutes with no late buffer through scene switches, taps and renders, the
volume keys and Mute acted, Mixtape's bars and Internet radio played, and
Voice memos recorded; the Touch-AMOLED-1.75 recorded two memos in a row with
the round red mark (it plays, but nothing was heard: it needs a speaker attached).
Everything else is open:

- [ ] **The other codec boards, with a speaker:** the PhotoPainter, the
  13.3E6 and the RLCD 4.2 play an MP3 from the card and a radio; an e-paper
  refresh during playback leaves no late buffer (`audio` on the console); a
  press's click is mixed in, not cut off.
- [ ] **A radio when the Wi-Fi drops:** it comes back by itself; a `.pls`
  is followed; the ICY title moves in `meta.stream` and on the Sounds page.
- [ ] **An MP2 stream or a `.mp2` file** answers "an MP2 stream: this frame
  plays MP3 and WAV" and plays nothing (minimp3 is built Layer III alone).
- [ ] **A stop time:** `stopAt` a minute ahead fades over the last 2 s, the
  state becomes `stopped`, and the Sounds page said "Stops at" before.
- [ ] **Sleep and power:** `sound:awake` holds a deep sleep while a sound
  plays and lets it go after a pause; the amplifier goes off 3 s after the
  last sound and the idle current is back where it was before playback.
- [ ] **The reTerminal Sticky's buzzer** (docs/audio.md "Playing on a
  buzzer"; run 2026-12-23: a 128 kbps radio, Internet radio and Voice memos
  with no late buffer through renders, a scene written to flash, a note and a
  mute; a sound waits while the microphone is open): the volume from 1 to
  100 % by ear, Mixtape with files on a card, an hour of radio on the cell
  and what it draws, and the other buzzer boards listened to.
- [ ] **Recording on the boards with a buzzer** (a reTerminal E1001, the
  Sticky): Voice memos records from the PDM microphone and, on the E1001,
  says the memo plays elsewhere; there (whole refresh) no extra refresh for the
  mark, the LED on while it records; on the Sticky (partial) the mark up at
  once and off at the stop.
- [ ] **The voice key and a recording:** the voice key during a recording
  gives the reject cue; a recording started while the voice chat listens
  waits; switching the microphone off on the Sounds page ends a recording
  with the file whole.
- [ ] **A recording to the flash** (`storage: internal`, no card) stops at
  half the free flash and the file plays.
- [ ] **The two known gaps** (from #1432): the feedback source is listed only
  while the speaker stream is on, and on an LCD a recording makes every
  animation frame a whole-frame repaint (the mark marks the buffer written):
  measure Mixtape's frame rate while recording, against without.

### ESP32 bench

What already passed, so it is not repeated: flash-id detection picks the
4 MB C3 and 8 MB S3 generic images, a hand relayout of a 13.3E6 to the 32 MB
layout boots and takes a cloud OTA, "Apply frame settings" provisions a
board flashed by hand and carries on past keys an older firmware does not
know, and the self-hosted "Flash latest release" provisions a blank C3 end
to end.

- [ ] **Layout-matched release image on a 16 MB C3 (XTEINK X4):** "Flash
  latest release" picks `esp32-c3-16mb`, the "4MB layout / no OTA" warnings
  are gone, the board boots and later takes an OTA.
- [ ] **"Add frame → Connect & flash" on a 32 MB S3 (13.3E6)** picks
  `esp32-s3-32mb` in the browser click-through (the firmware side passed by
  hand). Note "Update firmware" keeps whatever layout the board has, so only
  this path exercises the pick.
- [ ] **Cloud flasher on a 16 MB XIAO:** the "Connect & flash" log says
  `Flash size 16MB: using the esp32-s3-16mb image built for that layout`,
  the board boots, and its first OTA check asks for
  `platform=esp32-s3-16mb`; an 8 MB board stays on `esp32-s3-generic`.
- [ ] **An ESP32-C3 from the cloud flasher** (TRMNL OG, XTEINK X4; added
  2026-11-25): on a plan with room for a frame the cloud draws, "Connect &
  flash" writes `esp32-c3-generic` (or the 16 MB layout on the X4), the board
  enrolls, and its panel shows the picture the cloud drew within a pull;
  on the free plan the flash is refused before the port prompt, with the
  link to the plans.
- [ ] **Backend OTA onto the release image** (needs an OTA-capable board on
  a self-hosted backend — the 4 MB C3 is not one): "Update over the air" /
  Full deploy logs `ota:backend downloading … verified`, the frames list
  and the OTA card spin with "updating firmware NN%" meanwhile (the button
  disabled), the board reboots into the release and the spinner clears, and
  a second request answers `up-to-date`. With HTTPS
  enabled on the frame, `status` says `https: … cert=yes key=yes` and the
  API answers on 8443. Finally a board still on a per-frame image from
  before release images must OTA onto the release image from the new
  manifest (the legacy `sha256` field) and verify from then on.
- [ ] **The event dispatcher's cloud and schedule paths on a board** (the
  console, render-rule, queued-dispatch, scene-switch and device-command
  paths passed on a reTerminal E1002, 2026-09-21). Still unseen, because they
  need a cloud that speaks `scene_event` and a schedule on the frame: a
  scene's control rail (`setSceneState` → `scene_event`) changes the picture
  while a render is NOT in progress, and answers `busy` — without dropping
  the WebSocket — when sent during a 13.3" render; watch the cloud task's
  stack high-water mark once, since `scene_event` runs scene handlers on it.
  A schedule entry firing a custom event reaches only a scene that declares
  it with `origins: ["schedule"]`, and the log says `event:refused …
  undeclared` otherwise. `POST /event/setCurrentScene` with `state` over
  HTTP, and a physical button press (origin `driver`), take the same C
  function the console does.

### Setup hotspot bench

The captive portal (#580: the dnsmasq drop-in on NetworkManager images, the
redirect-only listener on `10.42.0.1:80`) and the made-up hotspot credentials
(#579) have not met a phone.

- [ ] **The captive sheet:** a phone (iOS and Android) joining the setup
  hotspot gets the "sign in to network" sheet with the setup form in it, on a
  `raspberry-pi-64` / `raspberry-pi-5` image AND on the armv6 supplicant image
  (whose dnsmasq already answered every name). A frame with a screen shows
  its made-up `FrameOS-XXXX` name and password with the QR code, and the QR
  code joins.
- [ ] **"Saved!" inside the sheet:** it is a restricted browser that may not
  run the page's timers, so the move to the frame's LAN address may not
  happen there. The page reads right without script (a link, a `<noscript>`
  line); if the sheet closes the moment the hotspot drops, the link is what
  the owner uses. Decide whether the sheet needs a "Done, open the app" step.
- [ ] **A frame flashed before the drop-in:** root is read-only, so it gets
  the DNS half only with a new image. The portal still works there the old
  way (two QR codes), with the :80 listener bound but idle.

### Scene import bench

- [ ] **Import from a frame that ran standalone first** (`scenes_get` + the
  importer, `docs/cloud-frames.md` "Scenes the frame already had"): the
  scenes land, the one on screen stays there, and an album scene keeps its
  place after the push. So far covered by Nim, hub and auth-web tests
  against a fake device only.
