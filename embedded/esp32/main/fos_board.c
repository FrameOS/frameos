#include "fos_board.h"

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <strings.h> /* strncasecmp */

#ifdef ESP_PLATFORM
#include "sdkconfig.h"
#endif

/* Every target ESP-IDF can build for today. A chip missing from this table
 * reports its raw IDF spelling ("esp32c5") rather than a wrong dashed guess,
 * which is still readable and still honest — but add the row when FrameOS
 * starts building for it, because the rest of the stack (the backend's
 * `platform` keys, the hardware presets) uses the dashed form. */
static const struct {
    const char *idf;
    const char *frameos;
} k_targets[] = {
    {"esp32", "esp32"},
    {"esp32s2", "esp32-s2"},
    {"esp32s3", "esp32-s3"},
    {"esp32c2", "esp32-c2"},
    {"esp32c3", "esp32-c3"},
    {"esp32c5", "esp32-c5"},
    {"esp32c6", "esp32-c6"},
    {"esp32c61", "esp32-c61"},
    {"esp32h2", "esp32-h2"},
    {"esp32p4", "esp32-p4"},
    {"esp32s31", "esp32-s31"},
};

const char *fos_board_target_name(const char *idf_target)
{
    if (!idf_target || !idf_target[0]) return "unknown";
    for (size_t i = 0; i < sizeof(k_targets) / sizeof(k_targets[0]); i++) {
        if (strcmp(idf_target, k_targets[i].idf) == 0) return k_targets[i].frameos;
    }
    return idf_target;
}

const char *fos_board_target(void)
{
#ifdef CONFIG_IDF_TARGET
    return fos_board_target_name(CONFIG_IDF_TARGET);
#else
    return "unknown";
#endif
}

const char *fos_board_module(const char *hardware_preset)
{
    /* Provisioning (`set hardware` over the console, the setup portal) stores
     * the preset key in NVS, so on any board provisioned through FrameOS this
     * is the exact answer: "xteink_x4", "trmnl_og",
     * "waveshare_esp32_s3_photopainter". A board nobody has provisioned has
     * no preset, so fall back to the chip. */
    if (hardware_preset && hardware_preset[0]) return hardware_preset;
    return fos_board_target();
}

/* Boards with a passive buzzer FrameOS drives with PWM, and the pitch it
 * sounds best at. Seeed's reTerminal E-series puts one on GPIO45 on every
 * model (Seeed's Arduino and ESPHome cookbooks drive it at 1-2 kHz). The
 * reTerminal Sticky has a 4 kHz electromagnetic one (FUET-5018) on GPIO48
 * behind a MOSFET with a gate pulldown (Seeed's hardware overview and
 * schematic; its own demo drives it at 4000 Hz). */
static const struct {
    const char *preset;
    int pin;
    int tone_hz;
    bool plays; /* speech and music too, heard to be good enough (docs/audio.md "Playing on a buzzer") */
} k_buzzers[] = {
    {"seeed_reterminal_e1001", 45, 2000, false},
    {"seeed_reterminal_e1002", 45, 2000, false},
    {"seeed_reterminal_e1003", 45, 2000, false},
    {"seeed_reterminal_e1004", 45, 2000, false},
    {"seeed_reterminal_sticky", 48, 4000, true},
    /* The Elecrow CrowPanel 2.01" watch has a speaker on I2S, whose port the
     * PDM microphone takes; its linear vibration motor (enabled high on
     * GPIO45, Elecrow's config.h) plays the buzzer's notes instead: a tap's
     * click is a tick on the wrist. */
    {"elecrow_crowpanel_watch_2in01", 45, 2000, false},
    /* The CrowPanel Advance 2.8"'s passive 5025 buzzer behind a transistor on
     * GPIO8 (V1.2 schematic, B1/Q5); its speaker is an NS4168 on I2S, not
     * driven. A 5 mm buzzer like the Sticky's, at its 4 kHz. */
    {"elecrow_crowpanel_advance_2in8", 8, 4000, false},
};

static int buzzer_index(const char *hardware_preset)
{
    if (!hardware_preset || !hardware_preset[0]) return -1;
    for (size_t i = 0; i < sizeof(k_buzzers) / sizeof(k_buzzers[0]); i++) {
        if (strcmp(hardware_preset, k_buzzers[i].preset) == 0) return (int)i;
    }
    return -1;
}

int fos_board_buzzer_pin(const char *hardware_preset)
{
    int index = buzzer_index(hardware_preset);
    return index < 0 ? -1 : k_buzzers[index].pin;
}

int fos_board_buzzer_tone_hz(const char *hardware_preset)
{
    int index = buzzer_index(hardware_preset);
    return index < 0 ? 0 : k_buzzers[index].tone_hz;
}

bool fos_board_buzzer_plays(const char *hardware_preset)
{
    int index = buzzer_index(hardware_preset);
    return index >= 0 && k_buzzers[index].plays;
}

/* What each board's keys do (docs/buttons.md): its event map and its keys'
 * roles, generated from the backend's presets and the one function that
 * makes a board's map (frameos/tools/generate_board_keys.py; the backend
 * suite checks the file is current). */
#include "fos_board_keys_gen.h"

static const fos_board_keys_t *board_keys(const char *hardware_preset)
{
    if (hardware_preset == NULL) return NULL;
    for (size_t i = 0; i < sizeof(k_board_keys) / sizeof(k_board_keys[0]); i++) {
        if (strcmp(hardware_preset, k_board_keys[i].preset) == 0) return &k_board_keys[i];
    }
    return NULL;
}

/* `text` written at out[*used] with each byte below 0x10 as the word it
 * stands for (k_rule_words); false when it and its terminator do not fit. */
static bool put_rule(char *out, size_t out_len, size_t *used, const char *text)
{
    for (; *text; text++) {
        unsigned char c = (unsigned char)*text;
        if (c < 0x10) {
            if (!put_rule(out, out_len, used, k_rule_words[c - 1])) return false;
        } else if (*used + 1 < out_len) {
            out[(*used)++] = (char)c;
        } else {
            return false;
        }
    }
    out[*used] = '\0';
    return true;
}

void fos_board_event_map(const char *hardware_preset, char *out, size_t out_len)
{
    if (out_len == 0) return;
    out[0] = '\0';
    const fos_board_keys_t *board = board_keys(hardware_preset);
    if (board == NULL || board->rules[0] == '\0') return;
    size_t used = 0;
    for (const char *n = board->rules; *n; n++) {
        if (!put_rule(out, out_len, &used, n == board->rules ? "[" : ",") ||
            !put_rule(out, out_len, &used, k_board_rules[(unsigned char)*n - 1])) {
            out[0] = '\0'; /* a map cut short is no map */
            return;
        }
    }
    if (!put_rule(out, out_len, &used, "]")) out[0] = '\0';
}

static uint32_t fnv1a(const char *text)
{
    uint32_t h = 2166136261u;
    for (; *text; text++) {
        h ^= (unsigned char)*text;
        h *= 16777619u;
    }
    return h;
}

/* Whether the text at *at goes on as `text` does, its words written out
 * (put_rule's reading); *at moves past what matched. */
static bool rule_follows(const char **at, const char *text)
{
    for (; *text; text++) {
        unsigned char c = (unsigned char)*text;
        if (c < 0x10) {
            if (!rule_follows(at, k_rule_words[c - 1])) return false;
        } else if (*(*at)++ != (char)c) {
            return false;
        }
    }
    return true;
}

/* Whether `map` is exactly what fos_board_event_map makes for the board,
 * compared rule by rule: no second 1 KB copy on the stack. */
static bool is_current_map(const fos_board_keys_t *board, const char *map)
{
    if (board->rules[0] == '\0') return map[0] == '\0';
    const char *at = map;
    for (const char *n = board->rules; *n; n++) {
        if (*at++ != (n == board->rules ? '[' : ',')) return false;
        if (!rule_follows(&at, k_board_rules[(unsigned char)*n - 1])) return false;
    }
    return at[0] == ']' && at[1] == '\0';
}

bool fos_board_event_map_is_default(const char *hardware_preset, const char *map)
{
    const fos_board_keys_t *board = board_keys(hardware_preset);
    if (board == NULL || map == NULL) return false;
    return is_current_map(board, map) || (board->was != 0 && fnv1a(map) == board->was);
}

bool fos_board_key_role(const char *hardware_preset, const char *label, char *out, size_t out_len)
{
    if (out_len) out[0] = '\0';
    const fos_board_keys_t *board = board_keys(hardware_preset);
    if (board == NULL || label == NULL || label[0] == '\0' || out_len == 0) return false;
    size_t label_len = strlen(label);
    for (const char *p = board->roles; *p;) {
        const char *eq = strchr(p, '=');
        if (eq == NULL) break;
        const char *end = strchr(eq, ' ');
        if (end == NULL) end = eq + strlen(eq);
        if ((size_t)(eq - p) == label_len && strncasecmp(p, label, label_len) == 0) {
            size_t n = (size_t)(end - eq - 1);
            if (n >= out_len) n = out_len - 1;
            memcpy(out, eq + 1, n);
            out[n] = '\0';
            return true;
        }
        p = *end ? end + 1 : end;
    }
    return false;
}

/* Boards with a PDM microphone: the reTerminal E1001/E1002/E1003 share one
 * MEMSensing MSM261 on PDM clock GPIO42, data GPIO41, powered through a
 * TPS22916 load switch on GPIO38 (Seeed's schematics and MicRecordToSD.ino;
 * the E1003's board config in Seeed's SenseCraft HMI firmware has the same
 * three). The E1004 has no microphone: its
 * schematic has none, and 41/42 are its J2 header's UART. The reTerminal
 * Sticky's MSM261 is on PDM_CLK GPIO19 / PDM_DATA GPIO20 — the S3's native
 * USB pads, which its CH343 UART bridge leaves free (fos_mic.c detaches the
 * USB PHY from them) — powered through PDM_EN GPIO38 (Seeed's porting
 * specification). The Waveshare boards' microphones are their codec's
 * (k_codecs), not PDM pins. */
static const struct {
    const char *preset;
    int clk;
    int data;
    int pwr;
} k_mics[] = {
    {"seeed_reterminal_sticky", 19, 20, 38},
    {"seeed_reterminal_e1001", 42, 41, 38},
    {"seeed_reterminal_e1002", 42, 41, 38},
    {"seeed_reterminal_e1003", 42, 41, 38},
    /* The Elecrow CrowPanel 2.01" watch's LMD3526 on PDM clock GPIO12, data
     * GPIO11, powered by the board's peripheral rail (fos_board_rails). */
    {"elecrow_crowpanel_watch_2in01", 12, 11, -1},
    /* The CrowPanel Advance 2.8"'s LMD3526 on PDM clock GPIO9, data GPIO10,
     * through an SGM3799 switch that GPIO45 high turns from the wireless
     * module's header to the microphone (V1.2 schematic, U8). */
    {"elecrow_crowpanel_advance_2in8", 9, 10, 45},
};

/* Chargers with no bus, strapped by resistors, whose charge-enable input
 * goes to a GPIO. The reTerminal Sticky's BQ25616 charges while its /CE is
 * low: EN_BAT_CHGn, GPIO39, with 100 kOhm to ground (Seeed's schematic of
 * 2026-06-09, the Power sheet; STAT is the red LED and CHARGE_STATE on
 * GPIO40). Left alone the pin read high on the bench and the cell never
 * charged (2026-11-18: 3397 mV and 0 mA for two days on USB); driven low,
 * STAT went low at once. GPIO39 is the S3's MTCK, for which the datasheet
 * has a pull-up out of reset (EFUSE_DIS_PAD_JTAG unburnt), about 45 kOhm
 * against the board's 100; the IO mux showed none, so why it reads high is
 * not settled, only that it does. */
int fos_board_charge_enable_pin(const char *hardware_preset)
{
    /* One board so far: a compare, not a table with a loop. */
    return hardware_preset && strcmp(hardware_preset, "seeed_reterminal_sticky") == 0 ? 39 : -1;
}

/* The reTerminal Sticky's power latch (Seeed's schematic of 2026-06-09, the
 * Power sheet, "Power up latch"): on battery the 3.3 V buck-boost runs while
 * the AI/power key is down, and after that only while a 74AHC1G79 D flip-flop
 * says so. Its Q takes D = PWR_HOLD (GPIO45) on a rising edge of CP =
 * PWR_LOCK (GPIO46, 1 MOhm to ground), and keeps it for as long as the 3.3 V
 * rail it latches is up, deep sleep included. USB powers the rail without it.
 * Never latched, the board died the instant USB came out (2026-11-23: off
 * Wi-Fi within two seconds, never one line on battery), and a press of the key
 * got as far as the boot splash. Seeed's Arduino examples drive both pins high
 * first thing in setup() (`keepPowerOn`). */
bool fos_board_power_latch_pins(const char *hardware_preset, int *hold, int *lock)
{
    bool sticky = hardware_preset && strcmp(hardware_preset, "seeed_reterminal_sticky") == 0;
    if (hold) *hold = sticky ? 45 : -1;
    if (lock) *lock = sticky ? 46 : -1;
    return sticky;
}

bool fos_board_mic_pins(const char *hardware_preset, int *clk, int *data, int *pwr)
{
    if (clk) *clk = -1;
    if (data) *data = -1;
    if (pwr) *pwr = -1;
    if (!hardware_preset || !hardware_preset[0]) return false;
    for (size_t i = 0; i < sizeof(k_mics) / sizeof(k_mics[0]); i++) {
        if (strcmp(hardware_preset, k_mics[i].preset) != 0) continue;
        if (clk) *clk = k_mics[i].clk;
        if (data) *data = k_mics[i].data;
        if (pwr) *pwr = k_mics[i].pwr;
        return true;
    }
    return false;
}

/* Boards with a status LED FrameOS can light. Seeed's reTerminal E1001 and
 * E1002 have a green one on GPIO6, lit by pulling the pin LOW (the Arduino
 * cookbook's "inverted logic"); the E1004's is on GPIO48 behind an NPN
 * transistor (ESP_IO48/LED, Q4 in its schematic) and lit HIGH — the
 * cookbook says inverted for it too, the board says otherwise (idled lit
 * and blinked dark on the bench, 2026-10-25). The E1003's is on GPIO16, lit
 * low (Seeed's SenseCraft HMI board config, Zephyr's board file; GPIO16 is
 * the TF socket's power switch on the other three). The red charge LED next
 * to it belongs to the charger. */
static const struct {
    const char *preset;
    int pin;
    int type;
} k_leds[] = {
    {"seeed_reterminal_e1001", 6, 1},
    {"seeed_reterminal_e1002", 6, 1},
    {"seeed_reterminal_e1003", 16, 1},
    {"seeed_reterminal_e1004", 48, 0},
    /* The Elecrow boards' lit high: the watch's on GPIO16, the 5.79"'s power
     * LED on GPIO41 (Elecrow's config.h and demo). */
    {"elecrow_crowpanel_watch_2in01", 16, 0},
    /* The 1.46" rotary's power LED, GPIO40, lit low (Elecrow's schematic). */
    {"elecrow_crowpanel_rotary_1in46", 40, 1},
    {"elecrow_crowpanel_5in79", 41, 0},
    {"elecrow_crowpanel_epd_4in2", 41, 0},
    /* The PicPak's status LED, GPIO21 (the C3's U0TXD), lit high
     * (open-picpak's device.md): it flickers with the ROM's boot log. */
    {"picpak", 21, 0},
};

bool fos_board_led(const char *hardware_preset, int *pin, int *type)
{
    if (pin) *pin = -1;
    if (type) *type = 0;
    if (!hardware_preset || !hardware_preset[0]) return false;
    for (size_t i = 0; i < sizeof(k_leds) / sizeof(k_leds[0]); i++) {
        if (strcmp(hardware_preset, k_leds[i].preset) != 0) continue;
        if (pin) *pin = k_leds[i].pin;
        if (type) *type = k_leds[i].type;
        return true;
    }
    return false;
}

static const struct {
    const char *preset;
    fos_board_key_t key;
} k_expander_keys[] = {
    {"waveshare_esp32_s3_touch_amoled_1_75", {4, "PWR"}},
};

/* The Elecrow CrowPanel 2.01" watch powers its peripherals from two rails
 * (Elecrow's config.h and lessons): GPIO47 high for the touch controller,
 * the microphone and the sensors, GPIO40 low for the LCD, its backlight and
 * the touch panel. -1 ends the list. */
static const fos_board_rail_t k_watch_rails[] = {{47, 1, 0, false, false}, {40, 0, 0, false, false}, {-1, 0, 0, false, false}};
/* The CrowPanel 1.46" rotary's LCD supply (VDD and VDDIO): GPIO1 high
 * (Elecrow's schematic, Q11 to Q10). */
static const fos_board_rail_t k_rotary_1in46_rails[] = {{1, 1, 0, false, false}, {-1, 0, 0, false, false}};

/* The boards with a crown or a knob: its two phases, pulled up, A the one
 * that leads for NEXT. The watch's GPIO19 leads (Elecrow's B; GPIO20 first
 * walked the ring backwards, the bench 2026-11-26); the 1.46" rotary's
 * Elecrow labels the other way round (their A GPIO45, B GPIO42), and turned
 * that way NEXT and PREV came out reversed (the bench, 2026-11-26). */
/* The watch's power key (SW3) is its STC8G1K08 power chip's, which flips
 * GPIO14 (Elecrow's LCD_POWER_DET) while the key is down: the toggle key. */
static const struct {
    const char *preset;
    const fos_board_rail_t *rails;
    int8_t a, b, toggle;
} k_elecrow_rounds[] = {
    {"elecrow_crowpanel_watch_2in01", k_watch_rails, 19, 20, 14},
    {"elecrow_crowpanel_rotary_1in46", k_rotary_1in46_rails, 42, 45, -1},
};

static int elecrow_round(const char *hardware_preset)
{
    for (size_t i = 0; hardware_preset && i < sizeof(k_elecrow_rounds) / sizeof(k_elecrow_rounds[0]); i++) {
        if (strcmp(hardware_preset, k_elecrow_rounds[i].preset) == 0) return (int)i;
    }
    return -1;
}

static bool is_x4_pro(const char *hardware_preset)
{
    return hardware_preset && strcmp(hardware_preset, "xteink_x4_pro") == 0;
}

/* The XTEINK X4 Pro's touch supply: GPIO1 high (the OEM's first write at
 * board init) and GPIO2 low, without which its GT911 never answers
 * (FreeInk's docs/xteink-x4pro-support.md, "Power rails"). GPIO1 is kept
 * through a sleep: let go, the board powered itself off on its cell. */
static const fos_board_rail_t k_x4_pro_rails[] = {{1, 1, 0, false, true}, {2, 0, 0, false, false}, {-1, 0, 0, false, false}};

/* The Espressif ESP-Mosaico V1.2 (Espressif's BSP, esp_mosaico.c): its 3.3 V
 * switch, on when GPIO60 is low, feeds the display and the expansion modules,
 * and the BSP opens it over 50 ms (BSP_VCC_3V3_RAMP_MS); GPIO57 is its power
 * chip's (SAM8108) shutdown request, open-drain, low to ask, let go to stay
 * on. */
static const fos_board_rail_t k_mosaico_rails[] = {
    {60, 0, 50, false, false},
    {57, 1, 0, true, false},
    {-1, 0, 0, false, false},
};

static bool is_mosaico(const char *hardware_preset)
{
    return hardware_preset && strcmp(hardware_preset, "espressif_esp_mosaico") == 0;
}

const fos_board_rail_t *fos_board_rails(const char *hardware_preset)
{
    if (is_x4_pro(hardware_preset)) return k_x4_pro_rails;
    if (is_mosaico(hardware_preset)) return k_mosaico_rails;
    int i = elecrow_round(hardware_preset);
    return i < 0 ? NULL : k_elecrow_rounds[i].rails;
}

/* The Elecrow CrowPanel Advance 7.0" (V1.2): its STC8H1K28 at 0x30 holds the
 * GT911 in reset and the backlight's boost off until told (Elecrow's factory
 * sketch and ESP-IDF lesson 3): 0x19 lets the touch panel go, 0x10 is the
 * backlight full on. Address, byte; address, byte. */
static const uint8_t k_advance_7_writes[] = {0x30, 0x19, 0x30, 0x10};

bool fos_board_i2c_backlight(const char *hardware_preset, uint8_t *addr, uint8_t *on, uint8_t *off)
{
    /* The same coprocessor: 0x10 full on, 0x05 off (V1.2's commands). */
    bool advance = hardware_preset && strcmp(hardware_preset, "elecrow_crowpanel_advance_7") == 0;
    *addr = advance ? 0x30 : 0;
    *on = advance ? 0x10 : 0;
    *off = advance ? 0x05 : 0;
    return advance;
}

size_t fos_board_i2c_writes(const char *hardware_preset, const uint8_t **pairs)
{
    bool advance = hardware_preset && strcmp(hardware_preset, "elecrow_crowpanel_advance_7") == 0;
    *pairs = advance ? k_advance_7_writes : NULL;
    return advance ? sizeof(k_advance_7_writes) / 2 : 0;
}

bool fos_board_encoder_pins(const char *hardware_preset, int *a, int *b)
{
    int i = elecrow_round(hardware_preset);
    *a = i < 0 ? -1 : k_elecrow_rounds[i].a;
    *b = i < 0 ? -1 : k_elecrow_rounds[i].b;
    return i >= 0;
}

int fos_board_toggle_key(const char *hardware_preset)
{
    int i = elecrow_round(hardware_preset);
    return i < 0 ? -1 : k_elecrow_rounds[i].toggle;
}

/* The profile the X4 Pro's stock firmware writes to its CW2017 (its app's
 * table, FreeInk's BatteryMonitor.cpp). */
static const uint8_t k_x4_pro_cw2017_profile[80] = {
    0x50, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xaa, 0xbf, 0xb5, 0xb4, 0xa4, 0x9c, 0xeb, 0xe2,
    0xdf, 0xe5, 0xca, 0xa0, 0x8a, 0x62, 0x53, 0x48, 0x40, 0x3a, 0x32, 0xb1, 0xae, 0xda, 0xb5, 0xff,
    0xff, 0xff, 0xe8, 0xdb, 0xd9, 0xd6, 0xd4, 0xd2, 0xd0, 0xcb, 0xc3, 0xbc, 0x9e, 0x87, 0x7b, 0x71,
    0x72, 0x7c, 0x8c, 0xa3, 0xb7, 0xc8, 0xa5, 0x4f, 0x00, 0x00, 0xab, 0x02, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x23,
};

static const fos_board_extras_t k_x4_pro_extras = {
    .touch_key = "HOME",
    .cw2017_profile = k_x4_pro_cw2017_profile,
    .charge_pin = 21,
    .light = {8, 9},
    .sd_power_low = true,
    .high_key_pin = -1,
    .motor_pin = -1,
};

/* The Good Display ESP32-133C02 (its Ref2): SW2, SW3 and SW4 read high while
 * pressed (Good Display's specification rev 2.0, "triggered by a high
 * level"; the ESPHome package for the board and a firmware that wakes on
 * them). */
static const fos_board_extras_t k_133c02_extras = {
    .charge_pin = -1,
    .light = {-1, -1},
    .keys_high = true,
    .high_key_pin = -1,
    .motor_pin = -1,
};

/* The Waveshare ESP32-S3-Touch-AMOLED-2.06 (V1.0 schematic, "KEYS" and
 * "Motor"; Waveshare's factory ButtonTest and VibrationTest): PWR reads high
 * on GPIO10 while it is down, and the motor runs while GPIO18 is high
 * (Waveshare pulses it 250 ms at most). Q1's base has a 47k pull-down (R13),
 * so the motor stays off through a deep sleep with nothing held. */
static const fos_board_extras_t k_amoled_2_06_extras = {
    .charge_pin = -1,
    .light = {-1, -1},
    .high_key_pin = 10,
    .high_key = "PWR",
    .motor_pin = 18,
};

/* The ESP-Mosaico's BQ27220 profile, as Espressif's firmware for the board
 * loads it at every start (esp-mosaico-claw, boards/esp_mosaico/
 * setup_battery_monitor.c and board_devices.yaml, Apache-2.0): the fixed-EDV
 * CEDV profile Espressif characterized on the board's cells, for the 65 mAh
 * cell it ships with. Its data memory is big-endian; the addresses are CEDV
 * Profile 1's and the CEDV Configuration's (the BQ27220 TRM, SLUUBD4A, table
 * 3-2). Only the S31's image carries it: the Mosaico is that chip's board. */
#if !defined(ESP_PLATFORM) || CONFIG_IDF_TARGET_ESP32S31
#define BQ_WORD(v) (uint8_t)((v) >> 8), (uint8_t)((v) & 0xff)
static const uint8_t k_mosaico_bq27220_profile[] = {
    0x68, 0x92, 1, 20,                                  /* Self Discharge Rate */
    0x6b, 0x92, 4, BQ_WORD(5), BQ_WORD(0),              /* Near Full, Reserve Capacity (mAh) */
    0xa7, 0x92, 12, BQ_WORD(3670), BQ_WORD(115),        /* EMF, C0 */
    BQ_WORD(968), BQ_WORD(4547), BQ_WORD(4764), 11, 0,  /* R0, T0, R1, TC, C1 */
    0xb4, 0x92, 2, BQ_WORD(3000),                       /* Fixed EDV0 (mV) */
    0xb7, 0x92, 2, BQ_WORD(3410),                       /* Fixed EDV1 */
    0xba, 0x92, 2, BQ_WORD(3530),                       /* Fixed EDV2 */
    0xbd, 0x92, 12, BQ_WORD(4147), BQ_WORD(4002),       /* the cell's voltage at 0 and 10 % discharged */
    BQ_WORD(3969), BQ_WORD(3938), BQ_WORD(3880), BQ_WORD(3824), /* 20 to 50 % */
    0xc9, 0x92, 10, BQ_WORD(3794), BQ_WORD(3753),       /* 60, 70 % */
    BQ_WORD(3677), BQ_WORD(3574), BQ_WORD(3490),        /* 80 to 100 % */
    /* Gauging Configuration: CCT, CSYNC (the remaining capacity set to the
     * full charge capacity at a charge's end), SC, FCC_LIM, FC_FOR_VDQ,
     * IGNORE_SD. Then Full Charge Capacity and Design Capacity (mAh): last,
     * so a write that stops before the end never looks done. */
    0x9b, 0x92, 6, BQ_WORD(0x0d13), BQ_WORD(65), BQ_WORD(65),
    0, 0, 0,
};
#undef BQ_WORD

static const fos_board_extras_t k_mosaico_extras = {
    .bq27220_profile = k_mosaico_bq27220_profile,
    .charge_pin = -1,
    .light = {-1, -1},
    .high_key_pin = -1,
    .motor_pin = -1,
};
#endif

#if !defined(ESP_PLATFORM) || CONFIG_IDF_TARGET_ESP32C3
static const fos_board_extras_t k_picpak_extras = {
    .charge_pin = -1,
    .light = {-1, -1},
    .wifi_max_dbm = 14,
    .high_key_pin = -1,
    .motor_pin = -1,
};
#endif

const fos_board_extras_t *fos_board_extras(const char *hardware_preset)
{
    if (is_x4_pro(hardware_preset)) return &k_x4_pro_extras;
    if (hardware_preset && strcmp(hardware_preset, "gooddisplay_esp32_133c02") == 0) return &k_133c02_extras;
    if (hardware_preset && strcmp(hardware_preset, "waveshare_esp32_s3_touch_amoled_2_06") == 0) {
        return &k_amoled_2_06_extras;
    }
#if !defined(ESP_PLATFORM) || CONFIG_IDF_TARGET_ESP32S31
    if (is_mosaico(hardware_preset)) return &k_mosaico_extras;
#endif
#if !defined(ESP_PLATFORM) || CONFIG_IDF_TARGET_ESP32C3
    if (hardware_preset && strcmp(hardware_preset, "picpak") == 0) return &k_picpak_extras;
#endif
    return NULL;
}

size_t fos_board_expander_keys(const char *hardware_preset, fos_board_key_t *out, size_t max)
{
    size_t n = 0;
    if (!hardware_preset) return 0;
    for (size_t i = 0; i < sizeof(k_expander_keys) / sizeof(k_expander_keys[0]) && n < max; i++) {
        if (strcmp(hardware_preset, k_expander_keys[i].preset) == 0) out[n++] = k_expander_keys[i].key;
    }
    return n;
}

/* The I2C peripherals, by board, from Seeed's schematics (E1002 V1.2, E1004
 * V1.0): every E-series model has the PCF8563 clock (0x51) and the SHT40
 * sensor (0x44) on I2C0 = SDA GPIO19 / SCL GPIO20, which is also the J2
 * header's I2C on the E1001/E1002. The SY6974B charger (0x6b) sits on
 * SDA GPIO39 / SCL GPIO40 on the E1001/E1002 and on the 19/20 bus on the
 * E1004, whose 39/40 is its J2 header instead. The E1003 has all three on
 * 19/20 too, with its GT911 touch controller (0x5d) beside them
 * (k_touch_pins; Zephyr's board file, Seeed's SenseCraft HMI config). */
static const struct {
    const char *preset;
    const char *buses;
} k_i2c_buses[] = {
    /* The Waveshare boards' codec chips (fos_codec.c): the ES8311 and the
     * ES7210 on SDA47/SCL48 on the PhotoPainter — the bus its AXP2101 PMIC
     * is on too (components/frameos_display/photo_painter_pmic.c borrows
     * the bus, fos_display_set_i2c_lender) — and on SDA41/SCL42 on the 13.3E6 (Waveshare's examples). */
    {"waveshare_esp32_s3_photopainter", "sda=47,scl=48"},
    {"waveshare_esp32_s3_epaper_13_3e6", "sda=41,scl=42"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-1.75's one bus, SDA15/SCL14
     * (Waveshare's BSP): the ES8311 (0x18) and ES7210 (0x40), the TCA9554
     * expander (0x20) whose P4 is the PWR key, the AXP2101 PMIC (0x34), the
     * PCF85063 clock (0x51), the CST9217 touch controller (0x5a) and the
     * QMI8658 IMU (0x6b). */
    {"waveshare_esp32_s3_touch_amoled_1_75", "sda=15,scl=14"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-2.06's one bus, SDA15/SCL14
     * (Waveshare's BSP and V1.0 schematic): the ES8311 (0x18) and ES7210
     * (0x40), the AXP2101 PMIC (0x34), the PCF85063 clock (0x51), the FT3168
     * touch controller (0x38) and the QMI8658 IMU (0x6b). No expander: its
     * PWR key is a GPIO (fos_board_extras). */
    {"waveshare_esp32_s3_touch_amoled_2_06", "sda=15,scl=14"},
    /* The Waveshare ESP32-S3-RLCD-4.2's one bus, SDA13/SCL14 (Waveshare's
     * examples): the ES8311 (0x18) and ES7210 (0x40), the PCF85063 clock
     * (0x51) and an SHTC3 sensor (0x70, not read). */
    {"waveshare_esp32_s3_rlcd_4_2", "sda=13,scl=14"},
    /* The reTerminal Sticky's MISC/BFG bus (Seeed's porting specification):
     * SDA GPIO1 / SCL GPIO0 with the PCF8563 clock, the SHT40 sensor, the
     * LSM6DS3TR-C IMU (0x6a) and the BQ27220 fuel gauge (0x55). GPIO0 is a
     * strapping pin; the bus's pull-ups keep it high through a reset. */
    {"seeed_reterminal_sticky", "sda=1,scl=0"},
    {"seeed_reterminal_e1001", "sda=19,scl=20;sda=39,scl=40"},
    {"seeed_reterminal_e1002", "sda=19,scl=20;sda=39,scl=40"},
    {"seeed_reterminal_e1003", "sda=19,scl=20"},
    {"seeed_reterminal_e1004", "sda=19,scl=20"},
    /* The XIAO EE03's SHT40 (0x44), which its IT8951 needs for the panel
     * temperature: SDA GPIO42 / SCL GPIO41 (Seeed's schematic). */
    {"seeed_xiao_ee03", "sda=42,scl=41"},
    /* The Elecrow CrowPanel 2.01" watch's one bus, SDA4/SCL3: the PCF8563
     * clock (0x51), the AXS5106L touch controller (0x63) and an SC7A20H
     * accelerometer (0x19, not read). */
    {"elecrow_crowpanel_watch_2in01", "sda=4,scl=3"},
    /* The Elecrow CrowPanel Advance 7.0"'s one bus, SDA15/SCL16: its
     * STC8H1K28 coprocessor (0x30, fos_board_i2c_writes), the BM8563 clock
     * (0x51, a PCF8563) and the GT911 touch panel (0x5d). */
    {"elecrow_crowpanel_advance_7", "sda=15,scl=16"},
    /* The XTEINK X4 Pro's one bus, SDA39/SCL38 (FreeInk's bring-up): the
     * BM8563 clock (0x51, a PCF8563), the CW2017 fuel gauge (0x63,
     * fos_gauge.c) and the GT911 touch panel (0x5d), powered by the board's
     * rails (GPIO1 high, GPIO2 low: fos_board_rails). */
    {"xteink_x4_pro", "sda=39,scl=38"},
    /* The Espressif ESP-Mosaico V1.2's mainboard bus, SDA56/SCL3 (Espressif's
     * BSP; V1.0 had it on 0/1, where V1.2 has the expansion modules' own
     * bus): the CST9220 touch controller (0x5a), the ES8311 codec (0x19),
     * the BMI270 IMU (0x69), the BMM150 magnetometer and the BQ27220 fuel
     * gauge (0x55, fos_gauge.c). */
    {"espressif_esp_mosaico", "sda=56,scl=3"},
};

const char *fos_board_i2c_buses(const char *hardware_preset)
{
    if (!hardware_preset || !hardware_preset[0]) return "";
    for (size_t i = 0; i < sizeof(k_i2c_buses) / sizeof(k_i2c_buses[0]); i++) {
        if (strcmp(hardware_preset, k_i2c_buses[i].preset) == 0) return k_i2c_buses[i].buses;
    }
    return "";
}

/* The clock at 0x51: an NXP PCF85063 on the Waveshare boards (Waveshare's
 * docs and examples), a PCF8563 everywhere else FrameOS knows one. */
static const char *const k_pcf85063_presets[] = {
    "waveshare_esp32_s3_photopainter",
    "waveshare_esp32_s3_touch_amoled_1_75",
    "waveshare_esp32_s3_touch_amoled_2_06",
    "waveshare_esp32_s3_rlcd_4_2",
};

const char *fos_board_rtc_chip(const char *hardware_preset)
{
    if (hardware_preset) {
        for (size_t i = 0; i < sizeof(k_pcf85063_presets) / sizeof(k_pcf85063_presets[0]); i++) {
            if (strcmp(hardware_preset, k_pcf85063_presets[i]) == 0) return "pcf85063";
        }
    }
    return "pcf8563";
}

/* TF sockets. The Waveshare boards give the card a bus of its own (SPI3);
 * the reTerminal E-series hang it off the panel's SCK7/MOSI9 with MISO on
 * GPIO8 and CS on GPIO14, a card-detect contact on GPIO15 (low = seated) and
 * a TPS22916 power switch on GPIO16 (Seeed's schematics; the same three on
 * the E1001, E1002 and E1004). The E1003's switch is GPIO39 instead (its
 * GPIO16 is the LED), and its IT8951 answers on the card's MISO, GPIO8
 * (Seeed's SenseCraft HMI config, Zephyr's board file). The XTEINK X4 shares
 * its EPD bus too but has no preset entry yet: its CS/detect/power pins are
 * unpublished. */
static const struct {
    const char *preset;
    const char *pins;
} k_sd_pins[] = {
    {"waveshare_esp32_s3_photopainter", "cs=38,sck=39,miso=40,mosi=41"},
    {"waveshare_esp32_s3_epaper_13_3e6", "cs=15,sck=6,miso=5,mosi=7"},
    /* The Good Display ESP32-133C02's microSD slot on its own bus: CS15,
     * SCK8, MISO5, MOSI3 (Good Display's manual). */
    {"gooddisplay_esp32_133c02", "cs=15,sck=8,miso=5,mosi=3"},
    /* The reTerminal Sticky's socket on its panel's SCK13/MOSI14 with MISO
     * on GPIO12 and CS on GPIO8, a TPS22916 switch on GPIO10 and the detect
     * contact on GPIO11 (Seeed's porting specification; SPI mode only, D1/D2
     * are not wired). */
    {"seeed_reterminal_sticky", "cs=8,sck=13,miso=12,mosi=14,pwr=10,det=11"},
    {"seeed_reterminal_e1001", "cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15"},
    {"seeed_reterminal_e1002", "cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15"},
    {"seeed_reterminal_e1003", "cs=14,sck=7,miso=8,mosi=9,pwr=39,det=15"},
    {"seeed_reterminal_e1004", "cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15"},
    /* The Sunton ESP32-8048S070's microSD slot on its own SPI bus
     * (CS10/MOSI11/SCK12/MISO13; no power switch or detect contact). */
    {"sunton_esp32_8048s070", "cs=10,sck=12,miso=13,mosi=11"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-1.75's slot: CLK GPIO2, CMD GPIO1,
     * D0 GPIO3 and D3 GPIO41, read in SPI mode as Waveshare's wiki table
     * gives it (CS = D3, MOSI = CMD, MISO = D0). */
    {"waveshare_esp32_s3_touch_amoled_1_75", "cs=41,sck=2,miso=3,mosi=1"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-2.06's slot is a 1-bit SDMMC bus,
     * as Waveshare's BSP mounts it: CLK GPIO2, CMD GPIO1, D0 GPIO3 (its D3,
     * GPIO17, pulled up on the board), always powered. */
    {"waveshare_esp32_s3_touch_amoled_2_06", "cs=-1,sck=2,miso=3,mosi=1"},
    /* The Elecrow CrowPanel 5.79"'s TF slot on its own bus: CS10, SCK39,
     * MISO13, MOSI40 (Elecrow's demo). */
    {"elecrow_crowpanel_5in79", "cs=10,sck=39,miso=13,mosi=40"},
    /* The CrowPanel Advance 2.8"'s TF slot on its own bus: CS7, SCK5, MISO4,
     * MOSI6 (V1.2 schematic). */
    {"elecrow_crowpanel_advance_2in8", "cs=7,sck=5,miso=4,mosi=6"},
    /* The CrowPanel 4.2"'s: the same bus, its supply switched by GPIO42
     * (IO42_TF_3.3_CTL, high on: Elecrow's schematic and TF demo). */
    {"elecrow_crowpanel_epd_4in2", "cs=10,sck=39,miso=13,mosi=40,pwr=42"},
    /* The XTEINK X4 Pro's TF slot has no chip select: a 1-bit SDMMC bus,
     * CLK GPIO41, CMD GPIO42, D0 GPIO40 (cs=-1, fos_assets_sd.c), its supply
     * switched on by GPIO5 LOW (fos_board_extras' sd_power_low; FreeInk's
     * SdCardManager.cpp). */
    {"xteink_x4_pro", "cs=-1,sck=41,miso=40,mosi=42,pwr=5"},
    /* The Waveshare ESP32-S3-RLCD-4.2's TF slot has no chip select either: a
     * 1-bit SDMMC bus, CLK GPIO38, CMD GPIO21, D0 GPIO39, always powered
     * (Waveshare's 06_SD_Card example). */
    {"waveshare_esp32_s3_rlcd_4_2", "cs=-1,sck=38,miso=39,mosi=21"},
};

const char *fos_board_sd_pins(const char *hardware_preset)
{
    if (!hardware_preset || !hardware_preset[0]) return "";
    for (size_t i = 0; i < sizeof(k_sd_pins) / sizeof(k_sd_pins[0]); i++) {
        if (strcmp(hardware_preset, k_sd_pins[i].preset) == 0) return k_sd_pins[i].pins;
    }
    return "";
}

/* Touch panels. The reTerminal Sticky's Goodix GT911 (0x5d or 0x14, chosen
 * by the reset sequence) on its own bus — TP_I2C_SDA GPIO3 / TP_I2C_SCL
 * GPIO2 — with TP_INT GPIO21 (an RTC IO: a touch can wake the chip), TP_RSTn
 * GPIO41 and the TPS22916 load switch TP_PWR_EN GPIO42 (Seeed's porting
 * specification). The reTerminal E1003's GT911 sits on the I2C0 bus with the
 * clock (SDA19/SCL20, which fos_i2c.c lends it), INT GPIO2, reset GPIO48, no
 * load switch (Seeed's E1003_TouchDraw example and SenseCraft HMI config,
 * Zephyr's board file). The SenseCAP Indicator's FocalTech FT6336U (0x48)
 * sits on the LCD's bus, SDA GPIO39 / SCL GPIO40, next to the IO expander
 * that holds its reset; its interrupt line goes to that expander too,
 * unwired to the chip, so the driver polls it (Seeed's BSP,
 * sensecap_indicator_board.c). */
static const struct {
    const char *preset;
    const char *pins;
} k_touch_pins[] = {
    {"seeed_reterminal_sticky", "sda=3,scl=2,int=21,rst=41,en=42"},
    {"seeed_reterminal_e1003", "sda=19,scl=20,int=2,rst=48"},
    {"seeed_sensecap_indicator_d1", "sda=39,scl=40,int=-1,rst=-1,en=-1"},
    /* The Sunton ESP32-8048S070's GT911 (0x5d) on the chip's I2C pins
     * (SDA19/SCL20 — the S3's USB pads, which fos_touch.c frees from the
     * USB-Serial/JTAG PHY before the bus comes up), reset on GPIO38. Its
     * interrupt line (GPIO18) is behind an unpopulated resistor (R17), so
     * the driver polls it. */
    {"sunton_esp32_8048s070", "sda=19,scl=20,int=-1,rst=38,en=-1"},
    /* The Guition ESP32-4848S040's GT911 on SDA19/SCL45 (GPIO19 is a USB
     * pad, which fos_touch.c frees from the PHY first), polled: no reset or
     * interrupt line is wired. */
    {"guition_esp32_4848s040", "sda=19,scl=45,int=-1,rst=-1,en=-1"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-1.75's Hynitron CST9217 (0x5a) on
     * the board's one bus (SDA15/SCL14, which fos_i2c.c lends it), INT
     * GPIO11, reset GPIO40 (Waveshare's BSP). */
    {"waveshare_esp32_s3_touch_amoled_1_75", "sda=15,scl=14,int=11,rst=40,en=-1"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-2.06's FocalTech FT3168 (0x38,
     * the FT5x06's report) on the board's bus (SDA15/SCL14, which fos_i2c.c
     * lends it), INT GPIO38, reset GPIO9 (Waveshare's BSP, which neither
     * swaps nor mirrors its axes). */
    {"waveshare_esp32_s3_touch_amoled_2_06", "sda=15,scl=14,int=38,rst=9,en=-1"},
    /* The Elecrow CrowPanel 2.01" watch's AXS5106L (0x63, FocalTech's
     * registers) on the board's bus, INT GPIO2, reset GPIO5; its supply is
     * the board's rails (fos_board_rails). */
    {"elecrow_crowpanel_watch_2in01", "sda=4,scl=3,int=2,rst=5,en=-1"},
    /* The Elecrow CrowPanel Advance 7.0"'s GT911 on the board's bus, polled
     * as Elecrow's own driver has it (`pin_int = -1`): its GPIO1 never moved
     * once it was up, so only a touch still held at the 2 s idle read was
     * seen, a light slow one (the bench, 2026-11-26). Its reset is the STC8
     * coprocessor's (fos_board_i2c_writes). */
    {"elecrow_crowpanel_advance_7", "sda=15,scl=16,int=-1,rst=-1,en=-1"},
    /* The CrowPanel 1.46" rotary's Hynitron CST816T (0x15) on its own bus,
     * SDA6/SCL7, INT GPIO5, reset GPIO13 (Elecrow's schematic). */
    {"elecrow_crowpanel_rotary_1in46", "sda=6,scl=7,int=5,rst=13,en=-1"},
    /* The CrowPanel Advance 2.8"'s FocalTech FT6336U (0x38) on the board's
     * bus, INT GPIO47, reset GPIO48 (V1.2 schematic, Elecrow's lesson 3). */
    {"elecrow_crowpanel_advance_2in8", "sda=15,scl=16,int=47,rst=48,en=-1"},
    /* The XTEINK X4 Pro's GT911 (0x5d) on the board's bus with the clock
     * and the gauge (SDA39/SCL38, which fos_i2c.c lends it), INT GPIO10,
     * reset GPIO4; its supply is the board's rails (GPIO2 low: FreeInk's
     * BoardConfig.h, confirmed on hardware there). */
    {"xteink_x4_pro", "sda=39,scl=38,int=10,rst=4,en=-1"},
    /* The ESP-Mosaico V1.2's Hynitron CST9220 (0x5a, the CST9217's protocol)
     * on the mainboard bus (SDA56/SCL3, which fos_i2c.c lends it), INT GPIO6,
     * no reset line; its supply is the board's 3.3 V switch (fos_board_rails).
     * Espressif's BSP neither swaps nor mirrors its axes. */
    {"espressif_esp_mosaico", "sda=56,scl=3,int=6,rst=-1,en=-1"},
};

/* A glass mounted against its panel. The Indicator's sits upside down: a tap
 * at the top left read as the bottom right (2026-10-25, the touch test). The
 * Sticky's too, once its portrait axes are swapped (four corners held on a
 * frame rotated 270, 2026-11-09). */
static const struct {
    const char *preset;
    int mirror; /* FOS_BOARD_TOUCH_MIRROR_* */
} k_touch_mirror[] = {
    {"seeed_sensecap_indicator_d1", FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y},
    {"seeed_reterminal_sticky", FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y},
    /* The AMOLED 1.75's CST9217 too (Waveshare's BSP mirrors both; a tap at
     * the top read as the bottom on the bench, 2026-11-23). */
    {"waveshare_esp32_s3_touch_amoled_1_75", FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y},
    /* The Guition 4848S040's GT911 reports the top right as the bottom left. */
    {"guition_esp32_4848s040", FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y},
    /* The CrowPanel Advance 2.8"'s FT6336U reports the glass in portrait,
     * 240x320, under a panel turned to landscape: x runs down it, and the
     * panel's x is its y mirrored (Elecrow's lesson 3: swap_xy, mirror_y). */
    {"elecrow_crowpanel_advance_2in8", FOS_BOARD_TOUCH_ACROSS | FOS_BOARD_TOUCH_MIRROR_X},
    /* The XTEINK X4 Pro's GT911 reports portrait (480x800) under the
     * landscape panel: swapped, then the panel's y mirrored (FreeInk's
     * swapXY + flipY, confirmed there by a corner-tap test). */
    {"xteink_x4_pro", FOS_BOARD_TOUCH_MIRROR_Y},
};

int fos_board_touch_mirror(const char *hardware_preset)
{
    if (!hardware_preset || !hardware_preset[0]) return 0;
    for (size_t i = 0; i < sizeof(k_touch_mirror) / sizeof(k_touch_mirror[0]); i++) {
        if (strcmp(hardware_preset, k_touch_mirror[i].preset) == 0) return k_touch_mirror[i].mirror;
    }
    return 0;
}

const char *fos_board_touch_pins(const char *hardware_preset)
{
    if (!hardware_preset || !hardware_preset[0]) return "";
    for (size_t i = 0; i < sizeof(k_touch_pins) / sizeof(k_touch_pins[0]); i++) {
        if (strcmp(hardware_preset, k_touch_pins[i].preset) == 0) return k_touch_pins[i].pins;
    }
    return "";
}

/* Audio codecs: an ES8311 DAC behind a power amplifier and an ES7210 ADC
 * for the microphones, on one I2S bus. The PhotoPainter: MCLK14, BCLK15,
 * WS16, the ADC's data on GPIO18, the DAC's on GPIO17, the amplifier on
 * GPIO7 (Waveshare's xiaozhi board config). The 13.3E6: MCLK14, BCLK21,
 * WS47, ADC data GPIO48, DAC data GPIO45, amplifier GPIO13 (Waveshare's
 * 02_Audio_out example and the codec_board table). */
static const struct {
    const char *preset;
    const char *pins;
} k_codec_pins[] = {
    {"waveshare_esp32_s3_photopainter", "mclk=14,bclk=15,ws=16,din=18,dout=17,pa=7"},
    {"waveshare_esp32_s3_epaper_13_3e6", "mclk=14,bclk=21,ws=47,din=48,dout=45,pa=13"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-1.75: MCLK42, BCLK9, WS45, the
     * ES7210's data on GPIO10, the ES8311's on GPIO8, the NS4150B amplifier
     * on GPIO46 (Waveshare's BSP). */
    {"waveshare_esp32_s3_touch_amoled_1_75", "mclk=42,bclk=9,ws=45,din=10,dout=8,pa=46"},
    /* The Waveshare ESP32-S3-Touch-AMOLED-2.06: MCLK16, BCLK41, WS45, the
     * ES7210's data on GPIO42, the ES8311's on GPIO40, the NS4150B amplifier
     * on GPIO46 (Waveshare's BSP; two microphones on the ES7210's MIC1 and
     * MIC2, the speaker's echo on its MIC3). */
    {"waveshare_esp32_s3_touch_amoled_2_06", "mclk=16,bclk=41,ws=45,din=42,dout=40,pa=46"},
    /* The Waveshare ESP32-S3-RLCD-4.2: the same chips and lines as the
     * AMOLED's but MCLK on GPIO16 (Waveshare's codec_board table,
     * S3_RLCD_4_2; its two microphones on the ES7210). */
    {"waveshare_esp32_s3_rlcd_4_2", "mclk=16,bclk=9,ws=45,din=10,dout=8,pa=46"},
    /* The Espressif ESP-Mosaico: one ES8311 at 0x19, its own ADC the
     * microphone; MCLK54, BCLK37, WS49, the ES8311's ADC data on GPIO40,
     * its DAC's on GPIO52, the amplifier on GPIO45 (esp-mosaico-bsp). */
    {"espressif_esp_mosaico", "mclk=54,bclk=37,ws=49,din=40,dout=52,pa=45"},
};

const char *fos_board_codec_pins(const char *hardware_preset)
{
    if (!hardware_preset || !hardware_preset[0]) return "";
    for (size_t i = 0; i < sizeof(k_codec_pins) / sizeof(k_codec_pins[0]); i++) {
        if (strcmp(hardware_preset, k_codec_pins[i].preset) == 0) return k_codec_pins[i].pins;
    }
    return "";
}
