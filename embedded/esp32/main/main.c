/*
 * FrameOS ESP32-S3 firmware.
 *
 * Boot: NVS config → display select → Wi-Fi (STA, or captive-portal
 * provisioning when unconfigured) → SNTP → HTTP server + render loop
 * (Nim runtime on-device, or thin client fetching backend bitmaps) → OTA.
 * A touch board (an LCD like the SenseCAP Indicator, or a fast e-paper like
 * the reTerminal Sticky) does not wait for Wi-Fi and has no portal: it draws
 * first, joins in the background and is set up on its own screen (the
 * settings panel's Frame tab, fos_frame_settings.c). A sleeping e-paper
 * board's timer wake renders once the join lands, or a touch, or 45 s.
 *
 * The serial console (USB) is always available: `help` for commands,
 * `wifi <ssid> [pass]` provisions a frame without the portal.
 */
#include <dirent.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "driver/gpio.h"
#include "esp_app_desc.h"
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "cJSON.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_timer.h"

#include "fos_assets.h"
#include "fos_frontlight.h"
#include "fos_gauge.h"
#include "fos_assets_flash.h"
#include "fos_assets_sd.h"
#include "fos_battery.h"
#include "fos_defaults.h"
#include "fos_events.h"
#include "fos_buttons.h"
#include "fos_buzzer.h"
#include "fos_canvas_rule.h"
#include "fos_charger.h"
#include "fos_climate.h"
#include "fos_board.h"
#include "fos_i2c.h"
#include "fos_json_guard.h"
#include "fos_led.h"
#include "fos_panel_draw.h"
#include "fos_rtc.h"
#include "fos_cpu.h"
#include "fos_codec.h"
#include "fos_imu.h"
#include "fos_touch.h"
#include "fos_usb_pads.h"
#include "usb_disk_panel.h"
#include "fos_emdx.h"
#include "fos_bt.h"
#include "fos_voice.h"
#include "fos_client.h"
#include "fos_cloud.h"
#include "fos_config.h"
#include "fos_epaper_waveforms_gen.h"
#include "fos_sound.h"
#include "fos_rotation.h"
#include "fos_console.h"
#include "fos_frame_settings.h"
#include "fos_state_fs.h"
#include "fos_store.h"
#include "fos_code.h"
#include "fos_framebuffer.h"
#include "fos_http.h"
#include "fos_ota.h"
#include "fos_scenes.h"
#include "fos_scene_state.h"
#include "fos_qjs_glue.h"
#include "fos_schedule.h"
#include "fos_settings.h"
#include "fos_tz.h"
#include "fos_mem.h"
#include "fos_wake.h"
#include "fos_wifi.h"
#include "frameos_display.h"
#include "lcd_splash.h"
#if CONFIG_IDF_TARGET_ESP32S3
#include "soc/rtc.h"
#endif
#include "frameos_nim.h"
#include "fos_log_ring.h"
#include "fos_restart.h"
#include "fos_usb_cdc.h"

/* The one external copy of fos_mem.h's inline fos_big_malloc. */
extern inline void *fos_big_malloc(size_t size);

static const char *TAG = "frameos";

#define WIFI_CONNECT_TIMEOUT_MS 45000
#define SNTP_TIMEOUT_MS 10000

/* Heartbeat on the XIAO ESP32-S3 user LED (GPIO 21, active low). Slow
 * blink = running, fast blink = provisioning portal. Only the S3 gets a
 * default: on the C3 boards GPIO 21 is display CS (XTEINK X4) or I2C
 * (TRMNL), so "unconnected GPIO" no longer holds; boards without a plain
 * LED disable the task with -1. */
#ifndef FRAMEOS_HEARTBEAT_GPIO
#if CONFIG_IDF_TARGET_ESP32S3
#define FRAMEOS_HEARTBEAT_GPIO 21
#else
#define FRAMEOS_HEARTBEAT_GPIO -1
#endif
#endif
#define HEARTBEAT_GPIO FRAMEOS_HEARTBEAT_GPIO

static volatile uint32_t s_blink_period_ms = 2000;

static void heartbeat_task(void *arg)
{
    gpio_reset_pin(HEARTBEAT_GPIO);
    gpio_set_direction(HEARTBEAT_GPIO, GPIO_MODE_OUTPUT);
    bool on = false;
    while (true) {
        on = !on;
        gpio_set_level(HEARTBEAT_GPIO, on ? 0 : 1);
        vTaskDelay(pdMS_TO_TICKS(s_blink_period_ms / 2));
    }
}

/* The heartbeat's pin is the XIAO's LED; on other boards it may be wired to
 * something that must not blink: the reTerminal E1001/E1002/E1004 switch
 * their battery divider through GPIO21 (a blinking enable line reads as an
 * empty cell, 0 mV on the E1004), the E1003 its IT8951 controller's power
 * (pins.cs2), the reTerminal Sticky's touch panel interrupts on it, and it is
 * the XTEINK X4 Pro's charger status line (driven, it read back as "not
 * charging" for as long as it charged, 2026-12-15). */
static bool heartbeat_pin_free(const fos_config_t *config)
{
    const fos_board_extras_t *board = fos_board_extras(config->hardware_preset);
    const int taken[] = {
        board ? board->charge_pin : -1,
        config->battery_enable_pin, config->led_pin,
        config->pins.rst, config->pins.dc, config->pins.cs, config->pins.cs2,
        config->pins.busy, config->pins.sck, config->pins.mosi, config->pins.pwr,
        config->touch_pins.sda, config->touch_pins.scl, config->touch_pins.irq,
        config->touch_pins.rst, config->touch_pins.en,
    };
    for (size_t i = 0; i < sizeof(taken) / sizeof(taken[0]); i++) {
        if (taken[i] == HEARTBEAT_GPIO) return false;
    }
    return true;
}

/* fos_display_set_partial_refresh_hook: the setting as it is now. */
static uint8_t panel_partial_refresh(void)
{
    return fos_config()->partial_refresh;
}

/* The panel temperature for a controller that has no sensor of its own (the
 * reTerminal E1003's IT8951) or whose waveform is picked by one forced into
 * it (the reTerminal Sticky's SSD2677), from the board's SHT40. */
static bool panel_temperature(int *celsius)
{
    int centi = 0;
    if (fos_climate_read(&centi, NULL) != ESP_OK) return false;
    *celsius = (centi + (centi >= 0 ? 50 : -50)) / 100;
    return true;
}

/* fos_display_set_i2c_lender: a board chip the display drives (the
 * PhotoPainter's AXP2101) joins the bus fos_i2c.c already runs on its pins. */
/* The CrowPanel Advance 7.0"'s backlight: a command to its coprocessor
 * (fos_board_i2c_backlight), for the RGB LCD driver. */
static uint8_t s_backlight_addr, s_backlight_on, s_backlight_off;
static void i2c_backlight(bool on)
{
    fos_i2c_command(s_backlight_addr, on ? s_backlight_on : s_backlight_off);
}

static void *lend_i2c_bus(int sda, int scl)
{
    return fos_i2c_lend_bus(sda, scl);
}

static void action_ota_now(void)
{
    ESP_LOGW(TAG, "manual OTA requested");
    esp_err_t err = fos_ota_request_check();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "manual OTA request failed: %s", esp_err_to_name(err));
    }
}

static void action_render_now(void)
{
    fos_client_render_fresh();
}

/* How long a scene's changed state may wait in RAM before it is written to
 * the state partition (fos_scene_state.h: a write that erases stalls the
 * flash cache, and an RGB panel scanned from PSRAM glitches). An RGB LCD
 * waits ten minutes: a Ken Burns slideshow changes its photo counter every
 * photo, and written every minute it erased a block, a disturbed scan, every
 * several minutes on the SenseCAP Indicator (2026-10-26). Such a frame runs
 * on mains power, and a restart or a deep sleep still writes first. */
#define SCENE_STATE_WRITE_DELAY_MS (60 * 1000)
#define SCENE_STATE_LCD_WRITE_DELAY_MS (10 * 60 * 1000)

static SemaphoreHandle_t s_scene_state_mutex = NULL;
static SemaphoreHandle_t s_scene_state_flush_mutex = NULL;

static uint32_t scene_state_now_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static void scene_state_lock(void)
{
    xSemaphoreTake(s_scene_state_mutex, portMAX_DELAY);
}

static void scene_state_unlock(void)
{
    xSemaphoreGive(s_scene_state_mutex);
}

static void scene_state_flush_lock(void)
{
    xSemaphoreTake(s_scene_state_flush_mutex, portMAX_DELAY);
}

static void scene_state_flush_unlock(void)
{
    xSemaphoreGive(s_scene_state_flush_mutex);
}

/* Writes the scene state that has waited its delay, on a task of its own: a
 * SPIFFS write is 0.7 s on the reTerminal E1003 and 3 s on the Sticky
 * (2026-11-10), and on the render task, which also drains the touch queue,
 * it held a tap that long. Not while someone taps: a write still stalls a
 * scene load waiting on the same partition. */
static void scene_state_writer_task(void *arg)
{
    (void)arg;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        if (!fos_client_input_held()) {
            fos_scene_state_flush(fos_scene_state_crowded());
            fos_scenes_flush_marks();
        }
    }
}

static void log_ring_flush_on_restart(void)
{
    /* esp_restart: the lines explaining why go out before the reset. A
     * panic never gets here; those are lost with the ring. */
    fos_log_ring_flush(500);
}

/* A boot on e-paper is alive on the glass within a second or two: a band
 * with the name over the picture the panel kept, in the fast waveform, while
 * Wi-Fi joins. Its glass is not known yet (no full refresh this boot), so the
 * band alone is driven: the previous picture handed to the driver is the
 * band inverted, the rest equal (fos_display_quick_update). Not after a deep
 * sleep's timer (the picture just changes, once), nor on an LCD (its splash),
 * nor where only a full refresh can draw. The render task waits for it. */
static SemaphoreHandle_t s_boot_splash_done = NULL;

static void boot_splash_task(void *arg)
{
    (void)arg;
    size_t len = fos_display_buffer_size();
    uint8_t *buf = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint8_t *prev = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (buf && prev) {
        memset(buf, fos_panel_white_fill(fos_display_format()), len);
        const fos_panel_surface_t surface = {
            .buf = buf, .width = fos_display_width(), .height = fos_display_height(),
            .format = fos_display_format(), .rotate = fos_rotation(),
        };
        fos_panel_code_box_t box;
        const char *text = "FrameOS - Starting...";
        if (fos_panel_notice_box(&surface, text, surface.width >= 600 ? 3 : 2, 1, &box)) {
            fos_panel_draw_notice(&surface, &box, text);
            memcpy(prev, buf, len);
            size_t stride = ((size_t)surface.width + 7u) / 8u;
            for (int y = box.py; y < box.py + box.ph && y < surface.height; y++) {
                for (int x = box.px / 8; x <= (box.px + box.pw - 1) / 8 && (size_t)x < stride; x++) {
                    prev[(size_t)y * stride + (size_t)x] ^= 0xFF;
                }
            }
            esp_err_t err = fos_display_quick_update(buf, prev, len);
            if (err != ESP_OK) ESP_LOGW(TAG, "boot splash: %s", esp_err_to_name(err));
            /* The band is on the glass now, not in the stored picture's hash:
             * without this the first render, the picture from before the
             * reboot, was "unchanged" and the band stayed until something
             * moved (the CrowPanel 5.79", 2026-11-26). */
            else fos_client_note_panel_drawn();
        }
    }
    free(buf);
    free(prev);
    xSemaphoreGive(s_boot_splash_done);
    vTaskDelete(NULL);
}

static void boot_splash_start(void)
{
    if (!fos_display_present() || fos_display_is_lcd() || !fos_display_supports_partial() ||
        fos_display_format() != FOS_PIXEL_1BPP || esp_reset_reason() == ESP_RST_DEEPSLEEP) {
        return;
    }
    s_boot_splash_done = xSemaphoreCreateBinary();
    if (!s_boot_splash_done) return;
    if (xTaskCreate(boot_splash_task, "fos_splash", 4096, NULL, 4, NULL) != pdPASS) {
        vSemaphoreDelete(s_boot_splash_done);
        s_boot_splash_done = NULL;
    }
}

static void boot_splash_wait(void)
{
    if (s_boot_splash_done) xSemaphoreTake(s_boot_splash_done, pdMS_TO_TICKS(3000));
}

static void scene_state_flush_on_restart(void)
{
    fos_scene_state_flush(true);
    fos_scenes_flush_marks();
}

static void scene_state_write_behind(void)
{
    s_scene_state_mutex = xSemaphoreCreateMutex();
    s_scene_state_flush_mutex = xSemaphoreCreateMutex();
    if (s_scene_state_mutex == NULL || s_scene_state_flush_mutex == NULL) return; /* writes through, as before */
    const fos_scene_state_write_behind_t behind = {
        .delay_ms = fos_display_is_lcd() ? SCENE_STATE_LCD_WRITE_DELAY_MS : SCENE_STATE_WRITE_DELAY_MS,
        .now_ms = scene_state_now_ms,
        .lock = scene_state_lock,
        .unlock = scene_state_unlock,
        .flush_lock = scene_state_flush_lock,
        .flush_unlock = scene_state_flush_unlock,
    };
    fos_scene_state_set_write_behind(&behind);
    xTaskCreatePinnedToCore(scene_state_writer_task, "state_wr", 4096, NULL, tskIDLE_PRIORITY + 1, NULL, 0);
    fos_on_restart(scene_state_flush_on_restart);
}

/* The CPU at 240 MHz. On the S3 both clocks divide the same 480 MHz PLL,
 * so the PSRAM and flash clocks do not move; the switch is the one ESP-IDF's
 * power management makes, core voltage first. */
static void cpu_240(const char *why)
{
#if CONFIG_IDF_TARGET_ESP32S3
    fos_cpu_set_mhz(240);
    printf("cpu: 240 MHz (%s)\n", why);
#else
    (void)why;
#endif
}

/* The generic image boots at 160 MHz. `cpu_mode` (the frame's "Processor
 * speed") decides whether this board goes to 240: auto does for a screen
 * someone watches, an RGB LCD or a touch panel, and leaves an e-paper frame
 * at 160. There a render is a few seconds of work and the refresh a long
 * wait (about 20 s on a reTerminal E1002), and the chip idles through the
 * wait at whatever clock it runs (README "Processor speed"). */
static void cpu_for_mode(const fos_config_t *config, bool touch)
{
    bool lcd = fos_display_is_lcd();
    if (fos_config_cpu_mhz(config->cpu_mode, lcd, touch) != 240) return;
    cpu_240(config->cpu_mode == FOS_CPU_PERFORMANCE ? "performance" : lcd ? "RGB LCD" : "touch");
}

static void log_bootup_event(bool online);

/* Where the canvas and the panel's picture are one block of memory: the
 * canvas rule's answer (fos_canvas_rule.c, the one implementation, which the
 * planes read from the wasm runtime) for this panel on this module. A frame
 * that turns by itself has no rotation to go by: such a canvas turns only at
 * a restart (fos_rotation.c). */
static int canvas_shares_panel(const fos_config_t *config)
{
    return fos_canvas_shares(fos_display_format(), config->auto_rotate ? -1 : config->rotate,
                             fos_display_canvas_bytes(), fos_display_buffer_size(),
                             heap_caps_get_total_size(MALLOC_CAP_SPIRAM));
}

/* A sixteen-grey panel's packed picture is the 4-bit canvas byte for byte
 * when nothing turns it (dither.nim packGray4Canvas): the buffer reserved for
 * the panel serves as the canvas too, and the 1.31 MB a reTerminal E1003
 * held twice of its 8 MB goes back to the renders (2026-11-10). A turned
 * frame packs with a turn, so it keeps a canvas of its own; changing the
 * rotation restarts the firmware. */
static bool canvas_is_panel_picture(const fos_config_t *config)
{
    /* A USB disk's buffer is the canvas in RGB565 at every rotation (the
     * stick serves it turned): as an LCD's back buffer is. */
    if (!fos_display_usb_disk() && canvas_shares_panel(config) != FOS_CANVAS_IS_PICTURE) return false;
    return fos_display_canvas_bytes() == fos_display_buffer_size() &&
           fos_framebuffer_reserved_bytes() == fos_display_buffer_size();
}

/* A USB disk whose plane draws its pictures (render_mode remote): no canvas
 * and no panel buffer, the stick holds the plane's PNG (fos_client.c). Its
 * render mode changes at a boot (fos_settings.c, fos_cloud.c). */
static bool usb_disk_thin_client(const fos_config_t *config)
{
    return fos_display_usb_disk() && config->render_mode == FOS_RENDER_REMOTE;
}

/* A colour panel's packed picture (palette indices, 2 or 4 bits) is packed
 * into the first bytes of its own 565 canvas when memory needs it: the dither
 * has read every canvas row it writes over (utils/palette_pack.nim), so the
 * panel buffer is the head of the canvas (a turned frame's the tail: packed
 * at the head and turned into it, canvas_picture_offset) and
 * the 960 KB a reTerminal E1004 reserved beside its 3.84 MB canvas goes back
 * to the renders, and the display's task refreshes from it without a copy
 * (fos_display_lend). The canvas no longer holds the scene after a pack, so
 * this is for panels that keep no picture of their own: no partial waveform.
 *
 * It costs a render during a refresh: the canvas is lent to the display's
 * task until the glass is done (some 25 s on a 7.3" Spectra 6), and the next
 * render waits for it. So only where the canvas and a panel buffer apart
 * would take more than this share of the module's PSRAM (the E1004 on 8 MB:
 * 3.84 + 0.96 MB of 8); an 800x480 board (0.77 + 0.19 MB, the reTerminal
 * E1002) or a 1200x1600 panel on 16 MB keeps a buffer of its own and renders
 * the next picture while the panel refreshes (bench 2026-11-21: 37.9 s from
 * a render's start to its picture on an E1002 that packed in place). */
static bool panel_takes_most_memory(void)
{
    return fos_canvas_and_buffer_over_half(fos_display_canvas_bytes(), fos_display_buffer_size(),
                                           heap_caps_get_total_size(MALLOC_CAP_SPIRAM));
}

/* The rule's answer, where the driver keeps no picture of its own either (a
 * partial waveform) and, turned, the canvas has room for the picture twice:
 * packed at its head and turned into its tail (palette_pack.nim packsInTail). */
static bool canvas_holds_panel_picture(const fos_config_t *config)
{
    return canvas_shares_panel(config) == FOS_CANVAS_HOLDS_PICTURE && !fos_display_supports_partial() &&
           (config->rotate == 0 ? 1 : 3) * fos_display_buffer_size() <= fos_display_canvas_bytes();
}

/* Where in the canvas that picture is. The tail starts past the unturned
 * picture at the head, a quarter of the canvas as it is itself. */
static size_t canvas_picture_offset(const fos_config_t *config)
{
    return config->rotate == 0 ? 0 : (fos_display_canvas_bytes() - fos_display_buffer_size()) & ~(size_t)63;
}

/* The stored Wi-Fi came back while the provisioning portal was serving.
 * fos_wifi has already dropped the open AP; bring the rest up the way the
 * online boot path does, and replace the portal status screen. */
/* What a boot that waited for Wi-Fi did before its first render, for one
 * that got it later. Not marking the image valid here: that happens after
 * the first successful render (fos_client.c) — "reached Wi-Fi" said nothing
 * about whether the Nim runtime or the scene survive. */
static void online_steps(uint32_t sntp_timeout_ms)
{
    fos_wifi_sync_time(sntp_timeout_ms);
    frameos_nim_set_log_upload_enabled(true);
    log_bootup_event(true);
    fos_ota_start_periodic_task(24);
}

static void on_portal_exit(void)
{
    ESP_LOGI(TAG, "Wi-Fi recovered; leaving the provisioning portal");
    s_blink_period_ms = 2000;
    fos_http_stop();
    fos_http_start(false);
    online_steps(SNTP_TIMEOUT_MS);
    fos_client_render_now();
}

/* A touch board's boot went on without Wi-Fi (app_main, touch_setup): the
 * steps an online boot takes before its first render, run the first time the
 * station gets an address. Later addresses (a lost link back) need none. */
static bool s_online_steps_done = false;

static void on_wifi_online(void)
{
    if (__atomic_exchange_n(&s_online_steps_done, true, __ATOMIC_SEQ_CST)) return;
    ESP_LOGI(TAG, "Wi-Fi up after boot (%s)", fos_wifi_ip());
    /* It rendered without the clock (an LCD; e-paper has a clock chip or
     * the time a deep sleep kept) and renders again when it comes. */
    fos_wifi_set_late_time_hook(action_render_now);
    online_steps(0);
    /* A picture drawn before the join had none of its data. One that has not
     * begun yet will: drawn again, a boot whose join beat its first render
     * refreshed e-paper twice. */
    fos_client_render_after_join();
}

static void log_bootup_event(bool online)
{
    fos_config_t *config = fos_config();
    const esp_app_desc_t *app = esp_app_get_description();
    int width = fos_display_present() ? fos_display_width() : 800;
    int height = fos_display_present() ? fos_display_height() : 480;
    int pixel_format = fos_display_present() ? (int)fos_display_format() : 1;
    fos_log_event("bootup",
                  ",\"width\":%d,\"height\":%d,\"pixelFormat\":%d,\"mode\":\"embedded\""
                  ",\"renderMode\":\"%s\",\"version\":\"%s\",\"panel\":\"%s\",\"ip\":\"%s\",\"wifi\":\"%s\"",
                  width, height, pixel_format, config->render_mode == FOS_RENDER_LOCAL ? "local" : "remote",
                  app->version, config->panel, fos_wifi_ip(), online ? "connected" : "offline");
    /* Where it sounds and what hears (docs/audio.md "Outputs", "Inputs"): a
     * backend keeps what a `sound:outputs` line says, as it does a Pi's. */
    if (fos_sound_present() || fos_sound_record_input()[0] || fos_config()->microphone_off) {
        char outputs[256], inputs[128];
        if (fos_sound_outputs_json(outputs, sizeof(outputs)) > 0 && fos_sound_inputs_json(inputs, sizeof(inputs)) > 0) {
            fos_log_event("sound:outputs", ",\"outputs\":%s,\"inputs\":%s", outputs, inputs);
        }
    }
    frameos_nim_flush_logs();
}

/* Boot-time memory attribution, the C-side companion to the Nim -d:memProbe.
 * Off by default; build with -DFRAMEOS_BOOTMEM=1 to find out which init step
 * is holding the PSRAM a render needs. This is how the 1.57 MB default-font
 * parse was found: every other step on this list costs a couple of KB. */
#if defined(FRAMEOS_BOOTMEM) && FRAMEOS_BOOTMEM
#define BOOTMEM(stage) ESP_LOGW(TAG, "BOOTMEM %-24s psram_free=%u largest=%u internal=%u", \
    stage, (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM), \
    (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM), \
    (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL))
#else
#define BOOTMEM(stage) ((void)0)
#endif

/* cJSON's nodes and strings in PSRAM. Every malloc under
 * CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL (16 KB) goes to internal RAM first, and
 * a scene set's parse is thousands of 2-40 B blocks: a 25-scene push took the
 * SenseCAP's internal floor to 171 B and the E1002's malloc-visible one to
 * 16 B, leaving the Wi-Fi stack's internal-only TX buffers nothing
 * (docs/esp32-memory.md, "cJSON"). A C3 has no PSRAM: the fallback is the
 * default heap, as before. */
static void *cjson_malloc(size_t size)
{
    return heap_caps_malloc_prefer(size, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_DEFAULT);
}

void app_main(void)
{
    /* First, before anything parses JSON (the config's own maps included). */
    cJSON_Hooks cjson_hooks = {.malloc_fn = cjson_malloc, .free_fn = heap_caps_free};
    cJSON_InitHooks(&cjson_hooks);
    const esp_app_desc_t *app = esp_app_get_description();
    const esp_partition_t *running = esp_ota_get_running_partition();
    ESP_LOGI(TAG, "FrameOS %s (idf %s) booting from %s",
             app->version, app->idf_ver, running ? running->label : "?");

    BOOTMEM("start");
    ESP_ERROR_CHECK(fos_config_init());
    fos_config_t *config = fos_config();
    /* A board on battery runs only while its power key is down until this
     * latches it on (the reTerminal Sticky's flip-flop): before anything
     * slower, so a short press is enough. */
    fos_charger_latch_power(config->hardware_preset);
#if FOS_USB_CDC
    /* A chip whose console is its USB OTG port (the S31's) puts the port up
     * now, not where the console starts: a first boot formats /state before
     * that (87 s on the ESP-Mosaico's 8 MB), and a browser flasher that found
     * no port after its flash asked the person to pick it again meanwhile.
     * The boot log goes out on it from here; what the host sends is dropped
     * until the console reads (fos_usb_cdc.c), so a flasher's probes of a
     * board still booting go unanswered, as they did with no port. */
    if (fos_usb_cdc_start() != ESP_OK) ESP_LOGW(TAG, "USB console unavailable");
#endif

    /* Before the wake check below: a button wake clicks the buzzer, and the
     * status LED that follows it (fos_led.c) lights with it. */
    fos_led_init();
    fos_buzzer_init();
    /* Not for a frame that went to sleep locked (docs/buttons.md "The screen
     * lock"): a locked screen's light is out, and the runtime that knows it
     * is locked is a second away. The light is the lock's from here: it
     * stays as the sleep held it until the lock comes back, or does not
     * (fos_client.c). */
    if (!fos_screen_lock_kept(NULL)) fos_frontlight_apply();
    /* Before the buttons: a voice key held at the first look starts a
     * voice session (docs/voice-chat.md), and the session asks which
     * plane takes it: a backend's fields came with the config, the cloud's
     * link is read here (the task waits for fos_cloud_start, below). */
    fos_cloud_load_stored();
    fos_voice_init();
    /* Before anything else reads the wake status: was this a button press? */
    fos_buttons_wake_boot();
    /* Buttons this early so the press that woke the chip is followed while
     * the finger is still down: the hold's second ticks and the release
     * click sound in time, Wi-Fi and the scene load notwithstanding. A
     * button wake also replays its press into the queue here, and the
     * render loop's first pass (fos_client_resume, below) dispatches it. */
    if (fos_buttons_start() != ESP_OK) {
        ESP_LOGW(TAG, "GPIO buttons unavailable");
    }

    /* The I2C peripherals (fos_i2c.c): the charger the power decision asks
     * about USB, the clock that knows the time before Wi-Fi (not after a deep
     * sleep: the chip kept it), the climate sensor. A few milliseconds. */
    fos_i2c_init();
    /* A backlight that is a coprocessor's command, not a GPIO (the CrowPanel
     * Advance 7.0"'s): the RGB LCD driver switches it through the bus. */
    if (fos_board_i2c_backlight(config->hardware_preset, &s_backlight_addr, &s_backlight_on, &s_backlight_off)) {
        fos_lcd_st7701s_set_backlight_hook(i2c_backlight);
    }
    /* A charger that waits for a pin before it charges (the Sticky's). */
    fos_charger_enable(config->hardware_preset);
    if (esp_reset_reason() != ESP_RST_DEEPSLEEP) fos_rtc_load_time();
    /* The audio codec of the Waveshare boards (fos_codec.c), once the chips
     * have answered on the bus: the speaker the buzzer's notes play on and
     * the microphone the voice chat listens with. */
    fos_codec_init();
    /* The accelerometer, where the board has one (fos_imu.c). */
    fos_imu_init();
    /* A fuel gauge that forgot its cell's profile when the cell ran flat
     * (the ESP-Mosaico's) gets it back before the battery is first read. */
    fos_gauge_load_profile();

    fos_battery_init(config->battery_pin, config->battery_divider, config->battery_enable_pin);
    if (fos_battery_present()) {
        int battery_mv = 0, battery_pct = -1;
        fos_battery_read(&battery_mv, &battery_pct);
        ESP_LOGI(TAG, "battery: %d mV (%d%%)", battery_mv, battery_pct);
    }

    fos_display_config_t display_config = {
        .panel = config->panel,
        .hardware_preset = config->hardware_preset,
        .rst = config->pins.rst, .dc = config->pins.dc,
        .cs = config->pins.cs, .cs2 = config->pins.cs2,
        .busy = config->pins.busy, .sck = config->pins.sck,
        .mosi = config->pins.mosi, .pwr = config->pins.pwr,
        .epaper_waveform = config->epaper_waveform,
        .epaper_waveform_options = config->epaper_waveform_options,
    };
    /* The USB disk (usb_disk_panel.h): its picture is the display's own
     * shape (usb_width x usb_height). The canvas, which is the panel
     * buffer, is the scene's: a frame hung the other way draws on the
     * turned shape (fos_rotation is 0 on a USB disk) and the stick serves it
     * turned back into the display's (fos_usb_disk_config_t.turn). Where the
     * board renders, it is halved until it fits the PSRAM. A thin client's
     * keeps the whole size: the plane draws it. The chip's USB pads are the
     * stick's: the console offers no USB-Serial/JTAG channel. */
    if (strcmp(config->panel, "USB_DISK") == 0) {
        int width = config->usb_width ? config->usb_width : FOS_USB_DISK_WIDTH;
        int height = config->usb_height ? config->usb_height : FOS_USB_DISK_HEIGHT;
        if (config->rotate == 90 || config->rotate == 270) {
            int side = width;
            width = height;
            height = side;
        }
        size_t psram = heap_caps_get_total_size(MALLOC_CAP_SPIRAM);
        if (config->render_mode != FOS_RENDER_REMOTE && psram > 0) {
            int full_width = width, full_height = height;
            fos_usb_volume_fit(&width, &height, psram, FOS_USB_DISK_PSRAM_RESERVE);
            if (width != full_width) {
                ESP_LOGI(TAG, "usb disk: rendering %dx%d, not %dx%d, in %u KB of PSRAM; the display scales it",
                         width, height, full_width, full_height, (unsigned)(psram / 1024));
            }
        }
        display_config.picture_width = (int16_t)width;
        display_config.picture_height = (int16_t)height;
        fos_usb_disk_config_changed();
        /* Its console is the UART's: what the stick does goes to the plane. */
        fos_usb_disk_set_log(frameos_nim_log_hook);
        /* Over the network (fos_emdx.h) the USB port is only the board's
         * power, and its console stays. */
        if (fos_usb_disk_available() && config->picture_via != FOS_PICTURE_VIA_NETWORK) fos_usb_pads_claim(19, 20);
        /* The display named on the network is read once Wi-Fi is up: its
         * battery, and its network standby set as the frame says. */
        fos_emdx_config_changed();
    }
    BOOTMEM("after-config");
    /* An LCD's boot mark is drawn the way up the frame's pictures are. */
    fos_lcd_splash_set_rotation(fos_rotation());
    fos_display_set_i2c_lender(lend_i2c_bus);
    /* An RGB data line on the USB pads (the Guition's GPIO20) is claimed by
     * the LCD driver as the panel comes up, before touch and the console. */
    fos_lcd_st7701s_set_pad_claimer(fos_usb_pads_claim);
    if (fos_display_init(&display_config) != ESP_OK) {
        ESP_LOGW(TAG, "display init failed, continuing headless");
    }
    /* Nobody chose a waveform and the glass has a default of its own: that is
     * what the frame page, the planes and the next save are told. Stock stays
     * unset: a board saved before it knew its panel would keep it for good. */
    if (config->epaper_waveform == EPD_WAVEFORM_UNSET) {
        int own = EPD_WaveformDefaultForPanel(fos_display_selected_panel());
        if (own != EPD_WAVEFORM_STOCK) config->epaper_waveform = (uint8_t)own;
    }
    /* A restart waits for the panel's waveform and puts it to sleep, its
     * high voltage off. */
    fos_on_restart(fos_client_before_restart);
    fos_display_set_temperature_hook(panel_temperature);
    fos_display_set_partial_refresh_hook(panel_partial_refresh);

    /* An RGB LCD board renders at 240 MHz unless its cpu_mode says battery:
     * an LCD is lit and mains-powered anyway, and its renders are watched
     * (the SenseCAP Indicator's took ~3.8 s at 160, 2026-10-25). A touch
     * board goes to 240 too, below, once its controller answers. */
    if (fos_display_is_lcd() || config->cpu_mode == FOS_CPU_PERFORMANCE) cpu_for_mode(config, false);
    /* And waits at 80 from here on, where it ever waits (docs/idle-power.md). */
    fos_cpu_set_idle_mhz(fos_config_idle_mhz(config->cpu_mode, fos_display_is_rgb()));

    /* Not where the pin is wired to something else (heartbeat_pin_free), nor
     * on an RGB LCD, whose pixel clock is GPIO21 (the SenseCAP Indicator):
     * the panel is known only once the display is selected. */
    if (HEARTBEAT_GPIO >= 0 && heartbeat_pin_free(config) && !fos_display_is_lcd()) {
        xTaskCreate(heartbeat_task, "heartbeat", 2048, NULL, 2, NULL);
    }

    /* Claim the panel buffer here — the panel size is known and Wi-Fi, lwIP,
     * httpd and SPIFFS have not yet carved up the internal heap. On a
     * PSRAM-less C3 this is the difference between a frame that renders and
     * one that reports "out of memory for 96000 byte framebuffer" with 120 KB
     * free but no block that size. No-op on PSRAM boards. */
    if (fos_display_present()) {
        /* Not where the picture is packed in the canvas, claimed below. */
        /* Nor for a USB disk its plane draws: the stick holds the plane's
         * PNG instead, and an 8 MB board needs the room for it. */
        if (!canvas_holds_panel_picture(config) && !usb_disk_thin_client(config)) {
            fos_framebuffer_reserve(fos_display_buffer_size());
        }
        /* The Nim renderer packs into the same reservation (fos_framebuffer.h).
         * The hooks take/return the buffer through the acquire/release pair
         * that fos_client.c already uses to hand it back after the blit. */
        frameos_nim_set_render_buffer_hooks((void *(*)(size_t))fos_framebuffer_acquire_render,
                                            (void (*)(void *))fos_framebuffer_release);
        /* An RGB LCD's refill interrupt shares core 1 with the render task;
         * a realloc copying under the heap's spinlock held it off for 1-2 ms
         * mid-render (a band of stale lines, bench 2026-10-25). */
        if (fos_display_is_lcd()) frameos_nim_set_realloc_outside_lock(true);
    }

    /* fos_assets_sd_mount emits its own structured "assets:sd" line into the
     * log ring (and replays it to the backend/cloud once upload is enabled,
     * below) — a mount failure must never be a serial-only event, or "why are
     * my assets empty?" has no remote answer. */
    BOOTMEM("after-display");
    FOS_MEM_LOG_MILESTONE(TAG, "after-display");
    /* The touch panel (fos_touch.c), after the display: the panel's size
     * decides which way the controller's axes run. Absent on most boards. */
    if (fos_touch_start() == ESP_ERR_NOT_FOUND && config->touch_pins.sda >= 0) {
        ESP_LOGW(TAG, "touch panel configured but not found");
    }
    /* Someone touching the glass is waiting for every frame: a touch e-paper
     * board renders at 240 MHz as an LCD does. A third off each render's
     * CPU time on the reTerminal E1003 and the Sticky, whose renders took
     * 1.5 to 5 s at 160 (2026-11-10); a battery pays for it only while awake,
     * and a render that ends sooner sleeps sooner. */
    if (fos_touch_present() && !fos_display_is_lcd() && config->cpu_mode == FOS_CPU_AUTO) cpu_for_mode(config, true);
    /* Bluetooth keyboards and mice (fos_bt.c): started with `set bluetooth 1`,
     * else the controller's RAM goes back to the heap. */
    fos_bt_start();
    if (fos_assets_sd_mount(config) != ESP_OK) {
        ESP_LOGW(TAG, "SD assets unavailable, continuing without %s: %s",
                 config->assets_path[0] ? config->assets_path : "/srv/assets",
                 fos_assets_sd_last_error());
    } else {
        fos_assets_cleanup_stale_uploads();
    }
    boot_splash_start();
    /* The IT8951 comes up while Wi-Fi joins, not after the first render; not
     * on a timer's wake, whose picture may well be unchanged (no refresh). */
    if (esp_sleep_get_wakeup_cause() != ESP_SLEEP_WAKEUP_TIMER) fos_display_warm_up();
    fos_client_wake_mark_begin();

    /* Memory guardrail (M4): refuse to render a panel on-device that can't fit
     * the module's PSRAM — it would OOM mid-render. Fall back to thin-client
     * (the backend renders the bitmap) so the frame still works. */
    bool local_render_ok = true;
    if (fos_display_present()) {
        size_t need = fos_display_render_psram_bytes();
        size_t have = heap_caps_get_total_size(MALLOC_CAP_SPIRAM);
        if (have == 0) {
            /* PSRAM-less module (every supported ESP32-C3 board): thin-client
             * is the design, not a degradation — keep the log calm. */
            if (config->render_mode != FOS_RENDER_REMOTE) {
                ESP_LOGI(TAG, "no PSRAM on this module; running as a thin client "
                         "(the backend or cloud renders)");
                config->render_mode = FOS_RENDER_REMOTE;
            }
            local_render_ok = false;
        } else if (need > have && !fos_display_usb_disk()) {
            /* Never a USB disk: where it renders, its picture was halved
             * until it fits (fos_usb_volume_fit, above), and where its plane
             * draws, it keeps no canvas. Its runtime starts either way: the
             * logs go up through it, and a plane may set it to render. */
            ESP_LOGE(TAG, "panel %s needs ~%u KB PSRAM to render on-device but the module has "
                     "~%u KB; switching to thin-client mode", config->panel,
                     (unsigned)(need / 1024), (unsigned)(have / 1024));
            config->render_mode = FOS_RENDER_REMOTE;
            local_render_ok = false;
        }
    }

    /* Whether this board can run its scenes itself: what hardware.renderMode
     * and localRenderSupported report, and the floor under a plane's
     * render_mode (docs/server-rendering.md). Before any network, so the
     * cloud's enrollment already reads it. */
    fos_client_set_local_render_capable(local_render_ok && frameos_nim_available());

    /* The renderer's scene canvas, claimed now for the same reason the thin-
     * client framebuffer was above: it is the one multi-MB contiguous PSRAM
     * run the device needs, and before Wi-Fi/TLS there is always one. */
    /* Such a canvas turns only at a restart (fos_rotation.c): auto-rotate
     * switched on later waits for one. */
    fos_rotation_set_canvas_bound(fos_display_present() &&
                                  (canvas_is_panel_picture(config) || canvas_holds_panel_picture(config)));
    if (local_render_ok && frameos_nim_available() && fos_display_present() && !usb_disk_thin_client(config)) {
        if (canvas_is_panel_picture(config)) {
            frameos_nim_share_canvas(fos_framebuffer_reserved_buffer(), fos_framebuffer_reserved_bytes());
            /* The host reads a USB disk's picture out of the canvas: the
             * next render waits for it, nothing is copied (fos_display_lend). */
            if (fos_display_usb_disk()) fos_display_lend(fos_framebuffer_reserved_buffer());
        } else if (canvas_holds_panel_picture(config) && frameos_nim_reserve_canvas(fos_display_canvas_bytes())) {
            uint8_t *canvas = frameos_nim_canvas_buffer(fos_display_canvas_bytes());
            uint8_t *picture = canvas + canvas_picture_offset(config);
            fos_framebuffer_adopt(picture, fos_display_buffer_size());
            frameos_nim_share_canvas(canvas, fos_display_canvas_bytes());
            fos_display_lend(picture);
        } else {
            frameos_nim_reserve_canvas(fos_display_canvas_bytes());
            /* Such a panel with a buffer of its own all the same (auto-rotate
             * asked for) has no room for a refresh's copy of it as well: lent,
             * and the next render waits for the glass. With the copy, a
             * sideways E1004 ran out and restarted itself (2026-12-17). */
            if (panel_takes_most_memory() && !fos_display_is_lcd()) {
                fos_display_lend(fos_framebuffer_reserved_buffer());
            }
        }
    }
    /* Such a panel with no canvas (rendered on the server from boot, or no
     * block that big): a panel buffer of its own after all. */
    if (fos_display_present() && canvas_holds_panel_picture(config) && fos_framebuffer_reserved_bytes() == 0) {
        fos_framebuffer_reserve(fos_display_buffer_size());
    }

    BOOTMEM("after-sd");
    ESP_ERROR_CHECK(fos_wifi_init());
    fos_http_set_actions(action_render_now, action_ota_now);
    /* Scene state across deep sleep: the runtime reads a scene's last public
     * state when it builds the scene and writes it when it changes, behind
     * (fos_scene_state.h): the render task flushes it, and so does a
     * restart from any task. */
    scene_state_write_behind();
    frameos_nim_set_scene_state_hooks(fos_scene_state_load, fos_scene_state_save);

    /* A touch board is set up on its own screen, so it neither waits for
     * Wi-Fi nor opens a hotspot: the settings panel (a swipe down from the
     * top) has the network, and the frame joins it in the background while
     * its first picture is drawn. Every touch panel is a fast one (an LCD,
     * or e-paper with a partial waveform: the reTerminal Sticky and E1003),
     * and a tap that woke a sleeping Sticky waited ~11 s for Wi-Fi before the
     * scene even started (2026-11-23). A sleeping e-paper board's timer wake
     * is nobody's tap: its first render waits for the join (fos_client.c),
     * so the one picture it draws before sleeping again has its data, but
     * the runtime and the scenes come up meanwhile, a touch or a key ends the
     * wait, and a join that does not come opens no hotspot: the frame draws
     * and sleeps again. With no network saved it opens the frame page when it
     * has no scene to show (fos_wake_wifi_plan). */
    /* A board with a touch panel that did not answer as the display came up
     * is asked once more, seconds later: taken for a board without one it
     * would open the hotspot, and have no touch until the next restart. */
    if (!fos_touch_present() && config->touch_pins.sda >= 0 && fos_touch_start() == ESP_OK) {
        ESP_LOGW(TAG, "touch panel answered at the second try");
    }
    bool woke_by_timer = esp_reset_reason() == ESP_RST_DEEPSLEEP &&
                         esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_TIMER;
    fos_wake_wifi_t wifi_plan = fos_wake_wifi_plan(fos_touch_present(), fos_display_is_lcd(), woke_by_timer,
                                                   fos_config_wifi_ready());
    bool touch_setup = wifi_plan.on_screen;
    fos_frame_settings_init();
    fos_store_init();
    fos_code_init();
    bool online = false;
    if (touch_setup) {
        if (wifi_plan.join_behind) {
            esp_err_t err = fos_wifi_start_background();
            if (err != ESP_OK) ESP_LOGW(TAG, "Wi-Fi failed to start: %s", esp_err_to_name(err));
            /* An update was asked for (console `ota`, the backend's action):
             * the early updater runs here, as on every other board, so this
             * boot waits for the join it otherwise leaves to the background.
             * on_wifi_online answered the request with another reboot into
             * an updater this path never ran, and the SenseCAP rebooted
             * every six seconds (2026-11-19). A join that does not come
             * still spends the request (the updater clears it first). */
            if (err == ESP_OK && fos_ota_boot_request_pending()) {
                fos_display_boot_status(FOS_LCD_SPLASH_WIFI);
                int64_t deadline = esp_timer_get_time() + (int64_t)WIFI_CONNECT_TIMEOUT_MS * 1000;
                while (fos_wifi_state() != FOS_WIFI_CONNECTED && esp_timer_get_time() < deadline) {
                    vTaskDelay(pdMS_TO_TICKS(100));
                }
                fos_display_boot_status(FOS_LCD_SPLASH_UPDATE);
                esp_err_t ota_err = fos_ota_run_boot_request();
                if (ota_err != ESP_OK) {
                    ESP_LOGW(TAG, "boot OTA request failed: %s", esp_err_to_name(ota_err));
                }
            }
        } else {
            ESP_LOGI(TAG, "no Wi-Fi configured; set it up from the screen (swipe down from the top)");
        }
    } else if (fos_config_wifi_ready()) {
        fos_display_boot_status(FOS_LCD_SPLASH_WIFI);
        online = fos_wifi_connect(WIFI_CONNECT_TIMEOUT_MS) == ESP_OK;
        if (!online) {
            ESP_LOGW(TAG, "Wi-Fi unreachable; starting provisioning portal");
        }
    } else {
        ESP_LOGI(TAG, "no Wi-Fi configured; starting provisioning portal");
    }

    if (online) {
        if (fos_display_is_lcd()) {
            /* An LCD shows its first picture without the clock and renders
             * again when the pool answers: a frame is cheap there, and the
             * boot waited for SNTP longer than for Wi-Fi (up to the whole
             * timeout, 10 s, on a pool that answered late). A panel that
             * refreshes for seconds still waits, so it refreshes once. */
            fos_wifi_set_late_time_hook(action_render_now);
            fos_wifi_sync_time(0);
        } else {
            fos_wifi_sync_time(SNTP_TIMEOUT_MS);
        }
        /* A pending-verify image stays pending until its first render
         * completes (fos_client.c: fos_ota_mark_boot_valid there), so a
         * release that boots, joins Wi-Fi and then dies in Nim or scene init
         * rolls back instead of boot-looping with a valid mark. */
        if (fos_ota_boot_request_pending()) {
            fos_display_boot_status(FOS_LCD_SPLASH_UPDATE);
            esp_err_t ota_err = fos_ota_run_boot_request();
            if (ota_err != ESP_OK) {
                ESP_LOGW(TAG, "boot OTA request failed: %s", esp_err_to_name(ota_err));
            }
        }
    }

    /* Reserve the large render stack before Nim/QuickJS, SPIFFS and httpd
     * consume internal RAM, but after early-boot OTA had a chance to run with
     * the leanest possible task set. The task waits until fos_client_resume()
     * below, so starting it here only claims the stack. */
    /* Before any render: decides whether the previous boot was a memory
     * rescue and whether rendering should stay paused this time. */
    /* The portal draws its own screen; a frame online is on its way to the
     * first render. */
    fos_display_boot_status(online || touch_setup ? FOS_LCD_SPLASH_STARTING : FOS_LCD_SPLASH_NO_STATUS);
    BOOTMEM("after-wifi");
    FOS_MEM_LOG_MILESTONE(TAG, "after-wifi");
    fos_client_render_recovery_boot();
    boot_splash_wait();
    fos_client_set_boot_wifi(touch_setup && !wifi_plan.wait_first, wifi_plan.wait_first, wifi_plan.frame_page);
    fos_client_start();

    BOOTMEM("after-client-start");
    FOS_MEM_LOG_MILESTONE(TAG, "after-client-start");
    if (frameos_nim_available() && local_render_ok) {
        int width = fos_display_present() ? fos_display_width() : 800;
        int height = fos_display_present() ? fos_display_height() : 480;
        char frame_name[64];
        snprintf(frame_name, sizeof(frame_name), "frame %lu", (unsigned long)config->frame_id);
        /* The system runtime's heap (docs/system-apps.md), before any scene
         * can take PSRAM: the scene switcher opens however much a scene used. */
        if (!fos_system_heap_reserve())
            ESP_LOGW(TAG, "no system heap: the system apps allocate as scenes do");
        /* The picture's rotation: the frame's, or 0 where the display turns
         * it (a USB disk's panel has the canvas's shape, fos_rotation.c). */
        if (frameos_nim_init(width, height, frame_name, config->max_http_response_bytes,
                             config->backend_url, config->api_key,
                             config->server_send_logs, fos_rotation())) {
            ESP_LOGI(TAG, "nim runtime up: %s", frameos_nim_info());
        } else {
            ESP_LOGE(TAG, "nim runtime failed to initialize");
        }
    } else if (frameos_nim_available()) {
        ESP_LOGW(TAG, "nim runtime compiled in but not started (panel too large for PSRAM)");
    } else {
        int width = fos_display_present() ? fos_display_width() : 800;
        int height = fos_display_present() ? fos_display_height() : 480;
        frameos_nim_init(width, height, config->hostname, config->max_http_response_bytes,
                         config->backend_url, config->api_key,
                         config->server_send_logs, fos_rotation());
        ESP_LOGI(TAG, "nim runtime not compiled in (thin-client only)");
    }

    /* Interpreted scenes: mount /state and queue any cached scenes.json;
     * the render task applies it and keeps it synced with the backend. */
    BOOTMEM("after-nim-init");

    if (fos_scenes_init() != ESP_OK) {
        ESP_LOGW(TAG, "scene storage unavailable, continuing without");
    } else {
        /* The frame's internal storage, card or none: JS apps list it beside
         * the card (Books' "Internal storage"), as the storage "internal". */
        fos_assets_flash_mount(FOS_ASSETS_INTERNAL_PATH);
        if (!config->assets_sd.enabled &&
            fos_assets_flash_mount(config->assets_path[0] ? config->assets_path : "/srv/assets") == ESP_OK) {
            /* No SD card wired (the SenseCAP Indicator's slot is the RP2040's):
             * the assets directory is the internal storage too. A board with a
             * slot and no card keeps waiting for one. */
            fos_assets_cleanup_stale_uploads();
        }
    }
    /* Which storages a JS app has (app.frame.storages): the card when it
     * mounted, the internal storage when it did. */
    frameos_nim_set_storages(fos_assets_internal_active() ? FOS_ASSETS_INTERNAL_PATH : NULL,
                             fos_assets_sd_mounted());
    /* The other half of what the Nim dispatcher hands back to the firmware:
     * fos_scenes_init installed the scene-select hook, this installs the
     * device-command one. Before any producer (HTTP, cloud, console) exists. */
    fos_events_init();
    BOOTMEM("after-scenes-init");
    /* Needs the Nim runtime (chrono) and /state (the stored slice): from
     * here localtime(), QuickJS Date and the schedule run in the frame's
     * zone. Thin clients stay in UTC. */
    fos_tz_boot();
    fos_schedule_init();

    /* Oversized HTTP bodies (multi-MB gallery images) spill to storage
     * instead of failing on PSRAM pressure (cloud/docs/esp32-large-image-
     * spill.md). Prefer the SD card — a dot-directory stays invisible to the
     * asset API — over the /state partition. Sweep leftovers from a
     * crash before registering. */
    {
        const char *spill_dir = NULL;
        char sd_spill[160];
        /* Extra per-body cap on top of the frame's max_http_response_bytes.
         * SD card: none — the setting alone decides, so a 20 MB gallery JPEG
         * needs nothing but a higher limit. /state also holds the
         * scene store: leave headroom for it, and never more than 8 MB. */
        size_t spill_cap = 0;
        if (fos_assets_sd_mounted()) {
            snprintf(sd_spill, sizeof(sd_spill), "%s/.cache",
                     config->assets_path[0] ? config->assets_path : "/srv/assets");
            mkdir(sd_spill, 0775);
            spill_dir = sd_spill;
        } else if (fos_scenes_state_mounted()) {
            size_t state_total = 0, state_used = 0;
            spill_cap = 8 * 1024 * 1024;
            if (fos_state_fs_info(&state_total, &state_used) == ESP_OK && state_total > state_used) {
                size_t free_bytes = state_total - state_used;
                size_t margin = 512 * 1024; /* scene updates must still fit */
                size_t usable = free_bytes > margin ? free_bytes - margin : 0;
                if (usable < spill_cap) spill_cap = usable;
            }
            if (spill_cap >= 256 * 1024) {
                spill_dir = "/state";
            } else {
                ESP_LOGW(TAG, "http spill disabled: /state has too little free space");
            }
        }
        if (spill_dir != NULL) {
            DIR *dir = opendir(spill_dir);
            if (dir != NULL) {
                struct dirent *entry;
                while ((entry = readdir(dir)) != NULL) {
                    if (strncmp(entry->d_name, "http-spill-", 11) != 0) continue;
                    char stale[448];
                    snprintf(stale, sizeof(stale), "%s/%s", spill_dir, entry->d_name);
                    unlink(stale);
                    fos_state_fs_freed();
                    ESP_LOGW(TAG, "removed stale spill file %s", stale);
                }
                closedir(dir);
            }
            fos_nim_http_set_spill_dir(spill_dir, spill_cap);
            fos_nim_http_set_spill_force_bytes(config->http_spill_force_bytes);
            ESP_LOGI(TAG, "http spill dir: %s (cap %u bytes%s)%s", spill_dir,
                     (unsigned)spill_cap, spill_cap ? "" : " = setting only",
                     config->http_spill_force_bytes ? " (forced)" : "");
        }
    }

    BOOTMEM("after-spill");
    /* The board's microphone may sit on the chip's native USB pads (the
     * reTerminal Sticky's PDM lines): they belong to the microphone from
     * boot, even though it only runs during a voice session. Claim them
     * before the console, whose USB-Serial/JTAG driver would take them back
     * (fos_usb_pads.c). */
    fos_usb_pads_claim(config->mic_pins.clk, config->mic_pins.data);
    fos_console_start();
    /* Log lines leave the logging task here on: a printf on the render task
     * was a third of an isolated tap on an LCD board (fos_log_ring.h). */
    fos_log_ring_start();
    fos_on_restart(log_ring_flush_on_restart);

    /* Cloud-managed frames (docs/cloud-frames.md): idles until cloud_url and
     * a claim token are provisioned (USB `set`, flasher) and Wi-Fi is up,
     * then enrolls and, when enrolled, runs the management WebSocket. */
    BOOTMEM("after-console");
    if (fos_cloud_start() != ESP_OK) {
        ESP_LOGW(TAG, "cloud client unavailable");
    }
    /* The service settings the last pull left in NVS, so the first pass —
     * on a deep-sleep frame the only one — renders with its API keys. After
     * fos_cloud_start: the enrolled state it gates on is loaded there. */
    fos_settings_boot_apply_cache();

    if (touch_setup) {
        /* The station may already have its address: then the online steps
         * ran (or run) from fos_wifi's task, and the rest is the same either
         * way. The HTTP server answers once there is a network to answer on. */
        if (config->assets_sd.enabled) fos_assets_sd_log_status();
        if (fos_rtc_present()) fos_rtc_log_status();
        frameos_nim_set_log_upload_enabled(false);
        fos_http_start(false);
        if (!fos_config_wifi_ready()) fos_ota_mark_boot_valid();
        /* Now that the runtime is up (its init resets the log upload): an
         * address from here on runs the online steps, and one that came
         * during the boot runs them now. */
        fos_wifi_set_online_cb(on_wifi_online);
        if (fos_wifi_state() == FOS_WIFI_CONNECTED) on_wifi_online();
    } else if (online) {
        frameos_nim_set_log_upload_enabled(true);
        if (config->assets_sd.enabled) fos_assets_sd_log_status();
        if (fos_rtc_present()) fos_rtc_log_status();
        fos_http_start(false);
        log_bootup_event(true);
        /* Not on the classic ESP32: a check in the running frame needs an
         * 8 KB task and a TLS download beside the picture in internal RAM.
         * An update the plane offers is a boot request, applied at the next
         * boot with the leanest task set (above). */
#if !CONFIG_IDF_TARGET_ESP32
        fos_ota_start_periodic_task(24);
#endif
        BOOTMEM("after-http+ota");
        FOS_MEM_LOG_MILESTONE(TAG, "after-http+ota");
    } else {
        frameos_nim_set_log_upload_enabled(false);
        if (!fos_config_wifi_ready()) {
            /* Fresh device: nothing to roll back to that would do better. */
            fos_ota_mark_boot_valid();
        }
        /* If Wi-Fi creds exist but fail after an OTA, we deliberately do NOT
         * mark valid: a reset rolls back to the previous image. (An offline
         * frame that still renders its scenes marks itself valid on that
         * render, the same as an online one.) */
        s_blink_period_ms = 400;
        fos_wifi_start_portal();
        fos_http_start(true);
        /* Its screen is the render task's (fos_client.c show_portal_screen),
         * in the runtime's font where there is one, as soon as it resumes. */
        /* Registered after the portal httpd is up, so a station that comes
         * back right away still ends with httpd in status mode (a recovery
         * before this line is replayed by the call). */
        fos_wifi_set_portal_exit_cb(on_portal_exit);
    }

    /* Render loop runs in both cases: local mode works fully offline. The
     * button task started at the top of boot; its queue waits for this. */
    fos_client_resume();

    ESP_LOGI(TAG, "boot complete: wifi=%s ip=%s portal=%s",
             online ? "connected" : "offline", fos_wifi_ip(),
             fos_wifi_state() == FOS_WIFI_PORTAL ? fos_wifi_ap_ssid() : "no");
}
