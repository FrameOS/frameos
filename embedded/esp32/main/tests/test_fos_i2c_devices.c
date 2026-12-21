/*
 * Host tests for the pure halves of the I2C chip drivers: the charger's
 * register decode (fos_charger.c), the clock's BCD conversions (fos_rtc.c),
 * the fuel gauges' decodes (fos_gauge.c: BQ27220, AXP2101, CW2017) and the climate sensor's
 * measurement decode (fos_climate.c). No IDF: the files keep their
 * arithmetic above the ESP_PLATFORM guard.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain \
 *      main/fos_charger.c main/fos_rtc.c main/fos_gauge.c main/fos_climate.c \
 *      main/fos_imu.c main/tests/test_fos_i2c_devices.c \
 *      -o /tmp/test_fos_i2c_devices && /tmp/test_fos_i2c_devices
 *
 * (backend/app/tasks/tests/test_esp32_i2c_devices.py does exactly that in CI.)
 */
#include <stdio.h>
#include <string.h>

#include "fos_charger.h"
#include "fos_climate.h"
#include "fos_gauge.h"
#include "fos_imu.h"
#include "fos_rtc.h"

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

static void test_charger_decode(void)
{
    fos_charger_status_t s;
    /* On USB, fast charging: VBUS_STAT 001, CHRG_STAT 10, PG, VSYS; VBUS_GD. */
    fos_charger_decode(0x20 | 0x10 | 0x04 | 0x01, 0x80, &s);
    CHECK(s.usb_power && s.charging && !s.charge_done, "USB + fast charge");
    CHECK(s.vbus_stat == 1 && s.chrg_stat == 2, "raw fields %u/%u", s.vbus_stat, s.chrg_stat);
    /* Adapter, charge done. */
    fos_charger_decode(0x40 | 0x18 | 0x04, 0x80, &s);
    CHECK(s.usb_power && !s.charging && s.charge_done, "adapter + done");
    /* Unplugged: nothing on the input, idle. */
    fos_charger_decode(0x00, 0x00, &s);
    CHECK(!s.usb_power && !s.charging && !s.charge_done, "unplugged");
    /* A cell on its own while the chip still reports pre-charge bits (it does
     * not, but the decode must not call that charging without an input). */
    fos_charger_decode(0x08, 0x00, &s);
    CHECK(!s.usb_power && !s.charging, "no input: never charging");
    /* VBUS good alone (PG not yet) counts as input power. */
    fos_charger_decode(0x20, 0x80, &s);
    CHECK(s.usb_power, "VBUS_GD alone is input power");
    /* An input being qualified (VBUS_STAT set, neither PG nor VBUS_GD): not
     * yet. */
    fos_charger_decode(0x20, 0x00, &s);
    CHECK(!s.usb_power, "VBUS_STAT without PG / VBUS_GD is not power yet");
    /* OTG: the board drives VBUS; that is not being powered. */
    fos_charger_decode(0xE0 | 0x04, 0x80, &s);
    CHECK(!s.usb_power && s.vbus_stat == 7, "OTG is not input power");
}

static void test_rtc_decode_and_encode(void)
{
    /* 2026-10-25 14:03:09 UTC, a Sunday, as the PCF8563 holds it. */
    uint8_t regs[FOS_RTC_TIME_LEN] = {0x09, 0x03, 0x14, 0x25, 0x00, 0x10, 0x26};
    time_t t = 0;
    CHECK(fos_rtc_decode(regs, &t), "decoded");
    {
        struct tm tm = {.tm_year = 1};
        CHECK(fos_rtc_parse_clock("2026-11-09 08:57", &tm) && tm.tm_year == 126 && tm.tm_mon == 10 && tm.tm_mday == 9 &&
                  tm.tm_hour == 8 && tm.tm_min == 57 && tm.tm_sec == 0, "a date and time");
        CHECK(fos_rtc_parse_clock("2028-02-29 00:00", &tm) && tm.tm_mday == 29, "a leap day");
        CHECK(!fos_rtc_parse_clock("2027-02-29 00:00", &tm) && tm.tm_year == 128, "no leap day that year, nothing written");
        CHECK(!fos_rtc_parse_clock("2026-13-01 00:00", &tm), "month 13");
        CHECK(!fos_rtc_parse_clock("2026-04-31 00:00", &tm), "the 31st of April");
        CHECK(!fos_rtc_parse_clock("2026-11-09 24:00", &tm) && !fos_rtc_parse_clock("2026-11-09 12:60", &tm), "out of range");
        CHECK(!fos_rtc_parse_clock("2026-11-09", &tm) && !fos_rtc_parse_clock("", &tm) && !fos_rtc_parse_clock(NULL, &tm), "not a date and time");
        CHECK(!fos_rtc_parse_clock("2026/11/09 08:57", &tm) && !fos_rtc_parse_clock("2023-11-09 08:57", &tm), "wrong shape or year");
    }
    CHECK(t == 1792936989, "epoch %lld", (long long)t);
    uint8_t back[FOS_RTC_TIME_LEN];
    fos_rtc_encode(t, back);
    CHECK(memcmp(back, regs, 4) == 0, "seconds..days round trip");
    CHECK(back[4] == 0, "weekday Sunday = 0, got %u", back[4]);
    CHECK(back[5] == 0x10 && back[6] == 0x26, "month/year round trip %02x/%02x", back[5], back[6]);
    /* The VL bit: the chip lost power (first boot, backup cell flat). */
    uint8_t unset[FOS_RTC_TIME_LEN] = {0x80 | 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00};
    CHECK(!fos_rtc_decode(unset, &t), "VL set is not a time");
    /* Garbage BCD. */
    uint8_t bad[FOS_RTC_TIME_LEN] = {0x7A, 0x00, 0x00, 0x01, 0x00, 0x01, 0x26};
    CHECK(!fos_rtc_decode(bad, &t), "seconds 7A refused");
    uint8_t month13[FOS_RTC_TIME_LEN] = {0x00, 0x00, 0x00, 0x01, 0x00, 0x13, 0x26};
    CHECK(!fos_rtc_decode(month13, &t), "month 13 refused");
    /* The epoch itself, and a leap day. */
    fos_rtc_encode(946684800, back); /* 2000-01-01 00:00:00, a Saturday */
    CHECK(back[0] == 0 && back[1] == 0 && back[2] == 0 && back[3] == 0x01 && back[5] == 0x01 && back[6] == 0x00,
          "2000-01-01 encodes");
    CHECK(back[4] == 6, "2000-01-01 was a Saturday (6), got %u", back[4]);
    CHECK(fos_rtc_decode(back, &t) && t == 946684800, "and decodes back");
    uint8_t leap[FOS_RTC_TIME_LEN] = {0x00, 0x00, 0x12, 0x29, 0x00, 0x02, 0x28}; /* 2028-02-29 12:00 */
    CHECK(fos_rtc_decode(leap, &t), "leap day decodes");
    fos_rtc_encode(t, back);
    CHECK(back[3] == 0x29 && back[5] == 0x02 && back[6] == 0x28, "leap day round trip");
    /* The century bit on the month register is ignored on the way in and
     * clear on the way out: FrameOS lives in 20xx. */
    uint8_t century[FOS_RTC_TIME_LEN] = {0x00, 0x00, 0x00, 0x01, 0x00, 0x81, 0x26};
    CHECK(fos_rtc_decode(century, &t), "century bit ignored");
    fos_rtc_encode(t, back);
    CHECK((back[5] & 0x80) == 0, "century bit clear on write");
}

static void test_rtc_pcf85063(void)
{
    /* Which chip, where its time starts. */
    CHECK(fos_rtc_time_reg(FOS_RTC_PCF8563) == 0x02, "pcf8563 time at 0x02");
    CHECK(fos_rtc_time_reg(FOS_RTC_PCF85063) == 0x04, "pcf85063 time at 0x04");
    CHECK(fos_rtc_chip_from_name("pcf85063") == FOS_RTC_PCF85063, "pcf85063 by name");
    CHECK(fos_rtc_chip_from_name("pcf8563") == FOS_RTC_PCF8563, "pcf8563 by name");
    CHECK(fos_rtc_chip_from_name(NULL) == FOS_RTC_PCF8563 && fos_rtc_chip_from_name("") == FOS_RTC_PCF8563,
          "no name is the pcf8563");
    CHECK(strcmp(fos_rtc_chip_name(FOS_RTC_PCF85063), "pcf85063") == 0, "pcf85063 name");
    CHECK(strcmp(fos_rtc_chip_name(FOS_RTC_PCF8563), "pcf8563") == 0, "pcf8563 name");
    /* 2026-10-25 14:03:09 UTC as the PCF85063 holds it, registers 0x00-0x0A:
     * Control_1, Control_2, Offset, RAM, then seconds … years. */
    const uint8_t chip[11] = {0x00, 0x00, 0x00, 0x00, 0x09, 0x03, 0x14, 0x25, 0x00, 0x10, 0x26};
    time_t t = 0;
    CHECK(fos_rtc_decode(chip + fos_rtc_time_reg(FOS_RTC_PCF85063), &t), "pcf85063 decodes");
    CHECK(t == 1792936989, "pcf85063 epoch %lld", (long long)t);
    /* The bug this is for: the same chip read as a PCF8563 (from 0x02) takes
     * Offset and RAM for the seconds and minutes and the weekday for the year. */
    CHECK(!fos_rtc_decode(chip + fos_rtc_time_reg(FOS_RTC_PCF8563), &t) || t != 1792936989,
          "read from 0x02 is not the time");
    /* The OS bit: the oscillator stopped (first power-up, backup cell flat). */
    uint8_t stopped[11];
    memcpy(stopped, chip, sizeof(stopped));
    stopped[0x04] |= 0x80;
    CHECK(!fos_rtc_decode(stopped + 0x04, &t), "OS set is not a time");
    /* The `not_set` boots: a PCF8563 read takes the real seconds (here 34)
     * for the hours, and hour 34 is refused. */
    const uint8_t hour34[FOS_RTC_TIME_LEN] = {0x00, 0x00, 0x34, 0x01, 0x00, 0x01, 0x26};
    CHECK(!fos_rtc_decode(hour34, &t), "hour 34 refused");
    /* Written at 0x04 the time block leaves Offset and RAM alone and fills
     * the years at 0x0A; a Friday (5) fits the 3-bit weekday. */
    uint8_t written[11] = {0x00, 0x00, 0x00, 0x00};
    fos_rtc_encode(1793997296, written + fos_rtc_time_reg(FOS_RTC_PCF85063)); /* 2026-11-06 20:34:56 */
    CHECK(written[0x02] == 0x00 && written[0x03] == 0x00, "offset and RAM untouched");
    CHECK(written[0x04] == 0x56 && written[0x05] == 0x34 && written[0x06] == 0x20, "hh:mm:ss %02x:%02x:%02x",
          written[0x06], written[0x05], written[0x04]);
    CHECK(written[0x07] == 0x06 && written[0x08] == 5 && written[0x09] == 0x11 && written[0x0A] == 0x26,
          "date %02x wd %u month %02x year %02x", written[0x07], written[0x08], written[0x09], written[0x0A]);
    CHECK((written[0x04] & 0x80) == 0 && (written[0x09] & 0x80) == 0, "OS and the unused month bit clear");
    CHECK(fos_rtc_decode(written + 0x04, &t) && t == 1793997296, "and decodes back");
}

static void test_gauge_decode(void)
{
    fos_gauge_status_t g;
    /* On the desk, USB in, the cell taking 180 mA: not discharging. */
    fos_gauge_decode(4050, 82, 180, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(g.present && g.mv == 4050 && g.pct == 82, "cell %d mV %d%%", g.mv, g.pct);
    CHECK(!g.discharging && g.charging && !g.full, "charging on USB");
    /* Unplugged, the frame awake on the cell. */
    fos_gauge_decode(3900, 61, -120, FOS_GAUGE_STATUS_BATTPRES | FOS_GAUGE_STATUS_DSG, &g);
    CHECK(g.discharging && !g.charging && g.current_ma == -120, "discharging %d mA", g.current_ma);
    /* On the cell and idle, or just woken from a deep sleep: the gauge has
     * relaxed and DSG is clear, but the current comes out of the cell. The
     * Sticky took this for USB and stayed up all night (2026-12-19). */
    fos_gauge_decode(3850, 55, -22, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(g.discharging && !g.charging, "relaxed on the cell, 22 mA out: discharging");
    /* Within the dead band: the cell gives nothing, as on USB. */
    fos_gauge_decode(4190, 100, -2, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(!g.discharging, "2 mA out is noise, not the cell running the board");
    /* On input or not. */
    fos_gauge_decode(3850, 55, -22, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(!fos_gauge_on_input(&g, false), "22 mA out of a relaxed gauge is the cell");
    fos_gauge_decode(3900, 61, -120, FOS_GAUGE_STATUS_BATTPRES | FOS_GAUGE_STATUS_DSG, &g);
    CHECK(!fos_gauge_on_input(&g, false), "DISCHARGE mode is the cell");
    fos_gauge_decode(4050, 82, 180, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(fos_gauge_on_input(&g, true), "charging is the input, just woken or not");
    fos_gauge_decode(4190, 100, 0, FOS_GAUGE_STATUS_BATTPRES | FOS_GAUGE_STATUS_FC, &g);
    CHECK(fos_gauge_on_input(&g, false), "full and quiet, awake a while: USB");
    /* Just woken from a sleep on the cell, the gauge still reporting the
     * sleep's microamps: the cell, or the wake check stays up. */
    CHECK(!fos_gauge_on_input(&g, true), "quiet just after a sleep on the cell: still the cell");
    fos_gauge_decode(3850, 55, 1, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(!fos_gauge_on_input(&g, true), "1 mA in is noise");
    CHECK(!g.charging, "1 mA in is not charging");
    /* Full on USB: neither charging nor discharging, and not "on battery". */
    fos_gauge_decode(4190, 100, 0, FOS_GAUGE_STATUS_BATTPRES | FOS_GAUGE_STATUS_FC, &g);
    CHECK(!g.discharging && !g.charging && g.full, "full on USB");
    /* No cell connected: the board reads like one without a battery. */
    fos_gauge_decode(3300, 50, 0, 0, &g);
    CHECK(!g.present && g.mv == 0 && g.pct == -1, "no cell is no battery: %d mV %d%%", g.mv, g.pct);
    CHECK(!g.discharging && !g.charging, "no cell, no flags");
    /* A gauge that has not read the cell yet (0 V), or a soc past 100. */
    fos_gauge_decode(0, 0, 0, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(g.pct == -1, "0 V is no reading");
    fos_gauge_decode(3700, 200, 0, FOS_GAUGE_STATUS_BATTPRES, &g);
    CHECK(g.pct == -1, "soc 200 is no reading");
}

static void test_gauge_decode_cw2017(void)
{
    fos_gauge_status_t g;
    /* 0x3200 = 12800 steps of 312.5 uV: 4000 mV; 77 %, charging. */
    fos_gauge_decode_cw2017(0x32, 0x00, 77, true, &g);
    CHECK(g.present && g.mv == 4000 && g.pct == 77, "cell %d mV %d%%", g.mv, g.pct);
    CHECK(g.charging && !g.discharging && !g.full && g.current_ma == 0, "charging");
    /* The top two bits of the high byte are not the voltage's. */
    fos_gauge_decode_cw2017(0xF2, 0xF8, 40, false, &g);
    CHECK(g.mv == 4078 && g.discharging && !g.charging, "on battery %d mV", g.mv);
    CHECK(!fos_gauge_on_input(&g, false), "its pin low is the cell, as it always was");
    /* No reading yet, and a soc past 100. */
    fos_gauge_decode_cw2017(0x00, 0x00, 0, false, &g);
    CHECK(!g.present && g.pct == -1 && !g.discharging, "0 V is no cell");
    fos_gauge_decode_cw2017(0x32, 0x00, 101, false, &g);
    CHECK(g.pct == -1, "soc 101 is no reading");
    CHECK(fos_gauge_cw2017_running(0x0D) && fos_gauge_cw2017_running(0x0F), "running versions");
    CHECK(!fos_gauge_cw2017_running(0xA0) && !fos_gauge_cw2017_running(0x00), "starting or absent");
}

static void test_gauge_decode_axp2101(void)
{
    fos_gauge_status_t g;
    const uint8_t batt = FOS_AXP2101_STATUS1_BATTERY, vbus = FOS_AXP2101_STATUS1_VBUS_GOOD;
    /* USB in, constant-current charge (direction 01, state 010), 3987 mV
     * (0x0F93), 64 %. */
    fos_gauge_decode_axp2101(batt | vbus, (1u << 5) | 0x02, 0x0F, 0x93, 64, &g);
    CHECK(g.present && g.mv == 3987 && g.pct == 64, "cell %d mV %d%%", g.mv, g.pct);
    CHECK(g.charging && !g.discharging && !g.full, "charging on USB");
    CHECK(g.current_ma == 0, "the AXP2101 reports no current");
    /* Unplugged, the frame on the cell (direction 10, state 101). */
    fos_gauge_decode_axp2101(batt, (2u << 5) | 0x05, 0x0E, 0xD8, 47, &g);
    CHECK(g.discharging && !g.charging && !g.full && g.mv == 3800, "on battery %d mV", g.mv);
    /* Full on USB: standby, charge done; neither charging nor on battery. */
    fos_gauge_decode_axp2101(batt | vbus, 0x04, 0x10, 0x5E, 100, &g);
    CHECK(!g.discharging && !g.charging && g.full && g.pct == 100, "full on USB");
    /* It sees VBUS itself: on USB even just after a sleep on the cell. */
    CHECK(fos_gauge_on_input(&g, true), "VBUS seen is the input, just woken or not");
    /* USB in but topping up from the cell under load: still not on battery. */
    fos_gauge_decode_axp2101(batt | vbus, (2u << 5) | 0x03, 0x0F, 0xA0, 80, &g);
    CHECK(!g.discharging && !g.charging, "USB in is not on battery");
    /* No cell: reads like a board without a battery, whatever the ADC says. */
    fos_gauge_decode_axp2101(vbus, 0x05, 0x0F, 0xA0, 80, &g);
    CHECK(!g.present && g.mv == 0 && g.pct == -1, "no cell is no battery: %d mV %d%%", g.mv, g.pct);
    CHECK(!g.discharging && !g.charging && !g.full, "no cell, no flags");
    /* The reserved high bits of REG34 are not voltage. */
    fos_gauge_decode_axp2101(batt, 0, 0xEF, 0x93, 50, &g);
    CHECK(g.mv == 3987, "masked VBAT %d mV", g.mv);
    /* An ADC not sampled yet (0 V), or a percentage past 100. */
    fos_gauge_decode_axp2101(batt, 0, 0x00, 0x00, 0, &g);
    CHECK(g.pct == -1, "0 V is no reading");
    fos_gauge_decode_axp2101(batt, 0, 0x0F, 0x00, 255, &g);
    CHECK(g.pct == -1, "soc 255 is no reading");
}

static void test_climate_decode(void)
{
    /* Sensirion's own CRC example: 0xBEEF -> 0x92. */
    const uint8_t beef[2] = {0xBE, 0xEF};
    CHECK(fos_climate_crc8(beef, 2) == 0x92, "crc of 0xBEEF is 0x%02x", fos_climate_crc8(beef, 2));
    /* 0x6666 is 25.00 C, 0x72B0 50.00 %RH (T = -45 + 175 t/65535,
     * RH = -6 + 125 h/65535). */
    const uint8_t room[6] = {0x66, 0x66, 0x93, 0x72, 0xB0, 0xDC};
    int t = 0, rh = 0;
    CHECK(fos_climate_decode(room, &t, &rh), "room reading decodes");
    CHECK(t == 2500, "25.00 C, got %d", t);
    CHECK(rh == 5000, "50.00 %%, got %d", rh);
    /* The ends of the range: -45 C and humidity clamped to 0 %, +130 C and 100 %. */
    const uint8_t low[6] = {0x00, 0x00, 0x81, 0x00, 0x00, 0x81};
    CHECK(fos_climate_decode(low, &t, &rh) && t == -4500 && rh == 0, "low end %d / %d", t, rh);
    const uint8_t high[6] = {0xFF, 0xFF, 0xAC, 0xFF, 0xFF, 0xAC};
    CHECK(fos_climate_decode(high, &t, &rh) && t == 13000 && rh == 10000, "high end %d / %d", t, rh);
    /* A garbled byte fails its CRC and changes nothing. */
    uint8_t bad[6];
    memcpy(bad, room, sizeof(bad));
    bad[1] ^= 0x01;
    t = rh = 7;
    CHECK(!fos_climate_decode(bad, &t, &rh), "a bad temperature CRC is refused");
    CHECK(t == 7 && rh == 7, "outputs untouched on a bad CRC");
    memcpy(bad, room, sizeof(bad));
    bad[5] ^= 0x80;
    CHECK(!fos_climate_decode(bad, &t, &rh), "a bad humidity CRC is refused");
    /* Either output may be left out. */
    CHECK(fos_climate_decode(room, NULL, &rh) && rh == 5000, "temperature not wanted");
    CHECK(fos_climate_decode(room, &t, NULL) && t == 2500, "humidity not wanted");
}

/* The QMI8658 at +/-4 g: int16 little-endian, 8192 counts a g. */
static void test_imu_decode(void)
{
    int x = 1, y = 1, z = 1;
    const uint8_t flat[6] = {0x00, 0x00, 0x00, 0x00, 0x00, 0x20}; /* z = 8192 */
    fos_imu_decode(flat, &x, &y, &z);
    CHECK(x == 0 && y == 0 && z == 1000, "flat on its back: %d %d %d", x, y, z);
    const uint8_t tilted[6] = {0x00, 0xF0, 0x00, 0x10, 0xFF, 0x7F}; /* -4096, 4096, 32767 */
    fos_imu_decode(tilted, &x, &y, &z);
    CHECK(x == -500 && y == 500 && z == 3999, "signs and range: %d %d %d", x, y, z);
    fos_imu_decode(flat, NULL, NULL, &z);
    CHECK(z == 1000, "an axis left out");
    /* The LSM6DS3TR-C at +/-4 g sends the same: 0.122 mg a step. */
    CHECK(strcmp(fos_imu_board_axes("seeed_reterminal_sticky"), "x=x,y=y,z=z") != 0, "the Sticky has a map");
    CHECK(strcmp(fos_imu_board_axes("waveshare_esp32_s3_touch_amoled_1_75"), "x=x,y=y,z=z") != 0, "so does the AMOLED");
    CHECK(strcmp(fos_imu_board_axes("waveshare_esp32_s3_touch_amoled_2_06"), "x=x,y=y,z=z") != 0, "and the 2.06\"");
    CHECK(strcmp(fos_imu_board_axes("no_such_board"), "x=x,y=y,z=z") == 0, "a board not listed reads the chip's axes");
    CHECK(strcmp(fos_imu_board_axes(NULL), "x=x,y=y,z=z") == 0, "nor does no board");
}

/* A BQ27220 profile's blocks: the checksum MACDataSum() takes (0xFF less the
 * address's and the bytes' sum, as Espressif's driver and the TRM write it)
 * and the Design Capacity a profile writes. */
static void test_bq27220_profile(void)
{
    static const uint8_t design[] = {0x9f, 0x92, 2, 0x00, 0x41};
    CHECK(fos_bq27220_block_sum(design) == 0x8d, "Design Capacity 65: sum %02x", fos_bq27220_block_sum(design));
    static const uint8_t wraps[] = {0xbd, 0x92, 4, 0x10, 0x33, 0x0f, 0xa2};
    CHECK(fos_bq27220_block_sum(wraps) == (uint8_t)(0xff - (0xbd + 0x92 + 0x10 + 0x33 + 0x0f + 0xa2)),
          "the sum wraps at a byte");
    static const uint8_t one[] = {0x68, 0x92, 1, 20};
    CHECK(fos_bq27220_block_sum(one) == (uint8_t)(0xff - (0x68 + 0x92 + 20)), "one byte");

    static const uint8_t profile[] = {
        0x68, 0x92, 1, 20,
        0x9b, 0x92, 6, 0x0d, 0x13, 0x00, 0x41, 0x01, 0x2c,
        0, 0, 0,
    };
    CHECK(fos_bq27220_profile_design(profile) == 300, "design %d", fos_bq27220_profile_design(profile));
    static const uint8_t alone[] = {0x9f, 0x92, 2, 0x0b, 0xb8, 0, 0, 0};
    CHECK(fos_bq27220_profile_design(alone) == 3000, "a block of Design Capacity alone");
    static const uint8_t half[] = {0x9b, 0x92, 5, 0x0d, 0x13, 0x00, 0x41, 0x01, 0, 0, 0};
    CHECK(fos_bq27220_profile_design(half) == -1, "half of it is none");
    static const uint8_t without[] = {0x68, 0x92, 1, 20, 0, 0, 0};
    CHECK(fos_bq27220_profile_design(without) == -1, "a profile without it");
    CHECK(fos_bq27220_profile_design(NULL) == -1, "no profile");
}

int main(void)
{
    test_imu_decode();
    test_charger_decode();
    test_rtc_decode_and_encode();
    test_rtc_pcf85063();
    test_gauge_decode();
    test_gauge_decode_axp2101();
    test_gauge_decode_cw2017();
    test_bq27220_profile();
    test_climate_decode();
    printf("%s: %d checks, %d failures\n", g_failures ? "FAILED" : "ok", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
