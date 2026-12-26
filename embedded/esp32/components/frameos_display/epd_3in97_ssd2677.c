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
#include "nvs.h"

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
#define SSD2677_PSR 0x00
#define SSD2677_PWR 0x01
#define SSD2677_RES 0x61
#define SSD2677_AUTO_VCOM 0x80
#define SSD2677_VCOM_VALUE 0x81
#define SSD2677_VCOM_DC 0x82
/* The OTP's four-grey waveform, at every temperature: dmellok found 0xF1 (a
 * full refresh's in the warm) two-tone, 0xFA four greys in the cold too. */
#define SSD2677_FOUR_GREY 0xFA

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
static int64_t s_powered_us = 0; /* when, for fos_ssd2677_voltages_on_us */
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

/* The grey partial (epd_3in97_ssd2677.h). */
static bool s_custom = false;      /* the controller runs a table of ours from its registers */
static uint32_t s_table_sig = 0;   /* which table it holds, 0: none */
static bool s_grey_running = false; /* the partial running is a grey partial, logged when it ends */
static int64_t s_grey_started_us = 0;
static int s_grey_setup_ms = 0;
static bool s_halftone = false; /* the next grey partial halftones its greys (fos_ssd2677_grey_set_halftone) */
/* The grey partial's pass running (1 or 2), when it began (BUSY fell) and
 * how long each pass ran last: its end is slept towards in ticks and polled
 * for at the last (grey_pass_wait). */
static int s_grey_pass = 0;
static int64_t s_grey_pass_started_us = 0;
static int64_t s_grey_pass_us[3] = {0, 0, 0};
static int s_grey_last[5] = {0, 0, 0, 0, 0}; /* fos_ssd2677_grey_last */
static bool s_band_said = false;   /* out of the waveform's temperatures, said once */
/* VCOM as measured (0: none yet) and whether this power-up tried, kept
 * through deep sleep; the measurement itself in NVS. */
RTC_DATA_ATTR static uint8_t s_vcom_rtc = 0;
RTC_DATA_ATTR static bool s_vcom_tried = false;
#define VCOM_NVS_NAMESPACE "epd_ssd2677"
#define VCOM_NVS_KEY "vcom"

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

/* After a refresh is asked for (DRF), BUSY falls within a few ms, and a
 * command before that is lost: polled for, not slept in ticks of 10 ms. When
 * the refresh began. */
static int64_t busy_fell(void)
{
    int64_t asked = esp_timer_get_time();
    while (DEV_Digital_Read(EPD_BUSY_PIN) && esp_timer_get_time() - asked < 50000) esp_rom_delay_us(100);
    return esp_timer_get_time();
}

/* The grey pass running, to its end: asleep in ticks until about as long as
 * it ran last, then a short poll (a tick is 10 ms, a frame at 85 Hz 12). */
#define GREY_PASS_END_US 3000000
static void grey_pass_wait(void)
{
    int pass = s_grey_pass;
    int64_t started = s_grey_pass_started_us, expect = s_grey_pass_us[pass];
    while (!DEV_Digital_Read(EPD_BUSY_PIN)) {
        int64_t now = esp_timer_get_time();
        if (now - started > GREY_PASS_END_US) {
            ESP_LOGW(TAG, "grey partial: pass %d did not end", pass);
            break;
        }
        if (started + expect - now > 12000) DEV_Delay_ms(10);
        else esp_rom_delay_us(200);
    }
    s_grey_pass_us[pass] = esp_timer_get_time() - started;
    s_grey_last[pass] = (int)(s_grey_pass_us[pass] / 1000);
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
        if (s_grey_running) {
            grey_pass_wait();
            s_grey_running = false;
            s_grey_last[3] = (int)((esp_timer_get_time() - s_grey_started_us) / 1000);
            ESP_LOGI(TAG, "grey partial: %d ms (%d ms to send)", s_grey_last[3], s_grey_setup_ms);
            return;
        }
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
    s_powered_us = esp_timer_get_time();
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
    /* And the registers of the grey partial. */
    s_custom = false;
    s_table_sig = 0;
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

/* An OTP waveform for what comes next, by the code of its temperature. */
static void ssd_latch(uint8_t code)
{
    ssd_byte(SSD2677_CCSET, 0x12); /* the temperature is ours */
    ssd_byte(SSD2677_TSSET, code);
    ssd_command(SSD2677_LOAD);
    ssd_wait();
    DEV_Delay_ms(10);
}

/* The OTP waveform for what comes next, by the board's temperature. */
static void ssd_load_waveform(bool partial)
{
    int celsius = 25;
    if (s_read_temperature && !s_read_temperature(&celsius)) celsius = 25;
    ssd_latch(fos_ssd2677_waveform(celsius, partial));
}

/* The board's temperature for the waveforms' band, read at most every 30 s
 * (the SHT40 takes ~10 ms). 25 without a sensor. */
static int panel_celsius(void)
{
    static int celsius = 25;
    static int64_t read_at = -1;
    int64_t now = esp_timer_get_time();
    if (read_at < 0 || now - read_at > 30000000) {
        int c = 25;
        celsius = s_read_temperature && s_read_temperature(&c) ? c : 25;
        read_at = now;
    }
    return celsius;
}

/* Whether the experimental waveform may run at the board's temperature
 * (its options `temp_min`, `temp_max`): outside, the panel's own. */
static bool in_band(void)
{
    int celsius = panel_celsius();
    int least = EPD_WaveformOption(EPD_WAVEFORM_OPT_TEMP_MIN), most = EPD_WaveformOption(EPD_WAVEFORM_OPT_TEMP_MAX);
    bool in = celsius >= least && celsius <= most;
    if (!in && !s_band_said) {
        ESP_LOGW(TAG, "%s: %d C is outside %d..%d C; the panel's own until it is back", EPD_WaveformId(EPD_Waveform()),
                 celsius, least, most);
    }
    if (in && s_band_said) ESP_LOGI(TAG, "%s: %d C, back in %d..%d C", EPD_WaveformId(EPD_Waveform()), celsius, least, most);
    s_band_said = !in;
    return in;
}

static bool grey_on(void)
{
    return EPD_Waveform() == EPD_WAVEFORM_GREY_PARTIAL;
}

bool fos_ssd2677_grey_on(void)
{
    return grey_on();
}

bool fos_ssd2677_grey_quick(void)
{
    return grey_on() && in_band();
}

void fos_ssd2677_grey_set_halftone(bool on)
{
    s_halftone = on;
}

void fos_ssd2677_grey_last(int out[5])
{
    memcpy(out, s_grey_last, sizeof(s_grey_last));
}

/* VCOM as this controller measured it, from NVS the first time. */
static uint8_t vcom_measured(void)
{
    if (s_vcom_rtc) return s_vcom_rtc;
    nvs_handle_t nvs;
    uint8_t value = 0;
    if (nvs_open(VCOM_NVS_NAMESPACE, NVS_READONLY, &nvs) == ESP_OK) {
        nvs_get_u8(nvs, VCOM_NVS_KEY, &value);
        nvs_close(nvs);
    }
    if (fos_ssd2677_vcom_believed(value)) s_vcom_rtc = value;
    return s_vcom_rtc;
}

uint8_t fos_ssd2677_vcom(void)
{
    return vcom_measured();
}

/* The grey partial's register mode takes no VCOM from the OTP, and without
 * one the blacks lift at every update. The controller measures it (0x80),
 * which takes a few seconds and disturbs the picture: once a device, before
 * a full refresh, which paints over it (dmellok's s26_vcom_before_paint).
 * Leaves the controller freshly initialised. */
static void vcom_before_paint(void)
{
    if (!grey_on() || s_vcom_tried || vcom_measured()) return;
    s_vcom_tried = true;
    int64_t started = esp_timer_get_time();
    if (s_custom) fos_ssd2677_init();
    ssd_latch(SSD2677_FOUR_GREY);
    ssd_power_on();
    ssd_byte(SSD2677_AUTO_VCOM, 0x01);
    DEV_Delay_ms(20);
    ssd_wait();
    uint8_t value = 0;
    int read = DEV_SPI_ReadRegister(SSD2677_VCOM_VALUE, &value, 1);
    value &= 0x7F;
    ssd_power_off();
    /* It paints with the measured value where it used its own now, and its
     * greys come out darker: back to how a reset leaves it. */
    fos_ssd2677_init();
    if (read != 1 || !fos_ssd2677_vcom_believed(value)) {
        ESP_LOGW(TAG, "grey partial: VCOM measured 0x%02x (read %d), not believed; 0x%02x stands in", value, read,
                 FOS_SSD2677_VCOM_FALLBACK);
        return;
    }
    s_vcom_rtc = value;
    nvs_handle_t nvs;
    if (nvs_open(VCOM_NVS_NAMESPACE, NVS_READWRITE, &nvs) == ESP_OK) {
        nvs_set_u8(nvs, VCOM_NVS_KEY, value);
        nvs_commit(nvs);
        nvs_close(nvs);
    }
    ESP_LOGW(TAG, "grey partial: VCOM measured 0x%02x (-%d.%02d V) in %d ms", value, value / 20, (value % 20) * 5,
             (int)((esp_timer_get_time() - started) / 1000));
}

/* From a fresh init into the register mode (dmellok's s26_enter_custom): the
 * panel setting with LUT_EN puts the resolution back to the controller's own,
 * so that goes again after it, and without the power setting a refresh never
 * ends. */
static void enter_custom(void)
{
    static const UBYTE psr[] = {0x2F, 0x8E};
    static const UBYTE res[] = {0x03, 0x20, 0x02, 0xA8};
    static const UBYTE pwr[] = {0x07, 0xF0, 0x2D, 0x50, 0x78, 0x2D}; /* the rails of the stock partial */
    uint8_t vcom = fos_ssd2677_vcom_setting(vcom_measured(), (unsigned)EPD_WaveformOption(EPD_WAVEFORM_OPT_VCOM_OFFSET));
    ssd_latch(0x19);
    ssd_send(SSD2677_PSR, psr, sizeof(psr));
    ssd_wait();
    ssd_send(SSD2677_RES, res, sizeof(res));
    ssd_byte(SSD2677_PLL, 0x05); /* 85 Hz */
    ssd_send(SSD2677_PWR, pwr, sizeof(pwr));
    ssd_byte(SSD2677_VCOM_DC, vcom);
    s_custom = true;
    s_table_sig = 0;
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
    ssd_finish();
    vcom_before_paint();
    if (s_custom) fos_ssd2677_init();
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
    return s_pulse_fails < PULSE_FAILS && EPD_Waveform() == EPD_WAVEFORM_PULSE && pulses_ready() && in_band();
}

volatile uint8_t fos_ssd2677_pulse_profile[5] = {
    [FOS_PULSE_WHITE] = FOS_SSD2677_PULSE_DRIVES,
    [FOS_PULSE_BLACK] = FOS_SSD2677_PULSE_DRIVES,
    [FOS_PULSE_FIRST] = FOS_SSD2677_PULSE_FIRST,
    [FOS_PULSE_FRAMES] = FOS_SSD2677_PULSE_FRAMES,
    [FOS_PULSE_REST] = 0,
};
/* The frames and rest of the waveform in the controller. */
static uint8_t s_lut_frames = 0, s_lut_rest = 0;

void fos_ssd2677_pulse_profile_from_options(void)
{
    fos_ssd2677_pulse_profile[FOS_PULSE_WHITE] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_WHITE);
    fos_ssd2677_pulse_profile[FOS_PULSE_BLACK] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_BLACK);
    fos_ssd2677_pulse_profile[FOS_PULSE_FIRST] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_FIRST);
    fos_ssd2677_pulse_profile[FOS_PULSE_FRAMES] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_FRAMES);
    fos_ssd2677_pulse_profile[FOS_PULSE_REST] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_PULSE_REST);
}

volatile uint8_t fos_ssd2677_grey_profile[5] = {12, 14, 7, 2, 4};

void fos_ssd2677_grey_profile_from_options(void)
{
    fos_ssd2677_grey_profile[FOS_GREY_BLACK] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_GREY_BLACK);
    fos_ssd2677_grey_profile[FOS_GREY_WHITE] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_GREY_WHITE);
    fos_ssd2677_grey_profile[FOS_GREY_WHITEN] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_GREY_WHITEN);
    fos_ssd2677_grey_profile[FOS_GREY_LIGHT] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_GREY_LIGHT);
    fos_ssd2677_grey_profile[FOS_GREY_DARK] = (uint8_t)EPD_WaveformOption(EPD_WAVEFORM_OPT_GREY_DARK);
}

void fos_ssd2677_partial_init(void)
{
    fos_ssd2677_init();
    s_pulse_running = false;
    if (grey_on()) {
        if (in_band()) enter_custom();
        else ssd_load_waveform(true);
        return;
    }
    s_pulse = pulses_on();
    if (!s_pulse) {
        ssd_load_waveform(true);
        return;
    }
    /* The reset above let go of the factory waveform; the panel setting
     * keeps the OTP's voltages (SolarOS: PSR's LUT_EN stays 0). */
    uint8_t lut[FOS_SSD2677_PULSE_LUT_BYTES];
    uint8_t frames = fos_ssd2677_pulse_profile[FOS_PULSE_FRAMES], rest = fos_ssd2677_pulse_profile[FOS_PULSE_REST];
    fos_ssd2677_pulse_lut(lut, frames, rest);
    s_lut_frames = frames;
    s_lut_rest = rest;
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

/* The grey partial's table for a pass, sent unless the controller holds it. */
static void grey_table(int pass, int celsius)
{
    volatile uint8_t *profile = fos_ssd2677_grey_profile;
    const unsigned frames[5] = {profile[0], profile[1], profile[2], profile[3], profile[4]};
    uint8_t t[5];
    fos_ssd2677_grey_times(pass, celsius, frames, t);
    uint32_t sig = 2166136261u ^ (uint32_t)pass;
    for (int i = 0; i < 5; i++) sig = (sig ^ t[i]) * 16777619u;
    if (sig == s_table_sig) return;
    static uint8_t table[FOS_SSD2677_GREY_LUT_BYTES];
    fos_ssd2677_grey_table(table, t, fos_ssd2677_grey_levels(pass));
    ssd_send(SSD2677_LUT, table, sizeof(table));
    s_table_sig = sig;
}

/* dmellok's grey partial (epd_3in97_ssd2677.h), the controller in its
 * register mode: the window of what changed, then to black or white and the
 * greys from white, each pass only where it has pixels. The first pass is
 * waited for, the last is not (ssd_finish): taps go on while it runs. */
static void grey_show(const uint8_t *image, const uint8_t *glass, int bits)
{
    int64_t started = esp_timer_get_time();
    fos_ssd2677_grey_box_t box;
    bool halftone = s_halftone && bits == 2;
    if (!fos_ssd2677_grey_scan(glass, image, bits, SSD2677_WIDTH, SSD2677_HEIGHT, halftone, &box)) return;
    bool passes[3] = {false, (box.kinds & FOS_GREY_ENDS) != 0, (box.kinds & FOS_GREY_GREYS) != 0};
    int celsius = panel_celsius();
    ssd_power_on();
    /* The window in the controller's terms: sources in pixels, gates counted
     * from the frame's bottom row (ssd_stream), exact rows. */
    uint16_t xs = (uint16_t)box.x0, xe = (uint16_t)(box.x1 - 1);
    uint16_t ys = (uint16_t)(SSD2677_HEIGHT - box.y1), ye = (uint16_t)(SSD2677_HEIGHT - 1 - box.y0);
    const UBYTE ptlw[] = {xs >> 8, xs & 0xFF, xe >> 8, xe & 0xFF, ys >> 8, ys & 0xFF, ye >> 8, ye & 0xFF, 0x01};
    ssd_send(SSD2677_PTLW, ptlw, sizeof(ptlw));
    const size_t row_bytes = SSD2677_WIDTH * (size_t)bits / 8, row_out = (box.x1 - box.x0) / 4;
    static uint8_t out[SSD2677_CHUNK_ROWS * SSD2677_ROW_BYTES * 2];
    bool ran = false;
    s_grey_last[2] = 0;
    s_grey_last[4] = halftone;
    for (int pass = 1; pass <= 2; pass++) {
        if (!passes[pass]) continue;
        if (ran) grey_pass_wait();
        grey_table(pass, celsius);
        ssd_command(SSD2677_DTM1);
        DEV_Digital_Write(EPD_DC_PIN, 1);
        DEV_Digital_Write(EPD_CS_PIN, 0);
        size_t at = 0;
        for (size_t y = box.y1; y-- > box.y0;) {
            fos_ssd2677_grey_row(glass + y * row_bytes, image + y * row_bytes, bits, box.x0, box.x1, pass, y, halftone,
                                 out + at);
            at += row_out;
            if (at + row_out > sizeof(out) || y == box.y0) {
                DEV_SPI_Write_nByte(out, (uint32_t)at);
                at = 0;
            }
        }
        DEV_Digital_Write(EPD_CS_PIN, 1);
        if (!ran) s_grey_last[0] = s_grey_setup_ms = (int)((esp_timer_get_time() - started) / 1000);
        ssd_byte(SSD2677_DRF, 0x00);
        /* Under way once BUSY falls: the next pass, or the next command, after. */
        s_grey_pass_started_us = busy_fell();
        s_grey_pass = pass;
        ran = true;
    }
    s_pending = true;
    s_grey_running = true;
    s_grey_started_us = started;
}

/* ---- The four-grey panel (FOS_SSD2677_4G_PANEL) ------------------------- */

/* The frame as the controller's stream, its bottom row first: a frame of two
 * bits a pixel is the stream's own encoding, row for row. */
static void ssd_stream_2bpp(const uint8_t *image, uint8_t fill)
{
    static uint8_t blank[SSD2677_ROW_BYTES * 2];
    if (!image) memset(blank, fill, sizeof(blank));
    ssd_command(SSD2677_DTM1);
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    for (int y = SSD2677_HEIGHT - 1; y >= 0; y--) {
        DEV_SPI_Write_nByte(image ? (UBYTE *)image + (size_t)y * sizeof(blank) : blank, sizeof(blank));
    }
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

int fos_ssd2677_4g_init(void)
{
    return fos_ssd2677_init();
}

/* The OTP's four-grey refresh, waited for (dmellok's ssd2677_display): 1.4 s. */
static void four_grey_full(const uint8_t *image, uint8_t fill)
{
    ssd_finish();
    vcom_before_paint();
    if (s_custom) fos_ssd2677_init();
    s_pulse_failed = false;
    ssd_latch(SSD2677_FOUR_GREY);
    ssd_stream_2bpp(image, fill);
    ssd_power_on();
    ssd_byte(SSD2677_PLL, fos_ssd2677_frame_rate(false));
    ssd_byte(SSD2677_DRF, 0x00);
    ssd_wait();
    ssd_power_off();
}

void fos_ssd2677_4g_display(uint8_t *image)
{
    four_grey_full(image, 0xFF);
}

void fos_ssd2677_4g_clear(void)
{
    four_grey_full(NULL, 0xFF);
}

void fos_ssd2677_4g_partial_init(void)
{
    fos_ssd2677_init();
    s_pulse_running = false;
    if (grey_on() && in_band()) enter_custom();
}

/* Only with the grey partial (frameos_display.c offers none else): the OTP's
 * partial waveform is one bit a pixel. Out of its temperatures, or with no
 * picture known on the glass, the four-grey refresh, waited for. */
void fos_ssd2677_4g_partial_show(uint8_t *image, uint8_t *previous)
{
    ssd_finish();
    if (!grey_on() || !previous || !in_band()) {
        four_grey_full(image, 0xFF);
        return;
    }
    if (!s_custom) {
        fos_ssd2677_init();
        enter_custom();
    }
    grey_show(image, previous, 2);
}

/* A partial update against the picture on the glass, not waited for: with
 * the pulse waveform, the new picture's targets and the next pulse. */
void fos_ssd2677_partial_show(uint8_t *image, uint8_t *previous)
{
    ssd_finish();
    /* A pulse failed: the display layer's stock refresh draws this picture. */
    if (s_pulse_failed) return;
    if (grey_on()) {
        /* The board warmed into the band or cooled out of it since the
         * controller was set up: the other mode, from a reset. */
        bool band = in_band();
        if (band != s_custom) {
            fos_ssd2677_init();
            if (band) enter_custom();
            else ssd_load_waveform(true);
        }
        if (s_custom && previous) {
            grey_show(image, previous, 1);
            return;
        }
    }
    volatile uint8_t *profile = fos_ssd2677_pulse_profile;
    /* A new frame count from the console: the waveform again (a reset). */
    if (s_pulse && (s_lut_frames != profile[FOS_PULSE_FRAMES] || s_lut_rest != profile[FOS_PULSE_REST])) {
        fos_ssd2677_partial_init();
    }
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

int64_t fos_ssd2677_voltages_on_us(void)
{
    return s_powered ? esp_timer_get_time() - s_powered_us : 0;
}

void fos_ssd2677_sleep(void)
{
    ssd_power_off();
    ssd_byte(SSD2677_DSLP, 0xA5);
}
