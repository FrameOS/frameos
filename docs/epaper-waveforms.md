# Experimental e-paper waveforms

A frame with one of a few e-paper panels can run a waveform other than the
panel's own: faster updates, at the panel's risk. It is one setting, off
(`stock`) by default, set in a frame's settings on either control plane or on
the frame's own page, and every place that shows it says whose work the
waveform is.

**Experimental.** These waveforms drive panels outside what their makers sell
them for. Fast updates wear the glass, ghosts and stains may not come clean,
and a custom waveform can damage a panel for good. FrameOS has run only Pulse
on a panel of its own, one reTerminal Sticky (2026-12-05: about 9.5 pictures a
second of the DVD logo, ghosting on 8 pulses a change and less on 12); Fastwave
and Spectra 6 fast refresh not yet: the tables and the checks are tested on
the host, the drivers' sequences are the authors' own.

## The table: `docs/epaper-waveforms.json`

| id | what | panels |
|---|---|---|
| `stock` | the panel's own waveforms | every panel |
| `fastwave` | black and white updates in about 0.1 s, no flash | `EPD_1in54_V2` (SSD1681), `EPD_4in26` and the X4 Pro's SSD1677 batches (`EPD_4in26_X4PRO`), `EPD_5in79` / `EPD_5in79_BW` (two SSD1683s) |
| `spectra6-fast` | a full Spectra 6 color refresh about a quarter shorter | `EPD_7in3e` (SPD1657A) |
| `pulse` | black and white in short pulses that settle a picture over several; the panel counts as fast | `EPD_3in97_SSD2677` (the reTerminal Sticky's SSD2677) |

Each entry has a `title`, a `summary`, a `warning`, the `panels` it is offered
on (driver names as a frame reports them: the Pi's `device` without
`waveshare.`, the ESP32's panel), what clears the ghosts it leaves
(`stockEvery`, or `ghostRule: true` for the frame's own count of the glass's
wear) and a `credit` (`work`, `author`, `url`, `license`). `python3 frameos/tools/generate_epaper_waveforms.py`
writes the copies:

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
`settings.epaper_waveform`) to the same ids. The backend suite runs its
`--check` (`app/utils/tests/test_epaper_waveform.py`).

## The setting

| where | how |
|---|---|
| FrameOS Cloud | the contract's `epaper_waveform` (`set_settings`, a restart; since 2026.12.6 on Linux and the ESP32); the frame reports `hardware.epaperWaveform` and the mirror follows it |
| a backend | `device_config.epaperWaveform` (a USB provisioning writes `epaper_waveform`); a Pi gets it in frame.json `deviceConfig.epaperWaveform` with its next deploy, an ESP32 on its settings pull (`epaperWaveform`) |
| the frame's page | Display, "Waveform", only on a panel that offers more than stock (the host hands over `epaperWaveforms`, the ids its panel has, and `epaperWaveform`); the page has the words; a new one restarts the frame and the plane adopts it from the `settings:frame` line |
| an ESP32's console | `set epaper_waveform fastwave` (or `stock`, `spectra6-fast`; NVS `epd_waveform`, the code; next boot) |

A panel that does not offer the waveform picked runs its own, and says so
once in the log. The SPA (`EpaperWaveformField`, beside Auto-rotate in the
frame's display settings, on both planes and on a Pi's own admin page) and the
phone apps (`epaperWaveformChoice` in both kits) draw the field only for a
panel in the table, and show the summary, the warning and the credit of the
one picked under it.

## What the driver does

The drivers share one C file, `ePaper/EPD_Waveform.c` (`EPD_Waveform.h`):
the choice (`EPD_SetWaveform`, from `waveshare.nim` on a Pi and
`fos_display_init` on an ESP32, before the panel's first init), the tables
and checks, and the rule every hook follows:

- **The first refresh after a start is stock, and so is every
  `stockEvery`-th** (10): a full refresh clears what fast ones leave.
  `EPD_Waveform_Take(code)` says whether this refresh may be the experimental
  one and `EPD_Waveform_Note(custom)` counts what ran. The count survives an
  ESP32's deep sleep (`RTC_NOINIT_ATTR`). A waveform with `ghostRule` (Pulse)
  runs only in a partial-update panel's updates, and the display layer's own
  count of the glass's wear (`fos_partial_refresh.h`) decides its full
  refreshes, which are stock.
- **Anything that fails runs the panel's own.** No exception is a reason to
  leave a frame blank.

### Fastwave

A table in the controller's RAM (`0x32`, and `0xB2` for the 5.79"'s second
chip), the rails up (`0x22 0xC0`), one update on the table in RAM (`0x22 0x0C`:
no OTP load, which would replace it), the rails down. It drives only the
pixels that change, so the old-picture plane (`0x26`) must hold what the glass
shows: the drivers keep a copy of the last picture while Fastwave is picked (a
Pi's full path, the 1.54" and 4.26" on both hosts; the ESP32's 5.79" partial
path is handed it by the display layer), and any write that is not the
driver's `Display` forgets it, so the next refresh is stock.

### Spectra 6 fast refresh

Built at each refresh from the waveform the panel itself loaded for its
temperature, never from a stored table: after its reset the driver reads the
800-byte table back from register `0xA1` (a 3-wire SPI read:
`DEV_SPI_ReadRegister`, spidev's `SPI_3WIRE` on a Pi, a half-duplex device on
an ESP32), applies the "fast73" recipe (the row-1 shake removed and four of
row 0's pairs dropped, in every block), checks the result as the research's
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
depends on the glass and the room: the console's `pulse [white [black [first
[frames]]]]` sets the pulses a change gets towards white, towards black and
as a deep pixel's first (1 to 31), and the frames a pulse (1 to 32, the
waveform loaded again at the next update), until the next boot, so a profile
can be tried on a frame before it is anyone's default. The plane's settings offer a
waveform by the panel the board reports, and a Sticky reports `EPD_3in97`
whichever glass it found: until it reports the glass, Pulse is picked on the
frame's own page or with `set epaper_waveform pulse` on its console.

## Panels that stay stock

- **The Sticky's SSD1677** (`EPD_3in97`, the boards before): Fastwave's Seeed
  4.26" port has the same controller, on other glass. Its porting guide
  (`docs/NEW-PANEL.md` upstream) says to measure each panel's frame period,
  LUT size, byte order and polarity rather than copy another port's. SolarOS
  adapts that port's phases to this glass (one group execution, the vendor's
  voltages, `epd_ssd1677_waveform.c` there) and runs it by default on the
  Sticky: the panel joins the list after a bench run here, with that work
  credited, not before.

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
   credit with the author's GitHub, its warning and what clears its ghosts:
   `stockEvery` or `ghostRule`) and the id in the cloud contract's
   `epaper_waveform` enum; run both generators.
2. Its builder or recipe in `EPD_Waveform.c` with checks in
   `frameos/src/drivers/waveshare/tests/epd_waveform_checks.c`.
3. A hook in each panel driver: `EPD_Waveform_Take`, the waveform or the
   panel's own, `EPD_Waveform_Note`.
4. Its licence beside the others in `docs/licenses/`, and the attribution in
   the file's header: what it ports, the commit, what changed.
