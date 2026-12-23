# What an ESP32 frame draws while it waits

A frame spends nearly all its life waiting: between renders, for an e-paper
panel to finish, for the next tap. This page says how low each chip can go
there, what FrameOS does, what stays powered on which board, and what is left.

**No bench board measures its own supply current.** The numbers below are
Espressif's, Goodix's and Everest's, each with its source, or sums of them,
and say so. What was measured here (clock residency, tap latency, render
times, pad levels) is marked *measured*. A frame whose gauge measures current
(the BQ27220 of the reTerminal Sticky and the ESP-Mosaico) now reports it
itself: `batteryIdleMilliamps` in its metrics, "Battery draw while waiting" on
the Metrics panel, read every five seconds of a wait on the cell.

## How low the clock can go

Typical currents of the chip alone with Wi-Fi's clock gated, both cores waiting
for an interrupt (`WAITI`), from the datasheets' "Current Consumption in
Modem-sleep Mode" (ESP32-S3 v2.2 table 5-9, ESP32-C3 v2.5 table 5-8, ESP32-S31
v0.6 preliminary table 5-9), in mA; the second number of a pair is with every
peripheral clock on.

| CPU clock | ESP32-S3 | ESP32-C3 | ESP32-S31 |
|---|---|---|---|
| 320 MHz | — | — | 25 |
| 240 MHz | 32.9 / 47.6 | — | 23 |
| 160 MHz | 27.6 / 42.3 | 16 / 21 | 21 |
| 80 MHz | 22.0 / 36.1 | 13 / 18 | 19 |
| 40 MHz | 13.2 / 18.8 | not given | 13 |

- **80 MHz is the floor while Wi-Fi or Bluetooth is up.** Both radios need the
  80 MHz APB clock. 240, 160 and 80 on the S3 all divide the same 480 MHz PLL,
  so going to 80 moves neither the APB clock nor the octal PSRAM's or the
  flash's, and no peripheral notices.
- **40 MHz and below run off the crystal.** The APB clock falls with it, and on
  the S3 the PSRAM and flash slow down too (their clock is the CPU's PLL). With
  Wi-Fi on that is possible only between the radio's wakes, which ESP-IDF's
  power management arranges: Espressif measured an S3 at 160 MHz with Wi-Fi in
  modem sleep at 40.1 mA on average without it and 20.7 mA with it (DTIM 1,
  "Introduction to Low Power Mode in Wi-Fi Scenarios", ESP-IDF v5.5.3).
- **Light sleep between beacons** is the next step down: 2.45 mA at DTIM 1 and
  0.93 mA at DTIM 10 in the same guide. The chip alone is 240 µA, plus 140 µA
  for 8 MB of octal PSRAM at 3.3 V (S3 table 5-10). Deep sleep is 7 to 8 µA.
- **An RGB LCD never waits.** Its refill interrupt copies the picture to the
  glass all the time, from PSRAM that must keep its full clock.

## What FrameOS does

- **The S3 waits at 80 MHz** and runs at 160 or 240 as before (`cpu_mode`).
  ESP-IDF's power management (`CONFIG_PM_ENABLE`) drops the clock when both
  cores have nothing to run and raises it at the next interrupt, before the
  interrupt's code goes on, so nothing ever *runs* at 80: not a tap, not a TLS
  handshake, not a page the frame serves. `main/fos_cpu.c` sets the two clocks
  and `fos_config_idle_mhz` (host-tested) picks the lower one. An RGB LCD and
  `cpu_mode performance` keep one clock. By the datasheet a wait costs 5.6 mA
  less than at 160 and 10.9 less than at 240. The C3, the classic ESP32 and the
  S31 keep one clock: none of them was on the bench for this.
- **On its cell a frame's radio rests between beacons** (`WIFI_PS_MIN_MODEM`),
  whether or not it deep-sleeps (`fos_wake_radio_rests`, host-tested). Only
  frames set to deep-sleep did before; one that stays awake kept its receiver
  open, 88 mA by the datasheet (table 5-7), on the cell too. On USB it still
  does, for its HTTP API and the live preview. The cable is looked at every five
  seconds of a wait, both ways. Only a board that can tell (a charger or a gauge
  on I2C) does this.
- **A frame that sounds stays awake.** A deep sleeper does not sleep while a
  `frameos.audio` sound plays or a recording runs (a sleep would end them;
  `fos_client.c` logs `sound:awake` when that holds it and when it lets go),
  and the CPU is at its full clock while the player decodes, back at 80 MHz
  between its bursts.
- **The ES7210 is off until something records.** The four-channel microphone ADC
  of the PhotoPainter, the 13.3E6, the RLCD 4.2 and the AMOLED 1.75 and 2.06 was set up at
  boot and left running: 63 mW at 3.3 V, about 19 mA, against 10 µA powered down
  (ES7210 datasheet rev. 21, "DC Characteristics"). `fos_codec_rx_begin` sets it
  up and `fos_codec_rx_end` powers it down.

## What is powered, board by board

Awake and waiting, besides the chip and its PSRAM:

| Consumer | Boards | State while waiting | Where |
|---|---|---|---|
| Backlight, or a lit AMOLED | every LCD board | on until `dim_after_seconds` / the display's off; dimmed to 0 the screen is off and nothing renders, dimmed above 0 it draws once every `dim_render_seconds` where set (60: on the minute) | `lcd_st7701s_rgb.c`, `lcd_qspi_amoled.c`, `fos_power_brightness` |
| Wi-Fi receiver | all | open on USB; rests between beacons on the cell or on a deep sleeper | `fos_wifi.c` `apply_power_save_policy` |
| Touch controller | all with touch | on, in its own low-power scan (GT911 "green mode": 3.3 mA, against 8 in use) | `fos_touch.c` |
| ES7210 microphone ADC | PhotoPainter, 13.3E6, RLCD 4.2, AMOLED 1.75 and 2.06 | off but while recording (was: on) | `fos_codec.c` |
| ES8311 DAC | the same, and the ESP-Mosaico | on, so a key clicks at once; its amplifier is off between notes, and on only while a sound plays (`frameos.audio`: its stream stops 3 s after the last sound, docs/audio.md "ESP32") | `fos_codec.c`, `fos_audio_player.c` |
| PDM microphone | reTerminals, the Elecrow watch, Advance 2.8" | its load switch (reTerminals) or clock is off but while recording | `fos_mic.c` |
| SD card | every board with a slot | powered from the mount on; an idle card decides its own draw | `fos_assets_sd.c` `slot_power` |
| Accelerometer | Sticky, AMOLED 1.75 and 2.06, ESP-Mosaico | on at 104 Hz, read 25 times a second | `fos_imu.c` |
| Vibration motor | AMOLED 2.06 | off but while a note sounds (GPIO18 low; a 47k pull-down on its transistor's base keeps it off through a deep sleep) | `fos_buzzer.c` |
| E-paper controller | all e-paper | asleep after each refresh; a panel with partial updates after a pause (`fos_display_park_if_idle`) | `frameos_display.c` |
| Tasks that poll | all | keys every 20 ms, the console every 10 ms, a touch panel with no interrupt line every 10 ms: each wakes a core for microseconds | `fos_buttons.c`, `fos_console.c`, `fos_touch.c` |

In deep sleep the chip is 7 to 8 µA, so whatever else is on decides the battery:

| Consumer | Boards | State in deep sleep |
|---|---|---|
| Touch controller held up for "wake on touch" | reTerminal Sticky, E1003 (GT911), AMOLED 1.75 (CST9217) | **on: 3.3 mA in green mode** (GT911 datasheet rev. 10, section 10.4), 400 times the chip. On the Sticky's 750 mAh cell that alone is nine and a half days, on the E1003's 3000 mAh thirty-eight. Not armed while the screen is locked by keys the frame's map names (docs/buttons.md "The screen lock": they alone wake it), so nothing holds the controller's supply and reset through that sleep; what a locked Sticky draws asleep is not measured yet |
| Flash and PSRAM | E1003 | kept supplied for the touch controller's reset line, tens of µA (README "Wake on touch") |
| Codec, accelerometer, frontlight | where fitted | powered down by `deep_sleep_power_down` (`fos_client.c`) |
| Panel supply | PhotoPainter | cut at the power chip |
| Battery divider | E-series, XIAO kits | switched off but for the read (`fos_battery.c`) |

The card's load switch and the other enables need nothing more. A TPS22916's
pull-down lets go once its enable is high, so a pin that only goes floating at
sleep could have left the card powered. *Measured* on the reTerminal E1002
(GPIO16) and the Sticky (GPIO10) after a 60 s deep sleep: both pins read low at
the timer wake, so the switch is off. The panel supplies that are driven the
same way (E1003 GPIO11, E1004 GPIO12, Sticky GPIO47) were not read: the first
two boards were not on this bench run, and the Sticky's pad is held through
the sleep in a way that hides its level.

## Measured (2026-12-12, main 69cd40c6b against this change)

- **Where the time goes**, from ESP-IDF's own counters in a probe build: an
  E1002 with a still scene, attached to a backend and the cloud, spent 93.5% of
  a minute at 80 MHz and 6.5% at 160. A Sticky with Bluetooth on spent 90% at 80,
  an AMOLED 1.75 serving a request every 0.4 s 89%.
- **What resting the radio does** (the AMOLED 1.75, switched by hand both ways in
  a probe build, no link lost): Wi-Fi held its clock for all of 57 s with power
  save off and a third of the time with it on; a local HTTP request went from
  10 ms to 110 (median of sixty). That is the price on the cell, and why a frame
  on USB does not pay it.
- **Taps are as fast as before**: the Calculator, one key every 12 s, so each tap
  found the chip waiting. Medians of twelve, from the touch to the picture handed
  to the panel: AMOLED 1.75 25.4 ms before and 25.8 after, reTerminal Sticky 175
  before and 171 after. An E1002's render of the same scene: 158 ms both.
- **The microphone still hears** after being powered up for each recording (the
  AMOLED 1.75, `mic 2`, three times): a settling bump of 158 to 528 out of 32767
  at the start, where the chip left on gave 39.
- **An RGB LCD scans as it did** with the power management compiled in (CrowPanel
  Advance 7.0", a minute each): no dropped frame and no late refill either way,
  the worst line 408 µs off before and 472 after, of 780 to spare.
- **Restarts are clean** with ESP-IDF's power management in (on top of the fix
  for the data cache's preload, `main/fos_restart.c`): forty in a row each on the
  CrowPanel Advance 7.0" and the E1002, every one a plain software reset and
  a boot of 3 to 7 s.
- **It costs** 3,136 bytes of flash and about 0.7 KB of internal RAM on the S3,
  the radio, codec and metrics parts included.

Supply current was not measured: on USB the cell carries no current, so the
gauges read 0, and the hub's ports cannot be switched off from the bench host.

## What is left, largest first

1. **Sleep through the panel's refresh.** A battery frame with a 7.3" or 13.3"
   Spectra waits 20 to 30 s for the glass each time it draws, with nothing to do
   and the chip at 22 to 36 mA. Light sleep there, woken by the panel's BUSY
   line, would be under 1 mA: some 0.15 to 0.3 mAh a picture saved (an estimate
   from the tables above). It needs the radio
   stopped first, every pin the board holds (panel power, reset, charge enable)
   kept driven, since ESP-IDF isolates the pads in light sleep by default, and no
   SPI transfer under way on the display's task. The high voltage is on the glass
   meanwhile, so it wants a try on each panel before it is anybody's default.
2. **A switch for wake on touch.** 3.3 mA all night for the Sticky and the E1003
   is the owner's to choose: off, the controller's supply or its sleep command
   (70 to 120 µA) takes it to almost nothing and the keys still wake the frame.
   It is a setting on both planes (docs/greenfield.md step 5.3), so it is not in
   this change. The GT911's datasheet also lists a 0.78 mA "doze"; nothing here
   has tried it.
3. **40 MHz between beacons.** A one-line change of the lower clock, and by
   Espressif's table worth as much again on a frame whose radio rests. The APB
   clock then moves, so whatever runs on it needs a lock while it works: the
   buzzer's and the lights' PWM, the PDM and codec receivers, an AMOLED's DMA
   from PSRAM. The E1002 could have been there for 70% of its waits (*measured*:
   no lock held); a frame with Bluetooth on never, its controller holds the clock.
4. **Automatic light sleep** between beacons (2.45 mA at DTIM 1) would break what
   a waiting frame is for as it stands: no GPIO edges, so the 20 ms key poll and
   the touch line need level wakes; the USB-Serial/JTAG console drops and a UART
   console loses the byte that wakes it; PWM off the APB clock stops, backlight
   included; an RGB LCD forbids it.
5. **The C3, the classic ESP32 and the S31** waiting at 80 (3 mA on a C3, 2 to 6
   on an S31): a config line each, once one is on the bench.

## The video

"Can 30 FPS E-Paper Still Be Efficient?" by Bo Made It (YouTube, December 2026,
10:26) takes a Waveshare ESP32-S3-ePaper board down the same road. Its chapters:
the power circuit (cleared), the clock ("Clock on speed"), the radio ("Who's
listening?!"), "Sleep not speed", "Easy wins", a bug, and "Two cores, one clock".
The transcript was not available for this page, so none of its numbers are quoted
from it. Circuit Digest's report of the author's measurements gives about 115 mA
for the whole board at 30 frames a second, 90 with no display updates, 107.6 with
the greys worked out but not drawn, so about 7.4 mA for the panel: the chip, not
the glass, is what drains a fast e-paper frame. That is also the order of this
list: the clock and the radio first, then sleeping instead of waiting.

Sources: the datasheets named above (espressif.com, Waveshare's copies of the
GT911 and ES7210 ones);
[ESP-IDF's low power Wi-Fi guide](https://docs.espressif.com/projects/esp-idf/en/v5.5.3/esp32s3/api-guides/low-power-mode/low-power-mode-wifi.html);
[Circuit Digest](https://circuitdigest.com/news/is-30-fps-killing-e-paper-a-maker-ran-2-16-million-frames-on-an-esp32-s3-to-find-out).
