/*
 * Host tests for the board-identity strings and the framebuffer reservation
 * policy. No IDF, no CMake, no mocks — both files keep their decisions as
 * plain C so a laptop compiler can argue with them.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain \
 *      main/fos_board.c main/fos_framebuffer.c main/tests/test_fos_board.c \
 *      -o /tmp/test_fos_board && /tmp/test_fos_board
 *
 * (backend/app/tasks/tests/test_esp32_board.py does exactly that in CI.)
 *
 * Both halves come from one bug report: an XTEINK X4 — an ESP32-C3 thin
 * client — logged `"board":{"target":"esp32-s3"}` and then died with "out of
 * memory for 96000 byte framebuffer". The target was a hardcoded literal, so
 * the log sent its reader looking for a broken S3; the OOM was a C3 asking
 * its fragmented internal heap for 96000 contiguous bytes. The assertions
 * below are what stops either from coming back quietly.
 */
#include <stdio.h>
#include <string.h>

#include "fos_board.h"
#include "fos_framebuffer.h"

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

static void expect_target(const char *idf, const char *want)
{
    const char *got = fos_board_target_name(idf);
    CHECK(strcmp(got, want) == 0, "target(%s) = %s, want %s", idf, got, want);
}

/* A preset's map, in a buffer that stays put for the length of the test. */
static const char *event_map(const char *preset)
{
    static char maps[16][1024];
    static int next = 0;
    char *out = maps[next++ % 16];
    fos_board_event_map(preset, out, sizeof(maps[0]));
    return out;
}

static void test_target_names(void)
{
    /* The two chips FrameOS actually ships: the whole point of the change is
     * that these are no longer the same string. */
    expect_target("esp32c3", "esp32-c3");
    expect_target("esp32s3", "esp32-s3");
    CHECK(strcmp(fos_board_target_name("esp32c3"),
                 fos_board_target_name("esp32s3")) != 0,
          "a C3 and an S3 must not report the same target");

    /* Dashed to match the backend's `platform` keys and the hardware presets,
     * which is what makes a status line comparable to a build config. */
    expect_target("esp32", "esp32");
    expect_target("esp32s2", "esp32-s2");
    expect_target("esp32c2", "esp32-c2");
    expect_target("esp32c5", "esp32-c5");
    expect_target("esp32c6", "esp32-c6");
    expect_target("esp32c61", "esp32-c61");
    expect_target("esp32h2", "esp32-h2");
    expect_target("esp32p4", "esp32-p4");
    expect_target("esp32s31", "esp32-s31");

    /* An unmapped chip stays readable rather than becoming a wrong guess. */
    expect_target("esp32c99", "esp32c99");
    expect_target("", "unknown");
    expect_target(NULL, "unknown");
}

static void test_module_label(void)
{
    /* The preset key is the only field that names the physical board. */
    CHECK(strcmp(fos_board_module("xteink_x4"), "xteink_x4") == 0,
          "a baked-in preset must be reported verbatim");
    /* The generic published binary carries no preset; fall back to the chip
     * rather than to a board nobody flashed. */
    CHECK(strcmp(fos_board_module(""), fos_board_target()) == 0,
          "an empty preset must fall back to the chip");
    CHECK(fos_board_module(NULL) != NULL, "NULL preset must not return NULL");
}

/* The 4.26" 800x480 four-grey panel on the XTEINK X4 — the case that failed. */
#define PANEL_4IN26_BYTES 96000u
/* A C3 at the point in boot where the reservation is taken. */
#define C3_BOOT_FREE 280000u

static void test_reservation_policy(void)
{
    CHECK(fos_framebuffer_should_reserve(PANEL_4IN26_BYTES, 0, C3_BOOT_FREE),
          "a C3 with a whole heap must reserve the 4.26in panel buffer");

    /* PSRAM boards reserve too (out of PSRAM): the E1004's 960 KB packed
     * buffer lost to PSRAM fragmentation after a scene switch. The internal
     * heap floor does not apply to them. */
    CHECK(fos_framebuffer_should_reserve(PANEL_4IN26_BYTES, 8u * 1024 * 1024, C3_BOOT_FREE),
          "a PSRAM board must reserve its panel buffer");
    CHECK(fos_framebuffer_should_reserve(960000, 8u * 1024 * 1024, 1024),
          "a PSRAM board reserves regardless of internal heap");

    /* Reserving must never cost the frame its network stack: a frame that
     * renders but cannot fetch is not better than one that retries. */
    CHECK(!fos_framebuffer_should_reserve(PANEL_4IN26_BYTES, 0,
                                          PANEL_4IN26_BYTES + FOS_FRAMEBUFFER_MIN_HEAP_AFTER_RESERVE - 1),
          "must not reserve when too little heap would survive it");
    CHECK(fos_framebuffer_should_reserve(PANEL_4IN26_BYTES, 0,
                                         PANEL_4IN26_BYTES + FOS_FRAMEBUFFER_MIN_HEAP_AFTER_RESERVE),
          "must reserve at exactly the floor");

    /* Free heap smaller than the buffer: no underflow, just no. */
    CHECK(!fos_framebuffer_should_reserve(PANEL_4IN26_BYTES, 0, 1024),
          "must not reserve more than the heap holds");
    CHECK(!fos_framebuffer_should_reserve(0, 0, C3_BOOT_FREE),
          "a headless board has no panel buffer to reserve");
}

static void test_event_maps(void)
{
    /* docs/buttons.md: the maps come from one function of each board's keys,
     * glass and microphone (backend/app/utils/button_standard.py), written
     * into fos_board_keys_gen.h. No double or triple press anywhere. */
    static const char *const presets[] = {
        "seeed_reterminal_e1001", "seeed_reterminal_e1003", "seeed_reterminal_e1004", "seeed_reterminal_sticky",
        "seeed_sensecap_indicator_d1", "sunton_esp32_8048s070", "guition_esp32_4848s040",
        "waveshare_esp32_s3_touch_amoled_1_75", "elecrow_crowpanel_watch_2in01", "elecrow_crowpanel_rotary_1in46",
        "elecrow_crowpanel_5in79", "waveshare_esp32_s3_photopainter", "trmnl_og", "seeed_xiao_ee04",
        "waveshare_esp32_s3_rlcd_4_2", "waveshare_esp32_s3_touch_amoled_2_06",
    };
    for (size_t i = 0; i < sizeof(presets) / sizeof(presets[0]); i++) {
        const char *map = event_map(presets[i]);
        CHECK(map[0] == '[' && map[strlen(map) - 1] == ']' && strlen(map) < 1024, "%s: a JSON list that fits",
              presets[i]);
        CHECK(strstr(map, "doublePress") == NULL && strstr(map, "triplePress") == NULL, "%s: no double press",
              presets[i]);
        CHECK(strstr(map, "\"pin\"") == NULL, "%s: rules name labels or roles, never pins", presets[i]);
    }
    /* The reTerminal E-series: the arrows held walk the scene list by role
     * (they turn with the frame), REFRESH held talks where there is a
     * microphone and is the scene list on the E1004, and with no Back key
     * two keys held together are Back, held the scene list. */
    const char *e1001 = event_map("seeed_reterminal_e1001");
    const char *e1004 = event_map("seeed_reterminal_e1004");
    CHECK(strcmp(e1001, event_map("seeed_reterminal_e1002")) == 0, "e1001 = e1002 event map");
    CHECK(strstr(e1001, "\"role\":\"prev\",\"action\":\"longPress\"},\"emit\":\"setCurrentScene\",\"as\":{\"direction\":\"prev\"}") != NULL,
          "prev held is the previous scene");
    CHECK(strstr(e1001, "\"role\":\"next\",\"action\":\"longPress\"},\"emit\":\"setCurrentScene\",\"as\":{\"direction\":\"next\"}") != NULL,
          "next held is the next scene");
    CHECK(strstr(e1001, "\"label\":\"REFRESH\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "REFRESH held talks on the e1001");
    CHECK(strstr(e1004, "voiceChat") == NULL, "the e1004 has no voice key");
    CHECK(strstr(e1004, "\"label\":\"REFRESH\",\"action\":\"longPress\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "REFRESH held is the scene list on the e1004");
    CHECK(strstr(e1001, "\"role\":\"back\",\"action\":\"press\"},\"emit\":\"back\"") != NULL,
          "two keys held together are Back");
    CHECK(strstr(e1001, "\"role\":\"back\",\"action\":\"longPress\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "held, the scene list");
    /* The E1003 has the E1001's keys and microphone, and a touch screen. */
    const char *e1003 = event_map("seeed_reterminal_e1003");
    CHECK(strncmp(e1003, e1001, strlen(e1001) - 1) == 0, "e1003 starts with the e1001 map");
    CHECK(strstr(e1003, "\"edge\":\"right\"},\"emit\":\"forward\"") != NULL, "e1003 right edge is forward");
    CHECK(strstr(e1003, "\"edge\":\"left\"},\"emit\":\"back\"") != NULL, "e1003 left edge is back");
    CHECK(strstr(e1003, "\"edge\":\"bottom\"},\"emit\":\"sceneSwitcher\"") != NULL, "e1003 bottom edge");
    CHECK(strstr(e1003, "\"edge\":\"top\"},\"emit\":\"sceneSettings\",\"as\":{\"page\":\"frame\"}") != NULL,
          "e1003 top edge: the frame page");
    CHECK(strstr(e1001, "edgeSwipe") == NULL, "the e1001 has no glass");
    /* The Indicator's one key is its Screen key: pressed the screen, held
     * the scene list (no microphone). */
    const char *indicator = event_map("seeed_sensecap_indicator_d1");
    CHECK(strstr(indicator, "\"label\":\"BUTTON\",\"action\":\"press\"},\"emit\":\"toggleScreen\"") != NULL,
          "indicator press toggles the screen");
    CHECK(strstr(indicator, "\"label\":\"BUTTON\",\"action\":\"longPress\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "indicator held is the scene list");
    CHECK(strstr(indicator, "\"role\":\"back\"") == NULL, "one key: no two keys to hold together");
    const char *guition = event_map("guition_esp32_4848s040");
    CHECK(strstr(guition, "button") == NULL, "guition has no key");
    CHECK(strncmp(guition, "[{\"event\":\"edgeSwipe\"", 20) == 0, "guition map starts with a swipe");
    /* The Sticky: UP and DOWN held walk the scenes, the AI key held talks,
     * two keys together are Back, and the edges swipe. */
    const char *sticky = event_map("seeed_reterminal_sticky");
    CHECK(strstr(sticky, "\"label\":\"AI\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL, "AI held talks");
    CHECK(strstr(sticky, "\"role\":\"next\",\"action\":\"longPress\"") != NULL, "an arrow held walks");
    CHECK(strstr(sticky, "\"label\":\"AI\",\"action\":\"press\"") == NULL, "AI once is the scene's");
    CHECK(strstr(sticky, "\"edge\":\"top\"},\"emit\":\"sceneSettings\",\"as\":{\"page\":\"frame\"}") != NULL, "sticky top edge");
    /* The PhotoPainter: KEY1 is its Action key and talks, BOOT is next. */
    const char *photopainter = event_map("waveshare_esp32_s3_photopainter");
    CHECK(strstr(photopainter, "\"label\":\"KEY1\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "PhotoPainter KEY1 held talks");
    CHECK(strstr(photopainter, "\"role\":\"next\",\"action\":\"longPress\"") != NULL, "BOOT held walks");
    CHECK(strstr(event_map("waveshare_esp32_s3_epaper_13_3e6"),
                 "\"label\":\"BOOT\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "13.3E6 BOOT held talks");
    /* One key, no microphone: held, the scene list. */
    CHECK(strcmp(event_map("trmnl_og"),
                 "[{\"event\":\"button\",\"match\":{\"label\":\"BUTTON\",\"action\":\"longPress\"},"
                 "\"emit\":\"sceneSwitcher\",\"as\":{}}]") == 0,
          "trmnl: its key held is the scene list");
    /* No board at all, and a buffer too small for the map: none. */
    CHECK(strcmp(event_map(""), "") == 0, "no preset");
    CHECK(strcmp(event_map(NULL), "") == 0, "NULL preset");
    char small[64];
    fos_board_event_map("seeed_reterminal_e1001", small, sizeof(small));
    CHECK(small[0] == '\0', "a map cut short is no map");
}

static void test_key_roles(void)
{
    /* docs/buttons.md: a key's role is its board's, sent with every press. */
    char role[16];
    CHECK(fos_board_key_role("waveshare_esp32_s3_photopainter", "KEY1", role, sizeof(role)) &&
              strcmp(role, "primary") == 0,
          "the PhotoPainter's KEY1 is its Action key");
    CHECK(fos_board_key_role("waveshare_esp32_s3_photopainter", "boot", role, sizeof(role)) &&
              strcmp(role, "next") == 0,
          "and its BOOT next (labels match whatever their case)");
    CHECK(fos_board_key_role("sunton_esp32_8048s070", "BOOT", role, sizeof(role)) && strcmp(role, "screen") == 0,
          "an LCD's BOOT is its Screen key");
    CHECK(fos_board_key_role("seeed_reterminal_e1004", "LEFT", role, sizeof(role)) && strcmp(role, "left") == 0,
          "a reTerminal's LEFT points left");
    CHECK(fos_board_key_role("elecrow_crowpanel_watch_2in01", "HOME", role, sizeof(role)) && strcmp(role, "menu") == 0,
          "the watch's power key is Home");
    CHECK(!fos_board_key_role("seeed_reterminal_e1004", "ZORK", role, sizeof(role)) && role[0] == '\0',
          "a key the board does not list has none");
    CHECK(!fos_board_key_role(NULL, "BOOT", role, sizeof(role)), "no preset, no role");
}

static void test_buzzer_pins(void)
{
    /* Every reTerminal E-series model has the buzzer on GPIO45. */
    CHECK(fos_board_buzzer_pin("seeed_reterminal_e1001") == 45, "e1001 buzzer");
    CHECK(fos_board_buzzer_pin("seeed_reterminal_e1002") == 45, "e1002 buzzer");
    CHECK(fos_board_buzzer_pin("seeed_reterminal_e1003") == 45, "e1003 buzzer");
    CHECK(fos_board_buzzer_pin("seeed_reterminal_e1004") == 45, "e1004 buzzer");
    CHECK(fos_board_buzzer_tone_hz("seeed_reterminal_e1004") == 2000, "e1004 tone");
    /* The Sticky's 4 kHz electromagnetic buzzer, on GPIO48. */
    CHECK(fos_board_buzzer_pin("seeed_reterminal_sticky") == 48, "sticky buzzer");
    CHECK(fos_board_buzzer_tone_hz("seeed_reterminal_sticky") == 4000, "sticky tone");
    CHECK(fos_board_buzzer_plays("seeed_reterminal_sticky"), "the sticky's plays sounds");
    CHECK(!fos_board_buzzer_plays("seeed_reterminal_e1001"), "the e1001's was not listened to");
    CHECK(!fos_board_buzzer_plays(NULL), "no preset plays none");
    /* The Elecrow CrowPanel drives its EPD chip-select on GPIO45 and BUSY on
     * GPIO48: a board without a buzzer must never get one, or a press would
     * toggle a panel line. */
    CHECK(fos_board_buzzer_pin("elecrow_crowpanel_5in79") == -1, "crowpanel has no buzzer");
    CHECK(fos_board_buzzer_tone_hz("elecrow_crowpanel_5in79") == 0, "crowpanel has no tone");
    CHECK(fos_board_buzzer_pin("") == -1, "no preset, no buzzer");
}

static void test_mic_pins(void)
{
    /* The E1001/E1002 carry the MSM261 PDM microphone on 42/41, powered
     * through GPIO38 (docs/voice-chat.md). */
    int clk = 0, data = 0, pwr = 0;
    CHECK(fos_board_mic_pins("seeed_reterminal_e1001", &clk, &data, &pwr), "e1001 has a microphone");
    CHECK(clk == 42 && data == 41 && pwr == 38, "e1001 mic pins %d/%d/%d", clk, data, pwr);
    CHECK(fos_board_mic_pins("seeed_reterminal_e1002", &clk, &data, &pwr), "e1002 has a microphone");
    CHECK(clk == 42 && data == 41 && pwr == 38, "e1002 mic pins %d/%d/%d", clk, data, pwr);
    CHECK(fos_board_mic_pins("seeed_reterminal_e1003", &clk, &data, &pwr), "e1003 has a microphone");
    CHECK(clk == 42 && data == 41 && pwr == 38, "e1003 mic pins %d/%d/%d", clk, data, pwr);
    /* The E1004 has none: its schematic has no microphone, GPIO41/42 are its
     * J2 UART and GPIO38 its panel reset. Driving a PDM clock on the panel
     * reset would be a very bad surprise. */
    CHECK(!fos_board_mic_pins("seeed_reterminal_e1004", &clk, &data, &pwr), "e1004 has no microphone");
    CHECK(clk == -1 && data == -1 && pwr == -1, "no microphone is -1 everywhere");
    /* The Sticky's MSM261 on the S3's USB pads, powered through GPIO38. */
    CHECK(fos_board_mic_pins("seeed_reterminal_sticky", &clk, &data, &pwr), "sticky has a microphone");
    CHECK(clk == 19 && data == 20 && pwr == 38, "sticky mic pins %d/%d/%d", clk, data, pwr);
    /* The Waveshare boards' microphones are their codec's, not PDM pins:
     * a PDM clock on the PhotoPainter's I2S MCLK would be a mess. */
    CHECK(!fos_board_mic_pins("waveshare_esp32_s3_photopainter", &clk, &data, &pwr), "photopainter: no PDM mic");
    CHECK(!fos_board_mic_pins("waveshare_esp32_s3_epaper_13_3e6", &clk, &data, &pwr), "13.3E6: no PDM mic");
    CHECK(!fos_board_mic_pins("", &clk, &data, &pwr), "no preset, no microphone");
    CHECK(!fos_board_mic_pins(NULL, NULL, NULL, NULL), "NULLs are fine");
    CHECK(fos_board_buzzer_pin(NULL) == -1, "NULL preset, no buzzer");
    CHECK(fos_board_buzzer_tone_hz(NULL) == 0, "NULL preset, no tone");
}

static void test_charge_enable_pin(void)
{
    /* The Sticky's BQ25616 charges while GPIO39 is low, and the S3 pulls
     * that pin up out of every reset: a board file without it leaves the
     * cell uncharged (3397 mV and 0 mA for two days on USB). */
    CHECK(fos_board_charge_enable_pin("seeed_reterminal_sticky") == 39, "sticky: charge enable on GPIO39");
    /* The E-series' SY6974B charges by its own defaults; their GPIO39 is a
     * second I2C bus (E1001/E1002) or the TF power switch (E1003). */
    CHECK(fos_board_charge_enable_pin("seeed_reterminal_e1001") == -1, "e1001: no charge enable pin");
    CHECK(fos_board_charge_enable_pin("seeed_reterminal_e1003") == -1, "e1003: no charge enable pin");
    CHECK(fos_board_charge_enable_pin("seeed_sensecap_indicator_d1") == -1, "indicator: GPIO39 is its touch bus");
    CHECK(fos_board_charge_enable_pin("") == -1, "no preset, no pin");
    CHECK(fos_board_charge_enable_pin(NULL) == -1, "NULL preset, no pin");
}

static void test_power_latch_pins(void)
{
    /* The Sticky's supply on battery is a flip-flop's: D on GPIO45, its clock
     * on GPIO46 (Seeed's schematic, Power sheet). Never latched, it died the
     * instant USB came out. */
    int hold = 0, lock = 0;
    CHECK(fos_board_power_latch_pins("seeed_reterminal_sticky", &hold, &lock), "sticky: a power latch");
    CHECK(hold == 45 && lock == 46, "sticky: PWR_HOLD GPIO45, PWR_LOCK GPIO46");
    /* GPIO45 is the E-series' buzzer: no latch to pulse there. */
    CHECK(!fos_board_power_latch_pins("seeed_reterminal_e1001", &hold, &lock), "e1001: no power latch");
    CHECK(hold == -1 && lock == -1, "e1001: no latch pins");
    CHECK(!fos_board_power_latch_pins("seeed_reterminal_e1003", NULL, NULL), "e1003: no power latch");
    CHECK(!fos_board_power_latch_pins(NULL, &hold, &lock) && hold == -1, "NULL preset, no latch");
}

static void test_leds(void)
{
    /* The E-series' green LED: GPIO6 on the E1001/E1002, lit low (Seeed's
     * schematics; the Arduino cookbook's "inverted logic"); GPIO48 on the
     * E1004 behind a transistor, lit HIGH (the bench: typed as inverted it
     * idled lit and blinked dark). */
    int pin = 0, type = 0;
    CHECK(fos_board_led("seeed_reterminal_e1001", &pin, &type), "e1001 has an LED");
    CHECK(pin == 6 && type == 1, "e1001 LED %d/%d", pin, type);
    CHECK(fos_board_led("seeed_reterminal_e1002", &pin, &type), "e1002 has an LED");
    CHECK(pin == 6 && type == 1, "e1002 LED %d/%d", pin, type);
    /* The E1003's on GPIO16 (its TF power switch moved to 39), lit low. */
    CHECK(fos_board_led("seeed_reterminal_e1003", &pin, &type), "e1003 has an LED");
    CHECK(pin == 16 && type == 1, "e1003 LED %d/%d", pin, type);
    CHECK(fos_board_led("seeed_reterminal_e1004", &pin, &type), "e1004 has an LED");
    CHECK(pin == 48 && type == 0, "e1004 LED %d/%d", pin, type);
    /* The Sticky's GPIO48 is its buzzer; a board without a known LED gets
     * none, or the buzzer would be lit. */
    CHECK(!fos_board_led("seeed_reterminal_sticky", &pin, &type), "sticky: no LED");
    CHECK(pin == -1 && type == 0, "no LED is -1 / gpio");
    CHECK(!fos_board_led("", &pin, &type), "no preset, no LED");
    CHECK(!fos_board_led(NULL, NULL, NULL), "NULLs are fine");
}

static void test_i2c_buses(void)
{
    /* The clock and the sensor on 19/20 everywhere; the charger on 39/40 on
     * the E1001/E1002 (E1002 V1.2 schematic) and on 19/20 on the E1004
     * (V1.0 schematic: SY_SDA/SY_SCL are the I2C0 nets), whose 39/40 is the
     * J2 header and is left alone. */
    CHECK(strcmp(fos_board_i2c_buses("seeed_reterminal_e1001"), "sda=19,scl=20;sda=39,scl=40") == 0, "e1001 buses");
    CHECK(strcmp(fos_board_i2c_buses("seeed_reterminal_e1002"), "sda=19,scl=20;sda=39,scl=40") == 0, "e1002 buses");
    CHECK(strcmp(fos_board_i2c_buses("seeed_reterminal_e1004"), "sda=19,scl=20") == 0, "e1004 bus");
    /* The E1003: clock, sensor, charger and its touch controller, all on 19/20. */
    CHECK(strcmp(fos_board_i2c_buses("seeed_reterminal_e1003"), "sda=19,scl=20") == 0, "e1003 bus");
    /* The Waveshare boards' codec chips: the PhotoPainter's on the PMIC's
     * 47/48 (the PMIC driver shares the port), the 13.3E6's on 41/42. */
    CHECK(strcmp(fos_board_i2c_buses("waveshare_esp32_s3_photopainter"), "sda=47,scl=48") == 0, "photopainter bus");
    CHECK(strcmp(fos_board_i2c_buses("waveshare_esp32_s3_epaper_13_3e6"), "sda=41,scl=42") == 0, "13.3E6 bus");
    /* The Sticky's sensor bus: SCL on the GPIO0 strapping pin, SDA GPIO1. */
    CHECK(strcmp(fos_board_i2c_buses("seeed_reterminal_sticky"), "sda=1,scl=0") == 0, "sticky bus");
    CHECK(strcmp(fos_board_i2c_buses("elecrow_crowpanel_5in79"), "") == 0, "crowpanel: none");
    CHECK(strcmp(fos_board_i2c_buses(""), "") == 0, "no preset");
    CHECK(strcmp(fos_board_i2c_buses(NULL), "") == 0, "NULL preset");
}

static void test_rtc_chip(void)
{
    /* The PhotoPainter's PCF85063; the E-series and the Sticky keep their
     * PCF8563, and so does a board without a preset. */
    CHECK(strcmp(fos_board_rtc_chip("waveshare_esp32_s3_photopainter"), "pcf85063") == 0, "photopainter clock");
    CHECK(strcmp(fos_board_rtc_chip("seeed_reterminal_e1001"), "pcf8563") == 0, "e1001 clock");
    CHECK(strcmp(fos_board_rtc_chip("seeed_reterminal_e1002"), "pcf8563") == 0, "e1002 clock");
    CHECK(strcmp(fos_board_rtc_chip("seeed_reterminal_e1003"), "pcf8563") == 0, "e1003 clock");
    CHECK(strcmp(fos_board_rtc_chip("seeed_reterminal_e1004"), "pcf8563") == 0, "e1004 clock");
    CHECK(strcmp(fos_board_rtc_chip("seeed_reterminal_sticky"), "pcf8563") == 0, "sticky clock");
    CHECK(strcmp(fos_board_rtc_chip(""), "pcf8563") == 0, "no preset");
    CHECK(strcmp(fos_board_rtc_chip(NULL), "pcf8563") == 0, "NULL preset");
}

static void test_sd_pins(void)
{
    /* The Waveshare boards' own SPI3 sockets, as the console preset table
     * always had them. */
    CHECK(strcmp(fos_board_sd_pins("waveshare_esp32_s3_photopainter"), "cs=38,sck=39,miso=40,mosi=41") == 0,
          "photopainter TF");
    CHECK(strcmp(fos_board_sd_pins("waveshare_esp32_s3_epaper_13_3e6"), "cs=15,sck=6,miso=5,mosi=7") == 0,
          "13.3E6 TF");
    /* The E-series socket on the panel's bus: SCK7/MOSI9 are the panel's
     * (fos_assets_sd.c shares the bus on that match), MISO8, CS14, the
     * card-detect on 15 and the power switch on 16. */
    const char *e = "cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15";
    CHECK(strcmp(fos_board_sd_pins("seeed_reterminal_e1001"), e) == 0, "e1001 TF");
    CHECK(strcmp(fos_board_sd_pins("seeed_reterminal_e1002"), e) == 0, "e1002 TF");
    CHECK(strcmp(fos_board_sd_pins("seeed_reterminal_e1004"), e) == 0, "e1004 TF");
    /* The E1003's switch is GPIO39: its GPIO16 is the LED. */
    CHECK(strcmp(fos_board_sd_pins("seeed_reterminal_e1003"), "cs=14,sck=7,miso=8,mosi=9,pwr=39,det=15") == 0,
          "e1003 TF");
    /* The Sticky's, on its panel's SCK13/MOSI14 with its own switch and detect. */
    CHECK(strcmp(fos_board_sd_pins("seeed_reterminal_sticky"), "cs=8,sck=13,miso=12,mosi=14,pwr=10,det=11") == 0,
          "sticky TF");
    /* The Sunton S070's socket is a bus of its own: no switch, no detect. */
    CHECK(strcmp(fos_board_sd_pins("sunton_esp32_8048s070"), "cs=10,sck=12,miso=13,mosi=11") == 0,
          "sunton TF");
    /* The X4 shares its bus too but its CS is unpublished: none, as before. */
    CHECK(strcmp(fos_board_sd_pins("xteink_x4"), "") == 0, "x4: none");
    CHECK(strcmp(fos_board_sd_pins("trmnl_og"), "") == 0, "trmnl: none");
    CHECK(strcmp(fos_board_sd_pins(NULL), "") == 0, "NULL preset");
}

static void test_touch_pins(void)
{
    /* The Sticky's GT911 on its own bus, with its interrupt on an RTC IO. */
    CHECK(strcmp(fos_board_touch_pins("seeed_reterminal_sticky"), "sda=3,scl=2,int=21,rst=41,en=42") == 0,
          "sticky touch");
    /* The E1003's GT911 on the clock's 19/20 (fos_i2c.c lends the bus), no
     * load switch. */
    CHECK(strcmp(fos_board_touch_pins("seeed_reterminal_e1003"), "sda=19,scl=20,int=2,rst=48") == 0,
          "e1003 touch");
    /* No other board has a glass: a touch bus on the E1004's panel pins
     * would be a very bad surprise. */
    CHECK(strcmp(fos_board_touch_pins("seeed_reterminal_e1004"), "") == 0, "e1004: no touch");
    CHECK(strcmp(fos_board_touch_pins("waveshare_esp32_s3_photopainter"), "") == 0, "photopainter: no touch");
    /* The Sunton's GT911 sits on the chip's I2C 19/20 (the USB pads, which
     * fos_touch.c frees from the PHY first), reset 38, no interrupt line. */
    CHECK(strcmp(fos_board_touch_pins("sunton_esp32_8048s070"), "sda=19,scl=20,int=-1,rst=38,en=-1") == 0,
          "sunton touch");
    CHECK(strcmp(fos_board_touch_pins("guition_esp32_4848s040"), "sda=19,scl=45,int=-1,rst=-1,en=-1") == 0,
          "guition touch");
    CHECK(strcmp(fos_board_touch_pins(""), "") == 0, "no preset");
    /* The Indicator's and the Sticky's glass read both axes the other way; the others match. */
    CHECK(fos_board_touch_mirror("seeed_sensecap_indicator_d1") ==
              (FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y),
          "indicator touch mirrored");
    CHECK(fos_board_touch_mirror("seeed_reterminal_sticky") ==
              (FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y),
          "sticky touch mirrored");
    CHECK(fos_board_touch_mirror("guition_esp32_4848s040") ==
              (FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y),
          "guition touch mirrored");
    CHECK(fos_board_touch_mirror("seeed_reterminal_e1003") == 0, "e1003 touch not mirrored");
    CHECK(fos_board_touch_mirror("") == 0 && fos_board_touch_mirror(NULL) == 0, "no preset: not mirrored");
    CHECK(strcmp(fos_board_touch_pins(NULL), "") == 0, "NULL preset");
}

static void test_codec_pins(void)
{
    /* The PhotoPainter's and the 13.3E6's ES8311 + ES7210 on one I2S bus. */
    CHECK(strcmp(fos_board_codec_pins("waveshare_esp32_s3_photopainter"), "mclk=14,bclk=15,ws=16,din=18,dout=17,pa=7") == 0,
          "photopainter codec");
    CHECK(strcmp(fos_board_codec_pins("waveshare_esp32_s3_epaper_13_3e6"), "mclk=14,bclk=21,ws=47,din=48,dout=45,pa=13") == 0,
          "13.3E6 codec");
    /* The Seeed boards have a buzzer and a PDM microphone, no codec. */
    CHECK(strcmp(fos_board_codec_pins("seeed_reterminal_sticky"), "") == 0, "sticky: no codec");
    CHECK(strcmp(fos_board_codec_pins("seeed_reterminal_e1002"), "") == 0, "e1002: no codec");
    CHECK(strcmp(fos_board_codec_pins(""), "") == 0, "no preset");
    CHECK(strcmp(fos_board_codec_pins(NULL), "") == 0, "NULL preset");
}

/* The Waveshare ESP32-S3-Touch-AMOLED-1.75: PWR on its expander's P4, the
 * board's strings, its keys' rules and its mirrored glass. */
static void test_amoled_1_75(void)
{
    const char *preset = "waveshare_esp32_s3_touch_amoled_1_75";
    fos_board_key_t keys[4];
    CHECK(fos_board_expander_keys(preset, keys, 4) == 1 && keys[0].pin == 4 && strcmp(keys[0].label, "PWR") == 0,
          "PWR on the expander's P4");
    CHECK(fos_board_expander_keys(preset, keys, 0) == 0, "no room, no keys");
    CHECK(fos_board_expander_keys("sunton_esp32_8048s070", keys, 4) == 0, "no expander keys elsewhere");
    CHECK(fos_board_expander_keys(NULL, keys, 4) == 0, "no preset, no keys");
    CHECK(strcmp(fos_board_touch_pins(preset), "sda=15,scl=14,int=11,rst=40,en=-1") == 0, "touch pins");
    CHECK(fos_board_touch_mirror(preset) == (FOS_BOARD_TOUCH_MIRROR_X | FOS_BOARD_TOUCH_MIRROR_Y), "mirrored glass");
    CHECK(strcmp(fos_board_i2c_buses(preset), "sda=15,scl=14") == 0, "one bus");
    CHECK(strcmp(fos_board_codec_pins(preset), "mclk=42,bclk=9,ws=45,din=10,dout=8,pa=46") == 0, "codec pins");
    CHECK(strcmp(fos_board_sd_pins(preset), "cs=41,sck=2,miso=3,mosi=1") == 0, "TF slot in SPI mode");
    CHECK(strcmp(fos_board_rtc_chip(preset), "pcf85063") == 0, "a PCF85063");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"PWR\",\"action\":\"press\"},\"emit\":\"toggleScreen\"") != NULL,
          "PWR pressed toggles the screen");
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "BOOT held talks");
    CHECK(strstr(map, "\"edgeSwipe\"") != NULL, "the edges swipe");
}

/* The Waveshare ESP32-S3-Touch-AMOLED-2.06: PWR on a GPIO that reads high,
 * its vibration motor, its bus, glass, codec and 1-bit TF slot, and its keys'
 * rules (the 1.75's). */
static void test_amoled_2_06(void)
{
    const char *preset = "waveshare_esp32_s3_touch_amoled_2_06";
    const fos_board_extras_t *extras = fos_board_extras(preset);
    CHECK(extras && extras->high_key_pin == 10 && extras->high_key && strcmp(extras->high_key, "PWR") == 0,
          "PWR reads high on GPIO10");
    CHECK(extras && extras->motor_pin == 18, "the motor on GPIO18");
    CHECK(extras && !extras->keys_high && !extras->touch_key && !extras->cw2017_profile && extras->charge_pin == -1 &&
              extras->light[0] == -1 && extras->light[1] == -1 && !extras->sd_power_low,
          "and nothing else of its own");
    static const char *const others[] = {"xteink_x4_pro", "gooddisplay_esp32_133c02", "espressif_esp_mosaico", "picpak"};
    for (size_t i = 0; i < sizeof(others) / sizeof(others[0]); i++) {
        const fos_board_extras_t *other = fos_board_extras(others[i]);
        CHECK(other && other->high_key_pin == -1 && !other->high_key && other->motor_pin == -1,
              "%s: no high key, no motor", others[i]);
    }
    fos_board_key_t keys[4];
    CHECK(fos_board_expander_keys(preset, keys, 4) == 0, "no expander");
    CHECK(strcmp(fos_board_touch_pins(preset), "sda=15,scl=14,int=38,rst=9,en=-1") == 0, "touch pins");
    CHECK(fos_board_touch_mirror(preset) == 0, "the glass as mounted");
    CHECK(strcmp(fos_board_i2c_buses(preset), "sda=15,scl=14") == 0, "one bus");
    CHECK(strcmp(fos_board_codec_pins(preset), "mclk=16,bclk=41,ws=45,din=42,dout=40,pa=46") == 0, "codec pins");
    CHECK(strcmp(fos_board_sd_pins(preset), "cs=-1,sck=2,miso=3,mosi=1") == 0, "TF slot as a 1-bit SD bus");
    CHECK(strcmp(fos_board_rtc_chip(preset), "pcf85063") == 0, "a PCF85063");
    CHECK(fos_board_buzzer_pin(preset) == -1, "no buzzer: the codec's speaker and the motor");
    CHECK(fos_board_rails(preset) == NULL, "no rails");
    char role[16];
    CHECK(fos_board_key_role(preset, "BOOT", role, sizeof(role)) && strcmp(role, "primary") == 0, "BOOT is Action");
    CHECK(fos_board_key_role(preset, "PWR", role, sizeof(role)) && strcmp(role, "screen") == 0, "PWR is Screen");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"PWR\",\"action\":\"press\"},\"emit\":\"toggleScreen\"") != NULL,
          "PWR pressed toggles the screen");
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "BOOT held talks");
    CHECK(strstr(map, "\"edgeSwipe\"") != NULL, "the edges swipe");
}

/* The Waveshare ESP32-S3-RLCD-4.2: its bus, clock, codec and 1-bit TF slot,
 * and its two keys' rules (BOOT the Action key and the voice key, KEY Next,
 * the two together Back). */
static void test_rlcd_4_2(void)
{
    const char *preset = "waveshare_esp32_s3_rlcd_4_2";
    CHECK(strcmp(fos_board_i2c_buses(preset), "sda=13,scl=14") == 0, "one bus");
    CHECK(strcmp(fos_board_rtc_chip(preset), "pcf85063") == 0, "a PCF85063");
    CHECK(strcmp(fos_board_codec_pins(preset), "mclk=16,bclk=9,ws=45,din=10,dout=8,pa=46") == 0, "codec pins");
    CHECK(strcmp(fos_board_sd_pins(preset), "cs=-1,sck=38,miso=39,mosi=21") == 0, "TF slot as a 1-bit SD bus");
    CHECK(strcmp(fos_board_touch_pins(preset), "") == 0, "no touch");
    CHECK(fos_board_buzzer_pin(preset) == -1, "no buzzer: the codec's speaker");
    CHECK(fos_board_extras(preset) == NULL && fos_board_rails(preset) == NULL, "nothing else of its own");
    char role[16];
    CHECK(fos_board_key_role(preset, "BOOT", role, sizeof(role)) && strcmp(role, "primary") == 0, "BOOT is Action");
    CHECK(fos_board_key_role(preset, "key", role, sizeof(role)) && strcmp(role, "next") == 0, "KEY is Next");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "BOOT held talks");
    CHECK(strstr(map, "\"role\":\"back\",\"action\":\"press\"},\"emit\":\"back\"") != NULL,
          "the two keys together are Back");
    CHECK(strstr(map, "\"edgeSwipe\"") == NULL, "no glass to swipe");
}

/* The Good Display ESP32-133C02: its slot, its three keys, and that they read
 * high while pressed, which no other board's do. */
static void test_gooddisplay_133c02(void)
{
    const char *preset = "gooddisplay_esp32_133c02";
    const fos_board_extras_t *extras = fos_board_extras(preset);
    CHECK(extras && extras->keys_high, "its keys connect to 3.3 V");
    CHECK(extras && !extras->touch_key && !extras->cw2017_profile && extras->charge_pin == -1 &&
              extras->light[0] == -1 && extras->light[1] == -1 && !extras->sd_power_low,
          "and nothing else of the X4 Pro's");
    CHECK(fos_board_extras("xteink_x4_pro") && !fos_board_extras("xteink_x4_pro")->keys_high,
          "the X4 Pro's keys connect to ground");
    const fos_board_rail_t *x4 = fos_board_rails("xteink_x4_pro");
    CHECK(x4 && x4[0].pin == 1 && x4[0].level == 1 && x4[0].keep,
          "the X4 Pro's GPIO1 is held high through a sleep: its power");
    CHECK(x4 && x4[1].pin == 2 && x4[1].level == 0 && !x4[1].keep, "its touch rail is not");
    CHECK(x4 && x4[2].pin == -1, "two rails");
    const fos_board_rail_t *mosaico = fos_board_rails("espressif_esp_mosaico");
    CHECK(mosaico && !mosaico[0].keep && !mosaico[1].keep, "no other board's rail is kept");
    CHECK(strcmp(fos_board_sd_pins(preset), "cs=15,sck=8,miso=5,mosi=3") == 0, "the slot on its own bus");
    CHECK(fos_board_buzzer_pin(preset) == -1, "no buzzer: GPIO45 is the panel's power");
    CHECK(fos_board_rails(preset) == NULL, "no rails");
    char role[16];
    CHECK(fos_board_key_role(preset, "SW2", role, sizeof(role)) && strcmp(role, "prev") == 0, "SW2 is Prev");
    CHECK(fos_board_key_role(preset, "SW3", role, sizeof(role)) && strcmp(role, "primary") == 0, "SW3 is Action");
    CHECK(fos_board_key_role(preset, "SW4", role, sizeof(role)) && strcmp(role, "next") == 0, "SW4 is Next");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"SW3\",\"action\":\"longPress\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "SW3 held is the scene list");
}

/* The Elecrow CrowPanel 2.01" watch: its rails, its crown, its bus and
 * glass, and its keys' rules; the CrowPanel 5.79"'s slot, LED and keys. */
static void test_crowpanel_boards(void)
{
    const char *watch = "elecrow_crowpanel_watch_2in01";
    const fos_board_rail_t *rails = fos_board_rails(watch);
    CHECK(rails && rails[0].pin == 47 && rails[0].level == 1, "GPIO47 high powers the peripherals");
    CHECK(rails && rails[1].pin == 40 && rails[1].level == 0, "GPIO40 low powers the LCD");
    CHECK(rails && rails[2].pin == -1, "two rails");
    CHECK(fos_board_rails("waveshare_esp32_s3_touch_amoled_1_75") == NULL, "no rails elsewhere");
    CHECK(fos_board_rails(NULL) == NULL, "no preset, no rails");
    int a = 0, b = 0;
    CHECK(fos_board_encoder_pins(watch, &a, &b) && a == 19 && b == 20, "the crown on 19/20 (reversed on the bench)");
    CHECK(fos_board_toggle_key(watch) == 14, "the power key flips GPIO14");
    CHECK(fos_board_toggle_key("elecrow_crowpanel_rotary_1in46") == -1 && fos_board_toggle_key(NULL) == -1,
          "no toggle key elsewhere");
    CHECK(!fos_board_encoder_pins("elecrow_crowpanel_5in79", &a, &b) && a == -1 && b == -1, "no crown elsewhere");
    CHECK(strcmp(fos_board_touch_pins(watch), "sda=4,scl=3,int=2,rst=5,en=-1") == 0, "touch pins");
    CHECK(fos_board_touch_mirror(watch) == 0, "the glass as mounted");
    CHECK(strcmp(fos_board_i2c_buses(watch), "sda=4,scl=3") == 0, "one bus");
    CHECK(strcmp(fos_board_rtc_chip(watch), "pcf8563") == 0, "a PCF8563");
    int clk, data, pwr;
    CHECK(fos_board_mic_pins(watch, &clk, &data, &pwr) && clk == 12 && data == 11 && pwr == -1, "PDM mic");
    int pin, type;
    CHECK(fos_board_led(watch, &pin, &type) && pin == 16 && type == 0, "LED lit high on 16");
    CHECK(fos_board_buzzer_pin(watch) == 45 && fos_board_buzzer_tone_hz(watch) == 2000, "the motor buzzes");
    CHECK(strcmp(fos_board_sd_pins(watch), "") == 0, "no TF slot");
    char map[1024];
    fos_board_event_map(watch, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"press\"},\"emit\":\"toggleScreen\"") != NULL,
          "BOOT pressed toggles the screen");
    CHECK(strstr(map, "\"label\":\"OK\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "the crown held talks");
    CHECK(strstr(map, "\"label\":\"HOME\",\"action\":\"press\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "the power key opens the switcher");
    CHECK(strstr(map, "\"edgeSwipe\"") != NULL && map[strlen(map) - 1] == ']', "the edges swipe");

    const char *rotary = "elecrow_crowpanel_rotary_1in46";
    rails = fos_board_rails(rotary);
    CHECK(rails && rails[0].pin == 1 && rails[0].level == 1 && rails[1].pin == -1, "the rotary's LCD supply");
    CHECK(fos_board_encoder_pins(rotary, &a, &b) && a == 42 && b == 45, "the rotary's knob on 42/45 (Elecrow's B leads for NEXT)");
    CHECK(strcmp(fos_board_touch_pins(rotary), "sda=6,scl=7,int=5,rst=13,en=-1") == 0, "the rotary's touch pins");
    CHECK(strcmp(fos_board_i2c_buses(rotary), "") == 0, "no board bus");
    CHECK(!fos_board_mic_pins(rotary, &clk, &data, &pwr), "no microphone");
    CHECK(fos_board_led(rotary, &pin, &type) && pin == 40 && type == 1, "power LED lit low on 40");
    CHECK(fos_board_buzzer_pin(rotary) == -1, "no buzzer");
    fos_board_event_map(rotary, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"press\"},\"emit\":\"toggleScreen\"") != NULL,
          "the rotary's BOOT toggles the screen");
    CHECK(strstr(map, "voiceChat") == NULL && strstr(map, "\"edgeSwipe\"") != NULL, "no voice, the edges swipe");

    const char *epd = "elecrow_crowpanel_5in79";
    CHECK(strcmp(fos_board_sd_pins(epd), "cs=10,sck=39,miso=13,mosi=40") == 0, "the 5.79's TF slot");
    CHECK(fos_board_led(epd, &pin, &type) && pin == 41 && type == 0, "the 5.79's LED lit high on 41");
    CHECK(fos_board_rails(epd) == NULL, "its panel supply is the EPD pwr pin");
    fos_board_event_map(epd, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"HOME\",\"action\":\"press\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "HOME, the top key, opens the switcher");
    CHECK(strstr(map, "\"label\":\"HOME\",\"action\":\"longPress\"},\"emit\":\"sceneSettings\"") != NULL,
          "HOME held opens the settings");
    CHECK(strstr(map, "\"label\":\"EXIT\",\"action\":\"press\"},\"emit\":\"back\"") != NULL,
          "EXIT, the bottom key, is back");
    CHECK(strstr(map, "\"role\":\"next\",\"action\":\"longPress\"},\"emit\":\"setCurrentScene\"") != NULL,
          "NEXT held walks the scenes");
    CHECK(strstr(map, "\"label\":\"EXIT\",\"action\":\"longPress\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "EXIT held is the scene list");
    CHECK(strstr(map, "edgeSwipe") == NULL && strstr(map, "voiceChat") == NULL, "no glass, no microphone");
    CHECK(map[0] == '[' && map[strlen(map) - 1] == ']', "a JSON list");

    /* The CrowPanel 4.2" e-paper: wired as the 5.79", its keys' map the
     * same, its TF slot's supply on GPIO42. */
    const char *epd42 = "elecrow_crowpanel_epd_4in2";
    char map42[1024];
    fos_board_event_map(epd42, map42, sizeof(map42));
    CHECK(strcmp(map42, map) == 0, "the 4.2's keys as the 5.79's");
    CHECK(strcmp(fos_board_sd_pins(epd42), "cs=10,sck=39,miso=13,mosi=40,pwr=42") == 0, "the 4.2's TF slot");
    CHECK(fos_board_led(epd42, &pin, &type) && pin == 41 && type == 0, "the 4.2's LED lit high on 41");
    CHECK(fos_board_rails(epd42) == NULL && fos_board_buzzer_pin(epd42) == -1, "no rails, no buzzer");
}

/* The Elecrow CrowPanel Advance 7.0": its coprocessor's commands, its bus,
 * its touch panel and its key. */
static void test_crowpanel_advance_7(void)
{
    const char *preset = "elecrow_crowpanel_advance_7";
    const uint8_t *pairs = NULL;
    CHECK(fos_board_i2c_writes(preset, &pairs) == 2 && pairs, "two commands");
    CHECK(pairs && pairs[0] == 0x30 && pairs[1] == 0x19, "touch out of reset first");
    CHECK(pairs && pairs[2] == 0x30 && pairs[3] == 0x10, "then the backlight on");
    CHECK(fos_board_i2c_writes("sunton_esp32_8048s070", &pairs) == 0 && !pairs, "none elsewhere");
    CHECK(fos_board_i2c_writes(NULL, &pairs) == 0, "no preset, none");
    uint8_t addr = 1, on = 1, off = 1;
    CHECK(fos_board_i2c_backlight(preset, &addr, &on, &off) && addr == 0x30 && on == 0x10 && off == 0x05,
          "the backlight is the coprocessor's");
    CHECK(!fos_board_i2c_backlight("sunton_esp32_8048s070", &addr, &on, &off) && addr == 0, "a GPIO elsewhere");
    CHECK(strcmp(fos_board_i2c_buses(preset), "sda=15,scl=16") == 0, "one bus");
    CHECK(strcmp(fos_board_touch_pins(preset), "sda=15,scl=16,int=-1,rst=-1,en=-1") == 0, "touch pins, polled");
    CHECK(strcmp(fos_board_rtc_chip(preset), "pcf8563") == 0, "the BM8563 reads as a PCF8563");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"longPress\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "BOOT held opens the scene list");
    CHECK(strstr(map, "\"edgeSwipe\"") != NULL, "the edges swipe");
}

/* The Elecrow CrowPanel Advance 2.8": its touch panel turned across the
 * landscape glass, its microphone behind the switch, buzzer, TF slot and key;
 * no coprocessor and no clock, so no board bus (the touch panel opens its
 * own). */
static void test_crowpanel_advance_2in8(void)
{
    const char *preset = "elecrow_crowpanel_advance_2in8";
    const uint8_t *pairs = NULL;
    uint8_t addr = 1, on = 1, off = 1;
    CHECK(fos_board_i2c_writes(preset, &pairs) == 0 && !pairs, "no coprocessor commands");
    CHECK(!fos_board_i2c_backlight(preset, &addr, &on, &off), "the backlight is a GPIO");
    CHECK(strcmp(fos_board_i2c_buses(preset), "") == 0, "no board bus");
    CHECK(strcmp(fos_board_touch_pins(preset), "sda=15,scl=16,int=47,rst=48,en=-1") == 0, "touch pins");
    CHECK(fos_board_touch_mirror(preset) == (FOS_BOARD_TOUCH_ACROSS | FOS_BOARD_TOUCH_MIRROR_X),
          "the FT6336U reports across the glass, x mirrored");
    int clk, data, pwr;
    CHECK(fos_board_mic_pins(preset, &clk, &data, &pwr) && clk == 9 && data == 10 && pwr == 45,
          "PDM mic, GPIO45 turns the switch to it");
    CHECK(fos_board_buzzer_pin(preset) == 8 && fos_board_buzzer_tone_hz(preset) == 4000, "the buzzer on 8");
    CHECK(strcmp(fos_board_sd_pins(preset), "cs=7,sck=5,miso=4,mosi=6") == 0, "the TF slot");
    CHECK(fos_board_rails(preset) == NULL, "no rails");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"press\"},\"emit\":\"toggleScreen\"") != NULL,
          "BOOT pressed toggles the screen");
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "BOOT held talks");
    CHECK(strstr(map, "\"edgeSwipe\"") != NULL && map[strlen(map) - 1] == ']', "the edges swipe");
}


/* A map stored before the button standard (every board's settings kept the
 * map it came with) is the board's own: the firmware runs today's. Their text
 * is exactly what the old firmware wrote (the backend migration's frozen
 * copies). A map anyone changed is not. */
static void test_default_maps(void)
{
    static const char *old_rotary =
        "[{\"event\":\"button\",\"match\":{\"label\":\"BOOT\",\"action\":\"press\"},\"emit\":\"toggleScreen\",\"as\":{}},{\"event\":\"button\",\"match\":{\"label\":\"BOOT\",\"action\":\"doublePress\"},\"emit\":\"sceneSwitcher\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"right\"},\"emit\":\"forward\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"left\"},\"emit\":\"back\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"bottom\"},\"emit\":\"sceneSwitcher\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"top\"},\"emit\":\"sceneSettings\",\"as\":{}}]";
    static const char *old_sticky =
        "[{\"event\":\"button\",\"match\":{\"label\":\"UP\",\"action\":\"longPress\"},\"emit\":\"setCurrentScene\",\"as\":{\"direction\":\"prev\"}},{\"event\":\"button\",\"match\":{\"label\":\"DOWN\",\"action\":\"longPress\"},\"emit\":\"setCurrentScene\",\"as\":{\"direction\":\"next\"}},{\"event\":\"button\",\"match\":{\"label\":\"AI\",\"action\":\"doublePress\"},\"emit\":\"back\",\"as\":{}},{\"event\":\"button\",\"match\":{\"label\":\"AI\",\"action\":\"triplePress\"},\"emit\":\"sceneSwitcher\",\"as\":{}},{\"event\":\"button\",\"match\":{\"label\":\"AI\",\"action\":\"longPress\"},\"emit\":\"voiceChat\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"right\"},\"emit\":\"forward\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"left\"},\"emit\":\"back\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"bottom\"},\"emit\":\"sceneSwitcher\",\"as\":{}},{\"event\":\"edgeSwipe\",\"match\":{\"edge\":\"top\"},\"emit\":\"sceneSettings\",\"as\":{}}]";
    CHECK(fos_board_event_map_is_default("elecrow_crowpanel_rotary_1in46", old_rotary), "the rotary's old map is its own");
    CHECK(fos_board_event_map_is_default("seeed_reterminal_sticky", old_sticky), "the Sticky's old map is its own");
    CHECK(!fos_board_event_map_is_default("seeed_reterminal_sticky", old_rotary), "another board's old map is not");
    CHECK(fos_board_event_map_is_default("elecrow_crowpanel_rotary_1in46", event_map("elecrow_crowpanel_rotary_1in46")),
          "today's map is its own");
    CHECK(fos_board_event_map_is_default("seeed_reterminal_e1004", event_map("seeed_reterminal_e1004")), "the E1004's too");
    CHECK(!fos_board_event_map_is_default("elecrow_crowpanel_rotary_1in46", "[]"), "no map, chosen, is not");
    char changed[1024];
    snprintf(changed, sizeof(changed), "%s", event_map("elecrow_crowpanel_rotary_1in46"));
    changed[strlen(changed) - 1] = '\0';
    strncat(changed, ",{\"event\":\"button\",\"match\":{\"label\":\"OK\",\"action\":\"press\"},\"emit\":\"render\",\"as\":{}}]",
            sizeof(changed) - strlen(changed) - 1);
    CHECK(!fos_board_event_map_is_default("elecrow_crowpanel_rotary_1in46", changed), "a rule added is the owner's map");
    CHECK(!fos_board_event_map_is_default("elecrow_crowpanel_rotary_1in46", ""), "an empty map is not the rotary's");
    CHECK(fos_board_event_map_is_default("lilygo_unknown", "") == false, "an unknown board has none");
    CHECK(!fos_board_event_map_is_default("elecrow_crowpanel_rotary_1in46", NULL), "no map at all is not");
}

/* A big-endian word of a BQ27220 profile's data memory at `address`, -1
 * where no block writes both its bytes; a byte where `bytes` is 1. */
static int bq27220_at(const uint8_t *profile, unsigned address, unsigned bytes)
{
    for (const uint8_t *b = profile; b[2]; b += 3 + b[2]) {
        unsigned at = b[0] | (unsigned)b[1] << 8;
        if (address < at || address + bytes > at + b[2]) continue;
        const uint8_t *v = b + 3 + (address - at);
        return bytes == 1 ? v[0] : v[0] << 8 | v[1];
    }
    return -1;
}

/* The ESP-Mosaico's BQ27220 profile: Espressif's (esp-mosaico-claw,
 * setup_battery_monitor.c, a 65 mAh cell) field by field at the addresses
 * of esp-iot-solution's data memory table, in blocks fos_i2c_write can send
 * (13 bytes each), none written twice, Design Capacity last. */
static void test_esp_mosaico_gauge(void)
{
    const fos_board_extras_t *extras = fos_board_extras("espressif_esp_mosaico");
    CHECK(extras && extras->bq27220_profile, "its gauge's profile");
    CHECK(extras && !extras->touch_key && !extras->cw2017_profile && extras->charge_pin == -1 &&
              extras->light[0] == -1 && extras->light[1] == -1 && !extras->sd_power_low && !extras->keys_high,
          "and nothing else of the extras");
    if (!extras || !extras->bq27220_profile) return;
    const uint8_t *p = extras->bq27220_profile;
    static const struct {
        unsigned address, bytes;
        int value;
        const char *name;
    } fields[] = {
        {0x9268, 1, 20, "Self Discharge Rate"},
        {0x926B, 2, 5, "Near Full"},
        {0x926D, 2, 0, "Reserve Capacity"},
        {0x929B, 2, 0x0d13, "Gauging Configuration (CCT CSYNC SC FCC_LIM FC_FOR_VDQ IGNORE_SD)"},
        {0x929D, 2, 65, "Full Charge Capacity"},
        {0x929F, 2, 65, "Design Capacity"},
        {0x92A7, 2, 3670, "EMF"},
        {0x92A9, 2, 115, "C0"},
        {0x92AB, 2, 968, "R0"},
        {0x92AD, 2, 4547, "T0"},
        {0x92AF, 2, 4764, "R1"},
        {0x92B1, 1, 11, "TC"},
        {0x92B2, 1, 0, "C1"},
        {0x92B4, 2, 3000, "Fixed EDV0"},
        {0x92B7, 2, 3410, "Fixed EDV1"},
        {0x92BA, 2, 3530, "Fixed EDV2"},
        {0x92BD, 2, 4147, "Voltage 0% DOD"},
        {0x92BF, 2, 4002, "10%"},
        {0x92C1, 2, 3969, "20%"},
        {0x92C3, 2, 3938, "30%"},
        {0x92C5, 2, 3880, "40%"},
        {0x92C7, 2, 3824, "50%"},
        {0x92C9, 2, 3794, "60%"},
        {0x92CB, 2, 3753, "70%"},
        {0x92CD, 2, 3677, "80%"},
        {0x92CF, 2, 3574, "90%"},
        {0x92D1, 2, 3490, "100%"},
    };
    unsigned written = 0;
    for (size_t i = 0; i < sizeof(fields) / sizeof(fields[0]); i++) {
        int got = bq27220_at(p, fields[i].address, fields[i].bytes);
        CHECK(got == fields[i].value, "%s at 0x%04X: %d, not %d", fields[i].name, fields[i].address, got,
              fields[i].value);
        written += fields[i].bytes;
    }
    /* Every byte a block writes is one of those fields, and once. */
    uint8_t times[0x92D3 - 0x9268] = {0};
    unsigned bytes = 0, blocks = 0;
    const uint8_t *last = NULL;
    bool fits = true, inside = true;
    for (const uint8_t *b = p; b[2]; b += 3 + b[2]) {
        unsigned at = b[0] | (unsigned)b[1] << 8;
        fits = fits && b[2] <= 13;
        inside = inside && at >= 0x9268 && at + b[2] <= 0x92D3;
        for (unsigned k = 0; inside && k < b[2]; k++) times[at - 0x9268 + k]++;
        bytes += b[2];
        blocks++;
        last = b;
    }
    CHECK(fits, "13 bytes a block at most: the address and they fit fos_i2c_write's 15");
    CHECK(inside, "the CEDV configuration and profile 1, nothing else");
    bool once = true;
    for (size_t i = 0; i < sizeof(times); i++) once = once && times[i] <= 1;
    CHECK(once && bytes == written, "every field written once and nothing else (%u bytes, %u fields' %u)", bytes,
          written, written);
    CHECK(blocks == 9, "nine blocks, %u", blocks);
    CHECK(last && (last[0] | (unsigned)last[1] << 8) == 0x929B && last[2] == 6,
          "Gauging Configuration to Design Capacity last: a write that stops early never looks done");
}

/* The Espressif ESP-Mosaico (ESP32-S31): its 3.3 V switch opened over
 * 50 ms and its power chip's line let go, its bus and glass, its codec, its
 * two keys. */
static void test_esp_mosaico(void)
{
    const char *preset = "espressif_esp_mosaico";
    const fos_board_rail_t *rails = fos_board_rails(preset);
    CHECK(rails && rails[0].pin == 60 && rails[0].level == 0 && rails[0].ramp_ms == 50 && !rails[0].open_drain,
          "GPIO60 low opens the 3.3 V switch, over 50 ms");
    CHECK(rails && rails[1].pin == 57 && rails[1].level == 1 && rails[1].ramp_ms == 0 && rails[1].open_drain,
          "GPIO57 let go: the power chip stays on");
    CHECK(rails && rails[2].pin == -1, "two rails");
    CHECK(strcmp(fos_board_i2c_buses(preset), "sda=56,scl=3") == 0, "the mainboard bus");
    CHECK(strcmp(fos_board_touch_pins(preset), "sda=56,scl=3,int=6,rst=-1,en=-1") == 0, "the CST9220");
    CHECK(fos_board_touch_mirror(preset) == 0, "the glass as mounted");
    int clk, data, pwr;
    CHECK(!fos_board_mic_pins(preset, &clk, &data, &pwr), "no PDM microphone");
    CHECK(strcmp(fos_board_codec_pins(preset), "mclk=54,bclk=37,ws=49,din=40,dout=52,pa=45") == 0,
          "one ES8311: the speaker and the microphone");
    CHECK(strcmp(fos_board_sd_pins(preset), "") == 0, "no TF slot");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"BOOT\",\"action\":\"press\"},\"emit\":\"toggleScreen\"") != NULL,
          "BOOT pressed toggles the screen");
    CHECK(strstr(map, "\"label\":\"AI\",\"action\":\"longPress\"},\"emit\":\"voiceChat\"") != NULL,
          "AI held talks");
    CHECK(strstr(map, "\"edgeSwipe\"") != NULL, "the edges swipe");
}

/* The PicPak: its LED, its one key, and the radio cap its supply needs,
 * which no other board has. */
static void test_picpak(void)
{
    const char *preset = "picpak";
    int pin = -1, type = -1;
    CHECK(fos_board_led(preset, &pin, &type) && pin == 21 && type == 0, "the LED on GPIO21, lit high");
    const fos_board_extras_t *extras = fos_board_extras(preset);
    CHECK(extras && extras->wifi_max_dbm == 14, "the radio held to 14 dBm");
    CHECK(extras && !extras->touch_key && !extras->cw2017_profile && !extras->bq27220_profile &&
              extras->charge_pin == -1 && extras->light[0] == -1 && extras->light[1] == -1 &&
              !extras->sd_power_low && !extras->keys_high,
          "and nothing else");
    CHECK(fos_board_extras("xteink_x4_pro") && fos_board_extras("xteink_x4_pro")->wifi_max_dbm == 0,
          "no other board's radio is held");
    CHECK(fos_board_extras("trmnl_bwry") == NULL, "the TRMNL BWRY has no extras");
    char role[16];
    CHECK(fos_board_key_role(preset, "BUTTON", role, sizeof(role)) && strcmp(role, "primary") == 0,
          "its key is Action");
    char map[1024];
    fos_board_event_map(preset, map, sizeof(map));
    CHECK(strstr(map, "\"label\":\"BUTTON\",\"action\":\"longPress\"},\"emit\":\"sceneSwitcher\"") != NULL,
          "held, it opens the scene list");
    CHECK(strcmp(fos_board_sd_pins(preset), "") == 0, "no TF slot");
    CHECK(fos_board_buzzer_pin(preset) == -1, "no buzzer");
}

int main(void)
{
    test_crowpanel_advance_2in8();
    test_crowpanel_advance_7();
    test_crowpanel_boards();
    test_esp_mosaico();
    test_esp_mosaico_gauge();
    test_amoled_1_75();
    test_amoled_2_06();
    test_rlcd_4_2();
    test_gooddisplay_133c02();
    test_picpak();
    test_touch_pins();
    test_codec_pins();
    test_target_names();
    test_module_label();
    test_reservation_policy();
    test_buzzer_pins();
    test_event_maps();
    test_key_roles();
    test_default_maps();
    test_mic_pins();
    test_charge_enable_pin();
    test_power_latch_pins();
    test_leds();
    test_i2c_buses();
    test_rtc_chip();
    test_sd_pins();
    printf("%s: %d checks, %d failures\n", g_failures ? "FAILED" : "ok",
           g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
