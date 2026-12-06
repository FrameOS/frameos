/*
 * Host tests for the config parsers (fos_config_parse.c) behind every
 * writer of a setting: the USB console `set`, the backend settings poll and
 * the cloud set_settings verb. No IDF: fos_config.h's esp_err.h comes from
 * main/tests/host_shim/, and the one chip-specific hook
 * (fos_config_gpio_pin_reserved) is defined below.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain -Imain/tests/host_shim \
 *      main/fos_config_parse.c main/tests/test_fos_config_parse.c \
 *      -o /tmp/test_fos_config_parse && /tmp/test_fos_config_parse
 *
 * and again with -DFOS_GPIO_PIN_MAX=61, the ESP32-S31's GPIOs (fos_config.h).
 * (.github/workflows/e2e-docker.yml runs exactly those in CI.)
 */
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "fos_config.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

/* The chip table the real one consults; here: an S3-shaped flash window. */
const char *fos_config_gpio_pin_reserved(int pin)
{
    if (pin < 0 || pin > FOS_GPIO_PIN_MAX) return "not a GPIO on this chip";
    if (pin >= 26 && pin <= 32) return "SPI flash / PSRAM pad";
    if (pin == 43 || pin == 44) return "claimed by a driver";
    return NULL;
}

static fos_pins_t pins_all(int8_t v)
{
    fos_pins_t p = { v, v, v, v, v, v, v, v };
    return p;
}

/* --------------------------------------------------------------------- */

static void test_parse_pins_full_and_subset(void)
{
    fos_pins_t p = pins_all(-1);
    CHECK(fos_config_parse_pins("rst=5,dc=4,cs=3,cs2=-1,busy=6,sck=7,mosi=9,pwr=-1", &p) == ESP_OK,
          "full spec refused");
    CHECK(p.rst == 5 && p.dc == 4 && p.cs == 3 && p.cs2 == -1 && p.busy == 6 && p.sck == 7 &&
          p.mosi == 9 && p.pwr == -1, "full spec misparsed");

    p = pins_all(1);
    CHECK(fos_config_parse_pins("busy=48", &p) == ESP_OK, "subset refused");
    CHECK(p.busy == 48 && p.rst == 1 && p.mosi == 1, "subset touched other pins");

    p = pins_all(1);
    CHECK(fos_config_parse_pins("rst=2, dc=3 ,cs=4", &p) == ESP_OK, "spaces refused");
    CHECK(p.rst == 2 && p.dc == 3 && p.cs == 4, "spaced spec misparsed");

    p = pins_all(1);
    CHECK(fos_config_parse_pins("", &p) == ESP_OK, "empty spec refused");
    CHECK(p.rst == 1, "empty spec touched pins");

    char out[128];
    fos_config_format_pins(&p, out, sizeof(out));
    fos_pins_t q = pins_all(-1);
    CHECK(fos_config_parse_pins(out, &q) == ESP_OK && memcmp(&p, &q, sizeof(p)) == 0,
          "format/parse round trip differs: %s", out);
}

static void test_parse_pins_refusals(void)
{
    fos_pins_t p = pins_all(1);
    CHECK(fos_config_parse_pins("rst", &p) == ESP_ERR_INVALID_ARG, "missing = accepted");
    CHECK(fos_config_parse_pins("rst=5,bogus=1", &p) == ESP_ERR_INVALID_ARG, "unknown key accepted");
    CHECK(fos_config_parse_pins("rst=62", &p) == ESP_ERR_INVALID_ARG, "pin 62 accepted");
    CHECK(fos_config_parse_pins("rst=-2", &p) == ESP_ERR_INVALID_ARG, "pin -2 accepted");
    CHECK(fos_config_parse_pins("RST=5", &p) == ESP_ERR_INVALID_ARG, "upper-case key accepted");
    CHECK(fos_config_parse_pins("rst=abc", &p) == ESP_OK && p.rst == 0,
          "non-numeric value is atoi's 0 (documented)");
    /* Over-long specs are truncated to the buffer rather than overrun. */
    char big[FOS_STR_LEN * 2];
    memset(big, 'a', sizeof(big));
    big[sizeof(big) - 1] = '\0';
    CHECK(fos_config_parse_pins(big, &p) == ESP_ERR_INVALID_ARG, "over-long junk accepted");
}

static void test_parse_assets_sd_pins(void)
{
    fos_assets_sd_config_t sd;
    memset(&sd, 0, sizeof(sd));
    sd.enabled = true;
    sd.max_freq_khz = 1234;
    sd.cs = sd.sck = sd.miso = sd.mosi = -1;
    CHECK(fos_config_parse_assets_sd_pins("cs=38,sck=39,miso=40,mosi=41", &sd) == ESP_OK, "refused");
    CHECK(sd.cs == 38 && sd.sck == 39 && sd.miso == 40 && sd.mosi == 41, "misparsed");
    CHECK(sd.enabled && !sd.autoformat && sd.max_freq_khz == 1234, "touched non-pin fields");
    CHECK(fos_config_parse_assets_sd_pins("rst=5", &sd) == ESP_ERR_INVALID_ARG,
          "display pin key accepted for the SD bus");
    CHECK(fos_config_parse_assets_sd_pins("cs=62", &sd) == ESP_ERR_INVALID_ARG, "pin 62 accepted");
    CHECK(fos_config_parse_assets_sd_pins("cs", &sd) == ESP_ERR_INVALID_ARG, "missing = accepted");
    char out[64];
    sd.pwr = sd.det = -1;
    fos_config_format_assets_sd_pins(&sd, out, sizeof(out));
    CHECK(strcmp(out, "cs=38,sck=39,miso=40,mosi=41") == 0, "format: %s", out);
    /* The slot's power switch and card-detect contact (the reTerminal
     * E-series): parsed when named, printed only when wired, so a board
     * without them keeps the spec it always had. */
    CHECK(fos_config_parse_assets_sd_pins("cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15", &sd) == ESP_OK, "refused pwr/det");
    CHECK(sd.cs == 14 && sd.sck == 7 && sd.miso == 8 && sd.mosi == 9 && sd.pwr == 16 && sd.det == 15, "misparsed pwr/det");
    fos_config_format_assets_sd_pins(&sd, out, sizeof(out));
    CHECK(strcmp(out, "cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15") == 0, "format with pwr/det: %s", out);
    CHECK(fos_config_parse_assets_sd_pins("det=-1", &sd) == ESP_OK && sd.det == -1 && sd.pwr == 16,
          "a spec names only what it changes");
    fos_config_format_assets_sd_pins(&sd, out, sizeof(out));
    CHECK(strcmp(out, "cs=14,sck=7,miso=8,mosi=9,pwr=16") == 0, "format without det: %s", out);
    char tiny[12];
    fos_config_format_assets_sd_pins(&sd, tiny, sizeof(tiny));
    CHECK(strlen(tiny) < sizeof(tiny), "overrun");
}

static void test_parse_i2c_buses(void)
{
    fos_i2c_bus_t buses[FOS_I2C_BUSES_MAX];
    uint8_t count = 9;
    CHECK(fos_config_parse_i2c_buses("sda=19,scl=20;sda=39,scl=40", buses, &count) == ESP_OK, "refused");
    CHECK(count == 2, "count %u", (unsigned)count);
    CHECK(buses[0].sda == 19 && buses[0].scl == 20 && buses[1].sda == 39 && buses[1].scl == 40, "misparsed");
    char out[64];
    fos_config_format_i2c_buses(buses, count, out, sizeof(out));
    CHECK(strcmp(out, "sda=19,scl=20;sda=39,scl=40") == 0, "format: %s", out);
    CHECK(fos_config_parse_i2c_buses("sda=19,scl=20", buses, &count) == ESP_OK && count == 1, "one bus");
    CHECK(fos_config_parse_i2c_buses("", buses, &count) == ESP_OK && count == 0, "empty = none");
    fos_config_format_i2c_buses(buses, count, out, sizeof(out));
    CHECK(out[0] == '\0', "none formats as \"%s\"", out);
    /* Refusals leave the list as it was. */
    CHECK(fos_config_parse_i2c_buses("sda=19,scl=20;sda=39,scl=40;sda=1,scl=2", buses, &count) == ESP_ERR_INVALID_ARG,
          "three buses accepted");
    CHECK(fos_config_parse_i2c_buses("sda=19", buses, &count) == ESP_ERR_INVALID_ARG, "half a bus accepted");
    CHECK(fos_config_parse_i2c_buses("sda=19,scl=19", buses, &count) == ESP_ERR_INVALID_ARG, "one pin twice accepted");
    CHECK(fos_config_parse_i2c_buses("sda=-1,scl=20", buses, &count) == ESP_ERR_INVALID_ARG, "-1 accepted");
    CHECK(fos_config_parse_i2c_buses("sck=19,scl=20", buses, &count) == ESP_ERR_INVALID_ARG, "foreign key accepted");
    CHECK(count == 0, "a refusal touched the count");
}

static void test_led_type_names(void)
{
    uint8_t type = 7;
    CHECK(fos_config_parse_led_type("gpio", &type) && type == FOS_LED_GPIO, "gpio");
    CHECK(fos_config_parse_led_type("gpio_inverted", &type) && type == FOS_LED_GPIO_INVERTED, "gpio_inverted");
    CHECK(fos_config_parse_led_type("WS2812", &type) && type == FOS_LED_WS2812, "ws2812, any case");
    CHECK(!fos_config_parse_led_type("rgb", &type) && type == FOS_LED_WS2812, "unknown name refused, type kept");
    CHECK(!fos_config_parse_led_type(NULL, &type), "NULL refused");
    CHECK(strcmp(fos_config_led_type_name(FOS_LED_GPIO_INVERTED), "gpio_inverted") == 0, "name of 1");
    CHECK(strcmp(fos_config_led_type_name(200), "gpio") == 0, "a stray stored value reads as gpio");
}

static void test_cpu_mode(void)
{
    uint8_t mode = 7;
    CHECK(fos_config_parse_cpu_mode("auto", &mode) && mode == FOS_CPU_AUTO, "auto");
    CHECK(fos_config_parse_cpu_mode("battery", &mode) && mode == FOS_CPU_BATTERY, "battery");
    CHECK(fos_config_parse_cpu_mode("Performance", &mode) && mode == FOS_CPU_PERFORMANCE, "performance, any case");
    CHECK(!fos_config_parse_cpu_mode("turbo", &mode) && mode == FOS_CPU_PERFORMANCE, "unknown name refused, mode kept");
    CHECK(!fos_config_parse_cpu_mode(NULL, &mode), "NULL refused");
    CHECK(strcmp(fos_config_cpu_mode_name(FOS_CPU_BATTERY), "battery") == 0, "name of 1");
    CHECK(strcmp(fos_config_cpu_mode_name(200), "auto") == 0, "a stray stored value reads as auto");
    /* auto: the e-paper reTerminal E1002 (no touch) stays at 160, an LCD or
     * a touch panel goes to 240; an explicit mode wins either way. */
    CHECK(fos_config_cpu_mhz(FOS_CPU_AUTO, false, false) == 160, "auto e-paper");
    CHECK(fos_config_cpu_mhz(FOS_CPU_AUTO, true, false) == 240, "auto LCD");
    CHECK(fos_config_cpu_mhz(FOS_CPU_AUTO, false, true) == 240, "auto touch");
    CHECK(fos_config_cpu_mhz(FOS_CPU_BATTERY, true, true) == 160, "battery on an LCD");
    CHECK(fos_config_cpu_mhz(FOS_CPU_PERFORMANCE, false, false) == 240, "performance on e-paper");
    CHECK(fos_config_cpu_mhz(200, false, false) == 160, "a stray stored value reads as auto");
    /* The render's clock: auto renders at 240 everywhere (an e-paper frame
     * drops back to 160 for the refresh wait); battery renders at 160. */
    CHECK(fos_config_render_mhz(FOS_CPU_AUTO, false, false) == 240, "auto e-paper renders at 240");
    CHECK(fos_config_render_mhz(FOS_CPU_AUTO, true, false) == 240, "auto LCD renders at 240");
    CHECK(fos_config_render_mhz(FOS_CPU_BATTERY, false, false) == 160, "battery renders at 160");
    CHECK(fos_config_render_mhz(FOS_CPU_BATTERY, true, true) == 160, "battery on an LCD renders at 160");
    CHECK(fos_config_render_mhz(FOS_CPU_PERFORMANCE, false, false) == 240, "performance renders at 240");
    CHECK(fos_config_render_mhz(200, false, false) == 240, "a stray stored value renders as auto");
}

/* The contract's `epaper_waveform` (docs/epaper-waveforms.md): ids from the
 * generated table, the code kept in NVS. */
static void test_epaper_waveform(void)
{
    uint8_t code = 9;
    CHECK(fos_config_parse_epaper_waveform("stock", &code) && code == 0, "stock");
    CHECK(fos_config_parse_epaper_waveform("fastwave", &code) && code == 1, "fastwave");
    CHECK(fos_config_parse_epaper_waveform("spectra6-fast", &code) && code == 2, "spectra6-fast");
    CHECK(!fos_config_parse_epaper_waveform("turbo", &code) && code == 2, "unknown name refused, code kept");
    CHECK(!fos_config_parse_epaper_waveform(NULL, &code), "NULL refused");
    CHECK(strcmp(fos_config_epaper_waveform_name(1), "fastwave") == 0, "name of 1");
    CHECK(strcmp(fos_config_epaper_waveform_name(200), "stock") == 0, "a stray stored value reads as stock");
}

static void test_click_sounds(void)
{
    uint8_t m = 9;
    CHECK(fos_config_parse_click_sounds("silent", &m) && m == FOS_CLICK_SOUNDS_SILENT, "silent -> %u", m);
    CHECK(fos_config_parse_click_sounds("normal", &m) && m == FOS_CLICK_SOUNDS_NORMAL, "normal -> %u", m);
    CHECK(fos_config_parse_click_sounds("0", &m) && m == FOS_CLICK_SOUNDS_SILENT, "0 -> %u", m);
    CHECK(fos_config_parse_click_sounds("1", &m) && m == FOS_CLICK_SOUNDS_NORMAL, "1 -> %u", m);
    CHECK(fos_config_parse_click_sounds("normal", NULL), "NULL out crashed?");
    m = 9;
    CHECK(!fos_config_parse_click_sounds("beepy", &m) && m == 9, "an unknown mode accepted / out touched");
    CHECK(!fos_config_parse_click_sounds("2", &m), "2 accepted");
    CHECK(!fos_config_parse_click_sounds("Silent", &m), "case is not ignored: the wire's names are lower case");
    CHECK(!fos_config_parse_click_sounds("", &m), "empty accepted");
    CHECK(!fos_config_parse_click_sounds(NULL, &m), "NULL accepted");
    /* A plane's value: a mode this firmware does not have yet is normal. */
    CHECK(fos_config_click_sounds_or_normal("silent") == FOS_CLICK_SOUNDS_SILENT, "silent");
    CHECK(fos_config_click_sounds_or_normal("beepy") == FOS_CLICK_SOUNDS_NORMAL, "beepy");
    CHECK(fos_config_click_sounds_or_normal(NULL) == FOS_CLICK_SOUNDS_NORMAL, "NULL");
    CHECK(strcmp(fos_config_click_sounds_name(FOS_CLICK_SOUNDS_SILENT), "silent") == 0, "name 0");
    CHECK(strcmp(fos_config_click_sounds_name(FOS_CLICK_SOUNDS_NORMAL), "normal") == 0, "name 1");
    CHECK(strcmp(fos_config_click_sounds_name(200), "normal") == 0, "an out-of-range byte reads normal");
    /* The one gate: silent mutes, every other mode is heard. */
    CHECK(!fos_click_sounds_audible(FOS_CLICK_SOUNDS_SILENT), "silent heard");
    CHECK(fos_click_sounds_audible(FOS_CLICK_SOUNDS_NORMAL), "normal muted");
}

static void test_normalize_rotate(void)
{
    uint16_t r = 999;
    CHECK(fos_config_normalize_rotate(0, &r) && r == 0, "0");
    CHECK(fos_config_normalize_rotate(90, &r) && r == 90, "90");
    CHECK(fos_config_normalize_rotate(180, &r) && r == 180, "180");
    CHECK(fos_config_normalize_rotate(270, &r) && r == 270, "270");
    CHECK(fos_config_normalize_rotate(360, &r) && r == 0, "360 -> %u", r);
    CHECK(fos_config_normalize_rotate(450, &r) && r == 90, "450 -> %u", r);
    CHECK(fos_config_normalize_rotate(-90, &r) && r == 270, "-90 -> %u", r);
    CHECK(fos_config_normalize_rotate(-270, &r) && r == 90, "-270 -> %u", r);
    CHECK(fos_config_normalize_rotate(90.0, NULL), "NULL out crashed?");

    r = 999;
    CHECK(!fos_config_normalize_rotate(45, &r) && r == 999, "45 accepted / out touched");
    /* Fractional degrees truncate toward zero before the right-angle test
     * (a "90.5" from a lenient JSON writer lands on 90; "90.9" too). */
    CHECK(fos_config_normalize_rotate(90.5, &r) && r == 90, "90.5 -> %u", r);
    CHECK(!fos_config_normalize_rotate(89.5, &r), "89.5 accepted");
    CHECK(!fos_config_normalize_rotate(1, &r), "1 accepted");
    CHECK(!fos_config_normalize_rotate(NAN, &r), "NaN accepted");
    CHECK(!fos_config_normalize_rotate(INFINITY, &r), "inf accepted");
    CHECK(!fos_config_normalize_rotate(-INFINITY, &r), "-inf accepted");
    CHECK(!fos_config_normalize_rotate(1e9, &r), "1e9 accepted");
    CHECK(!fos_config_normalize_rotate(-1e9, &r), "-1e9 accepted");
    /* The magnitude bound is inclusive: 99990 = 277 * 360 + 270 is inside it
     * and a right angle; 100000 is inside it but not one; 100080 (= 278 * 360)
     * is a right angle but outside it. */
    CHECK(fos_config_normalize_rotate(99990, &r) && r == 270, "99990 -> %u", r);
    CHECK(!fos_config_normalize_rotate(100000, &r), "100000 accepted");
    CHECK(!fos_config_normalize_rotate(100080, &r), "100080 accepted");
    CHECK(fos_config_normalize_rotate(-99990, &r) && r == 90, "-99990 -> %u", r);
}

static void test_normalize_scaling_mode(void)
{
    char out[16];
    CHECK(fos_config_normalize_scaling_mode("cover", out, sizeof(out)) && strcmp(out, "cover") == 0, "cover");
    CHECK(fos_config_normalize_scaling_mode("COVER", out, sizeof(out)) && strcmp(out, "cover") == 0,
          "COVER -> %s", out);
    CHECK(fos_config_normalize_scaling_mode("Contain", out, sizeof(out)) && strcmp(out, "contain") == 0,
          "Contain");
    CHECK(fos_config_normalize_scaling_mode("stretch", out, sizeof(out)), "stretch");
    CHECK(fos_config_normalize_scaling_mode("center", out, sizeof(out)), "center");

    strcpy(out, "keep");
    CHECK(!fos_config_normalize_scaling_mode("fill", out, sizeof(out)) && strcmp(out, "keep") == 0,
          "fill accepted / out touched");
    CHECK(!fos_config_normalize_scaling_mode("", out, sizeof(out)), "empty accepted");
    CHECK(!fos_config_normalize_scaling_mode(" cover", out, sizeof(out)), "leading space accepted");
    CHECK(!fos_config_normalize_scaling_mode("cover ", out, sizeof(out)), "trailing space accepted");
    CHECK(!fos_config_normalize_scaling_mode(NULL, out, sizeof(out)), "NULL accepted");
    CHECK(!fos_config_normalize_scaling_mode("cover", NULL, sizeof(out)), "NULL out accepted");
    CHECK(!fos_config_normalize_scaling_mode("cover", out, 0), "zero-length out accepted");
    char tiny[4];
    CHECK(fos_config_normalize_scaling_mode("cover", tiny, sizeof(tiny)) && strcmp(tiny, "cov") == 0,
          "small out not bounded: %s", tiny);
}

static void test_normalize_render_scale(void)
{
    uint16_t m = 999;
    /* 0 is automatic; both ends of the contract's 0..4 are in. */
    CHECK(fos_config_normalize_render_scale(0, &m) && m == 0, "0 -> %u", m);
    CHECK(fos_config_normalize_render_scale(1, &m) && m == 1000, "1 -> %u", m);
    CHECK(fos_config_normalize_render_scale(1.5, &m) && m == 1500, "1.5 -> %u", m);
    CHECK(fos_config_normalize_render_scale(4, &m) && m == FOS_RENDER_SCALE_MILLI_MAX, "4 -> %u", m);
    /* Fractions round to the nearest thousandth, not down: 1.1 and 0.3 are
     * not exact doubles and truncation would store 1099 and 299. */
    CHECK(fos_config_normalize_render_scale(1.1, &m) && m == 1100, "1.1 -> %u", m);
    CHECK(fos_config_normalize_render_scale(0.3, &m) && m == 300, "0.3 -> %u", m);
    CHECK(fos_config_normalize_render_scale(1.0 / 3.0 + 1.0, &m) && m == 1333, "4/3 -> %u", m);
    CHECK(fos_config_normalize_render_scale(3.9999, &m) && m == 4000, "3.9999 -> %u", m);
    /* And back: what the device reports and pushes is the number it was sent. */
    CHECK(fos_config_normalize_render_scale(1.25, &m) && m / 1000.0 == 1.25, "1.25 round trip");
    CHECK(fos_config_normalize_render_scale(1.1, &m) && m / 1000.0 == 1.1, "1.1 round trip");

    m = 999;
    CHECK(!fos_config_normalize_render_scale(-0.001, &m) && m == 999, "negative accepted / out touched");
    CHECK(!fos_config_normalize_render_scale(4.001, &m) && m == 999, "4.001 accepted / out touched");
    CHECK(!fos_config_normalize_render_scale(NAN, &m), "NaN accepted");
    CHECK(!fos_config_normalize_render_scale(INFINITY, &m), "inf accepted");
    CHECK(!fos_config_normalize_render_scale(-INFINITY, &m), "-inf accepted");
    CHECK(fos_config_normalize_render_scale(2, NULL), "NULL out refused");

    m = 999;
    CHECK(fos_config_parse_render_scale("1.5", &m) && m == 1500, "\"1.5\" -> %u", m);
    CHECK(fos_config_parse_render_scale("0", &m) && m == 0, "\"0\" -> %u", m);
    CHECK(fos_config_parse_render_scale("2", &m) && m == 2000, "\"2\" -> %u", m);
    m = 999;
    CHECK(!fos_config_parse_render_scale("", &m) && m == 999, "empty accepted");
    CHECK(!fos_config_parse_render_scale(NULL, &m), "NULL accepted");
    CHECK(!fos_config_parse_render_scale("auto", &m) && m == 999, "auto accepted");
    CHECK(!fos_config_parse_render_scale("1.5x", &m) && m == 999, "trailing junk accepted");
    CHECK(!fos_config_parse_render_scale("1.5 ", &m) && m == 999, "trailing space accepted");
    CHECK(!fos_config_parse_render_scale("5", &m) && m == 999, "5 accepted");
    CHECK(!fos_config_parse_render_scale("-1", &m) && m == 999, "-1 accepted");
    CHECK(!fos_config_parse_render_scale("nan", &m) && m == 999, "nan accepted");
    CHECK(!fos_config_parse_render_scale("inf", &m) && m == 999, "inf accepted");
}

static void reset_buttons(fos_config_t *config)
{
    memset(config, 0, sizeof(*config));
    config->gpio_button_count = 2;
    config->gpio_buttons[0].pin = 1;
    strcpy(config->gpio_buttons[0].label, "Old A");
    config->gpio_buttons[1].pin = 2;
    strcpy(config->gpio_buttons[1].label, "Old B");
}

static void test_parse_gpio_buttons(void)
{
    fos_config_t config;
    reset_buttons(&config);
    CHECK(fos_config_parse_gpio_buttons("5:A\n6:B", &config) == ESP_OK, "two buttons refused");
    CHECK(config.gpio_button_count == 2 && config.gpio_buttons[0].pin == 5 &&
          strcmp(config.gpio_buttons[0].label, "A") == 0 && config.gpio_buttons[1].pin == 6 &&
          strcmp(config.gpio_buttons[1].label, "B") == 0, "two buttons misparsed");

    /* Whitespace: leading, around the label, CRLF, blank lines. */
    reset_buttons(&config);
    CHECK(fos_config_parse_gpio_buttons("  5:  Next  \r\n\n\t6:Prev\r\n   \n", &config) == ESP_OK,
          "whitespace refused");
    CHECK(config.gpio_button_count == 2 && strcmp(config.gpio_buttons[0].label, "Next") == 0 &&
          strcmp(config.gpio_buttons[1].label, "Prev") == 0, "whitespace mishandled: \"%s\" / \"%s\"",
          config.gpio_buttons[0].label, config.gpio_buttons[1].label);

    /* An empty label gets a name; the label is bounded. */
    reset_buttons(&config);
    CHECK(fos_config_parse_gpio_buttons("5:", &config) == ESP_OK &&
          strcmp(config.gpio_buttons[0].label, "Button") == 0, "empty label: \"%s\"",
          config.gpio_buttons[0].label);
    char spec[128];
    snprintf(spec, sizeof(spec), "5:%s", "0123456789012345678901234567890123456789");
    CHECK(fos_config_parse_gpio_buttons(spec, &config) == ESP_OK &&
          strlen(config.gpio_buttons[0].label) == FOS_GPIO_BUTTON_LABEL_LEN - 1,
          "label not bounded: %u", (unsigned)strlen(config.gpio_buttons[0].label));

    /* Labels keep their punctuation (a comma once broke the Pi console spec). */
    reset_buttons(&config);
    CHECK(fos_config_parse_gpio_buttons("5:Next, please: now", &config) == ESP_OK &&
          strcmp(config.gpio_buttons[0].label, "Next, please: now") == 0, "punctuated label: \"%s\"",
          config.gpio_buttons[0].label);

    /* Empty / NULL spec clears the buttons. */
    reset_buttons(&config);
    CHECK(fos_config_parse_gpio_buttons("", &config) == ESP_OK && config.gpio_button_count == 0,
          "empty spec kept buttons");
    reset_buttons(&config);
    CHECK(fos_config_parse_gpio_buttons(NULL, &config) == ESP_OK && config.gpio_button_count == 0,
          "NULL spec kept buttons");

    /* More than the maximum: the first FOS_GPIO_BUTTONS_MAX are kept. */
    reset_buttons(&config);
    char many[256] = "";
    for (int i = 0; i < FOS_GPIO_BUTTONS_MAX + 3; i++) {
        char line[16];
        snprintf(line, sizeof(line), "%d:B%d\n", i + 3, i);
        strcat(many, line);
    }
    CHECK(fos_config_parse_gpio_buttons(many, &config) == ESP_OK &&
          config.gpio_button_count == FOS_GPIO_BUTTONS_MAX, "over-max count %u",
          (unsigned)config.gpio_button_count);

    /* Round trip. */
    reset_buttons(&config);
    fos_config_parse_gpio_buttons("5:A\n6:B two", &config);
    char out[FOS_GPIO_BUTTONS_SPEC_LEN];
    fos_config_format_gpio_buttons(&config, out, sizeof(out));
    CHECK(strcmp(out, "5:A\n6:B two") == 0, "format: \"%s\"", out);
    fos_config_t again;
    memset(&again, 0, sizeof(again));
    CHECK(fos_config_parse_gpio_buttons(out, &again) == ESP_OK &&
          again.gpio_button_count == 2 && again.gpio_buttons[0].pin == 5 &&
          strcmp(again.gpio_buttons[0].label, "A") == 0 && again.gpio_buttons[1].pin == 6 &&
          strcmp(again.gpio_buttons[1].label, "B two") == 0, "round trip differs");
}

/* Every parser takes the chip's last GPIO and refuses the one after it: an
 * S3's 48, an S31's 61. Held to the S3's 48 on an S31, the ESP-Mosaico's bus
 * on GPIO56 (its touch panel) and its BOOT key on GPIO61 were refused. */
static void test_pin_bound_is_the_chips(void)
{
    char spec[64];
    fos_pins_t pins = pins_all(1);
    snprintf(spec, sizeof(spec), "busy=%d", FOS_GPIO_PIN_MAX);
    CHECK(fos_config_parse_pins(spec, &pins) == ESP_OK && pins.busy == FOS_GPIO_PIN_MAX, "%s refused", spec);
    snprintf(spec, sizeof(spec), "busy=%d", FOS_GPIO_PIN_MAX + 1);
    CHECK(fos_config_parse_pins(spec, &pins) == ESP_ERR_INVALID_ARG, "%s accepted", spec);

    fos_i2c_bus_t buses[FOS_I2C_BUSES_MAX];
    uint8_t count = 0;
    snprintf(spec, sizeof(spec), "sda=%d,scl=3", FOS_GPIO_PIN_MAX);
    CHECK(fos_config_parse_i2c_buses(spec, buses, &count) == ESP_OK && count == 1 &&
              buses[0].sda == FOS_GPIO_PIN_MAX, "%s refused", spec);
    snprintf(spec, sizeof(spec), "sda=%d,scl=3", FOS_GPIO_PIN_MAX + 1);
    CHECK(fos_config_parse_i2c_buses(spec, buses, &count) == ESP_ERR_INVALID_ARG, "%s accepted", spec);

    fos_touch_pins_t touch;
    snprintf(spec, sizeof(spec), "sda=%d,scl=3,int=6,rst=-1,en=-1", FOS_GPIO_PIN_MAX);
    CHECK(fos_config_parse_touch_pins(spec, &touch) == ESP_OK && touch.sda == FOS_GPIO_PIN_MAX, "%s refused", spec);
    snprintf(spec, sizeof(spec), "sda=%d,scl=3,int=6,rst=-1,en=-1", FOS_GPIO_PIN_MAX + 1);
    CHECK(fos_config_parse_touch_pins(spec, &touch) == ESP_ERR_INVALID_ARG, "%s accepted", spec);

    fos_config_t config;
    reset_buttons(&config);
    snprintf(spec, sizeof(spec), "%d:A", FOS_GPIO_PIN_MAX);
    CHECK(fos_config_parse_gpio_buttons(spec, &config) == ESP_OK && config.gpio_button_count == 1 &&
              config.gpio_buttons[0].pin == FOS_GPIO_PIN_MAX, "%s refused", spec);
    reset_buttons(&config);
    snprintf(spec, sizeof(spec), "%d:A", FOS_GPIO_PIN_MAX + 1);
    CHECK(fos_config_parse_gpio_buttons(spec, &config) == ESP_ERR_INVALID_ARG && config.gpio_button_count == 2,
          "%s accepted", spec);

#if FOS_GPIO_PIN_MAX >= 61
    /* The ESP-Mosaico's own (fos_board.c, the console's preset row). */
    CHECK(fos_config_parse_i2c_buses("sda=56,scl=3", buses, &count) == ESP_OK && count == 1 && buses[0].sda == 56,
          "the Mosaico's bus refused");
    CHECK(fos_config_parse_touch_pins("sda=56,scl=3,int=6,rst=-1,en=-1", &touch) == ESP_OK && touch.sda == 56 &&
              touch.irq == 6 && touch.rst == -1, "the Mosaico's touch panel refused");
    reset_buttons(&config);
    CHECK(fos_config_parse_gpio_buttons("7:AI\n61:BOOT", &config) == ESP_OK && config.gpio_button_count == 2 &&
              config.gpio_buttons[1].pin == 61 && strcmp(config.gpio_buttons[1].label, "BOOT") == 0,
          "the Mosaico's keys refused");
#endif
}

static void test_parse_gpio_buttons_refusals_leave_config_untouched(void)
{
    static const char *bad[] = {
        "5",            /* no colon */
        "x:A",          /* not a number */
        "5x:A",         /* trailing junk on the pin */
        "-1:A",         /* "none" is not a button */
        "26:A",         /* SPI flash pad (chip table) */
        "43:A",         /* claimed by a driver (chip table) */
        "5:A\n26:B",    /* one bad line poisons the whole spec */
        ":A",           /* empty pin */
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        fos_config_t config;
        reset_buttons(&config);
        esp_err_t err = fos_config_parse_gpio_buttons(bad[i], &config);
        CHECK(err == ESP_ERR_INVALID_ARG, "\"%s\" accepted", bad[i]);
        CHECK(config.gpio_button_count == 2 && config.gpio_buttons[0].pin == 1 &&
              strcmp(config.gpio_buttons[1].label, "Old B") == 0, "\"%s\" touched the config", bad[i]);
    }
}

static void test_format_gpio_buttons_is_bounded(void)
{
    fos_config_t config;
    memset(&config, 0, sizeof(config));
    fos_config_parse_gpio_buttons("5:Alpha\n6:Beta", &config);
    char small[8];
    fos_config_format_gpio_buttons(&config, small, sizeof(small));
    CHECK(strlen(small) < sizeof(small), "overrun");
    CHECK(strncmp(small, "5:Alpha", 7) == 0, "truncated form: \"%s\"", small);
    fos_config_format_gpio_buttons(&config, small, 0); /* must not write */
    char empty[8] = "x";
    config.gpio_button_count = 0;
    fos_config_format_gpio_buttons(&config, empty, sizeof(empty));
    CHECK(empty[0] == '\0', "no buttons formatted as \"%s\"", empty);
}

static void test_parse_touch_and_codec_pins(void)
{
    /* The Sticky's touch panel, as fos_board.c spells it; a subset keeps the
     * pins it leaves out; a wrong name or a value off the chip refuses the
     * whole spec and leaves the struct alone. */
    fos_touch_pins_t touch;
    memset(&touch, -1, sizeof(touch));
    CHECK(fos_config_parse_touch_pins("sda=3,scl=2,int=21,rst=41,en=42", &touch) == ESP_OK, "touch spec");
    CHECK(touch.sda == 3 && touch.scl == 2 && touch.irq == 21 && touch.rst == 41 && touch.en == 42,
          "touch %d/%d/%d/%d/%d", touch.sda, touch.scl, touch.irq, touch.rst, touch.en);
    CHECK(fos_config_parse_touch_pins("en=-1", &touch) == ESP_OK && touch.en == -1 && touch.sda == 3, "subset");
    CHECK(fos_config_parse_touch_pins("sda=3,scl=2,irq=21", &touch) == ESP_ERR_INVALID_ARG, "irq is not a key");
    CHECK(fos_config_parse_touch_pins("sda=62", &touch) == ESP_ERR_INVALID_ARG && touch.sda == 3, "off the chip");
    CHECK(fos_config_parse_touch_pins("sda", &touch) == ESP_ERR_INVALID_ARG, "no value");
    char out[FOS_STR_LEN];
    fos_config_format_touch_pins(&touch, out, sizeof(out));
    CHECK(strcmp(out, "sda=3,scl=2,int=21,rst=41,en=-1") == 0, "formatted \"%s\"", out);
    fos_touch_pins_t again;
    memset(&again, -1, sizeof(again));
    CHECK(fos_config_parse_touch_pins(out, &again) == ESP_OK && memcmp(&again, &touch, sizeof(again)) == 0,
          "round trip");
    /* "" is a no-op: the board default when NVS has nothing. */
    CHECK(fos_config_parse_touch_pins("", &touch) == ESP_OK && touch.sda == 3, "empty spec keeps the pins");

    /* The PhotoPainter's codec. */
    fos_codec_pins_t codec;
    memset(&codec, -1, sizeof(codec));
    CHECK(fos_config_parse_codec_pins("mclk=14,bclk=15,ws=16,din=18,dout=17,pa=7", &codec) == ESP_OK, "codec spec");
    CHECK(codec.mclk == 14 && codec.bclk == 15 && codec.ws == 16 && codec.din == 18 && codec.dout == 17 &&
              codec.pa == 7,
          "codec %d/%d/%d/%d/%d/%d", codec.mclk, codec.bclk, codec.ws, codec.din, codec.dout, codec.pa);
    fos_config_format_codec_pins(&codec, out, sizeof(out));
    CHECK(strcmp(out, "mclk=14,bclk=15,ws=16,din=18,dout=17,pa=7") == 0, "formatted \"%s\"", out);
    CHECK(fos_config_parse_codec_pins("sck=14", &codec) == ESP_ERR_INVALID_ARG && codec.mclk == 14, "sck is not a key");
    char small[12];
    fos_config_format_codec_pins(&codec, small, sizeof(small));
    CHECK(strlen(small) < sizeof(small), "bounded");
}

int main(void)
{
    test_parse_pins_full_and_subset();
    test_parse_pins_refusals();
    test_parse_assets_sd_pins();
    test_parse_i2c_buses();
    test_parse_touch_and_codec_pins();
    test_led_type_names();
    test_cpu_mode();
    test_epaper_waveform();
    test_normalize_rotate();
    test_click_sounds();
    test_normalize_scaling_mode();
    test_normalize_render_scale();
    test_parse_gpio_buttons();
    test_parse_gpio_buttons_refusals_leave_config_untouched();
    test_pin_bound_is_the_chips();
    test_format_gpio_buttons_is_bounded();

    printf("%d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
