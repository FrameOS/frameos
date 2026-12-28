/*
 * Host tests for the settings table (fos_settings_table.c over the generated
 * fos_settings_store_gen.h): the defaults, the console's `set`, both planes'
 * pushes, the reserved-pin check, the log line of what changed and the cloud
 * hello's report. No IDF: esp_err.h comes from main/tests/host_shim/, cJSON
 * is ESP-IDF's copy, and the chip's reserved pins are defined below.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain -Imain/tests/host_shim \
 *      -Icomponents/frameos_display/include -I"$IDF_PATH/components/json/cJSON" \
 *      "$IDF_PATH/components/json/cJSON/cJSON.c" main/fos_settings_table.c \
 *      main/fos_config_parse.c main/tests/test_fos_settings_table.c \
 *      -o /tmp/test_fos_settings_table && /tmp/test_fos_settings_table
 *
 * (.github/workflows/e2e-docker.yml and backend/app/tasks/tests/
 * test_esp32_settings_table.py run exactly that.)
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_epaper_waveforms_gen.h"
#include "fos_settings_table.h"
#include "usb_disk_panel.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __FILE__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

/* An S3's flash pads, and nothing past GPIO48. */
const char *fos_config_gpio_pin_reserved(int pin)
{
    if (pin < 0 || pin > 48) return "not a GPIO on this chip";
    if (pin >= 26 && pin <= 32) return "SPI flash / PSRAM pad";
    return NULL;
}

static fos_config_t *fresh(void)
{
    fos_config_t *config = calloc(1, sizeof(*config));
    fos_settings_defaults(config);
    return config;
}

static const char *set(fos_config_t *config, const char *key, const char *text)
{
    static char why[96];
    const fos_setting_t *row = fos_setting_find(FOS_SN_CONSOLE, key);
    if (!row) return "no such row";
    return fos_setting_set_text(row, config, text, why, sizeof(why));
}

static unsigned apply(fos_config_t *config, const char *json, fos_setting_name_t which, const char **refused)
{
    cJSON *obj = cJSON_Parse(json);
    if (!obj) {
        printf("bad test JSON %s\n", json);
        exit(2);
    }
    *refused = NULL;
    unsigned out = fos_settings_apply_json(obj, config, which, refused);
    cJSON_Delete(obj);
    return out;
}

static void test_table(void)
{
    CHECK(k_fos_settings_count > 60, "rows: %zu", k_fos_settings_count);
    for (size_t i = 0; i < k_fos_settings_count; i++) {
        const fos_setting_t *row = &k_fos_settings[i];
        CHECK(row->offset + row->size <= sizeof(fos_config_t), "row %zu outside the config", i);
        CHECK(strlen(fos_setting_name(row, FOS_SN_NVS)) <= 15, "row %zu: NVS key too long", i);
        if (row->type == FOS_ST_ENUM) CHECK(row->enum_names != NULL && row->min == 0, "enum row %zu", i);
        if (row->type == FOS_ST_BOOL) CHECK(row->size == sizeof(bool), "bool row %zu", i);
        if (row->type == FOS_ST_MILLI) CHECK(row->size == sizeof(float), "milli row %zu", i);
        if (row->type == FOS_ST_I8 || row->type == FOS_ST_U8) CHECK(row->size == 1, "byte row %zu", i);
        if (row->type == FOS_ST_U16) CHECK(row->size == 2, "u16 row %zu", i);
        if (row->type == FOS_ST_U32) CHECK(row->size == 4, "u32 row %zu", i);
        /* A name a row has twice is written once and pointed at: every name
         * read is a name or none, never the byte that points. */
        for (int which = FOS_SN_CONSOLE; which <= FOS_SN_DESCRIBE; which++) {
            const char *name = fos_setting_name(row, (fos_setting_name_t)which);
            CHECK(name[0] == '\0' || (name[0] >= 'a' && name[0] <= 'z'), "row %zu name %d: %s", i, which, name);
        }
        for (size_t j = 0; j < i; j++) {
            const char *a = fos_setting_name(row, FOS_SN_NVS);
            CHECK(!a[0] || strcmp(a, fos_setting_name(&k_fos_settings[j], FOS_SN_NVS)) != 0, "NVS key %s twice", a);
            CHECK(row->offset != k_fos_settings[j].offset, "rows %zu and %zu are one field", j, i);
        }
    }
    const fos_setting_t *row = fos_setting_find(FOS_SN_SETTING, "awake_after_input_seconds");
    CHECK(row && strcmp(fos_setting_name(row, FOS_SN_FRAME), "awakeAfterInputSeconds") == 0, "frame name");
    CHECK(row && strcmp(fos_setting_name(row, FOS_SN_CONSOLE), "awake_input") == 0, "console name");
    CHECK(row && strcmp(fos_setting_name(row, FOS_SN_NVS), "awake_input") == 0, "nvs name");
    CHECK(row && strcmp(fos_setting_name(row, FOS_SN_DESCRIBE), "awake_after_input_seconds") == 0, "log name");
    row = fos_setting_find(FOS_SN_FRAME, "name");
    CHECK(row && strcmp(fos_setting_name(row, FOS_SN_NVS), "hostname") == 0 &&
              strcmp(fos_setting_name(row, FOS_SN_SETTING), "name") == 0 &&
              strcmp(fos_setting_name(row, FOS_SN_DESCRIBE), "name") == 0 && !fos_setting_name(row, FOS_SN_CONSOLE)[0],
          "a name found by its second and third copies");
    row = fos_setting_find(FOS_SN_SETTING, "awake_after_input_seconds");
    CHECK(row && row->min == 0 && row->max == 3600, "the contract's range");
    row = fos_setting_find(FOS_SN_SETTING, "battery_pin");
    CHECK(row && (row->flags & FOS_SF_RESTART) && row->max == FOS_GPIO_PIN_MAX, "battery_pin restarts, any GPIO");
    CHECK(fos_setting_find(FOS_SN_FRAME, "debug") == NULL, "no backend debug");
    CHECK(fos_setting_find(FOS_SN_CONSOLE, "") == NULL, "no empty name");
    /* The firmware's names for its enums are the contract's. */
    for (uint8_t mode = 0; mode <= FOS_CPU_PERFORMANCE; mode++) {
        CHECK(strcmp(fos_setting_find(FOS_SN_SETTING, "cpu_mode")->enum_names[mode], fos_config_cpu_mode_name(mode)) == 0,
              "cpu_mode %u", mode);
    }
    for (uint8_t type = 0; type <= FOS_LED_WS2812; type++) {
        CHECK(strcmp(fos_setting_find(FOS_SN_SETTING, "led_type")->enum_names[type], fos_config_led_type_name(type)) == 0,
              "led_type %u", type);
    }
    for (uint8_t mode = 0; mode <= FOS_CLICK_SOUNDS_LAST; mode++) {
        CHECK(strcmp(fos_setting_find(FOS_SN_SETTING, "click_sounds")->enum_names[mode],
                     fos_config_click_sounds_name(mode)) == 0,
              "click_sounds %u", mode);
    }
}

static void test_defaults(void)
{
    fos_config_t *c = fresh();
    CHECK(c->brightness == 100 && c->dim_brightness == 10 && c->frontlight == 0 && c->frontlight_warmth == 50,
          "light defaults");
    CHECK(c->voice_chat && c->touch_beep && c->frame_settings_on_screen && c->sleep_mark,
          "on by default");
    CHECK(!c->auto_rotate && !c->bluetooth && !c->settings_unlock && !c->debug_logging, "off by default");
    CHECK(c->click_sounds == FOS_CLICK_SOUNDS_NORMAL && c->cpu_mode == FOS_CPU_AUTO && c->led_type == FOS_LED_GPIO,
          "enum defaults");
    CHECK(fabsf(c->battery_divider - 2.0f) < 1e-6f, "divider %f", (double)c->battery_divider);
    CHECK(c->led_pin == -1 && c->mic_pins.clk == -1 && c->mic_pins.data == -1 && c->mic_pins.pwr == -1,
          "no LED or microphone");
    CHECK(c->assets_sd.pwr == -1 && c->assets_sd.det == -1, "no SD power or detect");
    CHECK(strcmp(c->usb_file, FOS_USB_VOLUME_FILE_DEFAULT) == 0 && c->usb_replug_ms == FOS_USB_DISK_REPLUG_MS,
          "usb defaults");
    CHECK(c->tls_port == 8443 && c->usb_width == 0 && c->dim_after_sec == 0, "tls port, usb size");
    free(c);
}

static void test_console(void)
{
    fos_config_t *c = fresh();
    const char *why;
    CHECK(set(c, "brightness", "2") == NULL && c->brightness == 5, "clamped up: %u", c->brightness);
    CHECK(set(c, "brightness", "200") == NULL && c->brightness == 100, "clamped down");
    CHECK(set(c, "brightness", "abc") != NULL && c->brightness == 100, "a number or nothing");
    CHECK(set(c, "wake_check", "30") == NULL && c->wake_check_sec == 60, "floored: %u", (unsigned)c->wake_check_sec);
    CHECK(set(c, "wake_check", "0") == NULL && c->wake_check_sec == 0, "0 stays");
    CHECK(set(c, "wake_check", "100000") == NULL && c->wake_check_sec == 86400, "capped");
    /* Nobody chose a waveform: apart from stock, and told as stock until the
     * panel is known (EPD_WaveformDefaultForPanel). Stock chosen is stock. */
    CHECK(c->epaper_waveform == EPD_WAVEFORM_UNSET, "waveform unset: %u", c->epaper_waveform);
    {
        cJSON *told = cJSON_CreateObject();
        fos_settings_report(told, c);
        CHECK(strcmp(cJSON_GetObjectItem(told, "epaperWaveform")->valuestring, "stock") == 0, "unset told as stock");
        cJSON_Delete(told);
    }
    CHECK(set(c, "epaper_waveform", "stock") == NULL && c->epaper_waveform == EPD_WAVEFORM_STOCK, "stock chosen");
    /* An experimental waveform's options (docs/epaper-waveforms.md): text as
     * typed, the driver's to read; "" its own values again. */
    CHECK(set(c, "epaper_waveform_options", "stock_every=100 stock_quiet_ms=1000") == NULL &&
              strcmp(c->epaper_waveform_options, "stock_every=100 stock_quiet_ms=1000") == 0,
          "waveform options: %s", c->epaper_waveform_options);
    {
        char longer[160];
        memset(longer, 'x', sizeof(longer) - 1);
        longer[sizeof(longer) - 1] = '\0';
        CHECK(set(c, "epaper_waveform_options", longer) != NULL && c->epaper_waveform_options[0] == 's',
              "over the contract's 128 refused");
        longer[128] = '\0';
        CHECK(set(c, "epaper_waveform_options", longer) == NULL && strlen(c->epaper_waveform_options) == 128,
              "128 held");
    }
    CHECK(set(c, "epaper_waveform_options", "") == NULL && c->epaper_waveform_options[0] == '\0', "cleared");
    CHECK(set(c, "awake_input", "9999") == NULL && c->awake_after_input_sec == 3600, "awake capped");
    why = set(c, "buzzer_tone_hz", "50");
    CHECK(why && strcmp(why, "want 100 to 10000") == 0 && c->buzzer_tone_hz != 50, "tone refused: %s", why);
    CHECK(set(c, "buzzer_tone_hz", "4000") == NULL && c->buzzer_tone_hz == 4000, "tone");
    CHECK(set(c, "max_http_response_bytes", "512") != NULL, "below 1 KB");
    CHECK(set(c, "max_http_response_bytes", "2048") == NULL && c->max_http_response_bytes == 2048, "max_http");
    why = set(c, "battery_pin", "30");
    CHECK(why && strstr(why, "GPIO 30") && c->battery_pin != 30, "reserved: %s", why);
    CHECK(set(c, "battery_pin", "-5") == NULL && c->battery_pin == -1, "below -1 is none");
    CHECK(set(c, "led_pin", "6") == NULL && c->led_pin == 6, "led pin");
    CHECK(set(c, "led_pin", "99") != NULL && c->led_pin == 6, "not a GPIO");
    CHECK(set(c, "cpu_mode", "PERFORMANCE") == NULL && c->cpu_mode == FOS_CPU_PERFORMANCE, "any case");
    why = set(c, "cpu_mode", "turbo");
    CHECK(why && strcmp(why, "one of auto, battery, performance") == 0, "names listed: %s", why);
    CHECK(set(c, "click_sounds", "0") == NULL && c->click_sounds == FOS_CLICK_SOUNDS_SILENT, "by index");
    CHECK(set(c, "click_sounds", "normal") == NULL && c->click_sounds == FOS_CLICK_SOUNDS_NORMAL, "by name");
    CHECK(set(c, "usb_inks", "spectra6") == NULL && c->usb_inks == FOS_USB_INKS_SPECTRA6, "inks");
    CHECK(set(c, "battery_divider", "3.5") == NULL && fabsf(c->battery_divider - 3.5f) < 1e-6f, "divider");
    CHECK(set(c, "battery_divider", "40") != NULL, "divider range");
    CHECK(set(c, "wifi_ssid", "home") == NULL && strcmp(c->wifi_ssid, "home") == 0, "ssid");
    CHECK(set(c, "wifi_ssid", "-") == NULL && c->wifi_ssid[0] == '\0', "dash forgets");
    CHECK(set(c, "wifi_pass", "-") == NULL && strcmp(c->wifi_pass, "-") == 0, "dash is a password");
    char long_text[200];
    memset(long_text, 'x', sizeof(long_text) - 1);
    long_text[sizeof(long_text) - 1] = '\0';
    CHECK(set(c, "api_key", long_text) != NULL, "too long refused, not cut");
    CHECK(set(c, "debug", "1") == NULL && c->debug_logging, "debug 1");
    CHECK(set(c, "debug", "0") == NULL && !c->debug_logging, "debug 0");
    CHECK(set(c, "debug", "true") == NULL && c->debug_logging, "debug true");
    CHECK(set(c, "tls_port", "0") != NULL && set(c, "tls_port", "443") == NULL && c->tls_port == 443, "port");
    CHECK(set(c, "frontlight_warmth", "150") == NULL && c->frontlight_warmth == 100, "warmth");
    CHECK(set(c, "frame_id", "12") == NULL && c->frame_id == 12, "frame id");
    CHECK(set(c, "assets_sd", "1") == NULL && c->assets_sd.enabled, "nested field");
    CHECK(set(c, "assets_sd_freq", "20000") == NULL && c->assets_sd.max_freq_khz == 20000, "nested u32");
    free(c);
}

static void test_backend_poll(void)
{
    fos_config_t *c = fresh();
    const char *refused;
    CHECK(apply(c, "{\"brightness\": 3}", FOS_SN_FRAME, &refused) == 0 && c->brightness == 100, "out of range left");
    CHECK(refused && strcmp(refused, "brightness") == 0, "named");
    CHECK(apply(c, "{\"brightness\": 50}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED && c->brightness == 50, "set");
    CHECK(apply(c, "{\"brightness\": 50}", FOS_SN_FRAME, &refused) == 0, "the same again changes nothing");
    CHECK(apply(c, "{\"batteryPin\": 30}", FOS_SN_FRAME, &refused) == 0 && c->battery_pin == -1, "reserved left");
    CHECK(apply(c, "{\"batteryPin\": 4}", FOS_SN_FRAME, &refused) == (FOS_APPLY_CHANGED | FOS_APPLY_RESTART) &&
              c->battery_pin == 4,
          "battery restarts");
    CHECK(apply(c, "{\"buzzerPin\": 45}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED, "buzzer live");
    CHECK(apply(c, "{\"clickSounds\": \"silent\"}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED &&
              c->click_sounds == FOS_CLICK_SOUNDS_SILENT,
          "silent");
    CHECK(apply(c, "{\"clickSounds\": \"chirpy\"}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED &&
              c->click_sounds == FOS_CLICK_SOUNDS_NORMAL,
          "a newer mode is normal");
    CHECK(apply(c, "{\"cpuMode\": \"turbo\"}", FOS_SN_FRAME, &refused) == 0 && c->cpu_mode == FOS_CPU_AUTO,
          "unknown cpu mode left");
    CHECK(apply(c, "{\"cpuMode\": \"battery\"}", FOS_SN_FRAME, &refused) == (FOS_APPLY_CHANGED | FOS_APPLY_RESTART),
          "cpu restarts");
    CHECK(apply(c, "{\"epaperWaveformOptions\": \"stock_every=100\"}", FOS_SN_FRAME, &refused) ==
              (FOS_APPLY_CHANGED | FOS_APPLY_RESTART) &&
              strcmp(c->epaper_waveform_options, "stock_every=100") == 0,
          "waveform options restart");
    CHECK(apply(c, "{\"epaperWaveformOptions\": \"stock_every=100\"}", FOS_SN_FRAME, &refused) == 0, "the same again");
    CHECK(apply(c, "{\"epaperWaveformOptions\": \"\"}", FOS_SN_FRAME, &refused) ==
              (FOS_APPLY_CHANGED | FOS_APPLY_RESTART) &&
              c->epaper_waveform_options[0] == '\0',
          "and its own values again");
    CHECK(apply(c, "{\"name\": \"\"}", FOS_SN_FRAME, &refused) == 0, "an empty name left");
    CHECK(apply(c, "{\"name\": \"kitchen\"}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED &&
              strcmp(c->hostname, "kitchen") == 0,
          "name");
    CHECK(apply(c, "{\"wakeCheckSeconds\": 10}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED &&
              c->wake_check_sec == 60,
          "floored");
    CHECK(apply(c, "{\"autoRotate\": true}", FOS_SN_FRAME, &refused) ==
              (FOS_APPLY_CHANGED | FOS_APPLY_AUTO_ROTATE_ON),
          "auto-rotate on");
    CHECK(apply(c, "{\"autoRotate\": false}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED, "off");
    CHECK(apply(c, "{\"sleepMark\": false}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED && !c->sleep_mark,
          "a backend's sleep mark off, live");
    CHECK(apply(c, "{\"sleep_mark\": true}", FOS_SN_SETTING, &refused) == FOS_APPLY_CHANGED && c->sleep_mark,
          "the cloud's on again");
    CHECK(apply(c, "{\"partialRefresh\": \"off\"}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED &&
              c->partial_refresh == 4,
          "a backend's partial refresh off, live");
    CHECK(apply(c, "{\"partial_refresh\": \"type3\"}", FOS_SN_SETTING, &refused) == FOS_APPLY_CHANGED &&
              c->partial_refresh == 3,
          "the cloud's partial refresh of another type");
    CHECK(apply(c, "{\"partial_refresh\": \"auto\"}", FOS_SN_SETTING, &refused) == FOS_APPLY_CHANGED &&
              c->partial_refresh == 0,
          "and auto again");
    CHECK(apply(c, "{\"usbReplugMs\": 100, \"usbInks\": \"spectra6\"}", FOS_SN_FRAME, &refused) ==
              (FOS_APPLY_CHANGED | FOS_APPLY_USB_DISK),
          "usb");
    CHECK(apply(c, "{\"debug\": true, \"deep_sleep\": true}", FOS_SN_FRAME, &refused) == 0, "not backend keys");
    CHECK(apply(c, "{\"deepSleep\": 1}", FOS_SN_FRAME, &refused) == 0 && !c->deep_sleep, "a bool is a bool");
    CHECK(apply(c, "{\"deepSleep\": true, \"wakeSchedule\": true}", FOS_SN_FRAME, &refused) == FOS_APPLY_CHANGED &&
              c->deep_sleep && c->wake_schedule,
          "two at once");
    CHECK(apply(c, "{\"batteryDivider\": 1.73}", FOS_SN_FRAME, &refused) == (FOS_APPLY_CHANGED | FOS_APPLY_RESTART) &&
              c->battery_divider == 1.73f,
          "divider as sent");
    CHECK(apply(c, "{\"maxHttpResponseBytes\": 100}", FOS_SN_FRAME, &refused) == 0, "max_http floor");
    free(c);
}

static void test_cloud(void)
{
    fos_config_t *c = fresh();
    const char *refused;
    char json[400];
    char name[200];
    memset(name, 'n', sizeof(name) - 1);
    name[sizeof(name) - 1] = '\0';
    snprintf(json, sizeof(json), "{\"deep_sleep\": true, \"name\": \"%s\"}", name);
    CHECK(apply(c, json, FOS_SN_SETTING, &refused) & FOS_APPLY_REFUSED, "a name the buffer cannot hold");
    CHECK(refused && strcmp(refused, "name") == 0, "named: %s", refused ? refused : "(null)");
    CHECK(apply(c, "{\"battery_divider\": 1.5, \"max_http_response_bytes\": 4096}", FOS_SN_SETTING, &refused) ==
              (FOS_APPLY_CHANGED | FOS_APPLY_RESTART),
          "restart");
    CHECK(apply(c, "{\"dim_after_seconds\": 30, \"debug\": true}", FOS_SN_SETTING, &refused) == FOS_APPLY_CHANGED &&
              c->dim_after_sec == 30 && c->debug_logging,
          "live");
    CHECK(apply(c, "{\"wakeCheckSeconds\": 600}", FOS_SN_SETTING, &refused) == 0, "camel is the backend's");
    CHECK(apply(c, "{\"epaper_waveform_options\": \"pulse_white=8 pulse_frames=6\"}", FOS_SN_SETTING, &refused) ==
              (FOS_APPLY_CHANGED | FOS_APPLY_RESTART) &&
              strcmp(c->epaper_waveform_options, "pulse_white=8 pulse_frames=6") == 0,
          "the cloud's waveform options restart");
    CHECK(apply(c, "{\"render_mode\": \"remote\", \"rotate\": 90}", FOS_SN_SETTING, &refused) == 0 &&
              c->render_mode == FOS_RENDER_LOCAL && c->rotate == 0,
          "by hand, not here");

    cJSON *obj = cJSON_Parse("{\"led_pin\": 30, \"buzzer_pin\": 45}");
    const char *key = NULL, *why = NULL;
    CHECK(fos_settings_reserved_pin(obj, c, FOS_SN_SETTING, &key, &why) == 30 && strcmp(key, "led_pin") == 0,
          "reserved pin found");
    cJSON_Delete(obj);
    c->led_pin = 30; /* held already: its own driver's */
    obj = cJSON_Parse("{\"led_pin\": 30, \"mic_clk_pin\": -1}");
    CHECK(fos_settings_reserved_pin(obj, c, FOS_SN_SETTING, &key, &why) == -1, "held is no conflict");
    cJSON_Delete(obj);
    free(c);
}

static void test_describe_and_report(void)
{
    fos_config_t *before = fresh();
    fos_config_t *after = fresh();
    after->deep_sleep = true;
    after->battery_divider = 1.73f;
    after->cpu_mode = FOS_CPU_PERFORMANCE;
    after->led_pin = -1;
    after->mic_pins.clk = 42;
    after->wake_check_sec = 900;
    snprintf(after->hostname, sizeof(after->hostname), "hall");
    snprintf(after->epaper_waveform_options, sizeof(after->epaper_waveform_options), "stock_every=100");
    after->frontlight = 50; /* not described */
    char out[320] = "";
    fos_settings_describe_rows(before, after, out, sizeof(out));
    CHECK(strcmp(out, "name=hall,deep_sleep=true,wake_check_seconds=900,battery_divider=1.73,mic_clk_pin=42,"
                      "cpu_mode=performance,epaper_waveform_options=stock_every=100") == 0,
          "described: %s", out);
    out[0] = '\0';
    fos_settings_describe_rows(before, before, out, sizeof(out));
    CHECK(out[0] == '\0', "nothing changed: %s", out);

    cJSON *hw = cJSON_CreateObject();
    fos_settings_report(hw, after);
    CHECK(cJSON_IsFalse(cJSON_GetObjectItem(hw, "autoRotate")), "autoRotate");
    CHECK(cJSON_GetObjectItem(hw, "micClkPin")->valuedouble == 42, "micClkPin");
    CHECK(cJSON_GetObjectItem(hw, "ledPin")->valuedouble == -1, "ledPin");
    CHECK(strcmp(cJSON_GetObjectItem(hw, "cpuMode")->valuestring, "performance") == 0, "cpuMode");
    CHECK(strcmp(cJSON_GetObjectItem(hw, "epaperWaveformOptions")->valuestring, "stock_every=100") == 0,
          "epaperWaveformOptions");
    CHECK(strcmp(cJSON_GetObjectItem(hw, "clickSounds")->valuestring, "normal") == 0, "clickSounds");
    CHECK(strcmp(cJSON_GetObjectItem(hw, "ledType")->valuestring, "gpio") == 0, "ledType");
    CHECK(cJSON_GetObjectItem(hw, "brightness")->valuedouble == 100, "brightness");
    CHECK(cJSON_GetObjectItem(hw, "buzzerToneHz") && cJSON_GetObjectItem(hw, "awakeAfterInputSeconds"), "numbers");
    CHECK(cJSON_IsTrue(cJSON_GetObjectItem(hw, "voiceChat")) && cJSON_IsTrue(cJSON_GetObjectItem(hw, "touchBeep")),
          "bools");
    CHECK(cJSON_GetObjectItem(hw, "debug") == NULL && cJSON_GetObjectItem(hw, "deepSleep") == NULL, "only report rows");
    cJSON_Delete(hw);
    free(before);
    free(after);
}

int main(void)
{
    test_table();
    test_defaults();
    test_console();
    test_backend_poll();
    test_cloud();
    test_describe_and_report();
    printf("%d checks, %d failures\n", g_checks, g_failures);
    return g_failures ? 1 : 0;
}
