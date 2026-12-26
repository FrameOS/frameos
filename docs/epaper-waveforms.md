# Experimental e-paper waveforms

A frame with one of a few e-paper panels can run a waveform other than the
panel's own: faster updates, at the panel's risk. It is one setting, off
(`stock`) by default on every panel but the reTerminal Sticky's SSD2677 glass,
with its options beside it, set in a frame's settings on either control plane
or on the frame's own page, and every place that shows it says whose work the
waveform is and whose risk it is.

**Experimental, and at the owner's own risk.** These waveforms drive panels
outside what their makers sell them for. Fast updates wear the glass, ghosts
and stains may not come clean, and a custom waveform can damage a panel for
good. FrameOS takes no liability for that, and says so in one sentence (the
table's `risk`) wherever a waveform is picked: in bold red in both planes'
settings and the phone apps, and on the frame's own page in bold, red where
the panel has the color. FrameOS has run only Pulse
on a panel of its own, one reTerminal Sticky (2026-12-05: about 9.5 pictures a
second of the DVD logo, ghosting on 8 pulses a change and less on 12); Fastwave,
Spectra 6 fast refresh and Grey partial not yet: the tables and the checks are
tested on the host, the drivers' sequences are the authors' own.

## The table: `docs/epaper-waveforms.json`

| id | what | panels |
|---|---|---|
| `stock` | the panel's own waveforms | every panel |
| `fastwave` | black and white updates in about 0.1 s, no flash | `EPD_3in97` (the reTerminal Sticky's SSD1677), `EPD_1in54_V2` (SSD1681), `EPD_4in26` and the X4 Pro's SSD1677 batches (`EPD_4in26_X4PRO`), `EPD_5in79` / `EPD_5in79_BW` (two SSD1683s) |
| `spectra6-fast` | a full Spectra 6 color refresh about a quarter shorter | `EPD_7in3e` (SPD1657A) |
| `pulse` | black and white in short pulses that settle a picture over several; the panel counts as fast | `EPD_3in97_SSD2677` (the reTerminal Sticky's SSD2677) |
| `grey-partial` | a partial update that keeps the greys, in two passes; black and white in one | `EPD_3in97_SSD2677` and its four-grey mode `EPD_3in97_SSD2677_4G` |

Each entry has a `title`, a `summary`, a `warning`, the `panels` it is offered
on (driver names as a frame reports them: the Pi's `device` without
`waveshare.`, the ESP32's panel), its `options` (the ones it has, each with
the waveform's own value: "Options" below), what clears the ghosts it leaves
(its `stock_every` option, or `ghostRule: true` for the frame's own count of
the glass's wear) and a `credit` (`work`, `author`, `url`, `license`). Beside
the entries the file has the `risk` sentence and the `options` there are (a
name, a title, a unit, a summary, the least and the most each takes).
`python3 frameos/tools/generate_epaper_waveforms.py` writes the copies:

- `frameos/src/drivers/waveshare/ePaper/EPD_Waveform_gen.h` (the panel drivers,
  Pi and ESP32) and the same text as `embedded/esp32/main/fos_epaper_waveforms_gen.h`
  (the firmware's settings);
- `frameos/src/frameos/epaper_waveforms_gen.nim` (the Linux runtime and the
  frame's page on every host);
- `backend/app/utils/epaper_waveforms_gen.py`;
- `frontend/src/generated/epaperWaveforms.gen.ts` (the SPA on both planes,
  read by `frontend/src/utils/epaperWaveform.ts`);
- `ios/FrameOSKit/Sources/FrameOSKit/Generated/EpaperWaveforms.gen.swift`
  (the iOS app, read by `Contracts/EpaperWaveforms.swift`);
- `android/kit/src/main/resources/net/frameos/kit/epaper-waveforms.json`
  (the Android app, read by `contracts/EpaperWaveforms.kt`).

It also holds the cloud contract (`docs/cloud-frames-contract.json`
`settings.epaper_waveform`) to the same ids, and its
`epaper_waveform_options` to a text long enough for any waveform's options.
The backend suite runs its `--check` (`app/utils/tests/test_epaper_waveform.py`).

## The setting

**Where nobody chose one**, a panel runs its own waveform, but for a panel in
a waveform's `defaultPanels`: the reTerminal Sticky's SSD2677 glass runs
`grey-partial` (owner, 2026-12-22). The ESP32 keeps "nobody chose"
(`EPD_WAVEFORM_UNSET`, 255) apart from stock and asks
`EPD_WaveformDefaultForPanel` once the display is up and the glass is known;
from then on it reports, shows and keeps that waveform. Stock chosen stays
stock. A board set up before this has stock written in its NVS by its first
save, which nothing tells from a choice, so it stays on stock until somebody
picks another. A backend is told of a choice alone: with none held it shows
the panel's default. The risk and the credit show with it as with one picked.

| where | how |
|---|---|
| FrameOS Cloud | the contract's `epaper_waveform` (`set_settings`, a restart; since 2026.12.6 on Linux and the ESP32); the frame reports `hardware.epaperWaveform` and the mirror follows it |
| a backend | `device_config.epaperWaveform` (a USB provisioning writes `epaper_waveform`); a Pi gets it in frame.json `deviceConfig.epaperWaveform` with its next deploy, an ESP32 on its settings pull (`epaperWaveform`) |
| the frame's page | Display, "Waveform", only on a panel that offers more than stock (the host hands over `epaperWaveforms`, the ids its panel has, and `epaperWaveform`); the page has the words; a new one restarts the frame and the plane adopts it from the `settings:frame` line |
| an ESP32's console | `set epaper_waveform fastwave` (or `stock`, `spectra6-fast`; NVS `epd_waveform`, the code; next boot) |

The options travel the same way, as one text beside the waveform:

| where | how |
|---|---|
| FrameOS Cloud | the contract's `epaper_waveform_options` (a string of 128 characters at most, a restart); reported as `hardware.epaperWaveformOptions` |
| a backend | `device_config.epaperWaveformOptions`; frame.json `deviceConfig.epaperWaveformOptions`, an ESP32's settings pull (`epaperWaveformOptions`) |
| the frame's page | Display, "Waveform options", under the waveform while an experimental one is picked: a box of text, empty showing the waveform's own values; adopted from the `settings:frame` line like the waveform |
| an ESP32's console | `set epaper_waveform_options stock_every=100 stock_quiet_ms=1000` (NVS `epd_wave_opt`; next boot), `set epaper_waveform_options ""` for the waveform's own |

A panel that does not offer the waveform picked runs its own, and says so
once in the log. The SPA (`EpaperWaveformField`, beside Auto-rotate in the
frame's display settings, on both planes and on a Pi's own admin page) and the
phone apps (`epaperWaveformChoice` in both kits) draw the field only for a
panel in the table, and show the summary, the warning and the credit of the
one picked under it, then the risk sentence and the options: a text field
whose placeholder is the waveform's own values, and what each option is.

## Options

What a waveform lets its owner change is a list in the table (`options`), and
each waveform names the ones it has with its own value. A frame keeps what its
owner set as **one text of `name=value` pairs** (`stock_every=100
stock_quiet_ms=1000`), a space, a line, a comma or a semicolon apart. Nothing
but the driver's C reads it (`EPD_SetWaveformOptions`, after `EPD_SetWaveform`,
before the panel's first init): what is not named keeps the waveform's own
value, a name the driver does not know is passed over, a value outside its
option's bounds is brought in to them, and what is no number is passed over.
So a newer plane's text is safe on an older frame, and no plane, app or page
checks the pairs: to them it is text of 128 characters at most (the freeze's
"no new copy of a rule in a second language").

| option | what | own value | takes |
|---|---|---|---|
| `stock_every` | a stock refresh after this many refreshes on the waveform, itself counted | 10 (Fastwave, Spectra 6) | 2 to 1000 |
| `stock_quiet_ms` | the stock refresh waits until the panel has had nothing new to draw for this long; 0: it takes the place of an update | 1000 (Fastwave), 0 (Spectra 6) | 0 to 60000 |
| `stock_late` | how many more updates may run on the waveform while the stock refresh waits for its quiet | 20 (Fastwave), 0 (Spectra 6) | 0 to 1000 |
| `fastwave_drive` | frames a changing pixel is driven; 0: the table's own (8 on the SSD1681, 12 on the SSD1677, 10 on the SSD1683) | 0 | 0 to 20 |
| `fastwave_settle` | frames a driven pixel rests at 0 V before the rails go down | 1 | 0 to 8 |
| `spectra_drop` | how many of row 0's pairs the recipe takes out of every block; what the checks refuse is a stock refresh | 4 | 0 to 8 |
| `pulse_white`, `pulse_black` | pulses a pixel that turns white, or black, gets | 12 | 1 to 31 |
| `pulse_first` | pulses a pixel's first change after a full refresh gets | 24 | 1 to 31 |
| `pulse_frames` | frames a pulse, at 85 Hz | 4 | 1 to 32 |
| `pulse_rest` | frames at rest after a pulse's drive, the rails kept up; 0: FreeInk's table as it is | 0 | 0 to 4 |
| `temp_min`, `temp_max` | the temperatures (°C, the board's own sensor) the waveform runs in; outside them the panel's own partial update | 10, 40 (Pulse); 18, 32 (Grey partial) | 0 to 60 |
| `vcom_offset` | added to the VCOM the panel measured of itself, in the controller's steps | 9 | 0 to 20 |
| `grey_black`, `grey_white` | frames that drive a pixel to black, and from black to white | 12, 14 | 1 to 31 |
| `grey_whiten` | frames that whiten a grey before it is driven again | 7 | 1 to 15 |
| `grey_light`, `grey_dark` | frames from white to light grey, and to dark grey | 2, 4 | 1 to 15 |
| `grey_quick` | on four greys, while pictures come quickly, a change to a grey goes up black or white in one pass and the greys come once the pictures stop; 0: every update draws its greys | 1 | 0 to 1 |
| `wear` | how much wear the glass stands before a full refresh, in changes a pixel: a quarter of its tiles changed this many times each, or one tile sixteen times as many (`fos_partial_refresh.h`, `ghostRule` waveforms only) | 1 (Pulse), 3 (Grey partial) | 1 to 8 |

What is not an option stays the author's: the rails, VCOM, the frame rate and
the tables' shape. A longer drive, a `stock_every` of hundreds and a deeper
Spectra cut all wear a panel more or leave more on it; that is what the risk
sentence is for.

## What the driver does

The drivers share one C file, `ePaper/EPD_Waveform.c` (`EPD_Waveform.h`):
the choice (`EPD_SetWaveform`, from `waveshare.nim` on a Pi and
`fos_display_init` on an ESP32, before the panel's first init), the tables
and checks, and the rule every hook follows:

- **The first refresh after a start is stock, and so is every
  `stock_every`-th** (10 unless the frame says otherwise): a full refresh
  clears what fast ones leave. `EPD_Waveform_Take(code)` says whether this
  refresh may be the experimental one and `EPD_Waveform_Note(custom)` counts
  what ran. The count survives an ESP32's deep sleep (`RTC_NOINIT_ATTR`). A
  waveform with `ghostRule` (Pulse) runs only in a partial-update panel's
  updates, and the display layer's own count of the glass's wear
  (`fos_partial_refresh.h`) decides its full refreshes, which are stock.
- **The stock refresh waits for a quiet moment** where the waveform says so
  ("The stock refresh" below): the owner's `stock_quiet_ms`.
- **Anything that fails runs the panel's own.** No exception is a reason to
  leave a frame blank.

### The stock refresh

**It is not the answer to an update** where the waveform has a
`stock_quiet_ms` (Fastwave: a second). A tap answered with the panel's own
flashing refresh, because it happened to be the tenth, is the slow update the
waveform was picked to be rid of. So once `stock_every` - 1 refreshes ran on
the waveform the stock one is **owed** (`EPD_Waveform_StockOwed`, the quiet it
waits for), updates stay on the waveform, and the host draws the picture on
the glass again with the panel's own waveform once nothing new was drawn for
that long (`EPD_Waveform_StockNow`, then an ordinary full refresh):

- An ESP32 does it from the render task's idle wait (`stock_refresh_if_quiet`
  in `fos_client.c`, `fos_display_stock_wait_ms`). The quiet is counted from
  the last picture and the last touch or key, never under a finger. The
  picture is the display layer's own copy of the glass (the one its partial
  updates keep, or one kept for this on a panel without them), so a board a
  plane renders for gets it too, and a notice drawn over the glass is not
  painted over with the scene.
- A Pi does it from the driver's callback (`waveshare.nim` `render`, asked for
  with `requestEarlierRender`): the runner hands the driver the frame it has,
  and the scene is not run again.

A frame that never goes quiet gets it after `stock_late` more updates, in the
place of one. With `stock_quiet_ms` 0 (Spectra 6: a color refresh is no
answer to a tap anyway, and the same picture twice would be two of them)
every `stock_every`-th refresh is the stock one, as it was before the options.
A board on Fastwave that sleeps deeply between pictures never waits: its
driver's copy of the glass is gone at each wake, so each of its refreshes is
stock already. Spectra 6 needs no copy and keeps its count through the sleep:
there the stock refresh takes the place of an update, at `stock_every` or,
with a quiet set that a sleeper never has, `stock_late` updates later.

### Fastwave

A table in the controller's RAM (`0x32`, and `0xB2` for the 5.79"'s second
chip; its drive and settle frames the options `fastwave_drive` and
`fastwave_settle`), the rails up (`0x22 0xC0`), one update on the table in RAM (`0x22 0x0C`:
no OTP load, which would replace it), the rails down. It drives only the
pixels that change, so the old-picture plane (`0x26`) must hold what the glass
shows: the drivers keep a copy of the last picture while Fastwave is picked (a
Pi's full path, the 1.54" and 4.26" on both hosts; the ESP32's 5.79" partial
path is handed it by the display layer), and any write that is not the
driver's `Display` forgets it, so the next refresh is stock.

The reTerminal Sticky's older glass (`EPD_3in97`, an SSD1677 like the 4.26")
takes the 4.26"'s table in its partial updates, which the display layer hands
the picture on the glass; a full refresh stays the panel's own. It keeps the
rails up between updates (`0x22 0xCC`, then `0x0C`) until the driver's
`Rest`: dmellok measured raising and lowering them as about 230 ms of a short
update on this glass, and Fastwave's table ends on an undriven frame, so
nothing is driven while they wait. SolarOS's measurements of the glass (one
group execution, the vendor's voltages) are not used: the drive and settle
frames are the options.

### Spectra 6 fast refresh

Built at each refresh from the waveform the panel itself loaded for its
temperature, never from a stored table: after its reset the driver reads the
800-byte table back from register `0xA1` (a 3-wire SPI read:
`DEV_SPI_ReadRegister`, spidev's `SPI_3WIRE` on a Pi, a half-duplex device on
an ESP32), applies the "fast73" recipe (the row-1 shake removed and four of
row 0's pairs dropped, in every block: `spectra_drop`), checks the result as the research's
lint does (structure, block length, charge balance at the rails written, the
border slot, the hang patterns, VCOM) and only then uploads it (`0x20`) with
the set's own rails (`0x01`) and VCOM (`0x82`), the waveform taken from the
register (`PSR 5F E9`). Every refusal is a stock refresh, logged as
`waveform:stock` with its reason; a fast one logs `waveform:spectra6-fast`
with both frame counts.

A Raspberry Pi 5's SPI (RP1) has no 3-wire mode: there the read fails and
every refresh is stock.

### Pulse

The reTerminal Sticky's SSD2677 glass (`EPD_3in97_SSD2677`, the boards from
November 2026), on the ESP32: SolarOS's pulse waveform
(`epd_3in97_ssd2677_pack.c`, `epd_3in97_ssd2677.c`). At the partial init the
driver resets the controller (which lets the factory waveform go) and loads a
535-byte waveform into its RAM (`0x20`: seven parameter bytes, then six tables
of eight 11-byte groups for VCOM, the pixel codes `00`, `01`, `10`, `11` and
the power mode), the panel setting left as it is so the OTP's voltages stay.
That waveform is a **pulse**: 4 frames at a fixed 85 Hz (`0x30 = 0x05`), about
60 ms, that moves a pixel coded `01` part of the way to white and one coded
`10` part of the way to black, and holds `00` and `11` at VCOM.

So a picture is not one update but a budget: a pixel whose target turns gets
12 pulses towards it (five bit planes of counts, `fos_ssd2677_pulses_t`, with
the targets and the deep pixels 336 KB of PSRAM), a new picture retargets
between pulses (a pixel that turns back gets a new budget the other way, one
whose target stays keeps what it has left), and each pulse sends only the
rectangle where pulses are left (`0x83`, with the last pulse's, whose finished
pixels go back to held), each pixel in it towards its target or held. A
rectangle the controller holds already is not sent again: until a target
turns or a pixel finishes the next pulse's stream is the last one's, and the
pulse is its start alone (`0x12`), as SolarOS runs it. The whole glass is
96 KB, 77 ms on the bus at 10 MHz, longer than the pulse it starts: by that
arithmetic a page that turned settles in about half the time (12 pulses in
0.8 s where they took 1.6), and a small thing that moves gains nothing.
SolarOS gives a change 8 pulses; on the owner's Sticky they left the moving
DVD logo's trail grey, 12 did not (2026-12-05). A partial update is one pulse, started and not
waited for; the display layer runs the rest between renders
(`fos_display_pulse_step`, from the idle wait and the wait between animation
frames, a tick apart) and drains them before the panel is put away
(`fos_display_park`). With it the panel is **fast** (`fos_display_fast`): a
scene below a second animates, and `app.frame.fast` is true. Full refreshes
stay the factory's, by the frame's count of the glass's wear (`ghostRule`).

A full refresh drives every pixel further than pulses go, so a pixel's first
change after one gets 24 pulses (**deep** pixels, a bit each, cleared at the
change): with 12 the logo's place at the refresh stayed on the glass as a
grey ghost until the next. And pulses go on from a full refresh at once: the
refresh streamed every pixel as itself twice (`00` or `11`, which a pulse
holds) into the controller's RAM, and the reset that loads the pulse again
(the panel's supply stays on, no deep sleep between) either keeps the RAM or
clears it to a held code, so the first pulse sends only its own rectangle,
not a held one over the whole glass (80 ms of the half second the DVD logo
stood still after each refresh; the power off, the reset and the power on
before the next pulse are the rest). Were that wrong, the glass outside the
moving thing would drift with every pulse until the next full refresh.

A pulse the controller does not take (BUSY does not fall within 50 ms of the
start) or does not end (2 s) is not counted, as SolarOS counts none, and no
pulse follows it: the glass is between two pictures, so the display layer
draws the last one with the panel's own full refresh
(`fos_ssd2677_pulse_failed`; before a deep sleep too, `fos_display_park`),
whose reset is what a stuck controller gets, and pulses go on after it. Three
such pulses with none run between and the frame is on the panel's own partial
updates until it starts again (SolarOS leaves its pulse mode at the first).
A start nobody watched is not a failed one: a flash erase stops both cores
for longer than a pulse lasts, so BUSY not looked at for 10 ms is taken as a
pulse that ran.

The reuse of the controller's RAM and the failed pulse were written after the
run on the owner's Sticky (2026-12-17, from a second reading of SolarOS's
driver) and have run on the host alone: what to watch on the glass is that
nothing held drifts while one rectangle is pulsed 24 times, and that the log
never says `pulse: BUSY did not answer` on a board that works.

The controller and the pulse are SolarOS's measurements, not its maker's;
the waveform is not adjusted for temperature. How far a pulse takes a pixel
depends on the glass and the room, so the profile is the frame's options:
`pulse_white`, `pulse_black` and `pulse_first` are the pulses a change gets
towards white, towards black and as a deep pixel's first (1 to 31), and
`pulse_frames` the frames a pulse (1 to 32). The console's `pulse [white
[black [first [frames]]]]` sets the same four at once, the waveform loaded
again at the next update, until the next boot: a profile is tried there and
kept with `set epaper_waveform_options pulse_white=10 pulse_frames=5`. The plane's settings offer a
waveform by the panel the board reports, and a Sticky reports `EPD_3in97`
whichever glass it found: until it reports the glass, Pulse is picked on the
frame's own page or with `set epaper_waveform pulse` on its console.

A pulse's drive frames are the last of its table: FreeInk's table ends the
moment the drive does. `pulse_rest` adds frames at rest after it, the rails
still up, the way dmellok's grey partial ends its passes (a pixel driven in a
waveform's last frame went on being driven while the rails stayed up, on the
SSD1677 they measured). Outside the temperatures `temp_min` to
`temp_max` (10 to 40 °C, read off the board's SHT40, every half minute
at most) a pulse is the panel's own partial update, and the log says so once
each way: SolarOS's pulse was never measured cold.

### Grey partial

dmellok's grey partial for the Sticky's SSD2677 glass
([sticky-grey-partial-demo](https://github.com/dmellok/sticky-grey-partial-demo),
from their Tesserae firmware): the panel's own partial update leaves a grey
pixel black or white, this one keeps it. The driver puts the controller in
register mode (`PSR 2F 8E`, the panel's own voltages, VCOM below) and sends,
for the rectangle that changed (`0x83`: columns on eights, rows exact), a
536-byte waveform made at each update (`fos_ssd2677_grey_table`, the demo's
`s26_build_table` byte for byte: `test_fos_ssd2677.c` holds it to a copy of
theirs) and the pixels' codes, in **two passes**: the first takes each
changed pixel to black or white (a grey whitened first, so it lands where it
should), the second takes the greys from white to their level. A frame of
black and white only (`EPD_3in97_SSD2677`, one bit a pixel) is the first
pass alone. The first pass is waited for, the second runs while the next
picture is made (`ssd_finish`). Each pass starts once BUSY has fallen after
its refresh was asked for (`busy_fell`: a command before that is lost), and
its end is slept towards in ticks and polled for at the last, by how long it
ran the time before (`grey_pass_wait`): a tick is 10 ms and a frame at 85 Hz
12. The console's `grey` says what the last update took: sending, each pass,
in all.

**It animates.** With Grey partial picked and the board in its temperatures,
a scene that asks for frames faster than once a second is paced by them
(`fos_display_animates`, the LCDs' pacing in `fos_animation.c`), not by the
whole-second loop every other e-paper has: each frame is made while the
last one's waveform runs, and waits for it at the glass. The panel is fast
to a scene then (`app.frame.fast`, asked again at every render, since it
follows the temperature): a drag scrolls a list as the finger goes, a press
shows and a list let go glides, as on an LCD, and it stays paper by its
look. The rest of the firmware still takes it for e-paper
(`fos_display_fast`: the picture's hash is kept over a reboot, so a wake
draws nothing that did not change). On a Sticky at 21 °C the DVD logo
bounce went from 1 frame a second to 3.3 on four greys, and to 4.4 with
`grey_quick` (2026-12-20).

**It stands more wear** (`wear` 3): a changed pixel is driven all the way
to black or white, not part of the way as the panel's own partial update
does, so the glass takes three times the changes FrameOS allows a partial
update before the full refresh that clears them. The DVD logo bounce on
four greys flashed every 10 s at 1 (2026-12-20).

**While it moves, black and white** (`grey_quick`, on by default): on four
greys, while the picture moves (`fos_grey_moving`: a finger on the glass, held
still included; the scene's next picture within a second, as an animation, a
glide or a clock's seconds; one tap or key right after another), a pixel that changes to a grey goes up
black or white where it stands, a 2x2 pattern (the dark grey one pixel in
four white, the light grey three: `fos_ssd2677_halftone`), so an update is
the first pass alone and its table stays in the controller. The glass copy
holds what was drawn (`fos_ssd2677_grey_drawn`, which the ghost count reads
too), the picture the scene drew stays as it was, and the greys are owed:
the settle draws them once nothing moves, 0.6 s after the last picture and
the last touch (`fos_grey_settles`, `settle_panel`; the IT8951's GC16 flashes and
waits 4.5 s, this settle is a pass that flashes nothing), as an update that
is not quick does. The pass to black and white is then the frame: 189 ms at
the default drives, 131 ms with `grey 8 10 5` (7 frames a second, paler ends).
A picture that stays (a tap opened a scene that draws again in an hour) gets
its greys with it, in the two passes: nobody waits for a settle.

**The voltages go down a second after the last update**
(`FOS_PANEL_GREY_ANALOG_US`, the settle it owes first; every other partial
waveform keeps them up 10 s). With them up 10 s, the owner's Sticky
(2026-12-21) saw darker stains creep into the white after grey updates and
none after a full refresh, which takes them down at once: the register
mode's VCOM stays on the glass while they are up. Taken down a second after
the last update, the glass looked good (the same Sticky, 2026-12-22). The
demo keeps them up
between partials 1.5 s apart, calls long runs untested, and saw its whites
read 0.10 lower after some 400 partials, back after twenty minutes' rest.

**And never on for more than 30 s in a row, on any of this glass's
waveforms** (`FOS_VOLTAGES_ON_MOST_US`, `fos_partial_refresh.h`): those
timers count from the last update, so pictures that keep coming kept the
voltages up for as long as they came, and the owner's Sticky on Pulse went
muddy over a book's download and its progress bar (2026-12-26), the way it
had with them left up after the updates stopped. A stretch that long ends in
the panel's own full refresh, which takes them down and draws the picture
clean, whatever the wear count says. It is owed from 20 s of a stretch
(`FOS_VOLTAGES_ON_OWED_US`) and taken in the first quiet second, nothing
drawn and nobody at the frame, as a waveform's stock refresh is ("The stock
refresh" above), so a tap is not answered with a flash; a frame that never
goes quiet gets it at 30 s in the place of an update
(docs/realtime-rendering.md "The ghosts, counted where they are"). These are
no options: the numbers are the glass's, not a waveform's.

What a pass's frames do on the glass is the demo's measurement, by webcam, on
one unit of each controller between 18 and 32 °C: those are the waveform's
`temp_min` and `temp_max`, and outside them a black and white frame takes the
panel's own partial update and a four-grey one a full refresh. Under 18 °C
the dark grey gets a frame more, under 14 every level does (`fos_ssd2677_grey_times`).
The frames are options (`grey_black`, `grey_white`, `grey_whiten`,
`grey_light`, `grey_dark`), and the console's `grey [black [white [whiten
[light [dark]]]]]` sets them until the next boot, from the next update, and
says the VCOM measured.

**VCOM is the panel's own**: at the first grey partial after a flash the
driver has the controller measure it (`0x80`, with the OTP's waveform loaded
and the rails up; between 8 and 60 is believed) and keeps it in NVS
(`epd_ssd2677` `vcom`), so it is measured once. A grey partial drives at that
plus `vcom_offset` (9, the demo's). A board whose measurement fails drives at
the demo's fallback, `0x24`. A full refresh is the panel's own, on its own
waveform (the panel's init lets the register mode go).

**Four greys**: `set panel EPD_3in97_SSD2677_4G` makes the Sticky's SSD2677 a
panel of four greys (two bits a pixel, 0 black to 3 white, the canvas
dithered to 0, 85, 170 and 255: `packRuns2bpp`, only the runs that changed
with a partial waveform). Its full refresh is the OTP's four-grey waveform
(`0xFA`, as the demo's `ssd2677_display`), so it needs no custom waveform;
with Grey partial picked its updates are grey partials, without it every
picture is a full refresh. `set panel EPD_3in97` goes back: a Sticky detects
its glass again at the next boot. The planes do not know the panel yet.

## Credits

Whenever a waveform is picked its credit shows: in both planes' settings, the
phone apps and on the frame's page. Where the credit can be a link, the work
links to its repository and the author's name to their GitHub (`authorUrl`).

- **Fastwave**: the [Fastwave e-ink driver](https://github.com/bootdsc/Fastwave-Eink-Driver)
  by [Bootdsc](https://github.com/bootdsc), Apache License 2.0 (`docs/licenses/fastwave/`: its LICENSE and
  NOTICE). `EPD_Waveform.c` names the files it ports, the commit, and what
  FrameOS changed.
- **Spectra 6 fast refresh**: [E-paper LUT research](https://github.com/jonasniesner/epaper-lut-research)
  by [Jonas Niesner](https://github.com/jonasniesner), code MIT and documentation CC BY 4.0
  (`docs/licenses/epaper-lut-research/`). That project credits Nic Limper
  for findings several of its results build on. It was discussed on r/eink:
  [the Spectra 6 reverse engineering](https://www.reddit.com/r/eink/comments/1y1vhpy/i_did_some_reverse_engineering_on_e_ink_spectra_6/)
  and [the color panels' waveforms](https://www.reddit.com/r/eink/comments/1y55488/i_reverseengineered_the_waveforms_of_colour/).
- **Grey partial**: [Grey partial refresh on the reTerminal Sticky](https://github.com/dmellok/sticky-grey-partial-demo)
  by [dmellok](https://github.com/dmellok), GNU AGPL v3
  (`docs/licenses/sticky-grey-partial-demo/`: its LICENSE and FrameOS's NOTICE),
  whose measurements also gave Pulse its `pulse_rest` and the Sticky's
  Fastwave its rails kept up. `epd_3in97_ssd2677_pack.c` names what it ports
  and what FrameOS changed.
- **Pulse**: [SolarOS](https://github.com/nilseuropa/solar_os) by
  [nilseuropa](https://github.com/nilseuropa), Apache License 2.0
  (`docs/licenses/solar_os/`: its LICENSE and FrameOS's NOTICE), which took
  the waveform's transport from [FreeInk's SDK](https://github.com/Free-Ink/freeink-sdk),
  MIT License (`docs/licenses/freeink/`). `epd_3in97_ssd2677_pack.c` names the
  files it ports, the commits, and what FrameOS changed.

Spectra is a trademark of E Ink Holdings. Neither FrameOS nor these projects
are affiliated with or endorsed by E Ink or any controller or panel maker.

## Adding a waveform

1. An entry in `docs/epaper-waveforms.json` (a new `code`, its panels, its
   credit with the author's GitHub, its warning, its `options` and what
   clears its ghosts: `stock_every` among them, or `ghostRule`) and the id in
   the cloud contract's `epaper_waveform` enum; run both generators. What its
   owner may change is an option in the table's list, read where the builder
   runs with `EPD_WaveformOption`: never a setting of its own.
2. Its builder or recipe in `EPD_Waveform.c` with checks in
   `frameos/src/drivers/waveshare/tests/epd_waveform_checks.c`.
3. A hook in each panel driver: `EPD_Waveform_Take`, the waveform or the
   panel's own, `EPD_Waveform_Note`.
4. Its licence beside the others in `docs/licenses/`, and the attribution in
   the file's header: what it ports, the commit, what changed.
