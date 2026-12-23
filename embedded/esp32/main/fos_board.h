#ifndef FOS_BOARD_H
#define FOS_BOARD_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* What chip and board this firmware is actually running on.
 *
 * The status JSON used to hardcode `"target":"esp32-s3"` and
 * `"module":"Seeed XIAO ESP32-S3 class"`, which was true of the first board
 * FrameOS supported and of nothing since. A C3 thin client reporting itself
 * as an S3 sends anyone reading its log down the wrong path: "S3 with 120 KB
 * free" looks like a broken S3, "C3 with 120 KB free" is a C3 doing exactly
 * what a C3 does. Report the truth instead. */

/* Maps an ESP-IDF CONFIG_IDF_TARGET value ("esp32c3") to the platform
 * spelling FrameOS uses everywhere else ("esp32-c3"). Unknown targets come
 * back verbatim rather than guessed at. Pure string work, no IDF. */
const char *fos_board_target_name(const char *idf_target);

/* The chip this image was built for, in FrameOS platform spelling. */
const char *fos_board_target(void);

/* Human-facing board label: the hardware preset the backend baked into the
 * image (or an NVS override) when there is one, else a chip-derived
 * fallback. Never NULL. */
const char *fos_board_module(const char *hardware_preset);

/* The GPIO of the board's buzzer for a hardware preset key, -1 when the
 * preset names a board without one (or no preset at all). The console's
 * `set hardware` applies it, and it is the stored-config default when NVS
 * has no `buzzer` key: a board provisioned before the key existed gets its
 * buzzer with the update. Keep in step with `buzzerPin` in
 * EMBEDDED_HARDWARE_PRESETS (backend/app/tasks/embedded_firmware.py). */
int fos_board_buzzer_pin(const char *hardware_preset);
/* The pitch that board's buzzer sounds best at, in Hz; 0 when the preset has
 * no buzzer (the caller keeps its default). Same table, same two users. */
int fos_board_buzzer_tone_hz(const char *hardware_preset);
/* The board's buzzer plays sounds as well as notes (docs/audio.md "Playing
 * on a buzzer"): one that was listened to. Same table. */
bool fos_board_buzzer_plays(const char *hardware_preset);

/* The frame's event map a hardware preset ships with (docs/events.md, "Event
 * map"; docs/buttons.md): what the board's keys and glass do whatever scene
 * shows, as the compact JSON rule list frame.json `eventMap` holds. "" for a
 * board without one (or no preset at all). The console's `set hardware`
 * applies it, and it is the stored-config default when NVS has no
 * `event_map` key. Generated with the backend's (fos_board_keys_gen.h,
 * frameos/tools/generate_board_keys.py): never written here by hand. */
void fos_board_event_map(const char *hardware_preset, char *out, size_t out_len);

/* The role a key of the board plays (docs/events-contract.json
 * `buttons.roles`; docs/buttons.md): "primary" for the PhotoPainter's KEY1,
 * "screen" for an LCD's BOOT, "left" for a reTerminal's LEFT. The button
 * task sends it with every edge, so a key whose label means another thing
 * on another board (BOOT, KEY1) is what its board says. False and "" for a
 * key the preset does not list (the runtime then takes the label's
 * default). Case-insensitive on the label. */
/* Whether a stored event map is the board's own: the one fos_board_event_map
 * makes, or the one the board came with before the button standard
 * (docs/buttons.md), which the firmware wrote into every board's settings.
 * Such a map is not kept (fos_config.c): the board runs the map its firmware
 * has, so an update brings the new one. A map anyone changed is not. */
bool fos_board_event_map_is_default(const char *hardware_preset, const char *map);

bool fos_board_key_role(const char *hardware_preset, const char *label, char *out, size_t out_len);

/* The board's PDM microphone for a hardware preset key: clock, data and the
 * power-enable GPIO (-1 each when the preset names a board without one, or no
 * preset at all). The Seeed reTerminal E1001/E1002/E1003 carry an MSM261 on
 * 42/41/38; the E1004 has none (docs/voice-chat.md). Same role as
 * fos_board_buzzer_pin: the console's `set hardware` applies it and it is the
 * stored-config default when NVS has no `mic_pins`. Returns true when the
 * board has one. */
bool fos_board_mic_pins(const char *hardware_preset, int *clk, int *data, int *pwr);

/* The GPIO that lets the board's charger charge while it is driven low, -1
 * for a board whose charger needs no pin (the E-series' SY6974B charges by
 * its own defaults) or has none. The reTerminal Sticky's BQ25616: GPIO39.
 * Nothing provisions it and no setting overrides it: fos_charger_enable
 * drives it at boot. */
int fos_board_charge_enable_pin(const char *hardware_preset);

/* The GPIOs of a board's power latch, for a board that stays on battery only
 * while a flip-flop holds its supply: `hold` is the latch's D, `lock` its
 * clock, and a rising `lock` with `hold` high latches the board on
 * (fos_charger_latch_power). The reTerminal Sticky's PWR_HOLD GPIO45 and
 * PWR_LOCK GPIO46; -1 / -1 and false on every other board. */
bool fos_board_power_latch_pins(const char *hardware_preset, int *hold, int *lock);

/* The board's status LED for a hardware preset key: its GPIO and how it is
 * lit (fos_led_type_t: 0 high, 1 low, 2 a WS2812 pixel), -1 / 0 for a board
 * without one. The reTerminal E1001/E1002 have a green LED on GPIO6, the
 * E1003 on GPIO16, the E1004 on GPIO48; the first three lit low, the
 * E1004's lit high (Seeed's schematics, and the E1004 on the bench).
 * Same role as fos_board_buzzer_pin: `set hardware` applies it and it is the
 * stored-config default when NVS has no `led` key. Keep in step with
 * `ledPin` / `ledType` in EMBEDDED_HARDWARE_PRESETS. */
bool fos_board_led(const char *hardware_preset, int *pin, int *type);

/* Keys on the board's I2C IO expander rather than a GPIO (fos_buttons.c
 * adds them to the configured keys): the expander pin, high while pressed,
 * and the label the event map matches. The Waveshare
 * ESP32-S3-Touch-AMOLED-1.75's PWR key is its TCA9554's P4 (SYS_OUT, the
 * AXP2101's power key conditioned; Waveshare's hardware reference). Fills
 * at most `max`, returns how many. */
typedef struct {
    int pin;
    const char *label;
} fos_board_key_t;
size_t fos_board_expander_keys(const char *hardware_preset, fos_board_key_t *out, size_t max);
/* What a board has that no shared table says, NULL for a board with none of
 * it: the XTEINK X4 Pro's Home pad, gauge, charger line, frontlight and TF
 * slot's power, the ESP32-133C02's keys, the ESP-Mosaico's gauge profile
 * (on the S31's image alone, the one chip it comes on), the PicPak's radio
 * cap (on the C3's), the AMOLED 2.06's PWR key and vibration motor. One
 * lookup for them all, where a
 * function each cost flash for one board. */
typedef struct {
    /* A key the touch controller reports beside its glass (fos_buttons.c
     * adds it as FOS_BUTTON_TOUCH_KEY): its label, NULL for none. The X4
     * Pro's capacitive Home pad, the GT911's key bit. */
    const char *touch_key;
    /* The cell profile a CellWise CW2017 fuel gauge needs (80 bytes,
     * FOS_CW2017_BATINFO_LEN), NULL for none: the gauge reports 0 % until it
     * has one, and its numbers are this cell's alone. The X4 Pro's, as its
     * stock firmware loads it. */
    const uint8_t *cw2017_profile;
    /* The battery profile a TI BQ27220 fuel gauge keeps in RAM and forgets
     * whenever its cell runs flat, NULL for none: blocks of its data memory,
     * each its address (low byte first), its length (13 at most) and that
     * many bytes, ended by a length of 0, the block with Design Capacity
     * last. fos_gauge_load_profile writes it at start when the gauge's
     * DesignCapacity() is another. Without it the gauge counts the cell
     * against TI's defaults, and a full charge of a small cell moves its
     * percentage by two. The ESP-Mosaico's, as Espressif's firmware loads it
     * (the Sticky's gauge was set up for good by Seeed: none). */
    const uint8_t *bq27220_profile;
    /* The charger's status line, high while it charges, -1 for none: the X4
     * Pro's GPIO21, all its CW2017 cannot say. */
    int8_t charge_pin;
    /* A frontlight's two LED strings, cool and warm, each a PWM that is on
     * high, -1 for none (fos_frontlight.c). The X4 Pro's GPIO8 and GPIO9. */
    int8_t light[2];
    /* The TF slot's power switch is on when its pin is LOW (the X4 Pro's
     * GPIO5): fos_assets_sd.c pulses it high, then holds it low, before each
     * mount attempt. Every other board's is on high. */
    bool sd_power_low;
    /* The board's GPIO keys connect to 3.3 V, so a key reads HIGH while it
     * is pressed (the Good Display ESP32-133C02): fos_buttons.c pulls them
     * down, reads them the other way round and wakes the chip on a high
     * line. Every key of the board: a deep sleep has one level to wake on
     * for them all. Every other board's keys connect to ground. */
    bool keys_high;
    /* The most the radio may send at, in dBm, 0 for the chip's own: a board
     * whose supply sags at the radio's peak and resets. The PicPak's at 15
     * dBm as it joins (open-picpak's device.md, "Brownout at the TX peak"):
     * 14. fos_wifi.c sets it before the first association, which is when it
     * would. */
    int8_t wifi_max_dbm;
    /* One key of the board's own that reads HIGH while pressed, beside keys
     * to ground (fos_buttons.c adds it as it adds an expander's): its GPIO
     * and label, -1 / NULL for none. No setting names it and it wakes
     * nothing (a deep sleep has one level to wake on, its keys' to ground).
     * The Waveshare ESP32-S3-Touch-AMOLED-2.06's PWR: the AXP2101's power
     * key through an inverter (T1) onto GPIO10, pulled up on the board. */
    int8_t high_key_pin;
    const char *high_key;
    /* A vibration motor, on while its pin is high, -1 for none: it runs
     * while a note of the buzzer's sounds (fos_buzzer.c), whatever the
     * volume, so a tap, a key and a scene's tone are felt on the wrist. The
     * AMOLED 2.06's coin motor behind a transistor (Q1) on GPIO18. */
    int8_t motor_pin;
} fos_board_extras_t;
const fos_board_extras_t *fos_board_extras(const char *hardware_preset);
/* GPIOs the board drives at boot, before anything it powers is probed: its
 * peripherals' supplies (fos_charger_latch_power drives them). NULL for a
 * board without; else a list ended by pin -1. The Elecrow CrowPanel 2.01"
 * watch's GPIO47 high and GPIO40 low, the 1.46" rotary's GPIO1 high, the
 * XTEINK X4 Pro's GPIO1 high and GPIO2 low (its GT911's supply), the
 * ESP-Mosaico's GPIO60 low (its 3.3 V switch, opened over 50 ms) and GPIO57
 * let go (its power chip's shutdown line). */
typedef struct {
    int pin;
    int level;
    /* A switch opened gradually: the time over which the pin's duty goes
     * from none to all of `level`, so the capacitors behind it do not pull
     * the supply down. 0: at once. */
    int ramp_ms;
    /* An open-drain line: `level` 1 lets it go (the board pulls it up), 0
     * pulls it low. */
    bool open_drain;
    /* Held at `level` through a deep sleep and a restart, not only driven
     * while the chip runs: a pin let go there takes the board's power with
     * it. The XTEINK X4 Pro's GPIO1, which the OEM drives high before
     * anything else (FreeInk's `power.latch0`): with it let go, a locked X4
     * Pro slept on its cell and came back only on USB, by a power-on reset
     * (2026-12-20). */
    bool keep;
} fos_board_rail_t;
const fos_board_rail_t *fos_board_rails(const char *hardware_preset);
/* One-byte commands sent to I2C devices when the board's first bus comes up
 * (fos_i2c.c), as address / byte pairs: how many, NULL / 0 for a board
 * without. The Elecrow CrowPanel Advance 7.0"'s STC8 coprocessor at 0x30:
 * 0x19 (the touch panel out of reset), 0x10 (the backlight on). */
size_t fos_board_i2c_writes(const char *hardware_preset, const uint8_t **pairs);
/* A backlight switched by a one-byte command on the board's first bus: the
 * device's address and the bytes for on and off. The CrowPanel Advance 7.0"'s
 * STC8 at 0x30: 0x10 on, 0x05 off. False (and zeros) for every other board. */
bool fos_board_i2c_backlight(const char *hardware_preset, uint8_t *addr, uint8_t *on, uint8_t *off);
/* A rotary encoder's two phases (fos_buttons.c turns its steps into NEXT
 * and PREV presses): the CrowPanel 2.01" watch's crown, A GPIO19 and B
 * GPIO20; the CrowPanel 1.46" rotary's knob, A GPIO42 and B GPIO45. False
 * and -1 / -1 on every other board. */
bool fos_board_encoder_pins(const char *hardware_preset, int *a, int *b);
/* A key another chip answers by flipping a line while it is down
 * (fos_buttons.c makes a burst of flips one press of HOME): the CrowPanel
 * 2.01" watch's power key, GPIO14. -1 on every other board. */
int fos_board_toggle_key(const char *hardware_preset);

/* The board's I2C peripheral buses as the `i2c_buses` spec
 * (`sda=19,scl=20;sda=39,scl=40`), "" for a board without any. The reTerminal
 * E1001/E1002 carry their PCF8563 clock and SHT40 sensor on 19/20 and their
 * SY6974B charger on 39/40; the E1003 and E1004 have all three on 19/20
 * (the E1004's 39/40 is the J2 header). fos_i2c.c probes what is there. */
const char *fos_board_i2c_buses(const char *hardware_preset);

/* Which real-time clock answers at I2C 0x51 on the board: "pcf85063" on the
 * Waveshare PhotoPainter, "pcf8563" for every other preset and for no preset
 * at all (the reTerminal E-series and Sticky, a custom `i2c_buses` board).
 * The two share the address but not the register map (fos_rtc.c), and
 * nothing either chip answers tells them apart without writing to it. */
const char *fos_board_rtc_chip(const char *hardware_preset);

/* The board's TF socket as the `assets_sd_pins` spec, "" for a board with no
 * usable one. The reTerminal E-series share the panel's SPI bus (SCK7/MOSI9)
 * with MISO on GPIO8, CS on GPIO14, a card-detect contact on GPIO15 and a
 * TPS22916 power switch on GPIO16 (GPIO39 on the E1003) — one table for the
 * console's `set hardware` and the stored-config default. Keep in step with
 * EMBEDDED_SD_CARD_ASSETS_PRESET_PINS. */
const char *fos_board_sd_pins(const char *hardware_preset);

/* The board's capacitive touch panel as the `touch_pins` spec
 * (`sda=3,scl=2,int=21,rst=41,en=42`), "" for a board without one. The Seeed
 * reTerminal Sticky carries a Goodix GT911 on its own I2C bus, the E1003 one
 * on the clock's (fos_touch.c).
 * Keep in step with `touchPins` in EMBEDDED_HARDWARE_PRESETS. */
const char *fos_board_touch_pins(const char *hardware_preset);

/* Which of the board's touch axes run against its panel's, after any swap
 * (fos_touch_axes_swapped): the glass as mounted, not wiring, so not part
 * of the `touch_pins` spec a frame stores. 0 for most boards. */
#define FOS_BOARD_TOUCH_MIRROR_X 1
#define FOS_BOARD_TOUCH_MIRROR_Y 2
/* A controller with no range of its own (FocalTech's) that reports along the
 * panel's other axis: its range is the panel's turned, so the axes swap. */
#define FOS_BOARD_TOUCH_ACROSS 4
int fos_board_touch_mirror(const char *hardware_preset);

/* The board's I2S audio codec as the `codec_pins` spec
 * (`mclk=14,bclk=15,ws=16,din=18,dout=17,pa=7`), "" for a board without one.
 * The Waveshare PhotoPainter and 13.3E6 carry an ES8311 (the speaker) and an
 * ES7210 (the microphones) on one I2S bus, the chips on an `i2c_buses` bus
 * (fos_codec.c). Keep in step with `codecPins` in EMBEDDED_HARDWARE_PRESETS. */
const char *fos_board_codec_pins(const char *hardware_preset);

#endif /* FOS_BOARD_H */
