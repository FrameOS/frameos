# The climate sensor

The Seeed reTerminal Sticky, the reTerminal E1001 to E1004 and the XIAO EE03
carry a Sensirion SHT40 (I2C 0x44): the temperature and the relative humidity
of the air at the frame. Any board's SHT4x is found by its address when the
I2C buses are probed at boot.

- `frameos.climate(correction?)` answers `{ temperature, humidity }`, degrees
  Celsius and percent, or `null`: no sensor, or one that did not answer.
- `app.frame.climate` is `true` where there is a sensor, whether or not it
  answered, and undefined elsewhere. A scene tells the two apart by it.

It is a number to read, not an event: a scene reads it as it renders, at its
own `refreshInterval`. A Raspberry Pi, the browser preview and a frame its
control plane renders have no reading, nor has any plane: the numbers stay on
the frame, in the scene that asks.

## Inside and outside

A scene says whose a reading is. What the sensor measures is "Inside, this
frame's sensor"; weather from the network is "Outside", with its place and
"online". Climate clock shows both once a place is set (its `outside.ts`, from
Open-Meteo), and asks the network nothing without one: a place nobody chose is
not what is outside.

## The frame's own warmth

The sensor sits in the frame's case, so a frame that is awake (on USB, Wi-Fi
on) can read warmer than the room, and drier with it. How much depends on the
board, its case and how it hangs, so nothing is taken off by itself.
`correction` is added to the temperature, and the humidity becomes what the
same water in the air is at that temperature (Magnus: 22 °C at 45 % is 51 % at
20 °C). The rule is in the prelude alone (`climate` in `app_runtime.nim`): a
scene has a **Temperature correction** field and passes it on, and does no
arithmetic of its own.

## Where it lives

| part | file |
|---|---|
| the chip, its checksum, the reading for scenes | `embedded/esp32/main/fos_climate.c` (`test_fos_i2c_devices.c`) |
| `frameos.climate()`, `app.frame.climate` | `js_runtime/app_runtime.nim` (`climateReader`) |
| the store tag "Climate sensor" | `frontend/src/utils/sceneNeeds.ts` (`climate`) |
| the samples | Room climate, Climate clock, Desk weather station, Comfort zone (`test_climate_samples.nim`) |

A measurement takes 10 to 20 ms with the I2C bus held (`fos_i2c_command_read`
waits a tick over the chip's 8.3 ms: read early it answers nothing), so `fos_climate_latest` makes one
every five seconds at most, however often a scene asks, and keeps the last one
for a minute when the sensor does not answer. The panels whose waveform is
picked by temperature (the E1003's IT8951, the Sticky's SSD2677) read the same
chip before a refresh. The console's `climate` prints a reading.

Room climate keeps its last 24 hours in the scene's own state, a reading a
quarter of an hour, so it records only while it is the scene the frame shows.
