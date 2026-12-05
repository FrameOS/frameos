/* The reTerminal Sticky's SSD2677 glass: the probe that tells it from the
 * SSD1677 boards, and its driver (epd_3in97_ssd2677.h). */
#include "epd_3in97_ssd2677.h"

#include <string.h>

#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_log.h"

#include "DEV_Config.h"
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
#define SSD2677_PLL 0x30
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

/* The partial update started last, waited for before the panel's next use:
 * the render task takes taps while the glass changes. */
static void ssd_finish(void)
{
    if (!s_pending) return;
    ssd_wait();
    s_pending = false;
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
    ssd_load_waveform(false);
    ssd_stream(image, NULL, fill);
    ssd_power_on();
    ssd_byte(SSD2677_PLL, fos_ssd2677_frame_rate(false));
    ssd_byte(SSD2677_DRF, 0x00);
    ssd_wait();
    ssd_power_off();
}

void fos_ssd2677_display(uint8_t *image)
{
    ssd_full(image, 0xFF);
}

void fos_ssd2677_clear(void)
{
    ssd_full(NULL, 0xFF);
}

void fos_ssd2677_partial_init(void)
{
    fos_ssd2677_init();
    ssd_load_waveform(true);
}

/* A partial update against the picture on the glass, not waited for. */
void fos_ssd2677_partial_show(uint8_t *image, uint8_t *previous)
{
    ssd_finish();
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
