/* ST7701S 480x480 RGB LCD (the Seeed SenseCAP Indicator's and the Guition
 * ESP32-4848S040's) and the Sunton ESP32-8048S070's EK9716 800x480. See
 * lcd_st7701s_rgb.h. */
#include "lcd_st7701s_rgb.h"
#include "lcd_press.h"

#include <stdbool.h>
#include <string.h>

#include "esp_log.h"
#include "sdkconfig.h"
#include "soc/soc_caps.h"

#define TAG "fos_lcd"

/* ---------------------------------------------------------------- boards */

typedef struct {
    const char *preset;
    /* The panel table's key for this glass: a board set up by panel alone
     * (no preset) still gets its own wiring. */
    const char *panel;
    int width, height; /* the glass */
    /* The expander's bus, the expander's pins (the TCA9535's P0..P15, or the
     * HT8574's P0..P7 with the same numbers below 8). */
    int i2c_sda, i2c_scl;
    int exp_lcd_cs, exp_lcd_rst, exp_tp_rst;
    /* Pins held high so the rest of the board runs: the RP2040's reset and
     * the WXM's barometer power on the Indicator (-1 = none). */
    int exp_hold_high[2];
    /* The controller's 3-wire SPI (clock and data are GPIOs). Chip-select is
     * the expander's exp_lcd_cs, or a GPIO here (-1 = the expander's). */
    int spi_sck, spi_sda;
    int gpio_lcd_cs;
    /* What differs between glasses on one ST7701S bring-up: display
     * inversion on (0x21) or off (0x20), and the 0xCD byte. */
    bool invert;
    uint8_t cd;
    int backlight; /* GPIO, high = on */
    /* The RGB interface. */
    int hsync, vsync, de, pclk;
    int data[16]; /* B0..B4, G0..G5, R0..R4 */
    uint32_t pclk_hz;
    uint32_t hsync_pulse, hsync_back, hsync_front;
    uint32_t vsync_pulse, vsync_back, vsync_front;
    /* Data out on the falling edge (the EK9716) or the rising (the ST7701S). */
    int pclk_active_neg;
    /* Lines per bounce buffer (two of them, internal RAM): how late the
     * refill interrupt may run before a frame breaks. Must divide the
     * height. */
    uint32_t bounce_lines;
} lcd_board_t;

/* Seeed SenseCAP Indicator (sensecap_indicator_board.c in Seeed's BSP): the
 * TCA9535 at 0x20 on SDA39/SCL40 holds LCD_CS (P4), LCD_RESET (P5), TP_RESET
 * (P7), the RP2040's reset (P8) and the barometer's power (P10, WXM only);
 * the controller's SPI clock is GPIO41 and its data GPIO48; the backlight is
 * GPIO45. Data lines B0..B4 = GPIO15..11, G0..G5 = GPIO10..5, R0..R4 =
 * GPIO4..0; HSYNC 16, VSYNC 17, DE 18, PCLK 21 with the GuanXian glass's
 * porches.
 *
 * The pixel clock is the bench's, not Seeed's 18 MHz or ESPHome's 16: those
 * builds run the CPU at 240 MHz, the flash in QIO and the PSRAM at 120 MHz,
 * and the generic FrameOS image runs 160 MHz, DIO flash and 80 MHz PSRAM on
 * one shared bus. Measured with `lcd` while a finger moved on the glass
 * (2026-10-25): 18 and 16 MHz dropped frames by 60-140 ms (the picture
 * jumped); 14, 12 and 10 MHz kept every frame within a millisecond. 12 MHz
 * (42 fps) is the middle of the clean range. */
static const lcd_board_t k_boards[] = {
    {
        .preset = "seeed_sensecap_indicator_d1",
        .panel = "LCD_ST7701S_480x480",
        .width = 480, .height = 480,
        .i2c_sda = 39, .i2c_scl = 40,
        .exp_lcd_cs = 4, .exp_lcd_rst = 5, .exp_tp_rst = 7,
        .exp_hold_high = {8, 10},
        .spi_sck = 41, .spi_sda = 48, .gpio_lcd_cs = -1,
        .invert = true, .cd = 0x08,
        .backlight = 45,
        .hsync = 16, .vsync = 17, .de = 18, .pclk = 21,
        .data = {15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0},
        .pclk_hz = 12 * 1000 * 1000,
        .hsync_pulse = 8, .hsync_back = 50, .hsync_front = 10,
        .vsync_pulse = 8, .vsync_back = 20, .vsync_front = 10,
        .pclk_active_neg = 0,
        /* 2 x 19.2 KB: ~0.9 ms of slack at 12 MHz, where ten lines (ESPHome's)
         * still dropped frames during a render's bulk copies. */
        .bounce_lines = 20,
    },
    /* Sunton (a.k.a. GUITION) ESP32-8048S070 ("CYD 7"): an ESP32-S3-WROOM-1
     * (16 MB QIO flash, 8 MB octal PSRAM) next to a 7.0" 800x480 IPS glass
     * whose EK9716 driver scans what the host writes and answers to nothing —
     * no SPI init, no IO expander, no controller at all. Data lines
     * B0..B4 = GPIO15,7,6,5,4, G0..G5 = GPIO9,46,3,8,16,1, R0..R4 =
     * GPIO14,21,47,48,45; HSYNC 39, VSYNC 40, DE 41, PCLK 42 (the panel's
     * connector runs the sync lines on pins of its own, so the S3's LCD-peripheral
     * IOMUX pads are not in play). The backlight is GPIO2 through an LED boost
     * driver, high = on. The GT911 touch panel is on the chip's I2C pins
     * (SDA19/SCL20, reset GPIO38, INT unwired — R17 is not populated, so the
     * touch driver polls): the touch driver's bus, not this board table's,
     * and the SD slot is SPI (CS10/MOSI11/SCK12/MISO13). USB is a CH340 on
     * UART0; GPIO19/20 are the touch bus, so the USB-Serial/JTAG PHY is not
     * wired to anything usable.
     *
     * The porches and the falling-edge clock are the panel driver's own
     * Arduino_GFX entry for this board (moononournation/Arduino_GFX,
     * examples/PDQgraphicstest: hsync 180/30/16, vsync 12/13/10, 12 MHz,
     * pclk_active_neg=1); the alternate 16 MHz / porch set in the LovyanGFX
     * community config is the same panel at the same polarity. 12 MHz for
     * the same reason as the Indicator: the generic image runs DIO flash and
     * 80 MHz PSRAM on one shared bus. `lcd pclk <mhz>` tunes it live. */
    {
        .preset = "sunton_esp32_8048s070",
        .panel = "LCD_EK9716_800x480",
        .width = 800, .height = 480,
        .i2c_sda = -1, .i2c_scl = -1,
        .exp_lcd_cs = -1, .exp_lcd_rst = -1, .exp_tp_rst = -1,
        .exp_hold_high = {-1, -1},
        .spi_sck = -1, .spi_sda = -1, .gpio_lcd_cs = -1,
        .backlight = 2,
        .hsync = 39, .vsync = 40, .de = 41, .pclk = 42,
        .data = {15, 7, 6, 5, 4, 9, 46, 3, 8, 16, 1, 14, 21, 47, 48, 45},
        .pclk_hz = 12 * 1000 * 1000,
        .hsync_pulse = 30, .hsync_back = 16, .hsync_front = 180,
        .vsync_pulse = 13, .vsync_back = 10, .vsync_front = 12,
        .pclk_active_neg = 1,
        /* 2 x 32 KB: 20 of 480 lines, ~2.9 ms of slack at 12 MHz. */
        .bounce_lines = 20,
    },
    /* Guition ESP32-4848S040: no IO expander, so the controller's CS is a
     * GPIO and nothing resets it. GPIO20 (G1) is the S3's USB D+ pad, which
     * rgb_init claims from the USB-Serial/JTAG PHY (s_claim_pads). Wiring, porches
     * and init values are ESPHome's GUITION-4848S040 model
     * (components/mipi_rgb/models/guition.py). */
    {
        .preset = "guition_esp32_4848s040",
        .panel = "LCD_ST7701S_480x480",
        .width = 480, .height = 480,
        .i2c_sda = -1, .i2c_scl = -1,
        .exp_lcd_cs = -1, .exp_lcd_rst = -1, .exp_tp_rst = -1,
        .exp_hold_high = {-1, -1},
        .spi_sck = 48, .spi_sda = 47, .gpio_lcd_cs = 39,
        .invert = false, .cd = 0x00,
        .backlight = 38,
        .hsync = 16, .vsync = 17, .de = 18, .pclk = 21,
        .data = {4, 5, 6, 7, 15, 8, 20, 3, 46, 9, 10, 11, 12, 13, 14, 0},
        .pclk_hz = 12 * 1000 * 1000,
        .hsync_pulse = 10, .hsync_back = 10, .hsync_front = 20,
        .vsync_pulse = 10, .vsync_back = 10, .vsync_front = 10,
        .pclk_active_neg = 0,
        .bounce_lines = 20,
    },
    /* Elecrow CrowPanel Advance 7.0" (V1.2; factory_sourcecode/V1.2,
     * LovyanGFX_Driver.h): an ESP32-S3-WROOM-1-N16R8 beside a 7.0" 800x480
     * IPS glass (SC7277) that, like the Sunton's, takes no init: its 50-pin
     * connector carries the RGB lines, DE, the syncs and the clock alone.
     * Data B0..B4 = GPIO21,47,48,45,38, G0..G5 = GPIO9..14, R0..R4 =
     * GPIO7,17,18,3,46; DE 42, VSYNC 41, HSYNC 40, PCLK 39; Elecrow's
     * porches (8/4/8 both ways) and falling-edge clock (pclk_idle_high).
     * The backlight is the board's STC8H1K28 coprocessor's (I2C 0x30:
     * fos_board_i2c_writes turns it on), so no GPIO here. Elecrow's 21 MHz:
     * at 12 MHz (the Sunton's) these porches scan 29 frames a second and the
     * glass flickered; at 21, 51 a second, and Pixel toys animating held
     * every frame with no late refill (`lcd`, the bench, 2026-11-26). */
    {
        .preset = "elecrow_crowpanel_advance_7",
        .panel = "LCD_SC7277_800x480",
        .width = 800, .height = 480,
        .i2c_sda = -1, .i2c_scl = -1,
        .exp_lcd_cs = -1, .exp_lcd_rst = -1, .exp_tp_rst = -1,
        .exp_hold_high = {-1, -1},
        .spi_sck = -1, .spi_sda = -1, .gpio_lcd_cs = -1,
        .backlight = -1,
        .hsync = 40, .vsync = 41, .de = 42, .pclk = 39,
        .data = {21, 47, 48, 45, 38, 9, 10, 11, 12, 13, 14, 7, 17, 18, 3, 46},
        .pclk_hz = 21 * 1000 * 1000,
        .hsync_pulse = 4, .hsync_back = 8, .hsync_front = 8,
        .vsync_pulse = 4, .vsync_back = 8, .vsync_front = 8,
        .pclk_active_neg = 1,
        .bounce_lines = 20,
    },
};

static const lcd_board_t *s_board = &k_boards[0];
/* The selected board's geometry. The panel table entry (what the rest of the
 * firmware sizes the render target, the canvas and the backend's picture by)
 * must agree; fos_display_init refuses a mismatch before init. */
static int s_width = 480;
static int s_height = 480;
static size_t s_fb_bytes = (size_t)480 * 480 * 2u;

void fos_lcd_st7701s_select_board(const char *hardware_preset, const char *panel)
{
    /* The preset names the board; without one that this table knows (a
     * frame set up with `set panel` alone, or by its device), the panel
     * does: the EK9716 is only ever the Sunton's glass. Neither: the
     * Indicator's, as before. */
    const lcd_board_t *pick = &k_boards[0];
    bool by_panel = false;
    for (size_t i = 0; i < sizeof(k_boards) / sizeof(k_boards[0]); i++) {
        const lcd_board_t *b = &k_boards[i];
        if (hardware_preset && strcmp(hardware_preset, b->preset) == 0) {
            pick = b;
            break;
        }
        if (!by_panel && panel && strcmp(panel, b->panel) == 0) {
            pick = b;
            by_panel = true;
        }
    }
    s_board = pick;
    s_width = s_board->width;
    s_height = s_board->height;
    s_fb_bytes = (size_t)s_width * (size_t)s_height * 2u;
}

const char *fos_lcd_st7701s_board(void)
{
    return s_board->preset;
}

static void (*s_claim_pads)(int pin_a, int pin_b) = NULL;

void fos_lcd_st7701s_set_pad_claimer(void (*claim)(int pin_a, int pin_b))
{
    s_claim_pads = claim;
}

void fos_lcd_st7701s_size(int *width, int *height)
{
    if (width) *width = s_width;
    if (height) *height = s_height;
}

#if SOC_LCD_RGB_SUPPORTED

#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_ops.h"
#include "esp_idf_version.h"
#include "esp_lcd_panel_rgb.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"

#define LCD_I2C_HZ 400000
#define LCD_I2C_TIMEOUT_MS 50
#define EXPANDER_ADDR_TCA9535 0x20
#define EXPANDER_ADDR_HT8574 0x39
/* TCA9535 registers: two bytes each, P0..P7 then P8..P15. */
#define TCA9535_REG_OUTPUT 0x02
#define TCA9535_REG_CONFIG 0x06

static bool s_ready = false;
static i2c_master_bus_handle_t s_bus = NULL;
/* Scan-out timing (fos_lcd_st7701s_stats). Written in the frame-complete
 * interrupt, read by the console. */
static uint32_t s_pclk_hz = 0;
static volatile uint32_t s_frame_us = 0;
static volatile uint32_t s_glitch_us = 0;
static volatile uint32_t s_slack_us = 0;
static volatile uint32_t s_late_refills = 0;
/* Three frame buffers in turn: one scanned (s_front), one handed to the
 * driver for the next frame boundary (s_pending_front; on_frame_complete
 * says when it switched), and one to draw the next picture in. A writer
 * never waits to start; it waits before handing its picture over, and only
 * while the one handed over before is not on the glass yet (settle_front):
 * a render longer than a frame finds it there. With two buffers each render
 * waited, before drawing, for the boundary after the one before — DVD Logo
 * Bounce's 55 ms renders took three 23.6 ms scans each, 13.5 fps. */
#define LCD_FBS 3
static uint8_t *s_fbs[LCD_FBS] = {NULL, NULL, NULL};
static int s_front = 0;
static int s_pending_front = -1; /* handed to the driver, not yet scanned */
static int s_drawing = -1;       /* the buffer a writer has (writable_back) */
static int s_last_drawn = 0;     /* the order buffers are drawn in */
static SemaphoreHandle_t s_frame_done = NULL;
/* One writer at a time: the render task drawing a scene straight into the
 * back buffer (fos_lcd_st7701s_back_buffer) holds it until display(), and a
 * console `display_test` on another task waits for it. */
static SemaphoreHandle_t s_write_lock = NULL;
static void (*s_before_write)(const uint8_t *buf) = NULL;
/* The boot splash (lcd_splash.h) animates until the first writer. The
 * status is set by the booting task and drawn by the splash's. */
static volatile bool s_splash_on = false;
static volatile int s_splash_status = FOS_LCD_SPLASH_NO_STATUS;
static volatile int64_t s_splash_status_at_us = 0;
/* Every write into a buffer but a render drawn in place counts here: a copy,
 * a clear, an overlay the render task draws (fos_lcd_st7701s_mark_written).
 * A render in place reads it to know whether the buffer still holds what it
 * left there two frames ago. */
static volatile uint32_t s_generation[LCD_FBS] = {0, 0, 0};

static int buffer_index(const uint8_t *buf)
{
    for (int i = 0; i < LCD_FBS; i++) {
        if (buf == s_fbs[i]) return i;
    }
    return -1;
}
/* The loading mark (lcd_loading.h): its state and the lock its task and the
 * writer share; `s_presented_at` is the frame count when the buffer last
 * handed over was handed over, to tell when the glass shows it. */
static SemaphoreHandle_t s_mark_lock = NULL;
static TaskHandle_t s_mark_task = NULL;
static fos_lcd_loading_t s_mark;
/* The buffer the mark is in, and the write count it gave that buffer. */
static int s_mark_index = -1;
static uint32_t s_mark_generation = 0;
static volatile uint32_t s_presented_at = 0;
/* A press lit at once (lcd_press.h), under the mark's lock and drawn by
 * whoever has the press (the touch task), put away by the next present or by
 * the mark's task once its lift has had its moment. */
static fos_lcd_press_t s_press;
static int s_press_index = -1;
static uint32_t s_press_generation = 0;
/* When the lit press goes if no picture comes first (esp_timer us, 0 for
 * while the finger is down). */
static int64_t s_press_until_us = 0;
static volatile int64_t s_last_frame_at_us = 0;
static volatile uint32_t s_frames = 0;
static volatile uint32_t s_glitches = 0;
static volatile uint32_t s_max_deviation_us = 0;
#define LCD_RECENT_GLITCHES 16
static volatile int64_t s_recent_at[LCD_RECENT_GLITCHES];
static volatile uint32_t s_recent_dev[LCD_RECENT_GLITCHES];
static volatile uint32_t s_recent_next = 0;
static i2c_master_dev_handle_t s_expander = NULL;
static bool s_expander_is_8bit = false;
static uint16_t s_exp_output = 0;
static esp_lcd_panel_handle_t s_panel = NULL;

/* ---------------------------------------------------------- the expander */

static esp_err_t expander_write_output(void)
{
    if (s_expander_is_8bit) {
        uint8_t byte = (uint8_t)s_exp_output;
        return i2c_master_transmit(s_expander, &byte, 1, LCD_I2C_TIMEOUT_MS);
    }
    uint8_t frame[3] = {TCA9535_REG_OUTPUT, (uint8_t)s_exp_output, (uint8_t)(s_exp_output >> 8)};
    return i2c_master_transmit(s_expander, frame, sizeof(frame), LCD_I2C_TIMEOUT_MS);
}

static esp_err_t expander_set(int pin, bool level)
{
    if (pin < 0) return ESP_OK;
    if (level) s_exp_output |= (uint16_t)(1u << pin);
    else s_exp_output &= (uint16_t)~(1u << pin);
    esp_err_t err = expander_write_output();
    /* Seeed's driver lets the expander settle after each write. */
    esp_rom_delay_us(10);
    return err;
}

static esp_err_t expander_probe(uint8_t addr, bool eight_bit)
{
    if (s_expander) {
        i2c_master_bus_rm_device(s_expander);
        s_expander = NULL;
    }
    i2c_device_config_t dev_config = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = LCD_I2C_HZ,
    };
    esp_err_t err = i2c_master_bus_add_device(s_bus, &dev_config, &s_expander);
    if (err != ESP_OK) return err;
    err = i2c_master_probe(s_bus, addr, LCD_I2C_TIMEOUT_MS);
    if (err != ESP_OK) return err;
    s_expander_is_8bit = eight_bit;
    return ESP_OK;
}

/* A board with no controller of its own: nothing to initialise over the
 * bit-banged SPI, and no expander to reset it or the touch controller. */
static bool board_has_controller(const lcd_board_t *b)
{
    return b->spi_sck >= 0 && b->spi_sda >= 0;
}

static esp_err_t expander_init(void)
{
    const lcd_board_t *b = s_board;
    if (b->i2c_sda < 0) return ESP_OK; /* no expander (CS on a GPIO, or no controller) */
    i2c_master_bus_config_t bus_config = {
        .i2c_port = -1,
        .sda_io_num = (gpio_num_t)b->i2c_sda,
        .scl_io_num = (gpio_num_t)b->i2c_scl,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    esp_err_t err = i2c_new_master_bus(&bus_config, &s_bus);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "i2c bus on sda=%d scl=%d failed: %s", b->i2c_sda, b->i2c_scl, esp_err_to_name(err));
        return err;
    }
    uint8_t addr = EXPANDER_ADDR_TCA9535;
    if (expander_probe(EXPANDER_ADDR_TCA9535, false) != ESP_OK) {
        addr = EXPANDER_ADDR_HT8574;
        if (expander_probe(EXPANDER_ADDR_HT8574, true) != ESP_OK) {
            ESP_LOGE(TAG, "no IO expander at 0x%02x or 0x%02x on sda=%d scl=%d", EXPANDER_ADDR_TCA9535,
                     EXPANDER_ADDR_HT8574, b->i2c_sda, b->i2c_scl);
            return ESP_ERR_NOT_FOUND;
        }
    }
    /* Everything the board needs high (the LCD's CS and reset idle high, the
     * RP2040 out of reset) with the touch controller held in reset, then the
     * pins made outputs, then the touch controller released: Seeed's order.
     * On the TCA9535 only our pins become outputs; the LoRa radio's lines on
     * P0..P3 stay inputs. The HT8574 has no direction register: a 1 is a
     * weak high, a 0 a driven low. */
    uint16_t ours = 0;
    s_exp_output = 0;
    int highs[] = {b->exp_lcd_cs, b->exp_lcd_rst, b->exp_hold_high[0], b->exp_hold_high[1]};
    for (size_t i = 0; i < sizeof(highs) / sizeof(highs[0]); i++) {
        if (highs[i] < 0 || (s_expander_is_8bit && highs[i] >= 8)) continue;
        ours |= (uint16_t)(1u << highs[i]);
        s_exp_output |= (uint16_t)(1u << highs[i]);
    }
    if (b->exp_tp_rst >= 0) ours |= (uint16_t)(1u << b->exp_tp_rst);
    if (s_expander_is_8bit) {
        /* Inputs read as weak highs on a quasi-bidirectional port: keep every
         * pin we do not drive at 1. */
        s_exp_output |= (uint16_t)~ours & 0x00FF;
    }
    err = expander_write_output();
    if (err == ESP_OK && !s_expander_is_8bit) {
        uint16_t config = (uint16_t)~ours; /* 0 = output */
        uint8_t frame[3] = {TCA9535_REG_CONFIG, (uint8_t)config, (uint8_t)(config >> 8)};
        err = i2c_master_transmit(s_expander, frame, sizeof(frame), LCD_I2C_TIMEOUT_MS);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "IO expander 0x%02x setup failed: %s", addr, esp_err_to_name(err));
        return err;
    }
    vTaskDelay(pdMS_TO_TICKS(5));
    expander_set(b->exp_tp_rst, true);
    ESP_LOGI(TAG, "IO expander %s at 0x%02x", s_expander_is_8bit ? "ht8574" : "tca9535", addr);
    return ESP_OK;
}

/* ------------------------------------------------ the controller's SPI */

/* Seeed's lcd_panel_config.c, bit for bit: a 9-bit frame is the D/C bit then
 * the byte, MSB first, clocked at ~50 kHz; clock and data are two GPIOs, and
 * chip-select and reset the expander's (the Guition's chip-select is a GPIO,
 * gpio_lcd_cs, and nothing resets its controller). The stray clocks their
 * code leaves around a frame are kept — the controller drops whatever is
 * pending when CS rises, and this is the waveform the glass is known to
 * accept. */
#define SPI_DELAY() esp_rom_delay_us(10)

static void spi_sck(int level) { gpio_set_level((gpio_num_t)s_board->spi_sck, level); }
static void spi_sdo(int level) { gpio_set_level((gpio_num_t)s_board->spi_sda, level); }
static void spi_cs(int level)
{
    if (s_board->gpio_lcd_cs >= 0) gpio_set_level((gpio_num_t)s_board->gpio_lcd_cs, level);
    else expander_set(s_board->exp_lcd_cs, level != 0);
}

static void spi_send_9bits(unsigned value)
{
    for (int n = 0; n < 9; n++) {
        spi_sdo((value & 0x0100) ? 1 : 0);
        value <<= 1;
        spi_sck(1);
        SPI_DELAY();
        spi_sck(0);
        SPI_DELAY();
    }
}

static void spi_write_command(uint8_t command)
{
    spi_cs(0);
    SPI_DELAY();
    spi_sck(0);
    SPI_DELAY();
    spi_send_9bits(0x0000); /* the high byte of a 16-bit address: a NOP */
    spi_sck(1);
    SPI_DELAY();
    spi_sck(0);
    spi_cs(1);
    SPI_DELAY();
    spi_cs(0);
    SPI_DELAY();
    spi_send_9bits(command);
    spi_cs(1);
    SPI_DELAY();
}

static void spi_write_data(uint8_t data)
{
    spi_cs(0);
    SPI_DELAY();
    spi_sck(0);
    SPI_DELAY();
    spi_send_9bits(0x0100u | data);
    spi_sck(1);
    SPI_DELAY();
    spi_sck(0);
    SPI_DELAY();
    spi_cs(1);
    SPI_DELAY();
}

/* The ST7701S bring-up Seeed ships for the Indicator's GuanXian glass
 * (lcd_panel_st7701s_init): command bytes are marked by a 0x100 bit, a
 * 0x200 entry is a delay of that many milliseconds. */
#define C(x) (0x100u | (x))
#define D(ms) (0x200u | (ms))
static const uint16_t k_st7701s_init[] = {
    C(0xFF), 0x77, 0x01, 0x00, 0x00, 0x10,
    C(0xC0), 0x3B, 0x00,
    C(0xC1), 0x0D, 0x02,
    C(0xC2), 0x31, 0x05,
    C(0xC7), 0x04,
    C(0xCD), 0x08,
    C(0xB0), 0x00, 0x11, 0x18, 0x0E, 0x11, 0x06, 0x07, 0x08, 0x07, 0x22, 0x04, 0x12, 0x0F, 0xAA, 0x31, 0x18,
    C(0xB1), 0x00, 0x11, 0x19, 0x0E, 0x12, 0x07, 0x08, 0x08, 0x08, 0x22, 0x04, 0x11, 0x11, 0xA9, 0x32, 0x18,
    C(0xFF), 0x77, 0x01, 0x00, 0x00, 0x11,
    C(0xB0), 0x60,
    C(0xB1), 0x32,
    C(0xB2), 0x07,
    C(0xB3), 0x80,
    C(0xB5), 0x49,
    C(0xB7), 0x85,
    C(0xB8), 0x21,
    C(0xC1), 0x78,
    C(0xC2), 0x78,
    D(20),
    C(0xE0), 0x00, 0x1B, 0x02,
    C(0xE1), 0x08, 0xA0, 0x00, 0x00, 0x07, 0xA0, 0x00, 0x00, 0x00, 0x44, 0x44,
    C(0xE2), 0x11, 0x11, 0x44, 0x44, 0xED, 0xA0, 0x00, 0x00, 0xEC, 0xA0, 0x00, 0x00,
    C(0xE3), 0x00, 0x00, 0x11, 0x11,
    C(0xE4), 0x44, 0x44,
    C(0xE5), 0x0A, 0xE9, 0xD8, 0xA0, 0x0C, 0xEB, 0xD8, 0xA0, 0x0E, 0xED, 0xD8, 0xA0, 0x10, 0xEF, 0xD8, 0xA0,
    C(0xE6), 0x00, 0x00, 0x11, 0x11,
    C(0xE7), 0x44, 0x44,
    C(0xE8), 0x09, 0xE8, 0xD8, 0xA0, 0x0B, 0xEA, 0xD8, 0xA0, 0x0D, 0xEC, 0xD8, 0xA0, 0x0F, 0xEE, 0xD8, 0xA0,
    C(0xEB), 0x02, 0x00, 0xE4, 0xE4, 0x88, 0x00, 0x40,
    C(0xEC), 0x3C, 0x00,
    C(0xED), 0xAB, 0x89, 0x76, 0x54, 0x02, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x20, 0x45, 0x67, 0x98, 0xBA,
    C(0x36), 0x10,
    C(0xFF), 0x77, 0x01, 0x00, 0x00, 0x13,
    C(0xE5), 0xE4,
    C(0xFF), 0x77, 0x01, 0x00, 0x00, 0x00,
    C(0x3A), 0x60, /* RGB666 on the controller side; the bus carries 16 bits */
    C(0x21),       /* display inversion on */
    C(0x11),       /* sleep out */
    D(120),
    C(0x29),       /* display on */
    D(120),
};
#undef C
#undef D

static void controller_init(void)
{
    const lcd_board_t *b = s_board;
    if (!board_has_controller(b)) return; /* the EK9716 scans; nothing to tell */
    gpio_config_t io_conf = {
        .pin_bit_mask = (1ULL << b->spi_sck) | (1ULL << b->spi_sda) |
                        (b->gpio_lcd_cs >= 0 ? (1ULL << b->gpio_lcd_cs) : 0),
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&io_conf);
    spi_cs(1);
    spi_sck(1);
    spi_sdo(1);
    uint8_t command = 0;
    for (size_t i = 0; i < sizeof(k_st7701s_init) / sizeof(k_st7701s_init[0]); i++) {
        uint16_t entry = k_st7701s_init[i];
        if (entry & 0x200u) vTaskDelay(pdMS_TO_TICKS(entry & 0xFF));
        else if (entry & 0x100u) {
            command = (uint8_t)entry;
            if (command == 0x21 && !b->invert) command = 0x20; /* inversion off */
            spi_write_command(command);
        }
        else spi_write_data(command == 0xCD ? b->cd : (uint8_t)entry);
    }
    spi_cs(1);
    spi_sck(1);
    spi_sdo(1);
}

/* ------------------------------------------------- the RGB peripheral */

static uint32_t h_total(const lcd_board_t *b)
{
    return (uint32_t)b->width + b->hsync_pulse + b->hsync_back + b->hsync_front;
}

static uint32_t v_total(const lcd_board_t *b)
{
    return (uint32_t)b->height + b->vsync_pulse + b->vsync_back + b->vsync_front;
}

static void timing_for_pclk(uint32_t hz)
{
    const lcd_board_t *b = s_board;
    s_pclk_hz = hz;
    s_frame_us = (uint32_t)(((uint64_t)h_total(b) * v_total(b) * 1000000ull) / hz);
    /* A quarter frame: the interrupt's own latency moves a frame's end by
     * up to a millisecond (measured on the bench at every clock), a starved
     * or restarted frame by tens of milliseconds. */
    s_glitch_us = s_frame_us / 4u;
    /* One bounce buffer's worth of lines: how late a refill may start before
     * the DMA scans stale lines (a band of the picture in the wrong place
     * for one frame, the frame's timing intact). */
    s_slack_us = (uint32_t)(((uint64_t)h_total(b) * b->bounce_lines * 1000000ull) / hz);
    s_last_frame_at_us = 0;
}

/* The last bounce buffer of a frame was filled: time it against the last. */
static bool on_frame_complete(esp_lcd_panel_handle_t panel, const esp_lcd_rgb_panel_event_data_t *edata,
                              void *user_ctx)
{
    (void)panel;
    (void)edata;
    (void)user_ctx;
    int64_t now = esp_timer_get_time();
    int64_t last = s_last_frame_at_us;
    if (last) {
        int64_t deviation = (now - last) - (int64_t)s_frame_us;
        if (deviation < 0) deviation = -deviation;
        if (deviation > (int64_t)s_max_deviation_us) s_max_deviation_us = (uint32_t)deviation;
        if (deviation > (int64_t)s_slack_us && deviation <= (int64_t)s_glitch_us) s_late_refills++;
        if (deviation > (int64_t)s_glitch_us) s_glitches++;
        if (deviation > (int64_t)s_slack_us) {
            uint32_t slot = s_recent_next % LCD_RECENT_GLITCHES;
            s_recent_at[slot] = now;
            s_recent_dev[slot] = (uint32_t)deviation;
            s_recent_next++;
        }
    }
    s_last_frame_at_us = now;
    s_frames++;
    BaseType_t woke = pdFALSE;
    if (s_frame_done) xSemaphoreGiveFromISR(s_frame_done, &woke);
    return woke == pdTRUE;
}

static esp_err_t rgb_init(void)
{
    const lcd_board_t *b = s_board;
    esp_lcd_rgb_panel_config_t config = {
        .clk_src = LCD_CLK_SRC_DEFAULT,
        .timings = {
            .pclk_hz = b->pclk_hz,
            .h_res = b->width,
            .v_res = b->height,
            .hsync_pulse_width = b->hsync_pulse,
            .hsync_back_porch = b->hsync_back,
            .hsync_front_porch = b->hsync_front,
            .vsync_pulse_width = b->vsync_pulse,
            .vsync_back_porch = b->vsync_back,
            .vsync_front_porch = b->vsync_front,
            .flags.pclk_active_neg = b->pclk_active_neg,
        },
        .data_width = 16,
#if ESP_IDF_VERSION_MAJOR >= 6
        /* 6.x names the frame buffer's format, where 5.5 counted its bits. */
        .in_color_format = LCD_COLOR_FMT_RGB565,
#else
        .bits_per_pixel = 16,
#endif
        /* Three frame buffers (s_fbs): a new picture never lands in the one
         * being scanned (a single buffer showed the new picture's top over
         * the old one's bottom for a frame or two: a flicker every time the
         * clock changed), and the next one is drawn while the last waits for
         * its frame boundary. 460 KB of PSRAM each on a 480x480 panel (the
         * S070's are 768 KB; both are counted in fos_display_render_psram_bytes). */
        .num_fbs = LCD_FBS,
        /* The frame buffers live in PSRAM; the DMA scans two bounce
         * buffers in internal RAM that an interrupt refills from them.
         * Scanning PSRAM directly under-ran on this board's 80 MHz octal
         * PSRAM whenever the renderer or Wi-Fi had the bus (Seeed runs its
         * PSRAM at 120 MHz): every frame restarted late and the picture
         * crept down the glass (2026-10-25). The fill interrupt is not
         * IRAM-safe on purpose — the driver notes a copy from a PSRAM frame
         * buffer crashes while a flash write has the cache off — so a flash
         * write (an NVS save) costs a disturbed frame, after which the
         * driver restarts the DMA at the next vertical blank. Not
         * CONFIG_LCD_RGB_RESTART_IN_VSYNC: its restart at every blank kept
         * a stale refill count and left the picture one bounce buffer
         * ahead (sdkconfig.defaults). */
        .bounce_buffer_size_px = (size_t)b->width * b->bounce_lines,
        .dma_burst_size = 64,
        .hsync_gpio_num = b->hsync,
        .vsync_gpio_num = b->vsync,
        .de_gpio_num = b->de,
        .pclk_gpio_num = b->pclk,
        .disp_gpio_num = -1,
        .flags.fb_in_psram = 1,
    };
    for (int i = 0; i < 16; i++) {
        config.data_gpio_nums[i] = b->data[i];
        /* A data line on a USB pad (the Guition's G1, GPIO20) is the panel's
         * from here on: with the PHY still on the pad, that bit of every
         * pixel (the boot splash's included) is the PHY's, not ours. */
        if (s_claim_pads) s_claim_pads(b->data[i], -1);
    }
    esp_err_t err = esp_lcd_new_rgb_panel(&config, &s_panel);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "RGB panel failed: %s", esp_err_to_name(err));
        return err;
    }
    timing_for_pclk(b->pclk_hz);
    err = esp_lcd_rgb_panel_get_frame_buffer(s_panel, LCD_FBS, (void **)&s_fbs[0], (void **)&s_fbs[1],
                                             (void **)&s_fbs[2]);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "RGB panel frame buffers: %s", esp_err_to_name(err));
        return err;
    }
    s_frame_done = xSemaphoreCreateBinary();
    if (!s_frame_done) return ESP_ERR_NO_MEM;
    s_write_lock = xSemaphoreCreateMutex();
    if (!s_write_lock) return ESP_ERR_NO_MEM;
    esp_lcd_rgb_panel_event_callbacks_t callbacks = {0};
    callbacks.on_frame_buf_complete = on_frame_complete;
    esp_lcd_rgb_panel_register_event_callbacks(s_panel, &callbacks, NULL);
    err = esp_lcd_panel_reset(s_panel);
    if (err == ESP_OK) err = esp_lcd_panel_init(s_panel);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "RGB panel init failed: %s", esp_err_to_name(err));
        return err;
    }
    return ESP_OK;
}

/* A backlight that is not a GPIO (the CrowPanel Advance 7.0"'s coprocessor's):
 * main.c hands the call over (fos_lcd_st7701s_set_backlight_hook). */
static void (*s_backlight_hook)(bool on) = NULL;

void fos_lcd_st7701s_set_backlight_hook(void (*hook)(bool on))
{
    s_backlight_hook = hook;
}

static void backlight_set(bool on)
{
    if (s_backlight_hook) s_backlight_hook(on);
    if (s_board->backlight < 0) return;
    gpio_reset_pin((gpio_num_t)s_board->backlight);
    gpio_set_direction((gpio_num_t)s_board->backlight, GPIO_MODE_OUTPUT);
    gpio_set_level((gpio_num_t)s_board->backlight, on ? 1 : 0);
}

/* A scene store's "Updating" screen (fos_lcd_st7701s_updating_begin)
 * holds the glass: while it is up no picture is presented. */
static volatile bool s_updating = false;
static int s_updating_shown = -1; /* the buffer it was presented from, -1 for none */
static int64_t s_updating_since_us = 0;
static uint32_t s_updating_count = 0;
static uint32_t s_updating_ms = 0;
static esp_timer_handle_t s_updating_timer = NULL;

#define LCD_FB_BYTES s_fb_bytes

/* The buffer last presented is being scanned: wait for the frame boundary
 * that switched to it (a few frames at most; on a timeout the switch still
 * happens, a frame later), after which the one scanned before is free. */
static void settle_front(void)
{
    if (s_pending_front < 0) return;
    uint32_t wait_ms = (s_frame_us * 4u) / 1000u + 10u;
    xSemaphoreTake(s_frame_done, pdMS_TO_TICKS(wait_ms));
    s_front = s_pending_front;
    s_pending_front = -1;
}

/* The writer's lock, taken once by the task that draws (it may already hold
 * it from fos_lcd_st7701s_back_buffer). */
static void hold_writer(void)
{
    /* A picture is coming: the splash's next frame is its last (splash_task). */
    s_splash_on = false;
    if (xSemaphoreGetMutexHolder(s_write_lock) == xTaskGetCurrentTaskHandle()) return;
    xSemaphoreTake(s_write_lock, portMAX_DELAY);
}

static void release_writer(void)
{
    if (xSemaphoreGetMutexHolder(s_write_lock) == xTaskGetCurrentTaskHandle()) {
        xSemaphoreGive(s_write_lock);
    }
}

/* The buffer about to be drawn in, neither scanned nor handed over, and the
 * next in turn so that each holds the picture from three frames back; whoever
 * pointed at it as a picture (fos_client.c's snapshot) lets go first. */
static uint8_t *writable_back(void)
{
    if (s_drawing < 0) {
        for (int step = 1; step <= LCD_FBS; step++) {
            int i = (s_last_drawn + step) % LCD_FBS;
            if (i != s_front && i != s_pending_front) {
                s_drawing = i;
                break;
            }
        }
    }
    uint8_t *back = s_fbs[s_drawing];
    if (s_before_write) s_before_write(back);
    return back;
}

static void press_end_presenting(void);

/* Hand the drawn buffer to the driver once the one handed over before is on
 * the glass (the driver switches to the newest it was given, so handing two
 * over within one frame would skip the first): the refill starts reading it
 * at the next frame boundary, and it is the front buffer from then on. */
/* The mouse cursor's, below (fos_lcd_st7701s_cursor). */
static void cursor_away_for_present(void);
static bool cursor_wanted(void);

static void present_back(void)
{
    int back = s_drawing;
    if (s_updating) {
        /* The updating screen holds the glass (it is s_pending_front) and
         * the picture from before stays in s_front, to come back if no new
         * one follows: this one stays where it was drawn, for the next
         * render to draw over. A scene still animating through a store
         * renders into this one buffer the whole way. */
        s_last_drawn = back;
        s_drawing = -1;
        return;
    }
    cursor_away_for_present();
    settle_front();
    /* A picture after a switch began is that switch's: the loading mark
     * goes, from whichever buffer holds it, before this one is on the way.
     * So does a lit press: this picture is the scene's answer to it. */
    fos_lcd_st7701s_loading_end();
    press_end_presenting();
    esp_lcd_panel_draw_bitmap(s_panel, 0, 0, s_width, s_height, s_fbs[back]);
    /* A frame that ended before the call above may have given already:
     * clear it, so the wait in settle_front is for one that ends after it. */
    xSemaphoreTake(s_frame_done, 0);
    s_presented_at = s_frames;
    s_pending_front = back;
    s_last_drawn = back;
    s_drawing = -1;
    if (cursor_wanted() && s_mark_task) xTaskNotifyGive(s_mark_task);
}

static void fill_buffer(uint8_t *fb, uint16_t color)
{
    uint16_t *pixels = (uint16_t *)fb;
    for (size_t i = 0; i < LCD_FB_BYTES / 2u; i++) pixels[i] = color;
}

/* The refill interrupt is allocated on the core that creates the panel, and
 * it belongs on core 1 with the render task (fos_client.c pins it there for
 * an LCD): the render's bulk PSRAM copies (the pack, the blit, the
 * snapshot) then pause while the refill runs instead of racing it from the
 * other core, and core 0 keeps Wi-Fi. Measured on the bench: with the
 * interrupt on core 0 a render dropped frames at 12 MHz. */
#define LCD_ISR_CORE 1

static esp_err_t s_rgb_result;

static void rgb_init_task(void *arg)
{
    s_rgb_result = rgb_init();
    xTaskNotifyGive((TaskHandle_t)arg);
    vTaskDelete(NULL);
}

static esp_err_t rgb_init_on_isr_core(void)
{
#if CONFIG_FREERTOS_NUMBER_OF_CORES > 1
    if (xPortGetCoreID() != LCD_ISR_CORE) {
        s_rgb_result = ESP_FAIL;
        if (xTaskCreatePinnedToCore(rgb_init_task, "fos_lcd_init", 4096, xTaskGetCurrentTaskHandle(), 10, NULL,
                                    LCD_ISR_CORE) != pdPASS) {
            return ESP_ERR_NO_MEM;
        }
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        return s_rgb_result;
    }
#endif
    return rgb_init();
}

/* The splash's squares walk their colors in the scanned buffer until the
 * first writer takes the lock (hold_writer clears s_splash_on first), so no
 * frame of it lands after a picture is on its way. At priority 1 on whichever
 * core is free, and a frame is the squares' ~2,000 pixels: the boot it plays
 * over (Wi-Fi, the runtime, the scene) runs as it would without it. */
static void splash_task(void *arg)
{
    fos_lcd_splash_t *splash = arg; /* the task's to close */
    int64_t start_us = esp_timer_get_time();
    int shown = FOS_LCD_SPLASH_NO_STATUS; /* the line on the glass */
    while (s_splash_on) {
        vTaskDelay(pdMS_TO_TICKS(FOS_LCD_SPLASH_FRAME_MS));
        if (xSemaphoreTake(s_write_lock, 0) != pdTRUE) continue;
        if (s_splash_on) {
            int64_t now_us = esp_timer_get_time();
            uint16_t *fb = (uint16_t *)s_fbs[s_front];
            fos_lcd_splash_draw(splash, fb, s_width, s_height,
                                (uint32_t)((now_us - start_us) / 1000), true);
            /* A wait that lasts gets its line; a line already up is
             * replaced at once, so it never says what is already done. */
            int wanted = s_splash_status;
            if (wanted != shown &&
                (shown != FOS_LCD_SPLASH_NO_STATUS ||
                 now_us - s_splash_status_at_us >= (int64_t)FOS_LCD_SPLASH_STATUS_DELAY_MS * 1000)) {
                fos_lcd_splash_draw_status(splash, fb, s_width, s_height,
                                           (fos_lcd_splash_status_t)wanted);
                shown = wanted;
            }
            s_generation[s_front]++;
        }
        xSemaphoreGive(s_write_lock);
    }
    fos_lcd_splash_close(splash);
    vTaskDelete(NULL);
}

void fos_lcd_st7701s_splash_status(fos_lcd_splash_status_t status)
{
    s_splash_status_at_us = esp_timer_get_time();
    s_splash_status = (int)status;
}

/* ------------------------------------------------------ the loading mark */

/* The mark (lcd_loading.h) is drawn by a task on core 0, where Wi-Fi mostly
 * waits, while the render task on core 1 builds the next scene. A frame of
 * it is ~1,000 pixels composed in PSRAM (tens of microseconds), the lock
 * held only for that: nothing here runs long on either core, and the
 * scan-out's refill interrupt on core 1 never waits for it. */
#define LCD_MARK_CORE 0
#define LCD_MARK_PRIORITY 2
/* Room for the pixels under the mark: the dots take ~1,200 at 480x480. */
#define LCD_MARK_SAVED_WORDS 2048u

/* The buffer on the glass: the one handed over last once a frame boundary
 * has certainly passed since (two completions), the front one before. */
static uint16_t *scanned_buffer(void)
{
    int pending = s_pending_front;
    int index = pending >= 0 && (uint32_t)(s_frames - s_presented_at) >= 2u ? pending : s_front;
    return (uint16_t *)s_fbs[index];
}

/* After anything that may have moved the mark, with s_mark_lock held. A
 * buffer the mark is in holds more than a render left there, so it counts a
 * write and a damage repaint will not take it for a frame of its own. Put
 * back, it holds exactly what it held again, and the count goes back with it
 * unless something else wrote there since. Nothing should: the mark is only
 * ever in the scanned buffer, and every other writer writes the back one.
 * Kept moved, the count cost the scene switcher its damage repaint: the way
 * back from it put the mark over the switcher's own frame, and every opening
 * after that drew all of it (1.8 s instead of 0.3 s on the SenseCAP). */
static void count_mark_move(const uint16_t *before)
{
    if (s_mark.drawn_in == before) return;
    if (s_mark_index >= 0 && s_generation[s_mark_index] == s_mark_generation) s_generation[s_mark_index]--;
    s_mark_index = s_mark.drawn_in ? buffer_index((const uint8_t *)s_mark.drawn_in) : -1;
    if (s_mark_index >= 0) s_mark_generation = ++s_generation[s_mark_index];
}

/* The same for the lit press (count_mark_move). */
static void count_press_move(const uint16_t *before)
{
    if (s_press.drawn_in == before) return;
    if (s_press_index >= 0 && s_generation[s_press_index] == s_press_generation) s_generation[s_press_index]--;
    s_press_index = s_press.drawn_in ? buffer_index((const uint8_t *)s_press.drawn_in) : -1;
    if (s_press_index >= 0) s_press_generation = ++s_generation[s_press_index];
}

/* With s_mark_lock held. `presenting`: from present_back, on the render
 * task, which copies from no buffer meanwhile, so the buffer's count goes
 * back with its pixels. From any other task a render may have been copying
 * from that buffer while the press came and went (svg_frames.nim checks the
 * count after a copy): the count stays moved, and the next render into that
 * buffer draws it whole. */
static void press_put_back(bool presenting)
{
    uint16_t *before = s_press.drawn_in;
    fos_lcd_press_put_back(&s_press);
    if (presenting) {
        count_press_move(before);
    } else if (before) {
        s_press_index = -1;
    }
    s_press_until_us = 0;
}

/* present_back's. */
static void press_end_presenting(void)
{
    if (!s_mark_lock || !s_press.drawn_in) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    press_put_back(true);
    xSemaphoreGive(s_mark_lock);
}

/* The mouse cursor (lcd_st7701s_rgb.h): where the runtime says it is, and
 * the pixels under it in the buffer that holds it. Under s_mark_lock. It is
 * only ever in the front or the pending buffer, never in one a render may
 * write (writable_back), and present_back puts it away before either moves:
 * the rest of the time it may stay where it is. */
#define LCD_CURSOR_SAVED_WORDS 2048u
static fos_cursor_sprite_fn s_cursor_sprite = NULL;
static struct {
    bool visible;
    int32_t x, y, scene_w, scene_h, shape, rotation;
    fos_lcd_loading_rect_t rect;  /* where it is drawn, in panel pixels */
    uint16_t *saved;
    uint16_t *drawn_in;
    int index;                    /* drawn_in's buffer, and the write count it gave it */
    uint32_t generation;
} s_cursor = {.index = -1};

static void cursor_copy(uint16_t *fb, bool to_panel)
{
    uint16_t *panel = fb + (size_t)s_cursor.rect.y * s_width + (size_t)s_cursor.rect.x;
    uint16_t *saved = s_cursor.saved;
    size_t row_bytes = (size_t)s_cursor.rect.w * sizeof(uint16_t);
    for (int32_t y = 0; y < s_cursor.rect.h; y++) {
        if (to_panel) memcpy(panel, saved, row_bytes);
        else memcpy(saved, panel, row_bytes);
        panel += s_width;
        saved += s_cursor.rect.w;
    }
}

/* The cursor off the panel's buffer, its write count back with it (the
 * mark's rule, count_mark_move). */
static void cursor_away(void)
{
    if (!s_cursor.drawn_in) return;
    cursor_copy(s_cursor.drawn_in, true);
    if (s_cursor.index >= 0 && s_generation[s_cursor.index] == s_cursor.generation) s_generation[s_cursor.index]--;
    s_cursor.drawn_in = NULL;
    s_cursor.index = -1;
}

/* The cursor into the buffer on the glass, over the mark. A buffer handed
 * over and not yet certainly scanned waits: the cursor would go into the one
 * the glass is leaving. */
static void cursor_draw(void)
{
    if (!s_cursor.visible || !s_cursor_sprite || !s_cursor.saved || s_splash_on || s_updating) return;
    if (s_pending_front >= 0 && (uint32_t)(s_frames - s_presented_at) < 2u) return;
    uint16_t *fb = scanned_buffer();
    s_cursor_sprite(s_width, s_height, s_cursor.rotation, s_cursor.x, s_cursor.y,
                    s_cursor.scene_w, s_cursor.scene_h, s_cursor.shape, (int32_t *)&s_cursor.rect, NULL, 0, NULL, 0);
    if (s_cursor.rect.w <= 0 || (size_t)s_cursor.rect.w * (size_t)s_cursor.rect.h > LCD_CURSOR_SAVED_WORDS) return;
    cursor_copy(fb, false);
    uint16_t *at = fb + (size_t)s_cursor.rect.y * s_width + (size_t)s_cursor.rect.x;
    s_cursor_sprite(s_width, s_height, s_cursor.rotation, s_cursor.x, s_cursor.y,
                    s_cursor.scene_w, s_cursor.scene_h, s_cursor.shape, (int32_t *)&s_cursor.rect, s_cursor.saved,
                    s_cursor.rect.w * (int32_t)sizeof(uint16_t), at, s_width * (int32_t)sizeof(uint16_t));
    s_cursor.drawn_in = fb;
    s_cursor.index = buffer_index((const uint8_t *)fb);
    if (s_cursor.index >= 0) s_cursor.generation = ++s_generation[s_cursor.index];
}

static void mark_task(void *arg)
{
    (void)arg;
    while (true) {
        xSemaphoreTake(s_mark_lock, portMAX_DELAY);
        /* A lifted press whose moment is over, and no picture came. */
        int32_t press_wait_ms = -1;
        if (s_press.drawn_in && s_press_until_us > 0) {
            int64_t left_us = s_press_until_us - esp_timer_get_time();
            if (left_us <= 0) press_put_back(false);
            else press_wait_ms = (int32_t)(left_us / 1000) + 1;
        }
        /* The cursor sits over the mark: off first, on again last. */
        cursor_away();
        uint16_t *before = s_mark.drawn_in;
        uint32_t now_ms = xTaskGetTickCount() * portTICK_PERIOD_MS;
        /* The mark and a press are never up together: the mark (a switch
         * that takes a while) is the newer news. */
        if (s_mark.active && s_press.drawn_in && fos_lcd_loading_due(&s_mark, now_ms)) press_put_back(false);
        int32_t wait_ms = fos_lcd_loading_step(&s_mark, scanned_buffer(), now_ms);
        count_mark_move(before);
        if (s_press.drawn_in && press_wait_ms >= 0 && (wait_ms < 0 || press_wait_ms < wait_ms)) wait_ms = press_wait_ms;
        cursor_draw();
        /* A cursor that waits for the glass to take a picture comes back for it. */
        if (s_cursor.visible && !s_cursor.drawn_in && (wait_ms < 0 || wait_ms > 20)) wait_ms = 20;
        xSemaphoreGive(s_mark_lock);
        /* Rounded up: a wait of at least 1 ms is at least a tick, never the
         * 0-tick wait that spins. */
        ulTaskNotifyTake(pdTRUE, wait_ms < 0 ? portMAX_DELAY
                                             : (TickType_t)(wait_ms + portTICK_PERIOD_MS - 1) / portTICK_PERIOD_MS);
    }
}

void fos_lcd_st7701s_set_loading_mark(fos_loading_mark_fn mark)
{
    s_mark.draw = mark;
}

/* The lock and the task the mark and a lit press share, made at the first
 * of either. */
static bool mark_task_ready(void)
{
    if (s_mark_task) return true;
    if (!s_mark_lock) s_mark_lock = xSemaphoreCreateMutex();
    if (!s_mark_lock) return false;
    s_mark.width = s_width;
    s_mark.height = s_height;
    if (xTaskCreatePinnedToCore(mark_task, "fos_mark", 3072, NULL, LCD_MARK_PRIORITY, &s_mark_task,
                                LCD_MARK_CORE) != pdPASS) {
        s_mark_task = NULL;
        return false;
    }
    return true;
}

void fos_lcd_st7701s_set_cursor_sprite(fos_cursor_sprite_fn sprite)
{
    s_cursor_sprite = sprite;
}

/* The render task, after the dispatcher moved the cursor or hid it. */
void fos_lcd_st7701s_cursor(bool visible, int x, int y, int scene_w, int scene_h, int shape, int rotation)
{
    if (!s_ready || !s_cursor_sprite) return;
    if (!visible && !s_cursor.visible) return;
    if (!s_cursor.saved) {
        /* The first move: room for the pixels under the cursor. */
        s_cursor.saved = heap_caps_malloc(LCD_CURSOR_SAVED_WORDS * sizeof(uint16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!s_cursor.saved) return;
    }
    if (!mark_task_ready()) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    s_cursor.visible = visible;
    s_cursor.x = x;
    s_cursor.y = y;
    s_cursor.scene_w = scene_w;
    s_cursor.scene_h = scene_h;
    s_cursor.shape = shape;
    s_cursor.rotation = rotation;
    xSemaphoreGive(s_mark_lock);
    xTaskNotifyGive(s_mark_task);
}

/* present_back: the cursor leaves the buffers it may be in before either
 * moves; the mark's task draws it over the new picture once that is on the
 * glass. */
static bool cursor_wanted(void)
{
    return s_cursor.visible;
}

static void cursor_away_for_present(void)
{
    if (!s_mark_lock || !s_cursor.drawn_in) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    cursor_away();
    xSemaphoreGive(s_mark_lock);
}

void fos_lcd_st7701s_loading_begin(uint32_t since_tick, int rotation)
{
    if (!s_ready || s_splash_on || !s_mark.draw) return;
    if (!s_mark.saved) {
        /* The first switch: room for the pixels under the mark. */
        s_mark.saved = heap_caps_malloc(LCD_MARK_SAVED_WORDS * sizeof(uint16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!s_mark.saved) return;
        s_mark.saved_words = LCD_MARK_SAVED_WORDS;
    }
    if (!mark_task_ready()) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    uint16_t *before = s_mark.drawn_in;
    bool begun = fos_lcd_loading_begin(&s_mark, rotation, since_tick * portTICK_PERIOD_MS);
    count_mark_move(before);
    xSemaphoreGive(s_mark_lock);
    if (begun) xTaskNotifyGive(s_mark_task);
}

/* present_back, and a switch that ends without a picture. Only the render
 * task begins a mark, so one that is neither loading nor up is not about to
 * be either, and the lock is left alone on every other frame. */
void fos_lcd_st7701s_loading_end(void)
{
    if (!s_mark_lock || (!s_mark.active && !s_mark.drawn_in)) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    uint16_t *before = s_mark.drawn_in;
    fos_lcd_loading_end(&s_mark);
    count_mark_move(before);
    xSemaphoreGive(s_mark_lock);
}

/* ------------------------------------------------------- a lit press */

void fos_lcd_st7701s_press_begin(int x0, int y0, int x1, int y1)
{
    if (!s_ready || s_splash_on || s_updating) return;
    if (!s_press.saved) {
        /* The first press: room for the biggest box lit (a quarter of the
         * panel), in PSRAM. */
        size_t words = (size_t)s_width * (size_t)s_height * FOS_LCD_PRESS_MAX_SHARE_PERCENT / 100u;
        s_press.saved = heap_caps_malloc(words * sizeof(uint16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!s_press.saved) return;
        s_press.saved_words = words;
        s_press.width = s_width;
        s_press.height = s_height;
    }
    if (!mark_task_ready()) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    /* Not over the loading mark: the switch it says is the newer news. */
    if (!s_mark.drawn_in) {
        /* The mouse cursor sits over a press as over the mark: off first, and
         * the mark's task draws it again. One already up (another box,
         * another buffer) is put back from this task: its buffer's count
         * stays moved. */
        bool cursor = s_cursor.drawn_in != NULL;
        cursor_away();
        press_put_back(false);
        fos_lcd_press_draw(&s_press, scanned_buffer(), x0, y0, x1, y1);
        count_press_move(NULL);
        if (cursor) xTaskNotifyGive(s_mark_task);
    }
    xSemaphoreGive(s_mark_lock);
}

void fos_lcd_st7701s_press_release(int linger_ms)
{
    if (!s_mark_lock || !s_press.drawn_in) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    if (s_press.drawn_in) s_press_until_us = esp_timer_get_time() + (int64_t)linger_ms * 1000;
    xSemaphoreGive(s_mark_lock);
    xTaskNotifyGive(s_mark_task);
}

void fos_lcd_st7701s_press_end(void)
{
    if (!s_mark_lock || !s_press.drawn_in) return;
    xSemaphoreTake(s_mark_lock, portMAX_DELAY);
    bool cursor = s_cursor.drawn_in != NULL;
    cursor_away();
    press_put_back(false);
    xSemaphoreGive(s_mark_lock);
    if (cursor) xTaskNotifyGive(s_mark_task);
}

int fos_lcd_st7701s_init(void)
{
    if (s_ready) return 0;
    if (expander_init() != ESP_OK) return 1;
    controller_init();
    if (rgb_init_on_isr_core() != ESP_OK) return 1;
    /* Black with the FrameOS mark until the first picture, not a white
     * panel for the seconds Wi-Fi, the runtime and the scene take: every
     * buffer, so whichever is scanned shows it. */
    fos_lcd_splash_t *splash = fos_lcd_splash_open();
    for (int i = 0; i < LCD_FBS; i++) {
        memset(s_fbs[i], 0, LCD_FB_BYTES);
        fos_lcd_splash_draw(splash, (uint16_t *)s_fbs[i], s_width, s_height, 0, false);
    }
    backlight_set(true);
    s_ready = true;
    s_splash_on = true;
    if (xTaskCreate(splash_task, "fos_splash", 2048, splash, 1, NULL) != pdPASS) {
        s_splash_on = false;
        fos_lcd_splash_close(splash);
    }
    ESP_LOGI(TAG, "%s %dx%d up: RGB565 scan-out from PSRAM, pclk %lu Hz", s_board->preset, s_width,
             s_height, (unsigned long)s_board->pclk_hz);
    return 0;
}

void fos_lcd_st7701s_display(uint8_t *buf)
{
    if (!s_ready || !buf) return;
    hold_writer();
    /* Into the buffer nobody scans, then switched in whole at a frame
     * boundary: the picture changes from one frame to the next. A picture
     * drawn straight into that buffer (fos_lcd_st7701s_back_buffer) is
     * already there. */
    uint8_t *back = s_drawing >= 0 && buf == s_fbs[s_drawing] ? buf : NULL;
    if (!back) {
        back = writable_back();
        if (buf != back) {
            memcpy(back, buf, LCD_FB_BYTES);
            s_generation[buffer_index(back)]++;
        }
    }
    present_back();
    release_writer();
}

void fos_lcd_st7701s_clear(void)
{
    if (!s_ready) return;
    hold_writer();
    uint8_t *back = writable_back();
    fill_buffer(back, 0xFFFF);
    s_generation[buffer_index(back)]++;
    present_back();
    release_writer();
}

uint8_t *fos_lcd_st7701s_back_buffer(uint32_t *generation)
{
    if (!s_ready) return NULL;
    hold_writer();
    uint8_t *back = writable_back();
    if (generation) *generation = s_generation[buffer_index(back)];
    return back;
}

void fos_lcd_st7701s_mark_written(const uint8_t *buf)
{
    int index = buffer_index(buf);
    if (index >= 0) s_generation[index]++;
}

int64_t fos_lcd_st7701s_buffer_generation(const uint8_t *buf)
{
    int index = buffer_index(buf);
    return index < 0 ? -1 : (int64_t)s_generation[index];
}

void fos_lcd_st7701s_release_back_buffer(void)
{
    if (!s_ready) return;
    release_writer();
}

void fos_lcd_st7701s_set_before_write_hook(void (*hook)(const uint8_t *buf))
{
    s_before_write = hook;
}

void fos_lcd_st7701s_sleep(void)
{
    /* Keep showing the frame. */
}

esp_err_t fos_lcd_st7701s_i2c_bus(int sda, int scl, void **bus)
{
    if (bus) *bus = NULL;
    if (!s_bus || sda != s_board->i2c_sda || scl != s_board->i2c_scl) return ESP_ERR_NOT_FOUND;
    if (bus) *bus = s_bus;
    return ESP_OK;
}

esp_err_t fos_lcd_st7701s_backlight(bool on)
{
    if (!s_ready) return ESP_ERR_INVALID_STATE;
    backlight_set(on);
    return ESP_OK;
}

/* ------------------------------------------------- the updating screen */

/* A flash write switches the cache off, which holds off the interrupt that
 * refills the bounce buffers from PSRAM, and a page program outlasts the
 * 0.9 ms those buffers last: the DMA scans the two stale buffers over and
 * over until the write ends and the next blank restarts it. One write is one
 * disturbed frame; a scene store is hundreds of them with erases of 70 ms to
 * 1.5 s between, and the glass shows the picture torn into repeating bands
 * the whole way through. No refill can run from PSRAM while the cache is
 * off, so the picture cannot be kept whole: for the store the glass shows the
 * FrameOS mark on black with "Updating" under it (the boot splash's drawing,
 * the word clipped out of its firmware line: no bytes of its own). Where
 * that tears, the bands are black, and the mark and the word
 * are back at every blank. The screen is presented like a picture, so the one
 * from before stays in its buffer and comes back if no new picture follows
 * (a store that failed); until the end, nothing else is presented. The timer
 * is what ends a store that never reaches its end. */
#define LCD_UPDATING_MAX_MS 120000u

static void draw_updating(uint8_t *fb)
{
    fos_lcd_splash_t *splash = fos_lcd_splash_open();
    memset(fb, 0, LCD_FB_BYTES);
    fos_lcd_splash_draw(splash, (uint16_t *)fb, s_width, s_height, 0, false);
    fos_lcd_splash_draw_status(splash, (uint16_t *)fb, s_width, s_height,
                               FOS_LCD_SPLASH_UPDATING);
    fos_lcd_splash_close(splash);
}

/* The esp_timer task: a store that never ended. The picture from before
 * comes back if nobody is drawing; a writer holding the lock is about to
 * present a picture of its own now that the screen lets it. */
static void updating_timed_out(void *arg)
{
    (void)arg;
    if (!s_updating) return;
    bool locked = xSemaphoreTake(s_write_lock, 0) == pdTRUE;
    fos_lcd_st7701s_updating_end(!locked);
    if (locked) xSemaphoreGive(s_write_lock);
}

void fos_lcd_st7701s_updating_begin(void)
{
    if (!s_ready) return;
    if (!s_updating_timer) {
        const esp_timer_create_args_t args = {.callback = updating_timed_out, .name = "fos_lcd_upd"};
        if (esp_timer_create(&args, &s_updating_timer) != ESP_OK) s_updating_timer = NULL;
    }
    if (s_updating_timer) {
        esp_timer_stop(s_updating_timer);
        esp_timer_start_once(s_updating_timer, (uint64_t)LCD_UPDATING_MAX_MS * 1000u);
    }
    if (s_updating) return;
    s_updating_since_us = esp_timer_get_time();
    s_updating_count++;
    s_updating_shown = -1;
    if (s_splash_on) {
        /* Still booting: the splash is up, and takes the line. */
        fos_lcd_st7701s_splash_status(FOS_LCD_SPLASH_UPDATING);
        s_updating = true;
        return;
    }
    /* From whichever task stores (USB, HTTP, the cloud, the backend sync on
     * the render task): the writer's lock, unless this task holds it. */
    bool held = xSemaphoreGetMutexHolder(s_write_lock) == xTaskGetCurrentTaskHandle();
    if (!held) xSemaphoreTake(s_write_lock, portMAX_DELAY);
    if (s_drawing < 0) {
        uint8_t *back = writable_back();
        draw_updating(back);
        s_generation[buffer_index(back)]++;
        present_back();
        s_updating_shown = s_pending_front;
    }
    /* Else a render of this task's is half drawn: the store runs over the
     * picture showing, as it did before the screen existed. */
    s_updating = true;
    if (!held) xSemaphoreGive(s_write_lock);
}

void fos_lcd_st7701s_updating_end(bool picture_follows)
{
    if (!s_ready || !s_updating) return;
    if (s_updating_timer) esp_timer_stop(s_updating_timer);
    s_updating_ms = (uint32_t)((esp_timer_get_time() - s_updating_since_us) / 1000);
    s_updating = false;
    if (picture_follows || s_updating_shown < 0) return;
    /* No new picture is coming: the one from before, still in s_front, goes
     * back on the glass at the next frame boundary. */
    bool held = xSemaphoreGetMutexHolder(s_write_lock) == xTaskGetCurrentTaskHandle();
    if (!held) xSemaphoreTake(s_write_lock, portMAX_DELAY);
    if (s_pending_front == s_updating_shown) {
        esp_lcd_panel_draw_bitmap(s_panel, 0, 0, s_width, s_height, s_fbs[s_front]);
        xSemaphoreTake(s_frame_done, 0);
        s_presented_at = s_frames;
        s_pending_front = -1;
    }
    s_updating_shown = -1;
    if (!held) xSemaphoreGive(s_write_lock);
}

bool fos_lcd_st7701s_stats(fos_lcd_st7701s_stats_t *out, bool reset)
{
    if (!s_ready) return false;
    if (out) {
        out->pclk_hz = s_pclk_hz;
        out->frame_us = s_frame_us;
        out->frames = s_frames;
        out->glitches = s_glitches;
        out->max_deviation_us = s_max_deviation_us;
        out->late_refills = s_late_refills;
        out->updating_count = s_updating_count;
        out->updating_now = s_updating;
        out->updating_ms = s_updating ? (uint32_t)((esp_timer_get_time() - s_updating_since_us) / 1000)
                                      : s_updating_ms;
        out->slack_us = s_slack_us;
        out->now_us = esp_timer_get_time();
        uint32_t next = s_recent_next;
        uint32_t count = next < LCD_RECENT_GLITCHES ? next : LCD_RECENT_GLITCHES;
        out->recent_count = (uint8_t)count;
        for (uint32_t i = 0; i < count; i++) {
            uint32_t slot = (next - count + i) % LCD_RECENT_GLITCHES;
            out->recent[i].at_us = s_recent_at[slot];
            out->recent[i].deviation_us = s_recent_dev[slot];
        }
    }
    if (reset) {
        s_frames = 0;
        s_glitches = 0;
        s_max_deviation_us = 0;
        s_late_refills = 0;
        s_last_frame_at_us = 0;
        s_recent_next = 0;
    }
    return true;
}

esp_err_t fos_lcd_st7701s_set_pclk(uint32_t hz)
{
    if (!s_ready) return ESP_ERR_INVALID_STATE;
    if (hz < 4000000u || hz > 30000000u) return ESP_ERR_INVALID_ARG;
    esp_err_t err = esp_lcd_rgb_panel_set_pclk(s_panel, hz);
    if (err == ESP_OK) {
        timing_for_pclk(hz);
        s_frames = 0;
        s_glitches = 0;
        s_late_refills = 0;
        s_max_deviation_us = 0;
    }
    return err;
}

#else /* !SOC_LCD_RGB_SUPPORTED: the chip has no RGB LCD peripheral (ESP32-C3) */

void fos_lcd_st7701s_set_backlight_hook(void (*hook)(bool on))
{
    (void)hook;
}

int fos_lcd_st7701s_init(void)
{
    ESP_LOGE(TAG, "this chip has no RGB LCD peripheral");
    return 1;
}
void fos_lcd_st7701s_display(uint8_t *buf) { (void)buf; }
void fos_lcd_st7701s_clear(void) {}
uint8_t *fos_lcd_st7701s_back_buffer(uint32_t *generation)
{
    if (generation) *generation = 0;
    return NULL;
}
void fos_lcd_st7701s_mark_written(const uint8_t *buf) { (void)buf; }
int64_t fos_lcd_st7701s_buffer_generation(const uint8_t *buf)
{
    (void)buf;
    return -1;
}
void fos_lcd_st7701s_release_back_buffer(void) {}
void fos_lcd_st7701s_set_before_write_hook(void (*hook)(const uint8_t *buf)) { (void)hook; }
void fos_lcd_st7701s_sleep(void) {}
esp_err_t fos_lcd_st7701s_i2c_bus(int sda, int scl, void **bus)
{
    (void)sda;
    (void)scl;
    if (bus) *bus = NULL;
    return ESP_ERR_NOT_SUPPORTED;
}
void fos_lcd_st7701s_splash_status(fos_lcd_splash_status_t status) { (void)status; }
void fos_lcd_st7701s_set_loading_mark(fos_loading_mark_fn mark) { (void)mark; }
void fos_lcd_st7701s_set_cursor_sprite(fos_cursor_sprite_fn sprite) { (void)sprite; }
void fos_lcd_st7701s_cursor(bool visible, int x, int y, int scene_w, int scene_h, int shape, int rotation)
{
    (void)visible;
    (void)x;
    (void)y;
    (void)scene_w;
    (void)scene_h;
    (void)shape;
    (void)rotation;
}
void fos_lcd_st7701s_loading_begin(uint32_t since_tick, int rotation)
{
    (void)since_tick;
    (void)rotation;
}
void fos_lcd_st7701s_loading_end(void) {}
void fos_lcd_st7701s_press_begin(int x0, int y0, int x1, int y1)
{
    (void)x0;
    (void)y0;
    (void)x1;
    (void)y1;
}
void fos_lcd_st7701s_press_release(int linger_ms) { (void)linger_ms; }
void fos_lcd_st7701s_press_end(void) {}
esp_err_t fos_lcd_st7701s_backlight(bool on)
{
    (void)on;
    return ESP_ERR_NOT_SUPPORTED;
}
void fos_lcd_st7701s_updating_begin(void) {}
void fos_lcd_st7701s_updating_end(bool picture_follows) { (void)picture_follows; }
bool fos_lcd_st7701s_stats(fos_lcd_st7701s_stats_t *out, bool reset)
{
    (void)out;
    (void)reset;
    return false;
}
esp_err_t fos_lcd_st7701s_set_pclk(uint32_t hz)
{
    (void)hz;
    return ESP_ERR_NOT_SUPPORTED;
}

#endif
