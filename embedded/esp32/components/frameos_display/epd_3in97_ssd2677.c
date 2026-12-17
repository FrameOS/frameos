/* The reTerminal Sticky's SSD2677 glass: the probe that tells it from the
 * SSD1677 boards, and its driver (epd_3in97_ssd2677.h). */
#include "epd_3in97_ssd2677.h"

#include <string.h>

#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "DEV_Config.h"
#include "EPD_Waveform.h"
#include "epd_probe.h"

static const char *TAG = "ssd2677";

#define SSD2677_WIDTH 800
#define SSD2677_HEIGHT 480
#define SSD2677_ROW_BYTES (SSD2677_WIDTH / 8)

/* Commands. */
#define SSD2677_POF 0x02
#define SSD2677_PON 0x04
#define SSD2677_DSLP 0x07
#define SSD2677_DTM1 0x10
#define SSD2677_DRF 0x12
#define SSD2677_LUT 0x20
#define SSD2677_PLL 0x30
#define SSD2677_PTLW 0x83
#define SSD2677_REV 0x70
#define SSD2677_CCSET 0xE0
#define SSD2677_TSSET 0xE6
#define SSD2677_LOAD 0xA5

/* ---- The probe ---------------------------------------------------------- */

/* What the boot before a deep sleep found: -1 not probed. */
RTC_DATA_ATTR static int8_t s_kept = -1;

/* The level BUSY rests at once the reset is over: steady for 20 ms within
 * 200 ms, and driven (a pull the other way does not move it). -1 otherwise.
 * After the reset the SSD2677 raises it within ~6 ms, the SSD1677 lowers it
 * within 2 (ESPHome's epaper_spi_sticky.cpp, after Seeed's Driver_Sticky_Auto);
 * the pull test is SolarOS's (src/drivers/epd_sticky_identify.c), so a line
 * nobody drives is never taken for an SSD1677. */
static int busy_idle(int busy)
{
    if (busy < 0) return -1;
    int level = gpio_get_level((gpio_num_t)busy);
    int steady = 0;
    for (int waited = 0; waited < 200 && steady < 20; waited += 2) {
        fos_epd_probe_wait_ms(2);
        int now = gpio_get_level((gpio_num_t)busy);
        steady = now == level ? steady + 2 : 0;
        level = now;
    }
    if (steady < 20) return -1;
    gpio_set_pull_mode((gpio_num_t)busy, level ? GPIO_PULLDOWN_ONLY : GPIO_PULLUP_ONLY);
    fos_epd_probe_wait_ms(1);
    bool driven = gpio_get_level((gpio_num_t)busy) == level;
    gpio_set_pull_mode((gpio_num_t)busy, GPIO_FLOATING);
    return driven ? level : -1;
}

bool fos_ssd2677_detect(int sck, int mosi, int cs, int dc, int rst, int busy, int pwr)
{
    if (s_kept >= 0) return s_kept == 1;
    if (sck < 0 || mosi < 0 || cs < 0 || dc < 0 || rst < 0) return false;
    const fos_epd_probe_pins_t pins = {sck, mosi, cs, dc, rst, busy};
    fos_epd_probe_take(&pins);
    if (pwr >= 0) {
        /* Unpowered, the controller answers nothing at all. Left on: the
         * panel's driver keeps it on. */
        gpio_hold_dis((gpio_num_t)pwr);
        gpio_set_direction((gpio_num_t)pwr, GPIO_MODE_OUTPUT);
        gpio_set_level((gpio_num_t)pwr, 1);
        fos_epd_probe_wait_ms(100);
    }
    /* Seeed's reset for this panel: 20 ms low, then 10 ms before the read. */
    fos_epd_probe_reset(&pins, 20);
    fos_epd_probe_wait_ms(10);
    uint8_t rev[3] = {0};
    fos_epd_probe_read(&pins, SSD2677_REV, rev, sizeof(rev));
    int idle = busy_idle(busy);
    fos_epd_probe_release(&pins);
    bool ssd2677 = fos_ssd2677_verdict(rev, sizeof(rev), idle);
    if (fos_ssd2677_answered(rev, sizeof(rev)) && idle == 0) {
        ESP_LOGW(TAG, "glass: REV says SSD2677 but BUSY rests low as an SSD1677's: the register wins");
    }
    ESP_LOGW(TAG, "glass: REV %02x %02x %02x, BUSY rests %s: %s", rev[0], rev[1], rev[2],
             idle == 1 ? "high" : idle == 0 ? "low" : "undriven", ssd2677 ? FOS_SSD2677_PANEL : "EPD_3in97");
    s_kept = ssd2677 ? 1 : 0;
    return ssd2677;
}

/* ---- The driver --------------------------------------------------------- */

static bool (*s_read_temperature)(int *celsius) = NULL;
static bool s_powered = false; /* PON since the last POF */
static bool s_pending = false; /* a partial update's waveform is running */

/* The pulse waveform (epd_3in97_ssd2677.h). */
static bool s_pulse = false;          /* partial updates pulse */
static bool s_pulse_running = false;  /* the waveform running is a pulse, counted when it ends */
static bool s_pulses_known = false;   /* s_pulses' targets start from what the glass shows */
static fos_ssd2677_pulses_t s_pulses;
/* The last pulse's rectangle (byte columns, rows of the frame): its pixels
 * that finished go back to held in the next one's. Not yet: the controller's
 * RAM holds no mask, and the first pulse sends the whole glass. */
static bool s_window_valid = false;
static size_t s_win_x0, s_win_x1, s_win_y0, s_win_y1;
/* The controller's RAM holds the next pulse's rectangle as it is: no target
 * turned and no pixel finished since it was sent, so the pulse is its start
 * alone, as SolarOS runs it (a full rectangle is 96 KB, longer on the bus
 * than the pulse it starts). */
static bool s_mask_sent = false;
/* A pulse the controller did not take or did not end, until the full refresh
 * that answers it (fos_ssd2677_pulse_failed); and how many in a row. */
static bool s_pulse_failed = false;
static uint8_t s_pulse_fails = 0;
#define PULSE_FAILS 3
static int64_t s_pulse_started_us = 0;
static int64_t s_pulse_us = 60000; /* the last pulse's length */

void fos_ssd2677_set_temperature_source(bool (*read_celsius)(int *celsius))
{
    s_read_temperature = read_celsius;
}

static void ssd_command(UBYTE command)
{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(command);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void ssd_send(UBYTE command, const UBYTE *data, int len)
{
    ssd_command(command);
    for (int i = 0; i < len; i++) {
        DEV_Digital_Write(EPD_DC_PIN, 1);
        DEV_Digital_Write(EPD_CS_PIN, 0);
        DEV_SPI_WriteByte(data[i]);
        DEV_Digital_Write(EPD_CS_PIN, 1);
    }
}

static void ssd_byte(UBYTE command, UBYTE value)
{
    ssd_send(command, &value, 1);
}

/* BUSY is low while the controller works. */
static void ssd_wait(void)
{
    DEV_Busy_Wait("ssd2677", 0, 10);
}

/* The controller did not take a pulse (BUSY never fell) or did not end it
 * (BUSY low after 2 s): it is not counted, as SolarOS counts none, and no
 * pulse follows it. Where the glass is nobody knows, so the display layer
 * puts the picture there with the panel's own full refresh
 * (fos_ssd2677_pulse_failed), whose reset is also what a stuck controller
 * gets. Pulses go on after it, until three have failed with none run
 * between: then the frame is on the panel's own partial updates until it
 * starts again (SolarOS leaves its pulse mode at the first). */
static void pulse_fail(void)
{
    s_pulse_fails++;
    ESP_LOGW(TAG, "pulse: BUSY did not answer (%u of %u); a stock refresh next", s_pulse_fails, PULSE_FAILS);
    s_pulse = false;
    s_pulse_failed = true;
    s_pulses_known = false;
    s_mask_sent = false;
}

/* A pulse's end, to the fraction of a millisecond: a tick is 10 ms here, a
 * sixth of a pulse. Asleep in ticks until about the last pulse's length,
 * then a short poll. False: it did not end. */
#define PULSE_END_US 2000000
static bool pulse_wait(void)
{
    int64_t deadline = s_pulse_started_us + PULSE_END_US;
    while (!DEV_Digital_Read(EPD_BUSY_PIN)) {
        int64_t now = esp_timer_get_time();
        if (now > deadline) return false;
        if (s_pulse_started_us + s_pulse_us - now > 12000) vTaskDelay(1);
        else esp_rom_delay_us(200);
    }
    s_pulse_us = esp_timer_get_time() - s_pulse_started_us;
    return true;
}

/* The partial update started last, waited for before the panel's next use:
 * the render task takes taps while the glass changes. A pulse that ran is
 * counted (one fewer for every pixel it drove), and a pixel it finished goes
 * back to held in the next one's rectangle. */
static void ssd_finish(void)
{
    if (!s_pending) return;
    s_pending = false;
    if (!s_pulse_running) {
        ssd_wait();
        return;
    }
    s_pulse_running = false;
    if (!pulse_wait()) {
        pulse_fail();
        return;
    }
    s_pulse_fails = 0;
    if (fos_ssd2677_pulses_advance(&s_pulses)) s_mask_sent = false;
}

static void ssd_power_on(void)
{
    if (s_powered) return;
    ssd_command(SSD2677_PON);
    ssd_wait();
    s_powered = true;
}

static void ssd_power_off(void)
{
    ssd_finish();
    if (!s_powered) return;
    ssd_byte(SSD2677_POF, 0x00);
    ssd_wait();
    s_powered = false;
}

/* Seeed's init for the panel: each command, the length of its data and the
 * data. TRES addresses 800 sources and 680 gates, of which the glass is the
 * first 480. */
static const UBYTE k_init[] = {
    0x06, 4, 0x0F, 0x8B, 0x93, 0xC1, /* booster soft start */
    0xE7, 1, 0xC1,
    SSD2677_PLL, 1, 0x08,            /* frame rate: the factory's */
    0x50, 1, 0x77,                   /* VCOM and data interval */
    0x62, 8, 0x76, 0x76, 0x76, 0x5A, 0x9D, 0x8A, 0x76, 0x62,
    0x61, 4, 0x03, 0x20, 0x02, 0xA8, /* resolution: 800 x 680 */
    0xE0, 1, 0x10,
    0x65, 4, 0x00, 0x00, 0x00, 0x00, /* gate start */
    0xE9, 1, 0x01,
};

int fos_ssd2677_init(void)
{
    ssd_finish();
    s_powered = false;
    /* The reset loses the pulse waveform and the masks: nothing is owed
     * until the partial init loads it again (a full refresh draws the
     * picture whole). */
    s_pulse = false;
    s_window_valid = false;
    s_mask_sent = false;
    s_pulses_known = false;
    s_pulses.x0 = s_pulses.x1 = s_pulses.y0 = s_pulses.y1 = 0;
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(10);
    ssd_wait();
    static const UBYTE psr[] = {0x2F, 0x0E};
    ssd_send(0x00, psr, sizeof(psr)); /* panel setting */
    ssd_wait();
    for (size_t i = 0; i < sizeof(k_init); i += 2 + k_init[i + 1]) ssd_send(k_init[i], &k_init[i + 2], k_init[i + 1]);
    ssd_wait();
    return 0;
}

/* The OTP waveform for what comes next, by the board's temperature. */
static void ssd_load_waveform(bool partial)
{
    int celsius = 25;
    if (s_read_temperature && !s_read_temperature(&celsius)) celsius = 25;
    ssd_byte(SSD2677_CCSET, 0x12); /* the temperature is ours */
    ssd_byte(SSD2677_TSSET, fos_ssd2677_waveform(celsius, partial));
    ssd_command(SSD2677_LOAD);
    ssd_wait();
    DEV_Delay_ms(10);
}

/* The picture as the controller's stream, its bottom row first (the glass
 * is mounted so: the SSD1677 boards write their rows upwards too). `image`
 * NULL: every pixel `fill`. */
#define SSD2677_CHUNK_ROWS 2
static void ssd_stream(const uint8_t *image, const uint8_t *previous, uint8_t fill)
{
    static uint8_t out[SSD2677_CHUNK_ROWS * SSD2677_ROW_BYTES * 2];
    uint8_t blank[SSD2677_ROW_BYTES];
    if (!image) memset(blank, fill, sizeof(blank));
    ssd_command(SSD2677_DTM1);
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    size_t at = 0;
    for (int y = SSD2677_HEIGHT - 1; y >= 0; y--) {
        size_t row = (size_t)y * SSD2677_ROW_BYTES;
        fos_ssd2677_pack_row(image ? image + row : blank, previous ? previous + row : NULL, out + at,
                             SSD2677_ROW_BYTES);
        at += 2 * SSD2677_ROW_BYTES;
        if (at == sizeof(out) || y == 0) {
            DEV_SPI_Write_nByte(out, (uint32_t)at);
            at = 0;
        }
    }
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/* A full refresh, waited for: init, then this, then sleep. */
static void ssd_full(const uint8_t *image, uint8_t fill)
{
    ssd_finish();
    s_pulse_failed = false; /* this is the refresh a failed pulse asks for */
    ssd_load_waveform(false);
    ssd_stream(image, NULL, fill);
    ssd_power_on();
    ssd_byte(SSD2677_PLL, fos_ssd2677_frame_rate(false));
    ssd_byte(SSD2677_DRF, 0x00);
    ssd_wait();
    ssd_power_off();
}

static bool pulses_on(void);

void fos_ssd2677_display(uint8_t *image)
{
    ssd_full(image, 0xFF);
    /* With the pulse waveform, pulses go on at once (frameos_display.c keeps
     * the panel up). Every pixel is deep now; and the stream above left the
     * controller's RAM holding each pixel as itself twice (00 or 11, which a
     * pulse holds), which a reset with the supply on keeps or clears to a
     * held code, so the first pulse sends only its own rectangle, not a held
     * one over the whole glass (80 ms). */
    if (!pulses_on()) return;
    memset(s_pulses.deep, 0xFF, SSD2677_ROW_BYTES * SSD2677_HEIGHT);
    fos_ssd2677_partial_init();
    s_win_x0 = SSD2677_ROW_BYTES;
    s_win_y0 = SSD2677_HEIGHT;
    s_win_x1 = s_win_y1 = 0;
    s_window_valid = true;
}

void fos_ssd2677_clear(void)
{
    ssd_full(NULL, 0xFF);
}

/* The pulses' targets, counts and deep pixels, in PSRAM: 336 KB, taken the
 * first time the frame pulses and kept. Every pixel deep: the first picture
 * after a boot is a full refresh. */
static bool pulses_ready(void)
{
    if (s_pulses.target) return true;
    size_t n = (size_t)SSD2677_ROW_BYTES * SSD2677_HEIGHT;
    uint8_t *mem = heap_caps_malloc(n * (2 + FOS_SSD2677_PULSE_PLANES), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!mem) {
        ESP_LOGW(TAG, "pulse: no room for the pulse counts; stock partial updates");
        return false;
    }
    s_pulses.target = mem;
    for (int b = 0; b < FOS_SSD2677_PULSE_PLANES; b++) s_pulses.left[b] = mem + n * (size_t)(1 + b);
    s_pulses.deep = mem + n * (1 + FOS_SSD2677_PULSE_PLANES);
    memset(s_pulses.deep, 0xFF, n);
    s_pulses.row_bytes = SSD2677_ROW_BYTES;
    s_pulses.rows = SSD2677_HEIGHT;
    return true;
}

/* The frame pulses: its waveform, the room for the counts, and a controller
 * that takes pulses (pulse_fail). */
static bool pulses_on(void)
{
    return s_pulse_fails < PULSE_FAILS && EPD_Waveform() == EPD_WAVEFORM_PULSE && pulses_ready();
}

volatile uint8_t fos_ssd2677_pulse_profile[4] = {
    [FOS_PULSE_WHITE] = FOS_SSD2677_PULSE_DRIVES,
    [FOS_PULSE_BLACK] = FOS_SSD2677_PULSE_DRIVES,
    [FOS_PULSE_FIRST] = FOS_SSD2677_PULSE_FIRST,
    [FOS_PULSE_FRAMES] = FOS_SSD2677_PULSE_FRAMES,
};
static uint8_t s_lut_frames = 0; /* the frames of the waveform in the controller */

void fos_ssd2677_pulse_profile_from_options(void)
{
    fos_ssd2677_pulse_profile[FOS_PULSE_WHITE] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_WHITE);
    fos_ssd2677_pulse_profile[FOS_PULSE_BLACK] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_BLACK);
    fos_ssd2677_pulse_profile[FOS_PULSE_FIRST] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_FIRST);
    fos_ssd2677_pulse_profile[FOS_PULSE_FRAMES] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_FRAMES);
}

void fos_ssd2677_partial_init(void)
{
    fos_ssd2677_init();
    s_pulse_running = false;
    s_pulse = pulses_on();
    if (!s_pulse) {
        ssd_load_waveform(true);
        return;
    }
    /* The reset above let go of the factory waveform; the panel setting
     * keeps the OTP's voltages (SolarOS: PSR's LUT_EN stays 0). */
    uint8_t lut[FOS_SSD2677_PULSE_LUT_BYTES];
    uint8_t frames = fos_ssd2677_pulse_profile[FOS_PULSE_FRAMES];
    fos_ssd2677_pulse_lut(lut, frames);
    s_lut_frames = frames;
    ssd_send(SSD2677_LUT, lut, sizeof(lut));
    ssd_byte(SSD2677_PLL, fos_ssd2677_frame_rate(true));
    s_window_valid = false;
    s_pulses_known = false;
}

/* The next pulse, started and not waited for: the rectangle of what has
 * pulses left (with the last pulse's, whose finished pixels go back to held,
 * or the whole glass the first time), each pixel in it towards its target or
 * held, unless the controller holds that rectangle already (s_mask_sent).
 * Rows in eights, as SolarOS sends them. */
static void pulse_start(void)
{
    if (!s_pulse || !fos_ssd2677_pulses_owed(&s_pulses)) return;
    if (!s_mask_sent) {
        size_t ax0 = s_pulses.x0, ax1 = s_pulses.x1;
        size_t ay0 = s_pulses.y0 & ~(size_t)7, ay1 = (s_pulses.y1 + 7) & ~(size_t)7;
        size_t x0 = 0, x1 = SSD2677_ROW_BYTES, y0 = 0, y1 = SSD2677_HEIGHT;
        if (s_window_valid) {
            x0 = ax0 < s_win_x0 ? ax0 : s_win_x0;
            x1 = ax1 > s_win_x1 ? ax1 : s_win_x1;
            y0 = ay0 < s_win_y0 ? ay0 : s_win_y0;
            y1 = ay1 > s_win_y1 ? ay1 : s_win_y1;
        }
        /* The window in the controller's terms: sources in pixels, gates
         * counted from the frame's bottom row (the glass is mounted so:
         * ssd_stream). */
        uint16_t xs = (uint16_t)(x0 * 8), xe = (uint16_t)(x1 * 8 - 1);
        uint16_t ys = (uint16_t)(SSD2677_HEIGHT - y1), ye = (uint16_t)(SSD2677_HEIGHT - 1 - y0);
        const UBYTE ptlw[] = {xs >> 8, xs & 0xFF, xe >> 8, xe & 0xFF, ys >> 8, ys & 0xFF, ye >> 8, ye & 0xFF, 0x01};
        ssd_send(SSD2677_PTLW, ptlw, sizeof(ptlw));
        static uint8_t out[SSD2677_CHUNK_ROWS * SSD2677_ROW_BYTES * 2];
        size_t row_out = 2 * (x1 - x0), at = 0;
        ssd_command(SSD2677_DTM1);
        DEV_Digital_Write(EPD_DC_PIN, 1);
        DEV_Digital_Write(EPD_CS_PIN, 0);
        for (size_t y = y1; y-- > y0;) {
            fos_ssd2677_pulses_row(&s_pulses, y, x0, x1, out + at);
            at += row_out;
            if (at + row_out > sizeof(out) || y == y0) {
                DEV_SPI_Write_nByte(out, (uint32_t)at);
                at = 0;
            }
        }
        DEV_Digital_Write(EPD_CS_PIN, 1);
        s_win_x0 = ax0;
        s_win_x1 = ax1;
        s_win_y0 = ay0;
        s_win_y1 = ay1;
        s_window_valid = true;
        s_mask_sent = true;
    }
    ssd_power_on();
    ssd_byte(SSD2677_PLL, fos_ssd2677_frame_rate(true));
    ssd_byte(SSD2677_DRF, 0x00);
    s_pulse_started_us = esp_timer_get_time();
    /* Under way once BUSY falls, within 50 ms (SolarOS's wait) or not at
     * all. Not looked at for 10 ms (a flash erase elsewhere stops both cores
     * for longer than a pulse): it may have come and gone, and is taken as
     * run, as every pulse was before this check. */
    for (int64_t seen = s_pulse_started_us; DEV_Digital_Read(EPD_BUSY_PIN);) {
        int64_t now = esp_timer_get_time();
        if (now - seen >= 10000) break;
        if (now - s_pulse_started_us >= 50000) {
            pulse_fail();
            return;
        }
        seen = now;
        esp_rom_delay_us(100);
    }
    s_pending = true;
    s_pulse_running = true;
}

bool fos_ssd2677_pulsing(void)
{
    return s_pulse;
}

bool fos_ssd2677_pulse_failed(void)
{
    bool failed = s_pulse_failed;
    s_pulse_failed = false;
    return failed;
}

bool fos_ssd2677_pulses_due(void)
{
    return s_pulse && (s_pending || fos_ssd2677_pulses_owed(&s_pulses));
}

void fos_ssd2677_pulse_step(void)
{
    if (!s_pulse) return;
    /* The glass is still on the last one; past its time, ssd_finish says so. */
    if (s_pending && !DEV_Digital_Read(EPD_BUSY_PIN) && esp_timer_get_time() - s_pulse_started_us < PULSE_END_US) {
        return;
    }
    ssd_finish();
    pulse_start();
}

void fos_ssd2677_pulse_drain(void)
{
    /* At most every pixel's whole budget, and then some. */
    for (unsigned i = 0; i <= 2 * FOS_SSD2677_PULSE_MAX_DRIVES && fos_ssd2677_pulses_due(); i++) {
        ssd_finish();
        pulse_start();
    }
    ssd_finish();
}

/* A partial update against the picture on the glass, not waited for: with
 * the pulse waveform, the new picture's targets and the next pulse. */
void fos_ssd2677_partial_show(uint8_t *image, uint8_t *previous)
{
    ssd_finish();
    /* A pulse failed: the display layer's stock refresh draws this picture. */
    if (s_pulse_failed) return;
    volatile uint8_t *profile = fos_ssd2677_pulse_profile;
    /* A new frame count from the console: the waveform again (a reset). */
    if (s_pulse && s_lut_frames != profile[FOS_PULSE_FRAMES]) fos_ssd2677_partial_init();
    if (s_pulse) {
        if (!s_pulses_known) {
            fos_ssd2677_pulses_reset(&s_pulses, previous ? previous : image);
            s_pulses_known = true;
            s_mask_sent = false;
        }
        if (fos_ssd2677_pulses_retarget(&s_pulses, image, profile[FOS_PULSE_WHITE], profile[FOS_PULSE_BLACK],
                                        profile[FOS_PULSE_FIRST])) {
            s_mask_sent = false;
        }
        pulse_start();
        return;
    }
    ssd_stream(image, previous, 0xFF);
    ssd_power_on();
    ssd_byte(SSD2677_PLL, fos_ssd2677_frame_rate(true));
    ssd_byte(SSD2677_DRF, 0x00);
    /* Under way once BUSY falls (a few ms): a command before that is lost. */
    for (int waited = 0; waited < 50 && DEV_Digital_Read(EPD_BUSY_PIN); waited += 10) DEV_Delay_ms(10);
    s_pending = true;
}

/* The analog supply off, the controller awake. */
void fos_ssd2677_rest(void)
{
    ssd_power_off();
}

void fos_ssd2677_sleep(void)
{
    ssd_power_off();
    ssd_byte(SSD2677_DSLP, 0xA5);
}
