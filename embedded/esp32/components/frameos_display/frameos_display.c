#include "frameos_display.h"

#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "DEV_Config.h"
#include "EPD_Waveform.h"
#include "epd_3in97_ssd2677.h"
#include "fos_partial_refresh.h"
#include "fos_refresh_queue.h"
#include "frameos_panel_table.h"
#include "it8951.h"
#include "lcd_qspi_amoled.h"
#include "lcd_st7701s_rgb.h"
#include "photo_painter_pmic.h"
#include "usb_disk_panel.h"
#include "xteink_x4pro.h"

static const char *TAG = "fos_display";

void EPD_7IN3E_SetPhotoPainterMode(int enabled) __attribute__((weak));
void EPD_13IN3E_SetVariant(int variant) __attribute__((weak));
#define FOS_EPD_13IN3E_VARIANT_WAVESHARE 0
#define FOS_EPD_13IN3E_VARIANT_T133A01 1
#define FOS_EPD_13IN3E_VARIANT_GDEP133C02 2
#define FOS_EPD_13IN3E_VARIANT_GDEB0709E01 3

static const fos_panel_entry_t *s_panel = NULL;
static bool s_module_ready = false;
/* A panel whose size is the frame's (USB_DISK): its picture's, 0 the table's. */
static int s_picture_width = 0, s_picture_height = 0;
static void *(*s_lend_i2c_bus)(int sda, int scl) = NULL;
static bool s_photo_painter = false;
static int8_t s_panel_pins[7] = {-1, -1, -1, -1, -1, -1, -1};

/* What a panel with a partial waveform shows, byte for byte: every picture
 * that reaches the glass goes through fos_display_blit or fos_display_update
 * and is copied here, whoever drew it (a status screen, an overlay). */
static const fos_panel_partial_t *s_partial = NULL;
/* The frame picked the pulse waveform (the SSD2677's, docs/epaper-waveforms.md
 * "Pulse"): a partial update is a pulse of about 60 ms, the panel is fast
 * (a scene below a second animates), and the pulses that settle a picture
 * run between renders (fos_display_pulse_step). */
static bool s_pulses = false;
/* The frame picked the grey partial (docs/epaper-waveforms.md "Grey
 * partial") on a panel with partial updates: a scene below a second is paced
 * by the glass (fos_display_animates). */
static bool s_grey = false;
/* ... on the Sticky's four greys (FOS_SSD2677_4G_PANEL): while pictures come
 * quickly a change to a grey is drawn black or white (`grey_quick`,
 * fos_ssd2677_halftone), and the glass copy holds what was drawn. The greys
 * are then owed: drawn by the settle once the pictures stop
 * (fos_display_settle_due), or by any update that is not quick. */
static bool s_grey4 = false;
static bool s_greys_owed = false;
static bool s_moving = false; /* fos_display_set_moving */
/* The waveforms the panel offers, a bit per code (fos_display_waveforms). */
static unsigned s_waveforms = 1u << EPD_WAVEFORM_STOCK;
static void partial_shutdown(void);
static uint8_t *s_glass = NULL;
static bool s_glass_known = false;
static uint32_t s_partials_since_full = 0;
/* Where those partial updates moved pixels, tile by tile: the ghosts are
 * there (fos_partial_refresh.h). */
static fos_ghost_t s_ghost;
static uint16_t *s_ghost_flips = NULL;
static fos_ghost_wear_t s_wear;
/* The first partial update since the last full refresh. */
static int64_t s_first_partial_us = 0;
/* The panel is left awake after a partial update, its analog supply on: its
 * reset and deep sleep are 300 ms of every update, and the next tap is usually
 * moments away. A few idle seconds turn the supply off and keep the controller
 * awake, which costs the next tap under 100 ms; minutes put it in deep sleep. */
static bool s_panel_awake = false;
static bool s_panel_rested = false;
static int64_t s_last_partial_us = 0;
/* When the last picture, whole or in part, was on its way to the glass: the
 * quiet a waveform's stock refresh waits for is counted from it. */
static int64_t s_last_drawn_us = 0;
/* The glass had its voltages on for FOS_VOLTAGES_ON_OWED_US in one stretch
 * since its last full refresh (fos_partial_refresh.h): it is owed one, in a
 * quiet moment, the voltages down again or not. */
static bool s_voltages_owed = false;
#define FOS_PANEL_ANALOG_US (10 * 1000000LL)
#define FOS_PANEL_AWAKE_US (300 * 1000000LL)
/* The IT8951's standby is not rested: its first waveform after one costs 600
 * ms more than the next (measured on a reTerminal E1003, 2026-11-09), so it
 * stays up until the panel is parked. */
/* The ghosts a tapping session left (fos_partial_refresh.h), once it is
 * clearly over: the refresh is seconds in which a tap would wait. */
#define FOS_PANEL_CLEAN_US (30 * 1000000LL)
/* A pixel a partial update left black or white is held there by a charge no
 * waveform balanced: a glass partially updated a day ago is cleaned when
 * idle, ghosts or not (the panel makers' "refresh at least every 24 hours"). */
#define FOS_PANEL_HELD_US (24 * 3600 * 1000000LL)
/* After this long without an update the greys a tapping session drew as a
 * halftone go up properly (it8951.c): a GC16 of 580 ms that a tap landing
 * meanwhile waits out, so not while a finger is down or a press is queued
 * (fos_client.c), and not 2.5 s after the last picture, the gap between two
 * taps of somebody reading (2026-11-24). */
#define FOS_PANEL_SETTLE_US (4500 * 1000LL)
/* The grey partial's settle is a pass of a tenth to a quarter of a second
 * that flashes nothing: as soon as the pictures stand still
 * (fos_grey_settles; the reTerminal Sticky, 2026-12-22). */
#define FOS_PANEL_GREY_SETTLE_US (600 * 1000LL)
/* ... and its register mode is left with the voltages off a second after the
 * last update, the settle it owes first: with them up 10 s (its VCOM on the
 * glass) darker stains crept into the white after grey updates, and none
 * after a full refresh, which takes them down at once; down after a second,
 * the glass looked good (the same Sticky, 2026-12-22). */
#define FOS_PANEL_GREY_ANALOG_US (1000 * 1000LL)
/* A partial update sends two whole frames: the SSD1677's rated write clock.
 * The Sticky's SSD2677 takes its 96 KB stream at ESPHome's 10 MHz (Seeed's
 * own code runs the bus at 2, SolarOS at 20: not tried on this wiring). */
#define FOS_PARTIAL_SPI_HZ (20 * 1000 * 1000)
#define FOS_SSD2677_SPI_HZ (10 * 1000 * 1000)
/* The PicPak's four-color glass at the clock open-picpak drives it at (its
 * own firmware runs 1 MHz; the default 8 has not been tried on it): 30 KB a
 * picture is 60 ms of a 19 s refresh. */
#define FOS_PICPAK_PANEL "EPD_4in2yr"
#define FOS_PICPAK_SPI_HZ (4 * 1000 * 1000)

/* The render's box for the next update (fos_display_hint_damage), and whether
 * the controller holds exactly what the canvas held after the last render's
 * update: a box says where the canvas changed since, so it is only good while
 * nothing else went onto the glass or into the canvas in between. */
static bool s_hint_armed = false;
static bool s_hint_whole = false;
static fos_it8951_rect_t s_hint_box;
static bool s_chain_ok = false;

/* The controller's bring-up at boot (fos_display_warm_up), given once done. */
static SemaphoreHandle_t s_warm_done = NULL;
static void warm_wait(void)
{
    SemaphoreHandle_t done = s_warm_done;
    if (!done) return;
    xSemaphoreTake(done, portMAX_DELAY);
    xSemaphoreGive(done);
}

static bool is_photo_painter_hardware(const fos_display_config_t *config)
{
    return config && config->hardware_preset &&
           strcmp(config->hardware_preset, "waveshare_esp32_s3_photopainter") == 0;
}

/* Seeed reTerminal E1004 and XIAO EE02: the same 1200x1600 Spectra 6 panel
 * class as the Waveshare 13.3" E6 and driven by the same EPD_13in3e code, but
 * their T133A01 panel wants the vendor's own analogue tuning in the init
 * sequence. Like the PhotoPainter PMIC, that is a fact about the board, so
 * the preset selects it; the panel key stays EPD_13in3e everywhere else. */
static bool has_t133a01_panel(const fos_display_config_t *config)
{
    return config && config->hardware_preset &&
           (strcmp(config->hardware_preset, "seeed_reterminal_e1004") == 0 ||
            strcmp(config->hardware_preset, "seeed_xiao_ee02") == 0);
}

/* Good Display's ESP32-133C02 carries its own GDEP133C02: Waveshare's
 * registers, refreshed the way Good Display's driver does. */
static bool has_gdep133c02_panel(const fos_display_config_t *config)
{
    return config && config->hardware_preset &&
           strcmp(config->hardware_preset, "gooddisplay_esp32_133c02") == 0;
}

/* Seeed's 7.09" XIAO ePaper DIY Kit: the EE02 with a GDEB0709E01 in the
 * 13.3" panel's place, as many pixels split the same way. */
static bool has_gdeb0709e01_panel(const fos_display_config_t *config)
{
    return config && config->hardware_preset &&
           strcmp(config->hardware_preset, "seeed_xiao_ee02_7in09") == 0;
}

/* Seeed reTerminal E1003 and XIAO EE03: the Waveshare 10.3" HAT's ED103TC2
 * behind the same IT8951, panel key EPD_10in3, but Seeed's own build of it:
 * its own VCOM, columns that run right to left and a controller that must be
 * told the temperature (it8951.c; Seeed_GFX2 drives both boards the same).
 * Selected by the preset, like the T133A01 tuning. */
static bool has_seeed_it8951_panel(const fos_display_config_t *config)
{
    return config && config->hardware_preset &&
           (strcmp(config->hardware_preset, "seeed_reterminal_e1003") == 0 ||
            strcmp(config->hardware_preset, "seeed_xiao_ee03") == 0);
}

static size_t panel_buffer_size(int width, int height, fos_pixel_format_t format)
{
    if (width <= 0 || height <= 0) return 0;
    switch (format) {
        case FOS_PIXEL_1BPP:
            return (((size_t)width + 7u) / 8u) * (size_t)height;
        case FOS_PIXEL_DUAL_1BPP_RED:
        case FOS_PIXEL_DUAL_1BPP_YELLOW:
            return (((size_t)width + 7u) / 8u) * (size_t)height * 2u;
        case FOS_PIXEL_2BPP_GRAY:
        case FOS_PIXEL_2BPP_BWYR:
            return (((size_t)width + 3u) / 4u) * (size_t)height;
        case FOS_PIXEL_4BPP_7COLOR:
        case FOS_PIXEL_4BPP_SPECTRA6:
        case FOS_PIXEL_4BPP_GRAY:
            return (((size_t)width + 1u) / 2u) * (size_t)height;
        case FOS_PIXEL_RGB565:
            return (size_t)width * (size_t)height * 2u;
        default:
            return 0;
    }
}

static const fos_panel_entry_t *panel_named(const char *name)
{
    for (size_t i = 0; i < fos_panel_table_count; i++) {
        if (strcmp(fos_panel_table[i].name, name) == 0) return &fos_panel_table[i];
    }
    return NULL;
}

esp_err_t fos_display_init(const fos_display_config_t *config)
{
    s_panel = NULL;
    if (!config) {
        return ESP_ERR_INVALID_ARG;
    }
    if (!config->panel || !config->panel[0] || strcmp(config->panel, "none") == 0) {
        ESP_LOGI(TAG, "no panel configured (headless)");
        return ESP_OK;
    }

    const fos_panel_entry_t *entry = panel_named(config->panel);
    if (!entry) {
        ESP_LOGE(TAG, "panel %s is not supported by this firmware", config->panel);
        return ESP_ERR_NOT_FOUND;
    }
    /* The XTEINK X4 Pro's glass is one of three controllers by batch, the
     * reTerminal Sticky's one of two: asked which, on its pins, before the
     * SPI bus takes them (xteink_x4pro.h, epd_3in97_ssd2677.h). */
    const char *asked = NULL;
    if (strcmp(entry->name, FOS_X4PRO_AUTO_PANEL) == 0) {
        asked = fos_x4pro_panel_name(
            fos_x4pro_detect(config->sck, config->mosi, config->cs, config->dc, config->rst, config->busy));
    } else if (strcmp(entry->name, "EPD_3in97") == 0 &&
               fos_ssd2677_detect(config->sck, config->mosi, config->cs, config->dc, config->rst, config->busy,
                                  config->pwr)) {
        asked = FOS_SSD2677_PANEL;
    }
    const fos_panel_entry_t *answered = asked ? panel_named(asked) : NULL;
    if (answered) entry = answered;
    if (entry->requires_cs2 && config->cs2 < 0) {
        ESP_LOGE(TAG, "panel %s requires pins.cs2 for the second chip-select", entry->name);
        return ESP_ERR_INVALID_ARG;
    }
    if (entry->bus == FOS_PANEL_BUS_SPI_READ && config->dc < 0) {
        ESP_LOGE(TAG, "panel %s answers on MISO: set pins.dc to the controller's MISO GPIO", entry->name);
        return ESP_ERR_INVALID_ARG;
    }

    bool photo_painter = is_photo_painter_hardware(config);
    s_photo_painter = photo_painter;
    if (EPD_7IN3E_SetPhotoPainterMode) {
        EPD_7IN3E_SetPhotoPainterMode(photo_painter ? 1 : 0);
    }
    if (EPD_13IN3E_SetVariant) {
        EPD_13IN3E_SetVariant(has_t133a01_panel(config)       ? FOS_EPD_13IN3E_VARIANT_T133A01
                              : has_gdep133c02_panel(config)  ? FOS_EPD_13IN3E_VARIANT_GDEP133C02
                              : has_gdeb0709e01_panel(config) ? FOS_EPD_13IN3E_VARIANT_GDEB0709E01
                                                              : FOS_EPD_13IN3E_VARIANT_WAVESHARE);
    }
    fos_it8951_set_variant(has_seeed_it8951_panel(config) ? FOS_IT8951_VARIANT_SEEED_E1003
                                                          : FOS_IT8951_VARIANT_WAVESHARE);
    /* The experimental waveform (docs/epaper-waveforms.md), before the
     * panel's first init: the Spectra 6 one is made there. Only on a panel
     * that offers it; any other runs its own. */
    s_waveforms = EPD_WaveformsForPanel(entry->name);
    int waveform = config->epaper_waveform;
    if (waveform == EPD_WAVEFORM_UNSET) waveform = EPD_WaveformDefaultForPanel(entry->name);
    if (waveform != EPD_WAVEFORM_STOCK && (waveform >= EPD_WAVEFORM_COUNT || !(s_waveforms & (1u << waveform)))) {
        ESP_LOGW(TAG, "waveform %s is not one panel %s offers; stock",
                 EPD_WaveformId(waveform) ? EPD_WaveformId(waveform) : "?", entry->name);
        waveform = EPD_WAVEFORM_STOCK;
    }
    EPD_SetWaveform(waveform);
    EPD_SetWaveformOptions(config->epaper_waveform_options);
    s_pulses = waveform == EPD_WAVEFORM_PULSE;
    s_grey = waveform == EPD_WAVEFORM_GREY_PARTIAL;
    if (s_pulses) fos_ssd2677_pulse_profile_from_options();
    if (waveform == EPD_WAVEFORM_GREY_PARTIAL) fos_ssd2677_grey_profile_from_options();
    if (waveform != EPD_WAVEFORM_STOCK) {
        ESP_LOGI(TAG, "waveform %s (experimental), options \"%s\"", EPD_WaveformId(waveform),
                 config->epaper_waveform_options ? config->epaper_waveform_options : "");
    }

    /* The RGB LCD's control wiring (its IO expander, its 3-wire SPI, its
     * backlight) is the board's, not the panel's: the preset picks the
     * table, like the PhotoPainter's PMIC and the E1004's panel tuning;
     * without a preset the panel names the board. */
    fos_lcd_st7701s_select_board(config->hardware_preset, entry->name);
    fos_lcd_qspi_select_board(config->hardware_preset, entry->name);

    if (photo_painter) {
        esp_err_t pmic_err = fos_photo_painter_enable_epd_power(s_lend_i2c_bus);
        if (pmic_err != ESP_OK) {
            ESP_LOGW(TAG, "PhotoPainter PMIC EPD power init failed: %s",
                     esp_err_to_name(pmic_err));
        }
    }

    DEV_SetPinConfig(config->rst, config->dc, config->cs, config->cs2, config->busy,
                     config->sck, config->mosi, config->pwr);
    s_partial = NULL;
    for (size_t i = 0; i < FOS_PANEL_PARTIAL_COUNT; i++) {
        if (strcmp(fos_panel_partial_table[i].name, entry->name) == 0) s_partial = &fos_panel_partial_table[i];
    }
    /* The Sticky's four greys have partial updates only on the grey partial
     * waveform: the OTP's partial waveform is one bit a pixel. */
    if (strcmp(entry->name, FOS_SSD2677_4G_PANEL) == 0 && waveform != EPD_WAVEFORM_GREY_PARTIAL) s_partial = NULL;
    if (!s_partial) s_grey = false;
    s_grey4 = s_grey && strcmp(entry->name, FOS_SSD2677_4G_PANEL) == 0;
    const int8_t panel_pins[] = {config->rst, config->dc, config->cs, config->cs2,
                                 config->busy, config->sck, config->mosi};
    memcpy(s_panel_pins, panel_pins, sizeof(s_panel_pins));
    if (entry->bus == FOS_PANEL_BUS_SPI_READ) {
        DEV_SetReadPin(config->dc);
        DEV_SetSpiClock(FOS_IT8951_SPI_HZ);
    } else {
        DEV_SetSpiClock(strcmp(entry->name, FOS_SSD2677_PANEL) == 0 || strcmp(entry->name, FOS_SSD2677_4G_PANEL) == 0
                            ? FOS_SSD2677_SPI_HZ
                        : strcmp(entry->name, FOS_PICPAK_PANEL) == 0 ? FOS_PICPAK_SPI_HZ
                        : s_partial                                  ? FOS_PARTIAL_SPI_HZ
                                                                     : 0);
    }
    s_panel = entry;
    s_picture_width = s_picture_height = 0;
    if (entry->bus == FOS_PANEL_BUS_USB) {
        /* Its buffer is the canvas, the scene's shape (main.c hands the size
         * over turned, fos_rotation is 0), which the stick serves turned
         * into the display's. The stick starts now, with no medium until the
         * first picture. */
        if (config->picture_width > 0 && config->picture_height > 0) {
            s_picture_width = config->picture_width;
            s_picture_height = config->picture_height;
        }
        fos_usb_disk_set_picture(fos_display_width(), fos_display_height());
        s_module_ready = true;
        if (fos_panel_init(entry) != 0) {
            ESP_LOGE(TAG, "panel %s failed to start", entry->name);
            s_panel = NULL;
            s_module_ready = false;
            return ESP_FAIL;
        }
    }
    /* An RGB LCD comes up now, not at the first blit: its scan-out starts
     * (a lit white screen instead of a dark one until Wi-Fi), and its IO
     * expander's I2C bus exists before the touch controller next to it
     * asks to join (fos_display_shared_i2c_bus, fos_touch_start). */
    if (entry->bus == FOS_PANEL_BUS_RGB || entry->bus == FOS_PANEL_BUS_QSPI) {
        /* The driver's board table is the glass's truth: a panel entry
         * whose size disagrees with the selected board would size the
         * render target and the backend's picture wrong. A QSPI AMOLED
         * comes up now too: its splash instead of a dark glass. */
        int drv_w = 0, drv_h = 0;
        if (entry->bus == FOS_PANEL_BUS_QSPI) fos_lcd_qspi_size(&drv_w, &drv_h);
        else fos_lcd_st7701s_size(&drv_w, &drv_h);
        if (drv_w != entry->width || drv_h != entry->height) {
            ESP_LOGE(TAG, "panel %s is %dx%d but the board's glass is %dx%d",
                     entry->name, entry->width, entry->height, drv_w, drv_h);
            s_panel = NULL;
            return ESP_ERR_INVALID_ARG;
        }
        s_module_ready = true;
        if (fos_panel_init(entry) != 0) {
            ESP_LOGE(TAG, "panel %s failed to start", entry->name);
            s_panel = NULL;
            s_module_ready = false;
            return ESP_FAIL;
        }
    }
    ESP_LOGI(TAG, "panel %s (%dx%d, fmt=%d, %u byte buffer)", entry->name,
             fos_display_width(), fos_display_height(), (int)fos_display_format(),
             (unsigned)fos_display_buffer_size());
    return ESP_OK;
}

void fos_display_set_temperature_hook(bool (*read_celsius)(int *celsius))
{
    fos_it8951_set_temperature_source(read_celsius);
    fos_ssd2677_set_temperature_source(read_celsius);
}

void fos_display_set_i2c_lender(void *(*lend_bus)(int sda, int scl))
{
    s_lend_i2c_bus = lend_bus;
}

bool fos_display_present(void) { return s_panel != NULL; }
const char *fos_display_selected_panel(void) { return s_panel ? s_panel->name : "none"; }
unsigned fos_display_waveforms(void) { return s_waveforms; }
int fos_display_width(void) { return s_panel ? (s_picture_width ? s_picture_width : s_panel->width) : 0; }
int fos_display_height(void) { return s_panel ? (s_picture_height ? s_picture_height : s_panel->height) : 0; }
fos_pixel_format_t fos_display_format(void)
{
    return s_panel ? (fos_pixel_format_t)s_panel->format : FOS_PIXEL_1BPP;
}

size_t fos_display_buffer_size(void)
{
    return panel_buffer_size(fos_display_width(), fos_display_height(), fos_display_format());
}

int fos_display_bus(void)
{
    return s_panel ? s_panel->bus : FOS_PANEL_BUS_SPI;
}

bool fos_display_is_lcd(void)
{
    return s_panel && (s_panel->bus == FOS_PANEL_BUS_RGB || s_panel->bus == FOS_PANEL_BUS_QSPI);
}

bool fos_display_is_rgb(void)
{
    return s_panel && s_panel->bus == FOS_PANEL_BUS_RGB;
}

bool fos_display_fast(void)
{
    return fos_display_is_lcd() || (s_panel && strncmp(s_panel->name, "RLCD_", 5) == 0) || s_pulses;
}

bool fos_display_animates(void)
{
    return fos_display_fast() || (s_grey && fos_ssd2677_grey_quick());
}

/* The QSPI AMOLED's driver (lcd_qspi_amoled.c) rather than the RGB LCD's:
 * the same calls, a controller that keeps its own picture. */
static bool is_qspi(void)
{
    return s_panel && s_panel->bus == FOS_PANEL_BUS_QSPI;
}

bool fos_display_round(void)
{
    return is_qspi() && fos_lcd_qspi_round();
}

int fos_display_corners(void)
{
    return is_qspi() ? fos_lcd_qspi_corners() : 0;
}

bool fos_display_paper(void)
{
    return s_panel && s_panel->bus == FOS_PANEL_BUS_USB;
}

bool fos_display_usb_disk(void)
{
    return s_panel && s_panel->bus == FOS_PANEL_BUS_USB;
}

const char *fos_display_name(void)
{
    return s_panel ? s_panel->name : "";
}

esp_err_t fos_display_power(bool on)
{
    if (!fos_display_is_lcd()) return ESP_ERR_NOT_SUPPORTED;
    return is_qspi() ? fos_lcd_qspi_power(on) : fos_lcd_st7701s_backlight(on);
}

esp_err_t fos_display_brightness(uint8_t level)
{
    return is_qspi() ? fos_lcd_qspi_brightness(level) : ESP_ERR_NOT_SUPPORTED;
}

void fos_display_boot_status(fos_lcd_splash_status_t status)
{
    if (is_qspi()) fos_lcd_qspi_splash_status(status);
    else if (fos_display_is_lcd()) fos_lcd_st7701s_splash_status(status);
}

void fos_display_set_loading_mark(fos_loading_mark_fn mark)
{
    fos_lcd_st7701s_set_loading_mark(mark);
    fos_lcd_qspi_set_loading_mark(mark);
}

uint8_t *fos_display_render_target(size_t *len, uint32_t *generation)
{
    if (len) *len = 0;
    if (generation) *generation = 0;
    if (!fos_display_is_lcd()) return NULL;
    uint8_t *target = is_qspi() ? fos_lcd_qspi_back_buffer(generation) : fos_lcd_st7701s_back_buffer(generation);
    if (target && len) *len = fos_display_buffer_size();
    return target;
}

void fos_display_mark_written(const uint8_t *buf)
{
    if (is_qspi()) fos_lcd_qspi_mark_written(buf);
    else if (fos_display_is_lcd()) fos_lcd_st7701s_mark_written(buf);
}

int64_t fos_display_buffer_generation(const uint8_t *buf)
{
    if (is_qspi()) return fos_lcd_qspi_buffer_generation(buf);
    return fos_display_is_lcd() ? fos_lcd_st7701s_buffer_generation(buf) : -1;
}

void fos_display_release_render_target(void)
{
    if (is_qspi()) fos_lcd_qspi_release_back_buffer();
    else if (fos_display_is_lcd()) fos_lcd_st7701s_release_back_buffer();
}

void fos_display_set_before_write_hook(void (*hook)(const uint8_t *buf))
{
    fos_lcd_st7701s_set_before_write_hook(hook);
    fos_lcd_qspi_set_before_write_hook(hook);
}

esp_err_t fos_display_shared_i2c_bus(int sda, int scl, void **bus)
{
    if (bus) *bus = NULL;
    if (!s_panel || s_panel->bus != FOS_PANEL_BUS_RGB || sda < 0 || scl < 0) return ESP_ERR_NOT_FOUND;
    return fos_lcd_st7701s_i2c_bus(sda, scl, bus);
}

size_t fos_display_panel_count(void)
{
    return fos_panel_table_count;
}

bool fos_display_panel_known(const char *name)
{
    if (!name) return false;
    if (strcmp(name, "none") == 0) return true;
    for (size_t i = 0; i < fos_panel_table_count; i++) {
        if (strcmp(fos_panel_table[i].name, name) == 0) return true;
    }
    return false;
}

const char *fos_display_panel_name(size_t index)
{
    return index < fos_panel_table_count ? fos_panel_table[index].name : "";
}

int fos_display_panel_width(size_t index)
{
    return index < fos_panel_table_count ? fos_panel_table[index].width : 0;
}

int fos_display_panel_height(size_t index)
{
    return index < fos_panel_table_count ? fos_panel_table[index].height : 0;
}

fos_pixel_format_t fos_display_panel_format(size_t index)
{
    return index < fos_panel_table_count
        ? (fos_pixel_format_t)fos_panel_table[index].format
        : FOS_PIXEL_1BPP;
}

/* Headroom beyond the two framebuffers for the Nim heap, QuickJS (capped at
 * 4MB but typically far less), pixie temporaries (fonts, gradients) and
 * allocator fragmentation. Empirically ~1.5MB is comfortable for the 800x480
 * scenes have been verified on an 8MB module; the 2026-08-14 probe on that
 * module measured ~1.3 MB of non-canvas render peak. Keep in sync with
 * EMBEDDED_RENDER_PSRAM_RESERVE_BYTES (backend) and EmbeddedReserveBytes
 * (frameos/src/frameos/utils/memory.nim). */
#define FOS_RENDER_PSRAM_RESERVE (1536u * 1024u)

bool fos_pixel_format_is_grey(fos_pixel_format_t format)
{
    return format == FOS_PIXEL_1BPP || format == FOS_PIXEL_2BPP_GRAY || format == FOS_PIXEL_4BPP_GRAY;
}

size_t fos_render_canvas_bits_per_pixel(int width, int height, size_t psram_total_bytes,
                                        fos_pixel_format_t format)
{
    if (width <= 0 || height <= 0) return 0;
    if (format == FOS_PIXEL_4BPP_GRAY) return 4;
    if (fos_pixel_format_is_grey(format)) return 8;
    (void)psram_total_bytes; /* no longer decides: every colour canvas is 565 */
    return 16;
}

size_t fos_display_canvas_bits_per_pixel(void)
{
    if (!s_panel) return 0;
    return fos_render_canvas_bits_per_pixel(fos_display_width(), fos_display_height(),
                                            heap_caps_get_total_size(MALLOC_CAP_SPIRAM),
                                            fos_display_format());
}

size_t fos_display_canvas_bytes(void)
{
    if (!s_panel) return 0;
    /* Rows of whole bytes: a 4-bit canvas of an odd width is padded. */
    return ((size_t)fos_display_width() * fos_display_canvas_bits_per_pixel() + 7u) / 8u *
           (size_t)fos_display_height();
}

size_t fos_display_render_psram_bytes(void)
{
    if (!s_panel) return 0;
    /* An RGB LCD scans three frame buffers of its own (lcd_st7701s_rgb.c), a
     * QSPI AMOLED keeps two (lcd_qspi_amoled.c). */
    size_t lcd_fbs = s_panel->bus == FOS_PANEL_BUS_RGB    ? 3u * fos_display_buffer_size()
                     : s_panel->bus == FOS_PANEL_BUS_QSPI ? 2u * fos_display_buffer_size()
                                                          : 0u;
    /* A USB disk's canvas is its panel buffer (main.c canvas_is_panel_picture). */
    if (s_panel->bus == FOS_PANEL_BUS_USB) return fos_display_buffer_size() + FOS_RENDER_PSRAM_RESERVE;
    return fos_display_canvas_bytes() + fos_display_buffer_size() + lcd_fbs + FOS_RENDER_PSRAM_RESERVE;
}

static esp_err_t ensure_module(void)
{
    if (s_module_ready) return ESP_OK;
    /* I2C panels (the SSD1306 OLED) own their bus and reuse the sck/mosi pins
     * as SCL/SDA; bringing up the EPD SPI module on the same GPIOs would take
     * them away. An RGB LCD brings up its own peripheral and has no SPI pins
     * at all. */
    if (s_panel && (s_panel->bus == FOS_PANEL_BUS_I2C || s_panel->bus == FOS_PANEL_BUS_RGB ||
                    s_panel->bus == FOS_PANEL_BUS_QSPI || s_panel->bus == FOS_PANEL_BUS_USB)) {
        s_module_ready = true;
        return ESP_OK;
    }
    if (DEV_Module_Init() != 0) {
        return ESP_FAIL;
    }
    s_module_ready = true;
    return ESP_OK;
}

esp_err_t fos_display_spi_bus_share(int miso_pin, int *host)
{
    if (s_panel && (s_panel->bus == FOS_PANEL_BUS_I2C || s_panel->bus == FOS_PANEL_BUS_RGB ||
                    s_panel->bus == FOS_PANEL_BUS_QSPI || s_panel->bus == FOS_PANEL_BUS_USB)) {
        return ESP_ERR_INVALID_STATE;
    }
    int shared = DEV_SPI_Bus_Share(miso_pin);
    if (shared < 0) return ESP_ERR_INVALID_STATE;
    if (host) *host = shared;
    return ESP_OK;
}

/* init, picture, refresh and sleep: the whole of a full refresh. Under one bus
 * hold: the drivers toggle CS by hand, so a shared card gets a word in only
 * while the panel sleeps through a wait with its chip selects high
 * (DEV_Delay_ms, fos_bus_share.h): a waveform, not a command. */
/* fos_display_refresh_ms: RTC memory, so the wake a key made knows it. */
static RTC_DATA_ATTR uint32_t s_refresh_ms;

uint32_t fos_display_refresh_ms(void)
{
    return s_refresh_ms;
}

static esp_err_t refresh_in_place(const uint8_t *buf)
{
    int64_t start = esp_timer_get_time();
    uint32_t lent = DEV_SPI_Bus_Yields();
    /* A controller that keeps the picture (the IT8951) waits for a waveform at
     * its next use (it8951.c): put to sleep here, it was waited for here, 1.7 s
     * of each of the E1003's scene switches. It stays up as after a partial
     * update, and is parked like one (fos_display_park_if_idle). */
    bool keep_awake = s_partial != NULL && s_partial->changed != NULL;
    DEV_SPI_Acquire();
    if (s_panel_awake && !keep_awake) {
        /* Left up by partial updates: down first, the full init starts cold.
         * Not the IT8951: its init only wakes it, its display waits for the
         * waveform running, and a standby costs its next waveform 600 ms. */
        s_panel->sleep();
        s_panel_awake = false;
    }
    if (fos_panel_init(s_panel) != 0) {
        DEV_SPI_Release();
        ESP_LOGE(TAG, "panel init failed");
        return ESP_FAIL;
    }
    s_panel->display((uint8_t *)buf);
    /* The pulse waveform goes on from the full refresh's picture as it is,
     * no sleep and no neutral mask between (epd_3in97_ssd2677.c). */
    if (s_pulses && fos_ssd2677_pulsing()) keep_awake = true;
    if (!keep_awake) s_panel->sleep();
    DEV_SPI_Release();
    if (keep_awake) {
        s_last_partial_us = esp_timer_get_time();
        s_panel_rested = false;
    }
    s_panel_awake = keep_awake;
    s_last_drawn_us = esp_timer_get_time();
    s_refresh_ms = (uint32_t)((s_last_drawn_us - start) / 1000);
    ESP_LOGI(TAG, "blit + refresh took %lu ms (bus lent %lu times)", (unsigned long)s_refresh_ms,
             (unsigned long)(DEV_SPI_Bus_Yields() - lent));
    return ESP_OK;
}

/* The picture on a glass with no partial updates, kept only while its
 * experimental waveform owes its stock refresh in a quiet moment: that
 * refresh draws it again (fos_display_stock_refresh). A panel with partial
 * updates has s_glass for it. */
static uint8_t *s_shown = NULL;
static bool s_shown_known = false;

/* What the glass shows, where a copy of it is kept; NULL where none is. */
static const uint8_t *glass_copy(void)
{
    if (!fos_display_supports_partial()) return s_shown_known ? s_shown : NULL;
    return s_glass_known && !s_partial->changed ? s_glass : NULL;
}

/* What the glass shows after a full refresh, for the partial updates after it. */
static void note_full_refresh(const uint8_t *buf, size_t len)
{
    if (!fos_display_supports_partial()) {
        if (!EPD_WaveformOption(EPD_WAVEFORM_OPT_STOCK_QUIET_MS)) return;
        if (!s_shown) s_shown = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (s_shown && s_shown != buf) memcpy(s_shown, buf, len);
        s_shown_known = s_shown != NULL;
        return;
    }
    if (!s_partial->changed) {
        if (!s_glass) s_glass = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (s_glass && s_glass != buf) memcpy(s_glass, buf, len);
        s_glass_known = s_glass != NULL;
        s_greys_owed = false;
        size_t row_bytes = len / (size_t)fos_display_height();
        if (!s_ghost_flips) {
            s_ghost_flips = heap_caps_malloc(fos_ghost_tiles(row_bytes, (size_t)fos_display_height()) * sizeof(uint16_t),
                                             MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        }
        /* Without its table a glass is never known: no partial update. */
        if (!s_ghost_flips) s_glass_known = false;
        fos_ghost_init(&s_ghost, s_ghost_flips, row_bytes, (size_t)fos_display_height());
    }
    memset(&s_wear, 0, sizeof(s_wear));
    s_partials_since_full = 0;
    s_voltages_owed = false;
}

/* A full refresh held whoever asked for the whole of it: the reTerminal
 * E1002's color refresh is 28.7 s, and its render task answered no button and
 * no command all along; the Sticky's 2.2 s came after every scene switch
 * (2026-11-10). An SPI panel refreshes on a task of its own. The picture is
 * copied and the caller goes on; one asked for while a refresh runs waits as
 * the next (the newest only: the glass catches up with what the frame shows
 * now, not with every frame between). Every other use of the panel waits for
 * both first (refresh_wait), and so does a deep sleep (fos_display_park). A
 * restart waits for the one running alone (fos_display_before_restart). Not
 * the IT8951, which keeps the picture and
 * waits for its waveform at the next use anyway (and whose 1.25 MiB copy an
 * 8 MB board cannot spare); and a copy that does not fit refreshes in place.
 * A picture packed in the scene canvas is not copied at all
 * (fos_display_lend): the next render waits for the glass instead. */
#define REFRESH_TASK_STACK_BYTES 5120
static void *refresh_alloc(size_t len)
{
    return heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

static TaskHandle_t s_refresh_task = NULL;
static SemaphoreHandle_t s_refresh_lock = NULL; /* s_refresh_queue's */
static SemaphoreHandle_t s_refresh_idle = NULL; /* taken while a picture is owed */
static fos_refresh_queue_t s_refresh_queue = {.alloc = refresh_alloc, .release = heap_caps_free};

static void refresh_task(void *arg)
{
    (void)arg;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        for (;;) {
            xSemaphoreTake(s_refresh_lock, portMAX_DELAY);
            const uint8_t *picture = fos_refresh_queue_current(&s_refresh_queue);
            xSemaphoreGive(s_refresh_lock);
            if (picture != NULL) refresh_in_place(picture);
            xSemaphoreTake(s_refresh_lock, portMAX_DELAY);
            bool more = fos_refresh_queue_done(&s_refresh_queue);
            if (!more) xSemaphoreGive(s_refresh_idle);
            xSemaphoreGive(s_refresh_lock);
            if (!more) break;
        }
    }
}

/* Until no picture is owed. The refresh task itself never waits for itself. */
static void refresh_wait(void)
{
    if (s_refresh_idle == NULL || xTaskGetCurrentTaskHandle() == s_refresh_task) return;
    xSemaphoreTake(s_refresh_idle, portMAX_DELAY);
    xSemaphoreGive(s_refresh_idle);
}

/* A restart cuts the panel off mid-waveform otherwise, its high voltage on. */
static void refresh_shutdown(void)
{
    if (s_refresh_idle == NULL || xTaskGetCurrentTaskHandle() == s_refresh_task) return;
    if (xSemaphoreTake(s_refresh_idle, pdMS_TO_TICKS(60000)) == pdTRUE) {
        xSemaphoreGive(s_refresh_idle);
    }
}

/* The same for a partial update, which nobody waits for (it runs while the
 * render task takes the next tap): a restart in its half second left the
 * Sticky's glass grey, every black half driven (2026-11-23). The panel's
 * sleep waits the waveform out and takes the high voltage off. */
static void partial_shutdown(void)
{
    if (!s_panel || !s_partial || !s_panel_awake) return;
    /* A full refresh on the refresh task first, bounded as at any restart. */
    refresh_shutdown();
    DEV_SPI_Acquire();
    s_panel->sleep();
    DEV_SPI_Release();
    s_panel_awake = false;
}

/* Only the waveform running is waited for. The picture after it is dropped,
 * and no other refresh starts: waited for too, it held a new rotation on the
 * reTerminal E1002 for 48 s, two color refreshes, to show a picture the boot
 * draws over at once (the hardware bench, 2026-12-14), and a third asked for
 * meanwhile would have run into the 60 s, the panel cut off mid-waveform. */
bool fos_display_before_restart(void)
{
    if (s_refresh_lock != NULL) xSemaphoreTake(s_refresh_lock, portMAX_DELAY);
    fos_refresh_queue_close(&s_refresh_queue);
    if (s_refresh_lock != NULL) xSemaphoreGive(s_refresh_lock);
    refresh_shutdown();
    partial_shutdown();
    return s_refresh_queue.dropped;
}

bool fos_display_restarting(void)
{
    return s_refresh_queue.closed;
}

static bool refresh_task_ready(void)
{
    if (s_refresh_task != NULL) return true;
    s_refresh_lock = xSemaphoreCreateMutex();
    s_refresh_idle = xSemaphoreCreateBinary();
    if (s_refresh_lock == NULL || s_refresh_idle == NULL) goto fail;
    xSemaphoreGive(s_refresh_idle);
    if (xTaskCreatePinnedToCore(refresh_task, "fos_refresh", REFRESH_TASK_STACK_BYTES, NULL, 5,
                                &s_refresh_task, tskNO_AFFINITY) != pdPASS) {
        s_refresh_task = NULL;
        goto fail;
    }
    return true;
fail:
    if (s_refresh_lock) vSemaphoreDelete(s_refresh_lock);
    if (s_refresh_idle) vSemaphoreDelete(s_refresh_idle);
    s_refresh_lock = NULL;
    s_refresh_idle = NULL;
    return false;
}

/* The picture handed to the refresh task, or false: refresh in place. */
static bool refresh_hand_over(const uint8_t *buf, size_t len)
{
    /* A USB disk's host reads a picture for seconds (8 s for a 1440x2560
     * EM32DX's BMP): on the task too, its buffer lent (main.c). */
    if ((s_panel->bus != FOS_PANEL_BUS_SPI && s_panel->bus != FOS_PANEL_BUS_USB) ||
        (s_partial != NULL && s_partial->changed != NULL)) {
        return false;
    }
    if (!refresh_task_ready()) return false;
    xSemaphoreTake(s_refresh_lock, portMAX_DELAY);
    fos_refresh_put_t put = fos_refresh_queue_put(&s_refresh_queue, buf, len);
    if (put == FOS_REFRESH_STARTED) {
        /* Free unless a waiter holds it for the moment between its take and
         * its give: blocking, or that waiter's give would leave it free with
         * a refresh running. */
        xSemaphoreTake(s_refresh_idle, portMAX_DELAY);
    }
    xSemaphoreGive(s_refresh_lock);
    if (put == FOS_REFRESH_STARTED) xTaskNotifyGive(s_refresh_task);
    return put != FOS_REFRESH_NO_MEMORY;
}

bool fos_display_refreshing(void)
{
    /* Read without the lock: a stale answer only moves a timed render by one
     * slice of its wait. */
    return fos_refresh_queue_busy(&s_refresh_queue);
}

void fos_display_lend(const uint8_t *buf)
{
    s_refresh_queue.lent = buf;
}

bool fos_display_holds(const uint8_t *buf)
{
    if (s_refresh_lock == NULL || buf == NULL) return false;
    xSemaphoreTake(s_refresh_lock, portMAX_DELAY);
    bool holds = fos_refresh_queue_holds(&s_refresh_queue, buf);
    xSemaphoreGive(s_refresh_lock);
    return holds;
}

void fos_display_wait_for(const uint8_t *buf)
{
    if (fos_display_holds(buf)) refresh_wait();
}

void fos_display_hint_damage(int x, int y, int w, int h)
{
    if (w < 0 || h < 0) {
        s_hint_whole = true;
    } else if (w > 0 && h > 0) {
        int right = x + w, bottom = y + h;
        if (s_hint_armed && s_hint_box.w > 0 && s_hint_box.h > 0) {
            if (s_hint_box.x < x) x = s_hint_box.x;
            if (s_hint_box.y < y) y = s_hint_box.y;
            if (s_hint_box.x + s_hint_box.w > right) right = s_hint_box.x + s_hint_box.w;
            if (s_hint_box.y + s_hint_box.h > bottom) bottom = s_hint_box.y + s_hint_box.h;
        }
        if (x < 0) x = 0;
        if (y < 0) y = 0;
        s_hint_box = (fos_it8951_rect_t){(uint16_t)x, (uint16_t)y, (uint16_t)(right - x), (uint16_t)(bottom - y)};
    } else if (!s_hint_armed) {
        s_hint_box = (fos_it8951_rect_t){0, 0, 0, 0};
    }
    s_hint_armed = true;
}

void fos_display_hint_forget(void)
{
    s_chain_ok = false;
}

static esp_err_t ensure_module(void);

static void warm_task(void *arg)
{
    (void)arg;
    if (ensure_module() == ESP_OK) {
        refresh_wait();
        DEV_SPI_Acquire();
        if (fos_panel_init(s_panel) != 0) ESP_LOGW(TAG, "panel bring-up at boot failed: the first picture tries again");
        DEV_SPI_Release();
    }
    xSemaphoreGive(s_warm_done);
    vTaskDelete(NULL);
}

void fos_display_warm_up(void)
{
    if (!s_panel || !fos_display_keeps_picture() || s_warm_done) return;
    SemaphoreHandle_t done = xSemaphoreCreateBinary();
    if (!done) return;
    s_warm_done = done;
    if (xTaskCreate(warm_task, "fos_warm", 4096, NULL, 4, NULL) != pdPASS) {
        s_warm_done = NULL;
        vSemaphoreDelete(done);
    }
}

static bool s_keep_controller_awake = false;

void fos_display_keep_controller_awake(bool keep)
{
    s_keep_controller_awake = keep;
}

bool fos_display_followup_due(void)
{
    return s_partial && s_partial->changed && fos_it8951_10in3_stale();
}

/* Whatever the box said, it is spent: the next update starts a new one. */
static void hint_take(bool *usable, fos_it8951_rect_t *box)
{
    *usable = s_hint_armed && !s_hint_whole && s_chain_ok;
    *box = s_hint_box;
    s_hint_armed = false;
    s_hint_whole = false;
}

/* ------------------------------------- the 7.5" B's black-and-white update
 * The Waveshare 7.5" B (GDEW075Z08: EK79655 / GD7965, EPD_7in5b_V2) has no
 * partial waveform in its OTP (Waveshare's EPD_7IN5B_V2_Init_Part stalls on
 * BUSY), but takes one loaded into its registers: GxEPD2_750c_GDEW075Z08's,
 * black and white alone. A picture whose red plane is the one on the glass
 * goes up that way in ~2.4 s, where a three-color refresh is ~26 s; red that
 * changes, and the picture after GDEW075Z08_PARTIALS_MAX of these (for their
 * ghosts), is a full refresh. A picture that changes nothing on the glass is
 * no refresh at all and does not count.
 *
 * On some of these panels the update leaves the glass blank (#1622). Two
 * glasses are sold as this one: GDEW075Z08, and GDEY075Z08 on a UC8179, for
 * which GxEPD2 has other registers around the same waveform. `partial_refresh`
 * picks (fos_partial_type_t): type 1 is what was measured here first, type 2
 * scans the gates of the window alone as GxEPD2 does on both (after a reset
 * the controller's memory outside the window holds nothing of ours), type 3
 * is GxEPD2's for the GDEY075Z08. `off` makes every picture a full refresh.
 * `auto` is type 1 until the controllers' answers to REV (0x70, read once a
 * boot and logged as `display:revision`) say which panel wants another.
 *
 * The controller is reset and loaded
 * for each one, and is sent only the window that changed (the byte-aligned
 * box around every pixel that differs) of the black-and-white plane on the
 * glass and of the new one. The plane on the glass is kept in PSRAM, or in
 * /state on a board without (a classic ESP32, whose internal RAM has no
 * 48 KB to spare). Nothing of it outlives a deep sleep:
 * the first picture after a wake is a full refresh. Measured on an
 * ESP32-D0WD-V3 (#1217).
 *
 * The ghosts are counted in pictures, not in the glass's wear as a panel in
 * the partial table's are (fos_ghost_add): that needs the whole glass in
 * memory, which a classic ESP32 does not have. */
#define GDEW075Z08_PLANE_BYTES (800 * 480 / 8)
#define GDEW075Z08_PARTIALS_MAX 10
#define GDEW075Z08_PLANE_PATH "/state/prev_bw.bin"

extern void EPD_7IN5B_V2_WaitUntilIdle(void);
extern void EPD_7IN5B_V2_Sleep(void);

static bool s_7in5b_has_base = false;
static uint32_t s_7in5b_partials_since_full = 0;
static uint32_t s_7in5b_red_hash = 0;
/* The black-and-white plane on the glass, where there is PSRAM for it. */
static uint8_t *s_7in5b_plane = NULL;
static uint8_t (*s_partial_type)(void) = NULL;
/* The type set when the glass last had a full refresh, and one more: 0 is not
 * known (a boot). Kept through a deep sleep, where a setting can change. */
RTC_DATA_ATTR static uint8_t s_7in5b_type_shown = 0;
static char s_7in5b_revision[2 * FOS_PANEL_REVISION_BYTES + 1];
static enum { REVISION_UNREAD, REVISION_READ, REVISION_TAKEN } s_7in5b_revision_state = REVISION_UNREAD;

void fos_display_set_partial_refresh_hook(uint8_t (*type)(void))
{
    s_partial_type = type;
}

static uint8_t gdew075z08_type(void)
{
    return s_partial_type ? s_partial_type() : FOS_PARTIAL_AUTO;
}

bool fos_display_full_refresh_owed(void)
{
    return s_panel && strcmp(s_panel->name, "EPD_7in5b_V2") == 0 && s_7in5b_type_shown != 0 &&
           s_7in5b_type_shown != gdew075z08_type() + 1;
}

bool fos_display_take_revision(char out[2 * FOS_PANEL_REVISION_BYTES + 1])
{
    if (s_7in5b_revision_state != REVISION_READ) return false;
    s_7in5b_revision_state = REVISION_TAKEN;
    memcpy(out, s_7in5b_revision, sizeof(s_7in5b_revision));
    return true;
}

static bool gdew075z08_picture(size_t len)
{
    return s_panel && strcmp(s_panel->name, "EPD_7in5b_V2") == 0 && len == 2 * GDEW075Z08_PLANE_BYTES;
}

static void gdew_cmd(uint8_t cmd)
{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(cmd);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void gdew_data(uint8_t val)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(val);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void gdew_lut(uint8_t reg, const uint8_t *lut, size_t len)
{
    gdew_cmd(reg);
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    for (size_t i = 0; i < 42; i++) {
        DEV_SPI_WriteByte(i < len ? lut[i] : 0x00);
    }
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void gdew_reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(2);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
}

/* PROD_REV (3), LUT_REV (3), CHIP_REV (1), once a boot. A reset wakes the
 * controller, and the refresh after this one resets it again. */
static void read_revision_7in5b(void)
{
    if (s_7in5b_revision_state != REVISION_UNREAD) return;
    s_7in5b_revision_state = REVISION_READ;
    uint8_t rev[FOS_PANEL_REVISION_BYTES] = {0};
    refresh_wait();
    DEV_SPI_Acquire();
    gdew_reset();
    EPD_7IN5B_V2_WaitUntilIdle();
    int got = DEV_SPI_ReadRegister(0x70, rev, sizeof(rev));
    DEV_SPI_Release();
    for (int i = 0; i < got; i++) snprintf(s_7in5b_revision + 2 * i, 3, "%02x", rev[i]);
}

/* FNV-1a of the red plane, the second half of the panel's picture. */
static uint32_t hash_red_plane_7in5b(const uint8_t *buf)
{
    uint32_t h = 2166136261u;
    const uint8_t *red = buf + GDEW075Z08_PLANE_BYTES;
    for (size_t i = 0; i < GDEW075Z08_PLANE_BYTES; i++) {
        h ^= red[i];
        h *= 16777619u;
    }
    return h;
}

/* The black-and-white plane now on the glass, for the next update. */
static bool keep_plane_7in5b(const uint8_t *buf)
{
    if (!s_7in5b_plane) s_7in5b_plane = heap_caps_malloc(GDEW075Z08_PLANE_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (s_7in5b_plane) {
        memcpy(s_7in5b_plane, buf, GDEW075Z08_PLANE_BYTES);
        return true;
    }
    unlink(GDEW075Z08_PLANE_PATH);
    int fd = open(GDEW075Z08_PLANE_PATH, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return false;
    size_t off = 0;
    while (off < GDEW075Z08_PLANE_BYTES) {
        size_t chunk = GDEW075Z08_PLANE_BYTES - off > 4096 ? 4096 : GDEW075Z08_PLANE_BYTES - off;
        ssize_t n = write(fd, buf + off, chunk);
        if (n <= 0) {
            close(fd);
            return false;
        }
        off += (size_t)n;
    }
    close(fd);
    return true;
}

/* Finds the tight byte-aligned dirty bounding box between the kept B/W plane
 * and `buf` (800x480 = 100 bytes/row). Returns false on short read. */
static bool find_dirty_box_7in5b(int fd, const uint8_t *buf,
                                 uint16_t *out_min_bx, uint16_t *out_max_bx,
                                 uint16_t *out_min_y, uint16_t *out_max_y)
{
    uint16_t min_bx = 100, max_bx = 0;
    uint16_t min_y = 480, max_y = 0;
    uint8_t row[100];
    for (uint16_t y = 0; y < 480; y++) {
        const uint8_t *pr;
        if (s_7in5b_plane) {
            pr = s_7in5b_plane + (size_t)y * 100;
        } else {
            size_t got_tot = 0;
            while (got_tot < 100) {
                ssize_t g = read(fd, row + got_tot, 100 - got_tot);
                if (g <= 0) break;
                got_tot += (size_t)g;
            }
            if (got_tot != 100) return false;
            pr = row;
        }
        const uint8_t *nr = buf + (size_t)y * 100;
        for (uint16_t bx = 0; bx < 100; bx++) {
            if (pr[bx] != nr[bx]) {
                if (bx < min_bx) min_bx = bx;
                if (bx > max_bx) max_bx = bx;
                if (y < min_y) min_y = y;
                if (y > max_y) max_y = y;
            }
        }
    }
    *out_min_bx = min_bx;
    *out_max_bx = max_bx;
    *out_min_y = min_y;
    *out_max_y = max_y;
    return true;
}

/* Sends only the dirty window of the kept plane to the open command. */
static bool send_plane_box_7in5b(int fd, uint16_t min_bx, uint16_t row_bytes, uint16_t y1, uint16_t y2)
{
    if (s_7in5b_plane) {
        for (uint16_t y = y1; y <= y2; y++) {
            DEV_SPI_Write_nByte(s_7in5b_plane + (size_t)y * 100 + min_bx, row_bytes);
        }
        return true;
    }
    if (lseek(fd, (off_t)y1 * 100, SEEK_SET) < 0) return false;
    uint8_t row[100];
    for (uint16_t y = y1; y <= y2; y++) {
        size_t got_tot = 0;
        while (got_tot < 100) {
            ssize_t g = read(fd, row + got_tot, 100 - got_tot);
            if (g <= 0) break;
            got_tot += (size_t)g;
        }
        if (got_tot != 100) return false;
        DEV_SPI_Write_nByte(row + min_bx, row_bytes);
    }
    return true;
}

/* GxEPD2_750c_GDEW075Z08 register-loaded B/W partial refresh LUTs. */
static const uint8_t k_lut_20_lutc[] = {
    0x00, 0x03, 0x05, 0x00, 0x00, 0x02,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x03,
};
static const uint8_t k_lut_21_lutww[] = {
    0x00, 0x03, 0x05, 0x00, 0x00, 0x02,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x03,
};
static const uint8_t k_lut_22_lutkw[] = {
    0x20, 0x03, 0x05, 0x00, 0x00, 0x02,
    0x20, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x20, 0x05, 0x05, 0x00, 0x00, 0x03,
};
static const uint8_t k_lut_23_lutwk[] = {
    0x40, 0x03, 0x05, 0x00, 0x00, 0x02,
    0x40, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x40, 0x05, 0x05, 0x00, 0x00, 0x03,
};
static const uint8_t k_lut_24_lutkk[] = {
    0x00, 0x03, 0x05, 0x00, 0x00, 0x02,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x01,
    0x00, 0x05, 0x05, 0x00, 0x00, 0x03,
};

static esp_err_t try_gdew075z08_bw_partial(const uint8_t *buf, size_t len, uint8_t type)
{
    if (!gdew075z08_picture(len) || type == FOS_PARTIAL_OFF) return ESP_ERR_NOT_SUPPORTED;
    /* Another type than the last full refresh's: a full one first. */
    if (s_7in5b_type_shown != type + 1) return ESP_ERR_NOT_SUPPORTED;
    if (type == FOS_PARTIAL_AUTO) type = FOS_PARTIAL_TYPE1;
    if (!s_7in5b_has_base) return ESP_ERR_NOT_SUPPORTED;
    if (hash_red_plane_7in5b(buf) != s_7in5b_red_hash) return ESP_ERR_NOT_SUPPORTED;

    int prev_fd = -1;
    if (!s_7in5b_plane) {
        prev_fd = open(GDEW075Z08_PLANE_PATH, O_RDONLY);
        if (prev_fd < 0) return ESP_ERR_NOT_SUPPORTED;
    }

    uint16_t min_bx, max_bx, min_y, max_y;
    if (!find_dirty_box_7in5b(prev_fd, buf, &min_bx, &max_bx, &min_y, &max_y)) {
        if (prev_fd >= 0) close(prev_fd);
        s_7in5b_has_base = false;
        return ESP_ERR_NOT_SUPPORTED;
    }
    if (min_bx > max_bx || min_y > max_y) {
        if (prev_fd >= 0) close(prev_fd);
        return ESP_OK;
    }
    /* After the unchanged picture's return, so a picture that changes
     * nothing never counts toward the ghosts. */
    if (s_7in5b_partials_since_full >= GDEW075Z08_PARTIALS_MAX) {
        if (prev_fd >= 0) close(prev_fd);
        return ESP_ERR_NOT_SUPPORTED;
    }
    uint16_t x1 = min_bx * 8;
    uint16_t x2 = max_bx * 8 + 7;
    uint16_t y1 = min_y;
    uint16_t y2 = max_y;
    uint16_t row_bytes = (uint16_t)(max_bx - min_bx + 1);
    uint16_t h = (uint16_t)(y2 - y1 + 1);

    esp_err_t err = ensure_module();
    if (err != ESP_OK) {
        if (prev_fd >= 0) close(prev_fd);
        return err;
    }

    refresh_wait();
    int64_t t0 = esp_timer_get_time();
    DEV_SPI_Acquire();

    gdew_reset();
    gdew_cmd(0x01); /* POWER SETTING */
    gdew_data(0x07);
    gdew_data(0x07);
    gdew_data(0x3f);
    gdew_data(0x3f);

    gdew_cmd(0x06); /* Booster Soft Start */
    gdew_data(0x17);
    gdew_data(0x17);
    gdew_data(0x28);
    gdew_data(0x17);

    gdew_cmd(0x61); /* TRES 800x480 */
    gdew_data(0x03);
    gdew_data(0x20);
    gdew_data(0x01);
    gdew_data(0xE0);

    gdew_cmd(0x15);
    gdew_data(0x00);

    gdew_cmd(0x60); /* TCON */
    gdew_data(0x22);

    gdew_cmd(0x00); /* PANEL SETTING: KW register LUT */
    gdew_data(0x3F);

    gdew_cmd(0x82); /* VCOM_DC: -2.45V, the GDEY075Z08's -2.5V */
    gdew_data(type == FOS_PARTIAL_TYPE3 ? 0x30 : 0x2F);

    gdew_cmd(0x50); /* VCOM and data interval; the GDEY075Z08's border floats */
    gdew_data(type == FOS_PARTIAL_TYPE3 ? 0xA0 : 0x10);
    gdew_data(0x07);

    gdew_lut(0x20, k_lut_20_lutc, sizeof(k_lut_20_lutc));
    gdew_lut(0x21, k_lut_21_lutww, sizeof(k_lut_21_lutww));
    gdew_lut(0x22, k_lut_22_lutkw, sizeof(k_lut_22_lutkw));
    gdew_lut(0x23, k_lut_23_lutwk, sizeof(k_lut_23_lutwk));
    gdew_lut(0x24, k_lut_24_lutkk, sizeof(k_lut_24_lutkk));
    gdew_lut(0x25, NULL, 0);

    gdew_cmd(0x04); /* POWER ON */
    DEV_Delay_ms(100);
    EPD_7IN5B_V2_WaitUntilIdle();

    gdew_cmd(0x91); /* partial in */
    gdew_cmd(0x90); /* partial window: the box around what changed */
    gdew_data((uint8_t)(x1 >> 8));
    gdew_data((uint8_t)(x1 & 0xF8));
    gdew_data((uint8_t)(x2 >> 8));
    gdew_data((uint8_t)(x2 | 0x07));
    gdew_data((uint8_t)(y1 >> 8));
    gdew_data((uint8_t)(y1 & 0xFF));
    gdew_data((uint8_t)(y2 >> 8));
    gdew_data((uint8_t)(y2 & 0xFF));
    gdew_data(type == FOS_PARTIAL_TYPE1 ? 0x01 : 0x00); /* PT_SCAN 1: the gates scan outside it too */

    /* The box of the plane on the glass -> 0x13 */
    gdew_cmd(0x13);
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    bool sent_plane = send_plane_box_7in5b(prev_fd, min_bx, row_bytes, y1, y2);
    DEV_Digital_Write(EPD_CS_PIN, 1);
    if (prev_fd >= 0) close(prev_fd);
    if (!sent_plane) {
        gdew_cmd(0x92); /* partial out */
        EPD_7IN5B_V2_Sleep();
        DEV_SPI_Release();
        s_7in5b_has_base = false;
        return ESP_ERR_NOT_SUPPORTED;
    }

    /* The box of the new black-and-white plane -> 0x10 */
    gdew_cmd(0x10);
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    for (uint16_t y = y1; y <= y2; y++) {
        DEV_SPI_Write_nByte((uint8_t *)(buf + (size_t)y * 100 + min_bx), row_bytes);
    }
    DEV_Digital_Write(EPD_CS_PIN, 1);

    gdew_cmd(0x12); /* DISPLAY REFRESH */
    DEV_Delay_ms(10);
    EPD_7IN5B_V2_WaitUntilIdle();
    gdew_cmd(0x92); /* partial out */
    EPD_7IN5B_V2_Sleep();

    DEV_SPI_Release();

    /* Without the plane kept, the next one could not say what changed. */
    s_7in5b_has_base = keep_plane_7in5b(buf);
    s_7in5b_partials_since_full++;
    ESP_LOGI(TAG, "GDEW075Z08 register-LUT B/W partial (type %u) #%lu box (%u,%u)-(%u,%u) %ux%u took %lld ms",
             (unsigned)type, (unsigned long)s_7in5b_partials_since_full,
             (unsigned)x1, (unsigned)y1, (unsigned)x2, (unsigned)y2,
             (unsigned)(row_bytes * 8), (unsigned)h,
             (long long)((esp_timer_get_time() - t0) / 1000));
    return ESP_OK;
}

esp_err_t fos_display_blit(const uint8_t *buf, size_t len)
{
    /* Something other than the render's update: the next one hashes it all
     * (fos_display_update keeps its own chain after it). */
    s_chain_ok = false;
    warm_wait();
    if (!s_panel) return ESP_ERR_INVALID_STATE;
    if (!buf || len != fos_display_buffer_size()) return ESP_ERR_INVALID_SIZE;
    esp_err_t err = ensure_module();
    if (err != ESP_OK) return err;

    uint8_t type = gdew075z08_type();
    if (gdew075z08_picture(len)) read_revision_7in5b();
    if (try_gdew075z08_bw_partial(buf, len, type) == ESP_OK) {
        return ESP_OK;
    }

    if (!refresh_hand_over(buf, len)) {
        refresh_wait();
        err = refresh_in_place(buf);
        if (err != ESP_OK) return err;
    }
    if (gdew075z08_picture(len)) {
        /* Off, no update reads the plane: 48 KB of flash writes less a picture. */
        s_7in5b_has_base = type != FOS_PARTIAL_OFF && keep_plane_7in5b(buf);
        s_7in5b_type_shown = type + 1;
        s_7in5b_partials_since_full = 0;
        s_7in5b_red_hash = hash_red_plane_7in5b(buf);
    }
    note_full_refresh(buf, len);
    return ESP_OK;
}

bool fos_display_supports_partial(void)
{
    return s_partial != NULL;
}

/* What each update was, for the line it logs, and the glass's wear. */
static const char *const k_refresh_kind[] = {
    [FOS_REFRESH_PARTIAL] = "partial",
    [FOS_REFRESH_FULL_UNSUPPORTED] = "full refresh (glass unknown)",
    [FOS_REFRESH_FULL_NEW_SCENE] = "full refresh (new scene)",
    [FOS_REFRESH_FULL_CHANGED] = "full refresh (most of it changed)",
    [FOS_REFRESH_FULL_GHOSTS] = "full refresh (ghosts)",
    [FOS_REFRESH_FULL_VOLTAGES] = "full refresh (voltages on too long)",
};

bool fos_display_keeps_picture(void)
{
    return s_partial != NULL && s_partial->changed != NULL;
}

/* How long the glass's voltages have been on in one stretch, where a driver
 * says (the reTerminal Sticky's SSD2677; 0 on any other panel): held to
 * FOS_VOLTAGES_ON_MOST_US (fos_partial_refresh.h). 0 while a full refresh is
 * on its way: it takes them down, and its task writes what the driver reads.
 * A stretch long enough owes the glass a full refresh from here on
 * (s_voltages_owed): every update and every idle pass asks, so one is noted
 * before the rest that ends it. */
static int64_t voltages_on_us(void)
{
    int64_t on_us = fos_display_refreshing() ? 0 : fos_ssd2677_voltages_on_us();
    if (fos_voltages_owed(on_us)) s_voltages_owed = true;
    return on_us;
}

static void log_wear(const char *kind, size_t changed, const fos_ghost_wear_t *wear)
{
    /* A pulse a frame: a line each would cost frames on the 115200 console. */
    if ((s_pulses || s_grey) && kind == k_refresh_kind[FOS_REFRESH_PARTIAL]) return;
    printf("display: %s, %u bytes changed, ghosts %lu.%lu deep, %lu of %lu tiles worn\n", kind, (unsigned)changed,
           (unsigned long)wear->deepest / 10, (unsigned long)wear->deepest % 10, (unsigned long)wear->worn,
           (unsigned long)wear->tiles);
}

/* The glass copy after a halftoned grey partial: each byte as it was drawn
 * (fos_ssd2677_grey_drawn). True when a grey is owed somewhere. */
static bool glass_take_drawn(const uint8_t *buf)
{
    bool owed = false;
    size_t row_bytes = s_ghost.row_bytes;
    for (size_t y = 0; y < s_ghost.rows; y++) {
        uint8_t *g = s_glass + y * row_bytes;
        const uint8_t *b = buf + y * row_bytes;
        if (memcmp(g, b, row_bytes) == 0) continue;
        for (size_t x = 0; x < row_bytes; x++) {
            if (g[x] == b[x]) continue;
            g[x] = fos_ssd2677_grey_drawn(g[x], b[x], x, y);
            owed = owed || g[x] != b[x];
        }
    }
    return owed;
}

esp_err_t fos_display_update(const uint8_t *buf, size_t len, bool same_scene, bool input_recent,
                             bool *partial)
{
    if (partial) *partial = false;
    /* The render task's own update comes with its box (fos_display_hint_damage,
     * settle_panel's empty one); another caller's leaves the next one none. */
    bool from_render = s_hint_armed;
    bool hint_usable;
    fos_it8951_rect_t hint_box;
    hint_take(&hint_usable, &hint_box);
    s_chain_ok = false;
    warm_wait();
    if (!s_panel) return ESP_ERR_INVALID_STATE;
    if (!buf || len != fos_display_buffer_size()) return ESP_ERR_INVALID_SIZE;
    /* A pulse failed since the last picture (fos_display_pulse_step): this
     * one is a full refresh. */
    if (s_pulses && fos_ssd2677_pulse_failed()) s_glass_known = false;
    /* A controller that keeps the picture says what changed itself. */
    bool controller_keeps = s_partial && s_partial->changed;
    if (controller_keeps) {
        fos_it8951_10in3_set_interactive(input_recent);
        fos_it8951_10in3_hint(hint_usable ? &hint_box : NULL);
    }
    long controller_changed = controller_keeps ? s_partial->changed(buf) : -1;
    /* The grey partial on four greys while pictures come quickly: a change to
     * a grey goes up black or white, one pass (the option `grey_quick`). A
     * picture that stays gets its greys at once (fos_display_set_moving). */
    bool halftone = s_grey4 && input_recent && s_moving && EPD_WaveformOption(EPD_WAVEFORM_OPT_GREY_QUICK) &&
                    fos_ssd2677_grey_quick();
    if (s_grey4) fos_ssd2677_grey_set_halftone(halftone);
    bool known = controller_keeps ? controller_changed >= 0 : s_glass_known;
    fos_ghost_wear_t wear = s_wear;
    size_t changed = len;
    if (known && controller_keeps) {
        changed = (size_t)controller_changed;
    } else if (known) {
        /* Counted before it is decided: a full refresh clears the count. A
         * waveform's `wear` says how much wear it stands (1: the rule's). */
        fos_ghost_set_tolerance(&s_ghost, EPD_WaveformOption(EPD_WAVEFORM_OPT_WEAR));
        changed = halftone ? fos_ghost_add_drawn(&s_ghost, s_glass, buf, fos_ssd2677_grey_drawn)
                           : fos_ghost_add(&s_ghost, s_glass, buf);
        fos_ghost_wear(&s_ghost, &wear);
    }
    fos_partial_refresh_input_t input = {
        .supported = fos_display_supports_partial(),
        .glass_known = known,
        .same_scene = same_scene,
        .input_recent = input_recent,
        /* A controller that keeps the picture (the IT8951) settles its own
         * ghosts (GC16 after DU, fos_display_settle_due). */
        .counted = !controller_keeps,
        .wear = wear,
        .partials_since_full = s_partials_since_full,
        .changed_bytes = changed,
        .total_bytes = len,
        .controller_keeps = controller_keeps,
        .voltages_on_us = voltages_on_us(),
    };
    fos_refresh_kind_t kind = fos_partial_refresh_kind(&input);
    if (kind != FOS_REFRESH_PARTIAL) {
        s_greys_owed = false;
        if (input.supported && !controller_keeps) log_wear(k_refresh_kind[kind], changed, &wear);
        esp_err_t blitted = fos_display_blit(buf, len);
        s_chain_ok = from_render && blitted == ESP_OK;
        return blitted;
    }
    esp_err_t err = ensure_module();
    if (err != ESP_OK) return err;

    /* One bus hold, as a full refresh. */
    refresh_wait();
    DEV_SPI_Acquire();
    if (!s_panel_awake) s_partial->init();
    s_partial->show((uint8_t *)buf, s_glass);
    DEV_SPI_Release();
    s_last_partial_us = s_last_drawn_us = esp_timer_get_time();
    s_panel_awake = true;
    s_panel_rested = false;
    if (!controller_keeps) {
        if (halftone) {
            s_greys_owed = glass_take_drawn(buf) || s_greys_owed;
        } else {
            memcpy(s_glass, buf, len);
            s_greys_owed = false;
        }
        s_wear = wear;
        log_wear(k_refresh_kind[FOS_REFRESH_PARTIAL], changed, &wear);
    }
    if (s_partials_since_full++ == 0) s_first_partial_us = s_last_partial_us;
    if (partial) *partial = true;
    s_chain_ok = from_render;
    return ESP_OK;
}

esp_err_t fos_display_quick_update(const uint8_t *buf, const uint8_t *previous, size_t len)
{
    s_chain_ok = false;
    warm_wait();
    if (!s_panel) return ESP_ERR_INVALID_STATE;
    if (!buf || len != fos_display_buffer_size()) return ESP_ERR_INVALID_SIZE;
    if (fos_display_is_lcd()) return fos_display_blit(buf, len);
    bool controller_keeps = s_partial && s_partial->changed;
    if (!previous) previous = s_glass_known ? s_glass : NULL;
    if (!s_partial || (!controller_keeps && !previous) || (controller_keeps && previous != s_glass) ||
        fos_display_refreshing()) {
        ESP_LOGW(TAG, "quick update: partial=%d known=%d refreshing=%d", s_partial != NULL, (int)s_glass_known,
                 (int)fos_display_refreshing());
        return ESP_ERR_NOT_SUPPORTED;
    }
    if (controller_keeps) {
        fos_it8951_10in3_set_interactive(true); /* DU */
        if (s_partial->changed(buf) < 0) return ESP_ERR_NOT_SUPPORTED;
    }
    if (s_grey4) fos_ssd2677_grey_set_halftone(false);
    esp_err_t err = ensure_module();
    if (err != ESP_OK) return err;
    DEV_SPI_Acquire();
    if (!s_panel_awake) s_partial->init();
    s_partial->show((uint8_t *)buf, (uint8_t *)previous);
    /* Waits the waveform out and takes the high voltage off. */
    s_panel->sleep();
    DEV_SPI_Release();
    s_panel_awake = false;
    s_glass_known = false; /* the notice is on the glass, in no copy */
    return ESP_OK;
}

bool fos_display_glass_supported(void)
{
    return s_panel && s_partial && s_partial->changed;
}

esp_err_t fos_display_glass_rect(const uint8_t *buf, int x, int y, int w, int h)
{
    if (!fos_display_glass_supported()) return ESP_ERR_NOT_SUPPORTED;
    if (!buf) return ESP_ERR_INVALID_ARG;
    esp_err_t err = ensure_module();
    if (err != ESP_OK) return err;
    refresh_wait();
    DEV_SPI_Acquire();
    if (!s_panel_awake) s_partial->init();
    bool ok = fos_it8951_10in3_glass_rect(buf, x, y, w, h);
    DEV_SPI_Release();
    s_last_partial_us = esp_timer_get_time();
    s_panel_awake = true;
    s_panel_rested = false;
    return ok ? ESP_OK : ESP_FAIL;
}

void fos_display_glass_wait(void)
{
    if (!fos_display_glass_supported() || !s_panel_awake) return;
    refresh_wait();
    DEV_SPI_Acquire();
    fos_it8951_10in3_wait();
    DEV_SPI_Release();
}

int64_t fos_display_glass_free_at(void)
{
    if (!fos_display_glass_supported() || !s_panel_awake || fos_display_refreshing()) return 0;
    return fos_it8951_10in3_free_at();
}

void fos_display_set_moving(bool moving)
{
    s_moving = moving;
}

bool fos_display_settle_due(int64_t now_us, bool still)
{
    bool owed = (s_greys_owed && s_glass_known) || (s_partial && s_partial->owed && s_partial->owed());
    if (!owed || (s_grey4 && !still)) return false;
    if (now_us - s_last_partial_us < (s_grey4 ? FOS_PANEL_GREY_SETTLE_US : FOS_PANEL_SETTLE_US)) return false;
    /* Whether or not it works out, not again for a while. */
    s_last_partial_us = now_us;
    return true;
}

uint32_t fos_display_grey_due_ms(int64_t now_us)
{
    if (!s_grey || !s_panel_awake || s_panel_rested) return UINT32_MAX;
    bool owed = s_greys_owed && s_glass_known;
    int64_t due = s_last_partial_us + (owed ? FOS_PANEL_GREY_SETTLE_US : FOS_PANEL_GREY_ANALOG_US);
    /* Held off (a finger down, a press queued): not a spin. */
    return due - now_us < 20000 ? 20 : (uint32_t)((due - now_us) / 1000);
}

bool fos_display_pulsing(void)
{
    return s_pulses;
}

uint32_t fos_display_stock_wait_ms(int64_t now_us, int64_t last_input_us)
{
    int quiet_ms = EPD_Waveform_StockOwed();
    /* The full refresh a long stretch of voltages owes waits for a quiet of
     * its own (fos_partial_refresh.h). Not with a copy that holds halftoned
     * greys: the settle draws the picture itself first. */
    voltages_on_us();
    if (!quiet_ms && s_voltages_owed && !s_greys_owed) quiet_ms = FOS_VOLTAGES_QUIET_MS;
    /* A glass in no copy (a notice drawn over it) has nothing to draw again:
     * its stock refresh comes with the next picture, or at `stock_late`. */
    if (!quiet_ms || !glass_copy() || fos_display_refreshing()) return UINT32_MAX;
    int64_t since_us = s_last_drawn_us > last_input_us ? s_last_drawn_us : last_input_us;
    int64_t left_us = since_us + (int64_t)quiet_ms * 1000 - now_us;
    return left_us > 0 ? (uint32_t)(left_us / 1000) + 1 : 0;
}

esp_err_t fos_display_stock_refresh(void)
{
    const uint8_t *glass = glass_copy();
    if (!glass) return ESP_ERR_INVALID_STATE;
    if (EPD_Waveform_StockOwed()) {
        ESP_LOGI(TAG, "stock refresh in a quiet moment (%d on the waveform since the last)", EPD_Waveform_SinceStock());
        EPD_Waveform_StockNow();
    } else {
        /* The voltages': the panel's own full refresh, which a ghostRule
         * waveform's panel runs for any picture handed over whole. */
        log_wear("full refresh (voltages, quiet)", 0, &s_wear);
    }
    /* One that fails is tried again a quiet later, not at once. */
    s_last_drawn_us = esp_timer_get_time();
    return fos_display_blit(glass, fos_display_buffer_size());
}

bool fos_display_pulses_due(void)
{
    return s_pulses && s_panel_awake && fos_ssd2677_pulses_due();
}

void fos_display_pulse_step(void)
{
    if (!s_pulses || fos_display_refreshing()) return;
    /* A pulse the controller did not take or end left the glass between two
     * pictures: the last one again, with the panel's own full refresh. */
    if (fos_ssd2677_pulse_failed()) {
        if (s_glass_known && fos_display_blit(s_glass, fos_display_buffer_size()) != ESP_OK) s_glass_known = false;
        return;
    }
    if (!fos_display_pulses_due()) return;
    refresh_wait();
    DEV_SPI_Acquire();
    fos_ssd2677_pulse_step();
    DEV_SPI_Release();
    s_last_partial_us = esp_timer_get_time();
    s_panel_rested = false;
}

void fos_display_park(void)
{
    /* Before a deep sleep too: a refresh still running finishes first. */
    warm_wait();
    refresh_wait();
    if (!s_panel || !s_panel_awake) return;
    DEV_SPI_Acquire();
    /* The pulses a picture is still owed, or it sleeps half drawn. */
    if (s_pulses) fos_ssd2677_pulse_drain();
    s_panel->sleep();
    DEV_SPI_Release();
    s_panel_awake = false;
    /* One of them failed: the picture whole, and the panel put away again. */
    if (s_pulses && s_glass_known && fos_ssd2677_pulse_failed()) {
        fos_display_blit(s_glass, fos_display_buffer_size());
        fos_display_park();
    }
}

esp_err_t fos_display_prepare_deep_sleep(void)
{
    /* An AMOLED's controller off and asleep: a few microamps instead of a
     * lit glass the chip's sleep would leave on. */
    if (is_qspi()) return fos_lcd_qspi_prepare_deep_sleep();
    if (!s_photo_painter) return ESP_ERR_NOT_SUPPORTED;
    /* Never under a waveform: a refresh still running finishes first, or its
     * supply goes with the high voltage on. */
    refresh_wait();
    /* The panel's lines let go first: a driven-high CS or RST would feed the
     * controller through its I/O protection once its supply is off. */
    DEV_SPI_Acquire();
    for (size_t i = 0; i < sizeof(s_panel_pins) / sizeof(s_panel_pins[0]); i++) {
        if (s_panel_pins[i] < 0) continue;
        gpio_config_t io = {
            .pin_bit_mask = 1ULL << s_panel_pins[i],
            .mode = GPIO_MODE_INPUT,
            .pull_up_en = GPIO_PULLUP_DISABLE,
            .pull_down_en = GPIO_PULLDOWN_DISABLE,
            .intr_type = GPIO_INTR_DISABLE,
        };
        gpio_config(&io);
    }
    esp_err_t err = fos_photo_painter_disable_epd_power();
    DEV_SPI_Release();
    return err;
}

void fos_display_park_if_idle(int64_t now_us)
{
    /* The refresh task has the panel: nothing is idle, and waiting for it here
     * would hold the render task for the refresh after all. */
    if (!s_partial || fos_refresh_queue_busy(&s_refresh_queue)) return;
    /* The voltages on as long as they may be in one stretch, and neither an
     * update nor a quiet moment came to end it (taps that draw nothing): the
     * picture on the glass again with the panel's own full refresh, which
     * takes them down (fos_partial_refresh.h). Not a copy that holds
     * halftoned greys: the settle's update draws the picture itself, and is
     * that refresh. */
    if (s_glass_known && !s_greys_owed && fos_voltages_due(voltages_on_us())) {
        log_wear(k_refresh_kind[FOS_REFRESH_FULL_VOLTAGES], 0, &s_wear);
        fos_display_blit(s_glass, fos_display_buffer_size());
        return;
    }
    int64_t idle_us = now_us - s_last_partial_us;
    bool controller_keeps = s_partial->changed != NULL;
    /* The ghosts the partial updates left: worn tiles (fos_partial_refresh.h),
     * a controller's count, or a glass held a day in partial updates. */
    bool ghosted = s_partials_since_full > 0 && idle_us >= FOS_PANEL_CLEAN_US &&
                   (controller_keeps ? s_partials_since_full >= FOS_PARTIAL_MAX_BEFORE_FULL
                                     : fos_ghost_due(&s_wear) || now_us - s_first_partial_us >= FOS_PANEL_HELD_US);
    /* On USB the IT8951 is not put in standby (fos_display_keep_controller_awake). */
    bool stays_up = s_keep_controller_awake && controller_keeps;
    if (ghosted && controller_keeps && s_panel_awake && s_partial->clean) {
        DEV_SPI_Acquire();
        s_partial->clean();
        if (!stays_up) s_partial->rest();
        DEV_SPI_Release();
        s_panel_awake = stays_up;
        s_partials_since_full = 0;
    } else if (ghosted && !controller_keeps && s_glass_known) {
        log_wear("full refresh (ghosts, idle)", 0, &s_wear);
        fos_display_blit(s_glass, fos_display_buffer_size());
    } else if (!s_panel_awake) {
        return;
    } else if (idle_us >= FOS_PANEL_AWAKE_US && !stays_up) {
        fos_display_park();
    } else if (idle_us >= (s_grey && !s_greys_owed ? FOS_PANEL_GREY_ANALOG_US : FOS_PANEL_ANALOG_US) &&
               !s_panel_rested && !controller_keeps) {
        DEV_SPI_Acquire();
        s_partial->rest();
        DEV_SPI_Release();
        s_panel_rested = true;
    }
}

void *fos_display_alloc_psram(size_t len)
{
    return heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

esp_err_t fos_display_clear(void)
{
    s_chain_ok = false;
    warm_wait();
    if (!s_panel) return ESP_ERR_INVALID_STATE;
    esp_err_t err = ensure_module();
    if (err != ESP_OK) return err;
    fos_display_park();
    DEV_SPI_Acquire();
    if (fos_panel_init(s_panel) != 0) {
        DEV_SPI_Release();
        return ESP_FAIL;
    }
    s_panel->clear();
    s_panel->sleep();
    DEV_SPI_Release();
    s_panel_awake = false;
    s_glass_known = false;
    s_shown_known = false;
    return ESP_OK;
}
